import { ErrorCode, type EvaluationContext, type EvaluationDetails } from '@openfeature/core'
import { FlagEvaluationAggregator } from '../../src/configuration/flagEvaluationAggregator'

describe('FlagEvaluationAggregator', () => {
  let aggregator: FlagEvaluationAggregator
  let onFlushSpy: jest.Mock

  beforeEach(() => {
    onFlushSpy = jest.fn()
    aggregator = new FlagEvaluationAggregator(100, onFlushSpy)
    jest.useFakeTimers()
  })

  afterEach(() => {
    aggregator.stop()
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  it('should aggregate evaluations by key', () => {
    const mockContext: EvaluationContext = { targetingKey: 'user123' }
    const mockDetails: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: true,
      variant: 'variant-a',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        __dd_observe_full_evaluation_data: true,
        allocationKey: 'allocation-123',
      },
    }

    aggregator.addEvaluation(mockContext, mockDetails)
    aggregator.addEvaluation(mockContext, mockDetails)

    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        flag: { key: 'test-flag' },
        evaluation_count: 2,
        runtime_default_used: false,
        variant: { key: 'variant-a' },
        allocation: { key: 'allocation-123' },
        targeting_key: 'user123',
        timestamp: expect.any(Number),
      }),
    ])
  })

  it('should track runtime default usage', () => {
    const mockContext: EvaluationContext = { targetingKey: 'user123' }
    const mockDetails: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: false,
      reason: 'DEFAULT',
      flagMetadata: { __dd_observe_full_evaluation_data: true },
    }

    aggregator.addEvaluation(mockContext, mockDetails)

    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        flag: { key: 'test-flag' },
        evaluation_count: 1,
        runtime_default_used: true,
        targeting_key: 'user123',
        timestamp: expect.any(Number),
      }),
    ])
  })

  it('should handle errors', () => {
    const mockContext: EvaluationContext = { targetingKey: 'user123' }
    const mockDetails: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: false,
      reason: 'ERROR',
      flagMetadata: { __dd_observe_full_evaluation_data: true },
    }

    aggregator.addEvaluation(mockContext, mockDetails, 'Test error message')

    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        flag: { key: 'test-flag' },
        evaluation_count: 1,
        runtime_default_used: true,
        error: { message: 'GENERAL' },
        targeting_key: 'user123',
        timestamp: expect.any(Number),
      }),
    ])
  })

  it('should update last evaluation timestamp to differ from first evaluation timestamp on multiple evals', () => {
    const mockContext: EvaluationContext = { targetingKey: 'user123' }
    const mockDetails: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: true,
      variant: 'variant-a',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        __dd_observe_full_evaluation_data: true,
        allocationKey: 'allocation-123',
      },
    }

    // Add first evaluation
    const firstEvalTime = Date.now()
    jest.setSystemTime(firstEvalTime)
    aggregator.addEvaluation(mockContext, mockDetails)

    // Add second evaluation with different timestamp
    const secondEvalTime = firstEvalTime + 5000
    jest.setSystemTime(secondEvalTime)
    aggregator.addEvaluation(mockContext, mockDetails)

    const flushTime = secondEvalTime + 100
    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        flag: { key: 'test-flag' },
        evaluation_count: 2,
        runtime_default_used: false,
        variant: { key: 'variant-a' },
        allocation: { key: 'allocation-123' },
        targeting_key: 'user123',
        first_evaluation: firstEvalTime,
        last_evaluation: secondEvalTime,
        timestamp: flushTime,
      }),
    ])

    // Verify timestamps are different
    const flushedEvent = onFlushSpy.mock.calls[0][0][0]
    expect(flushedEvent.first_evaluation).not.toEqual(flushedEvent.last_evaluation)
    expect(flushedEvent.last_evaluation).toBeGreaterThan(flushedEvent.first_evaluation)
    expect(flushedEvent.timestamp).toEqual(flushTime)
  })

  it('should use evaluation metadata for first and last evaluation timestamps', () => {
    const mockContext: EvaluationContext = { targetingKey: 'user123' }
    const mockDetails: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: true,
      variant: 'variant-a',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        __dd_observe_full_evaluation_data: true,
        allocationKey: 'allocation-123',
        __dd_eval_timestamp_ms: 1771771771000,
      },
    }

    aggregator.addEvaluation(mockContext, mockDetails)
    aggregator.addEvaluation(mockContext, {
      ...mockDetails,
      flagMetadata: {
        __dd_observe_full_evaluation_data: true,
        allocationKey: 'allocation-123',
        __dd_eval_timestamp_ms: 1771771775000,
      },
    })

    const flushTime = 1771771779100
    jest.setSystemTime(flushTime - 100)

    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        flag: { key: 'test-flag' },
        first_evaluation: 1771771771000,
        last_evaluation: 1771771775000,
        timestamp: flushTime,
      }),
    ])
  })

  it('should fall back to current time when evaluation metadata timestamp is NaN', () => {
    const mockContext: EvaluationContext = { targetingKey: 'user123' }
    const mockDetails: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: true,
      variant: 'variant-a',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        __dd_observe_full_evaluation_data: true,
        allocationKey: 'allocation-123',
        __dd_eval_timestamp_ms: Number.NaN,
      },
    }

    const evalTime = 1771771779000
    jest.setSystemTime(evalTime)
    aggregator.addEvaluation(mockContext, mockDetails)

    const flushTime = evalTime + 100
    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        flag: { key: 'test-flag' },
        first_evaluation: evalTime,
        last_evaluation: evalTime,
        timestamp: flushTime,
      }),
    ])
  })

  it('should fire multiple events when targeting context changes but flag variant stays same', () => {
    const baseDetails: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: true,
      variant: 'variant-a', // Same variant
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        __dd_observe_full_evaluation_data: true,
        allocationKey: 'allocation-123',
      },
    }

    // First context
    const context1: EvaluationContext = { targetingKey: 'user123', country: 'US' }
    aggregator.addEvaluation(context1, baseDetails)

    // Second context with different targeting context but same variant
    const context2: EvaluationContext = { targetingKey: 'user123', country: 'CA' }
    aggregator.addEvaluation(context2, baseDetails)

    aggregator.start()
    jest.advanceTimersByTime(100)

    // Should have 2 separate events due to different targeting contexts
    expect(onFlushSpy).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          flag: { key: 'test-flag' },
          variant: { key: 'variant-a' },
          targeting_key: 'user123',
          context: { evaluation: { country: 'US' } },
          evaluation_count: 1,
        }),
        expect.objectContaining({
          flag: { key: 'test-flag' },
          variant: { key: 'variant-a' },
          targeting_key: 'user123',
          context: { evaluation: { country: 'CA' } },
          evaluation_count: 1,
        }),
      ])
    )
    expect(onFlushSpy.mock.calls[0][0]).toHaveLength(2)
  })

  it('should populate runtime_default_used from missing variant, not reason or error code alone', () => {
    const mockContext: EvaluationContext = { targetingKey: 'user123' }

    const defaultDetails: EvaluationDetails<boolean> = {
      flagKey: 'default-flag',
      value: false,
      reason: 'DEFAULT',
      flagMetadata: { __dd_observe_full_evaluation_data: true },
    }
    aggregator.addEvaluation(mockContext, defaultDetails)

    const errorDetails: EvaluationDetails<boolean> = {
      flagKey: 'error-flag',
      value: false,
      reason: 'ERROR',
      flagMetadata: { __dd_observe_full_evaluation_data: true },
    }
    aggregator.addEvaluation(mockContext, errorDetails, 'Some error')

    const targetingDetails: EvaluationDetails<boolean> = {
      flagKey: 'targeting-flag',
      value: true,
      reason: 'TARGETING_MATCH',
      variant: 'variant-a',
      flagMetadata: { __dd_observe_full_evaluation_data: true },
    }
    aggregator.addEvaluation(mockContext, targetingDetails)

    const reasonOnlyDefaultDetails: EvaluationDetails<boolean> = {
      flagKey: 'reason-only-default-flag',
      value: true,
      reason: 'DEFAULT',
      variant: 'variant-a',
      flagMetadata: { __dd_observe_full_evaluation_data: true },
    }
    aggregator.addEvaluation(mockContext, reasonOnlyDefaultDetails)

    const reasonOnlyErrorDetails: EvaluationDetails<boolean> = {
      flagKey: 'reason-only-error-flag',
      value: true,
      reason: 'ERROR',
      variant: 'variant-a',
      flagMetadata: { __dd_observe_full_evaluation_data: true },
    }
    aggregator.addEvaluation(mockContext, reasonOnlyErrorDetails)

    const generalErrorWithVariantDetails: EvaluationDetails<boolean> = {
      flagKey: 'general-error-with-variant-flag',
      value: false,
      reason: 'ERROR',
      variant: 'variant-a',
      errorCode: ErrorCode.GENERAL,
      flagMetadata: { __dd_observe_full_evaluation_data: true },
    }
    aggregator.addEvaluation(mockContext, generalErrorWithVariantDetails)

    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          flag: { key: 'default-flag' },
          runtime_default_used: true,
        }),
        expect.objectContaining({
          flag: { key: 'error-flag' },
          runtime_default_used: true,
        }),
        expect.objectContaining({
          flag: { key: 'targeting-flag' },
          runtime_default_used: false,
        }),
        expect.objectContaining({
          flag: { key: 'reason-only-default-flag' },
          runtime_default_used: false,
        }),
        expect.objectContaining({
          flag: { key: 'reason-only-error-flag' },
          runtime_default_used: false,
        }),
        expect.objectContaining({
          flag: { key: 'general-error-with-variant-flag' },
          runtime_default_used: false,
        }),
      ])
    )
  })

  it('should create separate aggregation entries for different flag/context combinations', () => {
    const baseDetails: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: true,
      variant: 'variant-a',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        __dd_observe_full_evaluation_data: true,
        allocationKey: 'allocation-123',
      },
    }

    // Same flag, different contexts
    const context1: EvaluationContext = { targetingKey: 'user1', region: 'us-east' }
    const context2: EvaluationContext = { targetingKey: 'user1', region: 'us-west' }

    // Different flag, same context
    const context3: EvaluationContext = { targetingKey: 'user1', region: 'us-east' }
    const differentFlag: EvaluationDetails<boolean> = {
      ...baseDetails,
      flagKey: 'different-flag',
    }

    // Same flag and context, different variant
    const context4: EvaluationContext = { targetingKey: 'user1', region: 'us-east' }
    const differentVariant: EvaluationDetails<boolean> = {
      ...baseDetails,
      variant: 'variant-b',
    }

    aggregator.addEvaluation(context1, baseDetails)
    aggregator.addEvaluation(context2, baseDetails)
    aggregator.addEvaluation(context3, differentFlag)
    aggregator.addEvaluation(context4, differentVariant)

    aggregator.start()
    jest.advanceTimersByTime(100)

    // Should create 4 separate events
    expect(onFlushSpy).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          flag: { key: 'test-flag' },
          variant: { key: 'variant-a' },
          context: { evaluation: { region: 'us-east' } },
          evaluation_count: 1,
        }),
        expect.objectContaining({
          flag: { key: 'test-flag' },
          variant: { key: 'variant-a' },
          context: { evaluation: { region: 'us-west' } },
          evaluation_count: 1,
        }),
        expect.objectContaining({
          flag: { key: 'different-flag' },
          variant: { key: 'variant-a' },
          context: { evaluation: { region: 'us-east' } },
          evaluation_count: 1,
        }),
        expect.objectContaining({
          flag: { key: 'test-flag' },
          variant: { key: 'variant-b' },
          context: { evaluation: { region: 'us-east' } },
          evaluation_count: 1,
        }),
      ])
    )
    expect(onFlushSpy.mock.calls[0][0]).toHaveLength(4)
  })

  it('should flush aggregated data when stopped before flush interval', () => {
    const mockContext: EvaluationContext = { targetingKey: 'user123' }
    const mockDetails: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: true,
      variant: 'variant-a',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        __dd_observe_full_evaluation_data: true,
        allocationKey: 'allocation-123',
      },
    }

    // Add evaluations but don't start timer
    aggregator.addEvaluation(mockContext, mockDetails)
    aggregator.addEvaluation(mockContext, mockDetails)

    // Start aggregator
    aggregator.start()

    // Stop before flush interval (100ms) completes
    jest.advanceTimersByTime(50)
    aggregator.stop()

    // Should flush immediately on stop
    expect(onFlushSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        flag: { key: 'test-flag' },
        evaluation_count: 2,
        variant: { key: 'variant-a' },
        allocation: { key: 'allocation-123' },
        targeting_key: 'user123',
        runtime_default_used: false,
      }),
    ])
  })

  it('should handle empty targeting context correctly', () => {
    // Context with only targetingKey
    const contextWithTargetingKeyOnly: EvaluationContext = { targetingKey: 'user123' }

    // Context with empty object values
    const contextWithEmptyValues: EvaluationContext = { targetingKey: 'user456', data: {} }

    // Context with no targetingKey
    const contextWithoutTargetingKey: EvaluationContext = { customField: 'value' }

    const baseDetails: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: true,
      variant: 'variant-a',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        __dd_observe_full_evaluation_data: true,
        allocationKey: 'allocation-123',
      },
    }

    aggregator.addEvaluation(contextWithTargetingKeyOnly, baseDetails)
    aggregator.addEvaluation(contextWithEmptyValues, baseDetails)
    aggregator.addEvaluation(contextWithoutTargetingKey, baseDetails)

    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          flag: { key: 'test-flag' },
          targeting_key: 'user123',
          evaluation_count: 1,
          // Should not have context property since no additional context data
        }),
        expect.objectContaining({
          flag: { key: 'test-flag' },
          targeting_key: 'user456',
          context: { evaluation: { data: {} } },
          evaluation_count: 1,
        }),
        expect.objectContaining({
          flag: { key: 'test-flag' },
          context: { evaluation: { customField: 'value' } },
          evaluation_count: 1,
          // Should not have targeting_key property
        }),
      ])
    )
    expect(onFlushSpy.mock.calls[0][0]).toHaveLength(3)
  })
})

