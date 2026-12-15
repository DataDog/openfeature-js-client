import { display } from '@datadog/browser-core'
import type { EvaluationDiagnostics } from '@datadog/flagging-core'
import {
  type AllFlagsLoadedOutcome,
  type AllFlagsLoadedTracker,
  type AssignmentCache,
  acknowledgesExperimentationOptOut,
  canonicalizeFlagSelection,
  configMatchesContext,
  createAllFlagsLoadedTracker,
  type EnvironmentIdentity,
  evaluatePrecomputedConfiguration,
  experimentationOptOutPolicy,
  type FlagsConfiguration,
  type FlagTypeToValue,
  INVALID_EXPERIMENTATION_OPT_OUT,
  precomputedEnvironmentIdentity,
  withEnvironmentIdentity,
} from '@datadog/flagging-core'
import type {
  EvaluationContext,
  FlagValueType,
  Hook,
  Logger,
  ProviderMetadata,
  ResolutionDetails,
} from '@openfeature/web-sdk'
import {
  ErrorCode,
  GeneralError,
  InvalidContextError,
  ProviderEvents,
  ProviderStatus,
  StandardResolutionReasons,
} from '@openfeature/web-sdk'
import { clearStoredEntries } from '../cache/clear-cached-data'
import { hasIndexedDB } from '../cache/helpers'
import { flagsCacheKeyMatcher, IndexedDBFlagsCache } from '../cache/indexeddb-flags-cache'
import {
  bindDebugSignal,
  configurationDebugFields,
  configurationSummaryFields,
  type DebugLogger,
  debugForSignal,
  registerDebugLogger,
} from '../debug'
import {
  ASSIGNMENT_AUTHORIZATION_FAILED,
  extractAssignmentToken,
  normalizeAssignmentToken,
} from '../domain/assignment-token'
import {
  type FlaggingConfiguration,
  type FlaggingInitConfiguration,
  validateAndBuildFlaggingConfiguration,
} from '../domain/configuration'
import { createRequestDiagnostics, type FetchTrigger } from '../transport/requestDiagnostics'
import { cloneSigningContext, signingContextKey } from '../transport/responseSigning/context'
import { ResponseVerificationError } from '../transport/responseSigning/controller'
import { toProviderErrorEvent } from './error-event'
import {
  bindEvaluationTelemetryResult,
  createEvaluationTelemetryPolicy,
  type EvaluationTelemetryPolicy,
} from './evaluation-telemetry-policy'
import { ExperimentationOptOutMode, getExperimentationOptOutMode } from './experimentation-opt-out'
import { registerDatadogProvider } from './exposure-scope'
import { stampExposureCacheVerdict } from './exposures'
import { createFlagEvaluationTransport, type FlagEvaluationTransport } from './flagEvaluationTransport'
import { createLifecycleTelemetry } from './lifecycleTelemetry'
import { DatadogProviderBase } from './provider-base'
import { createProviderTracking, type ProviderTracking } from './provider-tracking'
import { enrichEvaluationContextWithRumUser } from './rumIntegration'
import { omitEvaluationTimestamp } from './stable-flag-metadata'
import { runTrackingLifecycleOperation } from './tracking'

/**
 * @deprecated Use FlaggingInitConfiguration instead
 */
export type DatadogProviderOptions = FlaggingInitConfiguration

/**
 * Wait for `promise` to resolve but automatically cancel the promise
 * if `signal` aborts.
 *
 * Note: it does not abort the `promise` itself and it will continue
 * running in the "background." Prefer native signal-aware interfaces
 * when possible and use `waitWithAbort` as a hacky way to interrupt
 * otherwise non-interruptible promises.
 */
function waitWithAbort<T>(signal: AbortSignal, promise: PromiseLike<T> | T): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    Promise.resolve(promise).then(resolve, reject)
  })
}

/** How long the `refetchAfter` check waits for the persisted cache before it sends the request. */
const FRESH_CACHE_READ_BUDGET_MS = 100
const FRESH_CACHE_READ_TIMEOUT = Symbol('fresh cache read timeout')
const INITIAL_FETCH_TIMEOUT = Symbol('initial fetch timeout')

/**
 * Stored flags, marked with whether they were downloaded with an assignment token. `refetchAfter` does not reuse flags
 * downloaded with a token for a request without one: that request goes to the server.
 */
type StoredFlagsConfiguration = FlagsConfiguration & { assignmentAuthorized?: boolean }

const EXPIRED_MESSAGE = 'The flags are older than expireAfter'
const INCOMPLETE_MESSAGE = 'The flag configuration stream ended before all flags were loaded'
const STALE_AFTER_MESSAGE =
  'Flags reached `staleAfter`. The client serves them with reason STALE until a new response arrives.'

// We need to use a class here to properly implement the OpenFeature Provider interface
// which requires class methods and properties. This is a valid exception to the no-classes rule.
/* eslint-disable-next-line no-restricted-syntax */
export class DatadogProvider extends DatadogProviderBase {
  readonly metadata: ProviderMetadata = {
    name: 'datadog',
  }
  hooks?: Hook[]

  /** Provider-level configuration */
  private readonly configuration?: FlaggingConfiguration
  /** Selects the stored configurations that `clearCachedData` deletes. */
  private readonly clientToken: string

  /** Controls both directions of the provider's RUM integration. */
  private readonly isRumIntegrationEnabled: boolean
  private flagEvaluationTransport?: FlagEvaluationTransport
  private lifecycleTelemetry?: ReturnType<typeof createLifecycleTelemetry>
  private initializationStarted = false
  private verificationError: ResponseVerificationError | undefined
  private proofExpirySignaled = false
  /** Set when the flags in use are older than expireAfter. A new configuration clears it. */
  private expired = false
  /** Set when the flags in use are older than staleAfter. A new configuration clears it. */
  private staleReached = false
  private ageTimer: ReturnType<typeof setTimeout> | undefined
  /** Monotonic (`performance.now()`) deadlines of the flags in use. */
  private staleDeadline = Number.POSITIVE_INFINITY
  private expireDeadline = Number.POSITIVE_INFINITY
  /** The time each configuration counts its age from: its stored fetch time, or its first use without one. */
  private readonly receivedAt = new WeakMap<FlagsConfiguration, number>()
  /** Monotonic time at which the request for each downloaded configuration was sent. */
  private readonly requestedAt = new WeakMap<FlagsConfiguration, number>()
  /**
   * Flags downloaded with an assignment token, or kept after an authorization rejection. `refetchAfter` does not
   * reuse them: the next request without a token goes to the server.
   */
  private readonly authorizedFlags = new WeakSet<FlagsConfiguration>()
  #allFlagsLoaded = createAllFlagsLoadedTracker()
  #allFlagsLoadedInUse = false
  /** The flags in use are cached ones, served as READY while the first fetch is still running. */
  #servingCache = false
  /** Set when a progressive provider left READY for STALE or ERROR: the next usable configuration emits READY. */
  #needsReady = false

  // TODO: Migrate this manual context plumbing to a provider `before` hook once
  // @openfeature/web-sdk supports returned EvaluationContext values for web hooks.
  // Watch upstream packages/web/src/hooks/hook.ts for the before return changing from `void`,
  // and packages/web/src/client/internal/open-feature-client.ts for `beforeHooks` merging that
  // result before calling the resolver and subsequent hooks. Return this stored context, not a
  // fresh RUM lookup, so targeting, flag configuration, and telemetry stay on the same identity.
  /** Effective context associated with the active flags configuration. */
  private evaluationContext: EvaluationContext | undefined
  /** Request context used for tracking until a configuration has been accepted. */
  private requestedEvaluationContext: EvaluationContext = {}
  private readonly telemetryPolicy: EvaluationTelemetryPolicy
  private readonly experimentationOptOutMode: ExperimentationOptOutMode

