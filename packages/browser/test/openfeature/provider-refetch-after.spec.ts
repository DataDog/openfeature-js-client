import { display, INTAKE_SITE_STAGING } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import type { TimeStamp } from '@datadog/js-core/time'
import { ProviderEvents, ProviderStatus, StandardResolutionReasons } from '@openfeature/web-sdk'
import { IDBFactory } from 'fake-indexeddb'
import { IndexedDBFlagsCache } from '../../src/cache/indexeddb-flags-cache'
import type { FlaggingInitConfiguration } from '../../src/domain/configuration'
import { DatadogProvider } from '../../src/openfeature/provider'
import precomputedResponse from '../data/precomputed-v1.json'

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
  /** Writes flags to the persisted cache with real timers, as fake-indexeddb schedules on them. */
  const persist = async (config: FlagsConfiguration, cachedContext = context) => {
    jest.useRealTimers()
    await new IndexedDBFlagsCache(options.clientToken).set(config, cachedContext)
    jest.useFakeTimers({ now: START })
  }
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
    await persist(cached(1000))
    const provider = create({ refetchAfter: REFETCH_AFTER })
    await provider.initialize(context)

    expect(assignmentRequests()).toBe(0)
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(evaluate(provider)).toEqual(expect.objectContaining({ value: 'red' }))
    expect(evaluate(provider).reason).not.toBe(StandardResolutionReasons.STALE)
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

    const records = log.mock.calls.map(([line]) => JSON.parse(String(line).slice('[Datadog Feature Flags] '.length)))
    expect(records.find((record) => record.event === 'cache.fresh_hit')?.details).toMatchObject({
      source: 'indexeddb',
      ageMs: 1000,
      refetchAfterMs: REFETCH_AFTER,
      action: 'skip_request',
    })
  })
})
