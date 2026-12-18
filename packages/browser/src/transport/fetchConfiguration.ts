import {
  acknowledgesExperimentationOptOut,
  type CanonicalFlagSelection,
  canonicalizeFlagSelection,
  experimentationOptOutPolicy,
  FLAG_KEY_SHA256_CAPABILITY,
  type FlagSelection,
  type FlagsConfiguration,
  INVALID_EXPERIMENTATION_OPT_OUT,
  parsePrecomputedConfigurationJson,
  parsePrecomputedConfigurationResponse,
} from '@datadog/flagging-core'
import { timeStampNow } from '@datadog/js-core/time'
import type { EvaluationContext } from '@openfeature/web-sdk'
import { InvalidContextError, ParseError } from '@openfeature/web-sdk'
import {
  createDebugLogger,
  type DebugConfiguration,
  type DebugLogger,
  debugEndpointSource,
  debugForSignal,
  diagnosticResponse,
  NO_DEBUG,
} from '../debug'
import {
  ASSIGNMENT_AUTHORIZATION_FAILED,
  ASSIGNMENT_TOKEN_HEADER,
  assignmentAuthorizationError,
  extractAssignmentToken,
  normalizeAssignmentToken,
} from '../domain/assignment-token'
import type { FlaggingInitConfiguration } from '../domain/configuration'
import type { ResolvedProgressiveLoading } from '../domain/progressive-options'
import {
  type ExperimentationOptOutConfiguration,
  getExperimentationOptOutMode,
} from '../openfeature/experimentation-opt-out'
import { buildConfigurationUrl } from './configurationEndpoint'
import { debugFetch } from './debugFetch'

import {
  reportDroppedFlagSelection,
  reportIgnoredFlagSelection,
  reportIgnoredFlagSelectionValue,
} from './flagSelection'
import { NDJSON_CONTENT_TYPE } from './progressiveContentType'
import { loadProgressiveStream } from './progressiveStreamLoader'
import { serializeRequestBody } from './requestDiagnostics'
import { cloneSigningContext } from './responseSigning/context'
import { type ResponseSigningController, ResponseVerificationError } from './responseSigning/controller'

export { buildConfigurationUrl } from './configurationEndpoint'

const sourcePayload = {
  sdk_name: 'browser',
  sdk_version: __BUILD_ENV__SDK_VERSION__,
}
const capabilitiesHeader = FLAG_KEY_SHA256_CAPABILITY

type JSONAPIError = {
  errors: {
    detail: string
  }[]
}