  status: ProviderStatus

  private readonly requestDiagnostics: ReturnType<typeof createRequestDiagnostics>

  // Token-bearing requests and explicit rejections require subject matching.
  // Retain this boundary across failures/close while the old assignments remain.
  private assignmentSubjectIsolationRequired = false
  private flagsConfiguration: FlagsConfiguration | undefined
  // Separate from observation/bootstrap/persistence: only this provider can establish verification.
  private verifiedConfiguration: FlagsConfiguration | undefined
  private flagsCache: IndexedDBFlagsCache | undefined

  private exposureCache: AssignmentCache | undefined
  private exposureCacheReady: Promise<void> | undefined
  private readonly tracking: ProviderTracking

  /**
   * OpenFeature derives provider status from the last context change to settle.
   * Superseded operations follow `latestContextUpdate` so overlapping calls settle
   * with the latest result. On close, a settled promise lets aborted calls finish.
   *
   * `#pendingContext` stores the effective context key and normalized assignment
   * token so equivalent updates can join a pending download.
   * Publish the new operation before emitting Reconciling, aborting the previous
   * operation, or calling fetch, since those callbacks can start another update.
   */
  private latestContextUpdate: Promise<void> = Promise.resolve()
  #pendingContext: { key: string; assignmentToken: string | undefined } | undefined
  private contextUpdateAbortController: AbortController = new AbortController()

  constructor(options: FlaggingInitConfiguration) {
    super(options)
    registerDebugLogger(this.metadata, this.debug)
    this.experimentationOptOutMode = getExperimentationOptOutMode(options, this.debug)
    this.requestDiagnostics = createRequestDiagnostics()
    this.configuration = validateAndBuildFlaggingConfiguration(options, this.debug)
    this.clientToken = options.clientToken
    const getTrackingContext = () => this.effectiveTrackingContext()
    this.telemetryPolicy = createEvaluationTelemetryPolicy(this.metadata, options, getTrackingContext)
    registerDatadogProvider(this.metadata, options.recordExposures !== false)

    this.isRumIntegrationEnabled = options.enableRumFeatureFlagTracking ?? true
    this.tracking = createProviderTracking({
      options,
      configuration: this.configuration,
      enabledByDefault: true,
      getTransport: () => this.flagEvaluationTransport,
      getTrackingContext,
      telemetryPolicy: this.telemetryPolicy,
      debug: this.debug,
    })
    this.hooks = this.tracking.hooks
    this.exposureCache = this.tracking.exposureCache

    const signing = this.configuration?.responseSigning
    if (hasIndexedDB() && signing?.mode !== 'required') {
      this.flagsCache = new IndexedDBFlagsCache(
        options.clientToken,
        canonicalizeFlagSelection(options.flagSelection).selection,
        // Bound: the cache calls it without the controller as `this`.
        signing && (() => signing.cacheNamespace()),
        this.debug
      )
    }

    this.flagsConfiguration =
      this.configuration?.responseSigning?.mode === 'required' ? undefined : options.initialFlagsConfiguration
    this.configurationSource = this.flagsConfiguration ? 'initial_configuration' : 'none'
    this.status = ProviderStatus.NOT_READY
    this.debug.event('cache.configured', () => ({
      cache: 'assignments',
      backend: this.flagsCache ? 'indexeddb' : 'memory',
      initialConfiguration: options.initialFlagsConfiguration,
      initialConfigurationAccepted: !!this.flagsConfiguration,
      signingMode: this.configuration?.responseSigning?.mode ?? 'off',
      persistence:
        this.configuration?.responseSigning?.mode === 'required'
          ? 'stored_assignments_are_not_verified_proofs'
          : 'context_matched',
    }))
  }

  private contextRevision = 0
  private configurationRevision = 0
  private configurationSource = 'none'
  private closed = false

  protected debugEvaluationFields(): Record<string, unknown> {
    return {
      ...configurationSummaryFields(this.flagsConfiguration),
      expirationPolicy:
        this.configuration?.responseSigning?.mode === 'required'
          ? 'verified_proof_expiry'
          : this.configuration?.expireAfter !== undefined
            ? 'expire_after'
            : 'no_sdk_ttl',
      staleAfterMs: this.configuration?.staleAfter,
      expireAfterMs: this.configuration?.expireAfter,
      refetchAfterMs: this.configuration?.refetchAfter,
      signingMode: this.configuration?.responseSigning?.mode ?? 'off',
      contextRevision: this.contextRevision,
      configurationRevision: this.configurationRevision,
      source: this.configurationSource,
      state: this.status,
      effectiveContext: this.evaluationContext,
      pendingContext: this.requestedEvaluationContext,
      closed: this.closed,
    }
  }

  async initialize(context: EvaluationContext = {}): Promise<void> {
    if (!this.initializationStarted) {
      this.initializationStarted = true
      try {
        if (this.configuration) {
          this.flagEvaluationTransport = createFlagEvaluationTransport(this.configuration)
          this.lifecycleTelemetry = createLifecycleTelemetry(this.configuration, this.flagEvaluationTransport)
        }
      } catch {
        // Diagnostic transport setup must not prevent flag evaluation.
      }
    }
    const telemetry = this.lifecycleTelemetry
    this.closed = false
    this.debug.event('init.started', () => ({ context, state: this.status }))
    this.exposureCacheReady = this.tracking.initialize()
    try {
      await this.setContext(context, 'initialization')
      this.debug.event('init.completed', () => this.debugEvaluationFields())
    } catch (error) {
      telemetry?.settle('failed')
      this.debug.event('init.failed', () => ({ error, ...this.debugEvaluationFields() }))
      throw error
    }
  }

  async onClose(): Promise<void> {
    this.closed = true
    this.#servingCache = false
    this.#allFlagsLoaded.settle('superseded')
    clearTimeout(this.ageTimer)
    this.ageTimer = undefined
    // A new initialize starts new episodes, so its fresh flags do not emit a second PROVIDER_READY.
    this.expired = false
    this.staleReached = false
    this.debug.event('shutdown.started', () => ({ state: this.status, contextRevision: this.contextRevision }))
    try {
      this.lifecycleTelemetry?.stop()
    } catch {
      // Diagnostic shutdown must not interrupt application shutdown.
    }
    // Aborted updates must not delegate to their own pending promise during shutdown.
    this.#pendingContext = undefined
    this.latestContextUpdate = Promise.resolve()
    this.contextUpdateAbortController.abort()
    try {
      await this.tracking.shutdown()
    } finally {
      await runTrackingLifecycleOperation(() => this.flagEvaluationTransport?.stop())
      this.flagEvaluationTransport = undefined
      this.lifecycleTelemetry = undefined
      this.initializationStarted = false
    }
    this.status = ProviderStatus.NOT_READY
    this.debug.event('shutdown.completed', () => ({
      state: this.status,
      assignmentsRetained: true,
      persistentCacheRetained: true,
      request: 'aborted',
      transportDrain: 'best_effort',
    }))
  }

