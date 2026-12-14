import type { FlagMetadata } from '@openfeature/web-sdk'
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

  it('keeps the stateless dependent-evaluation envelope unchanged', () => {
    const envelope = '{"v":1,"p":[]}'
    const flagMetadata: FlagMetadata = {
      __dd_eval_timestamp_ms: 1771771771000,
      __dd_extended_evaluation_details: envelope,
    }

    omitEvaluationTimestamp({ value: true, flagMetadata })

    expect(flagMetadata).toEqual({ __dd_extended_evaluation_details: envelope })
  })

  it('accepts results without metadata', () => {
    const result: { value: string; reason: string; flagMetadata?: FlagMetadata } = { value: 'default', reason: 'ERROR' }

    expect(omitEvaluationTimestamp(result)).toEqual({ value: 'default', reason: 'ERROR' })
  })
})
