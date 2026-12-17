import { bindDebugRequest, bindDebugSignal, debugForRequest, debugForSignal } from '../debug'
import { bindConfigurationLoad, type ConfigurationLoad, configurationLoadFor, isTimeout } from './configurationLoad'

const fetchPolicies = new WeakMap<typeof globalThis.fetch, Record<string, unknown>>()
export function describeFetch(fetch: typeof globalThis.fetch): Record<string, unknown> {
  return (
    fetchPolicies.get(fetch) ?? {
      automaticRetry: fetch === globalThis.fetch ? false : 'custom_transport_unknown',
      networkTimeoutMs: 'transport_default',
    }
  )
}

type Fetch = typeof globalThis.fetch
type FetchInput = Parameters<Fetch>[0]
type FetchInit = Parameters<Fetch>[1]

type Wrapper = { kind: 'retry' | 'timeout'; inner: Fetch }
const wrappers = new WeakMap<Fetch, Wrapper>()
type FetchMeasurement = {
  retry?: Fetch
  timeout?: Fetch
  headersAt?: number
  buffered?: boolean
  startedAt?: number
  native?: boolean
}
const measurements = new WeakMap<ConfigurationLoad, FetchMeasurement>()

/** Recognize only an unambiguous SDK retry -> per-attempt timeout composition. */
export function startFetchMeasurement(implementation: Fetch, signal?: AbortSignal): void {
  const load = configurationLoadFor(signal)
  if (!load) return
  load.begin('load')
  let inner = implementation
  const measurement: FetchMeasurement = {}
  if (wrappers.get(inner)?.kind === 'retry') {
    measurement.retry = inner
    inner = wrappers.get(inner)!.inner
  }
  if (wrappers.get(inner)?.kind === 'timeout') {
    measurement.timeout = inner
    inner = wrappers.get(inner)!.inner
  }
  if (wrappers.has(inner)) return // Reversed/nested wrappers: attribution is ambiguous.
  measurement.startedAt = performance.now()
  measurement.native = implementation === globalThis.fetch
  measurements.set(load, measurement)
  if (!measurement.retry && (measurement.timeout || implementation === globalThis.fetch)) load.fetch.attempt_count = 1
}

export function fetchHeadersReceived(signal?: AbortSignal): void {
  const load = configurationLoadFor(signal)
  const measurement = load && measurements.get(load)
  if (load && measurement && !measurement.buffered && measurement.headersAt === undefined) {
    measurement.headersAt = performance.now()
    if (measurement.native) load.fetch.time_to_headers_ms = measurement.headersAt - measurement.startedAt!
  }
}
export function fetchBodyReceived(signal?: AbortSignal): void {
  const load = configurationLoadFor(signal)
  const measurement = load && measurements.get(load)
  if (load && measurement?.headersAt !== undefined && !measurement.buffered) {
    load.fetch.body_read_ms = performance.now() - measurement.headersAt
    measurement.buffered = true
  }
}

// Browser timers convert delays to signed 32-bit integers; larger values can fire immediately.
const MAX_SET_TIMEOUT_DELAY_MS = 2_147_483_647
// Keep retry loops operationally bounded and below the point where integer increments lose precision.
const MAX_RETRIES = 10
const MAX_BACKOFF_MS = 30_000
const MAX_RETRY_AFTER_MS = 30_000
const INITIAL_BACKOFF_MS = 100

function isRequest(input: FetchInput): input is Request {
  return (
    typeof input === 'object' &&
    input !== null &&
    'clone' in input &&
    typeof input.clone === 'function' &&
    'signal' in input
  )
}

function getEffectiveSignal(input: FetchInput, init?: FetchInit): AbortSignal | undefined {
  if (init?.signal === null) {
    return undefined
  }
  if (init?.signal !== undefined) {
    return init.signal
  }
  return isRequest(input) ? input.signal : undefined
}

function validateIntegerInRange(value: number, name: string, maximum: number): void {
  if (!Number.isInteger(value) || value < 0 || value > maximum) {
    throw new RangeError(`${name} must be an integer between 0 and ${maximum}`)
  }
}

async function bufferResponseBody(response: Response): Promise<void> {
  if (response.body) {
    await response.clone().arrayBuffer()
  }
}

/**
 * Wraps a Fetch-compatible implementation with a timeout for each request.
 *
 * The timeout includes response-body download. A timeout of zero disables the timer while preserving caller cancellation.
 * The response body is buffered before this wrapper resolves.
 */
