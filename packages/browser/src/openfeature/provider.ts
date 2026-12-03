import { display } from '@datadog/browser-core'
import type { EvaluationDiagnostics } from '@datadog/flagging-core'
import {
  type AssignmentCache,
  acknowledgesExperimentationOptOut,
  canonicalizeFlagSelection,
  configMatchesContext,
  evaluatePrecomputedConfiguration,
  experimentationOptOutPolicy,
  type FlagsConfiguration,
  type FlagTypeToValue,
  INVALID_EXPERIMENTATION_OPT_OUT,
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
import { hasIndexedDB } from '../cache/helpers'
import { IndexedDBFlagsCache } from '../cache/indexeddb-flags-cache'
import {
  bindDebugSignal,
  configurationDebugFields,
  configurationSummaryFields,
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
import { cloneSigningContext } from '../transport/responseSigning/context'
import { monotonicNow, ResponseVerificationError, signingFailureMessage } from '../transport/responseSigning/protocol'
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

const STALE_AGE_MESSAGE = 'The flags are older than maxStaleAge.'

// We need to use a class here to properly implement the OpenFeature Provider interface
// which requires class methods and properties. This is a valid exception to the no-classes rule.
/* eslint-disable-next-line no-restricted-syntax */
export class DatadogProvider extends DatadogProviderBase {
  /** Runtime feature detection for applications adopting the response-signing draft. */
  static readonly responseSigningVersion = 1
  readonly metadata: ProviderMetadata = {
    name: 'datadog',
  }
  hooks?: Hook[]

  /** Provider-level configuration */
  private readonly configuration?: FlaggingConfiguration

  /** Controls both directions of the provider's RUM integration. */
  private readonly isRumIntegrationEnabled: boolean
  private flagEvaluationTransport?: FlagEvaluationTransport
  private lifecycleTelemetry?: ReturnType<typeof createLifecycleTelemetry>
  private initializationStarted = false
  private verificationError: ResponseVerificationError | undefined
  private proofExpirySignaled = false
  private proofExpiryPreviousState?: ProviderStatus
  private proofExpiryTimer: ReturnType<typeof setTimeout> | undefined
  /** Set when the flags in use are older than maxStaleAge. A new configuration clears it. */
  private staleAgeExceeded = false
  private staleAgeTimer: ReturnType<typeof setTimeout> | undefined
  /** The fetch time of each configuration, and the device and monotonic clocks when the provider first saw it. */
  private readonly staleAgeBases = new WeakMap<
    FlagsConfiguration,
    { fetchedAt: number; wall: number; monotonic: number }
  >()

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
   * Concurrency control for initialize/onContextChange:
   *
   * Per OpenFeature spec, the SDK determines provider status from the
   * last onContextChange to TERMINATE (resolve/reject), not the last
   * to be CALLED. This creates a race condition when multiple calls
   * overlap.
   *
   * Solution:
   * 1. `contextUpdateAbortController`: allows aborting previous operation.
   * 2. `latestContextUpdate`: the last-called context update
   *    operation. Aborted updates delegate to it so all concurrent
   *    updates resolve to the same result. On close, it is replaced
   *    with a settled promise so aborted updates can finish.
   */
  private latestContextUpdate: Promise<void> = Promise.resolve()
  private contextUpdateAbortController: AbortController = new AbortController()

  constructor(options: FlaggingInitConfiguration) {
    super(options)
    registerDebugLogger(this.metadata, this.debug)
    this.experimentationOptOutMode = getExperimentationOptOutMode(options, this.debug)
    this.requestDiagnostics = createRequestDiagnostics()
    this.configuration = validateAndBuildFlaggingConfiguration(options, this.debug)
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

    // A required-signing request keeps its fail-closed storage rules even when the ordinary configuration is invalid.
    const requiredSigning = options.experimentalResponseSigning?.mode === 'required'
    if (hasIndexedDB() && !requiredSigning) {
      this.flagsCache = new IndexedDBFlagsCache(
        options.clientToken,
        canonicalizeFlagSelection(options.flagSelection).selection,
        this.configuration?.responseSigning?.cacheNamespace,
        this.debug
      )
    }

    this.flagsConfiguration = requiredSigning ? undefined : options.initialFlagsConfiguration
    this.configurationSource = this.flagsConfiguration ? 'initial_configuration' : 'none'
    this.status = ProviderStatus.NOT_READY
    this.debug.event('cache.configured', () => ({
      cache: 'assignments',
      backend: this.flagsCache ? 'indexeddb' : 'memory',
      initialConfiguration: options.initialFlagsConfiguration,
      initialConfigurationAccepted: !!this.flagsConfiguration,
      signingMode: this.configuration?.responseSigning?.mode ?? 'off',
      persistence: requiredSigning ? 'stored_assignments_are_not_verified_proofs' : 'context_matched',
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
        this.configuration?.responseSigning?.mode !== 'required'
          ? 'no_sdk_ttl'
          : this.configuration.responseSigning.expireVerifiedFlags
            ? 'verified_proof_expiry'
            : 'stale_after_verified_proof_expiry',
      maxStaleAge: this.configuration?.maxStaleAge,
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
    clearTimeout(this.proofExpiryTimer)
    this.proofExpiryTimer = undefined
    clearTimeout(this.staleAgeTimer)
    this.staleAgeTimer = undefined
    this.closed = true
    this.debug.event('shutdown.started', () => ({ state: this.status, contextRevision: this.contextRevision }))
    try {
      this.lifecycleTelemetry?.stop()
    } catch {
      // Diagnostic shutdown must not interrupt application shutdown.
    }
    // Aborted updates must not delegate to their own pending promise during shutdown.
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
    const evaluationContext: EvaluationContext = this.configuration?.responseSigning
      ? cloneSigningContext(sanitizedContext)
      : sanitizedContext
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
    this.requestedEvaluationContext = evaluationContext
    this.verificationError = undefined
    // Missing/unusable tokens preserve ordinary no-token behavior, but must not
    // remove a boundary already established by a request or server rejection.
    this.assignmentSubjectIsolationRequired ||= assignmentToken !== undefined

    if (this.status === ProviderStatus.NOT_READY) {
      // we're initializing, no status changes necessary
    } else {
      debug.event('provider.state_changed', () => ({ previousState: this.status, state: ProviderStatus.RECONCILING }))
      this.status = ProviderStatus.RECONCILING
      this.events.emit(ProviderEvents.Reconciling)
    }

    // abort any previous setContext operation
    this.contextUpdateAbortController.abort(
      new DOMException('Flag configuration fetch superseded by a newer context update', 'AbortError')
    )
    this.contextUpdateAbortController = new AbortController()

    const signal = this.contextUpdateAbortController.signal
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
    this.latestContextUpdate = this.retrieveFlagsConfiguration(evaluationContext, { signal, assignmentToken })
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
        ({ config, fromCache, source }) => {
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

          // One expiry read decides the result. Strict policy rejects an expired proof. Default policy installs it as
          // STALE, in its own expiry episode, and keeps it as the verified memory. A proof can expire after
          // verification, for example during cache reconciliation.
          const signing = this.configuration?.responseSigning
          const required = signing?.mode === 'required'
          if (this.staleAgeLeft(config) === 0) {
            debug.event('configuration.rejected', () => ({ reason: 'max-stale-age', stage: 'installation' }))
            this.status = ProviderStatus.ERROR
            throw new GeneralError(STALE_AGE_MESSAGE)
          }
          const expiredOnInstall = required && signing.isExpired(config, evaluationContext)
          if (
            required &&
            ((expiredOnInstall && signing.expireVerifiedFlags) || !signing.isUsable(config, evaluationContext))
          ) {
            debug.event('configuration.rejected', () => ({
              reason: 'expired-proof',
              stage: 'installation',
              action: 'retain_previous_configuration',
            }))
            debug.event('provider.state_changed', () => ({
              previousState: this.status,
              state: ProviderStatus.ERROR,
              reason: 'expired-proof',
            }))
            this.status = ProviderStatus.ERROR
            const error = new ResponseVerificationError('expired-proof')
            this.verificationError = error
            // The OpenFeature SDK emits the ERROR event for the rejected initialize or onContextChange call.
            throw error
          }
          const recoveredFromExpiry = (this.proofExpirySignaled && !expiredOnInstall) || this.staleAgeExceeded
          this.staleAgeExceeded = false
          this.proofExpirySignaled = expiredOnInstall
          if (expiredOnInstall) {
            this.proofExpiryPreviousState = fromCache ? ProviderStatus.STALE : ProviderStatus.READY
            debug.event('signing.expired', () => ({ stage: 'installation', action: 'serve_verified_flags_stale' }))
          }
          this.configurationRevision++
          this.configurationSource = source
          this.flagsConfiguration = config
          this.scheduleProofExpiry()
          this.scheduleStaleAge()
          // Required mode installs only a usable proof for this context, so the configuration is verified.
          if (required || signing?.isVerified(config, evaluationContext)) this.verifiedConfiguration = config
          this.assignmentSubjectIsolationRequired = false
          // Same-subject fallback can have older attributes. Keep its original
          // context for evaluation and telemetry; do not relabel or re-cache it.
          this.evaluationContext = fromCache ? (config.precomputed?.context ?? evaluationContext) : evaluationContext
          const previousState = this.status
          this.status = fromCache || expiredOnInstall ? ProviderStatus.STALE : ProviderStatus.READY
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
          if (fromCache) this.lifecycleTelemetry?.providerError()
          this.lifecycleTelemetry?.settle(config.precomputed ? (fromCache ? 'cached_fallback' : 'ready') : 'failed')
          this.events.emit(ProviderEvents.ConfigurationChanged)
          if (recoveredFromExpiry && !fromCache) this.events.emit(ProviderEvents.Ready)

          if (this.status === ProviderStatus.STALE) {
            // HACK: returning from onContextChange causes the OF SDK
            // to overwrite its knowledge of provider status to READY
            // (even if we emit Stale event or set our own status to
            // STALE). Schedule a macrotask to notify the OF SDK of
            // the stale status when it's ready.
            setTimeout(() => {
              if (this.status === ProviderStatus.STALE) {
                this.events.emit(ProviderEvents.Stale)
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
            // For a signing failure, the OpenFeature SDK emits the only ERROR event, for the rejected initialize or
            // onContextChange call. That event has no errorCode: @openfeature/core copies only the message.
            // Evaluations still return errorCode GENERAL and the signing failure message.
            if (!(error instanceof ResponseVerificationError))
              this.events.emit(ProviderEvents.Error, toProviderErrorEvent(error))
            throw error
          }
        }
      )

    return this.latestContextUpdate
  }

  /**
   * Tries to retrieve flags configuration for the given evaluation
   * context. Prefers network, falls back to current configuration
   * (if context matches), then to persistent cache if network request fails.
   */
  private async retrieveFlagsConfiguration(
    context: EvaluationContext,
    { signal, assignmentToken }: { signal: AbortSignal; assignmentToken?: unknown }
  ): Promise<{ config: FlagsConfiguration; fromCache: boolean; source: string }> {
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
      (signing?.mode !== 'required' || signing.isUsable(config, context))
    const retainedConfig = this.flagsConfiguration
    // Required mode keeps "verified once" flags. Observe mode prefers the verified memory only while its proof is
    // current: after that, the latest fetched configuration wins, also an unsigned one.
    const verifiedMemoryUsable = () =>
      signing?.mode === 'required'
        ? signing.isUsable(this.verifiedConfiguration, context)
        : !!signing?.isVerified(this.verifiedConfiguration, context)

    const memorySource = this.configurationSource === 'initial_configuration' ? 'initial_configuration' : 'memory'
    // Prefer verified memory, then current config, before persistent cache.
    const verifiedMemoryEligible = verifiedMemoryUsable() && canUse(this.verifiedConfiguration)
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

    try {
      const config = await this.configuration.fetchFlagsConfiguration(context, { signal, assignmentToken })
      signal.throwIfAborted()
      if (signing?.mode === 'required' && !signing.isVerified(config, context))
        throw new ResponseVerificationError('expired-proof')
      if (config.precomputed) {
        this.lifecycleTelemetry?.configurationReceived()
      } else if (config.precomputedError) {
        this.lifecycleTelemetry?.providerError()
      }
      this.flagsCache?.set(config, context, optedOut, signal, ...(debug.enabled ? ([debug] as const) : ([] as const)))
      return { config, fromCache: false, source: 'network' }
    } catch (err) {
      if (!signal.aborted && err instanceof GeneralError && err.message === ASSIGNMENT_AUTHORIZATION_FAILED) {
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
          verifiedMemoryUsable() && canUse(this.verifiedConfiguration)
            ? this.verifiedConfiguration
            : canUse(retainedConfig)
              ? retainedConfig
              : cachedConfigPromise
        const config = await waitWithAbort(signal, fallback)
        if (config && canUse(config)) {
          debug.event('cache.fallback', () => ({
            error: err,
            requestedContext: context,
            ...configurationDebugFields(config),
            source:
              config === this.verifiedConfiguration
                ? 'verified_memory'
                : config === retainedConfig
                  ? memorySource
                  : 'indexeddb',
          }))
          return {
            config,
            fromCache: true,
            source:
              config === this.verifiedConfiguration
                ? 'verified_memory'
                : config === retainedConfig
                  ? memorySource
                  : 'indexeddb',
          }
        }
      } catch (cacheError) {
        debug.event('cache.fallback_failed', () => ({ cacheError }))
      }

      if (!signal.aborted) this.lifecycleTelemetry?.providerError()
      throw err
    }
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

  /** Expiry is detected by a timer at expires-at and by the check on each read; both use this transition. */
  private scheduleProofExpiry(): void {
    clearTimeout(this.proofExpiryTimer)
    this.proofExpiryTimer = undefined
    const signing = this.configuration?.responseSigning
    const expiresAt = signing?.mode === 'required' ? signing.expiresAt(this.flagsConfiguration) : undefined
    if (expiresAt === undefined || this.closed || this.proofExpirySignaled) return
    const config = this.flagsConfiguration
    this.proofExpiryTimer = setTimeout(
      () => {
        this.proofExpiryTimer = undefined
        if (this.flagsConfiguration !== config) return
        // A timer can fire a little early: re-arm only before expires-at. After it, only a read checks again.
        if (!this.signalProofExpiry() && Date.now() < expiresAt * 1000) this.scheduleProofExpiry()
      },
      // Clamp the delay to the signed 32-bit timer range.
      Math.min(2 ** 31 - 1, Math.max(0, expiresAt * 1000 - Date.now()))
    )
  }

  /**
   * Returns whether the current verified proof has expired, and changes the state once per expiry episode.
   * Default: the verified flags stay in use and the provider is STALE. With expireVerifiedFlags: ERROR and defaults.
   * Both apply from READY and from STALE. The provider option maxStaleAge limits the STALE time.
   */
  private signalProofExpiry(): boolean {
    const signing = this.configuration?.responseSigning
    const expired =
      signing?.mode === 'required' && signing.isExpired(this.flagsConfiguration, this.requestedEvaluationContext)
    if (!expired) {
      this.recoverFromProofExpiry()
      return false
    }
    if (this.proofExpirySignaled || (this.status !== ProviderStatus.READY && this.status !== ProviderStatus.STALE))
      return true
    const usable = signing.isUsable(this.flagsConfiguration, this.requestedEvaluationContext)
    this.proofExpirySignaled = true
    const state = usable ? ProviderStatus.STALE : ProviderStatus.ERROR
    this.debug.event('signing.expired', () => ({
      configurationRevision: this.configurationRevision,
      action: usable ? 'serve_verified_flags_stale' : 'runtime_default_until_verified_refresh',
    }))
    this.debug.event('provider.state_changed', () => ({
      previousState: this.status,
      state,
      reason: 'expired-proof',
    }))
    const previous = this.status
    this.proofExpiryPreviousState = previous
    this.status = state
    if (!usable)
      this.events.emit(ProviderEvents.Error, {
        ...toProviderErrorEvent(new GeneralError(signingFailureMessage('expired-proof'))),
        metadata: { responseSigningFailureReason: 'expired-proof' },
      })
    else if (previous !== ProviderStatus.STALE) this.events.emit(ProviderEvents.Stale)
    return true
  }

  /**
   * Milliseconds until the flags of a configuration are older than maxStaleAge. Infinity when there is no limit.
   * The age counts from the fetch time, or from the first use when the flags have no fetch time or a later one. The
   * device clock can only shorten it: the monotonic clock also counts from the first use.
   */
  private staleAgeLeft(config = this.flagsConfiguration): number {
    const limit = this.configuration?.maxStaleAge
    if (limit === undefined || !config) return Number.POSITIVE_INFINITY
    let base = this.staleAgeBases.get(config)
    if (!base) {
      const wall = Date.now()
      base = {
        // A fetch time after the first use (a clock step) cannot extend the limit.
        fetchedAt: Math.min(config.precomputed?.fetchedAt ?? config.rules?.fetchedAt ?? wall, wall),
        wall,
        monotonic: monotonicNow(),
      }
      this.staleAgeBases.set(config, base)
    }
    const wallLeft = base.fetchedAt + limit - Date.now()
    const monotonicLeft = base.fetchedAt + limit - base.wall - (monotonicNow() - base.monotonic)
    return Math.max(0, Math.min(wallLeft, monotonicLeft))
  }

  /** The age limit is detected by a timer and by the check on each read; both use this transition. */
  private scheduleStaleAge(): void {
    clearTimeout(this.staleAgeTimer)
    this.staleAgeTimer = undefined
    const left = this.staleAgeLeft()
    if (left === Number.POSITIVE_INFINITY || this.closed || this.staleAgeExceeded) return
    const config = this.flagsConfiguration
    this.staleAgeTimer = setTimeout(
      () => {
        this.staleAgeTimer = undefined
        // A timer can fire a little early: re-arm until the limit.
        if (this.flagsConfiguration === config && !this.signalStaleAge()) this.scheduleStaleAge()
      },
      Math.min(2 ** 31 - 1, left)
    )
  }

  /** Returns whether the flags in use are older than maxStaleAge, and changes the state to ERROR once. */
  private signalStaleAge(): boolean {
    if (this.staleAgeLeft() > 0) return false
    if (this.staleAgeExceeded) return true
    this.staleAgeExceeded = true
    if (this.status !== ProviderStatus.READY && this.status !== ProviderStatus.STALE) return true
    this.debug.event('provider.state_changed', () => ({
      previousState: this.status,
      state: ProviderStatus.ERROR,
      reason: 'max-stale-age',
    }))
    this.status = ProviderStatus.ERROR
    this.events.emit(ProviderEvents.Error, toProviderErrorEvent(new GeneralError(STALE_AGE_MESSAGE)))
    return true
  }

  /**
   * After a backward clock step larger than the tolerance, the proof is current again when the clock returns into its
   * window before the deadline. Restore the state from before the expiry, and schedule the timer at expires-at again.
   * After the controller sees the deadline, the proof does not become current again.
   */
  private recoverFromProofExpiry(): void {
    const signing = this.configuration?.responseSigning
    const from = this.status
    if (
      !this.proofExpirySignaled ||
      this.staleAgeExceeded ||
      (from !== ProviderStatus.STALE && from !== ProviderStatus.ERROR) ||
      !signing?.isVerified(this.flagsConfiguration, this.requestedEvaluationContext)
    )
      return
    const state = this.proofExpiryPreviousState ?? ProviderStatus.READY
    this.proofExpirySignaled = false
    this.debug.event('provider.state_changed', () => ({ previousState: from, state, reason: 'proof-current' }))
    this.status = state
    if (state === ProviderStatus.READY) this.events.emit(ProviderEvents.Ready)
    else if (from === ProviderStatus.ERROR) this.events.emit(ProviderEvents.Stale)
    this.scheduleProofExpiry()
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
    const optOutEnabled = this.experimentationOptOutMode !== ExperimentationOptOutMode.Disabled
    const context = optOutEnabled ? this.requestedEvaluationContext : (this.evaluationContext ?? {})
    const signing = this.configuration?.responseSigning
    const unverified =
      signing?.mode === 'required' && !signing.isUsable(this.flagsConfiguration, this.requestedEvaluationContext)
    // Expired and not usable: expireVerifiedFlags.
    const strictExpiry = this.signalProofExpiry() && unverified
    const staleAge = this.signalStaleAge()
    const verificationMessage = staleAge
      ? STALE_AGE_MESSAGE
      : strictExpiry
        ? signingFailureMessage('expired-proof')
        : unverified
          ? this.verificationError?.message
          : undefined
    const failure = strictExpiry ? 'expired-proof' : this.verificationError?.reason
    const result: ResolutionDetails<FlagTypeToValue<T>> = verificationMessage
      ? {
          value: defaultValue,
          reason: StandardResolutionReasons.ERROR,
          errorCode: ErrorCode.GENERAL,
          errorMessage: verificationMessage,
          ...(!staleAge && failure && { flagMetadata: { responseSigningFailureReason: failure } }),
        }
      : evaluatePrecomputedConfiguration(
          unverified ? undefined : this.flagsConfiguration,
          type,
          flagKey,
          defaultValue,
          context,
          this.experimentationOptOutMode,
          _logger,
          diagnostics
        )
    // A well-formed context is waiting for usable assignments, not invalid.
    const awaitingAssignments =
      optOutEnabled &&
      result.errorCode === ErrorCode.INVALID_CONTEXT &&
      experimentationOptOutPolicy(context, this.experimentationOptOutMode) !== undefined
    const boundResult = awaitingAssignments
      ? {
          ...result,
          errorCode: ErrorCode.PROVIDER_NOT_READY,
          errorMessage: 'Assignments for the current evaluation context are not available',
        }
      : result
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
