import type {
  AssignmentCache,
  EvaluationDiagnostics,
  FlagsConfiguration,
  FlagTypeToValue,
  ProviderReadyWhen,
} from '@datadog/flagging-core'
import {
  completeExposureDecision,
  computeConfigurationId as computeStructuralConfigurationId,
  evaluate,
  type FlagsConfigurationError,
  getFlagsConfigurationError,
} from '@datadog/flagging-core'
import {
  type AllFlagsLoadedOutcome,
  type AllFlagsLoadedTracker,
  createAllFlagsLoadedTracker,
} from '@datadog/flagging-core/rules-based'
import type {
  EvaluationContext,
  FlagValueType,
  Hook,
  Logger,
  ProviderMetadata,
  ResolutionDetails,
} from '@openfeature/web-sdk'
import {
  GeneralError,
  InvalidContextError,
  OpenFeatureError,
  ParseError,
  ProviderEvents,
  ProviderNotReadyError,
} from '@openfeature/web-sdk'
import {
  configurationDebugFields,
  configurationSummaryFields,
  type DebugConfiguration,
  debugOptions,
  evaluationDebug,
  registerDebugLogger,
} from '../debug'
import { extractAssignmentToken } from '../domain/assignment-token'
import type { EvaluationTelemetryOptOutConfiguration, ProviderRecordingConfiguration } from '../domain/configuration'
import {
  fetchRulesConfigurationProgressively,
  type ProgressiveRulesConfigurationFetchOptions,
} from '../transport/fetchRulesConfiguration'
import { type ProgressiveRulesFetch, REPLACED_LOAD } from '../transport/progressiveRules'
import { withCoreConfigurationId } from './core-provider-metadata'
import { toProviderErrorEvent } from './error-event'
import {
  bindEvaluationTelemetryResult,
  createEvaluationTelemetryPolicy,
  type EvaluationTelemetryPolicy,
} from './evaluation-telemetry-policy'
import {
  type ExperimentationOptOutConfiguration,
  type ExperimentationOptOutMode,
  getExperimentationOptOutMode,
} from './experimentation-opt-out'
import { registerDatadogProvider, supportsExposureAdmission } from './exposure-scope'
import { stampExposureCacheVerdict } from './exposures'
import { getPrecomputedDependencyEvaluations } from './precomputed-dependencies'
import { INIT_TIMEOUT_MS, runProgressiveSession } from './progressive-rules-session'
import { DatadogProviderBase } from './provider-base'
import { omitEvaluationTimestamp } from './stable-flag-metadata'

export interface DatadogCoreProviderConfiguration
  extends
    ProviderRecordingConfiguration,
    EvaluationTelemetryOptOutConfiguration,
    ExperimentationOptOutConfiguration,
    DebugConfiguration {
  /**
   * Exposure cache shared with a tracking controller
   * (`createDatadogExposureLoggingHook().exposureCache`). Enables the exposure
   * deduplication verdict in flag metadata, used by the public `ExposureHook`.
   * Without it, evaluations carry no exposure verdict. Ignored when
   * `recordExposures` is false.
   */
  exposureCache?: AssignmentCache
}

export class DatadogCoreProvider extends DatadogProviderBase {
  // Finalizes the shared exposure decision at provider level, so it is complete
  // before application after hooks (which may evaluate the same flag again)
  // and before the tracking and customer hooks read the verdict.
  readonly hooks: Hook[] = [
    {
      finally: (context, details) => {
        if (!supportsExposureAdmission(context)) return
        for (const dependency of getPrecomputedDependencyEvaluations(details)) {
          if (dependency.isPresentInAssignment) completeExposureDecision(dependency)
        }
        completeExposureDecision(details)
      },
    },
  ]

  readonly metadata: ProviderMetadata = {
    name: 'datadog-core',
  }

