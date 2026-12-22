import type { Configuration, EndpointBuilder, InitConfiguration } from '@datadog/browser-core'
import { buildEndpointHost, display, validateAndBuildConfiguration } from '@datadog/browser-core'
import { ConfigurationLoadingPolicy, type FlagSelection, type FlagsConfiguration } from '@datadog/flagging-core'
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
import type { ResponseSigningConfiguration, ResponseSigningController } from '../transport/responseSigning/controller'
import {
  createResponseSigningController,
  type SigningControllerOptions,
} from '../transport/responseSigning/signingController'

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

/** When a fetched configuration replaces flags that are already in use for the same evaluation context. */
export type BackgroundUpdates = 'applyImmediately' | 'applyOnNextLaunch'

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
   * Configuration loading policy (default: ConfigurationLoadingPolicy.DEFAULT).
   * CONFIGURATION permits readiness from eligible cached configuration while the refresh continues.
   * Cache matching, staleAfter, expireAfter and refetchAfter retain their existing rules.
   */
  configurationLoadingPolicy?: ConfigurationLoadingPolicy

  /**
   * When a fetched configuration replaces flags that are already in use for the same evaluation context. The default is
   * 'applyOnNextLaunch' with the CONFIGURATION loading policy, and 'applyImmediately' with FETCH.
   *
   * - 'applyImmediately': the fetched flags replace the flags in use, and the provider emits `ConfigurationChanged`.
   * - 'applyOnNextLaunch': the flags in use keep their values. The provider stores the fetched flags for the next
   *   page load, and storing them does not emit `ConfigurationChanged`.
   *
   * With 'applyOnNextLaunch', a flag that you turn off stays on in open pages, and a page can stay open for days. With
   * the CONFIGURATION loading policy, it also stays on in the next page, or after a change of context, that starts from
   * flags stored before the change. Use 'applyImmediately' if a change must reach users quickly.
   *
   * In both modes, fetched flags apply at once when no usable flags for the evaluation context are in use. Initial flags
   * without a context do not count as flags for the context, so the first response replaces them.
   *
   * A stored response does not renew the flags in use: `staleAfter` and `expireAfter` count from when the flags in use
   * were fetched. When they expire, the provider uses the newest stored response, if it has not expired, and emits
   * `ConfigurationChanged`.
   *
   * `experimentalResponseSigning` with mode 'required' always uses 'applyImmediately': it stores no flags, and the
   * flags in use need the proof of each new response.
   */
  backgroundUpdates?: BackgroundUpdates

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

  /**
   * Experimental. Response signing is in preview. The API can change or be removed in a minor release, based on
   * customer feedback.
   *
   * Opt-in verification of the signed assignment responses. Default: off. The verifier loads as a separate chunk only
   * in `observe` and `required`; CDN users serve the `chunks/` directory next to `datadog-openfeature-browser.js`.
   * @experimental
   */
  experimentalResponseSigning?: ResponseSigningConfiguration

  /**
   * Age in milliseconds at which served flags become stale (default: no limit). The age counts from when the request
   * for the flags was sent, also for flags from the persisted cache. Past this age, evaluations still return the flag
   * values, with reason STALE, and the provider changes to STALE until newer flags replace them. With `backgroundUpdates:
   * 'applyOnNextLaunch'`, a stored response does not replace them.
   * A negative value or NaN is treated as 0. Infinity, or a value that is not a number, means no limit.
   */
  staleAfter?: number

  /**
   * Age in milliseconds at which served flags expire (default: no limit). The age counts from when the request for the
   * flags was sent, also for flags from the persisted cache. Past this age, evaluations return default values and the
   * provider changes to ERROR until a new response arrives. With `backgroundUpdates: 'applyOnNextLaunch'`, the newest
   * stored response for the same context is used instead, if there is one and it is younger than this limit. The provider
   * fetches only at initialization and on context changes, so change the context more often than this limit.
   * A negative value or NaN is treated as 0. Infinity, or a value that is not a number, means no limit.
   */
  expireAfter?: number

  /**
   * Age in milliseconds at which stored flags are fetched again (default: 0, always fetch). The provider checks the age
   * only on initialization and on context changes; it does not refetch on a timer. At those points, the provider checks
   * the flags it would fall back to: flags in memory for the same context (including `initialFlagsConfiguration`),
   * otherwise the persisted cache. If they are younger than this age, it uses them and sends no request. Otherwise it
   * fetches as usual. The age counts from when the request for the flags was sent. Flags with no fetch time, or a fetch
   * time in the future, are always fetched again. Flags past `staleAfter` or `expireAfter` are also fetched again, so
   * set this option lower than both, or to Infinity. Infinity reuses stored flags of any age until they reach
   * `staleAfter` or `expireAfter`; without either limit, they are never fetched again. The provider waits at most 100 ms
   * for the persisted cache before it sends the request. Requests that carry a usable assignment token always fetch.
   * Flags the provider downloads with an assignment token are not reused this way. Flags kept after an authorization
   * rejection are not reused while the provider keeps them in memory; a later read of the same flags from the persisted
   * cache can reuse them. A negative value, NaN, or a value that is not a number is treated as 0.
   */
  refetchAfter?: number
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
  /** Resolved policy for the provider that manages configuration loading. */
  readonly configurationLoadingPolicy: ConfigurationLoadingPolicy
  readonly backgroundUpdates: BackgroundUpdates
  responseSigning?: ResponseSigningController
  /** Milliseconds, at least 0. undefined: no limit. */
  staleAfter?: number
  /** Milliseconds, at least 0. undefined: no limit. */
  expireAfter?: number
  /** Milliseconds, at least 0. 0: always fetch. Infinity: reuse until staleAfter or expireAfter. */
  refetchAfter?: number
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
  debug = createDebugLogger(initConfiguration.debugMode, 'tracking'),
  /** Effective provider-only options, already read, for the init.effective_configuration diagnostic. */
  providerEffectiveConfiguration?: Record<string, unknown>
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
      ...providerEffectiveConfiguration,
      defaults: { site: defaultUsed('site'), evaluationInterval: defaultUsed('flagEvaluationTrackingInterval') },
      trackingRoutes: { exposure: route('/api/v2/exposures'), evaluation: route('/api/v2/flagevaluation') },
      openFeatureVersion: 'not_exposed_by_runtime_api',
      registration: 'application_managed; client/domain observed on evaluation',
    }
  })
  return configuration
}

