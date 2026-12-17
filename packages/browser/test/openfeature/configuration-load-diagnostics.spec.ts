import { createHttpRequest } from '@datadog/browser-core'
import { OpenFeature, ProviderStatus } from '@openfeature/web-sdk'
import * as cacheHelpers from '../../src/cache/helpers'
import { IndexedDBFlagsCache } from '../../src/cache/indexeddb-flags-cache'
import { type FlaggingInitConfiguration, validateAndBuildFlaggingConfiguration } from '../../src/domain/configuration'
import * as transport from '../../src/openfeature/flagEvaluationTransport'
import { DatadogProvider } from '../../src/openfeature/provider'
import { withRetry, withTimeout } from '../../src/transport/fetch'
import * as signing from '../../src/transport/responseSigning/signingController'
import precomputedResponse from '../data/precomputed-v1.json'
import { createDeferred } from '../transport/fetchTestUtils'
import { diagnosticRecords } from './diagnostic-contract'

jest.mock('@datadog/browser-core', () => ({
  ...jest.requireActual('@datadog/browser-core'),
  createHttpRequest: jest.fn(() => ({ send: jest.fn(), sendOnExit: jest.fn() })),
}))
const options: FlaggingInitConfiguration = {
  clientToken: 'secret-token',
  applicationId: 'app',
  env: 'test',
  enableFlagEvaluationTracking: false,
  trackExposures: false,
  enableRumFeatureFlagTracking: false,
}
const response = () => new Response(JSON.stringify(precomputedResponse))
const bootstrap = () => ({
  precomputed: { response: precomputedResponse as any, context: {}, fetchedAt: Date.now() as any },
})

