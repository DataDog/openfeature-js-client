import { display, INTAKE_SITE_STAGING } from '@datadog/browser-core'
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
const EXPIRED_MESSAGE = 'The flags are older than expireAfter'

describe('DatadogProvider age limits', () => {
  const context = { targetingKey: 'user-1' }
  // Removing the initial token forces a fetch while keeping the targeting context identical for fallback.
  const contextWithToken = { ...context, dd_assignment_token: 'initial.token' }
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
        errorMessage: EXPIRED_MESSAGE,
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
    const provider = create({ expireAfter: LIMIT })
    const onError = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, onError)
    await provider.initialize(context)

    jest.advanceTimersByTime(LIMIT - 1)
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(evaluate(provider).value).toBe('red')

    jest.advanceTimersByTime(1)
    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: EXPIRED_MESSAGE }))
    expectDefault(provider)
    expectDefault(provider)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('detects the limit on evaluation when the timer has not run', async () => {
    const provider = create({ expireAfter: LIMIT })
    const onError = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, onError)
    await provider.initialize(context)

    jest.setSystemTime(START + LIMIT)

    expectDefault(provider)
    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it.each(['staleAfter', 'expireAfter'])('refreshes an equal context after %s before the timer runs', async (limit) => {
    const provider = create({ [limit]: LIMIT })
    await provider.initialize(context)

    jest.setSystemTime(START + LIMIT)
    expect(provider.status).toBe(ProviderStatus.READY)
    await provider.onContextChange(context, context)

    expect(global.fetch).toHaveBeenCalledTimes(2)
    expect(provider.status).toBe(ProviderStatus.READY)
  })

  it('restores READY after a new successful response', async () => {
    const provider = create({ expireAfter: LIMIT })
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
    const provider = create({ expireAfter: LIMIT })
    await provider.initialize(contextWithToken)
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
      const provider = create({ expireAfter: LIMIT })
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

      await expect(provider.onContextChange(context, context)).rejects.toThrow(EXPIRED_MESSAGE)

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
    const provider = create({ expireAfter: LIMIT, initialFlagsConfiguration: cached(LIMIT - 1000) })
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
    const provider = create({ expireAfter: LIMIT })
    await provider.initialize(context)
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(evaluate(provider).value).toBe('red')

    jest.advanceTimersByTime(1000)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expectDefault(provider)
  })

  it('does not install cached flags that are already older than the limit', async () => {
    fail()
    const provider = create({ expireAfter: LIMIT, initialFlagsConfiguration: cached(LIMIT) })
    const onError = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, onError)

    await expect(provider.initialize(context)).rejects.toThrow(EXPIRED_MESSAGE)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: EXPIRED_MESSAGE }))
    expectDefault(provider)
  })

  it('does not let a stored fetch time in the future extend the limit', async () => {
    fail()
    const provider = create({ expireAfter: LIMIT, initialFlagsConfiguration: cached(-10 * LIMIT) })
    await provider.initialize(context)

    jest.advanceTimersByTime(LIMIT)

    expect(provider.status).toBe(ProviderStatus.ERROR)
  })

  it('does not cache a response that is already past the limit', async () => {
    const set = jest.spyOn(IndexedDBFlagsCache.prototype, 'set')
    await expect(create({ expireAfter: 0 }).initialize(context)).rejects.toThrow(EXPIRED_MESSAGE)
    expect(set).not.toHaveBeenCalled()

    await create({ expireAfter: LIMIT }).initialize(context)
    expect(set).toHaveBeenCalledTimes(1)
    set.mockRestore()
  })

  it.each([-1, Number.NEGATIVE_INFINITY, Number.NaN])('treats %p as 0', async (expireAfter) => {
    const provider = create({ expireAfter })

    await expect(provider.initialize(context)).rejects.toThrow(EXPIRED_MESSAGE)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expect(evaluate(provider).value).toBe('default')
  })

  it.each(['60000', Number.POSITIVE_INFINITY])('treats %p as no limit', async (expireAfter) => {
    const provider = create({ expireAfter: expireAfter as number })
    await provider.initialize(context)

    jest.advanceTimersByTime(10 * LIMIT)

    expect(provider.status).toBe(ProviderStatus.READY)
    expect(evaluate(provider).value).toBe('red')
  })

  it('does not act on the timer after close', async () => {
    const provider = create({ expireAfter: LIMIT })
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
    const provider = create({ expireAfter: LIMIT })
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
    const provider = create({ expireAfter: LIMIT })
    await provider.initialize(contextWithToken)
    jest.advanceTimersByTime(LIMIT / 2)
    fail()
    await provider.onContextChange(context, context)
    expect(provider.status).toBe(ProviderStatus.STALE)

    jest.advanceTimersByTime(LIMIT / 2)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expectDefault(provider)
  })

  it('changes to ERROR when the limit passes while a refresh is in flight', async () => {
    const provider = create({ expireAfter: LIMIT })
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
    const provider = create({ expireAfter: LIMIT })
    await provider.initialize(contextWithToken)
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

    await expect(refreshed).rejects.toThrow(EXPIRED_MESSAGE)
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
    const provider = create({ expireAfter: LIMIT })
    await provider.initialize(context)
    fail()

    await expect(provider.onContextChange(context, otherUser)).rejects.toThrow(EXPIRED_MESSAGE)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expectDefault(provider)
  })

  it('does not install flags with a stored fetch time that is not a finite number', async () => {
    fail()
    const initialFlagsConfiguration = cached(0)
    initialFlagsConfiguration.precomputed!.fetchedAt = Number.NaN as TimeStamp
    const provider = create({ expireAfter: LIMIT, initialFlagsConfiguration })

    await expect(provider.initialize(context)).rejects.toThrow(EXPIRED_MESSAGE)

    expect(provider.status).toBe(ProviderStatus.ERROR)
    expectDefault(provider)
  })

  it('re-arms the timer past the longest setTimeout delay', async () => {
    const maxDelay = 2 ** 31 - 1
    const provider = create({ expireAfter: maxDelay + LIMIT })
    await provider.initialize(context)

    jest.advanceTimersByTime(maxDelay)
    expect(provider.status).toBe(ProviderStatus.READY)
    expect(jest.getTimerCount()).toBe(1)

    jest.advanceTimersByTime(LIMIT)
    expect(provider.status).toBe(ProviderStatus.ERROR)
  })

  it('does not let a device clock set back during the session extend the limit', async () => {
    const provider = create({ expireAfter: LIMIT })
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
    const provider = create({ expireAfter: LIMIT, initialFlagsConfiguration: cached(LIMIT) })

    await provider.initialize(context)

    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(evaluate(provider).value).toBe('red')
  })

  describe('through the OpenFeature SDK', () => {
    afterEach(async () => {
      await OpenFeature.clearProviders()
    })

    it('reports ERROR with defaults past the limit, then READY after a new response', async () => {
      const provider = create({ expireAfter: LIMIT })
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
      const provider = create({ expireAfter: LIMIT })
      await provider.initialize(context)
      jest.advanceTimersByTime(LIMIT)
      await provider.onClose()
      const onReady = jest.fn()
      provider.events.addHandler(ProviderEvents.Ready, onReady)
      await provider.initialize(context)
      expect(onReady).toHaveBeenCalledTimes(0)
    })

    it('rejects a network response whose stored fetch time is at least expireAfter old', async () => {
      const provider = create({ expireAfter: LIMIT })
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
      await expect(initialized).rejects.toThrow(EXPIRED_MESSAGE)
      expect(provider.status).toBe(ProviderStatus.ERROR)
      expectDefault(provider)
    })

    it('stays RECONCILING while a refresh started after the limit stalls', async () => {
      const provider = create({ expireAfter: LIMIT })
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

  describe('staleAfter', () => {
    const SOFT = 30_000
    const STALE_LOG =
      'Flags reached `staleAfter`. The client serves them with reason STALE until a new response arrives.'
    const WARNING = '`staleAfter` is not less than `expireAfter`, so flags expire before they become stale.'
    let info: jest.SpyInstance
    let warn: jest.SpyInstance

    beforeEach(() => {
      info = jest.spyOn(display, 'info').mockImplementation(() => undefined)
      warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    })

    afterEach(() => {
      info.mockRestore()
      warn.mockRestore()
    })

    const staleLogs = () => info.mock.calls.filter(([message]) => message === STALE_LOG).length
    const expectStale = (provider: DatadogProvider) => {
      const details = evaluate(provider)
      expect(details).toEqual(
        expect.objectContaining({ value: 'red', variant: 'variation-123', reason: StandardResolutionReasons.STALE })
      )
      expect(details.errorCode).toBeUndefined()
    }
    const expectServed = (provider: DatadogProvider) =>
      expect(evaluate(provider)).toEqual(
        expect.objectContaining({ value: 'red', reason: StandardResolutionReasons.TARGETING_MATCH })
      )
    const track = (provider: DatadogProvider) => {
      const events = { stale: jest.fn(), ready: jest.fn(), error: jest.fn() }
      provider.events.addHandler(ProviderEvents.Stale, events.stale)
      provider.events.addHandler(ProviderEvents.Ready, events.ready)
      provider.events.addHandler(ProviderEvents.Error, events.error)
      return events
    }
    const gatedFetch = (outcome: () => Promise<unknown>) => {
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      global.fetch = jest.fn().mockImplementation(async () => {
        await gate
        return outcome()
      })
      return () => release()
    }
    const response = async () => ({
      ok: true,
      headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
      text: async () => JSON.stringify(precomputedResponse),
    })
    const networkError = async () => {
      throw new Error('Network error')
    }

    it('C2, A2: serves the flags with reason STALE past staleAfter, and never expires without expireAfter', async () => {
      const provider = create({ staleAfter: SOFT })
      await provider.initialize(context)
      const events = track(provider)
      expectServed(provider)

      jest.advanceTimersByTime(SOFT - 1)
      expect(provider.status).toBe(ProviderStatus.READY)
      jest.advanceTimersByTime(1)

      expect(provider.status).toBe(ProviderStatus.STALE)
      expect(events.stale).toHaveBeenCalledTimes(1)
      expectStale(provider)
      jest.advanceTimersByTime(365 * 24 * 60 * 60 * 1000)
      expect(provider.status).toBe(ProviderStatus.STALE)
      expectStale(provider)
      expect(events.error).not.toHaveBeenCalled()
    })

    it('C4, A4: changes READY to STALE to ERROR', async () => {
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT })
      await provider.initialize(context)
      const events = track(provider)

      jest.advanceTimersByTime(SOFT)
      expect(provider.status).toBe(ProviderStatus.STALE)
      expectStale(provider)
      jest.advanceTimersByTime(LIMIT - SOFT)

      expect(provider.status).toBe(ProviderStatus.ERROR)
      expectDefault(provider)
      expect(events.stale).toHaveBeenCalledTimes(1)
      expect(events.error).toHaveBeenCalledTimes(1)
      expect(warn).not.toHaveBeenCalledWith(WARNING)
    })

    it.each([LIMIT, 2 * LIMIT])(
      'C5, C6: with staleAfter %p not less than expireAfter, goes to ERROR',
      async (staleAfter) => {
        const provider = create({ staleAfter, expireAfter: LIMIT })
        expect(warn.mock.calls.filter(([message]) => message === WARNING)).toHaveLength(1)
        await provider.initialize(context)
        const events = track(provider)

        jest.advanceTimersByTime(LIMIT)

        expect(provider.status).toBe(ProviderStatus.ERROR)
        expectDefault(provider)
        expect(events.stale).not.toHaveBeenCalled()
      }
    )

    it.each([-1, Number.NEGATIVE_INFINITY, Number.NaN, 0])('C7, C9: treats staleAfter %p as 0', async (staleAfter) => {
      const provider = create({ staleAfter })
      await provider.initialize(context)

      expect(provider.status).toBe(ProviderStatus.STALE)
      expectStale(provider)
    })

    it.each(['30000', Number.POSITIVE_INFINITY])('C8: treats staleAfter %p as no limit', async (staleAfter) => {
      const provider = create({ staleAfter: staleAfter as number })
      await provider.initialize(context)

      jest.advanceTimersByTime(10 * LIMIT)

      expect(provider.status).toBe(ProviderStatus.READY)
      expectServed(provider)
    })

    it('A3, A5: an evaluation past staleAfter before the timer changes to STALE once and logs once', async () => {
      const provider = create({ staleAfter: SOFT })
      await provider.initialize(context)
      const events = track(provider)

      jest.setSystemTime(START + SOFT)
      expectStale(provider)
      expect(provider.status).toBe(ProviderStatus.STALE)
      for (let i = 0; i < 10; i++) expectStale(provider)
      jest.advanceTimersByTime(SOFT)

      expect(events.stale).toHaveBeenCalledTimes(1)
      expect(staleLogs()).toBe(1)
    })

    it('A6, A8: a fresh response while STALE restores READY and replaces the timer', async () => {
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT })
      await provider.initialize(context)
      jest.advanceTimersByTime(SOFT)
      expect(provider.status).toBe(ProviderStatus.STALE)
      const events = track(provider)

      await provider.onContextChange(context, context)

      expect(provider.status).toBe(ProviderStatus.READY)
      expectServed(provider)
      expect(events.ready).not.toHaveBeenCalled()
      jest.advanceTimersByTime(SOFT - 1)
      expect(provider.status).toBe(ProviderStatus.READY)
      jest.advanceTimersByTime(1)
      expect(provider.status).toBe(ProviderStatus.STALE)
    })

    it('A7, L1: a response that arrives in the soft window installs with STALE and no provider READY', async () => {
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT })
      const set = jest.spyOn(IndexedDBFlagsCache.prototype, 'set')
      const events = track(provider)
      const release = gatedFetch(response)
      const initialized = provider.initialize(context)
      await jest.advanceTimersByTimeAsync(SOFT)
      release()

      await initialized
      expect(provider.status).toBe(ProviderStatus.STALE)
      expectStale(provider)
      expect(set).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(0)
      expect(events.stale).toHaveBeenCalledTimes(1)
      expect(events.ready).not.toHaveBeenCalled()
      set.mockRestore()
    })

    it('A7: a response in the soft window after the flags expired installs with STALE', async () => {
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT })
      await provider.initialize(context)
      jest.advanceTimersByTime(LIMIT)
      expect(provider.status).toBe(ProviderStatus.ERROR)
      const events = track(provider)
      const release = gatedFetch(response)
      const refreshed = provider.onContextChange(context, context)
      await jest.advanceTimersByTimeAsync(SOFT)
      release()

      await refreshed
      expect(provider.status).toBe(ProviderStatus.STALE)
      expectStale(provider)
      expect(events.ready).not.toHaveBeenCalled()
    })

    it('A9: close during STALE ends the episode, and a re-initialize emits no provider READY', async () => {
      const provider = create({ staleAfter: SOFT })
      await provider.initialize(context)
      jest.advanceTimersByTime(SOFT)
      expect(provider.status).toBe(ProviderStatus.STALE)
      await provider.onClose()
      const events = track(provider)

      await provider.initialize(context)

      expect(provider.status).toBe(ProviderStatus.READY)
      expectServed(provider)
      expect(events.ready).not.toHaveBeenCalled()
      expect(events.stale).not.toHaveBeenCalled()
    })

    it('F1, F3: a fallback younger than staleAfter keeps its reason until staleAfter, with no new event', async () => {
      const provider = create({ staleAfter: SOFT })
      await provider.initialize(contextWithToken)
      jest.advanceTimersByTime(SOFT / 2)
      fail()
      await provider.onContextChange(context, context)
      await jest.advanceTimersByTimeAsync(0)
      const events = track(provider)

      expect(provider.status).toBe(ProviderStatus.STALE)
      expectServed(provider)
      jest.advanceTimersByTime(SOFT / 2)

      expect(provider.status).toBe(ProviderStatus.STALE)
      expectStale(provider)
      expect(events.stale).not.toHaveBeenCalled()
    })

    it('F2: a fallback past staleAfter is served with reason STALE, in the same soft episode', async () => {
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT })
      await provider.initialize(context)
      jest.advanceTimersByTime(SOFT)
      fail()

      await provider.onContextChange(context, context)

      expect(provider.status).toBe(ProviderStatus.STALE)
      expectStale(provider)
      expect(staleLogs()).toBe(1)
    })

    it('F4: a fallback that is STALE changes to ERROR at expireAfter', async () => {
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT })
      await provider.initialize(contextWithToken)
      fail()
      await provider.onContextChange(context, context)
      expect(provider.status).toBe(ProviderStatus.STALE)

      jest.advanceTimersByTime(LIMIT)

      expect(provider.status).toBe(ProviderStatus.ERROR)
      expectDefault(provider)
    })

    it('F6: an authorization rejection past staleAfter keeps the same-subject flags with reason STALE', async () => {
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT })
      await provider.initialize(context)
      jest.advanceTimersByTime(SOFT)
      global.fetch = jest
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ errors: [{ code: ASSIGNMENT_AUTHORIZATION_FAILED }] }), { status: 401 })
        )

      await provider.onContextChange(context, context)

      expect(warn).toHaveBeenCalledWith(`Assignment download failed: ${ASSIGNMENT_AUTHORIZATION_FAILED}`)
      expect(provider.status).toBe(ProviderStatus.STALE)
      expectStale(provider)
    })

    it('R1: staleAfter during a context change keeps RECONCILING with no event, and serves reason STALE', async () => {
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT })
      await provider.initialize(contextWithToken)
      const events = track(provider)
      const release = gatedFetch(response)
      const refreshed = provider.onContextChange(context, context)
      await jest.advanceTimersByTimeAsync(SOFT)

      expect(provider.status).toBe(ProviderStatus.RECONCILING)
      expectStale(provider)
      expect(events.stale).not.toHaveBeenCalled()
      release()
      await refreshed

      expect(provider.status).toBe(ProviderStatus.STALE)
    })

    it('R2: a fresh response younger than staleAfter after RECONCILING restores READY', async () => {
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT })
      await provider.initialize(contextWithToken)
      jest.advanceTimersByTime(SOFT / 2)
      const release = gatedFetch(response)
      const refreshed = provider.onContextChange(context, context)
      await jest.advanceTimersByTimeAsync(SOFT / 2)
      expect(provider.status).toBe(ProviderStatus.RECONCILING)
      expectStale(provider)
      release()

      await refreshed

      expect(provider.status).toBe(ProviderStatus.READY)
      expectServed(provider)
    })

    it('R3, R5: staleAfter during a context change with no evaluation, then a failed fetch gives STALE', async () => {
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT })
      await provider.initialize(contextWithToken)
      const events = track(provider)
      const release = gatedFetch(networkError)
      const refreshed = provider.onContextChange(context, context)
      await jest.advanceTimersByTimeAsync(SOFT)
      expect(events.stale).not.toHaveBeenCalled()
      release()

      await refreshed
      await jest.advanceTimersByTimeAsync(0)

      expect(provider.status).toBe(ProviderStatus.STALE)
      expectStale(provider)
      expect(events.stale).toHaveBeenCalledTimes(1)
      expect(staleLogs()).toBe(1)
    })

    it('K1: persisted flags younger than staleAfter become STALE after the rest of staleAfter', async () => {
      jest.useRealTimers()
      new IndexedDBFlagsCache(options.clientToken).set(cached(SOFT - 1000), context)
      await new Promise((resolve) => setTimeout(resolve, 50))
      jest.useFakeTimers({ now: START })
      fail()
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT })
      await provider.initialize(context)
      expectServed(provider)

      jest.advanceTimersByTime(1000)

      expectStale(provider)
    })

    it('K2: initial flags past staleAfter stay NOT_READY with no event, then serve reason STALE', async () => {
      const provider = create({ staleAfter: SOFT, expireAfter: LIMIT, initialFlagsConfiguration: cached(SOFT) })
      const events = track(provider)

      evaluate(provider)
      expect(provider.status).toBe(ProviderStatus.NOT_READY)
      expect(events.stale).not.toHaveBeenCalled()
      fail()
      await provider.initialize(context)

      expect(provider.status).toBe(ProviderStatus.STALE)
      expectStale(provider)
    })

    it('K4: a stored fetch time in the future counts as age 0 for staleAfter', async () => {
      fail()
      const provider = create({ staleAfter: SOFT, initialFlagsConfiguration: cached(-10 * LIMIT) })
      await provider.initialize(context)

      jest.advanceTimersByTime(SOFT - 1)
      expectServed(provider)
      jest.advanceTimersByTime(1)
      expectStale(provider)
    })

    it('K5: flags without a stored fetch time count staleAfter from their first use', async () => {
      fail()
      const { fetchedAt: _fetchedAt, ...precomputed } = cached(0).precomputed!
      const provider = create({ staleAfter: SOFT, initialFlagsConfiguration: { precomputed } as FlagsConfiguration })
      jest.advanceTimersByTime(10 * SOFT)
      await provider.initialize(context)

      jest.advanceTimersByTime(SOFT - 1)
      expectServed(provider)
      jest.advanceTimersByTime(1)
      expectStale(provider)
    })

    it('K7: the soft timer uses the monotonic clock after the device clock is set back', async () => {
      const provider = create({ staleAfter: SOFT })
      await provider.initialize(context)
      jest.setSystemTime(START - 10 * LIMIT)

      jest.advanceTimersByTime(SOFT)

      expect(provider.status).toBe(ProviderStatus.STALE)
      expectStale(provider)
    })

    it('K8: the soft timer re-arms past the setTimeout limit', async () => {
      const maxDelay = 2 ** 31 - 1
      const provider = create({ staleAfter: maxDelay + SOFT })
      await provider.initialize(context)

      jest.advanceTimersByTime(maxDelay)
      expect(provider.status).toBe(ProviderStatus.READY)
      jest.advanceTimersByTime(SOFT)
      expect(provider.status).toBe(ProviderStatus.STALE)
    })

    it('K9: counts staleAfter from when the request was sent', async () => {
      const provider = create({ staleAfter: SOFT })
      const release = gatedFetch(response)
      const initialized = provider.initialize(context)
      await jest.advanceTimersByTimeAsync(SOFT / 2)
      release()
      await initialized

      jest.advanceTimersByTime(SOFT / 2 - 1)
      expect(provider.status).toBe(ProviderStatus.READY)
      jest.advanceTimersByTime(1)
      expect(provider.status).toBe(ProviderStatus.STALE)
    })

    describe('through the OpenFeature SDK', () => {
      afterEach(async () => {
        await OpenFeature.clearProviders()
      })

      it('T1, T3: returns the value and variant with reason STALE, and status STALE', async () => {
        const provider = create({ staleAfter: SOFT })
        await OpenFeature.setContext(context)
        await OpenFeature.setProviderAndWait(provider)
        const client = OpenFeature.getClient()
        const onStale = jest.fn()
        client.addHandler(ProviderEvents.Stale, onStale)

        await jest.advanceTimersByTimeAsync(SOFT)

        expect(client.providerStatus).toBe(ProviderStatus.STALE)
        expect(onStale).toHaveBeenCalledTimes(1)
        const details = client.getStringDetails('string-flag', 'default')
        expect(details).toEqual(expect.objectContaining({ value: 'red', variant: 'variation-123', reason: 'STALE' }))
        expect(details.errorCode).toBeUndefined()
      })

      it('T2: logs an exposure for a STALE evaluation', async () => {
        const provider = create({ staleAfter: 0, trackExposures: true })
        await OpenFeature.setContext(context)
        await OpenFeature.setProviderAndWait(provider)
        const client = OpenFeature.getClient()

        expect(client.getStringDetails('string-flag', 'default').reason).toBe('STALE')
        await jest.advanceTimersByTimeAsync(31_000)

        const exposures = (global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).includes('exposures'))
        expect(exposures.length).toBeGreaterThan(0)
        expect(String(exposures[0][1].body)).toContain('allocation-123')
      })
    })
  })
})
