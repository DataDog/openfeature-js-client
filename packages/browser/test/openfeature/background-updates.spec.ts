import { display, INTAKE_SITE_STAGING } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import { OpenFeature, ProviderEvents, ProviderStatus, StandardResolutionReasons } from '@openfeature/web-sdk'
import { IDBObjectStore } from 'fake-indexeddb'
import {
  type BackgroundUpdates,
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
  const response = (value: string) =>
    new Response(payload(value, 1), { status: 200, headers: { 'content-type': 'application/vnd.api+json' } })

  let providers: DatadogProvider[]
  let requests: Array<{ resolve: (value: Response) => void; reject: (reason: unknown) => void }>
  const create = (extra: Partial<FlaggingInitConfiguration> = {}) => {
    const provider = new DatadogProvider({
      clientToken: 'background-updates',
      site: INTAKE_SITE_STAGING,
      trackExposures: false,
      enableFlagEvaluationTracking: false,
      enableRumFeatureFlagTracking: false,
      configurationLoadingPolicy: ConfigurationLoadingPolicy.create('CONFIGURATION'),
      backgroundUpdates: 'applyOnNextLaunch',
      flagConfigurationFetch: () => new Promise<Response>((resolve, reject) => requests.push({ resolve, reject })),
      ...extra,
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

  it.each(['FETCH', 'CONFIGURATION'] as const)('defaults to applyImmediately with %s', (clientReadyOn) => {
    const provider = create({
      backgroundUpdates: undefined,
      configurationLoadingPolicy: ConfigurationLoadingPolicy.create(clientReadyOn),
    })
    expect(provider['configuration']?.backgroundUpdates).toBe('applyImmediately')
    expect(display.warn).not.toHaveBeenCalled()
  })

  it('warns and uses applyImmediately for an unknown value', () => {
    const provider = create({ backgroundUpdates: 'nextLaunch' as BackgroundUpdates })
    expect(provider['configuration']?.backgroundUpdates).toBe('applyImmediately')
    expect(display.warn).toHaveBeenCalledWith(expect.stringContaining('backgroundUpdates'))
  })

  it('replaces the flags in use with applyImmediately', async () => {
    const provider = create({ backgroundUpdates: 'applyImmediately', initialFlagsConfiguration: stored() })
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
})
