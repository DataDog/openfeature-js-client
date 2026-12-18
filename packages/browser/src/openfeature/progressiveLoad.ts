import type { AllFlagsLoadedTracker, FlagsConfiguration, ProgressiveLoadResult } from '@datadog/flagging-core'
import { type EvaluationContext, GeneralError, ProviderEvents, ProviderStatus } from '@openfeature/web-sdk'
import { configurationDebugFields, type DebugLogger, debugForSignal } from '../debug'
import type { ResolvedProgressiveLoading } from '../domain/progressive-options'
import type { ProviderErrorEvent } from './error-event'

const INCOMPLETE_MESSAGE = 'The flag configuration stream ended before all flags were loaded'

/**
 * The provider's own state, which this module reads and writes. The provider passes itself, so the members are
 * private in its class: keep this list in step with them.
 */
export interface ProgressiveHost {
  status: ProviderStatus
  events: { emit(event: ProviderEvents, details?: ProviderErrorEvent): void }
  configuration?: { progressive?: ResolvedProgressiveLoading }
  contextRevision: number
  loadTracker: AllFlagsLoadedTracker
  configurationRevision: number
  configurationSource: string
  flagsConfiguration: FlagsConfiguration | undefined
  evaluationContext: EvaluationContext | undefined
  requestedEvaluationContext: EvaluationContext
  proofExpirySignaled: boolean
  expired: boolean
  staleReached: boolean
  servingCache: boolean
  needsReady: boolean
  requestedAt: WeakMap<FlagsConfiguration, number>
  authorizedFlags: WeakSet<FlagsConfiguration>
  lifecycleTelemetry?: { providerError(): void }
  maybeClearExposureCache(
    config: FlagsConfiguration,
    options: { signal: AbortSignal; previous: FlagsConfiguration | undefined }
  ): Promise<void>
  expireLeft(config?: FlagsConfiguration): number
  staleLeft(config?: FlagsConfiguration): number
  markStale(): void
  markDegraded(): void
  scheduleAgeLimits(): void
  persistFlagsConfiguration(
    config: FlagsConfiguration,
    context: EvaluationContext,
    signal: AbortSignal,
    assignmentToken: unknown,
    debug: DebugLogger
  ): void
}

function carryOver(host: ProgressiveHost, from: FlagsConfiguration, to: FlagsConfiguration): FlagsConfiguration {
  const requestedAt = host.requestedAt.get(from)
  if (requestedAt !== undefined) host.requestedAt.set(to, requestedAt)
  if (host.authorizedFlags.has(from)) host.authorizedFlags.add(to)
  return to
}

/** The initial flags of a stream that was cut: the flags that arrived stay in use, the others will not come. */
export function markIncomplete(host: ProgressiveHost, config: FlagsConfiguration): FlagsConfiguration {
  const { progressiveLoad: _progressiveLoad, ...rest } = config
  return carryOver(
    host,
    config,
    config.precomputed
      ? { ...rest, precomputed: { ...config.precomputed, progressive: { state: 'incomplete' } } }
      : rest
  )
}

function withoutKeys<T>(
  map: Record<string, T> | undefined,
  replaced: (Record<string, unknown> | undefined)[],
  mark?: (value: T) => T
): Record<string, T> {
  const kept: Record<string, T> = {}
  for (const key of Object.keys(map ?? {})) {
    if (!replaced.some((r) => r && key in r))
      kept[key] = mark ? mark((map as Record<string, T>)[key]) : (map as Record<string, T>)[key]
  }
  return kept
}

/**
 * The initial flags from the network over a usable cached configuration: flags outside the initial set keep their
 * cached values, with reason CACHED, until the full set replaces everything. Keys of a cache with another obfuscation
 * salt do not match, so such a cache is ignored.
 */
