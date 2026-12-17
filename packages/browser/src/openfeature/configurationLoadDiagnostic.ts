import {
  type ConfigurationLoadFetch,
  type ConfigurationLoadRecord,
  configurationLoadTolerance,
} from '../transport/configurationLoad'

export const MAX_DIAGNOSTIC_DURATION_MS = 86_400_000
const MAX_FETCH_INTEGER = 2_147_483_647
export type LoadConfiguration = {
  source: 'fetch' | 'cache'
  created_at?: string
  timings?: ConfigurationLoadRecord['timings']
}
export type ConfigurationLoadDiagnostic = {
  event_type: 'configuration_load'
  configuration_load: {
    trigger: ConfigurationLoadRecord['trigger']
    outcome: ConfigurationLoadRecord['outcome']
    duration_ms: number
    configuration: LoadConfiguration
    fetch?: ConfigurationLoadFetch
    failure?: ConfigurationLoadRecord['failure']
  }
}
const duration = (value: number | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_DIAGNOSTIC_DURATION_MS

/** Select only wire fields and omit invalid optional values; never clamp or add fetch parts to phase timings. */
export function configurationLoadDetails(record: ConfigurationLoadRecord, enclosingDuration: number) {
  const tolerance = configurationLoadTolerance(enclosingDuration)
  const timings: ConfigurationLoadRecord['timings'] = {}
  let total = 0
  for (const name of ['load_ms', 'parse_ms', 'install_ms'] as const) {
    const value = record.timings[name]
    if (duration(value) && total + value <= enclosingDuration + tolerance) {
      timings[name] = value
      total += value
    }
  }
  const configuration: LoadConfiguration = {
    source: record.source,
    ...(record.created_at !== undefined && { created_at: record.created_at }),
    ...(Object.keys(timings).length > 0 && { timings }),
  }
  const fetch: ConfigurationLoadFetch = {}
  if (record.source === 'fetch' && record.fetch) {
    const measured = record.fetch
    if (
      Number.isInteger(measured.attempt_count) &&
      measured.attempt_count! >= 1 &&
      measured.attempt_count! <= MAX_FETCH_INTEGER
    )
      fetch.attempt_count = measured.attempt_count
    if (
      Number.isInteger(measured.request_timeout_ms) &&
      measured.request_timeout_ms! >= 0 &&
      measured.request_timeout_ms! <= MAX_FETCH_INTEGER
    )
      fetch.request_timeout_ms = measured.request_timeout_ms
    if (typeof measured.request_timeout_exhausted === 'boolean')
      fetch.request_timeout_exhausted = measured.request_timeout_exhausted
    let parts = 0
    for (const name of ['time_to_headers_ms', 'body_read_ms', 'retry_wait_ms'] as const) {
      const value = measured[name]
      if (duration(value) && timings.load_ms !== undefined && parts + value <= timings.load_ms + tolerance) {
        fetch[name] = value
        parts += value
      }
    }
  }
  return { configuration, ...(Object.keys(fetch).length > 0 && { fetch }) }
}

export function configurationLoadDiagnostic(record: ConfigurationLoadRecord): ConfigurationLoadDiagnostic | undefined {
  if (!duration(record.duration_ms)) return
  return {
    event_type: 'configuration_load',
    configuration_load: {
      trigger: record.trigger,
      outcome: record.outcome,
      duration_ms: record.duration_ms,
      ...configurationLoadDetails(record, record.duration_ms),
      ...(record.outcome === 'failed' &&
        record.failure && { failure: { code: record.failure.code, phase: record.failure.phase } }),
    },
  }
}
