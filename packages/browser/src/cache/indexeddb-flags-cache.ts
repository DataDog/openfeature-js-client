import type { CanonicalFlagSelection, FlagsConfiguration } from '@datadog/flagging-core'
import {
  buildStorageKeySuffix,
  type ExperimentationOptOutPolicy,
  experimentationOptOutCacheKey,
  getMD5Hash,
} from '@datadog/flagging-core'
import type { EvaluationContext } from '@openfeature/web-sdk'
import { configurationDebugFields, type DebugLogger, NO_DEBUG } from '../debug'
import { signingContextKey } from '../transport/responseSigning/controller'
import { openDB, STORE_NAME } from './indexeddb-store'

export type CacheReadObservation = {
  status: 'hit' | 'miss' | 'failure' | 'skip' | 'invalid'
  loadEndedAt: number
}

type CacheVersion = 'v2' | 'v3' | 'v4'

function configKeyPrefix(clientToken: string): string {
  return `flags-config-${buildStorageKeySuffix(clientToken)}-`
}

function buildConfigKey(clientToken: string, context: EvaluationContext): string {
  // Sort keys so {a:1, b:2} and {b:2, a:1} produce the same hash
  const sortedContext = JSON.stringify(context, Object.keys(context).sort())
  const contextHash = getMD5Hash(sortedContext)
  return `${configKeyPrefix(clientToken)}${contextHash}`
}

/**
 * Selects the stored configurations of one client token, for all contexts, versions, opt-out policies and flag
 * selections, and the signed-context entries of one signing namespace.
 */
export function flagsCacheKeyMatcher(clientToken: string, signingNamespace?: string): (key: string) => boolean {
  const prefix = configKeyPrefix(clientToken)
  return (key) =>
    key.startsWith(prefix) ||
    key.includes(`-${prefix}`) ||
    (!!signingNamespace && key.startsWith(`${signingNamespace}-`))
}