  /**
   * Deletes the flag data that this provider stores in the browser: the stored flags for every evaluation context
   * of this client token, and the exposure deduplication cache. Use it when a user logs out or deletes the account.
   *
   * The call also removes the flags from memory and stops a context update in progress, because its response can
   * belong to the previous user. Until the next context update completes, evaluations return the default value with
   * error code `PROVIDER_NOT_READY`. OpenFeature has no event that sets a provider back to `NOT_READY`, so the
   * OpenFeature client status does not go back to `NOT_READY`. The call does not close the provider.
   *
   * The promise does not reject. If IndexedDB is not available or fails, the in-memory data is still removed.
   */
  async clearCachedData(): Promise<void> {
    this.debug.event('cache.clear_started', () => ({ state: this.status, contextRevision: this.contextRevision }))
    this.#allFlagsLoaded.settle('superseded')
    this.#servingCache = false
    // Aborted updates must not delegate to their own pending promise, and must not persist their response.
    this.latestContextUpdate = Promise.resolve()
    this.contextUpdateAbortController.abort(new DOMException('Cached flag data was cleared', 'AbortError'))
    this.contextUpdateAbortController = new AbortController()
    clearTimeout(this.ageTimer)
    this.ageTimer = undefined
    this.expired = false
    this.staleReached = false
    this.proofExpirySignaled = false
    this.verificationError = undefined
    this.flagsConfiguration = undefined
    this.verifiedConfiguration = undefined
    // No old assignments remain, so there is no previous subject to isolate.
    this.assignmentSubjectIsolationRequired = false
    this.evaluationContext = undefined
    this.requestedEvaluationContext = {}
    this.configurationSource = 'none'
    this.configurationRevision++
    const previousState = this.status
    this.status = ProviderStatus.NOT_READY
    this.debug.event('provider.state_changed', () => ({ previousState, state: this.status, reason: 'cache_cleared' }))
    // Components that show flag values evaluate again and get the defaults.
    this.events.emit(ProviderEvents.ConfigurationChanged)
    const clear = async (cache: string, operation: () => Promise<void> | void) => {
      try {
        await operation()
        this.debug.event('cache.clear_completed', () => ({ cache, persistent: hasIndexedDB() }))
      } catch (error) {
        // Storage failures must not reach the application. The in-memory data is already removed.
        this.debug.event('cache.clear_failed', () => ({ cache, error, action: 'memory_cleared' }))
      }
    }
    await Promise.all([
      clear('exposures', () => this.exposureCache?.clear()),
      clear('assignments', async () => {
        const signingNamespace = await this.configuration?.responseSigning?.cacheNamespace()
        await clearStoredEntries(flagsCacheKeyMatcher(this.clientToken, signingNamespace))
      }),
    ])
  }

  /**
   * Deletes all flag data that Datadog providers store in this browser origin, for all client tokens and users. It
   * does not need a provider instance, so it can run before initialization, for example when a user deletes the
   * account. It does not remove the flags that providers in use keep in memory: call `clearCachedData` on them to
   * remove these flags. The promise does not reject.
   */
  static async clearAllCachedData(): Promise<void> {
    try {
      await clearStoredEntries(() => true)
    } catch {
      // Storage failures must not reach the application.
    }
  }

  /**
   * Settles once the flags of the current context are fully loaded, or it is known they will not be: `complete`,
   * `partial` (the stream ended early), `cached` (cached flags were served), `superseded` (the context changed or the
   * provider closed first) or `failed` (no flags). It never rejects. Without `initialFlags` it settles `complete` once
   * the flags arrive.
   */
  public allFlagsLoaded(): Promise<AllFlagsLoadedOutcome> {
    return this.#allFlagsLoaded.promise
  }

  public onContextChange(_oldContext: EvaluationContext, context: EvaluationContext): Promise<void> {
    return this.setContext(context)
  }

