import { INTAKE_SITE_STAGING } from '@datadog/browser-core'
import { type ExposureEvent, type FlagsConfiguration, getMD5Hash } from '@datadog/flagging-core'
import type { TimeStamp } from '@datadog/js-core/time'
import { ErrorCode, OpenFeature, ProviderEvents, ProviderStatus } from '@openfeature/web-sdk'
import { IDBFactory } from 'fake-indexeddb'
import { clearStoredEntries } from '../../src/cache/clear-cached-data'
import { flagsCacheKeyMatcher, IndexedDBFlagsCache } from '../../src/cache/indexeddb-flags-cache'
import { withStore } from '../../src/cache/indexeddb-store'
import type { FlaggingInitConfiguration } from '../../src/domain/configuration'
import { DatadogProvider } from '../../src/openfeature/provider'
import { withRetry } from '../../src/transport/fetch'
import { nextWrite } from '../cache/indexeddb-test-helpers'
import precomputedResponse from '../data/precomputed-v1.json'

const options: FlaggingInitConfiguration = {
  clientToken: 'token-a',
  applicationId: 'xxx',
  env: 'test',
  site: INTAKE_SITE_STAGING,
  enableExposureLogging: false,
  enableFlagEvaluationTracking: false,
  enableRumFeatureFlagTracking: false,
}
const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
const exposure: ExposureEvent = {
  subject: { id: 'user-1', attributes: {} },
  flag: { key: 'boolean-flag' },
  allocation: { key: 'allocation' },
  variant: { key: 'true' },
}

function config(targetingKey: string): FlagsConfiguration {
  return {
    precomputed: {
      response: precomputedResponse as never,
      context: { targetingKey },
      fetchedAt: Date.now() as TimeStamp,
    },
  } as FlagsConfiguration
}

const keys = async () => ((await withStore('readonly', (store) => store.getAllKeys())) as string[]).sort()
const put = (key: string, value: unknown) => withStore('readwrite', (store) => store.put(value, key))
const read = (key: string) => withStore('readonly', (store) => store.get(key))
const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 50))
const deferFetch = () => {
  let respond!: () => void
  global.fetch = jest.fn().mockImplementation(
    () =>
      new Promise((resolve) => {
        respond = () =>
          resolve({
            ok: true,
            headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
            text: async () => JSON.stringify(precomputedResponse),
          })
      })
  )
  return () => respond()
}

