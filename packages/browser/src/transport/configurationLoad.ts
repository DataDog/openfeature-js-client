import type { FlagsConfiguration } from '@datadog/flagging-core'

export type ConfigurationLoadPhase = 'load' | 'parse' | 'install'
export type ConfigurationLoadFailureCode =
  | 'REQUEST_TIMEOUT'
  | 'NETWORK_ERROR'
  | 'HTTP_ERROR'
  | 'CACHE_MISS'
  | 'CACHE_READ_FAILED'
  | 'PARSE_ERROR'
  | 'INSTALL_FAILED'
  | 'UNKNOWN'
export type ConfigurationLoadFetch = {
  attempt_count?: number
  request_timeout_ms?: number
  request_timeout_exhausted?: boolean
  time_to_headers_ms?: number
  body_read_ms?: number
  retry_wait_ms?: number
}
/** Internal measurements only. This is deliberately independent of the diagnostic wire schema. */
export interface ConfigurationLoadRecord {
  trigger: 'initialization' | 'context_change'
  source: 'fetch' | 'cache'
  outcome: 'installed' | 'failed'
  duration_ms: number
  created_at?: string
  timings: Partial<Record<`${ConfigurationLoadPhase}_ms`, number>>
  fetch?: ConfigurationLoadFetch
  failure?: { code: ConfigurationLoadFailureCode; phase: ConfigurationLoadPhase }
}

const loads = new WeakMap<AbortSignal, ConfigurationLoad>()
export function bindConfigurationLoad(signal: AbortSignal, load: ConfigurationLoad): void {
  loads.set(signal, load)
}
export function configurationLoadFor(signal?: AbortSignal | null): ConfigurationLoad | undefined {
  return signal ? loads.get(signal) : undefined
}
export function isTimeout(error: unknown): boolean {
  return (error instanceof Error || error instanceof DOMException) && error.name === 'TimeoutError'
}
const validDuration = (value: number | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/** Match intake arithmetic while retaining fractional measurements without rounding. */
export const configurationLoadTolerance = (duration: number) => Number.EPSILON * Math.max(1, duration) * 4

/** One monotonic timeline per load. No credentials, context, response bodies or exceptions are retained. */
export function createConfigurationLoad(
  trigger: ConfigurationLoadRecord['trigger'],
  source: ConfigurationLoadRecord['source'],
  onPhase?: (phase: ConfigurationLoadPhase) => void
) {
  const start = performance.now()
  let phase: ConfigurationLoadPhase = 'load'
  let phaseStart: number | undefined
  const timings: ConfigurationLoadRecord['timings'] = {}
  let failure: ConfigurationLoadRecord['failure']
  let createdAt: string | undefined
  let completed: ConfigurationLoadRecord | undefined
  const fetch: ConfigurationLoadFetch = {}
  function end(now = performance.now()) {
    if (phaseStart === undefined) return
    const duration = now - phaseStart
    if (validDuration(duration)) timings[`${phase}_ms`] = duration
    phaseStart = undefined
  }
  return {
    fetch,
    get phase() {
      return phase
    },
    begin(next: ConfigurationLoadPhase, now = performance.now()) {
      onPhase?.(next)
      end(now)
      phase = next
      phaseStart = now
    },
    end,
    clearFailure() {
      failure = undefined
    },
    fail(code: ConfigurationLoadFailureCode, at = phase) {
      // HTTP status is authoritative even when consuming its error body fails.
      if (failure?.code !== 'HTTP_ERROR') failure = { code, phase: at }
    },
    configuration(config: FlagsConfiguration) {
      const value = config.precomputed?.response?.data?.attributes?.createdAt
      if (
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= 128 &&
        value.trim() === value &&
        !/\p{Cc}/u.test(value)
      )
        createdAt = value
    },
    finish(outcome: ConfigurationLoadRecord['outcome']): ConfigurationLoadRecord {
      if (completed) return completed
      const now = performance.now()
      end(now)
      const duration = now - start
      // Allow only the intake's floating-point tolerance around enclosing intervals.
      const tolerance = configurationLoadTolerance(duration)
      let sum = 0
      for (const name of ['load_ms', 'parse_ms', 'install_ms'] as const) {
        const value = timings[name]
        if (value !== undefined) {
          if (!validDuration(value) || sum + value > duration + tolerance) delete timings[name]
          else sum += value
        }
      }
      const measuredFetch: ConfigurationLoadFetch = {}
      if (Number.isInteger(fetch.attempt_count) && fetch.attempt_count! >= 1)
        measuredFetch.attempt_count = fetch.attempt_count
      if (Number.isInteger(fetch.request_timeout_ms) && fetch.request_timeout_ms! >= 0)
        measuredFetch.request_timeout_ms = fetch.request_timeout_ms
      if (typeof fetch.request_timeout_exhausted === 'boolean')
        measuredFetch.request_timeout_exhausted = fetch.request_timeout_exhausted
      let components = 0
      for (const name of ['time_to_headers_ms', 'body_read_ms', 'retry_wait_ms'] as const) {
        const value = fetch[name]
        if (
          validDuration(value) &&
          timings.load_ms !== undefined &&
          components + value <= timings.load_ms + tolerance
        ) {
          measuredFetch[name] = value
          components += value
        }
      }
      completed = {
        trigger,
        source,
        outcome,
        duration_ms: duration,
        timings: { ...timings },
        ...(createdAt !== undefined && { created_at: createdAt }),
        ...(source === 'fetch' && Object.keys(measuredFetch).length > 0 && { fetch: measuredFetch }),
        ...(outcome === 'failed' && {
          failure: failure ?? { code: phase === 'install' ? 'INSTALL_FAILED' : 'UNKNOWN', phase },
        }),
      }
      return completed
    },
  }
}
export type ConfigurationLoad = ReturnType<typeof createConfigurationLoad>
