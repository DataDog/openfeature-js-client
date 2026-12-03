import type { Configuration, EndpointBuilder, InitConfiguration } from '@datadog/browser-core'
import { buildEndpointHost, validateAndBuildConfiguration } from '@datadog/browser-core'
import type { FlagSelection, FlagsConfiguration } from '@datadog/flagging-core'
import type { EvaluationContext } from '@openfeature/web-sdk'
import {
  createDebugLogger,
  type DebugConfiguration,
  type DebugLogger,
  debugOptions,
  debugUrl,
  registerDebugEndpoint,
} from '../debug'
import type { ExperimentationOptOutConfiguration } from '../openfeature/experimentation-opt-out'
import type { DDRum } from '../openfeature/rumIntegration'
import { createFlagsConfigurationFetcher } from '../transport/fetchConfiguration'
import {
  createResponseSigningController,
  type ResponseSigningConfiguration,
  type ResponseSigningController,
} from '../transport/responseSigning/controller'
import { isSigningSite } from '../transport/responseSigning/trustRoots'

export interface EvaluationTelemetryOptOutConfiguration {
  /**
   * Enable evaluation telemetry suppression through `dd_evaluation_telemetry_opt_out` (default: false).
   * Only boolean true suppresses new evaluation telemetry and automatic RUM flag annotations.
   * The attribute remains available to targeting and exposure reporting.
   */
  enableEvaluationTelemetryOptOutParameter?: boolean
}

/**
 * Per-provider recording options. They only narrow what the other tracking options
 * and shared tracking hooks enable. With both off, a provider evaluates flags
 * without recording anything, and another provider can record the exposure later.
 */
export interface ProviderRecordingConfiguration {
  /**
   * Whether this provider's evaluations are exposures (default: true). With this
   * off, nothing is sent to the exposure intake, the exposure cache is neither read
   * nor written, and `ExposureHook` reports `isExposure()` false, also through
   * shared hooks from `createDatadogExposureLoggingHook`. A later evaluation of the
   * same flag through another provider still records its exposure.
   * Unlike `trackExposures: false`, which still records exposures without sending them.
   */
  recordExposures?: boolean

  /**
   * Whether this provider's evaluations send evaluation telemetry (default: true).
   * With this off, no flag evaluation events are sent and no RUM feature flag
   * evaluations are added, also through shared tracking hooks. With
   * `DatadogProvider`, the RUM user still enriches the evaluation context.
   */
  trackEvaluations?: boolean
}

/**
 * Init Configuration for the Flagging SDK.
 */
export interface FlaggingTrackingInitConfiguration extends InitConfiguration, DebugConfiguration {
  /**
   * The RUM application ID.
   */
  applicationId?: string

  /**
   * RUM integration options
   * @deprecated Use enableExposureLogging instead. RUM-based exposure tracking will be removed in a future version.
   */
  rum?: {
    /**
     * The RUM SDK instance to use for tracking
     * @deprecated Use enableExposureLogging instead
     */
    sdk: DDRum
    /**
     * Whether to track feature flag evaluations in RUM
     * @deprecated Use enableExposureLogging instead
     */
    ddFlaggingTracking?: boolean
  }

  /**
   * Whether to track exposures (default: true). With this off, the SDK sends no
   * exposure events to Datadog, but exposure recording keeps working for the
   * customer exposure hook and the deduplication cache still records.
   */
  trackExposures?: boolean

  /**
   * Whether to enable exposure logging via the exposures intake
   * @deprecated Use trackExposures instead. When both are set, trackExposures wins.
   */
  enableExposureLogging?: boolean

  /**
   * Whether to enable flag evaluation tracking via the flag evaluation intake
   */
  enableFlagEvaluationTracking?: boolean

  /**
   * Whether to enable RUM integration (default: true). This includes feature flag assignment details in RUM events
   * and flat primitive RUM user properties in the OpenFeature evaluation context.
   * See: https://docs.datadoghq.com/real_user_monitoring/feature_flag_tracking/
   */
  enableRumFeatureFlagTracking?: boolean

  /**
   * Flag evaluation tracking interval in milliseconds (default: 10000ms)
   */
  flagEvaluationTrackingInterval?: number
}

/**
 * Init Configuration for the online Flagging provider.
 */
