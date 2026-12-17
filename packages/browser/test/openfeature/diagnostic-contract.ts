import Ajv from 'ajv'
import schema from '../data/sdkdiagnostic-v1.json'

// Schema copied verbatim from ddoghq/dd-source PR #242347 at 94ffe39613b0f658412bcf2526f830da84e17eab:
// domains/evp-workers/apps/flageval-worker/schemas/sdkdiagnostic.json.
// Runtime assertions mirror src/sdkDiagnostic.ts in that same app and commit.
// Disabled-request-timeout and REQUEST_TIMEOUT evidence conditionals are enforced by the canonical schema.
const validate = new Ajv({ strict: false, allErrors: true }).compile(schema)

export function diagnosticRecords(data: string) {
  const lines = data.split('\n')
  return lines.map((line) => {
    const record = JSON.parse(line)
    expect(validate(record) ? [] : validate.errors).toEqual([])
    const p = record.payload
    expect(Number(Boolean(p.application_id)) + Number(Boolean(p.service_id))).toBe(1)
    for (const value of [p.application_id, p.service_id, p.environment, p.sdk_name, p.sdk_version]) {
      if (value !== undefined) {
        expect(value.trim()).toBe(value)
        expect(/\p{Cc}/u.test(value)).toBe(false)
      }
    }
    expect(p.timestamp).toBeLessThanOrEqual(Date.now() + 300_000)
    expect(p.timestamp).toBeGreaterThanOrEqual(Date.now() - 86_400_000)
    const report = p.initialization
    if (report) {
      expect(report.started_at_ms).toBeLessThanOrEqual(p.timestamp)
      const config = report.milestones.configuration_received
      const ready = report.milestones.provider_ready
      if (config) {
        expect(config.elapsed_ms).toBeLessThanOrEqual(report.duration_ms)
        expect(config.tcp_connect_ms ?? 0).toBeLessThanOrEqual(config.elapsed_ms)
        expect(config.time_to_first_byte_ms ?? 0).toBeLessThanOrEqual(config.elapsed_ms)
      }
      if (ready) {
        expect(ready.elapsed_ms).toBeGreaterThanOrEqual(config?.elapsed_ms ?? 0)
        expect(ready.elapsed_ms).toBeLessThanOrEqual(report.duration_ms)
      }
    }
    const load = p.configuration_load ?? report
    if (load) {
      const { load_ms, parse_ms = 0, install_ms = 0 } = load.configuration?.timings ?? {}
      const { time_to_headers_ms = 0, body_read_ms = 0, retry_wait_ms = 0 } = load.fetch ?? {}
      const fetchDuration = time_to_headers_ms + body_read_ms + retry_wait_ms
      const loadDuration = load_ms ?? fetchDuration
      const tolerance = Number.EPSILON * Math.max(1, load.duration_ms) * 4
      expect(loadDuration + parse_ms + install_ms).toBeLessThanOrEqual(load.duration_ms + tolerance)
      expect(fetchDuration).toBeLessThanOrEqual(loadDuration + tolerance)
    }
    if (report?.timeout_budget?.exhausted && report.timeout_budget.limit_ms !== undefined) {
      expect(report.duration_ms).toBeGreaterThanOrEqual(report.timeout_budget.limit_ms)
      if (report.milestones.provider_ready)
        expect(report.milestones.provider_ready.elapsed_ms).toBeGreaterThanOrEqual(report.timeout_budget.limit_ms)
    }
    return record
  })
}