function overlayCached(host: ProgressiveHost, cached: FlagsConfiguration, initial: FlagsConfiguration) {
  const network = initial.precomputed
  const stored = cached.precomputed
  if (!network || !stored) return initial
  const a = network.response.data.attributes
  const c = stored.response.data.attributes
  if (!!a.obfuscated !== !!c.obfuscated || JSON.stringify(a.obfuscation) !== JSON.stringify(c.obfuscation))
    return initial
  const own = [a.flags, a.flagEvaluationErrors, network.flagErrors]
  const kept = withoutKeys(c.flags, own, (flag) => ({ ...flag, reason: 'CACHED' }))
  const attributes = {
    ...a,
    flags: { ...kept, ...a.flags },
    flagEvaluationErrors: { ...withoutKeys(c.flagEvaluationErrors, own), ...a.flagEvaluationErrors },
  }
  return carryOver(host, initial, {
    ...initial,
    precomputed: {
      ...network,
      response: { data: { ...network.response.data, attributes } },
      flagErrors: { ...withoutKeys(stored.flagErrors, own), ...network.flagErrors },
      invalidNumericSources: { ...withoutKeys(stored.invalidNumericSources, own), ...network.invalidNumericSources },
    },
  })
}

/**
 * Installs the rest of a stream when it arrives. Flags from a slow first fetch (`late`) replace the cached flags that
 * were served meanwhile. With `afterInitTimeout` the provider is already in ERROR: the flags that make it ready move it
 * to READY.
 */
