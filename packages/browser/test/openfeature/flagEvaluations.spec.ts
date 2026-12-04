import { createBatch, createFlushController } from '@datadog/browser-core'
import { FlagEvaluationAggregator, type PrecomputedFlag } from '@datadog/flagging-core'
import { MapHookData } from '@openfeature/core'
import { ErrorCode, type EvaluationDetails, type HookContext } from '@openfeature/web-sdk'
import { bindPrecomputedDependencyEvaluations } from '../../../core/src/evaluation/precomputed-dependencies'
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
    expect(hook.after).toBeDefined()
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
        flagKey: mockDetails.flagKey,
        value: mockDetails.value,
        reason: mockDetails.reason,
        ...(mockDetails.variant === undefined ? {} : { variant: mockDetails.variant }),
        ...(expectedError === undefined ? {} : { errorCode: expectedError }),
      }),
      expectedError
    )
    expect(JSON.stringify(addEvaluationSpy.mock.calls)).not.toContain('private-assignment-token')
  })

  it('tracks ordered dependency evaluations before the root evaluation', () => {
    const flagMetadata = { allocationKey: 'root-allocation' }
    const flags = {
      parent: {
        allocationKey: 'parent-allocation',
        variationKey: 'parent-on',
        variationType: 'boolean',
        variationValue: true,
        reason: 'TARGETING_MATCH',
        doLog: true,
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
      flagMetadata,
      [
        {
          flagKey: 'parent',
          isPresentInAssignment: true,
        },
        { flagKey: 'rejected', isPresentInAssignment: false },
        { flagKey: 'no-assignment-parent', reason: 'ERROR', errorCode: 'GENERAL' },
        { flagKey: 'missing-parent', reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' },
        { flagKey: 'failed-ancestor', reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' },
      ],
      flags,
      undefined,
      undefined,
      { rootFlagKey: '', allowDependencyErrors: true }
    )
    const details: EvaluationDetails<boolean> = {
      flagKey: 'root',
      value: false,
      reason: 'ERROR',
      errorCode: ErrorCode.GENERAL,
      flagMetadata,
    }
    const context = { targetingKey: 'subject' }
    const addEvaluationSpy = jest.spyOn(FlagEvaluationAggregator.prototype, 'addDatadogEvaluation')
    hook = createFlagEvalEVPHook(mockConfiguration)

    hook.finally?.({ context } as HookContext, details)

    expect(addEvaluationSpy.mock.calls.map(([, evaluation, error]) => [evaluation.flagKey, error])).toEqual([
      ['parent', undefined],
      ['rejected', undefined],
      ['no-assignment-parent', ErrorCode.GENERAL],
      ['missing-parent', ErrorCode.FLAG_NOT_FOUND],
      ['failed-ancestor', ErrorCode.FLAG_NOT_FOUND],
      ['root', ErrorCode.GENERAL],
    ])
  })

  it('retains prerequisite telemetry when a later after hook replaces the root result', () => {
    const flagMetadata = { __dd_eval_timestamp_ms: 123, '__dd_telemetry_policy.evaluations': 'FULL' }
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
    const hookContext = {
      context: { targetingKey: 'subject' },
      hookData: new MapHookData(),
    } as unknown as HookContext
    const addEvaluationSpy = jest.spyOn(FlagEvaluationAggregator.prototype, 'addDatadogEvaluation')
    hook = createFlagEvalEVPHook(mockConfiguration)

    hook.after?.(hookContext, {
      flagKey: 'root',
      value: true,
      variant: 'root-on',
      reason: 'TARGETING_MATCH',
      flagMetadata,
    })
    hook.finally?.(hookContext, {
      flagKey: 'root',
      value: false,
      reason: 'ERROR',
      errorCode: ErrorCode.GENERAL,
      flagMetadata: {},
    })

    expect(addEvaluationSpy.mock.calls.map(([, evaluation, error]) => [evaluation.flagKey, error])).toEqual([
      ['parent', undefined],
      ['root', ErrorCode.GENERAL],
    ])
    expect(addEvaluationSpy.mock.calls.map(([, evaluation]) => evaluation.evaluatedAtMs)).toEqual([123, 123])
  })

  it('suppresses an original NONE policy when a later after hook replaces the result', () => {
    const hookContext = {
      context: { targetingKey: 'subject' },
      hookData: new MapHookData(),
    } as unknown as HookContext
    hook = createFlagEvalEVPHook(mockConfiguration)
    const batch = jest.mocked(createBatch).mock.results.slice(-1)[0].value

    hook.after?.(hookContext, {
      flagKey: 'root',
      value: true,
      variant: 'root-on',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        __dd_eval_timestamp_ms: 456,
        '__dd_telemetry_policy.evaluations': 'NONE',
      },
    })
    hook.finally?.(hookContext, {
      flagKey: 'root',
      value: false,
      reason: 'ERROR',
      errorCode: ErrorCode.GENERAL,
      flagMetadata: {},
    })
    hook.shutdown()

    expect(batch.add).not.toHaveBeenCalled()
  })

  it('emits reached parents and an errored root anonymously when a later after hook replaces the result', () => {
    const hookContext = {
      context: { targetingKey: 'subject', email: 'private@example.com' },
      hookData: new MapHookData(),
    } as unknown as HookContext
    const flagMetadata = {
      __dd_eval_timestamp_ms: 456,
      '__dd_telemetry_policy.evaluations': 'ANONYMOUS',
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
    hook = createFlagEvalEVPHook(mockConfiguration)
    const batch = jest.mocked(createBatch).mock.results.slice(-1)[0].value

    hook.after?.(hookContext, {
      flagKey: 'root',
      value: true,
      variant: 'root-on',
      reason: 'TARGETING_MATCH',
      flagMetadata,
    })
    hook.finally?.(hookContext, {
      flagKey: 'root',
      value: false,
      reason: 'ERROR',
      errorCode: ErrorCode.GENERAL,
      flagMetadata: {},
    })
    hook.shutdown()

    expect(batch.add).toHaveBeenCalledTimes(2)
    const events = batch.add.mock.calls.map(([event]: [{ flag: { key: string } }]) => event)
    expect(events.map((event: { flag: { key: string } }) => event.flag.key)).toEqual(['parent', 'root'])
    expect(events[1]).toMatchObject({ error: { message: ErrorCode.GENERAL }, runtime_default_used: true })
    for (const event of events) {
      expect(event).not.toHaveProperty('targeting_key')
      expect(event.context).not.toHaveProperty('evaluation')
    }
  })

  it('retains only policy and timestamp invariants for a replaced root', () => {
    const hookContext = {
      context: { targetingKey: 'subject' },
      hookData: new MapHookData(),
    } as unknown as HookContext
    const addEvaluationSpy = jest.spyOn(FlagEvaluationAggregator.prototype, 'addDatadogEvaluation')
    hook = createFlagEvalEVPHook(mockConfiguration)

    hook.after?.(hookContext, {
      flagKey: 'root',
      value: true,
      variant: 'successful-variant',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        __dd_eval_timestamp_ms: 789,
        __dd_allocation_key: 'discarded-allocation',
        '__dd_evaluation_feature.discarded': true,
        '__dd_telemetry_policy.evaluations': 'FULL',
      },
    })
    hook.finally?.(hookContext, {
      flagKey: 'root',
      value: false,
      reason: 'ERROR',
      errorCode: ErrorCode.GENERAL,
      flagMetadata: {},
    })

    const root = addEvaluationSpy.mock.calls[0][1]
    expect(root).toMatchObject({
      flagKey: 'root',
      value: false,
      reason: 'ERROR',
      errorCode: ErrorCode.GENERAL,
      evaluatedAtMs: 789,
      telemetryPolicy: { evaluations: 'FULL', exposures: 'FULL' },
    })
    expect(root).not.toHaveProperty('variant')
    expect(root).not.toHaveProperty('allocationKey')
    expect(root).not.toHaveProperty('features')
  })
})