export function withTimeout(fetchImplementation: Fetch, timeoutMs: number): Fetch {
  validateIntegerInRange(timeoutMs, 'timeoutMs', MAX_SET_TIMEOUT_DELAY_MS)

  const wrapped: Fetch = async (input, init) => {
    const controller = new AbortController()
    const load = configurationLoadFor(getEffectiveSignal(input, init))
    const measurement = load && measurements.get(load)
    const measured = measurement?.timeout === wrapped
    if (load) bindConfigurationLoad(controller.signal, load)
    if (measured && load) {
      load.fetch.request_timeout_ms = timeoutMs
      load.fetch.request_timeout_exhausted ??= false
    }
    const requestSignal = getEffectiveSignal(input, init)
    const debug = debugForRequest(init).enabled ? debugForRequest(init) : debugForSignal(requestSignal)
    bindDebugSignal(controller.signal, debug)
    debug.event('fetch.timeout_policy', () => ({ timeoutMs, scope: 'request_and_body', disabled: timeoutMs === 0 }))
    const abortFromRequest = () => controller.abort(requestSignal?.reason)

    if (requestSignal?.aborted) {
      abortFromRequest()
    } else {
      requestSignal?.addEventListener('abort', abortFromRequest, { once: true })
    }

    const timeout =
      timeoutMs === 0
        ? undefined
        : setTimeout(() => {
            debug.event('fetch.timeout', () => ({ timeoutMs, underlyingTransportMustHonorSignal: true }))
            if (measured && load) load.fetch.request_timeout_exhausted = true
            controller.abort(new DOMException(`The request timed out after ${timeoutMs} ms`, 'TimeoutError'))
          }, timeoutMs)

    try {
      const timedInit = { ...init, signal: controller.signal }
      bindDebugRequest(timedInit, debug)
      const started = performance.now()
      const response = await fetchImplementation(input, timedInit)
      const headersAt = performance.now()
      if (measured && load) load.fetch.time_to_headers_ms = headersAt - started
      try {
        await bufferResponseBody(response)
      } catch (error) {
        if (!response.ok) load?.fail('HTTP_ERROR', 'load')
        throw error
      } finally {
        if (measured && load) {
          load.fetch.body_read_ms = performance.now() - headersAt
          measurement.buffered = true
        }
      }
      return response
    } catch (error) {
      if (measured && load && (isTimeout(error) || isTimeout(controller.signal.reason)))
        load.fetch.request_timeout_exhausted = true
      if (controller.signal.aborted) {
        throw controller.signal.reason ?? error
      }
      throw error
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout)
      }
      requestSignal?.removeEventListener('abort', abortFromRequest)
    }
  }
  wrappers.set(wrapped, { kind: 'timeout', inner: fetchImplementation })
  fetchPolicies.set(wrapped, { ...describeFetch(fetchImplementation), networkTimeoutMs: timeoutMs })
  return wrapped
}

function isRetryableResponse(response: Response): boolean {
  return response.status === 408 || response.status >= 500
}

function isRetryableError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) {
    return false
  }

  const name = String(error.name)
  return name === 'TypeError' || name === 'TimeoutError'
}

function getRetryAfterDelayMs(response: Response): number | undefined {
  if (response.status !== 503) {
    return undefined
  }

  const value = response.headers.get('retry-after')
  if (value === null) {
    return undefined
  }

  const trimmedValue = value.trim()
  if (/^\d+$/.test(trimmedValue)) {
    const seconds = Number(trimmedValue)
    return seconds * 1_000
  }
  if (trimmedValue === '' || Number.isFinite(Number(trimmedValue))) {
    return undefined
  }

  const date = Date.parse(trimmedValue)
  if (Number.isNaN(date)) {
    return undefined
  }
  return Math.max(date - Date.now(), 0)
}

function getBackoffMs(attempt: number): number {
  const maximum = Math.min(INITIAL_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS)
  return Math.floor(Math.random() * maximum)
}

function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason)
  }
  if (delayMs === 0) {
    return Promise.resolve()
  }

  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
    }
    const abort = () => {
      finish()
      reject(signal?.reason)
    }
    const timeout = setTimeout(() => {
      finish()
      resolve()
    }, delayMs)

    signal?.addEventListener('abort', abort, { once: true })
  })
}

function discardResponseBody(response: Response): void {
  // Cleanup must not delay or prevent a retry when a stream's cancellation stalls or rejects.
  void response.body?.cancel().catch(() => undefined)
}

function validateReplayableBody(init?: RequestInit): void {
  if (
    typeof init?.body === 'object' &&
    init.body !== null &&
    'getReader' in init.body &&
    typeof init.body.getReader === 'function'
  ) {
    throw new TypeError('withRetry cannot replay a RequestInit body stream; pass a Request with a cloneable body')
  }
}

