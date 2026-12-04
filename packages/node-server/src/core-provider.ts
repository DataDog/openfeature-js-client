import type { Channel } from 'node:diagnostics_channel'
import {
  type AssignmentCache,
  type ExposureEvent,
  evaluatePrecomputedConfiguration,
  type FlagsConfiguration,
  type FlagTypeToValue,
  getFlagsConfigurationError,
  getPrecomputedContext,
  LRUInMemoryAssignmentCache,
  parsePrecomputedConfigurationResponse,
} from '@datadog/flagging-core'
import { configurationFromString, configurationToString } from '@datadog/flagging-core/rules-based'
import type {
  EvaluationContext,
  FlagValueType,
  Hook,
  JsonValue,
  Logger,
  Provider,
  ProviderEventEmitter,
  ResolutionDetails,
  ServerProviderEvents,
} from '@openfeature/server-sdk'
import { evaluateWithTrace } from './configuration/evaluation'
import { type ExperimentationOptOutMode, resolveExperimentationOptOutMode } from './experimentation-opt-out'
import { NodeProviderEventEmitter } from './provider-event-emitter'
import { type SDKDiagnostic, SDKDiagnostics } from './sdk-diagnostics'
import {
  DependencyTelemetrySidecar,
  type DependencyTelemetrySidecarApi,
  ExposureLoggingHook,
  prepareExposure,
  stageDependencyTelemetry,
  stripAssignmentToken,
} from './tracking'

export interface DatadogCoreProviderOptions {
  /** Initial locally supplied configuration. No configuration requests are made. */
  configuration: FlagsConfiguration
  /** Receives diagnostic observations during construction without awaiting delivery. Omit to disable measurement. */
  onDiagnostic?: (diagnostic: SDKDiagnostic) => void | Promise<void>
  /** Experiment exclusion policy. Defaults to Disabled. */
  experimentationOptOutMode?: ExperimentationOptOutMode
  /**
   * Caller-owned cache. Generation changes call clear() without awaiting it; onClose() never clears it.
   * The provider never calls init(); initialize persistent caches before constructing the provider.
   * clear() must synchronously invalidate has(); deferred persistence must preserve later admissions.
   * Installs no hook or uploader. @internal
   */
  exposureCache?: AssignmentCache
  /**
   * Tracer-owned exposure sink. Installs a hook on provider.hooks; without exposureCache, the provider
   * creates its own cache and clears it in onClose(). Does not initialize an uploader. @internal
   */
  exposureChannel?: Channel<ExposureEvent>
  /** Consumed by the integration's root evaluation hook. @internal */
  dependencyTelemetrySidecar?: DependencyTelemetrySidecarApi
}

/** Locally initialized provider. Fetching and event delivery are caller-owned. */
export class DatadogCoreProvider implements Provider {
  readonly metadata = { name: 'datadog-core' }
  readonly runsOn = 'server' as const
  readonly hooks: Hook[] = []
  readonly events: ProviderEventEmitter<ServerProviderEvents> = new NodeProviderEventEmitter()
  private readonly diagnostics?: SDKDiagnostics
  private configuration: FlagsConfiguration
  private readonly experimentationOptOutMode: ExperimentationOptOutMode
  private readonly exposureCache: AssignmentCache | undefined
  private readonly ownsExposureCache: boolean
  private readonly dependencyTelemetrySidecar: DependencyTelemetrySidecarApi

  // No initialize(): a valid configuration is required before OpenFeature registration.
  constructor(options: DatadogCoreProviderOptions) {
    this.diagnostics = options?.onDiagnostic ? new SDKDiagnostics(options.onDiagnostic) : undefined
    this.diagnostics?.start(false)
    try {
      this.experimentationOptOutMode = resolveExperimentationOptOutMode(options?.experimentationOptOutMode)
      try {
        this.configuration = snapshotConfiguration(options.configuration)
      } catch {
        throw invalidConfiguration()
      }
      this.diagnostics?.configurationReceived()
      this.dependencyTelemetrySidecar = options.dependencyTelemetrySidecar ?? new DependencyTelemetrySidecar(false)
      this.exposureCache = options.exposureCache
      this.ownsExposureCache = options.exposureCache === undefined && options.exposureChannel !== undefined
      if (options.exposureChannel) {
        this.exposureCache ??= new LRUInMemoryAssignmentCache(50_000)
        this.hooks.push(
          new ExposureLoggingHook(this.exposureCache, options.exposureChannel, this.dependencyTelemetrySidecar)
        )
      }
      this.diagnostics?.finish('ready')
    } catch (error) {
      this.diagnostics?.finish('failed')
      throw error
    }
  }

  /** Allocate a full validated, detached copy. Use outside the evaluation path; apply changes with setConfiguration(). */
  getConfiguration(): FlagsConfiguration {
    return snapshotConfiguration(this.configuration)
  }