export function trackProgressiveLoad(
  host: ProgressiveHost,
  installed: FlagsConfiguration | undefined,
  late: Promise<FlagsConfiguration | undefined> | undefined,
  tracker: AllFlagsLoadedTracker,
  update: {
    context: EvaluationContext
    signal: AbortSignal
    assignmentToken: unknown
    revision: number
    afterInitTimeout?: boolean
    /** A complete configuration for this context is in use, so a partial load never replaces it. */
    keepsComplete?: boolean
  }
): void {
  const { context, signal, assignmentToken, revision, afterInitTimeout, keepsComplete } = update
  const current = () => !signal.aborted && host.contextRevision === revision
  const debug = debugForSignal(signal)
  const degrade = (keepsServingCache = false) => {
    host.servingCache = keepsServingCache && host.servingCache
    host.markDegraded()
    if (host.status !== ProviderStatus.READY) return
    host.status = ProviderStatus.STALE
    host.events.emit(ProviderEvents.Stale)
  }
  const adopt = async (next: FlagsConfiguration, changed = true): Promise<boolean> => {
    try {
      await host.maybeClearExposureCache(next, { signal, previous: host.flagsConfiguration })
    } catch (error) {
      debug.event('cache.reset_failed', () => ({ cache: 'exposures', error, action: 'use_configuration' }))
    }
    if (!current() || !(host.expireLeft(next) > 0)) return false
    const previousState = host.status
    host.proofExpirySignaled = false
    host.expired = false
    host.staleReached = false
    host.servingCache = false
    host.configurationRevision++
    host.configurationSource = 'network'
    host.flagsConfiguration = next
    host.evaluationContext = context
    const stale = !(host.staleLeft(next) > 0)
    if (stale) host.markStale()
    host.scheduleAgeLimits()
    host.status = stale ? ProviderStatus.STALE : ProviderStatus.READY
    debug.event('configuration.installed', () => ({
      ...configurationDebugFields(next),
      source: 'network',
      configurationRevision: host.configurationRevision,
      fromCache: false,
    }))
    if (changed) host.events.emit(ProviderEvents.ConfigurationChanged)
    if (stale && previousState === ProviderStatus.READY) host.events.emit(ProviderEvents.Stale)
    else if (host.status === ProviderStatus.READY && previousState !== ProviderStatus.READY) {
      host.needsReady = false
      host.events.emit(ProviderEvents.Ready)
    }
    return true
  }
  // A kept configuration that expired while the stream was open is no longer worth keeping over the initial flags.
  const keepsUsable = () => !host.expired && host.expireLeft(host.flagsConfiguration) > 0
  const cut = (initial: FlagsConfiguration, late: boolean) => {
    if (late && (keepsComplete ? keepsUsable() : host.flagsConfiguration)) {
      // Cached flags served at the first fetch timeout stay the cache: nothing complete replaced them.
      const servesCache =
        !keepsComplete && !afterInitTimeout && host.configuration?.progressive?.readyWhen === 'allFlagsLoaded'
      degrade(servesCache)
      tracker.settle(servesCache ? 'cached' : 'partial')
      return
    }
    if (!late && host.flagsConfiguration !== initial) {
      tracker.settle('superseded')
      return
    }
    host.expired = false
    host.flagsConfiguration = markIncomplete(host, initial)
    host.evaluationContext = context
    host.configurationRevision++
    host.scheduleAgeLimits()
    degrade()
    if (late) {
      const error = new GeneralError(INCOMPLETE_MESSAGE)
      host.events.emit(ProviderEvents.Error, { error, message: error.message, errorCode: error.code })
    }
    tracker.settle('partial')
  }
  const loadRest = async (initial: FlagsConfiguration, late: boolean): Promise<void> => {
    initial.progressiveLoad?.start()
    const loaded = await initial.progressiveLoad?.done
    if (!loaded) return
    if (!current()) {
      // The update was replaced while flags were still pending: do not leave them pending.
      if (!late && host.flagsConfiguration === initial) {
        host.flagsConfiguration = markIncomplete(host, initial)
        host.configurationRevision++
        host.scheduleAgeLimits()
      }
      return
    }
    if (loaded.outcome === 'partial') {
      cut(initial, late)
      return
    }
    if (!late && host.flagsConfiguration !== initial) {
      tracker.settle('superseded')
      return
    }
    const requestedAt = host.requestedAt.get(initial)
    if (requestedAt !== undefined) host.requestedAt.set(loaded.config, requestedAt)
    if (host.authorizedFlags.has(initial)) host.authorizedFlags.add(loaded.config)
    host.persistFlagsConfiguration(loaded.config, context, signal, assignmentToken, debug)
    if (await adopt(loaded.config)) tracker.settle('complete')
    else if (late) tracker.settle('cached')
  }

  if (late) {
    void late.then(async (lateConfig) => {
      if (!current()) return
      if (!lateConfig?.precomputed) {
        host.lifecycleTelemetry?.providerError()
        degrade()
        if (afterInitTimeout && !keepsComplete) {
          const error = new GeneralError('The flag configuration stream ended before the initial flags')
          host.events.emit(ProviderEvents.Error, { error, message: error.message, errorCode: error.code })
        }
        tracker.settle(keepsComplete ? 'partial' : afterInitTimeout && !host.flagsConfiguration ? 'failed' : 'cached')
      } else if (lateConfig.progressiveLoad) {
        if (afterInitTimeout && !keepsComplete && host.configuration?.progressive?.readyWhen === 'initialFlagsLoaded') {
          if (await adopt(lateConfig, false)) await loadRest(lateConfig, false)
          else tracker.settle('failed')
        } else await loadRest(lateConfig, true)
      } else {
        host.persistFlagsConfiguration(lateConfig, context, signal, assignmentToken, debug)
        tracker.settle((await adopt(lateConfig)) ? 'complete' : 'cached')
      }
    })
    return
  }
  if (installed) void loadRest(installed, false)
}