describe('configuration-load wire diagnostics and initialization deadline', () => {
  let queued: any[]
  let providers: DatadogProvider[]
  const create = (extra: Partial<FlaggingInitConfiguration> = {}) => {
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: async () => response(), ...extra })
    providers.push(provider)
    return provider
  }
  const records = () =>
    queued.length
      ? diagnosticRecords(queued.map((event) => JSON.stringify(event)).join('\n')).map((event) => event.payload)
      : []
  beforeEach(() => {
    jest.useFakeTimers()
    queued = []
    providers = []
    jest.spyOn(cacheHelpers, 'hasIndexedDB').mockReturnValue(false)
    const factory = transport.createFlagEvaluationTransport
    jest.spyOn(transport, 'createFlagEvaluationTransport').mockImplementation((configuration) => {
      const result = factory(configuration)
      const add = result.batch.add.bind(result.batch)
      jest.spyOn(result.batch, 'add').mockImplementation((event) => {
        queued.push(event)
        add(event)
      })
      return result
    })
  })
  afterEach(async () => {
    await OpenFeature.clearProviders()
    for (const provider of providers) await provider.onClose()
    jest.clearAllTimers()
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('folds fetched initialization, emits every context load before its bounded provider error', async () => {
    const send = jest
      .fn()
      .mockImplementationOnce(async () => response())
      .mockRejectedValue(new TypeError('network'))
    const provider = create({ flagConfigurationFetch: withRetry(withTimeout(send, 0), 0) })
    await provider.initialize()
    await provider.onContextChange({}, {})
    await provider.onContextChange({}, {})
    const reports = records()
    expect(reports.map((event) => event.event_type)).toEqual([
      'sdk_initialization',
      'configuration_load',
      'configuration_load',
      'provider_error',
      'configuration_load',
      'configuration_load',
    ])
    expect(reports[0].initialization).toMatchObject({
      outcome: 'ready',
      configuration: { source: 'fetch' },
      fetch: { attempt_count: 1, request_timeout_ms: 0 },
      milestones: { configuration_received: expect.any(Object), provider_ready: expect.any(Object) },
      timeout_budget: { limit_ms: 30_000, exhausted: false },
    })
    for (const event of reports.filter((event) => event.configuration_load)) {
      expect(event.configuration_load.trigger).toBe('context_change')
      expect(event.configuration_load).not.toHaveProperty('timeout_budget')
    }
    expect(JSON.stringify(reports)).not.toContain('secret-token')
  })

  it('folds proactive cache ready without a synthetic received milestone or fetch', async () => {
    const provider = create({ initialFlagsConfiguration: bootstrap(), refetchAfter: 1000 })
    await provider.initialize()
    expect(records()).toHaveLength(1)
    expect(records()[0].initialization).toMatchObject({
      outcome: 'ready',
      configuration: { source: 'cache' },
      milestones: { provider_ready: { elapsed_ms: 0 } },
    })
    expect(records()[0].initialization.milestones).not.toHaveProperty('configuration_received')
    expect(records()[0].initialization).not.toHaveProperty('fetch')
  })

  it.each(['success', 'failure'])(
    'suppresses first-visit misses but reports a fallback miss after fetch %s',
    async (outcome) => {
      jest.mocked(cacheHelpers.hasIndexedDB).mockReturnValue(true)
      const read = jest
        .spyOn(IndexedDBFlagsCache.prototype, 'get')
        .mockImplementation(async (_context, _policy, _debug, observer) => {
          observer?.({ status: 'miss', loadEndedAt: performance.now() })
          return undefined
        })
      jest.spyOn(IndexedDBFlagsCache.prototype, 'set').mockImplementation(() => {})
      const provider = create({
        refetchAfter: 1000,
        flagConfigurationFetch: async () => {
          if (outcome === 'failure') throw new TypeError('network')
          return response()
        },
      })
      if (outcome === 'failure') await expect(provider.initialize()).rejects.toThrow()
      else await provider.initialize()
      expect(read).toHaveBeenCalledTimes(1)
      const reports = records()
      expect(reports.map((event) => event.configuration_load?.failure?.code ?? event.initialization?.outcome)).toEqual(
        outcome === 'failure' ? ['NETWORK_ERROR', 'CACHE_MISS', 'failed'] : ['ready']
      )
      for (const event of reports.filter((event) => event.configuration_load))
        expect(event.configuration_load.trigger).toBe('initialization')
    }
  )

  it('reports a consulted cache read error before folded fetched readiness', async () => {
    jest.mocked(cacheHelpers.hasIndexedDB).mockReturnValue(true)
    jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockImplementation(async (_context, _policy, _debug, observer) => {
      observer?.({ status: 'failure', loadEndedAt: performance.now() })
      return undefined
    })
    jest.spyOn(IndexedDBFlagsCache.prototype, 'set').mockImplementation(() => {})
    await create({ refetchAfter: 1000 }).initialize()
    expect(records().map((event) => event.configuration_load?.failure?.code ?? event.initialization?.outcome)).toEqual([
      'CACHE_READ_FAILED',
      'ready',
    ])
  })

  describe.each(['load', 'parse', 'install'] as const)('timeout in %s', (phase) => {
    it.each(['ready', 'cached_fallback', 'failed'] as const)(
      'rejects the wait and later reports %s',
      async (outcome) => {
        const gate = createDeferred<void>()
        if (phase === 'parse') {
          jest.spyOn(signing, 'createResponseSigningController').mockReturnValue({
            mode: 'observe',
            cacheNamespace: async () => undefined,
            prepare: async () => undefined,
            read: async (response, _request, _logger, bodyReceived) => {
              const json = await response.json()
              bodyReceived?.()
              await gate.promise
              if (outcome !== 'ready') throw new SyntaxError('invalid response')
              return { json }
            },
            admit: () => {},
            isVerified: () => false,
            isExpired: () => false,
          })
        }
        const provider = create({
          initializationTimeoutMs: 10,
          ...(outcome === 'cached_fallback' && { initialFlagsConfiguration: bootstrap() }),
          ...(phase === 'parse' && { experimentalResponseSigning: { mode: 'observe' as const } }),
          ...(phase === 'install' && outcome === 'failed' && { expireAfter: 1 }),
          flagConfigurationFetch: async () => {
            if (phase === 'load') {
              await gate.promise
              if (outcome !== 'ready') throw new TypeError('network')
            }
            if (phase === 'install' && outcome === 'cached_fallback') throw new TypeError('network')
            return response()
          },
        })
        if (phase === 'install')
          jest.spyOn(provider as any, 'maybeClearExposureCache').mockImplementation(() => gate.promise)
        const waiting = OpenFeature.setProviderAndWait('deadline', provider)
        const rejection = expect(waiting).rejects.toThrow('Initialization timeout after 10ms')
        await jest.advanceTimersByTimeAsync(10)
        await rejection
        expect(OpenFeature.getClient('deadline').providerStatus).toBe(ProviderStatus.ERROR)
        expect(OpenFeature.getClient('deadline').getBooleanValue('boolean-flag', false)).toBe(
          outcome === 'cached_fallback'
        )
        expect(records()[0].initialization).toMatchObject({
          outcome: 'incomplete',
          final: false,
          reason: 'timeout_budget_exhausted',
          phase_reached: phase,
          timeout_budget: { limit_ms: 10, exhausted: true },
        })
        gate.resolve()
        await jest.advanceTimersByTimeAsync(1)
        const reports = records()
        const final = reports[reports.length - 1]
        expect(final.initialization).toMatchObject({
          outcome,
          final: true,
          timeout_budget: { limit_ms: 10, exhausted: true },
        })
        if (outcome !== 'failed') {
          expect(OpenFeature.getClient('deadline').getBooleanValue('boolean-flag', false)).toBe(true)
          expect(final.initialization.configuration.source).toBe(outcome === 'ready' ? 'fetch' : 'cache')
          if (outcome === 'cached_fallback') expect(final.initialization).not.toHaveProperty('fetch')
        } else {
          expect(OpenFeature.getClient('deadline').providerStatus).toBe(ProviderStatus.ERROR)
          expect(reports[1].configuration_load.failure).toEqual({
            code: phase === 'load' ? 'NETWORK_ERROR' : phase === 'parse' ? 'PARSE_ERROR' : 'INSTALL_FAILED',
            phase,
          })
        }
        expect(reports.filter((event) => event.initialization?.reason === 'timeout_budget_exhausted')).toHaveLength(1)
      }
    )
  })

  it('disabled timeout permits a late success and reports the effective zero budget', async () => {
    const gate = createDeferred<Response>()
    const provider = create({ initializationTimeoutMs: 0, flagConfigurationFetch: () => gate.promise })
    const waiting = provider.initialize()
    await jest.advanceTimersByTimeAsync(60_000)
    expect(records()).toEqual([])
    gate.resolve(response())
    await waiting
    expect(records()[0].initialization.timeout_budget).toEqual({ limit_ms: 0, exhausted: false })
  })

  it('omits an effective limit above the diagnostic range', async () => {
    await create({ initializationTimeoutMs: 86_400_001 }).initialize()
    expect(records()[0].initialization.timeout_budget).toEqual({ exhausted: false })
  })

  it.each([86_400_001, 2_147_483_647])('emits a valid per-request timeout above one day: %s', async (timeout) => {
    await create({ flagConfigurationFetch: withTimeout(async () => response(), timeout) }).initialize()
    expect(records()[0].initialization.fetch).toMatchObject({
      attempt_count: 1,
      request_timeout_ms: timeout,
      request_timeout_exhausted: false,
    })
  })

  it.each([86_400_000, 86_400_001])(
    'an out-of-wire-range limit cannot exhaust in a reportable duration: %s',
    async (elapsed) => {
      let now = 0
      jest.spyOn(performance, 'now').mockImplementation(() => now)
      const gate = createDeferred<Response>()
      const provider = create({ initializationTimeoutMs: 86_400_001, flagConfigurationFetch: () => gate.promise })
      const waiting = provider.initialize().catch((error) => error)
      await jest.advanceTimersByTimeAsync(0)
      now = elapsed
      gate.resolve(response())
      const result = await waiting
      if (elapsed === 86_400_000) {
        expect(result).toBeUndefined()
        expect(records()).toHaveLength(1)
        expect(records()[0].initialization.timeout_budget).toEqual({ exhausted: false })
      } else {
        expect(result).toMatchObject({ name: 'TimeoutError' })
        // The effective deadline still expires, but neither snapshot nor final report fits the wire duration bound.
        expect(records()).toEqual([])
      }
    }
  )

  it.each([-1, 0.5, NaN, Infinity, -Infinity, '10', null])('rejects invalid initializationTimeoutMs %p', (value) => {
    expect(() =>
      validateAndBuildFlaggingConfiguration({ ...options, initializationTimeoutMs: value as number })
    ).toThrow('initializationTimeoutMs')
  })

  it('keeps the deadline active when diagnostic transport setup fails', async () => {
    jest.mocked(createHttpRequest).mockImplementationOnce(() => {
      throw new Error('transport setup')
    })
    const gate = createDeferred<Response>()
    const provider = create({ initializationTimeoutMs: 10, flagConfigurationFetch: () => gate.promise })
    const rejection = expect(provider.initialize()).rejects.toThrow('Initialization timeout')
    await jest.advanceTimersByTimeAsync(10)
    await rejection
    gate.resolve(response())
    await jest.advanceTimersByTimeAsync(1)
    expect(provider.status).toBe(ProviderStatus.READY)
  })
  it('detects synchronous verification crossing the deadline without a timer callback and recovers OpenFeature', async () => {
    let now = 0
    jest.spyOn(performance, 'now').mockImplementation(() => now)
    jest.spyOn(signing, 'createResponseSigningController').mockReturnValue({
      mode: 'observe',
      cacheNamespace: async () => undefined,
      prepare: async () => undefined,
      read: async (response, _request, _logger, bodyReceived) => {
        const json = await response.json()
        bodyReceived?.()
        now = 12.5 // CPU work in verification; no timer callback can run during it.
        return { json }
      },
      admit: () => {},
      isVerified: () => false,
      isExpired: () => false,
    })
    const provider = create({ initializationTimeoutMs: 10, experimentalResponseSigning: { mode: 'observe' } })
    await expect(OpenFeature.setProviderAndWait('sync-deadline', provider)).rejects.toThrow('Initialization timeout')
    expect(records()[0].initialization).toMatchObject({
      reason: 'timeout_budget_exhausted',
      phase_reached: 'parse',
      duration_ms: 12.5,
    })
    await jest.advanceTimersByTimeAsync(1)
    expect(OpenFeature.getClient('sync-deadline').providerStatus).toBe(ProviderStatus.READY)
    expect(OpenFeature.getClient('sync-deadline').getBooleanValue('boolean-flag', false)).toBe(true)
    expect(records()[1].initialization).toMatchObject({
      outcome: 'ready',
      timeout_budget: { limit_ms: 10, exhausted: true },
    })
  })

  it('restarts the initialization budget after a cache-clear cancellation without reporting the cancelled load', async () => {
    const first = createDeferred<Response>()
    const second = createDeferred<Response>()
    const provider = create({
      initializationTimeoutMs: 10,
      flagConfigurationFetch: jest.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise),
    })
    const cancelled = provider.initialize()
    await provider.clearCachedData()
    first.resolve(response())
    await cancelled
    const waiting = expect(provider.initialize()).rejects.toThrow('Initialization timeout')
    await jest.advanceTimersByTimeAsync(10)
    await waiting
    expect(records()).toHaveLength(1)
    expect(records()[0].initialization).toMatchObject({
      reason: 'timeout_budget_exhausted',
      phase_reached: 'load',
      timeout_budget: { exhausted: true },
    })
    second.resolve(response())
    await jest.advanceTimersByTimeAsync(1)
    expect(records().map((event) => event.event_type)).toEqual(['sdk_initialization', 'sdk_initialization'])
  })
})