  private setContext(context: EvaluationContext, trigger: FetchTrigger = 'context_change'): Promise<void> {
    const revision = ++this.contextRevision
    const debug = this.debug.child({ contextRevision: revision, requestId: revision })
    const { context: targetingContext, assignmentToken: suppliedToken } = extractAssignmentToken(context)
    const assignmentToken = normalizeAssignmentToken(suppliedToken)
    const effectiveContext = this.isRumIntegrationEnabled
      ? enrichEvaluationContextWithRumUser(targetingContext, debug)
      : targetingContext
    // RUM user attributes must never supply or restore an assignment credential.
    const { context: sanitizedContext } = extractAssignmentToken(effectiveContext)
    let evaluationContext = sanitizedContext
    let key: string | undefined
    try {
      const snapshot = cloneSigningContext(sanitizedContext, true)
      key = signingContextKey(snapshot)
      evaluationContext = snapshot
    } catch {
      // Skip coalescing and keep the normal request context for each transport.
      if (this.configuration?.responseSigning) evaluationContext = cloneSigningContext(sanitizedContext)
    }
    debug.event('context.accepted', () => ({
      rawContext: targetingContext,
      effectiveContext,
      previousRequestedContext: this.requestedEvaluationContext,
      assignmentContext: this.evaluationContext,
      trigger,
      closed: this.closed,
      targetingKeyPresent: !!evaluationContext.targetingKey,
    }))
    // Apply telemetry admission before the ordinary assignment refresh completes.
    this.telemetryPolicy.setContext(evaluationContext)
    const pending = this.#pendingContext
    if (!this.closed && pending && pending.key === key && pending.assignmentToken === assignmentToken) {
      const existingUpdate = this.latestContextUpdate
      debug.event('context.coalesced')
      return existingUpdate
    }

    if (this.#allFlagsLoadedInUse) {
      this.#allFlagsLoaded.settle('superseded')
      this.#allFlagsLoaded = createAllFlagsLoadedTracker()
    }
    this.#allFlagsLoadedInUse = true
    const tracker = this.#allFlagsLoaded

    this.requestedEvaluationContext = evaluationContext
    this.verificationError = undefined
    // Missing/unusable tokens preserve ordinary no-token behavior, but must not
    // remove a boundary already established by a request or server rejection.
    this.assignmentSubjectIsolationRequired ||= assignmentToken !== undefined

    const previousController = this.contextUpdateAbortController
    this.contextUpdateAbortController = new AbortController()

    const signal = this.contextUpdateAbortController.signal
    this.#pendingContext = key === undefined ? undefined : { key, assignmentToken }
    this.requestDiagnostics.accept(signal, trigger)
    bindDebugSignal(signal, debug)
    if (debug.enabled)
      signal.addEventListener(
        'abort',
        () =>
          debug.event('fetch.cancelled', () => ({
            reason: signal.reason,
            action: 'abort_signal',
            customTransportMayContinue: true,
          })),
        { once: true }
      )

    // Important: OF SDK awaits for all onContextChange calls to exit
    // before marking the provider as ready. Make sure to respect
    // `signal`, so we don't block OF SDK unnecessarily.
    // Publish the operation before synchronous event handlers or the custom fetch can reenter.
    let startFetch!: () => void
    const result = new Promise<Awaited<ReturnType<DatadogProvider['retrieveFlagsConfiguration']>>>(
      (resolve, reject) => {
        startFetch = () => {
          if (signal.aborted) reject(signal.reason)
          else resolve(this.retrieveFlagsConfiguration(evaluationContext, { signal, assignmentToken, trigger }))
        }
      }
    )
    const operation = result
      .then((result) =>
        // Preserve the existing timestamp-based reset for experiment reporting.
        // createdAt is a configuration timestamp, not an experiment revision.
        this.maybeClearExposureCache(result.config, { signal }).then(
          () => result,
          // Ignore exposure cache errors. They should not prevent us from using the latest configuration.
          (error) => {
            debug.event('cache.reset_failed', () => ({ cache: 'exposures', error, action: 'use_configuration' }))
            return result
          }
        )
      )
      .then(
        ({ config, fromCache, source, rejection, streamOutcome, late }) => {
          if (signal.aborted) {
            debug.event('configuration.discarded', () => ({
              reason: this.closed ? 'closed' : 'superseded',
              currentRevision: this.contextRevision,
            }))
            // Follow the newer update, or the settled promise installed by onClose.
            return this.latestContextUpdate
          }

          // If we get to here, we're the latest context update
          // call. We should update our state atomically here in a
          // single microtask (i.e., without any await/promise
          // scheduling).
          this.#pendingContext = undefined

          if (
            this.configuration?.responseSigning?.mode === 'required' &&
            !this.configuration.responseSigning.isVerified(config, evaluationContext)
          ) {
            debug.event('configuration.rejected', () => ({
              reason: 'expired_proof',
              stage: 'installation',
              action: 'retain_previous_configuration',
            }))
            debug.event('provider.state_changed', () => ({
              previousState: this.status,
              state: ProviderStatus.ERROR,
              reason: 'expired_proof',
            }))
            tracker.settle('failed')
            this.status = ProviderStatus.ERROR
            this.markDegraded()
            const error = new ResponseVerificationError('expired-proof')
            this.verificationError = error
            this.events.emit(ProviderEvents.Error, toProviderErrorEvent(error))
            throw error
          }
          if (!(this.expireLeft(config) > 0)) {
            debug.event('configuration.rejected', () => ({
              reason: 'expire_after',
              stage: 'installation',
              action: 'retain_previous_configuration',
            }))
            debug.event('provider.state_changed', () => ({
              previousState: this.status,
              state: ProviderStatus.ERROR,
              reason: 'expire_after',
            }))
            const signaled = this.expired
            tracker.settle('failed')
            this.expired = true
            this.status = ProviderStatus.ERROR
            this.markDegraded()
            // The fetch failure that fell back to these flags is still a provider error.
            if (fromCache && !late) this.lifecycleTelemetry?.providerError()
            // A typed authorization rejection is reported as itself, not as the age of its same-subject fallback.
            if (rejection) {
              this.assignmentSubjectIsolationRequired = true
              this.events.emit(ProviderEvents.Error, toProviderErrorEvent(rejection))
              throw rejection
            }
            const error = new GeneralError(EXPIRED_MESSAGE)
            // One expired PROVIDER_ERROR per episode: the timer or an evaluation may have signaled it already.
            if (!signaled) this.events.emit(ProviderEvents.Error, toProviderErrorEvent(error))
            throw error
          }
          const recoveredFromExpiry = this.proofExpirySignaled || this.expired
          this.proofExpirySignaled = false
          this.expired = false
          // A fallback to the flags in use keeps their soft episode; other flags start a new one.
          if (config !== this.flagsConfiguration) this.staleReached = false
          this.configurationRevision++
          this.configurationSource = source
          this.flagsConfiguration = config
          // Flags that are already past staleAfter are still served, with reason STALE.
          const stale = this.staleReached || !(this.staleLeft(config) > 0)
          if (stale && !this.staleReached) this.markStale()
          this.scheduleAgeLimits()
          if (this.configuration?.responseSigning?.isVerified(config, evaluationContext))
            this.verifiedConfiguration = config
          this.assignmentSubjectIsolationRequired = false
          // Same-subject fallback can have older attributes. Keep its original
          // context for evaluation and telemetry; do not relabel or re-cache it.
          this.evaluationContext = fromCache ? (config.precomputed?.context ?? evaluationContext) : evaluationContext
          const previousState = this.status
          const cut = streamOutcome === 'partial'
          this.status = cut
            ? ProviderStatus.ERROR
            : (fromCache && !late) || stale
              ? ProviderStatus.STALE
              : ProviderStatus.READY
          this.#servingCache = !!late && this.status === ProviderStatus.READY
          if (this.status !== ProviderStatus.READY) this.markDegraded()
          debug.event('configuration.installed', () => ({
            ...configurationDebugFields(config),
            source,
            configurationRevision: this.configurationRevision,
            fromCache,
          }))
          debug.event('provider.state_changed', () => ({
            previousState,
            state: this.status,
            source,
            configurationRevision: this.configurationRevision,
          }))
          // Report fallback errors only after the update survives cache reconciliation.
          if (fromCache && !late) this.lifecycleTelemetry?.providerError()
          this.lifecycleTelemetry?.settle(config.precomputed ? (fromCache ? 'cached_fallback' : 'ready') : 'failed')
          // The initial flags of a progressive load are not a change: the rest of the flags emit the one event.
          if (!config.progressiveLoad) this.events.emit(ProviderEvents.ConfigurationChanged)
          if ((recoveredFromExpiry || this.#needsReady) && this.status === ProviderStatus.READY) {
            this.#needsReady = false
            this.events.emit(ProviderEvents.Ready)
          }
          this.trackProgressiveLoad(config, { fromCache, streamOutcome, late }, tracker, {
            context: evaluationContext,
            signal,
            assignmentToken,
            revision,
          })

          if (this.status === ProviderStatus.STALE || cut) {
            // HACK: returning from onContextChange causes the OF SDK
            // to overwrite its knowledge of provider status to READY
            // (even if we emit Stale event or set our own status to
            // STALE). Schedule a macrotask to notify the OF SDK of
            // the stale status when it's ready. A cut stream does the same with ERROR.
            setTimeout(() => {
              if (this.status === ProviderStatus.STALE) this.events.emit(ProviderEvents.Stale)
              else if (cut && this.status === ProviderStatus.ERROR) {
                this.events.emit(ProviderEvents.Error, toProviderErrorEvent(new GeneralError(INCOMPLETE_MESSAGE)))
              }
            }, 0)
          }
        },
        (error) => {
          if (signal.aborted) {
            debug.event('configuration.discarded', () => ({
              reason: this.closed ? 'closed' : 'superseded',
              currentRevision: this.contextRevision,
            }))
            // Follow the newer update, or the settled promise installed by onClose.
            return this.latestContextUpdate
          } else {
            // Otherwise, this is a legitimate error
            this.#pendingContext = undefined
            this.verificationError = error instanceof ResponseVerificationError ? error : undefined
            this.assignmentSubjectIsolationRequired ||=
              error instanceof GeneralError && error.message === ASSIGNMENT_AUTHORIZATION_FAILED
            debug.event('configuration.failed', () => ({
              error,
              action: 'retain_previous_configuration',
              ...this.debugEvaluationFields(),
            }))
            debug.event('provider.state_changed', () => ({
              previousState: this.status,
              state: ProviderStatus.ERROR,
              error,
            }))
            this.status = ProviderStatus.ERROR
            this.markDegraded()
            tracker.settle('failed')
            this.events.emit(ProviderEvents.Error, toProviderErrorEvent(error))
            throw error
          }
        }
      )

    this.latestContextUpdate = operation
    if (this.status === ProviderStatus.NOT_READY) {
      // we're initializing, no status changes necessary
    } else {
      debug.event('provider.state_changed', () => ({ previousState: this.status, state: ProviderStatus.RECONCILING }))
      this.status = ProviderStatus.RECONCILING
      this.events.emit(ProviderEvents.Reconciling)
    }

    previousController.abort(
      new DOMException('Flag configuration fetch superseded by a newer context update', 'AbortError')
    )
    startFetch()
    return operation
  }

  /**
   * Tries to retrieve flags configuration for the given evaluation
   * context. Prefers network, falls back to current configuration
   * (if context matches), then to persistent cache if network request fails.
   */
  private async retrieveFlagsConfiguration(
    context: EvaluationContext,
    { signal, assignmentToken, trigger }: { signal: AbortSignal; assignmentToken?: unknown; trigger: FetchTrigger }
  ): Promise<{
    config: FlagsConfiguration
    fromCache: boolean
    source: string
    rejection?: unknown
    /** Set when the whole stream was read before returning, so the flags are not the initial set. */
    streamOutcome?: 'complete' | 'partial'
    /** Set when cached flags were served because the first fetch was slow; settles with the late fetch. */
    late?: Promise<FlagsConfiguration | undefined>
  }> {
    if (!this.configuration) {
      throw new Error('Invalid configuration')
    }
    const debug = debugForSignal(signal)
    const optedOut = experimentationOptOutPolicy(context, this.experimentationOptOutMode)
    if (optedOut === undefined) throw new InvalidContextError(INVALID_EXPERIMENTATION_OPT_OUT)
    const signing = this.configuration.responseSigning
    let allowSameSubject = this.assignmentSubjectIsolationRequired
    const canUse = (config: FlagsConfiguration | undefined) =>
      this.canUseConfiguration(config, context, allowSameSubject) &&
      (signing?.mode !== 'required' || signing.isVerified(config, context))
    const retainedConfig = this.flagsConfiguration

    const memorySource = this.configurationSource === 'initial_configuration' ? 'initial_configuration' : 'memory'
    // Prefer verified memory, then current config, before persistent cache.
    const verifiedMemoryEligible =
      signing?.isVerified(this.verifiedConfiguration, context) && canUse(this.verifiedConfiguration)
    const memoryEligible = !verifiedMemoryEligible && canUse(retainedConfig)
    const cachedConfigPromise = verifiedMemoryEligible
      ? Promise.resolve(this.verifiedConfiguration)
      : memoryEligible
        ? Promise.resolve(retainedConfig)
        : this.flagsCache?.get(context, optedOut, ...(debug.enabled ? ([debug] as const) : ([] as const)))
    debug.event('cache.eligibility', () => ({
      requestedContext: context,
      ...configurationDebugFields(retainedConfig),
      eligible: memoryEligible,
      verifiedMemoryEligible,
      optedOut,
      signingMode: signing?.mode ?? 'off',
    }))
    const sourceOf = (config: FlagsConfiguration) =>
      config === this.verifiedConfiguration ? 'verified_memory' : config === retainedConfig ? memorySource : 'indexeddb'

    // Eligible stored flags younger than refetchAfter replace the request. A request with an assignment
    // token, or one that needs same-subject isolation, always goes to the server.
    const refetchAfter = this.configuration.refetchAfter ?? 0
    if (refetchAfter > 0 && !allowSameSubject) {
      // A slow persisted cache must not hold back the request.
      let budget: ReturnType<typeof setTimeout> | undefined
      const read = await waitWithAbort(
        signal,
        Promise.race([
          cachedConfigPromise,
          new Promise<typeof FRESH_CACHE_READ_TIMEOUT>((resolve) => {
            budget = setTimeout(() => resolve(FRESH_CACHE_READ_TIMEOUT), FRESH_CACHE_READ_BUDGET_MS)
          }),
        ])
      ).finally(() => clearTimeout(budget))
      const config = read === FRESH_CACHE_READ_TIMEOUT ? undefined : read
      const freshMiss = () => {
        if (read === FRESH_CACHE_READ_TIMEOUT) return 'cache_read_timeout'
        if (!config || !canUse(config)) return 'no_eligible_configuration'
        // Flags that are still loading, or that lost the rest of their stream, are never a full configuration.
        if (config.precomputed?.progressive) return 'progressive_not_complete'
        const authorized = (config as StoredFlagsConfiguration).assignmentAuthorized
        // Persisted entries from earlier versions have no marker and may hold flags downloaded with a token.
        if (
          this.authorizedFlags.has(config) ||
          authorized === true ||
          (authorized === undefined && sourceOf(config) === 'indexeddb')
        )
          return 'assignment_token'
        const age = this.cacheAge(config)
        if (age === undefined) return 'no_fetch_time'
        if (!(age < refetchAfter)) return 'too_old'
        // The flags in use keep the limits their timer reached: setting the clock back does not make them usable again.
        if (
          config === this.flagsConfiguration &&
          !(performance.now() < Math.min(this.staleDeadline, this.expireDeadline))
        )
          return 'age_limit'
        return this.staleLeft(config) > 0 && this.expireLeft(config) > 0 ? undefined : 'age_limit'
      }
      let miss = freshMiss()
      if (!miss) {
        // Installation waits for the exposure cache; check the limits again after it so the flags are still usable.
        await waitWithAbort(signal, this.exposureCacheReady)
        miss = freshMiss()
      }
      const age = this.cacheAge(config)
      if (config && !miss) {
        debug.event('cache.fresh_hit', () => ({
          ...configurationDebugFields(config),
          source: sourceOf(config),
          ageMs: age,
          refetchAfterMs: refetchAfter,
          action: 'skip_request',
        }))
        // The app chose this age as fresh: report a usable configuration, not a fetch failure.
        this.lifecycleTelemetry?.configurationReceived()
        return { config, fromCache: false, source: sourceOf(config) }
      }
      debug.event('cache.fresh_miss', () => ({ reason: miss, ageMs: age, refetchAfterMs: refetchAfter }))
    }

    try {
      const requestedAt = performance.now()
      const fetching = this.configuration.fetchFlagsConfiguration(context, { signal, assignmentToken })
      const progressive = this.configuration.progressive
      let config: FlagsConfiguration
      if (trigger === 'initialization' && progressive && progressive.initialFetchTimeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const first = await waitWithAbort(
          signal,
          Promise.race([
            fetching,
            new Promise<typeof INITIAL_FETCH_TIMEOUT>((resolve) => {
              timer = setTimeout(() => resolve(INITIAL_FETCH_TIMEOUT), progressive.initialFetchTimeoutMs)
            }),
          ])
        ).finally(() => clearTimeout(timer))
        if (first === INITIAL_FETCH_TIMEOUT) {
          const fallback = await waitWithAbort(
            signal,
            canUse(retainedConfig) ? retainedConfig : this.flagsCache ? cachedConfigPromise : undefined
          )
          if (
            fallback &&
            canUse(fallback) &&
            !fallback.precomputed?.progressive &&
            this.expireLeft(fallback) > 0 &&
            !this.expired
          ) {
            if (
              sourceOf(fallback) === 'indexeddb' &&
              (fallback as StoredFlagsConfiguration).assignmentAuthorized !== false
            )
              this.authorizedFlags.add(fallback)
            debug.event('cache.fallback', () => ({
              error: 'initial_fetch_timeout',
              requestedContext: context,
              ...configurationDebugFields(fallback),
              source: sourceOf(fallback),
            }))
            const late = fetching.then(
              (lateConfig) => {
                this.requestedAt.set(lateConfig, requestedAt)
                if (assignmentToken !== undefined) this.authorizedFlags.add(lateConfig)
                return lateConfig
              },
              () => undefined
            )
            return { config: fallback, fromCache: true, source: sourceOf(fallback), late }
          }
          config = await fetching
        } else {
          config = first
        }
      } else {
        config = await fetching
      }
      signal.throwIfAborted()
      if (signing?.mode === 'required' && !signing.isVerified(config, context))
        throw new ResponseVerificationError('expired-proof')
      if (config.precomputed) {
        this.lifecycleTelemetry?.configurationReceived()
      } else if (config.precomputedError) {
        this.lifecycleTelemetry?.providerError()
      }
      this.requestedAt.set(config, requestedAt)
      if (assignmentToken !== undefined) this.authorizedFlags.add(config)
      if (config.progressiveLoad) {
        // The initial flags are not persisted: the cache only ever holds a full configuration.
        if (progressive?.readyWhen === 'initialFlagsLoaded') return { config, fromCache: false, source: 'network' }
        const loaded = await waitWithAbort(signal, config.progressiveLoad.done)
        if (loaded.outcome === 'complete') {
          this.requestedAt.set(loaded.config, requestedAt)
          if (assignmentToken !== undefined) this.authorizedFlags.add(loaded.config)
          this.persistFlagsConfiguration(loaded.config, context, signal, assignmentToken, debug)
          return { config: loaded.config, fromCache: false, source: 'network', streamOutcome: 'complete' }
        }
        const incomplete = this.markIncomplete(config)
        return { config: incomplete, fromCache: false, source: 'network', streamOutcome: 'partial' }
      }
      this.persistFlagsConfiguration(config, context, signal, assignmentToken, debug)
      return { config, fromCache: false, source: 'network' }
    } catch (err) {
      const rejected = err instanceof GeneralError && err.message === ASSIGNMENT_AUTHORIZATION_FAILED
      if (!signal.aborted && rejected) {
        display.warn(`Assignment download failed: ${ASSIGNMENT_AUTHORIZATION_FAILED}`)
        allowSameSubject = true
      }
      debug.event('configuration.refresh_failed', () => ({
        error: err,
        action: 'check_eligible_fallback',
        sameSubjectRequired: allowSameSubject,
        signingMode: signing?.mode ?? 'off',
      }))
      // Try to recover with current/cached config
      try {
        const fallback =
          signing?.isVerified(this.verifiedConfiguration, context) && canUse(this.verifiedConfiguration)
            ? this.verifiedConfiguration
            : canUse(retainedConfig)
              ? retainedConfig
              : cachedConfigPromise
        const config = await waitWithAbort(signal, fallback)
        if (config && canUse(config)) {
          // Unmarked persisted flags may come from a token download by an earlier version: keep them out of reuse.
          if (
            rejected ||
            (sourceOf(config) === 'indexeddb' && (config as StoredFlagsConfiguration).assignmentAuthorized !== false)
          )
            this.authorizedFlags.add(config)
          debug.event('cache.fallback', () => ({
            error: err,
            requestedContext: context,
            ...configurationDebugFields(config),
            source: sourceOf(config),
          }))
          return {
            config,
            fromCache: true,
            source: sourceOf(config),
            ...(rejected && { rejection: err }),
          }
        }
      } catch (cacheError) {
        debug.event('cache.fallback_failed', () => ({ cacheError }))
      }

      if (!signal.aborted) this.lifecycleTelemetry?.providerError()
      throw err
    }
  }

  private persistFlagsConfiguration(
    config: FlagsConfiguration,
    context: EvaluationContext,
    signal: AbortSignal,
    assignmentToken: unknown,
    debug: DebugLogger
  ): void {
    const optedOut = experimentationOptOutPolicy(context, this.experimentationOptOutMode)
    if (optedOut === undefined) return
    const stored: StoredFlagsConfiguration = { ...config, assignmentAuthorized: assignmentToken !== undefined }
    // A response already past expireAfter is not installed, so do not persist it.
    if (this.expireLeft(config) > 0)
      this.flagsCache?.set(stored, context, optedOut, signal, ...(debug.enabled ? ([debug] as const) : ([] as const)))
  }

  /** The initial flags of a stream that was cut: the flags that arrived stay in use, the others will not come. */
  private markIncomplete(config: FlagsConfiguration): FlagsConfiguration {
    const { progressiveLoad: _progressiveLoad, ...rest } = config
    const incomplete: FlagsConfiguration = config.precomputed
      ? { ...rest, precomputed: { ...config.precomputed, progressive: { state: 'incomplete' } } }
      : rest
    const requestedAt = this.requestedAt.get(config)
    if (requestedAt !== undefined) this.requestedAt.set(incomplete, requestedAt)
    if (this.authorizedFlags.has(config)) this.authorizedFlags.add(incomplete)
    return incomplete
  }

  private markDegraded(): void {
    if (this.configuration?.progressive) this.#needsReady = true
  }

  /**
   * Settles the `allFlagsLoaded` outcome of an update, and installs the rest of a stream when it arrives. Flags
   * from a slow first fetch (`late`) replace the cached flags that were served meanwhile.
   */
  private trackProgressiveLoad(
    installed: FlagsConfiguration,
    result: {
      fromCache: boolean
      streamOutcome?: 'complete' | 'partial'
      late?: Promise<FlagsConfiguration | undefined>
    },
    tracker: AllFlagsLoadedTracker,
    update: { context: EvaluationContext; signal: AbortSignal; assignmentToken: unknown; revision: number }
  ): void {
    const { context, signal, assignmentToken, revision } = update
    const current = () => !signal.aborted && this.contextRevision === revision
    const debug = debugForSignal(signal)
    const degrade = () => {
      this.#servingCache = false
      this.markDegraded()
      if (this.status !== ProviderStatus.READY) return
      this.status = ProviderStatus.STALE
      this.events.emit(ProviderEvents.Stale)
    }
    const adopt = async (next: FlagsConfiguration): Promise<boolean> => {
      try {
        await this.maybeClearExposureCache(next, { signal })
      } catch (error) {
        debug.event('cache.reset_failed', () => ({ cache: 'exposures', error, action: 'use_configuration' }))
      }
      if (!current() || !(this.expireLeft(next) > 0)) return false
      const previousState = this.status
      this.proofExpirySignaled = false
      this.expired = false
      this.staleReached = false
      this.#servingCache = false
      this.configurationRevision++
      this.configurationSource = 'network'
      this.flagsConfiguration = next
      this.evaluationContext = context
      const stale = !(this.staleLeft(next) > 0)
      if (stale) this.markStale()
      this.scheduleAgeLimits()
      this.status = stale ? ProviderStatus.STALE : ProviderStatus.READY
      debug.event('configuration.installed', () => ({
        ...configurationDebugFields(next),
        source: 'network',
        configurationRevision: this.configurationRevision,
        fromCache: false,
      }))
      this.events.emit(ProviderEvents.ConfigurationChanged)
      if (stale && previousState === ProviderStatus.READY) this.events.emit(ProviderEvents.Stale)
      else if (this.status === ProviderStatus.READY && previousState !== ProviderStatus.READY) {
        this.#needsReady = false
        this.events.emit(ProviderEvents.Ready)
      }
      return true
    }
    const cut = (initial: FlagsConfiguration, late: boolean) => {
      if (late) {
        degrade()
        return
      }
      if (this.flagsConfiguration !== initial) {
        tracker.settle('superseded')
        return
      }
      this.flagsConfiguration = this.markIncomplete(initial)
      this.configurationRevision++
      this.scheduleAgeLimits()
      degrade()
      this.events.emit(ProviderEvents.ConfigurationChanged)
      tracker.settle('partial')
    }
    const loadRest = async (initial: FlagsConfiguration, late: boolean): Promise<void> => {
      const loaded = await initial.progressiveLoad?.done
      if (!loaded) return
      if (!current()) {
        // The update was replaced while flags were still pending: do not leave them pending.
        if (!late && this.flagsConfiguration === initial) {
          this.flagsConfiguration = this.markIncomplete(initial)
          this.configurationRevision++
          this.scheduleAgeLimits()
        }
        return
      }
      if (loaded.outcome === 'partial') {
        cut(initial, late)
        return
      }
      if (!late && this.flagsConfiguration !== initial) {
        tracker.settle('superseded')
        return
      }
      const requestedAt = this.requestedAt.get(initial)
      if (requestedAt !== undefined) this.requestedAt.set(loaded.config, requestedAt)
      if (this.authorizedFlags.has(initial)) this.authorizedFlags.add(loaded.config)
      this.persistFlagsConfiguration(loaded.config, context, signal, assignmentToken, debug)
      if (await adopt(loaded.config)) tracker.settle('complete')
    }

    if (result.late) {
      tracker.settle('cached')
      void result.late.then(async (lateConfig) => {
        if (!current()) return
        if (!lateConfig?.precomputed) {
          this.lifecycleTelemetry?.providerError()
          degrade()
        } else if (lateConfig.progressiveLoad) await loadRest(lateConfig, true)
        else {
          this.persistFlagsConfiguration(lateConfig, context, signal, assignmentToken, debug)
          await adopt(lateConfig)
        }
      })
      return
    }
    if (installed.progressiveLoad) {
      void loadRest(installed, false)
      return
    }
    if (result.streamOutcome) tracker.settle(result.streamOutcome)
    else if (result.fromCache) tracker.settle('cached')
    else tracker.settle(installed.precomputed?.progressive?.state === 'incomplete' ? 'partial' : 'complete')
  }

  private canUseConfiguration(
    config: FlagsConfiguration | undefined,
    context: EvaluationContext,
    allowSameSubject = false
  ): boolean {
    const optedOut = experimentationOptOutPolicy(context, this.experimentationOptOutMode)
    const storedContext = config?.precomputed?.context
    const matches = allowSameSubject
      ? typeof storedContext?.targetingKey === 'string' &&
        storedContext.targetingKey === context.targetingKey &&
        (this.experimentationOptOutMode === ExperimentationOptOutMode.Disabled || configMatchesContext(config, context))
      : configMatchesContext(config, context)
    return (
      optedOut !== undefined &&
      matches &&
      (!optedOut || config?.precomputed?.context !== undefined) &&
      acknowledgesExperimentationOptOut(config, optedOut)
    )
  }

  /**
   * The environment of flags that expireAfter or proof expiry retired, for their defaults. Only flags this provider
   * could serve to the requested context name it: not flags of another context, and under required signing, not flags
   * without a verified proof for it.
   */
  private retiredEnvironment(): EnvironmentIdentity | undefined {
    const config = this.flagsConfiguration
    const context = this.requestedEvaluationContext
    const signing = this.configuration?.responseSigning
    const proven =
      signing?.mode !== 'required' || signing.isVerified(config, context) || signing.isExpired(config, context)
    return proven && this.canUseConfiguration(config, context)
      ? precomputedEnvironmentIdentity(config?.precomputed?.response)
      : undefined
  }

  private effectiveTrackingContext(): EvaluationContext {
    return this.experimentationOptOutMode !== ExperimentationOptOutMode.Disabled
      ? this.requestedEvaluationContext
      : (this.evaluationContext ?? this.requestedEvaluationContext)
  }

  private async maybeClearExposureCache(
    newFlagsConfiguration: FlagsConfiguration,
    { signal }: { signal: AbortSignal }
  ): Promise<void> {
    await waitWithAbort(signal, this.exposureCacheReady)

    const prevCreatedAt = this.flagsConfiguration?.precomputed?.response.data.attributes.createdAt
    const newCreatedAt = newFlagsConfiguration.precomputed?.response.data.attributes.createdAt
    if (prevCreatedAt !== undefined && prevCreatedAt !== newCreatedAt) {
      this.debug.event('cache.reset', () => ({
        cache: 'exposures',
        reason: 'configuration_timestamp_changed',
        prevCreatedAt,
        newCreatedAt,
      }))
      await waitWithAbort(signal, this.exposureCache?.clear())
    }
  }

  /** Milliseconds since the request for `config` was sent, or undefined without a usable fetch time. */
  private cacheAge(config: FlagsConfiguration | undefined): number | undefined {
    const fetchedAt = config?.precomputed?.fetchedAt
    if (!config || typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt)) return undefined
    const age = Date.now() - fetchedAt
    // A fetch time in the future (a clock step) does not prove the flags are young.
    if (!(age >= 0)) return undefined
    // For flags downloaded in this session, setting the clock back does not make them younger.
    const requestedAt = this.requestedAt.get(config)
    return requestedAt === undefined ? age : Math.max(age, performance.now() - requestedAt)
  }