/** Fail closed on NaN and -Infinity (`Math.max(0, NaN) || 0` is 0); only Infinity or a non-number means no limit. */
function normalizeAgeLimit(value: unknown): number | undefined {
  return typeof value === 'number' && value !== Number.POSITIVE_INFINITY ? Math.max(0, value) || 0 : undefined
}

/** Only a positive number enables the fresh-cache path; anything else keeps the default of always fetching. */
function normalizeRefetchAfter(value: unknown): number {
  return typeof value === 'number' && value > 0 ? value : 0
}

/**
 * INTERNAL: the integration tests build a signing controller with test roots through this field. It is not part of
 * the package types; customers use `experimentalResponseSigning`.
 */
export interface InternalResponseSigningInit {
  internalResponseSigning?: SigningControllerOptions
}

export function validateAndBuildFlaggingConfiguration(
  initConfiguration: FlaggingInitConfiguration,
  debug = createDebugLogger(initConfiguration.debugMode)
): FlaggingConfiguration | undefined {
  const staleAfter = normalizeAgeLimit(initConfiguration.staleAfter)
  const expireAfter = normalizeAgeLimit(initConfiguration.expireAfter)
  const refetchAfter = normalizeRefetchAfter(initConfiguration.refetchAfter)
  const trackingConfiguration = validateAndBuildFlaggingTrackingConfiguration(initConfiguration, debug, {
    staleAfterMs: staleAfter,
    expireAfterMs: expireAfter,
    refetchAfterMs: refetchAfter,
  })
  if (!trackingConfiguration) return
  if (staleAfter !== undefined && expireAfter !== undefined && staleAfter >= expireAfter)
    display.warn('`staleAfter` is not less than `expireAfter`, so flags expire before they become stale.')
  const ageLimit = Math.min(staleAfter ?? Number.POSITIVE_INFINITY, expireAfter ?? Number.POSITIVE_INFINITY)
  if (refetchAfter === Number.POSITIVE_INFINITY && ageLimit === Number.POSITIVE_INFINITY)
    display.warn(
      '`refetchAfter` is Infinity and neither `staleAfter` nor `expireAfter` sets a limit, so stored flags are never fetched again.'
    )
  else if (refetchAfter > 0 && refetchAfter !== Number.POSITIVE_INFINITY && refetchAfter >= ageLimit)
    display.warn(
      '`refetchAfter` is not less than `staleAfter` or `expireAfter`, so stored flags past those limits are refetched.'
    )
  const clientReadyOn = initConfiguration.configurationLoadingPolicy?.clientReadyOn
  if (clientReadyOn !== undefined && clientReadyOn !== 'FETCH' && clientReadyOn !== 'CONFIGURATION')
    display.warn('`configurationLoadingPolicy.clientReadyOn` is not FETCH or CONFIGURATION, so FETCH is used.')
  // Snapshot caller-owned policies so later mutations cannot change context-switch behaviour.
  const configurationLoadingPolicy = ConfigurationLoadingPolicy.create(
    clientReadyOn === 'CONFIGURATION' ? 'CONFIGURATION' : 'FETCH'
  )
  // FETCH keeps the behavior that it had before this option existed.
  let backgroundUpdates: BackgroundUpdates =
    configurationLoadingPolicy.clientReadyOn === 'CONFIGURATION' ? 'applyOnNextLaunch' : 'applyImmediately'
  const requestedUpdates = initConfiguration.backgroundUpdates
  if (requestedUpdates === 'applyImmediately' || requestedUpdates === 'applyOnNextLaunch')
    backgroundUpdates = requestedUpdates
  else if (requestedUpdates !== undefined)
    display.warn(`\`backgroundUpdates\` is not applyImmediately or applyOnNextLaunch, so ${backgroundUpdates} is used.`)
  // The public option, or the internal field of the integration tests (it also accepts test roots).
  const signingOptions =
    (initConfiguration as FlaggingInitConfiguration & InternalResponseSigningInit).internalResponseSigning ??
    (initConfiguration.experimentalResponseSigning && { mode: initConfiguration.experimentalResponseSigning.mode })
  if (signingOptions?.mode === 'required') {
    backgroundUpdates = 'applyImmediately'
    if (requestedUpdates === 'applyOnNextLaunch')
      display.warn('`backgroundUpdates` is applyImmediately when response signing is required.')
  }
  const responseSigning = signingOptions
    ? createResponseSigningController(signingOptions, { ...initConfiguration }, debug)
    : undefined
  return {
    configurationLoadingPolicy,
    backgroundUpdates,
    staleAfter,
    expireAfter,
    refetchAfter,
    responseSigning,
    fetchFlagsConfiguration: createFlagsConfigurationFetcher(initConfiguration, responseSigning, debug),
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
