import { createHash } from 'node:crypto'
import { getGlobalObject } from '@datadog/browser-core'
import type { FlagEvaluationEvent } from '@datadog/flagging-core'
import { OpenFeature } from '@openfeature/web-sdk'
import type { DDRum } from '../../src/openfeature/rumIntegration'
import {
  composeDatadogTrackingHooks,
  configurationFromString,
  createDatadogEvaluationLoggingHook,
  createDatadogExposureLoggingHook,
  createDatadogRumTrackingHook,
  DatadogCoreProvider,
  DatadogProvider,
  type DatadogTrackingHooks,
} from '../../src/rules-based'
import precomputedResponse from '../data/precomputed-v1.json'
import rulesWire from '../data/rules-v1-wire.json'

const domain = 'evaluation-tracking'
const options = { clientToken: 'tracking-token', env: 'test', flagEvaluationTrackingInterval: 1000 }
const environment = { id: '11111111-1111-4111-8111-111111111111', name: 'prod' }

describe.each(['core', 'online'] as const)('%s provider evaluation tracking', (kind) => {
  const flagKey = kind === 'core' ? 'test-flag' : 'boolean-flag'
  const variant = kind === 'core' ? 'on' : 'variation-124'
  const rumEvaluation = jest.fn()
  let client: ReturnType<typeof OpenFeature.getClient>
  let tracking: DatadogTrackingHooks | undefined
  let coreProvider: DatadogCoreProvider | undefined
  let originalFetch: typeof globalThis.fetch
  let fetchMock: jest.Mock

  beforeEach(async () => {
    jest.useFakeTimers()
    localStorage.clear()
    originalFetch = globalThis.fetch
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 })
    globalThis.fetch = fetchMock
    client = OpenFeature.getClient(domain)
    rumEvaluation.mockReset()
    const rumUser = { id: 'rum-user', user_email: 'rum@example.com' }
    getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM = {
      addFeatureFlagEvaluation: rumEvaluation,
      getUser: () => rumUser,
    }

    if (kind === 'core') {
      coreProvider = new DatadogCoreProvider()
      const configuration = configurationFromString(JSON.stringify(rulesWire))
      configuration.rules!.response.environmentId = environment.id
      coreProvider.setConfiguration(configuration)
      await OpenFeature.setProviderAndWait(domain, coreProvider, { targetingKey: 'core-user', country: 'US' })
      tracking = composeDatadogTrackingHooks(
        createDatadogExposureLoggingHook(options),
        createDatadogEvaluationLoggingHook(options),
        createDatadogRumTrackingHook()
      )
      await tracking.initialize()
      client.addHooks(...tracking.hooks)
    } else {
      const provider = new DatadogProvider({
        ...options,
        flagConfigurationFetch: jest.fn().mockResolvedValue({
          ok: true,
          text: async () => {
            const response = await precomputedResponse
            return JSON.stringify({
              ...response,
              data: { ...response.data, attributes: { ...response.data.attributes, environment } },
            })
          },
        }),
      })
      await OpenFeature.setProviderAndWait(domain, provider, { country: 'US' })
    }

    // Tracking must use the context of the active configuration, not a fresh RUM lookup.
    rumUser.id = 'changed-rum-user'
  })

  afterEach(async () => {
    client.clearHooks()
    OpenFeature.clearHooks()
    await tracking?.shutdown()
    tracking = undefined
    await OpenFeature.clearProviders()
    await OpenFeature.clearContext()
    delete getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM
    globalThis.fetch = originalFetch
    jest.useRealTimers()
  })

  it('counts each successful evaluation once', () => {
    expect(client.getBooleanValue(flagKey, false)).toBe(true)
    expect(client.getBooleanValue(flagKey, false)).toBe(true)
    jest.advanceTimersByTime(31_000)

    const events = evaluationEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      flag: { key: flagKey },
      variant: { key: variant },
      environment,
      evaluation_count: 2,
      runtime_default_used: false,
      ...expectedContext(),
    })
    expect(events[0].error).toBeUndefined()
    expect(rumEvaluation).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls.filter(([url]) => url.includes('/exposures'))).toHaveLength(1)
  })

  // @openfeature/react-sdk re-evaluates after every render and sets state when the
  // details are not deeply equal, so per-call metadata made its hooks loop (FFL-3884).
  it('returns equal details for repeated evaluations of an unchanged assignment', () => {
    client.getBooleanDetails(flagKey, false)
    jest.advanceTimersByTime(5)
    const settled = client.getBooleanDetails(flagKey, false)
    jest.advanceTimersByTime(5)
    const repeated = client.getBooleanDetails(flagKey, false)

    expect(repeated).toEqual(settled)
    expect(settled.flagMetadata).not.toHaveProperty('__dd_eval_timestamp_ms')
  })

  it('records evaluation times without the timestamp metadata', () => {
    const start = Date.now()
    client.getBooleanValue(flagKey, false)
    // Stay inside the 1s flush interval so both evaluations aggregate into one event.
    jest.advanceTimersByTime(500)
    client.getBooleanValue(flagKey, false)
    jest.advanceTimersByTime(31_000)

    const events = evaluationEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      evaluation_count: 2,
      first_evaluation: start,
      last_evaluation: start + 500,
    })
  })

  it.each(['FLAG_NOT_FOUND', 'TYPE_MISMATCH', 'GENERAL'] as const)(
    'tracks %s fallbacks without exposure or RUM events',
    (errorCode) => {
      if (errorCode === 'GENERAL') {
        client.addHooks({
          before: () => {
            throw new Error('before hook failed for private@example.com')
          },
        })
      }
      const evaluatedKey = errorCode === 'FLAG_NOT_FOUND' ? 'missing-flag' : flagKey
      const evaluate = () =>
        errorCode === 'TYPE_MISMATCH'
          ? client.getStringDetails(evaluatedKey, 'fallback')
          : client.getBooleanDetails(evaluatedKey, false)
      const details = evaluate()
      expect(details).toMatchObject({
        value: errorCode === 'TYPE_MISMATCH' ? 'fallback' : false,
        reason: 'ERROR',
        errorCode,
      })
      evaluate()
      jest.advanceTimersByTime(31_000)

      const events = evaluationEvents()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        flag: { key: evaluatedKey },
        evaluation_count: 2,
        runtime_default_used: true,
        error: { message: errorCode },
        ...(errorCode === 'GENERAL' ? {} : { environment }),
        ...expectedContext(),
      })
      expect(events[0].variant).toBeUndefined()
      expect(JSON.stringify(events)).not.toContain('private@example.com')
      expect(rumEvaluation).not.toHaveBeenCalled()
      expect(fetchMock.mock.calls.filter(([url]) => url.includes('/exposures'))).toHaveLength(0)
    }
  )

  it('keeps successful and failed evaluations of the same flag separate', () => {
    client.getBooleanValue(flagKey, false)
    client.getStringDetails(flagKey, 'fallback')
    jest.advanceTimersByTime(31_000)

    expect(evaluationEvents()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          flag: { key: flagKey },
          variant: { key: variant },
          evaluation_count: 1,
          runtime_default_used: false,
        }),
        expect.objectContaining({
          flag: { key: flagKey },
          evaluation_count: 1,
          runtime_default_used: true,
          error: { message: 'TYPE_MISMATCH' },
        }),
      ])
    )
    expect(evaluationEvents()).toHaveLength(2)
  })

  if (kind === 'core') {
    it('does not relabel buffered evaluations after a configuration switch', () => {
      client.getBooleanValue(flagKey, false)

      const replacement = configurationFromString(JSON.stringify(rulesWire))
      replacement.rules!.response.environmentId = '22222222-2222-4222-8222-222222222222'
      replacement.rules!.response.environmentName = 'prod'
      coreProvider!.setConfiguration(replacement)
      client.getBooleanValue(flagKey, false)
      jest.advanceTimersByTime(31_000)

      expect(evaluationEvents()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ environment, evaluation_count: 1 }),
          expect.objectContaining({
            environment: { id: '22222222-2222-4222-8222-222222222222', name: 'prod' },
            evaluation_count: 1,
          }),
        ])
      )
      expect(evaluationEvents()).toHaveLength(2)
    })
  }

  it('keeps different failures of the same flag and context separate', () => {
    client.getStringDetails(flagKey, 'fallback')
    client.addHooks({
      before: () => {
        throw new Error('before hook failed')
      },
    })
    client.getBooleanDetails(flagKey, false)
    client.getBooleanDetails(flagKey, false)
    jest.advanceTimersByTime(31_000)

    expect(evaluationEvents()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          flag: { key: flagKey },
          evaluation_count: 1,
          runtime_default_used: true,
          error: { message: 'TYPE_MISMATCH' },
          ...expectedContext(),
        }),
        expect.objectContaining({
          flag: { key: flagKey },
          evaluation_count: 2,
          runtime_default_used: true,
          error: { message: 'GENERAL' },
          ...expectedContext(),
        }),
      ])
    )
    expect(evaluationEvents()).toHaveLength(2)
    expect(rumEvaluation).not.toHaveBeenCalled()
    expect(fetchMock.mock.calls.filter(([url]) => url.includes('/exposures'))).toHaveLength(0)
  })

  describe.each(['before', 'after'] as const)('errors from %s hooks', (stage) => {
    it.each(['private@example.com', 123])('normalizes custom error code %j in telemetry only', (code) => {
      client.addHooks({
        [stage]: () => {
          throw Object.assign(new Error('Hook failed for private@example.com'), { code })
        },
      })

      expect(client.getBooleanDetails(flagKey, false)).toMatchObject({
        value: false,
        reason: 'ERROR',
        errorCode: code,
        errorMessage: 'Hook failed for private@example.com',
      })
      jest.advanceTimersByTime(31_000)

      const events = evaluationEvents()
      expect(events).toEqual([
        expect.objectContaining({
          flag: { key: flagKey },
          evaluation_count: 1,
          runtime_default_used: true,
          error: { message: 'GENERAL' },
          ...expectedContext(),
        }),
      ])
      expect(JSON.stringify(events)).not.toContain('private@example.com')
      expect(rumEvaluation).not.toHaveBeenCalled()
      expect(fetchMock.mock.calls.filter(([url]) => url.includes('/exposures'))).toHaveLength(0)
    })
  })

  it('does not track a discarded assignment or deduplicate its later successful exposure', () => {
    // Global after hooks run after provider and client after hooks.
    OpenFeature.addHooks({
      after: () => {
        throw new Error('after hook failed')
      },
    })

    expect(client.getBooleanDetails(flagKey, false)).toMatchObject({
      value: false,
      reason: 'ERROR',
      errorCode: 'GENERAL',
    })
    jest.advanceTimersByTime(31_000)

    expect(evaluationEvents()).toEqual([
      expect.objectContaining({
        flag: { key: flagKey },
        environment,
        evaluation_count: 1,
        runtime_default_used: true,
        error: { message: 'GENERAL' },
        targeting_key: expectedContext().targeting_key,
      }),
    ])
    expect(rumEvaluation).not.toHaveBeenCalled()
    expect(fetchMock.mock.calls.filter(([url]) => url.includes('/exposures'))).toHaveLength(0)

    OpenFeature.clearHooks()
    fetchMock.mockClear()
    expect(client.getBooleanValue(flagKey, false)).toBe(true)
    jest.advanceTimersByTime(31_000)

    expect(rumEvaluation).toHaveBeenCalledWith(flagKey, variant)
    expect(fetchMock.mock.calls.filter(([url]) => url.includes('/exposures'))).toHaveLength(1)
    expect(evaluationEvents()).toEqual([
      expect.objectContaining({
        flag: { key: flagKey },
        variant: { key: variant },
        evaluation_count: 1,
        runtime_default_used: false,
      }),
    ])
  })

  it('attributes a discarded result to the evaluated subject and environment after a context change', async () => {
    await OpenFeature.setContext(domain, { targetingKey: 'subject-b', country: 'US' })
    OpenFeature.addHooks({
      after: () => {
        throw new Error('after hook failed')
      },
    })

    const details = client.getBooleanDetails(flagKey, false)
    expect(details).toMatchObject({ value: false, reason: 'ERROR', errorCode: 'GENERAL' })
    expect(details.flagMetadata).toEqual({})
    jest.advanceTimersByTime(31_000)

    const [event] = evaluationEvents()
    expect(event).toMatchObject({ flag: { key: flagKey }, environment, runtime_default_used: true })
    expect(event.targeting_key).toBe(`sha256_${createHash('sha256').update('subject-b').digest('hex')}`)
    OpenFeature.clearHooks()
  })

  it('preserves the successful result and other tracking when RUM tracking throws', () => {
    rumEvaluation.mockImplementationOnce(() => {
      throw new Error('RUM unavailable')
    })
    const finallyHook = jest.fn()
    OpenFeature.addHooks({ finally: finallyHook })

    const details = client.getBooleanDetails(flagKey, false)
    expect(details).toMatchObject({ value: true, variant })
    expect(details.errorCode).toBeUndefined()
    expect(finallyHook).toHaveBeenCalledTimes(1)
    expect(finallyHook.mock.calls[0][1]).toBe(details)
    jest.advanceTimersByTime(31_000)

    expect(evaluationEvents()).toEqual([
      expect.objectContaining({
        evaluation_count: 1,
        runtime_default_used: false,
        variant: { key: variant },
      }),
    ])
    expect(evaluationEvents()[0].error).toBeUndefined()
    expect(fetchMock.mock.calls.filter(([url]) => url.includes('/exposures'))).toHaveLength(1)
  })

  function evaluationEvents(): FlagEvaluationEvent[] {
    return fetchMock.mock.calls
      .filter(([url]) => url.includes('/flagevaluation'))
      .flatMap(([, request]) =>
        request.body
          .trim()
          .split('\n')
          .map((line: string) => JSON.parse(line))
      )
  }

  function expectedContext() {
    return {
      targeting_key: `sha256_${createHash('sha256')
        .update(kind === 'core' ? 'core-user' : 'rum-user')
        .digest('hex')}`,
      context: expect.not.objectContaining({ evaluation: expect.anything() }),
    }
  }
})