  /** Milliseconds until a configuration is older than `limit`. Infinity when there is no limit. */
  private ageLeft(limit: number | undefined, config = this.flagsConfiguration): number {
    if (limit === undefined || !config) return Number.POSITIVE_INFINITY
    const now = Date.now()
    let receivedAt = this.receivedAt.get(config)
    if (receivedAt === undefined) {
      // Flags count from their stored fetch time, the time the request was sent. A later fetch time (a clock step)
      // cannot extend the limit, a fetch time that is not a finite number fails closed, and flags without one count
      // from their first use.
      const fetchedAt = config.precomputed?.fetchedAt
      receivedAt =
        fetchedAt === undefined ? now : Number.isFinite(fetchedAt) ? Math.min(fetchedAt, now) : Number.NEGATIVE_INFINITY
      this.receivedAt.set(config, receivedAt)
    }
    return Math.max(0, receivedAt + limit - now)
  }

  private staleLeft(config = this.flagsConfiguration): number {
    return this.ageLeft(this.configuration?.staleAfter, config)
  }

  private expireLeft(config = this.flagsConfiguration): number {
    return this.ageLeft(this.configuration?.expireAfter, config)
  }

  /**
   * The age limits are detected by one timer and by the check on each evaluation. At install, the timer turns the
   * wall-clock time left for each limit into a monotonic deadline, so setting the device clock back during the session
   * cannot extend it. Evaluations only read the wall clock.
   */
  private scheduleAgeLimits(): void {
    const now = performance.now()
    this.staleDeadline = now + this.staleLeft()
    this.expireDeadline = now + this.expireLeft()
    this.armAgeTimer()
  }

