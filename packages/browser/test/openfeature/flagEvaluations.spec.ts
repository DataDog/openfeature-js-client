import { createBatch, createFlushController } from '@datadog/browser-core'
import { encodeExtendedEvaluationDetails, FlagEvaluationAggregator } from '@datadog/flagging-core'
import { ErrorCode, type EvaluationDetails, type HookContext } from '@openfeature/web-sdk'
import { validateAndBuildFlaggingTrackingConfiguration } from '../../src/domain/configuration'
import { createFlagEvalEVPHook } from '../../src/openfeature/flagEvaluations'
import { createFlagEvaluationTransport } from '../../src/openfeature/flagEvaluationTransport'

const mockConfiguration = validateAndBuildFlaggingTrackingConfiguration({
  clientToken: 'tracking-token',
  flagEvaluationTrackingInterval: 1000,
  applicationId: 'test-app-id',
  service: 'test-service',
})!

jest.mock('@datadog/browser-core', () => ({
  ...jest.requireActual('@datadog/browser-core'),
  addTelemetryDebug: jest.fn(),
  createBatch: jest.fn(({ flushController }) => ({
    flushController,
    add: jest.fn(),
    stop: jest.fn(),
  })),
  createFlushController: jest.fn(() => ({
    preparePageExitFlushObservable: new (jest.requireActual('@datadog/browser-core').Observable)(),
  })),
  createHttpRequest: jest.fn(),
  createIdentityEncoder: jest.fn(),
  createPageMayExitObservable: jest.fn(() => ({
    subscribe: jest.fn(() => ({ unsubscribe: jest.fn() })),
  })),
  Observable: jest.fn().mockImplementation(() => ({ notify: jest.fn() })),
}))