export interface FlaggingInitConfiguration
  extends
    FlaggingTrackingInitConfiguration,
    ProviderRecordingConfiguration,
    EvaluationTelemetryOptOutConfiguration,
    ExperimentationOptOutConfiguration {
  /**
   * Initial flags configuration (precomputed flags)
   */
  initialFlagsConfiguration?: FlagsConfiguration

  /**
   * Experimental. Response signing is in preview and works only on the Datadog staging site. The API can change or be removed in a minor release, based on customer feedback.
   *
   * Opt-in assignment response signing. Default: off. Staging only (`site: 'datad0g.com'`); production is not
   * supported yet.
   * @experimental
   */
  experimentalResponseSigning?: ResponseSigningConfiguration

  /**
   * Optional. Milliseconds. Default: no limit.
   *
   * The longest time that the provider serves flags after it got them from the server. It applies in all response
   * signing modes, also when signing is off, and to flags from the local cache. It limits the time for which a proxy
   * that blocks refreshes can keep old flags in use. After this time, the provider changes to ERROR and returns
   * default values until it gets new flags. The SDK counts the age from the fetch time of the flags, on the device
   * clock and on the monotonic clock, so a device clock that is set back cannot extend it.
   */
  maxStaleAge?: number

  /**
   * Custom headers to add to the request to the Datadog API.
   */
  customHeaders?: Record<string, string>

  /**
   * Whether to overwrite the default request headers.
   */
  overwriteRequestHeaders?: boolean

  /**
   * Proxy URL for flagging configuration requests. If set, this will be used instead of the site parameter.
   */
  flaggingProxy?: string

  /**
   * Fetch implementation used only for flag configuration requests. It receives the provider-generated RequestInit,
   * including authentication and configured custom headers. Exposure and flag-evaluation intake requests do not use it.
   */
  flagConfigurationFetch?: typeof globalThis.fetch

  /**
   * Load only the flags that match these tags or key patterns. Tags match exactly, and key patterns are whole-key
   * globs where only `*` is special. Fixed at initialization. A selection over a limit is not sent, and the full
   * configuration is loaded. See the README for the limits.
   */
  flagSelection?: FlagSelection
}

export interface FlaggingTrackingConfiguration extends Configuration {
  /** @internal Local diagnostics, never included in remote payloads. */
  debug?: DebugLogger
  applicationId?: string
  flagEvaluationTrackingInterval: number

  // Inherited from Configuration via TransportConfiguration.
  // Declared explicitly here to make the contract visible to consumers of FlaggingTrackingConfiguration.
  flagEvaluationEndpointBuilder: EndpointBuilder
}

export interface FlaggingConfiguration extends FlaggingTrackingConfiguration {
  responseSigning?: ResponseSigningController
  /** Milliseconds. undefined: no limit. */
  maxStaleAge?: number
  fetchFlagsConfiguration: (
    context: EvaluationContext,
    options?: { signal?: AbortSignal; assignmentToken?: unknown }
  ) => Promise<FlagsConfiguration>
}

let warnedEnableExposureLoggingDeprecation = false

/**
 * Resolve the exposure tracking toggle: `trackExposures` wins over the deprecated
 * `enableExposureLogging`, and both default to `enabledByDefault`.
 */
export function resolveTrackExposures(
  initConfiguration: Partial<FlaggingTrackingInitConfiguration>,
  enabledByDefault: boolean
): boolean {
  if (initConfiguration.enableExposureLogging !== undefined && !warnedEnableExposureLoggingDeprecation) {
    warnedEnableExposureLoggingDeprecation = true
    console.warn(
      'enableExposureLogging is deprecated and will be removed in a future version. Use trackExposures instead.'
    )
  }
  return initConfiguration.trackExposures ?? initConfiguration.enableExposureLogging ?? enabledByDefault
}

export function validateAndBuildFlaggingTrackingConfiguration(
  initConfiguration: FlaggingTrackingInitConfiguration,
  debug = createDebugLogger(initConfiguration.debugMode, 'tracking')
): FlaggingTrackingConfiguration | undefined {
  debug.event('init.configuration', () => ({ options: debugOptions(initConfiguration) }))
  let baseConfiguration: Configuration | undefined
  try {
    baseConfiguration = validateAndBuildConfiguration(initConfiguration)
  } catch (error) {
    debug.event('init.failed', () => ({ error, stage: 'configuration_validation' }))
    throw error
  }
  if (!baseConfiguration) {
    debug.event('init.failed', () => ({
      reason: 'invalid_configuration',
      clientTokenPresent: !!Object.getOwnPropertyDescriptor(initConfiguration, 'clientToken')?.value,
      validationIssues: configurationIssues(initConfiguration),
    }))
    return
  }
  // These reads are operational. Diagnostics reuse their values rather than invoking customer accessors again.
  const configuration = {
    applicationId: initConfiguration.applicationId,
    flagEvaluationTrackingInterval: initConfiguration.flagEvaluationTrackingInterval ?? 10000,
    ...baseConfiguration,
    debug,
  }
  if (debug.enabled) {
    const descriptor = Object.getOwnPropertyDescriptor(initConfiguration, 'proxy')
    const source =
      descriptor && 'value' in descriptor
        ? typeof descriptor.value === 'function'
          ? 'callback'
          : descriptor.value
            ? 'proxy'
            : 'sdk'
        : 'proxy' in initConfiguration
          ? 'unknown'
          : 'sdk'
    registerDebugEndpoint(configuration.exposuresEndpointBuilder, source)
    registerDebugEndpoint(configuration.flagEvaluationEndpointBuilder, source)
  }
  debug.event('init.effective_configuration', () => {
    const properties = Object.getOwnPropertyDescriptors(initConfiguration)
    const proxy = properties.proxy
    const proxyValue = proxy && 'value' in proxy ? proxy.value : undefined
    const route = (path: string) => {
      if (proxy && !('value' in proxy)) return { resolution: 'at_send', reason: 'proxy_accessor' }
      if (typeof proxyValue === 'function') return { resolution: 'at_send', reason: 'custom_proxy_callback' }
      if (typeof proxyValue === 'string' && proxyValue) return { proxy: debugUrl(proxyValue, 'proxy'), path }
      return `https://${buildEndpointHost({ clientToken: '', site: configuration.site })}${path}`
    }
    const defaultUsed = (field: string) => {
      const property = properties[field]
      return property && !('value' in property) ? 'accessor_not_reinspected' : property?.value == null
    }
    return {
      site: configuration.site,
      env: configuration.env,
      service: configuration.service,
      applicationId: configuration.applicationId,
      evaluationIntervalMs: configuration.flagEvaluationTrackingInterval,
      defaults: { site: defaultUsed('site'), evaluationInterval: defaultUsed('flagEvaluationTrackingInterval') },
      trackingRoutes: { exposure: route('/api/v2/exposures'), evaluation: route('/api/v2/flagevaluation') },
      openFeatureVersion: 'not_exposed_by_runtime_api',
      registration: 'application_managed; client/domain observed on evaluation',
    }
  })
  return configuration
}

