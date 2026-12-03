import { INTAKE_SITE_STAGING } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import type { TimeStamp } from '@datadog/js-core/time'
import { ErrorCode, ProviderEvents, ProviderStatus, StandardResolutionReasons } from '@openfeature/web-sdk'
import { IDBFactory } from 'fake-indexeddb'
import { IndexedDBFlagsCache } from '../../src/cache/indexeddb-flags-cache'
import type { FlaggingInitConfiguration } from '../../src/domain/configuration'
import { DatadogProvider } from '../../src/openfeature/provider'
import precomputedResponse from '../data/precomputed-v1.json'

const START = 1_800_000_000_000
const LIMIT = 60_000
const STALE_AGE_MESSAGE = 'The flags are older than maxStaleAge'

describe('DatadogProvider maxStaleAge', () => {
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

  const succeed = () => {
    global.fetch = jest.fn().mockImplementation(async () => ({
      ok: true,
      headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
      text: async () => JSON.stringify(precomputedResponse),
    }))
  }
  const fail = () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('Network error'))
  }
  const create = (extra: Partial<FlaggingInitConfiguration> = {}) => {
    const provider = new DatadogProvider({ ...options, ...extra })
    providers.push(provider)
    return provider
  }
  const cached = (age: number): FlagsConfiguration => ({
    precomputed: { response: precomputedResponse as any, context, fetchedAt: (START - age) as TimeStamp },
  })
  const evaluate = (provider: DatadogProvider) => provider.resolveStringEvaluation('string-flag', 'default', {}, logger)
  const expectDefault = (provider: DatadogProvider) =>
    expect(evaluate(provider)).toEqual(
      expect.objectContaining({
        value: 'default',
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.GENERAL,
        errorMessage: STALE_AGE_MESSAGE,
      })
    )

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
    succeed()
  })

  afterEach(async () => {
    await Promise.all(providers.map((provider) => provider.onClose()))
    jest.useRealTimers()
  })

  it('has no limit by default', async () => {
    const provider = create()
    await provider.initialize(context)

    jest.advanceTimersByTime(365 * 24 * 60 * 60 * 1000)

    expect(provider.status).toBe(ProviderStatus.READY)
    expect(evaluate(provider).value).toBe('red')
  })

  it('changes to ERROR and returns defaults when network flags are older than the limit', async () => {
    const provider = create({ maxStaleAge: LIMIT })
    const onError = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, onError)
    await provider.initialize(context)

    jest.advanceTimersByTime(LIMIT - 1)
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(evaluate(provider).value).toBe('red')

    jest.advanceTimersByTime(1)
    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: STALE_AGE_MESSAGE }))
    expectDefault(provider)
    expectDefault(provider)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('detects the limit on evaluation when the timer has not run', async () => {
    const provider = create({ maxStaleAge: LIMIT })
    const onError = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, onError)
    await provider.initialize(context)

    jest.setSystemTime(START + LIMIT)

    expectDefault(provider)
    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('restores READY after a new successful response', async () => {
    const provider = create({ maxStaleAge: LIMIT })
    const onReady = jest.fn()
    provider.events.addHandler(ProviderEvents.Ready, onReady)
    await provider.initialize(context)
    jest.advanceTimersByTime(LIMIT)
    expect(provider.status).toBe(ProviderStatus.ERROR)

    await provider.onContextChange(context, { ...context, plan: 'pro' })

    expect(provider.status).toBe(ProviderStatus.READY)
    expect(onReady).toHaveBeenCalledTimes(1)
    expect(evaluate(provider).value).toBe('red')
    jest.advanceTimersByTime(LIMIT - 1)
    expect(provider.status).toBe(ProviderStatus.READY)
    jest.advanceTimersByTime(1)
    expect(provider.status).toBe(ProviderStatus.ERROR)
  })

  it('returns defaults for retained flags past the limit after a failed refresh', async () => {
    const provider = create({ maxStaleAge: LIMIT })
    await provider.initialize(context)
    fail()
    await provider.onContextChange(context, context)
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(evaluate(provider).value).toBe('red')

    jest.advanceTimersByTime(LIMIT)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expectDefault(provider)
  })

  it('counts initial flags from their stored fetch time and waits only for the rest of the limit', async () => {
    fail()
    const provider = create({ maxStaleAge: LIMIT, initialFlagsConfiguration: cached(LIMIT - 1000) })
    await provider.initialize(context)
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(evaluate(provider).value).toBe('red')

    jest.advanceTimersByTime(999)
    expect(provider.status).toBe(ProviderStatus.STALE)

    jest.advanceTimersByTime(1)
    expect(provider.status).toBe(ProviderStatus.ERROR)
    expectDefault(provider)
  })

  it('counts persisted flags from their stored fetch time', async () => {
    jest.useRealTimers()
    new IndexedDBFlagsCache(options.clientToken).set(cached(LIMIT - 1000), context)
    await new Promise((resolve) => setTimeout(resolve, 50))
    jest.useFakeTimers({ now: START })
    fail()
    const provider = create({ maxStaleAge: LIMIT })
    await provider.initialize(context)
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(evaluate(provider).value).toBe('red')

    jest.advanceTimersByTime(1000)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expectDefault(provider)
  })

  it('does not install cached flags that are already older than the limit', async () => {
    fail()
    const provider = create({ maxStaleAge: LIMIT, initialFlagsConfiguration: cached(LIMIT) })
    const onError = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, onError)

    await expect(provider.initialize(context)).rejects.toThrow(STALE_AGE_MESSAGE)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: STALE_AGE_MESSAGE }))
    expectDefault(provider)
  })

  it('does not let a stored fetch time in the future extend the limit', async () => {
    fail()
    const provider = create({ maxStaleAge: LIMIT, initialFlagsConfiguration: cached(-10 * LIMIT) })
    await provider.initialize(context)

    jest.advanceTimersByTime(LIMIT)

    expect(provider.status).toBe(ProviderStatus.ERROR)
  })

  it('treats a negative value as 0', async () => {
    const provider = create({ maxStaleAge: -1 })

    await expect(provider.initialize(context)).rejects.toThrow(STALE_AGE_MESSAGE)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(evaluate(provider).value).toBe('default')
  })

  it('stops the timer on close', async () => {
    const provider = create({ maxStaleAge: LIMIT })
    const onError = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, onError)
    await provider.initialize(context)

    await provider.onClose()
    jest.advanceTimersByTime(LIMIT)

    expect(onError).not.toHaveBeenCalled()
    expect(provider.status).toBe(ProviderStatus.NOT_READY)
  })
})
