import * as lifecycle from '../../src/openfeature/lifecycleTelemetry'
import type { ConfigurationLoadRecord } from '../../src/transport/configurationLoad'

export function observeConfigurationLoads() {
  const factory = lifecycle.createLifecycleTelemetry
  const observer = jest.fn<void, [lifecycle.ConfigurationLoadReport]>()
  jest
    .spyOn(lifecycle, 'createLifecycleTelemetry')
    .mockImplementation((configuration, transport, _observer, deadline) =>
      factory(configuration, transport, observer, deadline)
    )
  return {
    observer,
    records: () => observer.mock.calls.flatMap(([report]) => report.records),
  }
}

export function expectLoadArithmetic(record: ConfigurationLoadRecord) {
  const { load_ms = 0, parse_ms = 0, install_ms = 0 } = record.timings
  const { time_to_headers_ms = 0, body_read_ms = 0, retry_wait_ms = 0 } = record.fetch ?? {}
  expect(time_to_headers_ms + body_read_ms + retry_wait_ms).toBeLessThanOrEqual(load_ms)
  expect(load_ms + parse_ms + install_ms).toBeLessThanOrEqual(record.duration_ms)
  for (const value of Object.values(record.timings)) {
    expect(Number.isFinite(value)).toBe(true)
    expect(value).toBeGreaterThanOrEqual(0)
  }
}