export function validateAndBuildFlaggingConfiguration(
  initConfiguration: FlaggingInitConfiguration,
  debug = createDebugLogger(initConfiguration.debugMode)
): FlaggingConfiguration | undefined {
  const trackingConfiguration = validateAndBuildFlaggingTrackingConfiguration(initConfiguration, debug)
  if (!trackingConfiguration) {
    // Invalid ordinary configuration must never erase a requested required-signing policy.
    if (initConfiguration.experimentalResponseSigning?.mode === 'required' && isSigningSite(initConfiguration.site))
      throw new Error('Required response signing needs valid provider configuration')
    return
  }
  const { maxStaleAge } = initConfiguration
  if (maxStaleAge !== undefined && !(typeof maxStaleAge === 'number' && maxStaleAge > 0 && maxStaleAge < Infinity)) {
    debug.event('init.failed', () => ({ field: 'maxStaleAge', reason: 'invalid_max_stale_age' }))
    throw new Error('Invalid maxStaleAge')
  }

  const snapshot =
    initConfiguration.experimentalResponseSigning &&
    initConfiguration.experimentalResponseSigning.mode !== 'off' &&
    isSigningSite(initConfiguration.site)
      ? { ...initConfiguration, customHeaders: { ...initConfiguration.customHeaders } }
      : initConfiguration
  const responseSigning = createResponseSigningController(
    initConfiguration.experimentalResponseSigning,
    {
      clientToken: snapshot.clientToken,
      applicationId: snapshot.applicationId,
      env: snapshot.env,
      site: snapshot.site,
      flaggingProxy: snapshot.flaggingProxy,
      customHeaders: snapshot.customHeaders,
      overwriteRequestHeaders: snapshot.overwriteRequestHeaders,
      flagSelection: snapshot.flagSelection,
    },
    debug
  )
  return {
    responseSigning,
    maxStaleAge,
    fetchFlagsConfiguration: createFlagsConfigurationFetcher(snapshot, responseSigning ?? null, debug),
    ...trackingConfiguration,
  }
}

/** Explain ordinary validation failures using data properties only; never re-read user accessors. */
function configurationIssues(options: object): Array<{ field: string; reason: string; value?: unknown }> {
  const descriptors = Object.getOwnPropertyDescriptors(options)
  const value = (key: string) => descriptors[key]?.value
  const issues: Array<{ field: string; reason: string; value?: unknown }> = []
  if (!value('clientToken')) issues.push({ field: 'clientToken', reason: 'required_credential_missing_or_accessor' })
  for (const field of ['env', 'service', 'version']) {
    const raw = value(field)
    if (raw != null && typeof raw !== 'string') issues.push({ field, reason: 'expected_string', value: raw })
  }
  for (const field of [
    'sessionSampleRate',
    'telemetrySampleRate',
    'telemetryConfigurationSampleRate',
    'telemetryUsageSampleRate',
  ]) {
    const raw = value(field)
    if (raw !== undefined && (typeof raw !== 'number' || !(raw >= 0 && raw <= 100)))
      issues.push({ field, reason: 'expected_percentage_0_to_100', value: raw })
  }
  const site = value('site')
  if (site && typeof site === 'string' && !/(datadog|ddog|datad0g|dd0g)/.test(site))
    issues.push({ field: 'site', reason: 'unsupported_site', value: site })
  const consent = value('trackingConsent')
  if (consent !== undefined && consent !== 'granted' && consent !== 'not-granted')
    issues.push({ field: 'trackingConsent', reason: 'expected_granted_or_not_granted', value: consent })
  const origins = value('allowedTrackingOrigins')
  if (origins !== undefined)
    issues.push({
      field: 'allowedTrackingOrigins',
      reason: Array.isArray(origins) ? 'check_origin_and_proxy_validation' : 'expected_array',
      value: origins,
    })
  if (!issues.length)
    issues.push({ field: 'configuration', reason: 'shared_core_rejected; see_validation_console_error' })
  return issues
}
