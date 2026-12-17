import { display, INTAKE_SITE_STAGING } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import type { TimeStamp } from '@datadog/js-core/time'
import { ProviderEvents, ProviderStatus, StandardResolutionReasons } from '@openfeature/web-sdk'
import { IDBFactory } from 'fake-indexeddb'
import { IndexedDBFlagsCache } from '../../src/cache/indexeddb-flags-cache'
import { ASSIGNMENT_AUTHORIZATION_FAILED } from '../../src/domain/assignment-token'
import type { FlaggingInitConfiguration } from '../../src/domain/configuration'
import { DatadogProvider } from '../../src/openfeature/provider'
import precomputedResponse from '../data/precomputed-v1.json'
import { expectLoadArithmetic, observeConfigurationLoads } from './configuration-load-helpers'

const START = 1_800_000_000_000
const REFETCH_AFTER = 60_000

describe('DatadogProvider refetchAfter', () => {
  const context = { targetingKey: 'user-1' }
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const options: FlaggingInitConfiguration = {
    clientToken: 'xxx',
    applicationId: 'xxx',
    env: 'test',
    site: INTAKE_SITE_STAGING,
    trackExposures: false,
    enableFlagEvaluationTracking: false,
    enableRumFeatureFlagTracking: false,
  }
  let originalFetch: typeof global.fetch
  let providers: DatadogProvider[]
  let fetch: jest.Mock

  const assignmentRequests = () =>
    fetch.mock.calls.filter(([url]) => !new URL(String(url)).pathname.startsWith('/api/v2/')).length
  const create = (extra: Partial<FlaggingInitConfiguration> = {}) => {
    const provider = new DatadogProvider({ ...options, ...extra })
    providers.push(provider)
    return provider
  }
  const cached = (age: number | undefined, cachedContext = context): FlagsConfiguration => ({
    precomputed: {
      response: precomputedResponse as any,
      context: cachedContext,
      fetchedAt: age === undefined ? undefined : ((START - age) as TimeStamp),
    },
  })
  /**
   * Writes flags to the persisted cache with real timers, as fake-indexeddb schedules on them. They are marked as
   * downloaded without a token, unless `marker` is false, as earlier versions wrote them.
   */
  const persist = async (config: FlagsConfiguration, cachedContext = context, marker = true) => {
    jest.useRealTimers()
    await new IndexedDBFlagsCache(options.clientToken).set(
      marker ? ({ assignmentAuthorized: false, ...config } as FlagsConfiguration) : config,
      cachedContext
    )
    jest.useFakeTimers({ now: START })
  }
  /** Lets fire-and-forget IndexedDB writes finish; fake-indexeddb schedules on real timers. */
  const settlePersistence = async () => {
    jest.useRealTimers()
    await new Promise((resolve) => setTimeout(resolve, 50))
    jest.useFakeTimers({ now: START + 1000 })
  }
  const debugRecords = (log: jest.SpyInstance) =>
    log.mock.calls.map(([line]) => JSON.parse(String(line).slice('[Datadog Feature Flags] '.length)))
  const evaluate = (provider: DatadogProvider) => provider.resolveStringEvaluation('string-flag', 'default', {}, logger)

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    jest.useFakeTimers({ now: START })
    providers = []
    fetch = jest.fn().mockImplementation(async () => ({
      ok: true,
      headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
      text: async () => JSON.stringify(precomputedResponse),
    }))
    global.fetch = fetch
  })

  afterEach(async () => {
    await Promise.all(providers.map((provider) => provider.onClose()))
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('always fetches by default', async () => {
    await persist(cached(1000))
    const provider = create()
    await provider.initialize(context)
    await provider.onContextChange(context, context)

    expect(assignmentRequests()).toBe(2)
  })

  it('uses persisted flags younger than refetchAfter without a request', async () => {
    const observed = observeConfigurationLoads()
    const stored = cached(1000)
    stored.precomputed!.response = {
      data: { attributes: { ...stored.precomputed!.response.data.attributes, createdAt: '2026-10-27T09:00:00.000Z' } },
    }
    await persist(stored)
    const provider = create({ refetchAfter: REFETCH_AFTER })
    await provider.initialize(context)

    expect(assignmentRequests()).toBe(0)
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(evaluate(provider)).toEqual(expect.objectContaining({ value: 'red' }))
    expect(evaluate(provider).reason).not.toBe(StandardResolutionReasons.STALE)
    expect(observed.records()).toHaveLength(1)
    expect(observed.records()[0]).toMatchObject({
      source: 'cache',
      outcome: 'installed',
      created_at: '2026-10-27T09:00:00.000Z',
    })
    expectLoadArithmetic(observed.records()[0])
  })

  it('uses flags in memory for the same context without a request', async () => {
    const provider = create({ refetchAfter: REFETCH_AFTER })
    await provider.initialize(context)
    expect(assignmentRequests()).toBe(1)
    const onReconciling = jest.fn()
    provider.events.addHandler(ProviderEvents.Reconciling, onReconciling)

    jest.advanceTimersByTime(REFETCH_AFTER - 1)
    await provider.onContextChange(context, context)

    expect(assignmentRequests()).toBe(1)
    expect(onReconciling).toHaveBeenCalledTimes(1)
    expect(provider.status).toBe(ProviderStatus.READY)
  })

  it('fetches when the stored flags are older than refetchAfter', async () => {
    await persist(cached(REFETCH_AFTER))
    const provider = create({ refetchAfter: REFETCH_AFTER })
    await provider.initialize(context)

    expect(assignmentRequests()).toBe(1)
    expect(provider.status).toBe(ProviderStatus.READY)
  })

  it('fetches when the flags in memory reach refetchAfter', async () => {
    const provider = create({ refetchAfter: REFETCH_AFTER })
    await provider.initialize(context)

    jest.advanceTimersByTime(REFETCH_AFTER)
    await provider.onContextChange(context, context)

    expect(assignmentRequests()).toBe(2)
  })

  it('fetches for a different context', async () => {
    await persist(cached(1000))
    const provider = create({ refetchAfter: REFETCH_AFTER })
    await provider.initialize({ targetingKey: 'user-2' })

    expect(assignmentRequests()).toBe(1)

    await provider.onContextChange({ targetingKey: 'user-2' }, context)
    expect(assignmentRequests()).toBe(1)
  })

  it('fetches when the stored flags have no fetch time or a fetch time in the future', async () => {
    const provider = create({ refetchAfter: REFETCH_AFTER, initialFlagsConfiguration: cached(undefined) })
    await provider.initialize(context)
    expect(assignmentRequests()).toBe(1)

    const future = create({ refetchAfter: REFETCH_AFTER, initialFlagsConfiguration: cached(-1000) })
    await future.initialize(context)
    expect(assignmentRequests()).toBe(2)
  })

  it('fetches when the stored flags are past staleAfter or expireAfter', async () => {
    jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    jest.spyOn(display, 'info').mockImplementation(() => undefined)
    await persist(cached(10_000))
    await create({ refetchAfter: REFETCH_AFTER, staleAfter: 10_000 }).initialize(context)
    expect(assignmentRequests()).toBe(1)

    // The request above stored new flags; start again from the old ones.
    globalThis.indexedDB = new IDBFactory()
    await persist(cached(10_000))
    await create({ refetchAfter: REFETCH_AFTER, expireAfter: 10_000 }).initialize(context)
    expect(assignmentRequests()).toBe(2)
  })

  it('does not warn when refetchAfter is Infinity with an age limit', () => {
    const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    create({ refetchAfter: Number.POSITIVE_INFINITY, staleAfter: 60 * 60 * 1000 })

    expect(warn).not.toHaveBeenCalled()
  })

  it('fetches when the flags in use passed expireAfter and the clock is set back', async () => {
    jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    const provider = create({ refetchAfter: Number.POSITIVE_INFINITY, expireAfter: 60_000 })
    await provider.initialize(context)
    await jest.advanceTimersByTimeAsync(61_000)
    expect(provider.status).toBe(ProviderStatus.ERROR)

    jest.setSystemTime(START + 30_000)
    await provider.onContextChange(context, context)

    expect(assignmentRequests()).toBe(2)
    expect(provider.status).toBe(ProviderStatus.READY)
  })

  it('fetches when the flags in use passed expireAfter, the provider closed, and the clock is set back', async () => {
    jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    const provider = create({ refetchAfter: Number.POSITIVE_INFINITY, expireAfter: 60_000 })
    await provider.initialize(context)
    await jest.advanceTimersByTimeAsync(61_000)
    await provider.onClose()

    jest.setSystemTime(START + 30_000)
    await provider.initialize(context)

    expect(assignmentRequests()).toBe(2)
  })

  it('warns when refetchAfter is not less than staleAfter or expireAfter', () => {
    const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    create({ refetchAfter: REFETCH_AFTER, staleAfter: REFETCH_AFTER })
    create({ refetchAfter: REFETCH_AFTER, expireAfter: REFETCH_AFTER - 1 })
    create({ refetchAfter: REFETCH_AFTER - 1, staleAfter: REFETCH_AFTER, expireAfter: REFETCH_AFTER + 1 })

    expect(warn.mock.calls.filter(([message]) => String(message).includes('`refetchAfter`'))).toHaveLength(2)
  })

  it('fetches for a request with an assignment token', async () => {
    await persist(cached(1000))
    const provider = create({ refetchAfter: REFETCH_AFTER })
    await provider.initialize({ ...context, dd_assignment_token: 'token' })

    expect(assignmentRequests()).toBe(1)
  })

  it.each([0, -1, Number.NaN, '60000' as unknown as number])(
    'always fetches when refetchAfter is %p',
    async (value) => {
      await persist(cached(1000))
      await create({ refetchAfter: value }).initialize(context)

      expect(assignmentRequests()).toBe(1)
    }
  )

  it('keeps the exposure cache for the same flags and clears it for flags with another timestamp', async () => {
    const provider = create({ refetchAfter: REFETCH_AFTER, trackExposures: true })
    await provider.initialize(context)
    const clear = jest.spyOn((provider as any).exposureCache, 'clear')

    await provider.onContextChange(context, context)
    expect(clear).not.toHaveBeenCalled()

    const newer = cached(0, { targetingKey: 'user-2' })
    newer.precomputed!.response = {
      data: {
        ...precomputedResponse.data,
        attributes: { ...precomputedResponse.data.attributes, createdAt: 1731939805124 },
      },
    } as any
    await persist(newer, { targetingKey: 'user-2' })
    await provider.onContextChange(context, { targetingKey: 'user-2' })
    expect(assignmentRequests()).toBe(1)
    expect(clear).toHaveBeenCalledTimes(1)
  })

  it('reports the age of the used flags in a cache.fresh_hit debug event', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    await persist(cached(1000))
    await create({ refetchAfter: REFETCH_AFTER, debugMode: true }).initialize(context)

    expect(debugRecords(log).find((record) => record.event === 'cache.fresh_hit')?.details).toMatchObject({
      source: 'indexeddb',
      ageMs: 1000,
      refetchAfterMs: REFETCH_AFTER,
      action: 'skip_request',
    })
  })

  describe('assignment authorization', () => {
    it('fetches instead of reusing persisted flags written without the token marker', async () => {
      // Earlier versions persisted token downloads without `assignmentAuthorized`, under keys this version still reads.
      await persist(cached(1000), context, false)
      const provider = create({ refetchAfter: REFETCH_AFTER })
      await provider.initialize(context)

      expect(assignmentRequests()).toBe(1)
    })

    it('fetches again after falling back to persisted flags written without the token marker', async () => {
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      await persist(cached(1000), context, false)
      fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      const provider = create({ refetchAfter: REFETCH_AFTER })
      await provider.initialize(context)
      expect(provider.status).toBe(ProviderStatus.STALE)

      await provider.onContextChange(context, context)

      expect(assignmentRequests()).toBe(2)
      expect(provider.status).toBe(ProviderStatus.READY)
    })

    const rejection = () =>
      new Response(JSON.stringify({ errors: [{ code: ASSIGNMENT_AUTHORIZATION_FAILED }] }), { status: 401 })

    it('fetches when the token is removed from the same context', async () => {
      const provider = create({ refetchAfter: REFETCH_AFTER })
      await provider.initialize({ ...context, dd_assignment_token: 'token' })
      await provider.onContextChange({ ...context, dd_assignment_token: 'token' }, context)

      expect(assignmentRequests()).toBe(2)
    })

    it('fetches after a reload when the persisted flags were downloaded with a token', async () => {
      const first = create({ refetchAfter: REFETCH_AFTER })
      await first.initialize({ ...context, dd_assignment_token: 'token' })
      await first.onClose()
      await settlePersistence()

      await create({ refetchAfter: REFETCH_AFTER }).initialize(context)
      expect(assignmentRequests()).toBe(2)
    })

    it('asks the server again after a rejection', async () => {
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      const provider = create({ refetchAfter: REFETCH_AFTER })
      await provider.initialize(context)
      fetch.mockResolvedValueOnce(rejection())
      await expect(provider.onContextChange(context, { ...context, plan: 'b' })).resolves.toBeUndefined()
      expect(provider.status).toBe(ProviderStatus.STALE)

      await provider.onContextChange({ ...context, plan: 'b' }, context)
      expect(assignmentRequests()).toBe(3)
    })

    it('fetches for the same subject after a rejection with no fallback', async () => {
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      await persist(cached(1000))
      const provider = create({ refetchAfter: REFETCH_AFTER })
      fetch.mockResolvedValueOnce(rejection())
      await expect(provider.initialize({ targetingKey: 'user-2' })).rejects.toThrow(ASSIGNMENT_AUTHORIZATION_FAILED)

      await provider.onContextChange({ targetingKey: 'user-2' }, context)
      expect(assignmentRequests()).toBe(2)
    })
  })

  it('fetches when the persisted read does not finish in time', async () => {
    const provider = create({ refetchAfter: REFETCH_AFTER })
    jest.spyOn((provider as any).flagsCache, 'get').mockReturnValue(new Promise(() => undefined))
    const init = provider.initialize(context)
    await jest.advanceTimersByTimeAsync(99)
    expect(assignmentRequests()).toBe(0)
    await jest.advanceTimersByTimeAsync(1)
    expect(assignmentRequests()).toBe(1)
    await init

    expect(assignmentRequests()).toBe(1)
    expect(provider.status).toBe(ProviderStatus.READY)
  })

  it('discards a persisted read superseded by a newer context', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    const provider = create({ refetchAfter: REFETCH_AFTER, debugMode: true })
    let release!: (config: FlagsConfiguration | undefined) => void
    jest
      .spyOn((provider as any).flagsCache, 'get')
      .mockImplementationOnce(() => new Promise((resolve) => (release = resolve)))
      .mockResolvedValueOnce(undefined)
    const init = provider.initialize(context)
    const change = provider.onContextChange(context, { targetingKey: 'user-2' })
    release(cached(1000))
    await Promise.all([init, change])

    expect(assignmentRequests()).toBe(1)
    expect((provider as any).evaluationContext).toEqual({ targetingKey: 'user-2' })
    expect(debugRecords(log).filter((record) => record.event === 'cache.fresh_hit')).toHaveLength(0)
  })

  it('settles initialize when the provider closes during the persisted read', async () => {
    const provider = create({ refetchAfter: REFETCH_AFTER })
    jest.spyOn((provider as any).flagsCache, 'get').mockReturnValue(new Promise(() => undefined))
    const init = provider.initialize(context)
    await provider.onClose()

    await expect(init).resolves.toBeUndefined()
    expect(assignmentRequests()).toBe(0)
    expect(provider.status).toBe(ProviderStatus.NOT_READY)
  })

  it('fetches when stored flags reach expireAfter while the exposure cache loads', async () => {
    jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    const provider = create({ refetchAfter: REFETCH_AFTER, expireAfter: 10_015 })
    jest.spyOn((provider as any).flagsCache, 'get').mockResolvedValue(cached(10_000))
    jest
      .spyOn((provider as any).tracking, 'initialize')
      .mockReturnValue(new Promise<void>((resolve) => setTimeout(resolve, 20)))
    const init = provider.initialize(context)
    await jest.advanceTimersByTimeAsync(20)
    await init

    expect(assignmentRequests()).toBe(1)
    expect(provider.status).toBe(ProviderStatus.READY)
  })

  it('fetches when the clock is set back after the flags in memory reach refetchAfter', async () => {
    const provider = create({ refetchAfter: REFETCH_AFTER })
    await provider.initialize(context)
    jest.advanceTimersByTime(REFETCH_AFTER)
    jest.setSystemTime(START + 1000)

    await provider.onContextChange(context, context)
    expect(assignmentRequests()).toBe(2)
  })

  it('emits RECONCILING and then CONFIGURATION_CHANGED for a context change served from stored flags', async () => {
    await persist(cached(1000, { targetingKey: 'user-2' }), { targetingKey: 'user-2' })
    const provider = create({ refetchAfter: REFETCH_AFTER })
    await provider.initialize(context)
    const events: string[] = []
    for (const event of [
      ProviderEvents.Reconciling,
      ProviderEvents.ConfigurationChanged,
      ProviderEvents.Stale,
      ProviderEvents.Error,
      ProviderEvents.Ready,
    ])
      provider.events.addHandler(event, () => events.push(`${event}:${provider.status}`))
    await provider.onContextChange(context, { targetingKey: 'user-2' })
    jest.runOnlyPendingTimers()

    expect(assignmentRequests()).toBe(1)
    expect(events).toEqual([
      `${ProviderEvents.Reconciling}:${ProviderStatus.RECONCILING}`,
      `${ProviderEvents.ConfigurationChanged}:${ProviderStatus.READY}`,
    ])
  })

  it('reports a ready initialization for flags used without a request', async () => {
    await persist(cached(1000))
    const provider = create({ refetchAfter: REFETCH_AFTER })
    const init = provider.initialize(context)
    const add = jest.spyOn((provider as any).flagEvaluationTransport.batch, 'add')
    await init

    const reports = add.mock.calls.map(([event]: any) => event.payload)
    expect(reports).toEqual([
      expect.objectContaining({
        event_type: 'sdk_initialization',
        initialization: expect.objectContaining({
          outcome: 'ready',
          configuration: expect.objectContaining({ source: 'cache' }),
          milestones: { provider_ready: expect.any(Object) },
        }),
      }),
    ])
  })

  it('uses a young initialFlagsConfiguration without a request', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    const provider = create({ refetchAfter: REFETCH_AFTER, initialFlagsConfiguration: cached(1000), debugMode: true })
    await provider.initialize(context)

    expect(assignmentRequests()).toBe(0)
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(debugRecords(log).find((record) => record.event === 'cache.fresh_hit')?.details.source).toBe(
      'initial_configuration'
    )
  })

  it('reuses stored flags of any age when refetchAfter is Infinity, with a warning without age limits', async () => {
    const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    await persist(cached(365 * 24 * 60 * 60 * 1000))
    await create({ refetchAfter: Number.POSITIVE_INFINITY }).initialize(context)

    expect(assignmentRequests()).toBe(0)
    expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
      '`refetchAfter` is Infinity and neither `staleAfter` nor `expireAfter` sets a limit, so stored flags are never fetched again.',
    ])
  })

  it('does not warn about age limits that are not set', () => {
    const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    create({ refetchAfter: REFETCH_AFTER })

    expect(warn).not.toHaveBeenCalled()
  })
  it.each([
    [123, undefined],
    ['', undefined],
    [' padded', undefined],
    ['bad\u0001value', undefined],
    ['x'.repeat(129), undefined],
    ['2026-10-27T09:00:00.000Z', '2026-10-27T09:00:00.000Z'],
    ['x'.repeat(128), 'x'.repeat(128)],
  ])('measures cached createdAt %p without substitution', async (createdAt, expected) => {
    const observed = observeConfigurationLoads()
    const config = cached(1000)
    config.precomputed!.response = {
      data: { attributes: { ...config.precomputed!.response.data.attributes, createdAt } },
    } as any
    const read = jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockResolvedValue(config)
    const provider = create({ refetchAfter: REFETCH_AFTER, initialFlagsConfiguration: config })
    await provider.initialize(context)
    expect(observed.records()).toHaveLength(1)
    const [record] = observed.records()
    expect(record).toMatchObject({ source: 'cache', outcome: 'installed', trigger: 'initialization' })
    expect(record).not.toHaveProperty('fetch')
    if (expected !== undefined) expect(record.created_at).toBe(expected)
    else expect(record).not.toHaveProperty('created_at')
    expectLoadArithmetic(record)
    expect(read).not.toHaveBeenCalled()
  })

  it('records a shared cache miss once across proactive lookup and fallback', async () => {
    const observed = observeConfigurationLoads()
    const read = jest
      .spyOn(IndexedDBFlagsCache.prototype, 'get')
      .mockImplementation(async (_context, _policy, _debug, observe) => {
        observe?.({ status: 'miss', loadEndedAt: performance.now() })
        return undefined
      })
    fetch.mockRejectedValue(new TypeError('network unavailable'))
    const provider = create({ refetchAfter: REFETCH_AFTER })
    await expect(provider.initialize(context)).rejects.toThrow()
    expect(read).toHaveBeenCalledTimes(1)
    expect(observed.records().map((record) => record.failure?.code)).toEqual(['NETWORK_ERROR', 'CACHE_MISS'])
    observed.records().forEach(expectLoadArithmetic)
  })

  it.each(['failure', 'skip', 'invalid'] as const)(
    'distinguishes cache %s without inventing a miss',
    async (status) => {
      const observed = observeConfigurationLoads()
      jest
        .spyOn(IndexedDBFlagsCache.prototype, 'get')
        .mockImplementation(async (_context, _policy, _debug, observe) => {
          observe?.({ status, loadEndedAt: performance.now() })
          return undefined
        })
      const provider = create({ refetchAfter: REFETCH_AFTER })
      await provider.initialize(context)
      const failed = observed.records().filter((record) => record.outcome === 'failed')
      if (status === 'skip') expect(failed).toEqual([])
      else
        expect(failed[0].failure).toEqual({
          code: status === 'failure' ? 'CACHE_READ_FAILED' : 'PARSE_ERROR',
          phase: status === 'failure' ? 'load' : 'parse',
        })
    }
  )

  it.each(['network_wins', 'fallback'] as const)('accounts for overlapping cache/network work: %s', async (outcome) => {
    const observed = observeConfigurationLoads()
    const config = { ...cached(1000), assignmentAuthorized: false }
    jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockImplementation(
      (_context, _policy, _debug, observe) =>
        new Promise((resolve) =>
          setTimeout(() => {
            observe?.({ status: 'hit', loadEndedAt: performance.now() })
            resolve(config)
          }, 150)
        )
    )
    fetch.mockImplementation(
      () =>
        new Promise((resolve, reject) =>
          setTimeout(() => {
            if (outcome === 'fallback') reject(new TypeError('network unavailable'))
            else resolve(new Response(JSON.stringify(precomputedResponse)))
          }, 100)
        )
    )
    const provider = create({ refetchAfter: REFETCH_AFTER })
    const initializing = provider.initialize(context)
    await jest.advanceTimersByTimeAsync(200)
    await initializing
    const records = observed.records()
    expect(records.map(({ source, outcome }) => [source, outcome])).toEqual(
      outcome === 'fallback'
        ? [
            ['fetch', 'failed'],
            ['cache', 'installed'],
          ]
        : [['fetch', 'installed']]
    )
    const installed = records[records.length - 1]
    expect(installed.timings.load_ms).toBe(outcome === 'fallback' ? 150 : 100)
    expect(observed.observer.mock.calls[0][0].initializationLoad).toBe(installed)
    records.forEach(expectLoadArithmetic)
  })

  it('does not report policy-ineligible cache candidates', async () => {
    const observed = observeConfigurationLoads()
    jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockResolvedValue(cached(1000, { targetingKey: 'someone-else' }))
    const provider = create({ refetchAfter: REFETCH_AFTER })
    await provider.initialize(context)
    expect(observed.records().map(({ source }) => source)).toEqual(['fetch'])
  })
})
