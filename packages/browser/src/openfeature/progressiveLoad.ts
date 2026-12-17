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
  maybeClearExposureCache(config: FlagsConfiguration, options: { signal: AbortSignal }): Promise<void>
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

/** The initial flags of a stream that was cut: the flags that arrived stay in use, the others will not come. */
export function markIncomplete(host: ProgressiveHost, config: FlagsConfiguration): FlagsConfiguration {
  const { progressiveLoad: _progressiveLoad, ...rest } = config
  const incomplete: FlagsConfiguration = config.precomputed
    ? { ...rest, precomputed: { ...config.precomputed, progressive: { state: 'incomplete' } } }
    : rest
  const requestedAt = host.requestedAt.get(config)
  if (requestedAt !== undefined) host.requestedAt.set(incomplete, requestedAt)
  if (host.authorizedFlags.has(config)) host.authorizedFlags.add(incomplete)
  return incomplete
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
  }
): void {
  const { context, signal, assignmentToken, revision, afterInitTimeout } = update
  const current = () => !signal.aborted && host.contextRevision === revision
  const debug = debugForSignal(signal)
  const degrade = () => {
    host.servingCache = false
    host.markDegraded()
    if (host.status !== ProviderStatus.READY) return
    host.status = ProviderStatus.STALE
    host.events.emit(ProviderEvents.Stale)
  }
  const adopt = async (next: FlagsConfiguration, changed = true): Promise<boolean> => {
    try {
      await host.maybeClearExposureCache(next, { signal })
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
  const cut = (initial: FlagsConfiguration, late: boolean) => {
    if (late && host.flagsConfiguration) {
      degrade()
      tracker.settle('partial')
      return
    }
    if (!late && host.flagsConfiguration !== initial) {
      tracker.settle('superseded')
      return
    }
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
        if (afterInitTimeout) {
          const error = new GeneralError('The flag configuration stream ended before the initial flags')
          host.events.emit(ProviderEvents.Error, { error, message: error.message, errorCode: error.code })
        }
        tracker.settle(afterInitTimeout && !host.flagsConfiguration ? 'failed' : 'cached')
      } else if (lateConfig.progressiveLoad) {
        if (afterInitTimeout && host.configuration?.progressive?.readyWhen === 'initialFlagsLoaded') {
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
}

/** Keeps reading after the init timeout: the flags that make the provider ready move it from ERROR to READY. */
function continueAfterInitTimeout(
  host: ProgressiveHost,
  a: Pending,
  flags: Promise<FlagsConfiguration | undefined>,
  revision: number
): void {
  const late = flags.then(
    (config) => {
      if (config) {
        host.requestedAt.set(config, a.requestedAt)
        if (a.assignmentToken !== undefined) host.authorizedFlags.add(config)
      }
      return config
    },
    () => undefined
  )
  trackProgressiveLoad(host, undefined, late, host.loadTracker, {
    context: a.context,
    signal: a.signal,
    assignmentToken: a.assignmentToken,
    revision,
    afterInitTimeout: true,
  })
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
    retainedConfig: FlagsConfiguration | undefined
    cachedConfig: Promise<FlagsConfiguration | undefined> | undefined
    canUse: (config: FlagsConfiguration | undefined) => boolean
    sourceOf: (config: FlagsConfiguration) => string
  }
): Promise<{ config: FlagsConfiguration } | { result: RetrievedFlags }> {
  const { fetching, signal } = a
  const debug = debugForSignal(signal)
  const progressive = host.configuration?.progressive
  if (!(a.trigger === 'initialization' && progressive)) return { config: await fetching }
  const init = startInitTimeout(signal)
  const revision = host.contextRevision
  const untilInit = async <T>(promise: Promise<T>): Promise<T> => {
    const settled = await wait(signal, Promise.race([promise, init.expired]))
    if (settled === INIT_TIMEOUT) {
      continueAfterInitTimeout(host, { ...a, context: host.requestedEvaluationContext }, fetching, revision)
      throw initTimeoutError()
    }
    return settled
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const first = await untilInit(
      Promise.race([
        fetching,
        new Promise<typeof INITIAL_FETCH_TIMEOUT>((resolve) => {
          if (progressive.initialFetchTimeoutMs > 0)
            timer = setTimeout(() => resolve(INITIAL_FETCH_TIMEOUT), progressive.initialFetchTimeoutMs)
        }),
      ])
    ).finally(() => clearTimeout(timer))
    if (first !== INITIAL_FETCH_TIMEOUT) {
      if (!first.progressiveLoad) init.clear()
      return { config: first }
    }
    const fallback = await wait(signal, a.canUse(a.retainedConfig) ? a.retainedConfig : a.cachedConfig)
    if (
      fallback &&
      a.canUse(fallback) &&
      !fallback.precomputed?.progressive &&
      host.expireLeft(fallback) > 0 &&
      !host.expired
    ) {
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
  trigger: string
): Promise<RetrievedFlags> {
  const init = initTimeouts.get(signal)
  // A cut never replaces a complete, usable configuration for the same context. A refresh also waits for the full
  // stream instead of installing the initial flags over it.
  const current = host.flagsConfiguration
  const keepsCurrent =
    !!current?.precomputed &&
    !current.precomputed.progressive &&
    host.expireLeft(current) > 0 &&
    JSON.stringify(current.precomputed.context) === JSON.stringify(config.precomputed?.context)
  const refresh = keepsCurrent && trigger !== 'initialization'
  // The initial flags are not persisted: the cache only ever holds a full configuration.
  if (!refresh && host.configuration?.progressive?.readyWhen === 'initialFlagsLoaded') {
    init?.clear()
    return { config, fromCache: false, source: 'network' }
  }
  const revision = host.contextRevision
  const done = config.progressiveLoad?.done as Promise<ProgressiveLoadResult>
  const requestedAt = host.requestedAt.get(config) as number
  const assignmentToken = host.authorizedFlags.has(config) ? true : undefined
  const context = host.requestedEvaluationContext
  let loaded: ProgressiveLoadResult
  try {
    const settled = await wait(signal, init ? Promise.race([done, init.expired]) : done)
    if (settled === INIT_TIMEOUT) {
      continueAfterInitTimeout(
        host,
        { context, signal, requestedAt, assignmentToken },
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
  if (keepsCurrent) {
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