describe('DatadogProvider.clearCachedData', () => {
  let originalFetch: typeof global.fetch

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    global.fetch = jest.fn().mockImplementation(async () => ({
      ok: true,
      headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
      text: async () => JSON.stringify(precomputedResponse),
    }))
  })

  afterEach(() => jest.restoreAllMocks())

  it('deletes the stored flags of every context of the client token and keeps other tokens', async () => {
    const provider = new DatadogProvider(options)
    await provider.initialize({ targetingKey: 'user-1' })
    await provider.onContextChange({ targetingKey: 'user-1' }, { targetingKey: 'user-2' })
    await flushAsync()
    // Older key versions, opt-out policies and flag selections of the same token.
    const tokenPrefix = (await keys()).find((key) => key.startsWith('v4-'))!.slice('v4-'.length, -32)
    await put(`${tokenPrefix}0123456789abcdef0123456789abcdef`, config('legacy'))
    await put(`v2-${tokenPrefix}0123456789abcdef0123456789abcdef`, config('v2'))
    await put(`v3-immediate:0:0-${tokenPrefix}0123456789abcdef0123456789abcdef`, config('v3'))
    new IndexedDBFlagsCache(options.clientToken, { tags: ['web'] } as never).set(config('selected'), {
      targetingKey: 'user-3',
    })
    new IndexedDBFlagsCache('token-b').set(config('other'), { targetingKey: 'user-1' })
    await flushAsync()
    expect((await keys()).filter((key) => key.includes(tokenPrefix))).toHaveLength(6)

    await provider.clearCachedData()

    const remaining = await keys()
    expect(remaining.filter((key) => key.includes(tokenPrefix))).toEqual([])
    expect(remaining.filter((key) => key.includes('flags-config-'))).toHaveLength(1)
    expect(await new IndexedDBFlagsCache('token-b').get({ targetingKey: 'user-1' })).toBeDefined()
    await provider.onClose()
  })

  it('clears the exposure cache in memory and in storage', async () => {
    const provider = new DatadogProvider(options)
    await provider.initialize({ targetingKey: 'user-1' })
    const cache = (
      provider as unknown as { exposureCache: { set(e: ExposureEvent): void; has(e: ExposureEvent): boolean } }
    ).exposureCache
    const written = nextWrite()
    cache.set(exposure)
    await written
    const exposureKey = (await keys()).find((key) => key.startsWith('assignments-'))!
    expect((await read(exposureKey)).entries).toHaveLength(1)

    await provider.clearCachedData()

    expect(cache.has(exposure)).toBe(false)
    expect(await read(exposureKey)).toEqual({ generation: 1, entries: [] })
    await provider.onClose()
  })

  it('removes the flags from memory until the next context update', async () => {
    const provider = new DatadogProvider(options)
    await provider.initialize({ targetingKey: 'user-1' })
    expect(provider.resolveBooleanEvaluation('boolean-flag', false, {}, logger).value).toBe(true)
    const changed = jest.fn()
    provider.events.addHandler(ProviderEvents.ConfigurationChanged, changed)

    await provider.clearCachedData()

    expect(provider.status).toBe(ProviderStatus.NOT_READY)
    expect(changed).toHaveBeenCalledTimes(1)
    const details = provider.resolveBooleanEvaluation('boolean-flag', false, {}, logger)
    expect(details.value).toBe(false)
    expect(details.errorCode).toBe(ErrorCode.PROVIDER_NOT_READY)

    await provider.onContextChange({}, { targetingKey: 'user-2' })
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(provider.resolveBooleanEvaluation('boolean-flag', false, {}, logger).value).toBe(true)
    await provider.onClose()
  })

  it('does not install or store the response of a context update in progress', async () => {
    const provider = new DatadogProvider(options)
    await provider.initialize({ targetingKey: 'user-1' })
    await provider.clearCachedData()
    let respond!: () => void
    global.fetch = jest.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          respond = () =>
            resolve({
              ok: true,
              headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
              text: async () => JSON.stringify(precomputedResponse),
            })
        })
    )
    const update = provider.onContextChange({ targetingKey: 'user-1' }, { targetingKey: 'user-2' })
    await flushAsync()

    await provider.clearCachedData()
    respond()
    await update
    await flushAsync()

    expect(provider.status).toBe(ProviderStatus.NOT_READY)
    expect(provider.resolveBooleanEvaluation('boolean-flag', false, {}, logger).errorCode).toBe(
      ErrorCode.PROVIDER_NOT_READY
    )
    expect((await keys()).filter((key) => key.includes('flags-config-'))).toEqual([])
    await provider.onClose()
  })

  it('stops a context update that started from READY', async () => {
    const provider = new DatadogProvider(options)
    await provider.initialize({ targetingKey: 'user-1' })
    await flushAsync()
    const respond = deferFetch()
    const update = provider.onContextChange({ targetingKey: 'user-1' }, { targetingKey: 'user-2' })
    expect(provider.status).toBe(ProviderStatus.RECONCILING)
    await flushAsync()

    await provider.clearCachedData()
    respond()
    await update
    await flushAsync()

    expect(provider.status).toBe(ProviderStatus.NOT_READY)
    expect(provider.resolveBooleanEvaluation('boolean-flag', false, {}, logger).errorCode).toBe(
      ErrorCode.PROVIDER_NOT_READY
    )
    expect((await keys()).filter((key) => key.includes('flags-config-'))).toEqual([])
    await provider.onClose()
  })

  it('returns PROVIDER_NOT_READY after it stops a token-bearing context update', async () => {
    const token = `eyJhbGciOiJQUzI1NiJ9.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 3600 }))}.signature`
    const success = () => new Response(JSON.stringify(precomputedResponse), { status: 200 })
    let respond!: () => void
    const fetchMock = jest.fn().mockImplementation(success)
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: withRetry(fetchMock, 2) })
    await provider.initialize({ targetingKey: 'user-1' })
    fetchMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          respond = () => resolve(success())
        })
    )
    const update = provider.onContextChange({}, { targetingKey: 'user-2', dd_assignment_token: token })
    await flushAsync()

    await provider.clearCachedData()
    respond()
    await update

    expect(provider.resolveBooleanEvaluation('boolean-flag', false, {}, logger).errorCode).toBe(
      ErrorCode.PROVIDER_NOT_READY
    )
    await provider.onClose()
  })

  it('ends an expired episode', async () => {
    const provider = new DatadogProvider({ ...options, expireAfter: 60_000 })
    await provider.initialize({ targetingKey: 'user-1' })
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 60_001)
    expect(provider.resolveBooleanEvaluation('boolean-flag', false, {}, logger).errorCode).toBe(ErrorCode.GENERAL)

    await provider.clearCachedData()

    expect(provider.resolveBooleanEvaluation('boolean-flag', false, {}, logger).errorCode).toBe(
      ErrorCode.PROVIDER_NOT_READY
    )
    clock.mockRestore()
    await provider.onContextChange({}, { targetingKey: 'user-2' })
    expect(provider.status).toBe(ProviderStatus.READY)
    await provider.onClose()
  })

  it('through OpenFeature, evaluations return defaults while the client status does not change', async () => {
    const provider = new DatadogProvider(options)
    await OpenFeature.setProviderAndWait(provider, { targetingKey: 'user-1' })
    const client = OpenFeature.getClient()

    await provider.clearCachedData()

    expect(client.getBooleanDetails('boolean-flag', false)).toEqual(
      expect.objectContaining({ value: false, errorCode: ErrorCode.PROVIDER_NOT_READY })
    )
    // OpenFeature has no event that returns a provider to NOT_READY.
    expect(client.providerStatus).toBe(ProviderStatus.READY)
    await OpenFeature.setContext({ targetingKey: 'user-2' })
    expect(client.getBooleanValue('boolean-flag', false)).toBe(true)
    await OpenFeature.clearProviders()
  })

  it('removes the flags from memory when IndexedDB is not available', async () => {
    const provider = new DatadogProvider(options)
    await provider.initialize({ targetingKey: 'user-1' })
    const indexedDB = globalThis.indexedDB
    // biome-ignore lint/performance/noDelete: the property must be absent, as in browsers without IndexedDB.
    delete (globalThis as { indexedDB?: IDBFactory }).indexedDB
    try {
      await expect(provider.clearCachedData()).resolves.toBeUndefined()
      await expect(DatadogProvider.clearAllCachedData()).resolves.toBeUndefined()
    } finally {
      globalThis.indexedDB = indexedDB
    }
    expect(provider.resolveBooleanEvaluation('boolean-flag', false, {}, logger).value).toBe(false)
    await provider.onClose()
  })

  it('does not reject when IndexedDB fails', async () => {
    const provider = new DatadogProvider(options)
    await provider.initialize({ targetingKey: 'user-1' })
    jest.spyOn(globalThis.indexedDB, 'open').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError')
    })

    await expect(provider.clearCachedData()).resolves.toBeUndefined()
    await expect(DatadogProvider.clearAllCachedData()).resolves.toBeUndefined()

    expect(provider.status).toBe(ProviderStatus.NOT_READY)
    expect(provider.resolveBooleanEvaluation('boolean-flag', false, {}, logger).value).toBe(false)
    await provider.onClose()
  })
})