function wait<T>(signal: AbortSignal, promise: PromiseLike<T> | T): Promise<T> {
  return new Promise((resolve, reject) => {
    // Handle `promise` first: an already aborted signal throws below, and its later rejection would go unhandled.
    Promise.resolve(promise).then(resolve, reject)
    signal.throwIfAborted()
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

export type RetrievedFlags = {
  config: FlagsConfiguration
  fromCache: boolean
  source: string
  streamOutcome?: 'complete' | 'partial'
  initialStream?: boolean
  cutError?: Error
  late?: Promise<FlagsConfiguration | undefined>
  deferred?: boolean
}

const INITIAL_FETCH_TIMEOUT = Symbol('initial fetch timeout')
const INIT_TIMEOUT = Symbol('init timeout')

/** Fixed, not an option. Covers both `providerReadyWhen` modes, from the request of the first initialization. */
export const INIT_TIMEOUT_MS = 5000

/**
 * A same-context refresh that stalls after its initial flags goes STALE when the init timeout fires (true), or only when
 * the idle timeout aborts the stream (false).
 */
const REFRESH_STALE_AT_INIT_TIMEOUT = true

type InitTimeout = { expired: Promise<typeof INIT_TIMEOUT>; clear(): void }
const initTimeouts = new WeakMap<AbortSignal, InitTimeout>()

function startInitTimeout(signal: AbortSignal): InitTimeout {
  let timer: ReturnType<typeof setTimeout> | undefined
  const clear = () => {
    clearTimeout(timer)
    initTimeouts.delete(signal)
    signal.removeEventListener('abort', clear)
  }
  const expired = new Promise<typeof INIT_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(INIT_TIMEOUT), INIT_TIMEOUT_MS)
  })
  signal.addEventListener('abort', clear, { once: true })
  const init = { expired, clear }
  initTimeouts.set(signal, init)
  return init
}

/** Rejecting initialize() puts the provider in ERROR and bounds the wait; `deferred` keeps allFlagsLoaded() pending. */
function initTimeoutError(): Error {
  return Object.assign(new GeneralError(`The flag configuration did not load within ${INIT_TIMEOUT_MS} ms`), {
    deferred: true,
  })
}

type Pending = {
  context: EvaluationContext
  signal: AbortSignal
  requestedAt: number
  assignmentToken: unknown
  keepsComplete?: boolean
  /** Aborts the request this stream belongs to. */
  abortFetch?: (reason: Error) => void
  /** When the last byte of that request arrived, or the request started. */
  lastByteAt?: () => number
}

/** Keeps reading after the init timeout: the flags that make the provider ready move it from ERROR to READY. */
function continueAfterInitTimeout(
  host: ProgressiveHost,
  a: Pending,
  flags: Promise<FlagsConfiguration | undefined>,
  revision: number
): void {
  let late = flags.then(
    (config) => {
      if (config) {
        host.requestedAt.set(config, a.requestedAt)
        if (a.assignmentToken !== undefined) host.authorizedFlags.add(config)
      }
      return config
    },
    () => undefined
  )
  // The transport times idle only after the initial flags. Until then a kept configuration is read for at most
  // streamIdleTimeoutMs from the request, and then the stream is aborted.
  const idleMs = host.configuration?.progressive?.streamIdleTimeoutMs
  if (a.keepsComplete && a.abortFetch && idleMs !== undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const lastByteAt = a.lastByteAt ?? (() => a.requestedAt)
    const idle = new Promise<undefined>((resolve) => {
      const arm = () => {
        timer = setTimeout(
          () => {
            if (performance.now() - lastByteAt() < idleMs) return arm()
            a.abortFetch?.(new Error('Configuration stream was idle'))
            resolve(undefined)
          },
          Math.max(0, idleMs - (performance.now() - lastByteAt()))
        )
      }
      arm()
    })
    late = Promise.race([late, idle]).finally(() => clearTimeout(timer))
  }
  trackProgressiveLoad(host, undefined, late, host.loadTracker, {
    context: a.context,
    signal: a.signal,
    assignmentToken: a.assignmentToken,
    revision,
    afterInitTimeout: true,
    keepsComplete: a.keepsComplete,
  })
}

export type CacheLookup = {
  retainedConfig: FlagsConfiguration | undefined
  cachedConfig: Promise<FlagsConfiguration | undefined> | undefined
  canUse: (config: FlagsConfiguration | undefined) => boolean
}