  /** Validate and copy before replacement. Invalid input throws TypeError and leaves the active snapshot unchanged. */
  setConfiguration(configuration: FlagsConfiguration): void {
    const next = snapshotConfiguration(configuration)
    const previousGeneration = configurationGeneration(this.configuration)
    this.configuration = next
    if (previousGeneration !== configurationGeneration(next)) {
      try {
        const reset = this.exposureCache?.clear()
        if (reset) void reset.catch(() => {})
      } catch {
        // Cache failures must not interrupt replacement or its change notification.
      }
    }
    this.events.emit('PROVIDER_CONFIGURATION_CHANGED' as ServerProviderEvents.ConfigurationChanged)
  }

  /** Called by the integration once before a sequential configuration poll, including its retries. */
  reportConfigurationFetchStart(): void {
    this.diagnostics?.fetchStarted()
  }

  /** Called after the poll succeeds or exhausts retries; cancellations are not fetch failures. */
  reportConfigurationFetchResult(success: boolean): void {
    this.diagnostics?.fetchResult(success)
  }

  /** Stops diagnostics permanently and clears the provider-owned exposure cache. Await before closing delivery. */
  async onClose(): Promise<void> {
    this.diagnostics?.close()
    if (this.ownsExposureCache) await this.exposureCache?.clear()
  }

  async resolveBooleanEvaluation(
    flagKey: string,
    defaultValue: boolean,
    context: EvaluationContext,
    logger: Logger
  ): Promise<ResolutionDetails<boolean>> {
    return this.resolve('boolean', flagKey, defaultValue, context, logger)
  }

  async resolveStringEvaluation(
    flagKey: string,
    defaultValue: string,
    context: EvaluationContext,
    logger: Logger
  ): Promise<ResolutionDetails<string>> {
    return this.resolve('string', flagKey, defaultValue, context, logger)
  }

  async resolveNumberEvaluation(
    flagKey: string,
    defaultValue: number,
    context: EvaluationContext,
    logger: Logger
  ): Promise<ResolutionDetails<number>> {
    return this.resolve('number', flagKey, defaultValue, context, logger)
  }

  async resolveObjectEvaluation<T extends JsonValue>(
    flagKey: string,
    defaultValue: T,
    context: EvaluationContext,
    logger: Logger
  ): Promise<ResolutionDetails<T>> {
    const result = this.resolve('object', flagKey, defaultValue, context, logger)
    // Rules cache decoded JSON, and precomputed assignments retain their values. Do not share either between requests.
    return {
      ...result,
      value: result.variant === undefined ? result.value : structuredClone(result.value),
    } as ResolutionDetails<T>
  }

  private resolve<T extends FlagValueType>(
    type: T,
    flagKey: string,
    defaultValue: FlagTypeToValue<T>,
    context: EvaluationContext,
    logger: Logger
  ): ResolutionDetails<FlagTypeToValue<T>> {
    const configuration = this.configuration
    const targetingContext = stripAssignmentToken(context)
    let details: ResolutionDetails<FlagTypeToValue<T>>
    const rules = configuration.rules
    if (
      rules &&
      (!configuration.precomputed ||
        getFlagsConfigurationError(
          { precomputed: configuration.precomputed },
          targetingContext,
          this.experimentationOptOutMode
        ) !== undefined)
    ) {
      const trace = evaluateWithTrace(
        rules.response,
        type,
        flagKey,
        defaultValue,
        targetingContext,
        logger,
        this.experimentationOptOutMode,
        {
          collectDependencyEvaluations: this.dependencyTelemetrySidecar.collectDependencyEvaluations,
          collectDependencyExposures: this.exposureCache !== undefined,
        }
      )
      stageDependencyTelemetry(
        context,
        trace.details,
        trace.dependencyEvaluations,
        trace.dependencyExposures,
        this.exposureCache,
        this.dependencyTelemetrySidecar
      )
      details = trace.details
    } else {
      details = evaluatePrecomputedConfiguration(
        configuration,
        type,
        flagKey,
        defaultValue,
        targetingContext,
        this.experimentationOptOutMode,
        logger
      )
    }
    if (this.exposureCache) {
      prepareExposure(
        context,
        { flagKey, variant: details.variant, flagMetadata: details.flagMetadata ?? {} },
        this.exposureCache
      )
    }
    return details
  }
}