  private flagsConfiguration: FlagsConfiguration | undefined
  private flagsConfigurationId: string | undefined
  private fallbackConfigurationSequence = 0
  private context: EvaluationContext | undefined
  private readonly telemetryPolicy: EvaluationTelemetryPolicy
  private readonly experimentationOptOutMode: ExperimentationOptOutMode
  private readonly exposureCache: AssignmentCache | undefined
  private allFlagsLoadedTracker: AllFlagsLoadedTracker | undefined
  private cancelProgressiveLoad: (() => void) | undefined
  private progressiveReady: Promise<void> | undefined
  private progressiveDeadline: Promise<never> | undefined
  private awaitingProgressiveReady = false
  private markLoadReplaced: (() => void) | undefined
  private progressiveFailure: { error: unknown; configuration: FlagsConfiguration | undefined } | undefined
  /** A progressive load reported STALE or ERROR, so the next ready install emits READY even with flags installed. */
  private progressiveRecoveryPending = false
  private readonly incompleteConfigurations = new WeakSet<FlagsConfiguration>()

  constructor(options: DatadogCoreProviderConfiguration = {}) {
    super(options)
    registerDebugLogger(this.metadata, this.debug)
    this.debug.event('init.configuration', () => ({
      mode: 'application_managed',
      automaticFetch: false,
      automaticTracking: false,
      options: debugOptions(options),
    }))
    this.experimentationOptOutMode = getExperimentationOptOutMode(options, this.debug)
    if (this.debug.enabled)
      this.hooks.push({
        before: (context) =>
          evaluationDebug(context.context, this.debug, 'before').event('evaluation.requested', () => ({ context })),
        finally: (context, details) =>
          evaluationDebug(context.context, this.debug).event('evaluation.returned', () => ({ context, details })),
      })
    const recordExposures = options.recordExposures !== false
    // Without exposures, the shared cache is neither read nor written.
    this.exposureCache = recordExposures ? options.exposureCache : undefined
    this.telemetryPolicy = createEvaluationTelemetryPolicy(this.metadata, options)
    registerDatadogProvider(this.metadata, recordExposures)
  }

  getConfiguration(): FlagsConfiguration | undefined {
    return this.flagsConfiguration
  }

  /**
   * The installed configuration must not be mutated afterwards: its ID is computed from it on first use. The last
   * write wins: a progressive load still open is cancelled and settles `superseded`, so it never overwrites this.
   */
  setConfiguration(configuration: FlagsConfiguration): void {
    this.supersedeProgressiveLoad()
    this.progressiveFailure = undefined
    this.installConfiguration(configuration)
  }

  private supersedeProgressiveLoad(): void {
    this.allFlagsLoadedTracker?.settle('superseded')
    this.cancelProgressiveLoad?.()
    this.markLoadReplaced?.()
  }

  private installConfiguration(configuration: FlagsConfiguration): void {
    const hadEvaluatableConfiguration = this.canEvaluateCurrentContext()
    this.flagsConfiguration = configuration
    this.flagsConfigurationId = undefined
    this.debug.event('configuration.installed', () => ({
      ...configurationDebugFields(configuration),
      configurationId: this.getConfigurationId(),
      source: 'application',
      context: this.context,
    }))

    if (this.context === undefined) return

    const error = toOpenFeatureError(
      getFlagsConfigurationError(configuration, this.context, this.experimentationOptOutMode)
    )
    if (error) {
      this.events.emit(ProviderEvents.Error, toProviderErrorEvent(error))
      return
    }

    // A configuration that recovers from a progressive STALE or ERROR reports READY too.
    if (!hadEvaluatableConfiguration || this.progressiveRecoveryPending) {
      this.events.emit(ProviderEvents.Ready)
    }
    this.progressiveRecoveryPending = false
    this.events.emit(ProviderEvents.ConfigurationChanged)
  }

  /**
   * Resolves with how the latest progressive load ended: `complete`, `partial` (the stream was cut after the initial
   * flags), `superseded` (a newer load replaced it, or the provider closed) or `failed`. Resolves `complete` when
   * no progressive load was started. Never rejects.
   */
  allFlagsLoaded(): Promise<AllFlagsLoadedOutcome> {
    return this.allFlagsLoadedTracker?.promise ?? Promise.resolve('complete')
  }

