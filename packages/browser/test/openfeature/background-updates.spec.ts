import { display, INTAKE_SITE_STAGING } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import { OpenFeature, ProviderEvents, ProviderStatus, StandardResolutionReasons } from '@openfeature/web-sdk'
import { IDBObjectStore } from 'fake-indexeddb'
import {
  ConfigurationLoadingPolicy,
  configurationFromString,
  DatadogProvider,
  type FlaggingInitConfiguration,
} from '../../src'
import { IndexedDBFlagsCache } from '../../src/cache/indexeddb-flags-cache'
import precomputedResponse from '../data/precomputed-v1.json'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
/** Replacing flags can clear the exposure cache, which takes several macrotasks. `flush` alone can miss a replacement. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

describe('background updates', () => {
  const context = { targetingKey: 'user-1', plan: 'pro' }
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const payload = (value: string, createdAtOffset = 0) => {
    const body = JSON.parse(JSON.stringify(precomputedResponse))
    body.data.attributes.flags['string-flag'].variationValue = value
    body.data.attributes.createdAt += createdAtOffset
    return JSON.stringify(body)
  }
  const stored = (value = 'red', ctx: object = context, fetchedAt = Date.now()): FlagsConfiguration =>
    configurationFromString(
      JSON.stringify({ version: 1, precomputed: { response: payload(value), context: ctx, fetchedAt } })
    )
  const response = (value: string, createdAtOffset = 1) =>
    new Response(payload(value, createdAtOffset), {
      status: 200,
      headers: { 'content-type': 'application/vnd.api+json' },
    })

  let providers: DatadogProvider[]
  let requests: Array<{ resolve: (value: Response) => void; reject: (reason: unknown) => void }>
  type BackgroundUpdates = ConfigurationLoadingPolicy['backgroundUpdates']
  /** `backgroundUpdates` is a shorthand for the same field of the policy. */
  type Options = Partial<FlaggingInitConfiguration> & { backgroundUpdates?: BackgroundUpdates }
  const create = (extra: Options = {}) => {
    const { backgroundUpdates, configurationLoadingPolicy, ...options }: Options = {
      backgroundUpdates: 'NEXT_LAUNCH',
      configurationLoadingPolicy: ConfigurationLoadingPolicy.create('CONFIGURATION'),
      ...extra,
    }
    const provider = new DatadogProvider({
      clientToken: 'background-updates',
      site: INTAKE_SITE_STAGING,
      trackExposures: false,
      enableFlagEvaluationTracking: false,
      enableRumFeatureFlagTracking: false,
      configurationLoadingPolicy: backgroundUpdates
        ? ConfigurationLoadingPolicy.create(configurationLoadingPolicy?.clientReadyOn, { backgroundUpdates })
        : configurationLoadingPolicy,
      flagConfigurationFetch: () => new Promise<Response>((resolve, reject) => requests.push({ resolve, reject })),
      ...options,
    })
    providers.push(provider)
    return provider
  }
  const value = (provider: DatadogProvider) =>
    provider.resolveStringEvaluation('string-flag', 'default', {}, logger).value
  const changes = (provider: DatadogProvider) => {
    const changed = jest.fn()
    provider.events.addHandler(ProviderEvents.ConfigurationChanged, changed)
    return changed
  }
  /** Starts a FETCH update, and answers its request when it is sent. */
  const update = async (provider: DatadogProvider, ctx: object, next: string, start = false) => {
    const sent = requests.length
    const done = start ? provider.initialize(ctx as never) : provider.onContextChange({}, ctx as never)
    await flush()
    requests[sent].resolve(response(next))
    await done
    await flush()
  }

  beforeEach(() => {
    providers = []
    requests = []
    jest.spyOn(display, 'warn').mockImplementation(() => {})
    jest.spyOn(display, 'info').mockImplementation(() => {})
  })

  afterEach(async () => {
    await OpenFeature.clearProviders()
    await Promise.all(providers.map((provider) => provider.onClose()))
    jest.useRealTimers()
    jest.restoreAllMocks()
    await DatadogProvider.clearAllCachedData()
  })

  describe.each([
    [undefined, 'IMMEDIATE'],
    [ConfigurationLoadingPolicy.DEFAULT, 'IMMEDIATE'],
    [ConfigurationLoadingPolicy.create('FETCH'), 'IMMEDIATE'],
    [ConfigurationLoadingPolicy.create('CONFIGURATION'), 'NEXT_LAUNCH'],
  ] as const)('with the loading policy %j', (configurationLoadingPolicy, expected) => {
    it(`defaults to ${expected}`, () => {
      const provider = create({ backgroundUpdates: undefined, configurationLoadingPolicy })
      expect(provider['configuration']?.backgroundUpdates).toBe(expected)
      expect(display.warn).not.toHaveBeenCalled()
    })

    it.each(['IMMEDIATE', 'NEXT_LAUNCH'] as const)('uses %s when it is set', (backgroundUpdates) => {
      const provider = create({ backgroundUpdates, configurationLoadingPolicy })
      expect(provider['configuration']?.backgroundUpdates).toBe(backgroundUpdates)
    })

    it(`warns and uses ${expected} for an unknown value`, () => {
      const provider = create({ backgroundUpdates: 'next' as BackgroundUpdates, configurationLoadingPolicy })
      expect(provider['configuration']?.backgroundUpdates).toBe(expected)
      expect(display.warn).toHaveBeenCalledWith(expect.stringContaining(`so ${expected} is used`))
    })
  })

  it('keeps stored flags by default with the CONFIGURATION loading policy', async () => {
    const provider = create({ backgroundUpdates: undefined, initialFlagsConfiguration: stored() })
    await provider.initialize(context)
    requests[0].resolve(response('blue'))
    await settle()
    expect(value(provider)).toBe('red')
  })

  it('applies each response by default without a loading policy', async () => {
    const provider = create({ backgroundUpdates: undefined, configurationLoadingPolicy: undefined })
    await update(provider, context, 'blue', true)
    await update(provider, { ...context }, 'green')
    expect(value(provider)).toBe('green')
  })

  it('replaces the flags in use with IMMEDIATE', async () => {
    const provider = create({ backgroundUpdates: 'IMMEDIATE', initialFlagsConfiguration: stored() })
    await provider.initialize(context)
    const changed = changes(provider)
    requests[0].resolve(response('blue'))
    await settle()
    expect(value(provider)).toBe('blue')
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('keeps the flags in use and stores the response', async () => {
    const provider = create({ initialFlagsConfiguration: stored() })
    const store = jest.spyOn(IndexedDBFlagsCache.prototype, 'set')
    const clearExposures = jest.spyOn(provider['exposureCache']!, 'clear')
    await OpenFeature.setProviderAndWait('keep', provider, context)
    const client = OpenFeature.getClient('keep')
    const changed = changes(provider)
    requests[0].resolve(response('blue'))
    await settle()
    expect(client.getStringValue('string-flag', 'default')).toBe('red')
    expect(client.providerStatus).toBe(ProviderStatus.READY)
    expect(changed).not.toHaveBeenCalled()
    expect(clearExposures).not.toHaveBeenCalled()
    const saved = store.mock.calls[0][0].precomputed?.response.data.attributes as { flags: Record<string, unknown> }
    expect(saved.flags['string-flag']).toMatchObject({ variationValue: 'blue' })
  })

  it('uses the stored response from IndexedDB in the next provider', async () => {
    const put = IDBObjectStore.prototype.put
    const persisted = new Promise<void>((resolve) => {
      jest.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore['put']>
      ) {
        const request = put.apply(this, args)
        if (String(args[1]).startsWith('v4-flags-config-'))
          request.transaction?.addEventListener('complete', () => resolve(), { once: true })
        return request
      })
    })
    const first = create({ initialFlagsConfiguration: stored() })
    await first.initialize(context)
    requests[0].resolve(response('blue'))
    await persisted
    await settle()
    expect(value(first)).toBe('red')

    const second = create()
    await second.initialize(context)
    expect(second['configurationSource']).toBe('indexeddb')
    expect(value(second)).toBe('blue')
  })

  it('applies the first response when no flags are in use', async () => {
    const provider = create()
    await update(provider, context, 'blue', true)
    expect(value(provider)).toBe('blue')
    expect(provider.status).toBe(ProviderStatus.READY)
  })

  it('applies the first FETCH response over initialFlagsConfiguration, then keeps it', async () => {
    const provider = create({
      configurationLoadingPolicy: ConfigurationLoadingPolicy.DEFAULT,
      initialFlagsConfiguration: stored(),
    })
    await update(provider, context, 'blue', true)
    expect(value(provider)).toBe('blue')
    const changed = changes(provider)
    await update(provider, { ...context }, 'green')
    expect(value(provider)).toBe('blue')
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(changed).not.toHaveBeenCalled()
  })

  it.each([
    ['targeting key', { ...context, targetingKey: 'user-2' }],
    ['attributes', { ...context, plan: 'basic' }],
  ])('applies the response at once after a change of %s', async (_name, nextContext) => {
    const provider = create({ initialFlagsConfiguration: stored() })
    await provider.initialize(context)
    await update(provider, nextContext, 'green')
    expect(value(provider)).toBe('green')
    expect(provider['evaluationContext']).toEqual(nextContext)
  })

  it('becomes STALE with the same flags after a failed refresh, and READY after a stored one', async () => {
    const provider = create({
      configurationLoadingPolicy: ConfigurationLoadingPolicy.DEFAULT,
    })
    await update(provider, context, 'blue', true)
    const failed = provider.onContextChange(context, context)
    await flush()
    requests[1].reject(new TypeError('Failed to fetch'))
    await failed
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(value(provider)).toBe('blue')
    await update(provider, context, 'green')
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(value(provider)).toBe('blue')
  })

  it('stays STALE when the flags in use are past staleAfter', async () => {
    const provider = create({
      initialFlagsConfiguration: stored('red', context, Date.now() - 60_000),
      staleAfter: 30_000,
    })
    await provider.initialize(context)
    requests[0].resolve(response('blue'))
    await settle()
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(provider.resolveStringEvaluation('string-flag', 'default', {}, logger)).toMatchObject({
      value: 'red',
      reason: StandardResolutionReasons.STALE,
    })
  })

  it('reports STALE to OpenFeature when an update keeps flags that became stale while it ran', async () => {
    const now = Date.now()
    jest.useFakeTimers({ now, doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] })
    const provider = create({
      configurationLoadingPolicy: ConfigurationLoadingPolicy.DEFAULT,
      staleAfter: 1000,
    })
    // This test does not need the persistent exposure cache, which would wait for the fake timers.
    jest.spyOn(provider['tracking'], 'initialize').mockResolvedValue(undefined)
    await update(provider, context, 'blue', true)
    const stale = jest.fn()
    provider.events.addHandler(ProviderEvents.Stale, stale)
    const done = provider.onContextChange(context, context)
    await flush()
    jest.advanceTimersByTime(2000)
    requests[1].resolve(response('green'))
    await done
    jest.advanceTimersByTime(0)
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(stale).toHaveBeenCalledTimes(1)
    expect(value(provider)).toBe('blue')
  })

  it('keeps the age limits of retained flags after close and a new initialize', async () => {
    const now = Date.now()
    jest.useFakeTimers({ now, doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] })
    const provider = create({ configurationLoadingPolicy: ConfigurationLoadingPolicy.DEFAULT, staleAfter: 1000 })
    jest.spyOn(provider['tracking'], 'initialize').mockResolvedValue(undefined)
    await update(provider, context, 'blue', true)
    await provider.onClose()
    await update(provider, context, 'green', true)
    expect(value(provider)).toBe('blue')
    expect(provider.status).toBe(ProviderStatus.READY)
    jest.advanceTimersByTime(1100)
    expect(provider.status).toBe(ProviderStatus.STALE)
  })

  it('applies the response when the flags in use expired', async () => {
    const now = Date.now()
    jest.useFakeTimers({ now, doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] })
    const provider = create({ initialFlagsConfiguration: stored('red', context, now), expireAfter: 1000 })
    jest.spyOn(provider['tracking'], 'initialize').mockResolvedValue(undefined)
    await provider.initialize(context)
    jest.advanceTimersByTime(500)
    requests[0].resolve(response('blue'))
    await flush()
    expect(value(provider)).toBe('red')
    // A stored response does not extend the age of the flags in use.
    jest.advanceTimersByTime(600)
    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(value(provider)).toBe('default')
    await update(provider, context, 'green')
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(value(provider)).toBe('green')
  })

  it('applies the response when an assignment token is added, then keeps it for a refreshed token', async () => {
    const provider = create({ initialFlagsConfiguration: stored() })
    await provider.initialize(context)
    await update(provider, { ...context, dd_assignment_token: 'token-1' }, 'blue')
    expect(value(provider)).toBe('blue')
    await update(provider, { ...context, dd_assignment_token: 'token-2' }, 'green')
    expect(value(provider)).toBe('blue')
    expect(provider.status).toBe(ProviderStatus.READY)
    await update(provider, context, 'yellow')
    expect(value(provider)).toBe('yellow')
  })

  it('applies the response after clearCachedData', async () => {
    const provider = create({ initialFlagsConfiguration: stored() })
    await provider.initialize(context)
    await provider.clearCachedData()
    await update(provider, context, 'green')
    expect(value(provider)).toBe('green')
  })

  it('starts a new request for an equivalent context after a stored response', async () => {
    const provider = create({ initialFlagsConfiguration: stored() })
    await provider.initialize(context)
    requests[0].resolve(response('blue'))
    await settle()
    await provider.onContextChange(context, { ...context })
    await flush()
    expect(requests).toHaveLength(2)
    expect(value(provider)).toBe('red')
  })

  const FETCH = { configurationLoadingPolicy: ConfigurationLoadingPolicy.DEFAULT }
  const createWithClock = (extra: Options) => {
    const now = Date.now()
    jest.useFakeTimers({ now, doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] })
    const provider = create({ ...FETCH, ...extra })
    jest.spyOn(provider['tracking'], 'initialize').mockResolvedValue(undefined)
    // An IndexedDB read would wait for the fake timers.
    jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockResolvedValue(undefined)
    return { provider, now }
  }

  it('applies the response when the flags expired by the device clock before the timer ran', async () => {
    const { provider, now } = createWithClock({ expireAfter: 1000 })
    await update(provider, context, 'blue', true)
    jest.setSystemTime(now + 2000)
    await update(provider, context, 'green')
    // Installed by the update, not later by the evaluation.
    expect(provider['deferred']).toBeUndefined()
    expect(value(provider)).toBe('green')
  })

  it('applies the response after close when the flags expired and the clock was set back', async () => {
    const { provider, now } = createWithClock({ expireAfter: 1000 })
    await update(provider, context, 'blue', true)
    await provider.onClose()
    jest.advanceTimersByTime(2000)
    jest.setSystemTime(now)
    await update(provider, context, 'green', true)
    expect(value(provider)).toBe('green')
  })

  it('applies the response after an evaluation found expired flags and the clock was set back', async () => {
    const { provider, now } = createWithClock({ expireAfter: 1000 })
    await update(provider, context, 'blue', true)
    jest.setSystemTime(now + 2000)
    expect(value(provider)).toBe('default')
    jest.setSystemTime(now)
    await update(provider, context, 'green')
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(value(provider)).toBe('green')
  })

  it('becomes STALE when kept flags passed staleAfter before the timer ran', async () => {
    const { provider, now } = createWithClock({ staleAfter: 1000 })
    await update(provider, context, 'blue', true)
    jest.setSystemTime(now + 2000)
    await update(provider, context, 'green')
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(provider['staleReached']).toBe(true)
    expect(value(provider)).toBe('blue')
  })

  it('stays STALE when the clock is set back after staleAfter', async () => {
    const { provider, now } = createWithClock({ staleAfter: 1000 })
    await update(provider, context, 'blue', true)
    jest.advanceTimersByTime(1100)
    expect(provider.status).toBe(ProviderStatus.STALE)
    jest.setSystemTime(now)
    await update(provider, context, 'green')
    expect(provider.status).toBe(ProviderStatus.STALE)
  })

  it('does not use same-subject fallback after a refreshed token was stored', async () => {
    const provider = create({ initialFlagsConfiguration: stored() })
    await provider.initialize(context)
    await flush()
    await update(provider, { ...context, dd_assignment_token: 'token-1' }, 'blue')
    await update(provider, { ...context, dd_assignment_token: 'token-2' }, 'green')
    expect(value(provider)).toBe('blue')
    const failed = expect(provider.onContextChange(context, { ...context, plan: 'basic' })).rejects.toThrow()
    await flush()
    requests[requests.length - 1].reject(new TypeError('Failed to fetch'))
    await failed
    expect(provider.status).toBe(ProviderStatus.ERROR)
  })

  it('does not complete a newer update when a superseded response is stored', async () => {
    const other = { ...context, targetingKey: 'user-2' }
    const provider = create(FETCH)
    await update(provider, context, 'blue', true)
    const newer: Promise<void>[] = []
    jest.spyOn(provider['flagsCache']!, 'set').mockImplementationOnce(() => {
      newer.push(provider.onContextChange(context, other))
    })
    const older = provider.onContextChange(context, { ...context })
    await flush()
    requests[1].resolve(response('green'))
    await settle()
    expect(provider.status).toBe(ProviderStatus.RECONCILING)
    newer.push(provider.onContextChange(context, { ...other }))
    await flush()
    expect(requests).toHaveLength(3)
    requests[2].resolve(response('yellow'))
    await Promise.all([older, ...newer])
    expect(value(provider)).toBe('yellow')
  })

  it('reports a ready initialization when a new initialize keeps the flags', async () => {
    const provider = create(FETCH)
    await update(provider, context, 'blue', true)
    await provider.onClose()
    const started = provider.initialize(context)
    const settled = jest.spyOn(provider['lifecycleTelemetry']!, 'settle')
    await flush()
    requests[1].resolve(response('green'))
    await started
    expect(value(provider)).toBe('blue')
    expect(settled).toHaveBeenCalledWith('ready')
  })
  const unauthorized = () =>
    new Response(JSON.stringify({ errors: [{ code: 'ASSIGNMENT_AUTHORIZATION_FAILED' }] }), { status: 401 })
  const fail = async (provider: DatadogProvider, ctx: object, answer: Response | Error) => {
    const sent = requests.length
    const done = provider.onContextChange({}, ctx as never).catch(() => {})
    await flush()
    if (answer instanceof Response) requests[sent].resolve(answer)
    else requests[sent].reject(answer)
    await done
    await flush()
  }
  const contextless = () => {
    const config = stored('generic')
    delete (config.precomputed as { context?: unknown }).context
    return config
  }

  it('applies the response over initial flags that have no context', async () => {
    const provider = create({ initialFlagsConfiguration: contextless() })
    await provider.initialize(context)
    expect(value(provider)).toBe('generic')
    requests[0].resolve(response('blue'))
    await settle()
    expect(value(provider)).toBe('blue')
    const other = create({ ...FETCH, initialFlagsConfiguration: contextless() })
    const start = other.initialize(context)
    await flush()
    requests[1].reject(new TypeError('Failed to fetch'))
    await start
    await update(other, { targetingKey: 'user-2' }, 'green')
    expect(value(other)).toBe('green')
    expect(other['evaluationContext']).toEqual({ targetingKey: 'user-2' })
  })

  it('applies the response for a valid token after a rejected one', async () => {
    const provider = create(FETCH)
    await update(provider, context, 'blue', true)
    await fail(provider, { ...context, dd_assignment_token: 'bad' }, unauthorized())
    expect(value(provider)).toBe('blue')
    await update(provider, { ...context, dd_assignment_token: 'good' }, 'green')
    expect(value(provider)).toBe('green')
  })

  it('applies the response over stored flags that may come from a token download of an earlier version', async () => {
    jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockResolvedValue(stored())
    const provider = create(FETCH)
    const start = provider.initialize(context)
    await flush()
    requests[0].reject(new TypeError('Failed to fetch'))
    await start
    expect(value(provider)).toBe('red')
    await update(provider, context, 'blue')
    expect(value(provider)).toBe('blue')
  })

  it('applies a token response over stored flags of an earlier version', async () => {
    const { provider } = createWithClock({})
    jest.mocked(IndexedDBFlagsCache.prototype.get).mockResolvedValue(stored('red'))
    const started = provider.initialize(context)
    await flush()
    requests[0].reject(new TypeError('Failed to fetch'))
    await started
    expect(value(provider)).toBe('red')
    await update(provider, { ...context, dd_assignment_token: 'token' }, 'blue')
    expect(value(provider)).toBe('blue')
  })

  it('counts refetchAfter from the stored response', async () => {
    const { provider } = createWithClock({ refetchAfter: 1000, staleAfter: 1500 })
    await update(provider, context, 'blue', true)
    jest.advanceTimersByTime(1600)
    await update(provider, context, 'green')
    expect(requests).toHaveLength(2)
    jest.advanceTimersByTime(900)
    await provider.onContextChange(context, { ...context })
    expect(requests).toHaveLength(2)
    expect(value(provider)).toBe('blue')
    expect(provider.status).toBe(ProviderStatus.STALE)
    jest.advanceTimersByTime(200)
    await update(provider, context, 'yellow')
    expect(requests).toHaveLength(3)
  })

  it('reuses the stored response age after a rejection and an accepted request without a token', async () => {
    const { provider } = createWithClock({ refetchAfter: 1000 })
    await update(provider, context, 'blue', true)
    jest.advanceTimersByTime(1100)
    await fail(provider, context, unauthorized())
    await update(provider, context, 'green')
    expect(value(provider)).toBe('blue')
    await provider.onContextChange(context, { ...context })
    expect(requests).toHaveLength(3)
  })

  describe('when the flags in use expire after a stored response', () => {
    const start = async (extra: Options = {}) => {
      const created = createWithClock({ expireAfter: 1000, ...extra })
      await update(created.provider, context, 'blue', true)
      jest.advanceTimersByTime(600)
      await update(created.provider, context, 'green')
      expect(value(created.provider)).toBe('blue')
      const events: string[] = []
      for (const event of [
        ProviderEvents.ConfigurationChanged,
        ProviderEvents.Ready,
        ProviderEvents.Stale,
        ProviderEvents.Error,
      ] as const)
        created.provider.events.addHandler(event, () => void events.push(event))
      return { ...created, events }
    }

    it('uses the stored flags at once, until they expire too', async () => {
      const { provider, events } = await start()
      jest.advanceTimersByTime(500)
      expect(events).toEqual([ProviderEvents.ConfigurationChanged])
      expect(provider.status).toBe(ProviderStatus.READY)
      expect(value(provider)).toBe('green')
      expect(requests).toHaveLength(2)
      jest.advanceTimersByTime(600)
      expect(provider.status).toBe(ProviderStatus.ERROR)
      expect(value(provider)).toBe('default')
    })

    it('uses the stored flags in the evaluation that finds the expiry', async () => {
      const { provider, now } = await start()
      jest.setSystemTime(now + 1100)
      expect(value(provider)).toBe('green')
    })

    it('does not extend the stored flags when the clock is set back', async () => {
      const { provider, now } = await start()
      jest.setSystemTime(now)
      jest.advanceTimersByTime(500)
      expect(value(provider)).toBe('green')
      jest.advanceTimersByTime(600)
      expect(value(provider)).toBe('default')
    })

    it('does not use stored flags that expired before the timer ran', async () => {
      const { provider, now } = await start()
      jest.setSystemTime(now + 5000)
      expect(value(provider)).toBe('default')
      expect(provider.status).toBe(ProviderStatus.ERROR)
    })

    it('stays STALE after a later failed refresh', async () => {
      const { provider, events } = await start()
      await fail(provider, context, new TypeError('Failed to fetch'))
      jest.advanceTimersByTime(500)
      expect(value(provider)).toBe('green')
      expect(provider.status).toBe(ProviderStatus.STALE)
      expect(events).not.toContain(ProviderEvents.Error)
    })

    it('returns from STALE to READY when the stored flags are younger than staleAfter', async () => {
      const { provider, events } = await start({ staleAfter: 700 })
      jest.advanceTimersByTime(200)
      expect(provider.status).toBe(ProviderStatus.STALE)
      jest.advanceTimersByTime(300)
      expect(provider.status).toBe(ProviderStatus.READY)
      expect(events).toEqual([ProviderEvents.Stale, ProviderEvents.ConfigurationChanged, ProviderEvents.Ready])
      jest.advanceTimersByTime(300)
      expect(provider.status).toBe(ProviderStatus.STALE)
      expect(value(provider)).toBe('green')
    })

    it('uses the stored flags when a new initialize fails after close', async () => {
      const { provider } = await start()
      await provider.onClose()
      jest.advanceTimersByTime(500)
      const started = provider.initialize(context)
      await flush()
      requests[2].reject(new TypeError('Failed to fetch'))
      await started
      expect(value(provider)).toBe('green')
      expect(provider.status).toBe(ProviderStatus.STALE)
    })

    it.each(['succeeds', 'fails'])(
      'uses the stored flags when they expire during a request that %s',
      async (result) => {
        const { provider, events } = await start()
        const refresh = provider.onContextChange({}, context)
        await flush()
        jest.advanceTimersByTime(500)
        expect(value(provider)).toBe('green')
        expect(events).toEqual([ProviderEvents.ConfigurationChanged])
        if (result === 'succeeds') requests[2].resolve(response('yellow'))
        else requests[2].reject(new TypeError('Failed to fetch'))
        await refresh
        await flush()
        expect(value(provider)).toBe('green')
        expect(provider.status).toBe(result === 'succeeds' ? ProviderStatus.READY : ProviderStatus.STALE)
        expect(events).not.toContain(ProviderEvents.Error)
      }
    )

    it('uses the stored flags when a request fails after the expiry and before the timer ran', async () => {
      const { provider, now, events } = await start()
      const refresh = provider.onContextChange({}, context)
      await flush()
      jest.setSystemTime(now + 1100)
      requests[2].reject(new TypeError('Failed to fetch'))
      await refresh
      expect(value(provider)).toBe('green')
      expect(provider.status).toBe(ProviderStatus.STALE)
      expect(events).not.toContain(ProviderEvents.Error)
    })

    it('applies the response for a new user when the stored flags take over during its request', async () => {
      const { provider } = await start()
      const change = provider.onContextChange(context, { targetingKey: 'user-2' })
      await flush()
      jest.advanceTimersByTime(500)
      requests[2].resolve(response('yellow'))
      await change
      expect(value(provider)).toBe('yellow')
      expect(provider.status).toBe(ProviderStatus.READY)
    })

    it('requests the stored flags again after an assignment token was rejected', async () => {
      const { provider } = await start({ refetchAfter: 550 })
      await fail(provider, { ...context, dd_assignment_token: 'bad' }, unauthorized())
      jest.advanceTimersByTime(500)
      expect(value(provider)).toBe('green')
      const sent = requests.length
      await update(provider, context, 'yellow')
      expect(requests).toHaveLength(sent + 1)
    })

    it('stays READY when a reuse of the stored flags followed a failed refresh', async () => {
      const { provider } = await start({ refetchAfter: 550 })
      await fail(provider, { ...context, dd_assignment_token: 'token' }, new TypeError('Failed to fetch'))
      expect(provider.status).toBe(ProviderStatus.STALE)
      const sent = requests.length
      await provider.onContextChange({}, context)
      expect(requests).toHaveLength(sent)
      expect(provider.status).toBe(ProviderStatus.READY)
      jest.advanceTimersByTime(500)
      expect(value(provider)).toBe('green')
      expect(provider.status).toBe(ProviderStatus.READY)
    })

    it.each([
      ['clears', 2, 1],
      ['does not clear', 1, 0],
    ])('%s exposure deduplication when createdAt moves to %d', async (_name, createdAtOffset, calls) => {
      const { provider } = createWithClock({ expireAfter: 1000 })
      const clear = jest.spyOn(provider['exposureCache']!, 'clear')
      await update(provider, context, 'blue', true)
      jest.advanceTimersByTime(600)
      const refresh = provider.onContextChange({}, context)
      await flush()
      requests[1].resolve(response('green', createdAtOffset))
      await refresh
      expect(clear).not.toHaveBeenCalled()
      jest.advanceTimersByTime(500)
      expect(value(provider)).toBe('green')
      expect(clear).toHaveBeenCalledTimes(calls)
    })

    it.each(['setContext', 'clearCachedData'])('emits no Ready when a change handler calls %s', async (call) => {
      const { provider, events } = await start({ staleAfter: 700 })
      jest.advanceTimersByTime(200)
      expect(provider.status).toBe(ProviderStatus.STALE)
      let handled = false
      provider.events.addHandler(ProviderEvents.ConfigurationChanged, () => {
        if (handled) return
        handled = true
        if (call === 'setContext') void provider.onContextChange(context, { targetingKey: 'user-2' }).catch(() => {})
        else void provider.clearCachedData()
      })
      jest.advanceTimersByTime(300)
      expect(handled).toBe(true)
      expect(events).toContain(ProviderEvents.ConfigurationChanged)
      expect(events).not.toContain(ProviderEvents.Ready)
    })

    it('does not use the stored flags of a previous user', async () => {
      const { provider, now } = await start({
        configurationLoadingPolicy: ConfigurationLoadingPolicy.create('CONFIGURATION'),
      })
      // The flags of user-2 expire at 800 ms, before the stored flags of user-1.
      const other = { targetingKey: 'user-2' }
      const cached = Object.assign(stored('yellow', other, now - 200), { assignmentAuthorized: false })
      jest.mocked(IndexedDBFlagsCache.prototype.get).mockResolvedValue(cached)
      await provider.onContextChange(context, other)
      expect(value(provider)).toBe('yellow')
      jest.advanceTimersByTime(300)
      expect(value(provider)).toBe('default')
      expect(provider.status).toBe(ProviderStatus.ERROR)
    })

    it('does not use the stored flags after clearCachedData', async () => {
      const { provider } = await start()
      // The IndexedDB part does not complete with fake timers. The flags in memory are removed synchronously.
      void provider.clearCachedData()
      jest.advanceTimersByTime(500)
      await fail(provider, context, new TypeError('Failed to fetch'))
      expect(value(provider)).toBe('default')
    })
  })

  it('stores a deferred response when the context changes at once', async () => {
    const first = create(FETCH)
    await update(first, context, 'red', true)
    await settle()
    await update(first, { ...context }, 'blue')
    await update(first, { targetingKey: 'user-2' }, 'green')
    await settle()
    const next = create()
    await next.initialize(context)
    expect(next['configurationSource']).toBe('indexeddb')
    expect(value(next)).toBe('blue')
  })

  it('keeps flags loaded from IndexedDB, and each launch or return starts from the newest response', async () => {
    const saved = async (expected: string) => {
      for (let i = 0; i < 20; i++) {
        const config = await new IndexedDBFlagsCache('background-updates').get(context)
        const attributes = config?.precomputed?.response.data.attributes as
          { flags: Record<string, { variationValue?: unknown }> } | undefined
        if (attributes?.flags['string-flag'].variationValue === expected) return
        await settle()
      }
      throw new Error(`${expected} was not stored`)
    }
    const first = create()
    await update(first, context, 'blue', true)
    await saved('blue')
    await first.onClose()

    const second = create()
    await second.initialize(context)
    expect(second['configurationSource']).toBe('indexeddb')
    expect(value(second)).toBe('blue')
    const changed = changes(second)
    requests[1].resolve(response('green', 2))
    await saved('green')
    await settle()
    expect(value(second)).toBe('blue')
    expect(second.status).toBe(ProviderStatus.READY)
    expect(changed).not.toHaveBeenCalled()

    const other = { ...context, targetingKey: 'user-2' }
    await update(second, other, 'yellow')
    expect(value(second)).toBe('yellow')
    await second.onContextChange(other, context)
    expect(second['configurationSource']).toBe('indexeddb')
    expect(value(second)).toBe('green')
    requests[3].resolve(response('purple', 3))
    await saved('purple')
    await settle()
    expect(value(second)).toBe('green')

    const third = create()
    await third.initialize(context)
    expect(value(third)).toBe('purple')
  })

  it.each([
    ['without a token', false],
    ['with a token', true],
  ])('keeps fallback flags that were downloaded %s until the authorization changes', async (_name, authorized) => {
    jest
      .spyOn(IndexedDBFlagsCache.prototype, 'get')
      .mockResolvedValue(Object.assign(stored(), { assignmentAuthorized: authorized }))
    const withToken = (token: string) => ({ ...context, dd_assignment_token: token })
    const provider = create(FETCH)
    const start = provider.initialize(authorized ? withToken('token-1') : context)
    await flush()
    requests[0].reject(new TypeError('Failed to fetch'))
    await start
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(value(provider)).toBe('red')
    await update(provider, authorized ? withToken('token-2') : context, 'blue')
    expect(value(provider)).toBe('red')
    expect(provider.status).toBe(ProviderStatus.READY)
    await update(provider, authorized ? context : withToken('token-1'), 'green')
    expect(value(provider)).toBe('green')
  })

  it.each([
    ['an evaluation', 'IMMEDIATE'],
    ['an evaluation', 'NEXT_LAUNCH'],
    ['close', 'IMMEDIATE'],
    ['close', 'NEXT_LAUNCH'],
  ] as const)(
    'CONFIGURATION replaces flags that expired before %s when the clock is set back, with %s',
    async (how, backgroundUpdates) => {
      const { provider, now } = createWithClock({
        configurationLoadingPolicy: ConfigurationLoadingPolicy.create('CONFIGURATION'),
        backgroundUpdates,
        expireAfter: 1000,
      })
      await update(provider, context, 'blue', true)
      if (how === 'close') {
        await provider.onClose()
        jest.advanceTimersByTime(2000)
      } else {
        jest.setSystemTime(now + 2000)
        expect(value(provider)).toBe('default')
      }
      jest.setSystemTime(now)
      await update(provider, context, 'green', how === 'close')
      await flush()
      expect(value(provider)).toBe('green')
    }
  )

  it('applies the response when context equality is not provable', async () => {
    const provider = create(FETCH)
    const ctx = (n: number) => ({ targetingKey: 'user-1', page: new URL(`https://example.test/${n}`) })
    await update(provider, ctx(1), 'blue', true)
    await update(provider, ctx(2), 'green')
    await settle()
    expect(value(provider)).toBe('green')
  })

  it('names the value in use when the value is unknown and signing is required', () => {
    const provider = create({
      backgroundUpdates: 'next' as BackgroundUpdates,
      experimentalResponseSigning: { mode: 'required' },
    })
    expect(provider['configuration']?.backgroundUpdates).toBe('IMMEDIATE')
    expect(display.warn).toHaveBeenCalledWith(expect.stringContaining('so IMMEDIATE is used'))
    expect(display.warn).not.toHaveBeenCalledWith(expect.stringContaining('so NEXT_LAUNCH is used'))
  })
})
