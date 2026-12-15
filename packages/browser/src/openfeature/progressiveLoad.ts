import type { AllFlagsLoadedTracker, FlagsConfiguration, ProgressiveLoadResult } from '@datadog/flagging-core'
import { type EvaluationContext, ProviderEvents, ProviderStatus } from '@openfeature/web-sdk'
import { configurationDebugFields, type DebugLogger, debugForSignal } from '../debug'
import type { ResolvedProgressiveLoading } from '../domain/progressive-options'

/**
 * The provider's own state, which this module reads and writes. The provider passes itself, so the members are
 * private in its class: keep this list in step with them.
 */
export interface ProgressiveHost {
  status: ProviderStatus
  events: { emit(event: ProviderEvents): void }
  configuration?: { progressive?: ResolvedProgressiveLoading }
  contextRevision: number
  configurationRevision: number
  configurationSource: string
  flagsConfiguration: FlagsConfiguration | undefined
  evaluationContext: EvaluationContext | undefined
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
 * were served meanwhile.
 */
export function trackProgressiveLoad(
  host: ProgressiveHost,
  installed: FlagsConfiguration,
  late: Promise<FlagsConfiguration | undefined> | undefined,
  tracker: AllFlagsLoadedTracker,
  update: { context: EvaluationContext; signal: AbortSignal; assignmentToken: unknown; revision: number }
): void {
  const { context, signal, assignmentToken, revision } = update
  const current = () => !signal.aborted && host.contextRevision === revision
  const debug = debugForSignal(signal)
  const degrade = () => {
    host.servingCache = false
    host.markDegraded()
    if (host.status !== ProviderStatus.READY) return
    host.status = ProviderStatus.STALE
    host.events.emit(ProviderEvents.Stale)
  }
  const adopt = async (next: FlagsConfiguration): Promise<boolean> => {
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
    host.events.emit(ProviderEvents.ConfigurationChanged)
    if (stale && previousState === ProviderStatus.READY) host.events.emit(ProviderEvents.Stale)
    else if (host.status === ProviderStatus.READY && previousState !== ProviderStatus.READY) {
      host.needsReady = false
      host.events.emit(ProviderEvents.Ready)
    }
    return true
  }
  const cut = (initial: FlagsConfiguration, late: boolean) => {
    if (late) {
      degrade()
      return
    }
    if (host.flagsConfiguration !== initial) {
      tracker.settle('superseded')
      return
    }
    host.flagsConfiguration = markIncomplete(host, initial)
    host.configurationRevision++
    host.scheduleAgeLimits()
    degrade()
    host.events.emit(ProviderEvents.ConfigurationChanged)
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
  }

  if (late) {
    void late.then(async (lateConfig) => {
      if (!current()) return
      if (!lateConfig?.precomputed) {
        host.lifecycleTelemetry?.providerError()
        degrade()
      } else if (lateConfig.progressiveLoad) await loadRest(lateConfig, true)
      else {
        host.persistFlagsConfiguration(lateConfig, context, signal, assignmentToken, debug)
        await adopt(lateConfig)
      }
    })
    return
  }
  void loadRest(installed, false)
}

type Wait = <T>(signal: AbortSignal, promise: PromiseLike<T> | T) => Promise<T>

export type RetrievedFlags = {
  config: FlagsConfiguration
  fromCache: boolean
  source: string
  streamOutcome?: 'complete' | 'partial'
  late?: Promise<FlagsConfiguration | undefined>
}

const INITIAL_FETCH_TIMEOUT = Symbol('initial fetch timeout')

/**
 * Waits for the first flags of an initialization. When they take longer than `initialFetchTimeoutMs`, serves usable
 * cached flags and hands the slow fetch back as `late`.
 */
export async function awaitFirstFlags(
  host: ProgressiveHost,
  a: {
    fetching: Promise<FlagsConfiguration>
    trigger: string
    context: EvaluationContext
    signal: AbortSignal
    requestedAt: number
    assignmentToken: unknown
    retainedConfig: FlagsConfiguration | undefined
    cachedConfig: Promise<FlagsConfiguration | undefined> | undefined
    canUse: (config: FlagsConfiguration | undefined) => boolean
    sourceOf: (config: FlagsConfiguration) => string
    wait: Wait
    debug: DebugLogger
  }
): Promise<{ config: FlagsConfiguration } | { result: RetrievedFlags }> {
  const { fetching, signal, wait, debug } = a
  const progressive = host.configuration?.progressive
  if (!(a.trigger === 'initialization' && progressive && progressive.initialFetchTimeoutMs > 0))
    return { config: await fetching }
  let timer: ReturnType<typeof setTimeout> | undefined
  const first = await wait(
    signal,
    Promise.race([
      fetching,
      new Promise<typeof INITIAL_FETCH_TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(INITIAL_FETCH_TIMEOUT), progressive.initialFetchTimeoutMs)
      }),
    ])
  ).finally(() => clearTimeout(timer))
  if (first !== INITIAL_FETCH_TIMEOUT) return { config: first }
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
      requestedContext: a.context,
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
    return { result: { config: fallback, fromCache: true, source: a.sourceOf(fallback), late } }
  }
  return { config: await fetching }
}

/** Reads the rest of a stream that has delivered its initial flags, and persists the full configuration. */
export async function finishStream(
  host: ProgressiveHost,
  config: FlagsConfiguration,
  done: Promise<ProgressiveLoadResult>,
  a: {
    context: EvaluationContext
    signal: AbortSignal
    requestedAt: number
    assignmentToken: unknown
    wait: Wait
    debug: DebugLogger
  }
): Promise<RetrievedFlags> {
  // The initial flags are not persisted: the cache only ever holds a full configuration.
  if (host.configuration?.progressive?.readyWhen === 'initialFlagsLoaded')
    return { config, fromCache: false, source: 'network' }
  const loaded = await a.wait(a.signal, done)
  if (loaded.outcome === 'complete') {
    host.requestedAt.set(loaded.config, a.requestedAt)
    if (a.assignmentToken !== undefined) host.authorizedFlags.add(loaded.config)
    host.persistFlagsConfiguration(loaded.config, a.context, a.signal, a.assignmentToken, a.debug)
    return { config: loaded.config, fromCache: false, source: 'network', streamOutcome: 'complete' }
  }
  return { config: markIncomplete(host, config), fromCache: false, source: 'network', streamOutcome: 'partial' }
}