interface ConfigurationRequestOptions {
  clientToken: string
  applicationId?: string
  service?: string | null
  env?: string | null
  site?: string
  customHeaders?: Record<string, string>
  overwriteRequestHeaders?: boolean
  flaggingProxy?: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

interface ConfigurationFetchOptions extends DebugConfiguration {
  clientToken: string
  env: string
  /** The service name. It is sent as `dd-service` as fetch sends it, so usage can be split by service. */
  service?: string | null
  site?: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

export interface PrecomputedConfigurationFetchOptions
  extends ConfigurationFetchOptions, ExperimentationOptOutConfiguration {
  applicationId?: string
  context: EvaluationContext
  /**
   * Load only the flags that match these tags or key patterns. See the README for the matching rules and limits.
   * A selection over a limit is not sent, and the full configuration is loaded.
   */
  flagSelection?: FlagSelection
}

export interface RulesConfigurationFetchOptions extends ConfigurationFetchOptions {
  /** The RUM application ID. It is sent as `dd-application-id`, so usage can be split by application. */
  applicationId?: string
  /**
   * Load only the flags that match these tags or key patterns. See the README for the matching rules and limits.
   * A selection over a limit is not sent, and the full configuration is loaded.
   */
  flagSelection?: FlagSelection
}

export async function getErrorMessage(response: Response) {
  if (
    response.headers?.get('content-type') === 'application/vnd.api+json' ||
    response.headers?.get('content-type') === 'application/json'
  ) {
    const error = (await response.json()) as JSONAPIError
    if ('errors' in error) {
      return error.errors[0].detail
    }
    return 'Unknown error'
  }
  return response.statusText || 'Unknown error'
}

export function buildConfigurationHeaders(
  options: ConfigurationRequestOptions,
  contentHeaders: Record<string, string>,
  endpoint: 'precomputed' | 'rules'
): Record<string, string> {
  // Fetch joins case-distinct keys into one value, so a custom header replaces the SDK header in any letter case.
  const customHeaderNames = new Set(Object.keys(options.customHeaders ?? {}).map((name) => name.toLowerCase()))
  // Customer proxies can opt in through customHeaders after allowing it in CORS.
  const service =
    options.flaggingProxy || customHeaderNames.has('dd-service') ? undefined : serviceHeaderValue(options.service)
  return {
    ...contentHeaders,
    ...(options.overwriteRequestHeaders
      ? {}
      : {
          'dd-client-token': options.clientToken,
          ...(options.applicationId &&
            !customHeaderNames.has('dd-application-id') && { 'dd-application-id': options.applicationId }),
          ...(service && { 'dd-service': service }),
          ...(endpoint === 'rules' && {
            'DD-Client-Library-Language': sourcePayload.sdk_name,
            'DD-Client-Library-Version': sourcePayload.sdk_version,
          }),
        }),
    ...options.customHeaders,
  }
}

function serviceHeaderValue(service: string | null | undefined): string | undefined {
  if (!service) return undefined
  try {
    // fetch's own header rule: Headers trims the value and throws where fetch would, for example on
    // a line break or above U+00FF. Then only this header is dropped, and the request still goes out.
    return new Headers({ 'dd-service': service }).get('dd-service') || undefined
  } catch {
    return undefined
  }
}

export async function fetchPrecomputedConfiguration(
  options: PrecomputedConfigurationFetchOptions
): Promise<FlagsConfiguration> {
  const debug = createDebugLogger(options.debugMode, 'configuration_fetch')
  const { selection, error } = canonicalizeFlagSelection(options.flagSelection)
  if (error) reportDroppedFlagSelection(error)
  debug.event('configuration.selection', () => ({ requested: options.flagSelection, effective: selection, error }))
  return requestPrecomputedConfiguration(options, selection, undefined, debug)
}

async function requestPrecomputedConfiguration(
  options: PrecomputedConfigurationFetchOptions,
  flagSelection?: CanonicalFlagSelection,
  signing?: ResponseSigningController,
  debug: DebugLogger = NO_DEBUG,
  contextAssignmentToken?: unknown,
  progressive?: ResolvedProgressiveLoading
): Promise<FlagsConfiguration> {
  const streaming = progressive && !signing ? progressive : undefined
  // Also sanitize the standalone fetch API; it can be used without a provider.
  const extracted = extractAssignmentToken(options.context)
  const assignmentToken = normalizeAssignmentToken(
    contextAssignmentToken !== undefined ? contextAssignmentToken : extracted.assignmentToken
  )
  options = { ...options, context: signing ? cloneSigningContext(extracted.context) : extracted.context }
  debug.event('context.received', () => ({
    context: options.context,
    assignmentCredentialPresent: assignmentToken !== undefined,
  }))
  const optedOut = experimentationOptOutPolicy(options.context, getExperimentationOptOutMode(options, debug))
  if (optedOut === undefined) {
    debug.event('context.invalid', () => ({ context: options.context, reason: INVALID_EXPERIMENTATION_OPT_OUT }))
    throw new InvalidContextError(INVALID_EXPERIMENTATION_OPT_OUT)
  }
  const requestOptions: ConfigurationRequestOptions = options
  const url = buildConfigurationUrl(requestOptions, 'precomputed')
  const fetchedAt = timeStampNow()
  const defaultHeaders = buildConfigurationHeaders(
    options,
    {
      'Content-Type': 'application/vnd.api+json',
      ...(streaming && { Accept: NDJSON_CONTENT_TYPE }),
      // Customer proxies can opt in through customHeaders after allowing it in CORS.
      ...(!requestOptions.flaggingProxy && { 'X-DD-FEATURE-FLAGS-CAPABILITIES': capabilitiesHeader }),
    },
    'precomputed'
  )

  // Context is the sole source of this reserved header, including on removal.
  for (const name of Object.keys(defaultHeaders)) {
    if (name.toLowerCase() === ASSIGNMENT_TOKEN_HEADER.toLowerCase()) delete defaultHeaders[name]
  }
  if (assignmentToken !== undefined) defaultHeaders[ASSIGNMENT_TOKEN_HEADER] = assignmentToken

  const envPayload = {
    dd_env: options.env || '',
  }

  // Stringify all context values
  const stringifiedContext: Record<string, string> = {}
  for (const [key, value] of Object.entries(options.context)) {
    try {
      stringifiedContext[key] = typeof value === 'string' ? value : JSON.stringify(value)
    } catch (error) {
      debug.event('context.encoding_failed', () => ({ key, value, type: typeof value, error }))
      throw error
    }
  }

  const targetingKey = options.context.targetingKey || ''
  const body = serializeRequestBody(
    {
      data: {
        type: 'precompute-assignments-request',
        attributes: {
          env: envPayload,
          source: sourcePayload,
          ...(optedOut && { evaluation_options: { experimentation_opt_out_mode: optedOut.mode } }),
          subject: {
            targeting_key: targetingKey,
            targeting_attributes: stringifiedContext,
          },
          ...(flagSelection && {
            flag_selection: { tags: flagSelection.tags, key_patterns: flagSelection.keyPatterns },
          }),
          ...(streaming && { initial_flags: { key_patterns: streaming.keyPatterns } }),
        },
      },
    },
    options.signal
  )
  // Await only with signing on, so that the default path starts the fetch in the same tick as before.
  const signingRequest = signing
    ? await signing.prepare(url.toString(), defaultHeaders, body, debug, options.signal)
    : undefined
  const fetchImplementation = options.fetch ?? globalThis.fetch
  debug.event('context.normalized', () => ({
    rawContext: options.context,
    normalizedContext: stringifiedContext,
    targetingKey,
    optedOut,
    flagSelection,
    capabilities: capabilitiesHeader,
  }))
  let response: Response
  try {
    response = await debugFetch(
      fetchImplementation,
      url.toString(),
      {
        method: 'POST',
        headers: signingRequest?.headers ?? defaultHeaders,
        signal: options.signal,
        body,
        ...(signing && { redirect: 'error' as const }),
      },
      debug,
      debugEndpointSource(url)
    )
  } catch (error) {
    if (assignmentToken === undefined) throw error
    // Custom transports can include request headers in their message, stack,
    // cause or extra properties. Never forward the original error object.
    throw redactAssignmentError(error, new Error('Failed to fetch flag configuration: transport error'))
  }
  if (await isAssignmentAuthorizationRejection(response)) {
    debug.event('authorization.rejected', () => ({
      httpStatus: response.status,
      reason: ASSIGNMENT_AUTHORIZATION_FAILED,
      credentialPresent: assignmentToken !== undefined,
      action: 'same_subject_fallback_only',
    }))
    throw assignmentAuthorizationError()
  }
  if (!response.ok) {
    // A proxy may echo request headers in an error body. Do not expose that body
    // through OpenFeature errors when a credential was supplied.
    const errorMessage = assignmentToken === undefined ? await getErrorMessage(response) : `HTTP ${response.status}`
    throw new Error(`Failed to fetch flag configuration: ${errorMessage}`)
  }
  let signedResponse: Awaited<ReturnType<ResponseSigningController['read']>> | undefined
  const buildConfiguration = (responseBody: unknown, reportSelection = true): FlagsConfiguration => {
    const parsed = parsePrecomputedConfigurationResponse(
      responseBody,
      debug.enabled
        ? (key, issue) => {
            debug.event('configuration.flag_rejected', () => ({
              flagKey: key,
              ...issue,
              actualType: typeof issue.actual,
              rejectionScope: 'individual_flag',
            }))
          }
        : undefined
    )
    debug.event('configuration.decoded', () => {
      const raw = responseBody as { data?: { attributes?: { flags?: unknown } } } | null
      const receivedFlags = raw?.data?.attributes?.flags
      const receivedKeys = receivedFlags && typeof receivedFlags === 'object' ? Object.keys(receivedFlags) : []
      const rejectedKeys =
        'error' in parsed
          ? receivedKeys
          : [...new Set([...Object.keys(parsed.flagErrors ?? {}), ...Object.keys(parsed.invalidNumericSources ?? {})])]
      const rejected = new Set(rejectedKeys)
      const acceptedKeys =
        'error' in parsed ? [] : Object.keys(parsed.response.data.attributes.flags).filter((key) => !rejected.has(key))
      return {
        response: 'error' in parsed ? undefined : diagnosticResponse(parsed.response),
        parseError: 'error' in parsed ? parsed.error : undefined,
        outcome: 'error' in parsed ? 'rejected' : 'decoded',
        receivedCount: receivedKeys.length,
        acceptedCount: acceptedKeys.length,
        rejectedCount: rejectedKeys.length,
        acceptedKeys,
        rejectedKeys,
        flagErrors: 'error' in parsed ? undefined : parsed.flagErrors,
        invalidNumericSources: 'error' in parsed ? undefined : parsed.invalidNumericSources,
        rejectionScope: 'error' in parsed ? 'response' : 'individual_flags',
      }
    })
    if ('error' in parsed) return { precomputedError: parsed.error }
    if (!acknowledgesExperimentationOptOut({ precomputed: parsed }, optedOut)) {
      debug.event('configuration.rejected', () => ({
        reason: 'experimentation_policy_mismatch',
        optedOut,
        response: diagnosticResponse(parsed.response),
      }))
      throw new ParseError('The assignment response did not acknowledge experimentation opt-out')
    }

    const configuration: FlagsConfiguration = {
      precomputed: {
        ...parsed,
        context: options.context,
        fetchedAt,
      },
    }
    signing?.admit(configuration, options.context, signedResponse?.proof, options.signal, debug)
    if (flagSelection && reportSelection) {
      // A verified proof reports only its verified value: the raw header can differ from what the edge signed.
      const proof = signedResponse?.proof as { verifiedResponseHeaders?: Record<string, string> } | undefined
      if (proof?.verifiedResponseHeaders)
        reportIgnoredFlagSelectionValue(proof.verifiedResponseHeaders['dd-flag-selection-ignored'])
      else reportIgnoredFlagSelection(response)
    }
    return configuration
  }
  const stream = streaming && (await loadProgressiveStream())
  if (streaming && stream && isNdjsonResponse(response)) {
    try {
      // A runtime without a streaming body (for example a fetch polyfill) is read whole and parsed the same way.
      const source = response.body ?? (await response.text())
      return await stream.readProgressivePrecomputed(
        source,
        options.signal,
        buildConfiguration,
        streaming.streamIdleTimeoutMs
      )
    } catch (error) {
      debug.event('configuration.decode_failed', () => ({
        stage: 'stream_read_or_decode',
        httpStatus: response.status,
        error: assignmentToken === undefined ? error : 'Assignment response is not valid JSON',
        action: 'reject_response',
      }))
      if (assignmentToken === undefined) throw error
      throw redactAssignmentError(error, new ParseError('Assignment response is not valid JSON'))
    }
  }
  let responseBody: unknown
  try {
    signedResponse = signing ? await signing.read(response, signingRequest, debug) : undefined
    responseBody = signedResponse ? signedResponse.json : parsePrecomputedConfigurationJson(await response.text())
  } catch (error) {
    debug.event('configuration.decode_failed', () => ({
      stage: error instanceof ResponseVerificationError ? 'signature_verification' : 'body_read_or_json_decode',
      httpStatus: response.status,
      error:
        assignmentToken === undefined || error instanceof ResponseVerificationError
          ? error
          : 'Assignment response is not valid JSON',
      action: 'reject_response',
    }))
    // Verification failures contain fixed codes, not server or transport content.
    if (error instanceof ResponseVerificationError) throw error
    if (assignmentToken === undefined) throw error
    throw redactAssignmentError(error, new ParseError('Assignment response is not valid JSON'))
  }
  const configuration = buildConfiguration(responseBody)
  if (!flagSelection && stream) stream.initialIgnored(response)
  return configuration
}

function isNdjsonResponse(response: Response): boolean {
  const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  return mediaType === NDJSON_CONTENT_TYPE
}

function redactAssignmentError(error: unknown, fallback: Error): Error {
  // Preserve cancellation/timeout classification using fixed messages only.
  // Retry wrappers act inside the transport, before this sanitization boundary.
  if (error instanceof Error || error instanceof DOMException) {
    if (error.name === 'AbortError') return new DOMException('Assignment download aborted', 'AbortError')
    if (error.name === 'TimeoutError') return new DOMException('Assignment download timed out', 'TimeoutError')
  }
  return fallback
}

async function isAssignmentAuthorizationRejection(response: Response): Promise<boolean> {
  if (response.status !== 401) return false
  try {
    const body: unknown = await response.clone().json()
    return (
      typeof body === 'object' &&
      body !== null &&
      'errors' in body &&
      Array.isArray(body.errors) &&
      body.errors.some(
        (error: unknown) =>
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === ASSIGNMENT_AUTHORIZATION_FAILED
      )
    )
  } catch {
    // An unrelated or malformed error must retain ordinary HTTP error handling.
    return false
  }
}

export function createFlagsConfigurationFetcher(
  initConfiguration: FlaggingInitConfiguration,
  // The controller of the `experimentalResponseSigning` option; undefined when signing is off.
  signing?: ResponseSigningController,
  debug: DebugLogger = NO_DEBUG,
  progressive?: ResolvedProgressiveLoading
) {
  if (signing) initConfiguration = { ...initConfiguration, customHeaders: { ...initConfiguration.customHeaders } }
  // Validate the endpoint while building the provider, preserving the existing constructor behavior.
  try {
    buildConfigurationUrl(initConfiguration, 'precomputed')
  } catch (error) {
    debug.event('init.failed', () => ({ error, stage: 'endpoint' }))
    throw error
  }
  const { selection: flagSelection, error: flagSelectionError } = canonicalizeFlagSelection(
    initConfiguration.flagSelection
  )
  if (flagSelectionError) reportDroppedFlagSelection(flagSelectionError)
  debug.event('configuration.selection', () => ({
    requested: initConfiguration.flagSelection,
    effective: flagSelection,
    error: flagSelectionError,
  }))
  return async (
    context: EvaluationContext,
    { signal, assignmentToken }: { signal?: AbortSignal; assignmentToken?: unknown } = {}
  ): Promise<FlagsConfiguration> => {
    const configuration = await requestPrecomputedConfiguration(
      {
        ...initConfiguration,
        env: initConfiguration.env || '',
        context,
        fetch: initConfiguration.flagConfigurationFetch,
        signal,
      },
      flagSelection,
      signing,
      signal ? debugForSignal(signal) : debug,
      assignmentToken,
      progressive
    )
    // Use the provider's existing context-matched cache fallback. Do not replace
    // a valid snapshot with a malformed response or unsupported encoding.
    if (configuration.precomputedError) throw new ParseError(configuration.precomputedError)
    return configuration
  }
}