function snapshotConfiguration(configuration: FlagsConfiguration): FlagsConfiguration {
  const result: FlagsConfiguration = {}
  try {
    const rules = configuration.rules
    if (rules?.response.$typeName === 'datadog.ffe.flagging.ufc.v1.FlagsConfiguration') {
      // Validate and copy each capability independently so a bad sibling cannot discard a usable one.
      const snapshot = configurationFromString(configurationToString({ rules }))
      result.rules = snapshot.rules
    }
  } catch {
    // A separately usable precomputed capability can still be accepted.
  }
  try {
    const precomputed = configuration.precomputed
    if (precomputed) {
      const numericPlaceholderErrors = new Set<string>()
      const validated = parsePrecomputedConfigurationResponse(precomputed.response, (key, issue) => {
        if (issue.field === 'variationValue' && typeof issue.actual === 'number' && !Number.isFinite(issue.actual)) {
          numericPlaceholderErrors.add(key)
        }
      })
      if ('error' in validated) throw new TypeError('Invalid precomputed response')
      const response = validated.response
      const attributes = response.data.attributes
      const consent = attributes.observeFullEvaluationData
      const featuresByKey = new Map<string, ReturnType<typeof snapshotFeatures>>()
      const flags = Object.fromEntries(
        Object.entries(attributes.flags).map(([key, flag]) => {
          if (flag === null || typeof flag !== 'object' || Array.isArray(flag)) return [key, flag]
          const { features, ...assignment } = flag
          featuresByKey.set(key, snapshotFeatures(features))
          return [key, assignment]
        })
      )
      const context = precomputed.context
      const input = {
        ...precomputed,
        response: { ...response, data: { ...response.data, attributes: { ...attributes, flags } } },
        context: context === undefined ? undefined : stripAssignmentToken(context),
      }
      const snapshot = configurationFromString(configurationToString({ precomputed: input }))
      if (snapshot.precomputed) {
        // Serialization hooks must not turn normalized consent back on.
        const copiedAttributes = snapshot.precomputed.response.data.attributes
        if (consent === undefined) delete copiedAttributes.observeFullEvaluationData
        else copiedAttributes.observeFullEvaluationData = consent === true
        for (const [key, features] of featuresByKey) {
          if (!Object.prototype.hasOwnProperty.call(copiedAttributes.flags, key)) continue
          const flag = copiedAttributes.flags[key]
          if (flag !== null && typeof flag === 'object' && !Array.isArray(flag) && features !== undefined) {
            flag.features = features
          }
        }
        const validatedFlagErrors = { ...validated.flagErrors }
        for (const key of numericPlaceholderErrors) {
          // The codec restored and validated the numeric token; core reports its conversion as TYPE_MISMATCH.
          if (Object.prototype.hasOwnProperty.call(snapshot.precomputed.invalidNumericSources ?? {}, key)) {
            delete validatedFlagErrors[key]
          }
        }
        const quarantinedKeys = Object.keys({ ...precomputed.flagErrors, ...validatedFlagErrors })
        const flagErrors = {
          ...Object.fromEntries(quarantinedKeys.map((key) => [key, 'Invalid precomputed flag configuration'])),
          ...snapshot.precomputed.flagErrors,
        }
        if (Object.keys(flagErrors).length > 0) snapshot.precomputed.flagErrors = flagErrors
        // The portable wire validates the response but cannot preserve in-memory Date values.
        const detachedContext = getPrecomputedContext({ precomputed: input })
        if (
          detachedContext !== undefined &&
          ((detachedContext.targetingKey !== undefined && typeof detachedContext.targetingKey !== 'string') ||
            !isContextValue(detachedContext))
        ) {
          throw new TypeError('Invalid precomputed context')
        }
        snapshot.precomputed.context = detachedContext
        return { ...result, ...snapshot }
      }
    }
  } catch {
    // A separately usable rules capability can still be accepted.
  }
  if (result.rules) return result
  throw invalidConfiguration()
}

function invalidConfiguration(): TypeError {
  return new TypeError('DatadogCoreProvider requires a valid rules-based or precomputed configuration')
}

function isContextValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (value instanceof Date) return Number.isFinite(value.getTime())
  if (Array.isArray(value)) return Array.from(value).every(isContextValue)
  return typeof value === 'object' && value !== null && Object.values(value).every(isContextValue)
}

function snapshotFeatures(features: unknown):
  | Array<{
      key: string
      value: string | number | boolean
      destinations: string[]
    }>
  | undefined {
  if (!Array.isArray(features)) return undefined
  const result = []
  for (const item of features) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const { key, value, destinations } = item
    if (
      typeof key !== 'string' ||
      key === '' ||
      (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') ||
      !Array.isArray(destinations)
    )
      continue
    result.push({
      key,
      value,
      destinations: destinations.filter(
        (destination): destination is string => typeof destination === 'string' && destination !== ''
      ),
    })
  }
  return result
}

function configurationGeneration(configuration: FlagsConfiguration): string {
  const createdAt = configuration.rules?.response.createdAt
  const rules = configuration.rules ? `rules:${createdAt?.seconds}:${createdAt?.nanos}` : ''
  const precomputed = configuration.precomputed
    ? `precomputed:${configuration.precomputed.response.data.attributes.createdAt}`
    : ''
  return `${rules}|${precomputed}`
}