  /** Arms the timer for the next limit: staleAfter first, then expireAfter. The hard limit wins at the same time. */
  private armAgeTimer(): void {
    clearTimeout(this.ageTimer)
    this.ageTimer = undefined
    if (this.closed || this.expired) return
    const soft = !this.staleReached && this.staleDeadline < this.expireDeadline
    const deadline = soft ? this.staleDeadline : this.expireDeadline
    if (deadline === Number.POSITIVE_INFINITY) return
    const config = this.flagsConfiguration
    this.ageTimer = setTimeout(
      () => {
        this.ageTimer = undefined
        if (this.flagsConfiguration !== config) return
        // A timer can fire early, or before a delay longer than setTimeout allows: re-arm until the deadline.
        if (performance.now() < deadline) this.armAgeTimer()
        else if (soft) {
          this.signalStale(true)
          this.armAgeTimer()
        } else this.signalExpired(true)
      },
      Math.min(2 ** 31 - 1, Math.max(0, deadline - performance.now()))
    )
  }

  /** Starts the soft episode for the flags in use: one info log. The caller sets the status. */
  private markStale(): void {
    this.staleReached = true
    display.info(STALE_AFTER_MESSAGE)
  }

  /**
   * Returns whether the flags in use are older than staleAfter. From READY, changes the state to STALE once. Other
   * states do not change: NOT_READY and RECONCILING wait for the context update, and ERROR wins over STALE.
   */
  private signalStale(reached = false): boolean {
    if (this.staleReached) return true
    if (!reached && this.staleLeft() > 0) return false
    this.markStale()
    if (this.status !== ProviderStatus.READY) return true
    this.debug.event('provider.state_changed', () => ({
      previousState: this.status,
      state: ProviderStatus.STALE,
      reason: 'stale_after',
    }))
    this.status = ProviderStatus.STALE
    this.events.emit(ProviderEvents.Stale)
    return true
  }

