import { INTAKE_SITE_STAGING } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import type { TimeStamp } from '@datadog/js-core/time'
import { ErrorCode, OpenFeature, ProviderEvents, ProviderStatus, StandardResolutionReasons } from '@openfeature/web-sdk'
import { IDBFactory } from 'fake-indexeddb'
import { IndexedDBFlagsCache } from '../../src/cache/indexeddb-flags-cache'
import { ASSIGNMENT_AUTHORIZATION_FAILED } from '../../src/domain/assignment-token'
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

  describe('after the limit retires the flags, a failed refresh', () => {
    const retire = async () => {
      const provider = create({ maxStaleAge: LIMIT })
      const onError = jest.fn()
      provider.events.addHandler(ProviderEvents.Error, onError)
      await provider.initialize(context)
      jest.advanceTimersByTime(LIMIT)
      expect(onError).toHaveBeenCalledTimes(1)
      return { provider, onError }
    }

    it('keeps the max-stale-age error for the same context', async () => {
      const { provider, onError } = await retire()
      fail()

      await expect(provider.onContextChange(context, context)).rejects.toThrow(STALE_AGE_MESSAGE)

      expect(onError).toHaveBeenCalledTimes(1)
      expectDefault(provider)
    })

    it('reports a typed authorization rejection as itself', async () => {
      const { provider, onError } = await retire()
      global.fetch = jest
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ errors: [{ code: ASSIGNMENT_AUTHORIZATION_FAILED }] }), { status: 401 })
        )

      await expect(provider.onContextChange(context, context)).rejects.toThrow(ASSIGNMENT_AUTHORIZATION_FAILED)

      expect(onError).toHaveBeenCalledTimes(2)
      expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: ASSIGNMENT_AUTHORIZATION_FAILED }))
      expect(provider.status).toBe(ProviderStatus.ERROR)
      expectDefault(provider)
    })

    it('reports its own error for a different context', async () => {
      const { provider, onError } = await retire()
      fail()

      await expect(provider.onContextChange(context, { targetingKey: 'user-2' })).rejects.toThrow('Network error')

      expect(onError).toHaveBeenCalledTimes(2)
      expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'Network error' }))
      expect(provider.status).toBe(ProviderStatus.ERROR)
    })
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

  it('does not cache a response that is already past the limit', async () => {
    const set = jest.spyOn(IndexedDBFlagsCache.prototype, 'set')
    await expect(create({ maxStaleAge: 0 }).initialize(context)).rejects.toThrow(STALE_AGE_MESSAGE)
    expect(set).not.toHaveBeenCalled()

    await create({ maxStaleAge: LIMIT }).initialize(context)
    expect(set).toHaveBeenCalledTimes(1)
    set.mockRestore()
  })

  it.each([-1, Number.NEGATIVE_INFINITY, Number.NaN])('treats %p as 0', async (maxStaleAge) => {
    const provider = create({ maxStaleAge })

    await expect(provider.initialize(context)).rejects.toThrow(STALE_AGE_MESSAGE)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(evaluate(provider).value).toBe('default')
  })

  it.each(['60000', Number.POSITIVE_INFINITY])('treats %p as no limit', async (maxStaleAge) => {
    const provider = create({ maxStaleAge: maxStaleAge as number })
    await provider.initialize(context)

    jest.advanceTimersByTime(10 * LIMIT)

    expect(provider.status).toBe(ProviderStatus.READY)
    expect(evaluate(provider).value).toBe('red')
  })

  it('does not act on the timer after close', async () => {
    const provider = create({ maxStaleAge: LIMIT })
    await provider.initialize(context)
    await provider.onClose()
    jest.advanceTimersByTime(LIMIT)
    const onReady = jest.fn()
    provider.events.addHandler(ProviderEvents.Ready, onReady)

    await provider.initialize(context)

    expect(onReady).not.toHaveBeenCalled()
    expect(provider.status).toBe(ProviderStatus.READY)
  })

  it('counts network flags from when the request was sent', async () => {
    const provider = create({ maxStaleAge: LIMIT })
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    global.fetch = jest.fn().mockImplementation(async () => {
      await gate
      return {
        ok: true,
        headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
        text: async () => JSON.stringify(precomputedResponse),
      }
    })
    const initialized = provider.initialize(context)
    await jest.advanceTimersByTimeAsync(10_000)
    release()
    await initialized
    expect(provider.status).toBe(ProviderStatus.READY)

    jest.advanceTimersByTime(LIMIT - 10_000)

    expect(provider.status).toBe(ProviderStatus.ERROR)
  })

  it('keeps the original fetch time on memory fallback', async () => {
    const provider = create({ maxStaleAge: LIMIT })
    await provider.initialize(context)
    jest.advanceTimersByTime(LIMIT / 2)
    fail()
    await provider.onContextChange(context, context)
    expect(provider.status).toBe(ProviderStatus.STALE)

    jest.advanceTimersByTime(LIMIT / 2)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expectDefault(provider)
  })

  it('changes to ERROR when the limit passes while a refresh is in flight', async () => {
    const provider = create({ maxStaleAge: LIMIT })
    await provider.initialize(context)
    const onError = jest.fn()
    const onReady = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, onError)
    provider.events.addHandler(ProviderEvents.Ready, onReady)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    global.fetch = jest.fn().mockImplementation(async () => {
      await gate
      return {
        ok: true,
        headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
        text: async () => JSON.stringify(precomputedResponse),
      }
    })
    jest.advanceTimersByTime(LIMIT / 2)
    const refreshed = provider.onContextChange(context, { ...context, plan: 'pro' })
    expect(provider.status).toBe(ProviderStatus.RECONCILING)

    // The previous flags pass the limit; the new request, sent later, is still within it.
    await jest.advanceTimersByTimeAsync(LIMIT / 2)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(onError).toHaveBeenCalledTimes(1)
    expectDefault(provider)

    release()
    await refreshed
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(onReady).toHaveBeenCalledTimes(1)
    expect(evaluate(provider).value).toBe('red')
  })

  it('emits one stale error when a refresh in flight past the limit falls back to the same flags', async () => {
    const provider = create({ maxStaleAge: LIMIT })
    await provider.initialize(context)
    const onError = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, onError)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    global.fetch = jest.fn().mockImplementation(async () => {
      await gate
      throw new Error('Network error')
    })
    const refreshed = provider.onContextChange(context, context)

    await jest.advanceTimersByTimeAsync(LIMIT)
    expect(onError).toHaveBeenCalledTimes(1)
    release()

    await expect(refreshed).rejects.toThrow(STALE_AGE_MESSAGE)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(provider.status).toBe(ProviderStatus.ERROR)
  })

  it('returns defaults, not the previous user flags, when a new user cache is too old', async () => {
    const otherUser = { targetingKey: 'user-2' }
    jest.useRealTimers()
    new IndexedDBFlagsCache(options.clientToken).set(
      {
        precomputed: {
          response: precomputedResponse as any,
          context: otherUser,
          fetchedAt: (START - 2 * LIMIT) as TimeStamp,
        },
      },
      otherUser
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    jest.useFakeTimers({ now: START })
    const provider = create({ maxStaleAge: LIMIT })
    await provider.initialize(context)
    fail()

    await expect(provider.onContextChange(context, otherUser)).rejects.toThrow(STALE_AGE_MESSAGE)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expectDefault(provider)
  })

  it('does not install flags with a stored fetch time that is not a finite number', async () => {
    fail()
    const initialFlagsConfiguration = cached(0)
    initialFlagsConfiguration.precomputed!.fetchedAt = Number.NaN as TimeStamp
    const provider = create({ maxStaleAge: LIMIT, initialFlagsConfiguration })

    await expect(provider.initialize(context)).rejects.toThrow(STALE_AGE_MESSAGE)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expectDefault(provider)
  })

  it('re-arms the timer past the longest setTimeout delay', async () => {
    const maxDelay = 2 ** 31 - 1
    const provider = create({ maxStaleAge: maxDelay + LIMIT })
    await provider.initialize(context)

    jest.advanceTimersByTime(maxDelay)
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(jest.getTimerCount()).toBe(1)

    jest.advanceTimersByTime(LIMIT)
    expect(provider.status).toBe(ProviderStatus.ERROR)
  })

  it('does not let a device clock set back during the session extend the limit', async () => {
    const provider = create({ maxStaleAge: LIMIT })
    const onError = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, onError)
    await provider.initialize(context)

    jest.setSystemTime(START - 10 * LIMIT)
    expect(evaluate(provider).value).toBe('red')
    jest.advanceTimersByTime(LIMIT)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(onError).toHaveBeenCalledTimes(1)
    expectDefault(provider)
  })

  it('tolerates a device clock set back before cached flags are installed', async () => {
    jest.setSystemTime(START - LIMIT / 2)
    fail()
    const provider = create({ maxStaleAge: LIMIT, initialFlagsConfiguration: cached(LIMIT) })

    await provider.initialize(context)

    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(evaluate(provider).value).toBe('red')
  })

  describe('through the OpenFeature SDK', () => {
    afterEach(async () => {
      await OpenFeature.clearProviders()
    })

    it('reports ERROR with defaults past the limit, then READY after a new response', async () => {
      const provider = create({ maxStaleAge: LIMIT })
      await OpenFeature.setContext(context)
      await OpenFeature.setProviderAndWait(provider)
      const client = OpenFeature.getClient()
      const onError = jest.fn()
      client.addHandler(ProviderEvents.Error, onError)

      await jest.advanceTimersByTimeAsync(LIMIT)

      expect(client.providerStatus).toBe(ProviderStatus.ERROR)
      expect(onError).toHaveBeenCalledTimes(1)
      expect(client.getStringDetails('string-flag', 'default')).toEqual(
        expect.objectContaining({ value: 'default', reason: 'ERROR', errorCode: ErrorCode.GENERAL })
      )

      await OpenFeature.setContext({ ...context, plan: 'pro' })

      expect(client.providerStatus).toBe(ProviderStatus.READY)
      expect(client.getStringValue('string-flag', 'default')).toBe('red')
    })
  })

  describe('installation and recovery', () => {
    it('emits no provider READY after close and re-initialize', async () => {
      const provider = create({ maxStaleAge: LIMIT })
      await provider.initialize(context)
      jest.advanceTimersByTime(LIMIT)
      await provider.onClose()
      const onReady = jest.fn()
      provider.events.addHandler(ProviderEvents.Ready, onReady)
      await provider.initialize(context)
      expect(onReady).toHaveBeenCalledTimes(0)
    })

    it('rejects a network response whose stored fetch time is at least maxStaleAge old', async () => {
      const provider = create({ maxStaleAge: LIMIT })
      let release: () => void = () => undefined
      const gate = new Promise<void>((r) => {
        release = r
      })
      global.fetch = jest.fn().mockImplementation(async () => {
        await gate
        return {
          ok: true,
          headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
          text: async () => JSON.stringify(precomputedResponse),
        }
      })
      const initialized = provider.initialize(context)
      await jest.advanceTimersByTimeAsync(LIMIT)
      release()
      await expect(initialized).rejects.toThrow(STALE_AGE_MESSAGE)
      expect(provider.status).toBe(ProviderStatus.ERROR)
      expectDefault(provider)
    })

    it('stays RECONCILING while a refresh started after the limit stalls', async () => {
      const provider = create({ maxStaleAge: LIMIT })
      await provider.initialize(context)
      jest.advanceTimersByTime(LIMIT)
      expect(provider.status).toBe(ProviderStatus.ERROR)
      global.fetch = jest.fn().mockImplementation(() => new Promise(() => {}))
      void provider.onContextChange(context, context)
      await jest.advanceTimersByTimeAsync(10 * LIMIT)
      expectDefault(provider)
      expect(provider.status).toBe(ProviderStatus.RECONCILING)
    })
  })
})
