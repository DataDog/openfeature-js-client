import type { FlagsConfiguration } from '@datadog/flagging-core'
import { createConfigurationLoad } from '../../src/transport/configurationLoad'
import { expectLoadArithmetic } from '../openfeature/configuration-load-helpers'

describe('configuration load timeline', () => {
  let now: number
  beforeEach(() => {
    now = 0
    jest.spyOn(performance, 'now').mockImplementation(() => now)
  })
  afterEach(() => jest.restoreAllMocks())

  it.each([0, 0.1, 0.3, 1 / 3, Number.EPSILON, 1000.25, Number.MAX_SAFE_INTEGER])(
    'enforces enclosing intervals at boundary %s without rounding or clamping',
    (offset) => {
      now = offset
      const load = createConfigurationLoad('initialization', 'fetch')
      load.begin('load')
      now += 0.3
      Object.assign(load.fetch, { time_to_headers_ms: 0.1, body_read_ms: 0.1, retry_wait_ms: 0.1 })
      load.begin('parse')
      now += 0.2
      load.begin('install')
      now += 0.1
      const record = load.finish('installed')
      expectLoadArithmetic(record)
      expect(load.finish('failed')).toBe(record)
    }
  )

  it('distinguishes a measured zero from phases that never started', () => {
    const load = createConfigurationLoad('context_change', 'cache')
    load.begin('load')
    load.fail('CACHE_MISS')
    expect(load.finish('failed')).toEqual({
      trigger: 'context_change',
      source: 'cache',
      outcome: 'failed',
      duration_ms: 0,
      timings: { load_ms: 0 },
      failure: { code: 'CACHE_MISS', phase: 'load' },
    })
  })

  it('retains all fetch components when their fractional sum fits within intake tolerance', () => {
    const load = createConfigurationLoad('initialization', 'fetch')
    load.begin('load')
    Object.assign(load.fetch, { time_to_headers_ms: 0.1, body_read_ms: 0.1, retry_wait_ms: 0.1 })
    now = 0.3
    const record = load.finish('installed')
    expect(record.fetch).toEqual({ time_to_headers_ms: 0.1, body_read_ms: 0.1, retry_wait_ms: 0.1 })
    expectLoadArithmetic(record)
  })

  it('still omits evidence exceeding tolerance', () => {
    const load = createConfigurationLoad('initialization', 'fetch')
    load.begin('load')
    Object.assign(load.fetch, { time_to_headers_ms: 0.1, body_read_ms: 0.1, retry_wait_ms: 0.100001 })
    now = 0.3
    expect(load.finish('installed').fetch).toEqual({ time_to_headers_ms: 0.1, body_read_ms: 0.1 })
  })

  it.each([NaN, Infinity, -1, -Infinity])('omits invalid optional durations %s', (value) => {
    const load = createConfigurationLoad('initialization', 'fetch')
    load.begin('load')
    now = 5
    Object.assign(load.fetch, {
      time_to_headers_ms: value,
      body_read_ms: value,
      retry_wait_ms: value,
      attempt_count: value,
      request_timeout_ms: value,
    })
    expect(load.finish('installed').fetch).toBeUndefined()
  })

  it.each([123, '', ' padded', 'padded ', 'new\nline', 'control\u0085character', 'a'.repeat(129), undefined])(
    'omits invalid createdAt %p without substituting fetchedAt',
    (createdAt) => {
      const load = createConfigurationLoad('initialization', 'cache')
      load.configuration({
        precomputed: { response: { data: { attributes: { createdAt } } }, fetchedAt: 123 },
      } as unknown as FlagsConfiguration)
      expect(load.finish('installed')).not.toHaveProperty('created_at')
    }
  )

  it.each(['2026-10-27T09:00:00.000Z', '001731939805123', 'x'.repeat(128)])(
    'retains createdAt verbatim: %s',
    (createdAt) => {
      const load = createConfigurationLoad('initialization', 'cache')
      load.configuration({ precomputed: { response: { data: { attributes: { createdAt } } } } } as FlagsConfiguration)
      expect(load.finish('installed').created_at).toBe(createdAt)
    }
  )
})