  /**
   * Loads the flags progressively: sends the request, then installs the initial flags or the full set (by
   * `startupOptions.providerReadyWhen`) and later the full configuration. An in-flight load makes `initialize()` wait
   * for the provider to be ready. Rejects when no flags arrived. A newer load, or `onClose`, aborts the request even
   * before it has response headers.
   */
  loadProgressively(options: ProgressiveRulesConfigurationFetchOptions): Promise<void> {
    const controller = new AbortController()
    const callerSignal = options.signal
    const abortWithCaller = () => controller.abort(callerSignal?.reason)
    if (callerSignal?.aborted) abortWithCaller()
    else callerSignal?.addEventListener('abort', abortWithCaller, { once: true })
    const loading = fetchRulesConfigurationProgressively({ ...options, signal: controller.signal })
    const stopListening = () => callerSignal?.removeEventListener('abort', abortWithCaller)
    void loading
      .then(
        (load) => load.outcome,
        () => undefined
      )
      .then(stopListening)
    return this.startProgressiveLoad(loading, () => controller.abort(REPLACED_LOAD))
  }

  /**
   * Same as `loadProgressively`, for an app that sends the request itself. The init timeout then starts here. A load
   * that a newer call or `onClose` replaces is cancelled, which aborts its request. The configuration id is computed
   * per installed configuration: at ready it covers the initial flags only, and after the full load it covers the full
   * configuration, as for a plain fetch. A context change does not touch the load: the stream carries no context.
   * A `setConfiguration` call while the stream is open cancels it: the app's configuration is the last write.
   */
  setProgressiveConfiguration(loading: ProgressiveRulesFetch | Promise<ProgressiveRulesFetch>): Promise<void> {
    return this.startProgressiveLoad(loading)
  }

  private startProgressiveLoad(
    loading: ProgressiveRulesFetch | Promise<ProgressiveRulesFetch>,
    abortRequest?: () => void
  ): Promise<void> {
    this.supersedeProgressiveLoad()
    this.progressiveFailure = undefined
    const tracker = createAllFlagsLoadedTracker()
    this.allFlagsLoadedTracker = tracker
    const pending = Promise.resolve(loading)
    this.cancelProgressiveLoad = () => {
      abortRequest?.()
      void pending.then(
        (load) => load.cancel(),
        () => undefined
      )
    }
    let replaced!: () => void
    const replacedSignal = new Promise<void>((resolve) => {
      replaced = resolve
    })
    this.markLoadReplaced = replaced
    let rejectDeadline!: (error: Error) => void
    const deadline = new Promise<never>((_, reject) => {
      rejectDeadline = reject
    })
    deadline.catch(() => undefined)
    this.progressiveDeadline = deadline
    const current = () => this.allFlagsLoadedTracker === tracker && tracker.outcome === undefined

    const session = runProgressiveSession(pending, INIT_TIMEOUT_MS, {
      current,
      installReady: (configuration, readyWhen, cut) => this.installProgressiveReady(configuration, readyWhen, cut),
      installFull: (configuration) => this.installConfiguration(configuration),
      stale: () => {
        this.progressiveRecoveryPending = true
        this.events.emit(ProviderEvents.Stale)
      },
      initTimedOut: (error) => {
        // An installed configuration keeps serving evaluations, so a slow refresh is not an error.
        if (this.canEvaluateCurrentContext()) return
        this.progressiveRecoveryPending = true
        rejectDeadline(error)
        if (!this.awaitingProgressiveReady && this.context !== undefined) {
          this.events.emit(ProviderEvents.Error, toProviderErrorEvent(error))
        }
      },
      settle: (outcome) => void tracker.settle(outcome),
    }).catch((error) => {
      // A replaced load that was still waiting for its flags is not an error of the newer one.
      if (tracker.outcome === 'superseded') return
      this.progressiveRecoveryPending = true
      // A complete configuration keeps serving evaluations: a failed or cut refresh is STALE, not an error.
      if (this.servesCompleteConfiguration()) {
        if (this.context !== undefined) this.events.emit(ProviderEvents.Stale)
        throw error
      }
      this.progressiveFailure = { error, configuration: this.flagsConfiguration }
      // While `initialize()` waits, OpenFeature reports the rejection as the error status itself.
      if (!this.awaitingProgressiveReady && this.context !== undefined) {
        this.events.emit(ProviderEvents.Error, toProviderErrorEvent(error as Error))
      }
      throw error
    })
    // A replaced load settles without flags, so an `initialize()` waiting on it moves on to the newer load.
    const ready = Promise.race([session, replacedSignal])
    this.progressiveReady = ready
    const forget = () => {
      if (this.progressiveReady === ready) {
        this.progressiveReady = undefined
        this.progressiveDeadline = undefined
      }
    }
    ready.then(forget, forget)
    return ready
  }