describe('evaluation features', () => {
  let aggregator: FlagEvaluationAggregator
  let onFlushSpy: jest.Mock

  beforeEach(() => {
    onFlushSpy = jest.fn()
    aggregator = new FlagEvaluationAggregator(100, onFlushSpy)
    jest.useFakeTimers()
  })

  afterEach(() => {
    aggregator.stop()
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  const context: EvaluationContext = { targetingKey: 'user123' }

  function detailsWithFeatures(features: Record<string, string | number | boolean>): EvaluationDetails<boolean> {
    return {
      flagKey: 'test-flag',
      value: true,
      variant: 'variant-a',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        allocationKey: 'allocation-123',
        __dd_has_evaluation_features: true,
        ...features,
      },
    }
  }

  it('splits count buckets by evaluation features and writes them on each event', () => {
    aggregator.addEvaluation(context, detailsWithFeatures({ '__dd_evaluation_feature.group': 'status_quo' }))
    aggregator.addEvaluation(context, detailsWithFeatures({ '__dd_evaluation_feature.group': 'status_quo' }))
    aggregator.addEvaluation(context, detailsWithFeatures({ '__dd_evaluation_feature.group': 'all_shipped' }))

    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy.mock.calls[0][0]).toHaveLength(2)
    expect(onFlushSpy.mock.calls[0][0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          flag: { key: 'test-flag' },
          evaluation_count: 2,
          features: { group: 'status_quo' },
        }),
        expect.objectContaining({
          flag: { key: 'test-flag' },
          evaluation_count: 1,
          features: { group: 'all_shipped' },
        }),
      ])
    )
  })

  it('keeps consent and feature groups separate even when the visible telemetry identity matches', () => {
    for (const consent of [false, true]) {
      for (const group of ['control', 'treatment']) {
        const details = detailsWithFeatures({ '__dd_evaluation_feature.group': group })
        details.flagMetadata = { ...details.flagMetadata, __dd_observe_full_evaluation_data: consent }
        aggregator.addEvaluation({ targetingKey: '' }, details)
        aggregator.addEvaluation({ targetingKey: '' }, details)
      }
    }

    aggregator.flush()

    const events = onFlushSpy.mock.calls[0][0]
    expect(events).toHaveLength(4)
    expect(events.map((event: { features: { group: string } }) => event.features.group)).toEqual([
      'control',
      'treatment',
      'control',
      'treatment',
    ])
    for (const event of events) {
      expect(event.targeting_key).toBe('')
      expect(event.evaluation_count).toBe(2)
      expect(event.context?.evaluation).toBeUndefined()
    }
  })

  it('uses a canonical key-sorted form of features in the bucket key', () => {
    const first = detailsWithFeatures({
      '__dd_evaluation_feature.b': 2,
      '__dd_evaluation_feature.a': 1,
    })
    const second = detailsWithFeatures({
      '__dd_evaluation_feature.a': 1,
      '__dd_evaluation_feature.b': 2,
    })

    aggregator.addEvaluation(context, first)
    aggregator.addEvaluation(context, second)

    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy.mock.calls[0][0]).toHaveLength(1)
    expect(onFlushSpy.mock.calls[0][0][0].evaluation_count).toBe(2)
    expect(onFlushSpy.mock.calls[0][0][0].features).toEqual({ a: 1, b: 2 })
  })

  it('keeps the same bucket across split serial id changes', () => {
    const withSerialId = (serialId: number) => ({
      ...detailsWithFeatures({ '__dd_evaluation_feature.group': 'status_quo' }),
      flagMetadata: {
        ...detailsWithFeatures({ '__dd_evaluation_feature.group': 'status_quo' }).flagMetadata,
        __dd_split_serial_id: serialId,
      },
    })

    aggregator.addEvaluation(context, withSerialId(1001))
    aggregator.addEvaluation(context, withSerialId(1002))

    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy.mock.calls[0][0]).toHaveLength(1)
    expect(onFlushSpy.mock.calls[0][0][0].evaluation_count).toBe(2)
  })

  it('separates evaluation buckets for __proto__ values', () => {
    aggregator.addEvaluation(context, detailsWithFeatures({ '__dd_evaluation_feature.__proto__': 'a' }))
    aggregator.addEvaluation(context, detailsWithFeatures({ '__dd_evaluation_feature.__proto__': 'b' }))
    aggregator.start()
    jest.advanceTimersByTime(100)
    expect(onFlushSpy.mock.calls[0][0]).toHaveLength(2)
    expect(
      onFlushSpy.mock.calls[0][0].map((event: { features: Record<string, string> }) => event.features.__proto__)
    ).toEqual(['a', 'b'])
  })

  it('does not read evaluation features without the has-features marker', () => {
    const unguarded: EvaluationDetails<boolean> = {
      flagKey: 'test-flag',
      value: true,
      variant: 'variant-a',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        allocationKey: 'allocation-123',
        '__dd_evaluation_feature.group': 'status_quo',
      },
    }

    aggregator.addEvaluation(context, unguarded)

    aggregator.start()
    jest.advanceTimersByTime(100)

    expect(onFlushSpy.mock.calls[0][0]).toHaveLength(1)
    expect(onFlushSpy.mock.calls[0][0][0]).not.toHaveProperty('features')
  })

  it('suppresses NONE Datadog evaluation records', () => {
    aggregator.addDatadogEvaluation(context, {
      flagKey: 'test-flag',
      value: true,
      valueType: 'boolean',
      variant: 'on',
      reason: 'TARGETING_MATCH',
      evaluatedAtMs: 123,
      telemetryPolicy: { evaluations: 'NONE', exposures: 'FULL' },
      allocationKey: 'allocation',
      doLog: true,
      isPresentInAssignment: true,
    })
    aggregator.flush()
    expect(onFlushSpy).not.toHaveBeenCalled()
  })

  it.each([
    { reason: 'TARGETING_MATCH' as const, errorCode: undefined, runtimeDefaultUsed: false },
    { reason: 'ERROR' as const, errorCode: ErrorCode.GENERAL, runtimeDefaultUsed: true },
  ])('emits anonymous $reason records without subject data', ({ reason, errorCode, runtimeDefaultUsed }) => {
    aggregator.addDatadogEvaluation(context, {
      flagKey: 'test-flag',
      value: reason === 'ERROR' ? false : true,
      valueType: 'boolean',
      ...(reason === 'ERROR' ? {} : { variant: 'on' }),
      reason,
      ...(errorCode === undefined ? {} : { errorCode }),
      evaluatedAtMs: 123,
      telemetryPolicy: { evaluations: 'ANONYMOUS', exposures: 'FULL' },
      doLog: true,
      isPresentInAssignment: true,
    })
    aggregator.flush()

    expect(onFlushSpy).toHaveBeenCalledTimes(1)
    const event = onFlushSpy.mock.calls[0][0][0]
    expect(event).not.toHaveProperty('targeting_key')
    expect(event).not.toHaveProperty('context')
    expect(event.runtime_default_used).toBe(runtimeDefaultUsed)
    if (errorCode) expect(event.error).toEqual({ message: errorCode })
  })

  it('keeps runtime-default and configured-disabled Datadog evaluations in separate buckets', () => {
    const baseDetails = {
      flagKey: 'test-flag',
      value: false,
      valueType: 'boolean' as const,
      evaluatedAtMs: 123,
      telemetryPolicy: { evaluations: 'ANONYMOUS' as const, exposures: 'FULL' as const },
      doLog: false,
      isPresentInAssignment: false,
    }

    aggregator.addDatadogEvaluation(context, { ...baseDetails, reason: 'DEFAULT' })
    aggregator.addDatadogEvaluation(context, { ...baseDetails, reason: 'DISABLED' })
    aggregator.flush()

    expect(onFlushSpy).toHaveBeenCalledTimes(1)
    expect(onFlushSpy.mock.calls[0][0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ evaluation_count: 1, runtime_default_used: true }),
        expect.objectContaining({ evaluation_count: 1, runtime_default_used: false }),
      ])
    )
    expect(onFlushSpy.mock.calls[0][0]).toHaveLength(2)
  })
})