/**
 * Wraps a Fetch-compatible implementation with delayed retries for transient failures.
 *
 * Fetch TypeErrors, timeout errors, HTTP 408, and HTTP 5xx responses are retried. Caller cancellation is never retried.
 */
export function withRetry(fetchImplementation: Fetch, retries: number): Fetch {
  validateIntegerInRange(retries, 'retries', MAX_RETRIES)

  const wrapped: Fetch = async (input, init) => {
    const debug = debugForRequest(init).enabled
      ? debugForRequest(init)
      : debugForSignal(getEffectiveSignal(input, init))
    debug.event('fetch.retry_policy', () => ({
      retries,
      statuses: [408, '5xx'],
      errors: ['TypeError', 'TimeoutError'],
    }))
    const load = configurationLoadFor(getEffectiveSignal(input, init))
    const measurement = load && measurements.get(load)
    const measured = measurement?.retry === wrapped
    if (retries === 0) {
      if (measured && load) load.fetch.attempt_count = 1
      const started = performance.now()
      const response = await fetchImplementation(input, init)
      if (measured && load && !measurement.timeout) {
        measurement.headersAt = performance.now()
        load.fetch.time_to_headers_ms = measurement.headersAt - started
      }
      return response
    }
    const wait = async (delay: number, signal?: AbortSignal) => {
      const started = performance.now()
      try {
        await waitForRetry(delay, signal)
      } finally {
        if (measured && load) load.fetch.retry_wait_ms = (load.fetch.retry_wait_ms ?? 0) + (performance.now() - started)
      }
    }

    validateReplayableBody(init)
    const requestSignal = getEffectiveSignal(input, init)
    const requestTemplate = isRequest(input) && init?.body == null ? input.clone() : undefined

    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0 && requestSignal?.aborted) {
        throw requestSignal.reason
      }

      const attemptInput = attempt === 0 || !requestTemplate ? input : requestTemplate.clone()
      debug.event('fetch.attempt', () => ({ attempt: attempt + 1, retries }))
      let response: Response
      const started = performance.now()
      load?.clearFailure()
      if (measured && load) {
        load.fetch.attempt_count = attempt + 1
        delete load.fetch.time_to_headers_ms
        delete load.fetch.body_read_ms
        measurement.headersAt = undefined
        measurement.buffered = false
      }
      try {
        response = await fetchImplementation(attemptInput, init)
        if (measured && load && !measurement.timeout) {
          measurement.headersAt = performance.now()
          load.fetch.time_to_headers_ms = measurement.headersAt - started
        }
      } catch (error) {
        if (measured && load && isTimeout(error)) load.fetch.request_timeout_exhausted = true
        if (requestSignal?.aborted || attempt === retries || !isRetryableError(error)) {
          debug.event('fetch.retry_stopped', () => ({
            attempt: attempt + 1,
            error,
            cancelled: requestSignal?.aborted,
            exhausted: attempt === retries,
          }))
          throw error
        }
        const delayMs = getBackoffMs(attempt)
        debug.event('fetch.retry_scheduled', () => ({ attempt: attempt + 1, delayMs, error }))
        await wait(delayMs, requestSignal)
        continue
      }

      if (!isRetryableResponse(response) || attempt === retries || requestSignal?.aborted) {
        debug.event('fetch.retry_stopped', () => ({
          attempt: attempt + 1,
          httpStatus: response.status,
          cancelled: requestSignal?.aborted,
          exhausted: attempt === retries,
        }))
        return response
      }

      const retryAfterMs = getRetryAfterDelayMs(response)
      if (retryAfterMs !== undefined && retryAfterMs > MAX_RETRY_AFTER_MS) {
        debug.event('fetch.retry_stopped', () => ({
          reason: 'retry_after_exceeds_budget',
          retryAfterMs,
          httpStatus: response.status,
        }))
        return response
      }
      const delayMs = (retryAfterMs ?? 0) + getBackoffMs(attempt)
      debug.event('fetch.retry_scheduled', () => ({
        attempt: attempt + 1,
        delayMs,
        retryAfterMs,
        httpStatus: response.status,
      }))
      discardResponseBody(response)
      await wait(delayMs, requestSignal)
    }
  }
  wrappers.set(wrapped, { kind: 'retry', inner: fetchImplementation })
  fetchPolicies.set(wrapped, { ...describeFetch(fetchImplementation), retries, automaticRetry: retries > 0 })
  return wrapped
}
