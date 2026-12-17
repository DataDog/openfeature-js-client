import Ajv from 'ajv'
import schema from '../data/sdkdiagnostic-v1.json'

// Local contract updated from the supplied dd-source#242347 deltas at commit 5eb025d.
// Keep this fixture synchronized when the wire contract changes.
const validate = new Ajv({ strict: false, allErrors: true }).compile(schema)

export function diagnosticRecords(data: string) {
  const lines = data.split('\n')
  return lines.map((line) => {
    const record = JSON.parse(line)
    expect(validate(record) ? [] : validate.errors).toEqual([])
    const p = record.payload
    expect(Number(Boolean(p.application_id)) + Number(Boolean(p.service_id))).toBe(1)
    expect(p.timestamp).toBeLessThanOrEqual(Date.now() + 300_000)
    expect(p.timestamp).toBeGreaterThanOrEqual(Date.now() - 86_400_000)
    const report = p.initialization
    if (report) {
      expect(report.started_at_ms).toBeLessThanOrEqual(p.timestamp)
      const config = report.milestones.configuration_received
      const ready = report.milestones.provider_ready
      if (config) expect(config.elapsed_ms).toBeLessThanOrEqual(report.duration_ms)
      if (ready) {
        if (config) expect(ready.elapsed_ms).toBeGreaterThanOrEqual(config.elapsed_ms)
        expect(ready.elapsed_ms).toBeLessThanOrEqual(report.duration_ms)
      }
    }
    const load = p.configuration_load ?? report
    if (load) {
      const { load_ms = 0, parse_ms = 0, install_ms = 0 } = load.configuration?.timings ?? {}
      const { time_to_headers_ms = 0, body_read_ms = 0, retry_wait_ms = 0 } = load.fetch ?? {}
      expect(load_ms + parse_ms + install_ms).toBeLessThanOrEqual(load.duration_ms)
      expect(time_to_headers_ms + body_read_ms + retry_wait_ms).toBeLessThanOrEqual(load_ms)
      if (
        Object.keys(load.fetch ?? {}).some((key) =>
          ['time_to_headers_ms', 'body_read_ms', 'retry_wait_ms'].includes(key)
        )
      )
        expect(load.configuration?.timings).toHaveProperty('load_ms')
    }
    if (report?.timeout_budget?.exhausted && report.timeout_budget.limit_ms !== undefined) {
      expect(report.duration_ms).toBeGreaterThanOrEqual(report.timeout_budget.limit_ms)
      if (report.milestones.provider_ready)
        expect(report.milestones.provider_ready.elapsed_ms).toBeGreaterThanOrEqual(report.timeout_budget.limit_ms)
    }
    return record
  })
}
