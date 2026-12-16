import type {
  AssignmentCache,
  EvaluationDiagnostics,
  FlagsConfiguration,
  FlagTypeToValue,
} from '@datadog/flagging-core'
import {
  completeExposureDecision,
  evaluate,
  type FlagsConfigurationError,
  getFlagsConfigurationError,
  getMD5Hash,
} from '@datadog/flagging-core'
import { configurationToString } from '@datadog/flagging-core/rules-based'
import type {
  EvaluationContext,
  FlagValueType,
  Hook,
  Logger,
  ProviderMetadata,
  ResolutionDetails,
} from '@openfeature/web-sdk'
import { InvalidContextError, ParseError, ProviderEvents, ProviderNotReadyError } from '@openfeature/web-sdk'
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

  setConfiguration(configuration: FlagsConfiguration): void {
    const hadEvaluatableConfiguration = this.canEvaluateCurrentContext()
    this.flagsConfiguration = configuration
    this.flagsConfigurationId = this.computeConfigurationId(configuration)
    this.debug.event('configuration.installed', () => ({
      ...configurationDebugFields(configuration),
      configurationId: this.flagsConfigurationId,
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

  protected debugEvaluationFields(): Record<string, unknown> {
    return {
      ...configurationSummaryFields(this.flagsConfiguration),
      configurationId: this.flagsConfigurationId,
      context: this.context,
      source: 'application_managed',
    }
  }

  async onClose(): Promise<void> {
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
      this.flagsConfigurationId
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

  private computeConfigurationId(configuration: FlagsConfiguration): string {
    try {
      // Retrieval metadata and the UFC build timestamp can change without changing rules.
      // The backend's semantic Fingerprint() also excludes the rules' CreatedAt.
      return getMD5Hash(
        configurationToString({
          ...configuration,
          precomputed: configuration.precomputed && {
            ...sortJsonObjectKeys(configuration.precomputed),
            fetchedAt: undefined,
            etag: undefined,
          },
          rules: configuration.rules && {
            ...configuration.rules,
            response: {
              ...configuration.rules.response,
              // Protobuf map iteration follows insertion order; repeated fields must retain their order.
              flags: sortObjectKeys(configuration.rules.response.flags),
              createdAt: undefined,
            },
            fetchedAt: undefined,
            etag: undefined,
          },
        })
      )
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

// Canonicalize only the fingerprint copy, leaving the portable wire format and caller's data untouched.
function sortObjectKeys<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) as T
}

function sortJsonObjectKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sortJsonObjectKeys) as T
  if (
    value !== null &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) {
    return Object.fromEntries(
      Object.entries(sortObjectKeys(value)).map(([key, entry]) => [key, sortJsonObjectKeys(entry)])
    ) as T
  }
  return value
}