describe('DatadogProvider.clearAllCachedData', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
  })

  it('deletes the flags of all client tokens without a provider instance', async () => {
    new IndexedDBFlagsCache('token-a').set(config('a'), { targetingKey: 'user-1' })
    new IndexedDBFlagsCache('token-b').set(config('b'), { targetingKey: 'user-2' })
    await put('assignments-dd-of-browser-scope', { generation: 3, entries: [['key', 'value']] })
    await flushAsync()

    await DatadogProvider.clearAllCachedData()

    expect(await keys()).toEqual(['assignments-dd-of-browser-scope'])
    // The generation moves forward, so that open tabs do not write their old exposures back.
    expect(await read('assignments-dd-of-browser-scope')).toEqual({ generation: 4, entries: [] })
  })
})

describe('flagsCacheKeyMatcher', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
  })

  it('selects the signed-context entries of the signing namespace', async () => {
    const namespace = `response-signing-v1-${getMD5Hash('scope')}`
    const otherNamespace = `response-signing-v1-${getMD5Hash('other')}`
    const contextHash = '0'.repeat(64)
    // The key shapes of IndexedDBFlagsCache.scopedKey, for each version, opt-out policy and flag selection.
    await put(`${namespace}-v4-${contextHash}`, config('a'))
    await put(`${namespace}-v3-immediate:0:0-${contextHash}-sel-${getMD5Hash('selection')}`, config('a'))
    await put(`${namespace}-v2-${contextHash}`, config('a'))
    await put(`${otherNamespace}-v4-${contextHash}`, config('b'))

    await clearStoredEntries(flagsCacheKeyMatcher('token-a', namespace))

    const remaining = await keys()
    expect(remaining).toHaveLength(1)
    expect(remaining[0].startsWith(`${otherNamespace}-`)).toBe(true)
  })
})
