import Ajv from 'ajv'
import { configurationLoadDetails } from '../../src/openfeature/configurationLoadDiagnostic'
import type { ConfigurationLoadRecord } from '../../src/transport/configurationLoad'
import schema from '../data/sdkdiagnostic-v1.json'
import { diagnosticRecords } from './diagnostic-contract'

const validate = new Ajv({ strict: false, allErrors: true }).compile(schema)
function ready(): any {
  return {
    type: 'sdk_diagnostic',
    schema_version: 1,
    payload: {
      timestamp: Date.now(),
      sdk_name: 'browser',
      sdk_version: 'test',
      application_id: 'app',
      environment: 'test',
      event_type: 'sdk_initialization',
      initialization: {
        outcome: 'ready',
        final: true,
        started_at_ms: Date.now() - 20,
        duration_ms: 20,
        configuration: {
          source: 'fetch',
          created_at: '2026-01-01',
          timings: { load_ms: 10, parse_ms: 5, install_ms: 5 },
        },
        fetch: {
          attempt_count: 2,
          request_timeout_ms: 0,
          request_timeout_exhausted: false,
          time_to_headers_ms: 2,
          body_read_ms: 3,
          retry_wait_ms: 5,
        },
        timeout_budget: { limit_ms: 10, exhausted: true },
        milestones: { configuration_received: { elapsed_ms: 15 }, provider_ready: { elapsed_ms: 20 } },
      },
    },
  }
}
const encode = (record: unknown) => JSON.stringify(record)

describe('diagnostic contract at dd-source#242347 / 5eb025d', () => {
  it.each(['x', 'original value', 'a\u2028b'])('preserves valid created_at strings verbatim: %p', (createdAt) => {
    const record = ready()
    record.payload.initialization.configuration.created_at = createdAt
    expect(validate(record)).toBe(true)
  })

  it('accepts exact arithmetic boundaries, including exhausted readiness', () => {
    const record = ready()
    expect(validate(record)).toBe(true)
    expect(() => diagnosticRecords(encode(record))).not.toThrow()
  })

  it.each([
    ['failed', 'INIT_FAILED'],
    ['cached_fallback', 'CONFIG_FETCH_FAILED'],
    ['incomplete', undefined],
  ])('forbids fetch details on %s initialization', (outcome, code) => {
    const record = ready()
    const report = record.payload.initialization
    report.outcome = outcome
    report.milestones = {}
    delete report.configuration
    if (code) record.payload.error_code = code
    if (outcome === 'incomplete') {
      report.final = false
      report.reason = 'page_exit'
    }
    expect(validate(record)).toBe(false)
    delete report.fetch
    expect(validate(record)).toBe(true)
  })

  it.each([
    (r: any) => {
      r.payload.unknown = true
    },
    (r: any) => {
      r.payload.initialization.configuration.unknown = true
    },
    (r: any) => {
      r.payload.initialization.fetch.unknown = true
    },
    (r: any) => {
      r.payload.initialization.timeout_budget.phase_at_exhaustion = 'parse'
    },
    (r: any) => {
      r.payload.initialization.configuration = null
    },
    (r: any) => {
      r.payload.initialization.configuration.source = 'cache'
    },
    (r: any) => {
      delete r.payload.initialization.configuration
    },
    (r: any) => {
      r.payload.initialization.fetch.attempt_count = 0
    },
    (r: any) => {
      r.payload.initialization.configuration.created_at = 123
    },
    (r: any) => {
      r.payload.initialization.configuration.created_at = ' padded'
    },
    (r: any) => {
      r.payload.initialization.configuration.created_at = 'control\u0085value'
    },
    (r: any) => {
      r.payload.initialization.timeout_budget.limit_ms = 0
    },
    (r: any) => {
      r.payload.initialization.timeout_budget.limit_ms = 86_400_001
    },
  ])('rejects unknown, null or contradictory optional fields (%#)', (change) => {
    const record = ready()
    change(record)
    expect(validate(record)).toBe(false)
  })

  it('requires cache configuration for readiness without a received milestone', () => {
    const record = ready()
    const report = record.payload.initialization
    delete report.fetch
    delete report.milestones.configuration_received
    expect(validate(record)).toBe(false)
    report.configuration.source = 'cache'
    expect(validate(record)).toBe(true)
    expect(() => diagnosticRecords(encode(record))).not.toThrow()
    delete report.configuration
    expect(validate(record)).toBe(false)
  })

  it('requires an exhausted positive-or-unknown budget for the timeout reason', () => {
    const record = ready()
    const report = record.payload.initialization
    report.outcome = 'incomplete'
    report.final = false
    report.reason = 'timeout_budget_exhausted'
    report.milestones = {}
    delete report.fetch
    delete report.configuration
    expect(validate(record)).toBe(true)
    delete report.timeout_budget.limit_ms
    expect(validate(record)).toBe(true)
    report.timeout_budget.exhausted = false
    expect(validate(record)).toBe(false)
    delete report.timeout_budget
    expect(validate(record)).toBe(false)
  })

  it.each(['duration', 'fetch_parts', 'ready_before_budget', 'duration_before_budget'])(
    'rejects invalid %s arithmetic',
    (kind) => {
      const record = ready()
      const report = record.payload.initialization
      if (kind === 'duration') report.configuration.timings.install_ms = 6
      if (kind === 'fetch_parts') report.fetch.retry_wait_ms = 6
      if (kind === 'ready_before_budget') report.milestones.provider_ready.elapsed_ms = 9
      if (kind === 'duration_before_budget') {
        report.timeout_budget.limit_ms = 21
      }
      expect(() => diagnosticRecords(encode(record))).toThrow()
    }
  )

  it('requires failure iff failed, and excludes initialization-only fields from load events', () => {
    const record = ready()
    const payload = record.payload
    delete payload.initialization
    payload.event_type = 'configuration_load'
    payload.configuration_load = {
      trigger: 'context_change',
      outcome: 'failed',
      duration_ms: 20,
      configuration: { source: 'cache' },
    }
    expect(validate(record)).toBe(false)
    payload.configuration_load.failure = { code: 'CACHE_MISS', phase: 'load' }
    expect(validate(record)).toBe(true)
    for (const name of ['started_at_ms', 'final', 'milestones', 'error_code', 'timeout_budget']) {
      payload.configuration_load[name] = 1
      expect(validate(record)).toBe(false)
      delete payload.configuration_load[name]
    }
    payload.configuration_load.outcome = 'installed'
    expect(validate(record)).toBe(false)
    delete payload.configuration_load.failure
    expect(validate(record)).toBe(true)
    payload.configuration_load.fetch = { attempt_count: 1 }
    expect(validate(record)).toBe(false)
  })

  it('omits optional timing values that cannot fit instead of clamping them', () => {
    const record: ConfigurationLoadRecord = {
      trigger: 'initialization',
      source: 'fetch',
      outcome: 'installed',
      duration_ms: 1,
      timings: { load_ms: 0.3, parse_ms: 0.1, install_ms: 0.2 },
      fetch: { time_to_headers_ms: 0.1, body_read_ms: 0.1, retry_wait_ms: 0.1, request_timeout_ms: 2_147_483_647 },
    }
    const details = configurationLoadDetails(record, 0.4)
    expect(details.configuration.timings).toEqual({ load_ms: 0.3, parse_ms: 0.1 })
    expect(details.fetch).toEqual({ time_to_headers_ms: 0.1, body_read_ms: 0.1 })
  })
})
