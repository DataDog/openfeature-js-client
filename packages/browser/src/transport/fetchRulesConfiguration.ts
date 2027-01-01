import {
  type CanonicalFlagSelection,
  canonicalizeFlagSelection,
  type FlagsConfiguration,
  type StartupOptions,
} from '@datadog/flagging-core'
import { configurationFromRulesBinary } from '@datadog/flagging-core/rules-based'
import { timeStampNow } from '@datadog/js-core/time'
import { createDebugLogger, type DebugLogger, debugEndpointSource } from '../debug'
import { debugFetch } from './debugFetch'
import {
  buildConfigurationHeaders,
  buildConfigurationUrl,
  getErrorMessage,
  type RulesConfigurationFetchOptions,
} from './fetchConfiguration'
import {
  appendFlagSelectionToUrl,
  appendInitialFlagsToUrl,
  MAX_RULES_URL_BYTES,
  reportDroppedFlagSelection,
  reportDroppedInitialFlags,
  reportIgnoredFlagSelection,
  reportIgnoredInitialFlags,
} from './flagSelection'
import {
  type ProgressiveRulesFetch,
  plainRulesFetch,
  REPLACED_LOAD,
  RULES_STREAM_CONTENT_TYPE,
  readProgressiveRules,
  resolveStreamIdleTimeoutMs,
} from './progressiveRules'

export interface ProgressiveRulesConfigurationFetchOptions extends RulesConfigurationFetchOptions {
  /**
   * Opt in to progressive loading with `startupOptions.initialFlags`: the server sends the flags that match these
   * tags or key patterns first, then the full configuration. Off by default. A server that does not stream answers
   * with the full configuration at once. The limits are those of `flagSelection`; a list over a limit is not sent.
   * `startupOptions.providerReadyWhen` defaults to `allFlagsLoaded`; `initialFlagsLoaded` makes `ready` resolve with
   * the initial flags.
   */
  startupOptions?: StartupOptions
}

export async function fetchRulesConfiguration(options: RulesConfigurationFetchOptions): Promise<FlagsConfiguration> {
  const request = await requestRules(options, undefined)
  const { response, debug, fetchedAt, selected } = request
  let bytes: Uint8Array
  let configuration: FlagsConfiguration
  try {
    bytes = new Uint8Array(await response.arrayBuffer())
    configuration = configurationFromRulesBinary(bytes)
  } catch (error) {
    debug.event('configuration.decode_failed', () => ({
      stage: 'body_read_or_protobuf_decode',
      httpStatus: response.status,
      error,
      action: 'reject_response',
    }))
    throw error
  }
  debug.event('configuration.decoded', () => ({ configuration }))
  if (configuration.rules) {
    configuration.rules.fetchedAt = fetchedAt
  }
  if (selected) reportIgnoredFlagSelection(response)
  return configuration
}

/**
 * Like `fetchRulesConfiguration`, but with `startupOptions.initialFlags` set it asks for a progressive response and
 * returns the configurations as they arrive. Without them, or when the server answers with a plain protobuf body,
 * the result is the same single configuration `fetchRulesConfiguration` returns.
 */