describe('createFlagEvalEVPHook', () => {
  let hook: ReturnType<typeof createFlagEvalEVPHook> | undefined

  beforeEach(() => {
    jest.useFakeTimers()
    hook = undefined
  })

  afterEach(() => {
    try {
      hook?.shutdown()
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      jest.restoreAllMocks()
      jest.useRealTimers()
    }
  })

  it('should create a hook that tracks flag evaluations', () => {
    hook = createFlagEvalEVPHook(mockConfiguration)

    expect(hook).toBeDefined()
    expect(hook.after).toBeUndefined()
    expect(hook.finally).toBeDefined()
  })

  it.each(['owned', 'shared'] as const)(
    'keeps periodic aggregation running after page-exit preparation with an %s transport',
    (ownership) => {
      const sharedTransport = ownership === 'shared' ? createFlagEvaluationTransport(mockConfiguration) : undefined
      hook = createFlagEvalEVPHook(mockConfiguration, undefined, undefined, sharedTransport)
      const batch = jest.mocked(createBatch).mock.results.slice(-1)[0].value
      const preparation = jest.mocked(createFlushController).mock.results.slice(-1)[0]
        .value.preparePageExitFlushObservable
      const context = {
        flagKey: 'test-flag',
        defaultValue: false,
        context: { targetingKey: 'user123' },
      } as HookContext
      const details: EvaluationDetails<boolean> = {
        flagKey: 'test-flag',
        value: true,
        variant: 'on',
        reason: 'STATIC',
        flagMetadata: { __dd_observe_full_evaluation_data: false },
      }
      const evaluate = () => hook!.finally!(context, details)

      evaluate()
      preparation.notify('visibility_hidden')
      expect(batch.add).toHaveBeenCalledTimes(1)
      expect(batch.add.mock.calls[0][0].evaluation_count).toBe(1)

      // Neither returning to a visible page nor canceling navigation recreates the hook.
      // Each subsequent evaluation must still reach the batch on the original timer.
      for (const reason of ['visibility_hidden', 'before_unload'] as const) {
        const previousCount = batch.add.mock.calls.length
        preparation.notify(reason)
        expect(batch.add).toHaveBeenCalledTimes(previousCount)
        evaluate()
        jest.advanceTimersByTime(999)
        expect(batch.add).toHaveBeenCalledTimes(previousCount)
        jest.advanceTimersByTime(1)
        expect(batch.add).toHaveBeenCalledTimes(previousCount + 1)
        expect(batch.add.mock.calls.slice(-1)[0][0].evaluation_count).toBe(1)
      }

      evaluate()
      hook.shutdown()
      expect(batch.add).toHaveBeenCalledTimes(4)
      expect(batch.stop).toHaveBeenCalledTimes(ownership === 'owned' ? 1 : 0)
      expect(jest.getTimerCount()).toBe(0)
      const stoppedCount = batch.add.mock.calls.length
      preparation.notify('before_unload')
      jest.advanceTimersByTime(2000)
      expect(batch.add).toHaveBeenCalledTimes(stoppedCount)
      hook = undefined
      sharedTransport?.stop()
    }
  )

  it.each([
    { errorCode: undefined, errorMessage: undefined, expectedError: undefined },
    ...Object.values(ErrorCode).map((errorCode) => ({
      errorCode,
      errorMessage: 'Invalid user private@example.com',
      expectedError: errorCode,
    })),
    { errorCode: ErrorCode.TYPE_MISMATCH, errorMessage: '', expectedError: ErrorCode.TYPE_MISMATCH },
    { errorCode: ErrorCode.PROVIDER_NOT_READY, errorMessage: undefined, expectedError: ErrorCode.PROVIDER_NOT_READY },
  ])('tracks evaluation details in finally: $expectedError', ({ errorCode, errorMessage, expectedError }) => {
    const mockContext: HookContext = {
      flagKey: 'test-flag',
      defaultValue: true,
      flagValueType: 'boolean' as any,
      context: {
        targetingKey: 'user123',
      },
      clientMetadata: {
        name: 'test-client',
        providerMetadata: {
          name: 'test-provider',
        },
      },
      providerMetadata: {
        name: 'test-provider',
      },
      logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      } as any,
      hookData: {
        set: jest.fn(),
        get: jest.fn(),
        has: jest.fn(),
        delete: jest.fn(),
        clear: jest.fn(),
      } as any,
    }

    const mockDetails: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: true,
      variant: errorCode ? undefined : 'variant-a',
      reason: errorCode ? 'ERROR' : 'TARGETING_MATCH',
      errorCode,
      errorMessage,
      flagMetadata: {
        allocationKey: 'allocation-123',
        targetingRuleKey: 'rule-456',
      },
    }

    const effectiveContext = {
      targetingKey: 'rum-user',
      user_email: 'rum@example.com',
      dd_assignment_token: 'private-assignment-token',
    }
    const addEvaluationSpy = jest.spyOn(FlagEvaluationAggregator.prototype, 'addDatadogEvaluation')
    hook = createFlagEvalEVPHook(mockConfiguration, () => effectiveContext)

    expect(() => {
      hook?.finally?.(mockContext, mockDetails)
    }).not.toThrow()
    expect(addEvaluationSpy).toHaveBeenCalledTimes(1)
    expect(addEvaluationSpy).toHaveBeenCalledWith(
      { targetingKey: 'rum-user', user_email: 'rum@example.com' },
      expect.objectContaining({
        flagKey: 'test-flag',
        value: true,
        ...(errorCode ? {} : { variant: 'variant-a' }),
        allocationKey: 'allocation-123',
      }),
      expectedError
    )
    expect(JSON.stringify(addEvaluationSpy.mock.calls)).not.toContain('private-assignment-token')
  })

  it('aggregates dependency evaluations before the root', () => {
    const context = {
      flagKey: 'root',
      defaultValue: false,
      context: { targetingKey: 'user123' },
    } as HookContext
    const envelope = encodeExtendedEvaluationDetails({
      version: 1,
      evaluatedAtMs: 1000,
      observeFullEvaluationData: false,
      parentEvaluations: [
        {
          flagKey: 'parent',
          value: true,
          valueType: 'boolean',
          variant: 'parent-on',
          reason: 'TARGETING_MATCH',
          allocationKey: 'parent-allocation',
          doLog: true,
          isPresentInAssignment: true,
          features: { values: [['parent-feature', 'yes']], evaluationEvent: [0] },
        },
      ],
    })
    if (envelope === undefined) throw new Error('test envelope failed to encode')
    const details: EvaluationDetails<boolean> = {
      flagKey: 'root',
      value: true,
      variant: 'root-on',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        allocationKey: 'root-allocation',
        __dd_extended_evaluation_details: envelope,
        __dd_eval_timestamp_ms: 1000,
        __dd_observe_full_evaluation_data: false,
      },
    }
    const addEvaluationSpy = jest.spyOn(FlagEvaluationAggregator.prototype, 'addDatadogEvaluation')
    hook = createFlagEvalEVPHook(mockConfiguration)

    hook.finally!(context, details)

    expect(addEvaluationSpy.mock.calls.map(([, record]) => record.flagKey)).toEqual(['parent', 'root'])
    expect(addEvaluationSpy.mock.calls[0][1]).toMatchObject({
      features: { evaluationEvent: { 'parent-feature': 'yes' } },
    })
  })
})