/** The complete configuration that can be served now: the one in use, or else the persisted one. */
async function usableCache(
  host: ProgressiveHost,
  signal: AbortSignal,
  lookup: CacheLookup
): Promise<FlagsConfiguration | undefined> {
  const found = await wait(
    signal,
    lookup.canUse(lookup.retainedConfig) ? lookup.retainedConfig : lookup.cachedConfig
  ).catch((error) => {
    if (signal.aborted) throw error
  })
  return found && lookup.canUse(found) && !found.precomputed?.progressive && host.expireLeft(found) > 0 && !host.expired
    ? found
    : undefined
}

/**
 * Waits for the first flags of an initialization. When they take longer than `initialFetchTimeoutMs`, serves usable
 * cached flags and hands the slow fetch back as `late`. When READY has not happened after `INIT_TIMEOUT_MS`, throws
 * and keeps reading in the background.
 */
export async function awaitFirstFlags(
  host: ProgressiveHost,
  a: {
    fetching: Promise<FlagsConfiguration>
    trigger: string
    signal: AbortSignal
    requestedAt: number
    assignmentToken: unknown
    sourceOf: (config: FlagsConfiguration) => string
    abortFetch?: (reason: Error) => void
    lastByteAt?: () => number
  } & CacheLookup
): Promise<{ config: FlagsConfiguration } | { result: RetrievedFlags }> {
  const { fetching, signal } = a
  const debug = debugForSignal(signal)
  const progressive = host.configuration?.progressive
  if (!progressive) return { config: await fetching }
  const init = startInitTimeout(signal)
  const revision = host.contextRevision
  const untilInit = async <T>(promise: Promise<T>): Promise<T> => {
    const settled = await wait(signal, Promise.race([promise, init.expired]))
    if (settled === INIT_TIMEOUT) {
      const retained = a.retainedConfig
      const keepsComplete =
        a.trigger !== 'initialization' &&
        a.canUse(retained) &&
        !!retained?.precomputed &&
        !retained.precomputed.progressive &&
        !host.expired &&
        host.expireLeft(retained) > 0
      continueAfterInitTimeout(
        host,
        { ...a, context: host.requestedEvaluationContext, keepsComplete },
        fetching,
        revision
      )
      throw initTimeoutError()
    }
    return settled
  }
  // The first-fetch timeout serves a cache only on a first initialization, and runs until the mode's READY condition.
  const servesCacheEarly = a.trigger === 'initialization' && progressive.initialFetchTimeoutMs > 0
  const untilReady =
    servesCacheEarly && progressive.readyWhen === 'allFlagsLoaded'
      ? fetching.then(async (config) => {
          config.progressiveLoad?.start()
          await config.progressiveLoad?.done
          return config
        })
      : fetching
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const first = await untilInit(
      Promise.race([
        untilReady,
        new Promise<typeof INITIAL_FETCH_TIMEOUT>((resolve) => {
          if (servesCacheEarly)
            timer = setTimeout(() => resolve(INITIAL_FETCH_TIMEOUT), progressive.initialFetchTimeoutMs)
        }),
      ])
    ).finally(() => clearTimeout(timer))
    if (first !== INITIAL_FETCH_TIMEOUT) {
      if (!first.progressiveLoad) init.clear()
      return { config: first }
    }
    const fallback = await usableCache(host, signal, a)
    if (fallback) {
      if (
        a.sourceOf(fallback) === 'indexeddb' &&
        (fallback as { assignmentAuthorized?: boolean }).assignmentAuthorized !== false
      )
        host.authorizedFlags.add(fallback)
      debug.event('cache.fallback', () => ({
        error: 'initial_fetch_timeout',
        requestedContext: host.requestedEvaluationContext,
        ...configurationDebugFields(fallback),
        source: a.sourceOf(fallback),
      }))
      const late = fetching.then(
        (lateConfig) => {
          host.requestedAt.set(lateConfig, a.requestedAt)
          if (a.assignmentToken !== undefined) host.authorizedFlags.add(lateConfig)
          return lateConfig
        },
        () => undefined
      )
      init.clear()
      return { result: { config: fallback, fromCache: true, source: a.sourceOf(fallback), late } }
    }
    const config = await untilInit(fetching)
    if (!config.progressiveLoad) init.clear()
    return { config }
  } catch (error) {
    init.clear()
    throw error
  }
}