export async function fetchRulesConfigurationProgressively(
  options: ProgressiveRulesConfigurationFetchOptions
): Promise<ProgressiveRulesFetch> {
  const { startupOptions, ...fetchOptions } = options
  const { initialFlags, providerReadyWhen = 'allFlagsLoaded', streamIdleTimeoutMs } = startupOptions ?? {}
  const { selection: initial, error } = canonicalizeFlagSelection(initialFlags)
  if (error) reportDroppedInitialFlags(error)

  const controller = new AbortController()
  const callerSignal = options.signal
  const abortWithCaller = () => controller.abort(callerSignal?.reason)
  if (callerSignal?.aborted) abortWithCaller()
  else callerSignal?.addEventListener('abort', abortWithCaller, { once: true })
  const signal = controller.signal

  const stopListening = () => callerSignal?.removeEventListener('abort', abortWithCaller)
  let request: Awaited<ReturnType<typeof requestRules>>
  try {
    request = await requestRules({ ...fetchOptions, signal }, initial)
  } catch (error) {
    stopListening()
    throw error
  }
  const { response, debug, fetchedAt, selected } = request
  const contentType = response.headers?.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (request.initialSent && contentType === RULES_STREAM_CONTENT_TYPE && response.body) {
    if (selected) reportIgnoredFlagSelection(response)
    const load = readProgressiveRules(response.body, {
      providerReadyWhen,
      fetchedAt,
      streamIdleTimeoutMs: resolveStreamIdleTimeoutMs(streamIdleTimeoutMs),
      signal,
      debug,
    })
    void load.outcome.then(stopListening)
    return {
      ...load,
      cancel: () => controller.abort(REPLACED_LOAD),
    }
  }
  if (contentType === RULES_STREAM_CONTENT_TYPE) {
    stopListening()
    throw new Error(
      request.initialSent
        ? 'Flag configuration response is a stream without a body'
        : 'Flag configuration response is a stream, but the request did not ask for one'
    )
  }

  let configuration: FlagsConfiguration
  try {
    configuration = configurationFromRulesBinary(new Uint8Array(await response.arrayBuffer()))
  } catch (decodeError) {
    debug.event('configuration.decode_failed', () => ({
      stage: 'body_read_or_protobuf_decode',
      httpStatus: response.status,
      error: decodeError,
      action: 'reject_response',
    }))
    throw decodeError
  } finally {
    // Kept until the body is read, so a superseded load still aborts a slow body.
    stopListening()
  }
  debug.event('configuration.decoded', () => ({ configuration }))
  if (configuration.rules) configuration.rules.fetchedAt = fetchedAt
  if (selected) reportIgnoredFlagSelection(response)
  else if (request.initialSent) reportIgnoredInitialFlags(response)
  return plainRulesFetch(configuration)
}

async function requestRules(
  options: RulesConfigurationFetchOptions,
  initial: CanonicalFlagSelection | undefined
): Promise<{
  response: Response
  debug: DebugLogger
  fetchedAt: ReturnType<typeof timeStampNow>
  selected: boolean
  initialSent: boolean
}> {
  const debug = createDebugLogger(options.debugMode, 'rules_fetch')
  const { url, selected, initialSent } = buildRulesUrl(options, initial)
  debug.event('configuration.selection', () => ({ requested: options.flagSelection, selected, initialSent }))
  const fetchedAt = timeStampNow()
  const fetchImplementation = options.fetch ?? globalThis.fetch
  const response = await debugFetch(
    fetchImplementation,
    url.toString(),
    {
      method: 'GET',
      headers: buildConfigurationHeaders(
        options,
        {
          Accept: initialSent ? `${RULES_STREAM_CONTENT_TYPE}, application/protobuf;q=0.5` : 'application/protobuf',
        },
        'rules'
      ),
      signal: options.signal,
    },
    debug,
    debugEndpointSource(url)
  )
  if (!response.ok) {
    const errorMessage = await getErrorMessage(response)
    throw new Error(`Failed to fetch flag configuration: ${errorMessage}`)
  }
  return { response, debug, fetchedAt, selected, initialSent }
}

function buildRulesUrl(
  options: RulesConfigurationFetchOptions,
  initial: CanonicalFlagSelection | undefined
): { url: URL; selected: boolean; initialSent: boolean } {
  let url = buildConfigurationUrl(options, 'rules')
  let selected = false
  const { selection, error } = canonicalizeFlagSelection(options.flagSelection)
  if (error) reportDroppedFlagSelection(error)
  if (selection) {
    const urlWithSelection = appendFlagSelectionToUrl(url, selection)
    if (urlWithSelection) {
      url = urlWithSelection
      selected = true
    } else {
      reportDroppedFlagSelection('too_many_values', `the request URL is at most ${MAX_RULES_URL_BYTES} bytes`)
    }
  }
  if (!initial) return { url, selected, initialSent: false }

  const urlWithInitial = appendInitialFlagsToUrl(url, initial)
  if (urlWithInitial) return { url: urlWithInitial, selected, initialSent: true }
  reportDroppedInitialFlags('too_many_values', `the request URL is at most ${MAX_RULES_URL_BYTES} bytes`)
  return { url, selected, initialSent: false }
}
