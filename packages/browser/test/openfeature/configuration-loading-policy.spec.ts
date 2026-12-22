import { display, INTAKE_SITE_STAGING } from '@datadog/browser-core'
import {
  ConfigurationLoadingPolicy as CoreConfigurationLoadingPolicy,
  type FlagsConfiguration,
} from '@datadog/flagging-core'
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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

describe('configuration loading policy', () => {
  const context = { targetingKey: 'user-1', plan: 'pro' }
  const options: FlaggingInitConfiguration = {
    clientToken: 'test-token',
    site: INTAKE_SITE_STAGING,
    trackExposures: false,
    enableFlagEvaluationTracking: false,
    enableRumFeatureFlagTracking: false,
    // These tests cover the replacement of cached flags in the same page. background-updates.spec.ts covers the default.
    configurationLoadingPolicy: ConfigurationLoadingPolicy.create('CONFIGURATION', { backgroundUpdates: 'IMMEDIATE' }),
  }
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const configuration = (ctx = context, value = 'red', fetchedAt = Date.now()): FlagsConfiguration => {
    const response = JSON.parse(JSON.stringify(precomputedResponse))
    response.data.attributes.flags['string-flag'].variationValue = value
    return configurationFromString(
      JSON.stringify({
        version: 1,
        precomputed: { response: JSON.stringify(response), context: ctx, fetchedAt },
      })
    )
  }
  const response = (value = 'blue') => {
    const payload = JSON.parse(JSON.stringify(precomputedResponse))
    payload.data.attributes.flags['string-flag'].variationValue = value
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/vnd.api+json' },
    })
  }
  let providers: DatadogProvider[]
  let network: ReturnType<typeof deferred<Response>>
  let fetch: jest.Mock
  const create = (extra: Partial<FlaggingInitConfiguration> = {}) => {
    const provider = new DatadogProvider({
      ...options,
      flagConfigurationFetch: fetch,
      ...extra,
    })
    providers.push(provider)
    return provider
  }
  const evaluate = (provider: DatadogProvider) => provider.resolveStringEvaluation('string-flag', 'default', {}, logger)

  beforeEach(() => {
    providers = []
    network = deferred<Response>()
    fetch = jest.fn(() => network.promise)
    jest.spyOn(display, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    await OpenFeature.clearProviders()
    await Promise.all(providers.map((provider) => provider.onClose()))
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('exports the same shared policy and defaults to FETCH', () => {
    expect(ConfigurationLoadingPolicy).toBe(CoreConfigurationLoadingPolicy)
    expect(create({ configurationLoadingPolicy: undefined })['configuration']?.configurationLoadingPolicy).toBe(
      ConfigurationLoadingPolicy.DEFAULT
    )
  })

  it.each(['FETCH', 'CONFIGURATION'] as const)('retains the %s policy in configuration management', (clientReadyOn) => {
    const policy = ConfigurationLoadingPolicy.create(clientReadyOn)
    expect(create({ configurationLoadingPolicy: policy })['configuration']?.configurationLoadingPolicy).toEqual(policy)
  })

  it('warns and uses FETCH for an unknown clientReadyOn value', () => {
    const policy = { clientReadyOn: 'configuration' } as unknown as ConfigurationLoadingPolicy
    const resolved = create({ configurationLoadingPolicy: policy })['configuration']?.configurationLoadingPolicy
    expect(resolved).toBe(ConfigurationLoadingPolicy.DEFAULT)
    expect(display.warn).toHaveBeenCalledWith(expect.stringContaining('configurationLoadingPolicy.clientReadyOn'))
  })

  it('stores a frozen copy of a supplied policy', () => {
    const policy: { clientReadyOn: 'CONFIGURATION' | 'FETCH' } = { clientReadyOn: 'CONFIGURATION' }
    const provider = create({ configurationLoadingPolicy: policy })
    policy.clientReadyOn = 'FETCH'
    const resolved = provider['configuration']?.configurationLoadingPolicy
    expect(resolved?.clientReadyOn).toBe('CONFIGURATION')
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(Object.isFrozen(policy)).toBe(false)
  })

  it('does not reset exposure deduplication when a fetch replaces this startup cache load', async () => {
    const cached = configuration()
    jest
      .spyOn(IndexedDBFlagsCache.prototype, 'get')
      .mockResolvedValue(Object.assign(cached, { assignmentAuthorized: false }))
    const provider = create()
    const clear = jest.spyOn(provider['exposureCache']!, 'clear')
    const set = jest.spyOn(provider['exposureCache']!, 'set')
    await OpenFeature.setProviderAndWait('startup-exposures', provider, context)
    const client = OpenFeature.getClient('startup-exposures')
    client.getStringValue('string-flag', 'default')
    client.getStringValue('string-flag', 'default')
    expect(set).toHaveBeenCalledTimes(1)
    const payload = JSON.parse(JSON.stringify(precomputedResponse))
    payload.data.attributes.createdAt += 1
    const refreshed = new Promise<void>((resolve) =>
      provider.events.addHandler(ProviderEvents.ConfigurationChanged, () => resolve())
    )
    network.resolve(
      new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/vnd.api+json' } })
    )
    await refreshed
    expect(provider['configurationSource']).toBe('network')
    client.getStringValue('string-flag', 'default')
    client.getStringValue('string-flag', 'default')
    expect(clear).not.toHaveBeenCalled()
    expect(set).toHaveBeenCalledTimes(1)
  })

  it('still resets exposure deduplication on a later update to a changed configuration', async () => {
    const cached = configuration()
    jest
      .spyOn(IndexedDBFlagsCache.prototype, 'get')
      .mockResolvedValue(Object.assign(cached, { assignmentAuthorized: false }))
    const provider = create()
    const clear = jest.spyOn(provider['exposureCache']!, 'clear')
    await provider.initialize(context)
    network.resolve(response())
    await flush()
    const payload = JSON.parse(JSON.stringify(precomputedResponse))
    payload.data.attributes.createdAt += 1
    fetch.mockResolvedValueOnce(
      new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/vnd.api+json' } })
    )
    await provider.onContextChange(context, context)
    await flush()
    expect(clear).toHaveBeenCalledTimes(1)
  })

  it('does not reset exposures twice when a context switch loads a changed cached configuration', async () => {
    const nextContext = { ...context, targetingKey: 'user-2' }
    const cached = configuration(nextContext)
    const payload = JSON.parse(JSON.stringify(precomputedResponse))
    payload.data.attributes.createdAt += 1
    cached.precomputed!.response.data.attributes.createdAt = payload.data.attributes.createdAt
    jest
      .spyOn(IndexedDBFlagsCache.prototype, 'get')
      .mockResolvedValue(Object.assign(cached, { assignmentAuthorized: false }))
    const provider = create({ initialFlagsConfiguration: configuration() })
    await provider.initialize(context)
    network.resolve(response())
    await flush()
    const clear = jest.spyOn(provider['exposureCache']!, 'clear')
    const update = deferred<Response>()
    fetch.mockReturnValueOnce(update.promise)
    await provider.onContextChange(context, nextContext)
    expect(clear).toHaveBeenCalledTimes(1)
    const refreshed = new Promise<void>((resolve) =>
      provider.events.addHandler(ProviderEvents.ConfigurationChanged, () => resolve())
    )
    update.resolve(
      new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/vnd.api+json' } })
    )
    await refreshed
    expect(provider['configurationSource']).toBe('network')
    expect(clear).toHaveBeenCalledTimes(1)
  })

  it('installs a refetchAfter hit once during initialisation and later context changes', async () => {
    const provider = create({ initialFlagsConfiguration: configuration(), refetchAfter: 60_000 })
    const changed = jest.fn()
    provider.events.addHandler(ProviderEvents.ConfigurationChanged, changed)
    await provider.initialize(context)
    await flush()
    expect(fetch).not.toHaveBeenCalled()
    expect(changed).toHaveBeenCalledTimes(1)
    await provider.onContextChange(context, context)
    await flush()
    expect(fetch).not.toHaveBeenCalled()
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('keeps the default fetch wait and existing failed-fetch recovery', async () => {
    const provider = create({
      configurationLoadingPolicy: undefined,
      initialFlagsConfiguration: configuration(),
    })
    const completed = jest.fn()
    const ready = provider.initialize(context).then(completed)
    await flush()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(completed).not.toHaveBeenCalled()
    network.reject(new TypeError('Failed to fetch'))
    await ready
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(evaluate(provider).value).toBe('red')
  })

  it('makes the normal OpenFeature client ready from cache, then applies the fetch without a second ready event', async () => {
    const provider = create({ initialFlagsConfiguration: configuration() })
    const client = OpenFeature.getClient('configuration-loading')
    const readyHandler = jest.fn()
    client.addHandler(ProviderEvents.Ready, readyHandler)
    await OpenFeature.setProviderAndWait('configuration-loading', provider, context)
    expect(client.getStringValue('string-flag', 'default')).toBe('red')
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(evaluate(provider).reason).not.toBe(StandardResolutionReasons.STALE)
    expect(fetch).toHaveBeenCalledTimes(1)
    network.resolve(response())
    await flush()
    expect(client.getStringValue('string-flag', 'default')).toBe('blue')
    expect(readyHandler).toHaveBeenCalledTimes(1)
  })

  it('waits for the fetch when a persisted entry has no assignment-token marker', async () => {
    // Entries from earlier versions have no marker and may hold flags downloaded with an assignment token.
    jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockResolvedValue(configuration())
    const provider = create()
    const completed = jest.fn()
    const ready = provider.initialize(context).then(completed)
    // Opening the exposure cache takes several macrotasks; an admitted entry would complete in that time.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(completed).not.toHaveBeenCalled()
    network.resolve(response())
    await ready
    expect(provider['configurationSource']).toBe('network')
    expect(evaluate(provider).value).toBe('blue')
  })

  it('uses a matching persisted configuration while the request is pending', async () => {
    const cached = configuration()
    jest
      .spyOn(IndexedDBFlagsCache.prototype, 'get')
      .mockResolvedValue(Object.assign(cached, { assignmentAuthorized: false }))
    const provider = create()
    await provider.initialize(context)
    expect(provider['configurationSource']).toBe('indexeddb')
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(evaluate(provider).value).toBe('red')
  })

  it('loads a committed IndexedDB snapshot through the actual cache implementation', async () => {
    const persisted = deferred<void>()
    const put = IDBObjectStore.prototype.put
    const write = jest.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore['put']>
    ) {
      const request = put.apply(this, args)
      if (String(args[1]).startsWith('v4-flags-config-')) {
        request.transaction?.addEventListener('complete', () => persisted.resolve(), { once: true })
        write.mockRestore()
      }
      return request
    })
    new IndexedDBFlagsCache(options.clientToken).set(
      Object.assign(configuration(), { assignmentAuthorized: false }),
      context
    )
    await persisted.promise
    const provider = create()
    await provider.initialize(context)
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(evaluate(provider).value).toBe('red')
    expect(provider['configurationSource']).toBe('indexeddb')
  })

  it.each([
    ['cache miss', undefined],
    ['different targeting key', configuration({ ...context, targetingKey: 'other' })],
    ['different attributes', configuration({ ...context, plan: 'basic' })],
    ['malformed configuration', { precomputedError: 'invalid' }],
    ['expired configuration', configuration(context, 'red', Date.now() - 60_000)],
  ])('waits for the fetch after %s', async (_description, cached) => {
    const provider = create({
      initialFlagsConfiguration: cached as FlagsConfiguration | undefined,
      expireAfter: 30_000,
    })
    const completed = jest.fn()
    const ready = provider.initialize(context).then(completed)
    await flush()
    expect(completed).not.toHaveBeenCalled()
    network.resolve(response())
    await ready
    expect(evaluate(provider).value).toBe('blue')
    expect(provider['evaluationContext']).toEqual(context)
  })

  it('does not let a slow or failed cache read delay a successful fetch', async () => {
    const read = deferred<FlagsConfiguration | undefined>()
    jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockReturnValue(read.promise)
    const provider = create()
    const ready = provider.initialize(context)
    network.resolve(response())
    await ready
    read.reject(new Error('Storage unavailable'))
    await flush()
    expect(evaluate(provider).value).toBe('blue')
    expect(provider.status).toBe(ProviderStatus.READY)
  })

  it('does not install a late disk result over a fetched configuration', async () => {
    const read = deferred<FlagsConfiguration | undefined>()
    jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockReturnValue(read.promise)
    const provider = create()
    const ready = provider.initialize(context)
    network.resolve(response())
    await ready
    read.resolve(Object.assign(configuration(), { assignmentAuthorized: false }))
    await flush()
    expect(evaluate(provider).value).toBe('blue')
    expect(provider['configurationSource']).toBe('network')
  })

  it('keeps staleAfter separate and reports recovery when the background fetch installs fresh flags', async () => {
    const provider = create({
      initialFlagsConfiguration: configuration(context, 'red', Date.now() - 60_000),
      staleAfter: 30_000,
    })
    const client = OpenFeature.getClient('age-recovery')
    await OpenFeature.setProviderAndWait('age-recovery', provider, context)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(client.getStringDetails('string-flag', 'default').reason).toBe(StandardResolutionReasons.STALE)
    const recovered = jest.fn()
    client.addHandler(ProviderEvents.Ready, recovered)
    network.resolve(response())
    await flush()
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(client.getStringValue('string-flag', 'default')).toBe('blue')
    expect(recovered).toHaveBeenCalledTimes(1)
  })

  it('observes background fetch failure and retains the existing fallback semantics', async () => {
    const provider = create({ initialFlagsConfiguration: configuration() })
    await provider.initialize(context)
    network.reject(new TypeError('Failed to fetch'))
    await flush()
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(evaluate(provider).value).toBe('red')
    expect(evaluate(provider).reason).not.toBe(StandardResolutionReasons.STALE)
  })

  it('does not complete a new context change using the old context configuration', async () => {
    const provider = create({ initialFlagsConfiguration: configuration() })
    await provider.initialize(context)
    const nextNetwork = deferred<Response>()
    fetch.mockReturnValue(nextNetwork.promise)
    const nextContext = { ...context, targetingKey: 'user-2' }
    const completed = jest.fn()
    const change = provider.onContextChange(context, nextContext).then(completed)
    await flush()
    expect(completed).not.toHaveBeenCalled()
    expect(provider['evaluationContext']).toEqual(context)
    nextNetwork.resolve(response('green'))
    await change
    network.resolve(response('obsolete'))
    await flush()
    expect(provider['evaluationContext']).toEqual(nextContext)
    expect(evaluate(provider).value).toBe('green')
  })

  it('completes a context change from a matching cache entry through OpenFeature', async () => {
    const provider = create({ initialFlagsConfiguration: configuration() })
    const domain = 'cached-context-switch'
    await OpenFeature.setProviderAndWait(domain, provider, context)
    const nextContext = { ...context, targetingKey: 'user-2' }
    jest
      .spyOn(IndexedDBFlagsCache.prototype, 'get')
      .mockResolvedValue(Object.assign(configuration(nextContext, 'green'), { assignmentAuthorized: false }))
    const nextNetwork = deferred<Response>()
    fetch.mockReturnValue(nextNetwork.promise)
    await OpenFeature.setContext(domain, nextContext)
    expect(OpenFeature.getClient(domain).getStringValue('string-flag', 'default')).toBe('green')
    expect(provider['evaluationContext']).toEqual(nextContext)
  })

  it('waits for exposure-cache reconciliation before exposing cache-backed readiness', async () => {
    const provider = create({ initialFlagsConfiguration: configuration() })
    const cacheReady = deferred<void>()
    jest.spyOn(provider['tracking'], 'initialize').mockReturnValue(cacheReady.promise)
    const completed = jest.fn()
    const ready = provider.initialize(context).then(completed)
    await flush()
    expect(completed).not.toHaveBeenCalled()
    cacheReady.resolve()
    await ready
    expect(provider.status).toBe(ProviderStatus.READY)
  })

  it.each(['clear', 'close'] as const)('does not restore a pending disk result after %s', async (action) => {
    const read = deferred<FlagsConfiguration | undefined>()
    jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockReturnValue(read.promise)
    const provider = create()
    const ready = provider.initialize(context)
    if (action === 'clear') await provider.clearCachedData()
    else await provider.onClose()
    read.resolve(Object.assign(configuration(), { assignmentAuthorized: false }))
    network.resolve(response())
    await ready
    await flush()
    expect(provider.status).toBe(ProviderStatus.NOT_READY)
    if (action === 'clear') expect(evaluate(provider).value).toBe('default')
  })

  it('starts a new fetch for the same context after clearing a cache-ready operation', async () => {
    const provider = create({ initialFlagsConfiguration: configuration() })
    await provider.initialize(context)
    await provider.clearCachedData()
    const replacement = deferred<Response>()
    fetch.mockReturnValue(replacement.promise)
    const ready = provider.onContextChange(context, context)
    await flush()
    expect(fetch).toHaveBeenCalledTimes(2)
    replacement.resolve(response('green'))
    await ready
    expect(evaluate(provider).value).toBe('green')
  })

  it('joins a pending refresh for an equivalent context after cache-backed readiness', async () => {
    const provider = create({ initialFlagsConfiguration: configuration() })
    await provider.initialize(context)
    await provider.onContextChange(context, { ...context })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(evaluate(provider).value).toBe('red')
  })

  it('does not admit a cache candidate that expires during exposure-cache reconciliation', async () => {
    const now = Date.now()
    jest.useFakeTimers({ now })
    const provider = create({ initialFlagsConfiguration: configuration(context, 'red', now), expireAfter: 1000 })
    const cacheReady = deferred<void>()
    jest.spyOn(provider['tracking'], 'initialize').mockReturnValue(cacheReady.promise)
    const completed = jest.fn()
    const ready = provider.initialize(context).then(completed)
    await flush()
    jest.setSystemTime(now + 2000)
    cacheReady.resolve()
    await flush()
    expect(completed).not.toHaveBeenCalled()
    // The same request also aged past the limit; neither source may reset its age.
    const rejected = expect(ready).rejects.toThrow('expireAfter')
    network.resolve(response())
    await rejected
    fetch.mockResolvedValue(response())
    await provider.onContextChange(context, context)
    expect(evaluate(provider).value).toBe('blue')
  })

  it('preserves refetchAfter request suppression with either readiness choice', async () => {
    for (const clientReadyOn of ['FETCH', 'CONFIGURATION'] as const) {
      const provider = create({
        initialFlagsConfiguration: configuration(),
        refetchAfter: 60_000,
        configurationLoadingPolicy: ConfigurationLoadingPolicy.create(clientReadyOn, {
          backgroundUpdates: 'IMMEDIATE',
        }),
      })
      await provider.initialize(context)
      expect(provider.status).toBe(ProviderStatus.READY)
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps token-bearing requests on the fetch/recovery path', async () => {
    const provider = create({ initialFlagsConfiguration: configuration() })
    const completed = jest.fn()
    const ready = provider.initialize({ ...context, dd_assignment_token: 'assignment-token' }).then(completed)
    await flush()
    expect(completed).not.toHaveBeenCalled()
    network.resolve(response())
    await ready
    expect(provider.status).toBe(ProviderStatus.READY)
  })
})