/** The SHA-256 of a signing context key, as hex. A missing WebCrypto rejects, and the caller skips the cache. */
async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export class IndexedDBFlagsCache {
  private readonly clientToken: string
  private readonly selectionSuffix: string
  private operationSequence = 0

  constructor(
    clientToken: string,
    flagSelection?: CanonicalFlagSelection,
    private readonly signingNamespace?: () => Promise<string | undefined>,
    private readonly debug: DebugLogger = NO_DEBUG
  ) {
    this.clientToken = clientToken
    this.selectionSuffix = flagSelection ? `-sel-${getMD5Hash(JSON.stringify(flagSelection))}` : ''
  }

  /** Read cached config for the given context. Returns undefined on miss or any error. */
  async get(
    context: EvaluationContext,
    optedOut: ExperimentationOptOutPolicy = false,
    logger = this.debug,
    observer?: (result: CacheReadObservation) => void
  ): Promise<FlagsConfiguration | undefined> {
    const debug = logger.child({ cacheOperationId: ++this.operationSequence })
    const started = performance.now()
    let loadEndedAt: number | undefined
    const report = (status: CacheReadObservation['status']) => {
      try {
        observer?.({ status, loadEndedAt: loadEndedAt ?? performance.now() })
      } catch {
        /* Observers cannot affect storage. */
      }
    }
    debug.event('cache.read_started', () => ({ cache: 'assignments', backend: 'indexeddb', context, optedOut }))
    try {
      const legacyKey = buildConfigKey(this.clientToken, context)
      const signingNamespace = await this.signingNamespace?.()
      if (this.signingNamespace && !signingNamespace) {
        loadEndedAt = performance.now()
        debug.event('cache.read_completed', () => ({
          cache: 'assignments',
          outcome: 'skipped',
          reason: 'signing_namespace_unavailable',
        }))
        report('skip')
        return undefined
      }
      const configKeys: string[] = []
      for (const version of ['v4', 'v3', 'v2'] as const) {
        configKeys.push(
          signingNamespace
            ? await this.scopedKey(signingNamespace, context, optedOut, version)
            : `${policyPrefix(optedOut, version)}-${legacyKey}${this.selectionSuffix}`
        )
      }
      const db = await openDB()
      let policySkipped = false
      let invalidLegacy = false
      try {
        const config = await new Promise<FlagsConfiguration | undefined>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readonly')
          tx.onabort = tx.onerror = () => reject(tx.error)
          const store = tx.objectStore(STORE_NAME)
          const readNext = (index: number) => {
            if (index < configKeys.length) {
              const request = store.get(configKeys[index])
              request.onerror = () => reject(request.error)
              request.onsuccess = () => {
                if (request.result !== undefined) resolve(request.result as FlagsConfiguration)
                else readNext(index + 1)
              }
              return
            }
            if (this.signingNamespace || optedOut || this.selectionSuffix) {
              resolve(undefined)
              return
            }
            // Read older plaintext entries on upgrade. Never expose encoded
            // snapshots written by a prerelease SDK through the legacy key.
            const legacy = store.get(legacyKey)
            legacy.onerror = () => reject(legacy.error)
            legacy.onsuccess = () => {
              const config = legacy.result as FlagsConfiguration | undefined
              const attributes = config?.precomputed?.response?.data?.attributes
              invalidLegacy = config !== undefined && !attributes
              policySkipped =
                config !== undefined &&
                !!attributes &&
                ((attributes.obfuscated !== undefined && attributes.obfuscated !== false) ||
                  attributes.obfuscation !== undefined)
              resolve(
                attributes &&
                  (attributes.obfuscated === undefined || attributes.obfuscated === false) &&
                  attributes.obfuscation === undefined
                  ? config
                  : policySkipped
                    ? undefined
                    : config
              )
            }
          }
          readNext(0)
        })
        loadEndedAt = performance.now()
        debug.event('cache.read_completed', () => ({
          cache: 'assignments',
          backend: 'indexeddb',
          context,
          outcome: !config ? 'miss' : config.precomputed ? 'hit' : 'invalid',
          durationMs: performance.now() - started,
          ...configurationDebugFields(config),
        }))
        const status = policySkipped
          ? 'skip'
          : config === undefined
            ? 'miss'
            : !config || typeof config !== 'object' || !config.precomputed || invalidLegacy
              ? 'invalid'
              : 'hit'
        report(status)
        return status === 'hit' ? config : undefined
      } finally {
        db.close()
      }
    } catch (error) {
      report('failure')
      debug.event('cache.read_failed', () => ({
        cache: 'assignments',
        context,
        error,
        action: 'continue_without_persistent_cache',
      }))
      return undefined
    }
  }

  /** Fire-and-forget persist. Never throws. */
  set(
    config: FlagsConfiguration,
    context: EvaluationContext,
    optedOut: ExperimentationOptOutPolicy = false,
    signal?: AbortSignal,
    logger = this.debug
  ): void {
    const debug = logger.child({ cacheOperationId: ++this.operationSequence })
    debug.event('cache.write_started', () => ({
      cache: 'assignments',
      context,
      optedOut,
      ...configurationDebugFields(config),
    }))
    const fail = (error: unknown) =>
      debug.event('cache.write_failed', () => ({ cache: 'assignments', error, action: 'retain_memory' }))
    try {
      if (this.signingNamespace) {
        void this.signingNamespace()
          .then(async (namespace) => {
            if (!namespace) debug.event('cache.write_skipped', () => ({ reason: 'signing_namespace_unavailable' }))
            else this.persist(config, await this.scopedKey(namespace, context, optedOut, 'v4'), signal, debug)
          })
          .catch(fail)
        return
      }
      // New wire shapes use a new namespace so an older SDK cannot consume a
      // snapshot it does not understand after an application rollback.
      const key = `${policyPrefix(optedOut, 'v4')}-${buildConfigKey(this.clientToken, context)}${this.selectionSuffix}`
      this.persist(config, key, signal, debug)
    } catch (error) {
      fail(error)
    }
  }

  private async scopedKey(
    namespace: string,
    context: EvaluationContext,
    optedOut: ExperimentationOptOutPolicy,
    version: CacheVersion
  ): Promise<string> {
    return `${namespace}-${policyPrefix(optedOut, version)}-${await sha256Hex(signingContextKey(context))}${this.selectionSuffix}`
  }

  private persist(
    config: FlagsConfiguration,
    configKey: string,
    signal: AbortSignal | undefined,
    debug: DebugLogger
  ): void {
    if (signal?.aborted) {
      debug.event('cache.write_skipped', () => ({ reason: 'request_cancelled' }))
      return
    }
    void openDB()
      .then((db) => {
        if (signal?.aborted) {
          debug.event('cache.write_skipped', () => ({ reason: 'request_cancelled' }))
          db.close()
          return
        }
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite')
          tx.objectStore(STORE_NAME).put(config, configKey)
          tx.oncomplete = () => {
            debug.event('cache.write_completed', () => ({ cache: 'assignments', durable: true }))
            db.close()
          }
          tx.onerror = tx.onabort = () => {
            debug.event('cache.write_failed', () => ({
              cache: 'assignments',
              error: tx.error,
              action: 'retain_memory',
            }))
            db.close()
          }
        } catch (error) {
          db.close()
          throw error
        }
      })
      .catch((error) =>
        debug.event('cache.write_failed', () => ({ cache: 'assignments', error, action: 'retain_memory' }))
      )
  }
}

function policyPrefix(policy: ExperimentationOptOutPolicy, version: CacheVersion): string {
  if (version === 'v2') return policy ? experimentationOptOutCacheKey(policy) : version
  return policy ? `${version}-${experimentationOptOutCacheKey(policy)}` : version
}
