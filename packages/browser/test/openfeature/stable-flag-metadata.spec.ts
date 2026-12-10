import type { FlagMetadata } from '@openfeature/web-sdk'
import { inheritPrecomputedDependencyEvaluations } from '../../src/openfeature/precomputed-dependencies'
import { omitEvaluationTimestamp } from '../../src/openfeature/stable-flag-metadata'

describe('omitEvaluationTimestamp', () => {
  it('removes the evaluation timestamp and keeps other metadata and its identity', () => {
    const flagMetadata: FlagMetadata = {
      __dd_eval_timestamp_ms: 1771771771000,
      __dd_observe_full_evaluation_data: false,
      allocationKey: 'allocation',
    }
    const result = { value: true, flagMetadata }

    expect(omitEvaluationTimestamp(result)).toBe(result)
    expect(result.flagMetadata).toBe(flagMetadata)
    expect(flagMetadata).toEqual({ __dd_observe_full_evaluation_data: false, allocationKey: 'allocation' })
  })

  it('removes the evaluation timestamp from dependency evaluations', () => {
    const dependencyMetadata: FlagMetadata = { __dd_eval_timestamp_ms: 1771771771000, allocationKey: 'parent' }
    const source: FlagMetadata = {}
    Object.defineProperty(source, Symbol.for('@datadog/flagging/precomputed-dependency-evaluations'), {
      value: [{ flagKey: 'parent', flagMetadata: dependencyMetadata }],
    })
    const flagMetadata: FlagMetadata = { __dd_eval_timestamp_ms: 1771771771000 }
    inheritPrecomputedDependencyEvaluations(source, flagMetadata)

    omitEvaluationTimestamp({ value: true, flagMetadata })

    expect(flagMetadata).toEqual({})
    expect(dependencyMetadata).toEqual({ allocationKey: 'parent' })
  })

  it('accepts results without metadata', () => {
    const result: { value: string; reason: string; flagMetadata?: FlagMetadata } = { value: 'default', reason: 'ERROR' }

    expect(omitEvaluationTimestamp(result)).toEqual({ value: 'default', reason: 'ERROR' })
  })
})