/**
 * Reads the rest of a stream that has delivered its initial flags, and persists the full configuration. With
 * `allFlagsLoaded` the provider is ready only then, so the init timeout can still fire here.
 */
export async function finishStream(
  host: ProgressiveHost,
  config: FlagsConfiguration,
  signal: AbortSignal,
  trigger: string,
  cache: CacheLookup
): Promise<RetrievedFlags> {
  const init = initTimeouts.get(signal)
  // A cut never replaces a complete, usable configuration for the same context. A refresh also waits for the full
  // stream instead of installing the initial flags over it.
  const current = host.flagsConfiguration
  const sameContext = JSON.stringify(current?.precomputed?.context) === JSON.stringify(config.precomputed?.context)
  const keepsCurrent = () =>
    !!current?.precomputed &&
    !current.precomputed.progressive &&
    !host.servingCache &&
    !host.expired &&
    host.expireLeft(current) > 0 &&
    sameContext
  const refresh = keepsCurrent() && trigger !== 'initialization'
  // The initial flags are not persisted: the cache only ever holds a full configuration.
  if (!refresh && host.configuration?.progressive?.readyWhen === 'initialFlagsLoaded') {
    init?.clear()
    const cached = await usableCache(host, signal, cache)
    return { config: cached ? overlayCached(host, cached, config) : config, fromCache: false, source: 'network' }
  }
  config.progressiveLoad?.start()
  const revision = host.contextRevision
  const done = config.progressiveLoad?.done as Promise<ProgressiveLoadResult>
  const requestedAt = host.requestedAt.get(config) as number
  const assignmentToken = host.authorizedFlags.has(config) ? true : undefined
  const context = host.requestedEvaluationContext
  let loaded: ProgressiveLoadResult
  try {
    const settled = await wait(
      signal,
      init && (!refresh || REFRESH_STALE_AT_INIT_TIMEOUT) ? Promise.race([done, init.expired]) : done
    )
    if (settled === INIT_TIMEOUT) {
      continueAfterInitTimeout(
        host,
        { context, signal, requestedAt, assignmentToken, keepsComplete: refresh },
        Promise.resolve(config),
        revision
      )
      throw initTimeoutError()
    }
    loaded = settled
  } catch (error) {
    init?.clear()
    throw error
  }
  init?.clear()
  if (loaded.outcome === 'complete') {
    host.requestedAt.set(loaded.config, requestedAt)
    if (assignmentToken !== undefined) host.authorizedFlags.add(loaded.config)
    host.persistFlagsConfiguration(loaded.config, context, signal, assignmentToken, debugForSignal(signal))
    return {
      config: loaded.config,
      fromCache: false,
      source: 'network',
      streamOutcome: 'complete',
    }
  }
  // Flags that expired while the stream was open are no longer worth keeping over the initial flags.
  if (keepsCurrent()) {
    host.loadTracker.settle('partial')
    throw new GeneralError(INCOMPLETE_MESSAGE)
  }
  // The stored configuration stays in use: the provider settles 'cached' and keeps reason CACHED.
  if (await usableCache(host, signal, cache))
    throw Object.assign(new GeneralError(INCOMPLETE_MESSAGE), { servesCache: true })
  // A context change has no flags to fall back on: the cut fails it, and the initial flags are not installed.
  if (trigger !== 'initialization' && current?.precomputed && !sameContext) {
    host.loadTracker.settle('partial')
    throw new GeneralError(INCOMPLETE_MESSAGE)
  }
  return {
    config: markIncomplete(host, config),
    fromCache: false,
    source: 'network',
    streamOutcome: 'partial',
    initialStream: trigger === 'initialization',
    cutError: new GeneralError(INCOMPLETE_MESSAGE),
  }
}
