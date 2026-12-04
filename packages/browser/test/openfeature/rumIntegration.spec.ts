import { getGlobalObject } from '@datadog/browser-core'
import type { PrecomputedFlag } from '@datadog/flagging-core'
import { ErrorCode, type EvaluationDetails, type FlagValue, type HookContext } from '@openfeature/web-sdk'
import {
  EXTENDED_EVALUATION_DETAILS_METADATA_KEY,
  encodeExtendedEvaluationDetails,
} from '../../../core/src/evaluation/extended-evaluation-details'
import { bindPrecomputedDependencyEvaluations } from '../../../core/src/evaluation/precomputed-dependencies'
import type { DDRum } from '../../src/openfeature/rumIntegration'
import { createRumTrackingHook, enrichEvaluationContextWithRumUser } from '../../src/openfeature/rumIntegration'

describe('createRumTrackingHook', () => {
  const mockHookContext = {} as HookContext

  const makeDetails = (flagKey: string, variantKey: string, variantValue: FlagValue): EvaluationDetails<FlagValue> =>
    ({
      flagKey,
      variant: variantKey,
      value: variantValue,
      flagMetadata: { __dd_observe_full_evaluation_data: true },
    }) as EvaluationDetails<FlagValue>

  afterEach(() => {
    const globalObject = getGlobalObject<{ DD_RUM?: DDRum }>()
    delete globalObject.DD_RUM
  })

  it('should call DD_RUM.addFeatureFlagEvaluation with the variant key when DD_RUM is present', () => {
    const mockAddFeatureFlagEvaluation = jest.fn()
    const globalObject = getGlobalObject<{ DD_RUM?: DDRum }>()
    globalObject.DD_RUM = { addFeatureFlagEvaluation: mockAddFeatureFlagEvaluation }

    const hook = createRumTrackingHook()
    expect(hook.after).toBeUndefined()
    hook.finally!(mockHookContext, makeDetails('test-flag', 'variant-a', true))

    expect(mockAddFeatureFlagEvaluation).toHaveBeenCalledWith('test-flag', 'variant-a')
  })

  it('tracks only dependencies present in the selected assignment before the root', () => {
    const mockAddFeatureFlagEvaluation = jest.fn()
    getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM = { addFeatureFlagEvaluation: mockAddFeatureFlagEvaluation }
    const details = makeDetails('root', 'root-on', true)
    details.flagMetadata = { __dd_observe_full_evaluation_data: true }
    const flags = {
      selected: {
        allocationKey: 'selected-allocation',
        variationKey: 'selected-on',
        variationType: 'boolean',
        variationValue: true,
        reason: 'TARGETING_MATCH',
        doLog: false,
      },
      rejected: {
        allocationKey: 'rejected-allocation',
        variationKey: 'rejected-on',
        variationType: 'boolean',
        variationValue: true,
        reason: 'TARGETING_MATCH',
        doLog: true,
      },
    } satisfies Record<string, PrecomputedFlag>
    bindPrecomputedDependencyEvaluations(
      details.flagMetadata,
      [
        { flagKey: 'selected', isPresentInAssignment: true },
        { flagKey: 'rejected', isPresentInAssignment: false },
      ],
      flags
    )

    createRumTrackingHook().finally!(mockHookContext, details)

    expect(mockAddFeatureFlagEvaluation.mock.calls).toEqual([
      ['selected', 'selected-on'],
      ['root', 'root-on'],
    ])
  })

  it.each([
    ['NONE', false],
    ['ANONYMOUS', true],
    ['PSEUDONYMOUS', true],
    ['FULL', true],
  ] as const)('tracks root and rehydrated parent RUM annotations for evaluation policy %s: %s', (policy, tracks) => {
    const addFeatureFlagEvaluation = jest.fn()
    getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM = { addFeatureFlagEvaluation }
    const details = makeDetails('root', 'root-on', true)
    details.flagMetadata = {
      '__dd_telemetry_policy.evaluations': policy,
      '__dd_telemetry_policy.exposures': 'FULL',
    }
    bindPrecomputedDependencyEvaluations(details.flagMetadata, [{ flagKey: 'parent', isPresentInAssignment: true }], {
      parent: {
        allocationKey: 'parent-allocation',
        variationKey: 'parent-on',
        variationType: 'boolean',
        variationValue: true,
        reason: 'TARGETING_MATCH',
        doLog: false,
      },
    })

    createRumTrackingHook().finally!(mockHookContext, details)

    expect(addFeatureFlagEvaluation.mock.calls).toEqual(
      tracks
        ? [
            ['parent', 'parent-on'],
            ['root', 'root-on'],
          ]
        : []
    )
  })

  it.each([{ errorCode: ErrorCode.GENERAL }, { reason: 'ERROR' }])(
    'does not record a failed parent as a successful RUM annotation: %j',
    (failure) => {
      const addFeatureFlagEvaluation = jest.fn()
      getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM = { addFeatureFlagEvaluation }
      const details = makeDetails('root', 'root-on', true)
      details.flagMetadata = {
        [EXTENDED_EVALUATION_DETAILS_METADATA_KEY]: encodeExtendedEvaluationDetails({
          version: 1,
          parentEvaluations: [
            {
              flagKey: 'failed-parent',
              value: true,
              valueType: 'boolean',
              variant: 'parent-on',
              reason: 'TARGETING_MATCH',
              doLog: false,
              isPresentInAssignment: true,
              ...failure,
            },
          ],
        })!,
      }

      createRumTrackingHook().finally!(mockHookContext, details)

      expect(addFeatureFlagEvaluation).toHaveBeenCalledTimes(1)
      expect(addFeatureFlagEvaluation).toHaveBeenCalledWith('root', 'root-on')
    }
  )

  it('continues dependencies and the root when one RUM recording throws', () => {
    const addFeatureFlagEvaluation = jest.fn().mockImplementationOnce(() => {
      throw new Error('RUM unavailable')
    })
    getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM = { addFeatureFlagEvaluation }
    const details = makeDetails('root', 'root-on', true)
    details.flagMetadata = { __dd_observe_full_evaluation_data: true }
    bindPrecomputedDependencyEvaluations(
      details.flagMetadata,
      [
        { flagKey: 'first', isPresentInAssignment: true },
        { flagKey: 'second', isPresentInAssignment: true },
      ],
      {
        first: {
          allocationKey: 'first-allocation',
          variationKey: 'first-on',
          variationType: 'boolean',
          variationValue: true,
          reason: 'TARGETING_MATCH',
          doLog: false,
        },
        second: {
          allocationKey: 'second-allocation',
          variationKey: 'second-on',
          variationType: 'boolean',
          variationValue: true,
          reason: 'TARGETING_MATCH',
          doLog: false,
        },
      }
    )

    createRumTrackingHook().finally!(mockHookContext, details)

    expect(addFeatureFlagEvaluation.mock.calls).toEqual([
      ['first', 'first-on'],
      ['second', 'second-on'],
      ['root', 'root-on'],
    ])
  })

  it('should be a no-op when DD_RUM is absent', () => {
    const hook = createRumTrackingHook()
    expect(() => hook.finally!(mockHookContext, makeDetails('test-flag', 'variant-a', 'foo-bar-baz'))).not.toThrow()
  })

  it('should detect DD_RUM that loads after hook creation (lazy detection)', () => {
    const hook = createRumTrackingHook()

    // First call: DD_RUM not yet loaded
    hook.finally!(mockHookContext, makeDetails('flag-1', 'variant-key-a', 'foo-bar-baz'))

    // Now DD_RUM loads
    const mockAddFeatureFlagEvaluation = jest.fn()
    const globalObject = getGlobalObject<{ DD_RUM?: DDRum }>()
    globalObject.DD_RUM = { addFeatureFlagEvaluation: mockAddFeatureFlagEvaluation }

    // Second call: should pick up DD_RUM
    hook.finally!(mockHookContext, makeDetails('flag-2', 'variant-key-b', 'qux-quux-quuz'))

    expect(mockAddFeatureFlagEvaluation).toHaveBeenCalledTimes(1)
    expect(mockAddFeatureFlagEvaluation).toHaveBeenCalledWith('flag-2', 'variant-key-b')
  })

  it('should not call addFeatureFlagEvaluation when variant is null', () => {
    const mockAddFeatureFlagEvaluation = jest.fn()
    const globalObject = getGlobalObject<{ DD_RUM?: DDRum }>()
    globalObject.DD_RUM = { addFeatureFlagEvaluation: mockAddFeatureFlagEvaluation }

    const hook = createRumTrackingHook()
    hook.finally!(mockHookContext, {
      flagKey: 'test-flag',
      variant: undefined,
      value: 'default',
    } as EvaluationDetails<FlagValue>)

    expect(mockAddFeatureFlagEvaluation).not.toHaveBeenCalled()
  })

  it.each([{ errorCode: ErrorCode.GENERAL }, { reason: 'ERROR' }])(
    'suppresses the entire dependency graph when the root is an error: %j',
    (errorDetails) => {
      const mockAddFeatureFlagEvaluation = jest.fn()
      getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM = {
        addFeatureFlagEvaluation: mockAddFeatureFlagEvaluation,
      }

      const flagMetadata = { __dd_observe_full_evaluation_data: true }
      const details = {
        ...makeDetails('test-flag', 'variant-a', true),
        flagMetadata,
        ...errorDetails,
      }
      bindPrecomputedDependencyEvaluations(flagMetadata, [{ flagKey: 'parent', isPresentInAssignment: true }], {
        parent: {
          allocationKey: 'parent-allocation',
          variationKey: 'parent-on',
          variationType: 'boolean',
          variationValue: true,
          reason: 'TARGETING_MATCH',
          doLog: true,
        },
      })

      createRumTrackingHook().finally!(mockHookContext, details)

      expect(mockAddFeatureFlagEvaluation).not.toHaveBeenCalled()
    }
  )

  it('should be a no-op when DD_RUM exists but lacks addFeatureFlagEvaluation', () => {
    const globalObject = getGlobalObject<{ DD_RUM?: Partial<DDRum> }>()
    globalObject.DD_RUM = {} as DDRum

    const hook = createRumTrackingHook()
    expect(() => hook.finally!(mockHookContext, makeDetails('test-flag', 'variant-key-a', 'foo-bar-baz'))).not.toThrow()
  })

  it('should pass the variant key, not the value', () => {
    const mockAddFeatureFlagEvaluation = jest.fn()
    const globalObject = getGlobalObject<{ DD_RUM?: DDRum }>()
    globalObject.DD_RUM = { addFeatureFlagEvaluation: mockAddFeatureFlagEvaluation }

    const hook = createRumTrackingHook()

    const details = makeDetails('my-flag', 'variant-key-a', true)
    hook.finally!(mockHookContext, details)

    expect(mockAddFeatureFlagEvaluation).toHaveBeenCalledWith('my-flag', 'variant-key-a')
  })

  describe('RUM user context', () => {
    it('should add flat primitive user properties to the evaluation context', () => {
      const globalObject = getGlobalObject<{ DD_RUM?: DDRum }>()
      globalObject.DD_RUM = {
        addFeatureFlagEvaluation: jest.fn(),
        getUser: () => ({
          id: 'rum-user',
          user_email: 'rum@example.com',
          company_name: 'Example, Inc.',
          age: 42,
          active: true,
          profile: { plan: 'enterprise' },
          roles: ['admin'],
        }),
      }

      expect(
        enrichEvaluationContextWithRumUser({
          targetingKey: 'explicit-user',
          user_email: 'explicit@example.com',
          request_attribute: 'request-value',
        })
      ).toEqual({
        targetingKey: 'explicit-user',
        user_email: 'explicit@example.com',
        company_name: 'Example, Inc.',
        age: 42,
        active: true,
        request_attribute: 'request-value',
      })
    })

    it('should preserve context when RUM user lookup is unavailable', () => {
      const context = { targetingKey: 'explicit-user' }
      expect(enrichEvaluationContextWithRumUser(context)).toBe(context)

      const globalObject = getGlobalObject<{ DD_RUM?: DDRum }>()
      globalObject.DD_RUM = {
        addFeatureFlagEvaluation: jest.fn(),
        getUser: () => {
          throw new Error('RUM is not initialized')
        },
      }
      expect(enrichEvaluationContextWithRumUser(context)).toBe(context)
    })
  })
})
