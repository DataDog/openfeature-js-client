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

describe('diagnostic contract at dd-source#242347 / 94ffe39613b0f658412bcf2526f830da84e17eab', () => {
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
    // The canonical schema permits this combination; browser emission policy still excludes cache fetch details.
    expect(validate(record)).toBe(true)
  })

  it.each([' padded', 'control\u0085value'])('does not impose extra intake created_at restrictions: %p', (value) => {
    const record = ready()
    record.payload.initialization.configuration.created_at = value
    expect(() => diagnosticRecords(encode(record))).not.toThrow()
    // The browser independently omits these values when collecting a load record.
  })

  it.each(['application_id', 'service_id', 'environment', 'sdk_name', 'sdk_version'])(
    'rejects whitespace and control characters in %s',
    (key) => {
      for (const value of [' padded', 'padded ', 'control\u0085value']) {
        const record = ready()
        if (key === 'service_id') delete record.payload.application_id
        record.payload[key] = value
        expect(() => diagnosticRecords(encode(record))).toThrow()
      }
    }
  )

  it.each(['tcp_connect_ms', 'time_to_first_byte_ms'])('bounds %s by configuration_received', (key) => {
    const record = ready()
    record.payload.initialization.milestones.configuration_received[key] = 15
    expect(() => diagnosticRecords(encode(record))).not.toThrow()
    record.payload.initialization.milestones.configuration_received[key] = 16
    expect(() => diagnosticRecords(encode(record))).toThrow()
  })

  it('uses fetch components as load duration when load_ms is absent', () => {
    const record = ready()
    delete record.payload.initialization.configuration.timings.load_ms
    expect(() => diagnosticRecords(encode(record))).not.toThrow()
    record.payload.initialization.fetch.retry_wait_ms = 6
    expect(() => diagnosticRecords(encode(record))).toThrow()
  })

  it('allows fractional rounding on both timing inequalities, but rejects larger excess', () => {
    const record = ready()
    const report = record.payload.initialization
    report.duration_ms = 0.6
    report.timeout_budget = { limit_ms: 0, exhausted: false }
    report.milestones = { configuration_received: { elapsed_ms: 0.4 }, provider_ready: { elapsed_ms: 0.6 } }
    report.configuration.timings = { load_ms: 0.3, parse_ms: 0.1, install_ms: 0.2 }
    report.fetch = { time_to_headers_ms: 0.1, body_read_ms: 0.1, retry_wait_ms: 0.1 }
    expect(() => diagnosticRecords(encode(record))).not.toThrow()
    report.fetch.retry_wait_ms = 0.1 + Number.EPSILON * 8
    expect(() => diagnosticRecords(encode(record))).toThrow()
    report.fetch.retry_wait_ms = 0.1
    report.configuration.timings.install_ms = 0.2 + Number.EPSILON * 8
    expect(() => diagnosticRecords(encode(record))).toThrow()
  })

  it.each([undefined, false, true])('validates disabled-request-timeout evidence: %p', (exhausted) => {
    const record = ready()
    record.payload.initialization.fetch = {
      request_timeout_ms: 0,
      ...(exhausted !== undefined && { request_timeout_exhausted: exhausted }),
    }
    expect(validate(record)).toBe(exhausted !== true)
  })

  it.each([
    [undefined, true],
    [{}, true],
    [{ request_timeout_ms: 1, request_timeout_exhausted: true }, true],
    [{ request_timeout_ms: 0 }, false],
    [{ request_timeout_exhausted: false }, false],
    [{ request_timeout_exhausted: true }, true],
  ])('validates REQUEST_TIMEOUT evidence %p', (fetch, valid) => {
    const record = ready()
    delete record.payload.initialization
    record.payload.event_type = 'configuration_load'
    record.payload.configuration_load = {
      trigger: 'initialization',
      outcome: 'failed',
      duration_ms: 20,
      configuration: { source: 'fetch' },
      failure: { code: 'REQUEST_TIMEOUT', phase: 'load' },
      ...(fetch !== undefined && { fetch }),
    }
    expect(validate(record)).toBe(valid)
  })

  it('retains fractional evidence within tolerance and the maximum request timeout without clamping', () => {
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
    expect(details.fetch).toEqual({
      time_to_headers_ms: 0.1,
      body_read_ms: 0.1,
      retry_wait_ms: 0.1,
      request_timeout_ms: 2_147_483_647,
    })
    expect(configurationLoadDetails(record, 0.6).configuration.timings).toEqual(record.timings)
  })

  it.each([1, 86_400_001, 2_147_483_647])('retains valid fetch integers %s', (value) => {
    const details = configurationLoadDetails(
      {
        trigger: 'context_change',
        source: 'fetch',
        outcome: 'installed',
        duration_ms: 0,
        timings: {},
        fetch: { attempt_count: value, request_timeout_ms: value },
      },
      0
    )
    expect(details.fetch).toEqual({ attempt_count: value, request_timeout_ms: value })
  })

  it.each([-1, 0.5, NaN, Infinity, 2_147_483_648])('omits invalid fetch integers %s', (value) => {
    expect(
      configurationLoadDetails(
        {
          trigger: 'context_change',
          source: 'fetch',
          outcome: 'installed',
          duration_ms: 0,
          timings: {},
          fetch: { attempt_count: value, request_timeout_ms: value },
        },
        0
      )
    ).not.toHaveProperty('fetch')
  })

  it('retains a disabled request timeout while rejecting a zero attempt count', () => {
    expect(
      configurationLoadDetails(
        {
          trigger: 'context_change',
          source: 'fetch',
          outcome: 'installed',
          duration_ms: 0,
          timings: {},
          fetch: { attempt_count: 0, request_timeout_ms: 0 },
        },
        0
      ).fetch
    ).toEqual({ request_timeout_ms: 0 })
  })
})