  private installProgressiveReady(configuration: FlagsConfiguration, readyWhen: ProviderReadyWhen, cut = false) {
    const hadEvaluatableConfiguration = this.canEvaluateCurrentContext()
    // A refresh keeps a complete configuration until its own full set arrives, instead of replacing it with the
    // initial flags: flags outside the initial frame would otherwise evaluate as pending.
    // Only an initial frame or a cut stream is partial; a full set always installs.
    const keepsComplete = (readyWhen === 'initialFlagsLoaded' || cut) && this.servesCompleteConfiguration()
    if (!keepsComplete) {
      if (readyWhen === 'initialFlagsLoaded' || cut) this.incompleteConfigurations.add(configuration)
      this.flagsConfiguration = configuration
      this.flagsConfigurationId = undefined
      this.debug.event('configuration.installed', () => ({
        ...configurationDebugFields(configuration),
        configurationId: this.getConfigurationId(),
        source: 'progressive',
        context: this.context,
      }))
    }
    if (this.context === undefined || cut) return
    // While `initialize()` waits, OpenFeature reports READY itself when it resolves, so the change comes first.
    if (this.awaitingProgressiveReady) {
      if (readyWhen === 'allFlagsLoaded') this.events.emit(ProviderEvents.ConfigurationChanged)
      return
    }

    const error = toOpenFeatureError(
      getFlagsConfigurationError(this.flagsConfiguration, this.context, this.experimentationOptOutMode)
    )
    if (error) this.events.emit(ProviderEvents.Error, toProviderErrorEvent(error))
    else {
      // `allFlagsLoaded` reports the change before READY, the order an app sees while `initialize()` waits.
      if (readyWhen === 'allFlagsLoaded') this.events.emit(ProviderEvents.ConfigurationChanged)
      // A load that recovers from STALE or ERROR reports READY even though earlier flags stayed installed.
      if (!hadEvaluatableConfiguration || this.progressiveRecoveryPending) this.events.emit(ProviderEvents.Ready)
      this.progressiveRecoveryPending = false
    }
  }

  // Precomputed flags for another context are complete but cannot serve this one, so a load replaces them.
  private servesCompleteConfiguration(): boolean {
    return this.hasCompleteConfiguration() && (this.context === undefined || this.canEvaluateCurrentContext())
  }

  private hasCompleteConfiguration(): boolean {
    return this.flagsConfiguration !== undefined && !this.incompleteConfigurations.has(this.flagsConfiguration)
  }

  private toInitializeError(loadError: unknown): Error {
    return loadError instanceof OpenFeatureError
      ? loadError
      : new GeneralError(String((loadError as Error)?.message ?? loadError))
  }

  protected debugEvaluationFields(): Record<string, unknown> {
    return {
      ...configurationSummaryFields(this.flagsConfiguration),
      configurationId: this.getConfigurationId(),
      context: this.context,
      source: 'application_managed',
    }
  }

  async onClose(): Promise<void> {
    this.supersedeProgressiveLoad()
    this.debug.event('shutdown.completed', () => ({
      owner: 'application',
      configurationRetained: true,
      trackingShutdown: 'application_managed',
    }))
  }