  /**
   * Returns whether the flags in use are older than expireAfter, and changes the state to ERROR once. The timer passes
   * `expired` when its monotonic deadline has passed, whatever the wall clock says.
   */
  private signalExpired(expired = false): boolean {
    // A rejected configuration keeps the episode: do not serve the previous flags.
    if (this.expired) return true
    if (!expired && this.expireLeft() > 0) return false
    this.expired = true
    clearTimeout(this.ageTimer)
    this.ageTimer = undefined
    // A refresh in flight (RECONCILING) does not stop the transition: a stalled response is the freeze attack.
    if (this.status === ProviderStatus.NOT_READY || this.status === ProviderStatus.ERROR) return true
    this.debug.event('provider.state_changed', () => ({
      previousState: this.status,
      state: ProviderStatus.ERROR,
      reason: 'expire_after',
    }))
    this.status = ProviderStatus.ERROR
    this.events.emit(ProviderEvents.Error, toProviderErrorEvent(new GeneralError(EXPIRED_MESSAGE)))
    return true
  }

  protected resolve<T extends FlagValueType>(
    type: T,
    flagKey: string,
    defaultValue: FlagTypeToValue<T>,
    _context: EvaluationContext,
    _logger: Logger,
    diagnostics?: EvaluationDiagnostics
  ): ResolutionDetails<FlagTypeToValue<T>> {
    if (
      this.assignmentSubjectIsolationRequired &&
      experimentationOptOutPolicy(this.requestedEvaluationContext, this.experimentationOptOutMode) !== undefined &&
      !this.canUseConfiguration(this.flagsConfiguration, this.requestedEvaluationContext, true)
    ) {
      this.debug.event('authorization.isolation', () => ({
        flagKey,
        reason: 'assignments_do_not_match_requested_subject',
        action: 'runtime_default',
      }))
      return bindEvaluationTelemetryResult(
        { value: defaultValue, reason: 'ERROR', errorCode: ErrorCode.GENERAL },
        this.telemetryPolicy,
        this.requestedEvaluationContext
      )
    }
    if (this.signalExpired())
      return bindEvaluationTelemetryResult(
        withEnvironmentIdentity<ResolutionDetails<FlagTypeToValue<T>>>(
          {
            value: defaultValue,
            reason: StandardResolutionReasons.ERROR,
            errorCode: ErrorCode.GENERAL,
            errorMessage: EXPIRED_MESSAGE,
          },
          this.retiredEnvironment()
        ),
        this.telemetryPolicy,
        this.requestedEvaluationContext
      )
    const optOutEnabled = this.experimentationOptOutMode !== ExperimentationOptOutMode.Disabled
    const context = optOutEnabled ? this.requestedEvaluationContext : (this.evaluationContext ?? {})
    const signing = this.configuration?.responseSigning
    const unverified =
      signing?.mode === 'required' && !signing.isVerified(this.flagsConfiguration, this.requestedEvaluationContext)
    const expired = unverified && signing.isExpired(this.flagsConfiguration, this.requestedEvaluationContext)
    const expiryMessage = 'The verified flag configuration proof has expired'
    if (
      expired &&
      !this.proofExpirySignaled &&
      (this.status === ProviderStatus.READY || this.status === ProviderStatus.STALE)
    ) {
      this.proofExpirySignaled = true
      this.debug.event('signing.expired', () => ({
        configurationRevision: this.configurationRevision,
        action: 'runtime_default_until_verified_refresh',
      }))
      this.debug.event('provider.state_changed', () => ({
        previousState: this.status,
        state: ProviderStatus.ERROR,
        reason: 'expired_proof',
      }))
      this.status = ProviderStatus.ERROR
      this.events.emit(ProviderEvents.Error, toProviderErrorEvent(new GeneralError(expiryMessage)))
    }
    const verificationMessage = expired ? expiryMessage : unverified ? this.verificationError?.message : undefined
    const result: ResolutionDetails<FlagTypeToValue<T>> = verificationMessage
      ? withEnvironmentIdentity<ResolutionDetails<FlagTypeToValue<T>>>(
          {
            value: defaultValue,
            reason: StandardResolutionReasons.ERROR,
            errorCode: ErrorCode.GENERAL,
            errorMessage: verificationMessage,
          },
          // A never-verified response does not name the environment; an expired proof's flags were verified.
          expired ? this.retiredEnvironment() : undefined
        )
      : omitEvaluationTimestamp(
          evaluatePrecomputedConfiguration(
            unverified ? undefined : this.flagsConfiguration,
            type,
            flagKey,
            defaultValue,
            context,
            this.experimentationOptOutMode,
            _logger,
            diagnostics
          )
        )
    // A well-formed context is waiting for usable assignments, not invalid.
    const awaitingAssignments =
      optOutEnabled &&
      result.errorCode === ErrorCode.INVALID_CONTEXT &&
      experimentationOptOutPolicy(context, this.experimentationOptOutMode) !== undefined
    const awaitingResult = awaitingAssignments
      ? {
          ...result,
          errorCode: ErrorCode.PROVIDER_NOT_READY,
          errorMessage: 'Assignments for the current evaluation context are not available',
        }
      : result
    // Past staleAfter, a served value keeps its value and variant, and reason STALE replaces the server reason.
    const stale = this.configuration?.staleAfter !== undefined && this.signalStale()
    // A flag still loading keeps reason PENDING: it was never served from the flags in use.
    const served =
      !awaitingResult.errorCode &&
      awaitingResult.reason !== StandardResolutionReasons.ERROR &&
      awaitingResult.reason !== 'PENDING'
    const boundResult = !served
      ? awaitingResult
      : stale
        ? { ...awaitingResult, reason: StandardResolutionReasons.STALE }
        : this.#servingCache
          ? { ...awaitingResult, reason: StandardResolutionReasons.CACHED }
          : awaitingResult
    // Prepare the exposure decision before the SDK freezes the metadata for
    // hooks: the one verdict shared by the Datadog path and the customer hook.
    stampExposureCacheVerdict({ ...boundResult, flagKey }, this.effectiveTrackingContext(), this.exposureCache)
    // Bind the effective context (for example the RUM-enriched subject) to
    // metadata-bearing results so tracking keeps the requested identity before
    // the first configuration is accepted and the accepted identity during refresh.
    // Error results without metadata keep their existing shape.
    return bindEvaluationTelemetryResult(
      boundResult,
      this.telemetryPolicy,
      optOutEnabled || boundResult.flagMetadata !== undefined ? this.effectiveTrackingContext() : undefined
    )
  }
}
