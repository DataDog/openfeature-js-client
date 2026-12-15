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
  configurationToString,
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
import type { ProgressiveRulesFetch } from '../transport/progressiveRules'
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
  private changedAfterInitialize = false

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

  /** The installed configuration must not be mutated afterwards: its ID is computed from it on first use. */
  setConfiguration(configuration: FlagsConfiguration): void {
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

    if (!hadEvaluatableConfiguration) {
      this.events.emit(ProviderEvents.Ready)
    }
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
   * for the provider to be ready. Rejects when no flags arrived.
   */
  loadProgressively(options: ProgressiveRulesConfigurationFetchOptions): Promise<void> {
    return this.setProgressiveConfiguration(fetchRulesConfigurationProgressively(options))
  }

  /**
   * Same as `loadProgressively`, for an app that sends the request itself. The init timeout then starts here. A load
   * that a newer call or `onClose` replaces is cancelled, which aborts its request. The configuration id is computed
   * per installed configuration: at ready it covers the initial flags only, and after the full load it covers the full
   * configuration, as for a plain fetch. A context change does not touch the load: the stream carries no context.
   */
  setProgressiveConfiguration(loading: ProgressiveRulesFetch | Promise<ProgressiveRulesFetch>): Promise<void> {
    this.allFlagsLoadedTracker?.settle('superseded')
    this.cancelProgressiveLoad?.()
    const tracker = createAllFlagsLoadedTracker()
    this.allFlagsLoadedTracker = tracker
    const pending = Promise.resolve(loading)
    this.cancelProgressiveLoad = () =>
      void pending.then(
        (load) => load.cancel(),
        () => undefined
      )
    let rejectDeadline!: (error: Error) => void
    const deadline = new Promise<never>((_, reject) => {
      rejectDeadline = reject
    })
    deadline.catch(() => undefined)
    this.progressiveDeadline = deadline
    const current = () => this.allFlagsLoadedTracker === tracker && tracker.outcome === undefined

    const ready = runProgressiveSession(pending, INIT_TIMEOUT_MS, {
      current,
      installReady: (configuration, readyWhen, cut) => this.installProgressiveReady(configuration, readyWhen, cut),
      installFull: (configuration) => this.setConfiguration(configuration),
      stale: () => this.events.emit(ProviderEvents.Stale),
      initTimedOut: (error) => {
        rejectDeadline(error)
        if (!this.awaitingProgressiveReady && this.context !== undefined) {
          this.events.emit(ProviderEvents.Error, toProviderErrorEvent(error))
        }
      },
      settle: (outcome) => void tracker.settle(outcome),
    }).catch((error) => {
      // A replaced load that was still waiting for its flags is not an error of the newer one.
      if (tracker.outcome === 'superseded') return
      // While `initialize()` waits, OpenFeature reports the rejection as the error status itself.
      if (!this.awaitingProgressiveReady && this.context !== undefined) {
        this.events.emit(ProviderEvents.Error, toProviderErrorEvent(error as Error))
      }
      throw error
    })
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
    this.flagsConfiguration = configuration
    this.flagsConfigurationId = this.computeConfigurationId(configuration)
    this.debug.event('configuration.installed', () => ({
      ...configurationDebugFields(configuration),
      configurationId: this.flagsConfigurationId,
      source: 'progressive',
      context: this.context,
    }))
    if (this.context === undefined || cut) return
    // While `initialize()` waits, OpenFeature reports READY itself when it resolves.
    if (this.awaitingProgressiveReady) {
      this.changedAfterInitialize = readyWhen === 'allFlagsLoaded'
      return
    }

    const error = toOpenFeatureError(
      getFlagsConfigurationError(configuration, this.context, this.experimentationOptOutMode)
    )
    if (error) this.events.emit(ProviderEvents.Error, toProviderErrorEvent(error))
    else {
      if (!hadEvaluatableConfiguration) this.events.emit(ProviderEvents.Ready)
      if (readyWhen === 'allFlagsLoaded') this.events.emit(ProviderEvents.ConfigurationChanged)
    }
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
    this.allFlagsLoadedTracker?.settle('superseded')
    this.cancelProgressiveLoad?.()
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

    if (this.progressiveReady) {
      this.awaitingProgressiveReady = true
      try {
        await Promise.race([this.progressiveReady, this.progressiveDeadline])
      } catch (loadError) {
        this.debug.event('init.failed', () => ({ error: loadError, context }))
        throw loadError instanceof OpenFeatureError
          ? loadError
          : new GeneralError(String((loadError as Error)?.message ?? loadError))
      } finally {
        this.awaitingProgressiveReady = false
      }
      if (this.changedAfterInitialize) {
        this.changedAfterInitialize = false
        // OpenFeature emits READY when this promise resolves; the change follows it.
        setTimeout(() => this.events.emit(ProviderEvents.ConfigurationChanged), 0)
      }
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
