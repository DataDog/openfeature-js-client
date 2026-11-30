import type { EvaluationDetails, FlagValue } from '@openfeature/core'
import {
  EXTENDED_EVALUATION_DETAILS_METADATA_KEY,
  type ExtendedEvaluationDetailsWireV1,
  encodeExtendedEvaluationDetails,
  rehydrateEvaluationDetails,
} from '../../src/evaluation/extended-evaluation-details'

describe('extended evaluation details', () => {
  const parent = {
    flagKey: 'parent',
    value: { enabled: true },
    valueType: 'object' as const,
    variant: 'on',
    reason: 'TARGETING_MATCH',
    runtimeDefault: false,
    allocationKey: 'allocation',
    targetingRuleKey: 'rule',
    serialId: 42,
    doLog: true,
    isPresentInAssignment: true,
    exposureCacheHit: false,
    features: { 'holdout.key': 'treatment' },
  }

  function rootWithEnvelope(envelope: string): EvaluationDetails<boolean> {
    return {
      flagKey: 'root',
      value: true,
      variant: 'root-on',
      reason: 'STATIC',
      flagMetadata: {
        __dd_allocation_key: 'root-allocation',
        __dd_do_log: true,
        __dd_split_serial_id: 7,
        __dd_eval_timestamp_ms: 100,
        __dd_observe_full_evaluation_data: false,
        [EXTENDED_EVALUATION_DETAILS_METADATA_KEY]: envelope,
      },
    }
  }

  it('encodes and rehydrates one root with leaf parent records', () => {
    const encoded = encodeExtendedEvaluationDetails({
      version: 1,
      evaluatedAtMs: 100,
      observeFullEvaluationData: true,
      parentEvaluations: [parent],
    })

    expect(encoded).toEqual(expect.any(String))
    const details = rehydrateEvaluationDetails(rootWithEnvelope(encoded!))
    expect(details).toMatchObject({
      flagKey: 'root',
      value: true,
      valueType: 'boolean',
      allocationKey: 'root-allocation',
      serialId: 7,
      doLog: true,
      evaluatedAtMs: 100,
      observeFullEvaluationData: false,
      parentEvaluations: [
        {
          ...parent,
          evaluatedAtMs: 100,
          observeFullEvaluationData: true,
        },
      ],
    })
    expect(details.parentEvaluations[0]).not.toHaveProperty('parentEvaluations')
  })

  it('keeps the optional exposure cache verdict three-state', () => {
    const wire: ExtendedEvaluationDetailsWireV1 = {
      version: 1,
      evaluatedAtMs: 100,
      observeFullEvaluationData: false,
      parentEvaluations: [
        { ...parent, flagKey: 'miss', exposureCacheHit: false },
        { ...parent, flagKey: 'hit', exposureCacheHit: true },
        { ...parent, flagKey: 'unknown', exposureCacheHit: undefined },
      ],
    }
    const details = rehydrateEvaluationDetails(rootWithEnvelope(encodeExtendedEvaluationDetails(wire)!))

    expect(details.parentEvaluations.map(({ exposureCacheHit }) => exposureCacheHit)).toEqual([false, true, undefined])
    expect(details.parentEvaluations[2]).not.toHaveProperty('exposureCacheHit')
  })

  it('ignores unknown fields while encoding and decoding', () => {
    const encoded = encodeExtendedEvaluationDetails({
      version: 1,
      evaluatedAtMs: 100,
      observeFullEvaluationData: false,
      parentEvaluations: [{ ...parent, futureParentField: true }],
      futureEnvelopeField: 'ignored',
    } as unknown as ExtendedEvaluationDetailsWireV1)
    expect(JSON.parse(encoded!)).not.toHaveProperty('futureEnvelopeField')
    expect(JSON.parse(encoded!).parentEvaluations[0]).not.toHaveProperty('futureParentField')

    const decoded = rehydrateEvaluationDetails(
      rootWithEnvelope(
        JSON.stringify({
          version: 1,
          evaluatedAtMs: 100,
          observeFullEvaluationData: false,
          parentEvaluations: [{ ...parent, futureParentField: true }],
          futureEnvelopeField: true,
        })
      )
    )
    expect(decoded.parentEvaluations).toHaveLength(1)
  })

  it.each([
    'not json',
    JSON.stringify({ version: 2, evaluatedAtMs: 100, observeFullEvaluationData: false, parentEvaluations: [] }),
    JSON.stringify({
      version: 1,
      evaluatedAtMs: 100,
      observeFullEvaluationData: false,
      parentEvaluations: [{ ...parent, doLog: 'yes' }],
    }),
  ])('drops an invalid envelope without changing root details: %s', (encoded) => {
    const details = rehydrateEvaluationDetails(rootWithEnvelope(encoded))

    expect(details).toMatchObject({ flagKey: 'root', value: true, variant: 'root-on', parentEvaluations: [] })
  })

  it('omits invalid or excessive encoder input', () => {
    expect(
      encodeExtendedEvaluationDetails({
        version: 1,
        evaluatedAtMs: 100,
        observeFullEvaluationData: false,
        parentEvaluations: [{ ...parent, reason: '' }],
      })
    ).toBeUndefined()
    expect(
      encodeExtendedEvaluationDetails({
        version: 1,
        evaluatedAtMs: 100,
        observeFullEvaluationData: false,
        parentEvaluations: [{ ...parent, value: 'x'.repeat(70 * 1024) as FlagValue }],
      })
    ).toBeUndefined()
  })

  it('maps only bounded Datadog metadata and never nests parent flag metadata', () => {
    const encoded = encodeExtendedEvaluationDetails({
      version: 1,
      evaluatedAtMs: 100,
      observeFullEvaluationData: false,
      parentEvaluations: [
        {
          flagKey: 'failed-parent',
          reason: 'ERROR',
          errorCode: 'FLAG_NOT_FOUND',
          sanitizedErrorMessage: 'FLAG_NOT_FOUND',
          runtimeDefault: true,
          doLog: false,
          isPresentInAssignment: false,
        },
      ],
    })
    const [failed] = rehydrateEvaluationDetails(rootWithEnvelope(encoded!)).parentEvaluations

    expect(failed).toMatchObject({
      flagKey: 'failed-parent',
      reason: 'ERROR',
      errorCode: 'FLAG_NOT_FOUND',
      errorMessage: 'FLAG_NOT_FOUND',
      runtimeDefault: true,
      isPresentInAssignment: false,
    })
    expect(failed).not.toHaveProperty('flagMetadata')
    expect(failed).not.toHaveProperty('value')
  })
})
