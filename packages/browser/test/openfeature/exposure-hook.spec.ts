import { getGlobalObject, INTAKE_SITE_STAGING } from '@datadog/browser-core'
import { FlagEvaluationAggregator } from '@datadog/flagging-core'
import { ErrorCode, type EvaluationContext, type HookContext, OpenFeature } from '@openfeature/web-sdk'
import { IDBFactory } from 'fake-indexeddb'
import type { FlaggingInitConfiguration } from '../../src/domain/configuration'
import { type ExposureEvaluation, ExposureHook } from '../../src/openfeature/exposure-hook'
import { DatadogProvider } from '../../src/openfeature/provider'
import type { DDRum } from '../../src/openfeature/rumIntegration'

describe('ExposureHook', () => {
  let fetchMock: jest.Mock
  let originalFetch: typeof global.fetch

  const context = { targetingKey: 'hook-user' }
  const baseProviderConfig: FlaggingInitConfiguration = {
    clientToken: 'test-client-token',
    applicationId: 'test-app-id',
    env: 'test',
    site: INTAKE_SITE_STAGING,
  }

  const precomputedResponse = () => ({
    ok: true,
    text: async () =>
      JSON.stringify({
        data: {
          attributes: {
            createdAt: '2026-10-26T00:00:00Z',
            flags: {
              'holdout-flag': {
                allocationKey: 'holdout-allocation',
                variationKey: 'control',
                variationType: 'BOOLEAN',
                variationValue: false,
                reason: 'TARGETING_MATCH',
                doLog: true,
                serialId: 1001,
                features: [
                  { key: 'holdout.key', value: '06ad', destinations: ['HOOK'] },
                  { key: 'holdout.assignment_group', value: 'status_quo', destinations: ['HOOK'] },
                  { key: 'holdout.should_include_in_holdout_analysis', value: false, destinations: ['HOOK'] },
                  { key: 'exposure.only', value: 'exposed', destinations: ['EXPOSURE'] },
                  { key: 'evaluation.only', value: 7, destinations: ['EVALUATION'] },
                ],
              },
              'error-reason-flag': {
                allocationKey: 'error-allocation',
                variationKey: 'on',
                variationType: 'BOOLEAN',
                variationValue: true,
                reason: 'ERROR',
                doLog: true,
                serialId: 1002,
              },
              'silent-flag': {
                allocationKey: 'silent-allocation',
                variationKey: 'on',
                variationType: 'BOOLEAN',
                variationValue: true,
                reason: 'TARGETING_MATCH',
                doLog: false,
              },
              'dependency-parent': {
                allocationKey: 'parent-allocation',
                variationKey: 'parent-on',
                variationType: 'BOOLEAN',
                variationValue: true,
                reason: 'TARGETING_MATCH',
                doLog: true,
                features: [
                  { key: 'dependency.hook', value: 'parent', destinations: ['HOOK'] },
                  { key: 'dependency.exposure', value: 2, destinations: ['EXPOSURE'] },
                  { key: 'dependency.evaluation', value: true, destinations: ['EVALUATION'] },
                ],
              },
              'dependency-silent-parent': {
                allocationKey: 'silent-parent-allocation',
                variationKey: 'silent-parent-on',
                variationType: 'BOOLEAN',
                variationValue: true,
                reason: 'TARGETING_MATCH',
                doLog: false,
              },
              'dependency-rejected-parent': {
                allocationKey: 'rejected-parent-allocation',
                variationKey: 'rejected-parent-on',
                variationType: 'BOOLEAN',
                variationValue: true,
                reason: 'TARGETING_MATCH',
                doLog: true,
              },
              'dependent-root': {
                allocationKey: 'dependent-root-allocation',
                variationKey: 'root-on',
                variationType: 'BOOLEAN',
                variationValue: true,
                reason: 'TARGETING_MATCH',
                doLog: true,
                dependencyEvaluations: [
                  { flagKey: 'dependency-parent', isPresentInAssignment: true },
                  { flagKey: 'dependency-silent-parent', isPresentInAssignment: true },
                  { flagKey: 'dependency-rejected-parent', isPresentInAssignment: false },
                ],
              },
              'dependent-silent-root': {
                allocationKey: 'dependent-silent-root-allocation',
                variationKey: 'root-on',
                variationType: 'BOOLEAN',
                variationValue: true,
                reason: 'TARGETING_MATCH',
                doLog: false,
                dependencyEvaluations: [{ flagKey: 'dependency-parent', isPresentInAssignment: true }],
              },
            },
          },
        },
      }),
  })

  async function startProvider(evaluationContext: EvaluationContext = context) {
    fetchMock.mockImplementation((url: string) => {
      if (url.toString().includes('exposures')) {
        return Promise.resolve({ ok: true, status: 200 })
      }
      return Promise.resolve(precomputedResponse())
    })
    const provider = new DatadogProvider(baseProviderConfig)
    await OpenFeature.setContext(evaluationContext)
    await OpenFeature.setProviderAndWait(provider)
    return provider
  }

  beforeAll(() => {
    originalFetch = global.fetch
    fetchMock = jest.fn()
    global.fetch = fetchMock
    jest.useFakeTimers()
  })

  afterAll(() => {
    global.fetch = originalFetch
    jest.useRealTimers()
  })

  beforeEach(async () => {
    await OpenFeature.clearProviders()
    await OpenFeature.clearContext()
    OpenFeature.clearHandlers()
    OpenFeature.clearHooks()
    delete getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM
    globalThis.indexedDB = new IDBFactory()
    await Promise.resolve()
    fetchMock.mockReset()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'debug').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('hands each evaluation to the callback with the exposure decision', async () => {
    await startProvider()
    const evaluations: ExposureEvaluation[] = []
    OpenFeature.addHooks(new ExposureHook((evaluation) => evaluations.push(evaluation)))
    const client = OpenFeature.getClient()

    client.getBooleanValue('holdout-flag', true)
    client.getBooleanValue('holdout-flag', true)

    expect(evaluations).toHaveLength(2)
    const [first, second] = evaluations
    expect(first.isExposure()).toBe(true)
    expect(first.isCacheHit()).toBe(false)
    expect(first.shouldSend()).toBe(true)
    expect(second.isExposure()).toBe(true)
    expect(second.isCacheHit()).toBe(true)
    expect(second.shouldSend()).toBe(false)
  })

  it('exposes the evaluation fields and only the HOOK features, frozen', async () => {
    await startProvider()
    const evaluations: ExposureEvaluation[] = []
    OpenFeature.addHooks(new ExposureHook((evaluation) => evaluations.push(evaluation)))
    const client = OpenFeature.getClient()

    client.getBooleanDetails('holdout-flag', true)

    const [evaluation] = evaluations
    expect(evaluation.flagKey).toBe('holdout-flag')
    expect(evaluation.variant).toBe('control')
    expect(evaluation.allocation).toBe('holdout-allocation')
    expect(evaluation.targetingKey).toBe('hook-user')
    expect(evaluation.context).toMatchObject({ targetingKey: 'hook-user' })
    expect(evaluation.details.value).toBe(false)
    expect(evaluation.getFeatures()).toEqual({
      'holdout.key': '06ad',
      'holdout.assignment_group': 'status_quo',
      'holdout.should_include_in_holdout_analysis': false,
    })
    expect(Object.isFrozen(evaluation.getFeatures())).toBe(true)
  })

  it('is not an exposure for errors and allocations that do not log', async () => {
    await startProvider()
    const evaluations: ExposureEvaluation[] = []
    OpenFeature.addHooks(new ExposureHook((evaluation) => evaluations.push(evaluation)))
    const client = OpenFeature.getClient()

    client.getBooleanValue('missing-flag', true)
    client.getBooleanValue('silent-flag', false)

    expect(evaluations).toHaveLength(2)
    expect(evaluations[0].isExposure()).toBe(false)
    expect(evaluations[0].isCacheHit()).toBe(false)
    expect(evaluations[0].shouldSend()).toBe(false)
    expect(evaluations[1].isExposure()).toBe(false)
    expect(evaluations[1].shouldSend()).toBe(false)
  })

  it('is not an exposure for an assignment whose reason is ERROR', async () => {
    await startProvider()
    const evaluations: ExposureEvaluation[] = []
    OpenFeature.addHooks(new ExposureHook((evaluation) => evaluations.push(evaluation)))
    const client = OpenFeature.getClient()

    const errored = client.getBooleanDetails('error-reason-flag', false)
    client.getBooleanDetails('holdout-flag', true)

    expect(errored.flagMetadata?.__dd_exposure_cache_hit).toBeUndefined()
    expect(evaluations[0].isExposure()).toBe(false)
    expect(evaluations[0].shouldSend()).toBe(false)
    expect(evaluations[1].shouldSend()).toBe(true)
  })

  it('keeps the allocation fact separate from telemetry policy', async () => {
    const provider = await startProvider()
    const evaluations: ExposureEvaluation[] = []
    new ExposureHook((evaluation) => evaluations.push(evaluation)).finally(
      {
        context: { targetingKey: 'subject' },
        providerMetadata: provider.metadata,
      } as HookContext,
      {
        flagKey: 'policy-disabled',
        value: true,
        variant: 'on',
        reason: 'TARGETING_MATCH',
        flagMetadata: {
          __dd_allocation_key: 'allocation',
          __dd_do_log: true,
          __dd_exposure_cache_hit: false,
          '__dd_telemetry_policy.exposures': 'NONE',
        },
      }
    )

    expect(evaluations[0].isExposure()).toBe(true)
    expect(evaluations[0].isCacheHit()).toBe(false)
    expect(evaluations[0].shouldSend()).toBe(false)
  })

  it('keeps the public BYOL hook root-only', async () => {
    await startProvider()
    const evaluations: ExposureEvaluation[] = []
    OpenFeature.addHooks(new ExposureHook((evaluation) => evaluations.push(evaluation)))
    const client = OpenFeature.getClient()

    client.getBooleanDetails('dependent-root', false)

    expect(evaluations.map((evaluation) => evaluation.flagKey)).toEqual(['dependent-root'])
    expect(evaluations.map((evaluation) => evaluation.isExposure())).toEqual([true])
    expect(evaluations.map((evaluation) => evaluation.shouldSend())).toEqual([true])
    expect(evaluations[0].details.value).toBe(true)
  })

  it('uses the root provider-bound RUM subject for dependency callbacks', async () => {
    getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM = {
      addFeatureFlagEvaluation: jest.fn(),
      getUser: () => ({ id: 'rum-user', plan: 'pro' }),
    }
    await startProvider({})
    const evaluations: ExposureEvaluation[] = []
    OpenFeature.addHooks(new ExposureHook((evaluation) => evaluations.push(evaluation)))

    OpenFeature.getClient().getBooleanDetails('dependent-root', false)

    expect(evaluations.map((evaluation) => evaluation.targetingKey)).toEqual(['rum-user'])
    expect(evaluations[0].context).toMatchObject({ targetingKey: 'rum-user', plan: 'pro' })
  })

  it('delivers an unbound evaluation when the hook context is unreadable', async () => {
    const provider = await startProvider()
    const callback = jest.fn()
    const hookContext = { flagKey: 'unbound', providerMetadata: provider.metadata } as HookContext
    Object.defineProperty(hookContext, 'context', {
      get: () => {
        throw new Error('context unavailable')
      },
    })

    new ExposureHook(callback).finally(hookContext, {
      flagKey: 'unbound',
      value: true,
      variant: 'on',
      reason: 'STATIC',
      flagMetadata: {},
    })

    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback.mock.calls[0][0].context).toBeUndefined()
  })

  it('continues dependency and root callbacks after one callback throws', async () => {
    await startProvider()
    const flagKeys: string[] = []
    OpenFeature.addHooks(
      new ExposureHook((evaluation) => {
        flagKeys.push(evaluation.flagKey)
        if (evaluation.flagKey === 'dependency-parent') throw new Error('callback failed')
      })
    )

    OpenFeature.getClient().getBooleanDetails('dependent-root', false)

    expect(flagKeys).toEqual(['dependent-root'])
  })

  it('keeps reached dependency telemetry when an application after hook rejects the root', async () => {
    await startProvider()
    const addEvaluation = jest.spyOn(FlagEvaluationAggregator.prototype, 'addDatadogEvaluation')
    OpenFeature.addHooks({
      after: () => {
        throw new Error('application hook failed')
      },
    })

    const details = OpenFeature.getClient().getBooleanDetails('dependent-root', false)

    expect(details.errorCode).toBe(ErrorCode.GENERAL)
    expect(addEvaluation.mock.calls.map(([, evaluation, error]) => [evaluation.flagKey, error])).toEqual([
      ['dependency-parent', undefined],
      ['dependency-silent-parent', undefined],
      ['dependency-rejected-parent', undefined],
      ['dependent-root', ErrorCode.GENERAL],
    ])
  })

  it('reports an exposed dependency when the selected root does not log', async () => {
    await startProvider()
    const evaluations: ExposureEvaluation[] = []
    OpenFeature.addHooks(new ExposureHook((evaluation) => evaluations.push(evaluation)))

    OpenFeature.getClient().getBooleanDetails('dependent-silent-root', false)

    expect(evaluations.map((evaluation) => evaluation.flagKey)).toEqual(['dependent-silent-root'])
    expect(evaluations.map((evaluation) => evaluation.isExposure())).toEqual([false])
    expect(evaluations.map((evaluation) => evaluation.shouldSend())).toEqual([false])
  })

  it('keeps customer edits to the context out of later evaluations', async () => {
    await startProvider()
    await OpenFeature.setContext({ targetingKey: 'hook-user', profile: { plan: 'pro' } })
    const evaluations: ExposureEvaluation[] = []
    OpenFeature.addHooks(
      new ExposureHook((evaluation) => {
        evaluations.push(evaluation)
        if (evaluations.length === 1) {
          evaluation.context!.targetingKey = 'different-user'
          ;(evaluation.context!.profile as Record<string, string>).plan = 'free'
        }
      })
    )
    const client = OpenFeature.getClient()

    client.getBooleanValue('holdout-flag', true)
    client.getBooleanValue('holdout-flag', true)

    expect(evaluations[1].targetingKey).toBe('hook-user')
    expect(evaluations[1].context).toMatchObject({ targetingKey: 'hook-user', profile: { plan: 'pro' } })
    expect(evaluations[1].isCacheHit()).toBe(true)
  })

  it('keeps the evaluation working when the callback throws, warning once then debugging', async () => {
    await startProvider()
    OpenFeature.addHooks(
      new ExposureHook(() => {
        throw new Error('callback failure')
      })
    )
    const client = OpenFeature.getClient()

    expect(client.getBooleanValue('holdout-flag', true)).toBe(false)
    expect(client.getBooleanValue('holdout-flag', true)).toBe(false)

    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(console.debug).toHaveBeenCalledTimes(1)
  })

  it('throws without a callback function', () => {
    expect(() => new ExposureHook(undefined as unknown as () => void)).toThrow(TypeError)
  })
})