  async initialize(context: EvaluationContext = {}): Promise<void> {
    context = extractAssignmentToken(context).context
    this.debug.event('init.started', () => ({ context }))
    this.telemetryPolicy.setContext(context)
    this.context = context

    if (this.progressiveReady && !this.canEvaluateCurrentContext()) {
      this.awaitingProgressiveReady = true
      try {
        // A newer load replaces the one being waited for: wait for it too.
        let waited: Promise<void> | undefined
        while (this.progressiveReady && this.progressiveReady !== waited) {
          waited = this.progressiveReady
          await Promise.race([waited, this.progressiveDeadline])
        }
      } catch (loadError) {
        this.debug.event('init.failed', () => ({ error: loadError, context }))
        throw this.toInitializeError(loadError)
      } finally {
        this.awaitingProgressiveReady = false
      }
    }
    // A load that failed before `initialize()` was called still fails it, unless the app installed a configuration since.
    if (this.progressiveFailure && this.progressiveFailure.configuration === this.flagsConfiguration) {
      const { error: loadError } = this.progressiveFailure
      this.debug.event('init.failed', () => ({ error: loadError, context }))
      throw this.toInitializeError(loadError)
    }

    const error = toOpenFeatureError(
      getFlagsConfigurationError(this.flagsConfiguration, this.context, this.experimentationOptOutMode)
    )
    if (error) {
      this.debug.event('init.failed', () => ({ error, context }))
      throw error
    }
    // The shared IndexedDB-backed cache loads asynchronously; cache.init() is
    // idempotent and returns the same promise the tracking controller awaits,
    // so evaluations cannot run before the persisted entries are loaded.
    await this.exposureCache?.init()
    this.progressiveRecoveryPending = false
    this.debug.event('init.completed', () => this.debugEvaluationFields())
  }

  onContextChange(_oldContext: EvaluationContext, newContext: EvaluationContext): void {
    newContext = extractAssignmentToken(newContext).context
    this.debug.event('context.accepted', () => ({
      oldContext: _oldContext,
      newContext,
      assignmentContext: this.flagsConfiguration?.precomputed?.context,
    }))
    this.telemetryPolicy.setContext(newContext)
    this.context = newContext
    const error = toOpenFeatureError(
      getFlagsConfigurationError(this.flagsConfiguration, this.context, this.experimentationOptOutMode)
    )
    if (error) {
      this.debug.event('context.rejected', () => ({ error, newContext }))
      throw error
    }
  }

  protected resolve<T extends FlagValueType>(
    type: T,
    flagKey: string,
    defaultValue: FlagTypeToValue<T>,
    context: EvaluationContext,
    logger: Logger,
    diagnostics?: EvaluationDiagnostics
  ): ResolutionDetails<FlagTypeToValue<T>> {
    context = extractAssignmentToken(context).context
    const result = withCoreConfigurationId(
      omitEvaluationTimestamp(
        evaluate(
          this.flagsConfiguration,
          type,
          flagKey,
          defaultValue,
          context,
          logger,
          this.experimentationOptOutMode,
          diagnostics
        )
      ),
      () => this.getConfigurationId()
    )
    // Stamp after the configuration id so the cache entry includes it; before
    // the SDK freezes the metadata for hooks.
    if (this.exposureCache) {
      stampExposureCacheVerdict({ ...result, flagKey }, context, this.exposureCache)
    }
    return bindEvaluationTelemetryResult(result, this.telemetryPolicy)
  }

  private canEvaluateCurrentContext(): boolean {
    return (
      this.context !== undefined &&
      !getFlagsConfigurationError(this.flagsConfiguration, this.context, this.experimentationOptOutMode)
    )
  }

  // Hashing re-encodes the whole configuration, so it waits for the first evaluation instead of delaying READY.
  private getConfigurationId(): string | undefined {
    const configuration = this.flagsConfiguration
    if (this.flagsConfigurationId !== undefined || !configuration) return this.flagsConfigurationId
    const id = this.computeConfigurationId(configuration)
    // Hashing can run application code (a toJSON in the features object) that installs another configuration.
    if (this.flagsConfiguration === configuration) this.flagsConfigurationId = id
    return id
  }

  private computeConfigurationId(configuration: FlagsConfiguration): string {
    try {
      return computeStructuralConfigurationId(configuration)
    } catch {
      this.fallbackConfigurationSequence += 1
      return `core-configuration-${this.fallbackConfigurationSequence}`
    }
  }
}

function toOpenFeatureError(error: FlagsConfigurationError | undefined): Error | undefined {
  if (!error) return undefined
  if (error.errorCode === 'PARSE_ERROR') return new ParseError(error.errorMessage)
  if (error.errorCode === 'INVALID_CONTEXT') return new InvalidContextError(error.errorMessage)
  return new ProviderNotReadyError(error.errorMessage)
}
