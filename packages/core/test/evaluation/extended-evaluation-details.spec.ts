import { ErrorCode, type EvaluationDetails, type FlagValue } from '@openfeature/core'
import {
  createParentEvaluationDetailsWire,
  EXTENDED_EVALUATION_DETAILS_METADATA_KEY,
  type ExtendedEvaluationDetailsWire,
  encodeExtendedEvaluationDetails,
  type ParentEvaluationDetailsWire,
  rehydrateEvaluationDetails,
  toOpenFeatureErrorCode,
  updateParentExposureCacheVerdicts,
} from '../../src/evaluation/extended-evaluation-details'

describe('extended evaluation details', () => {
  const parent: ParentEvaluationDetailsWire = {
    flagKey: 'parent',
    value: { enabled: true },
    valueType: 'object' as const,
    variant: 'on',
    reason: 'TARGETING_MATCH',
    allocationKey: 'allocation',
    targetingRuleKey: 'rule',
    serialId: 42,
    doLog: true,
    isPresentInAssignment: true,
    exposureCacheHit: false,
    features: {
      values: [
        ['holdout.assignment_group', 'treatment'],
        ['holdout.key', '06ad'],
        ['holdout.ratio', 0.5],
      ],
      publicHook: [0, 1],
      exposureEvent: [0],
      evaluationEvent: [2],
    },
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
          flagKey: 'parent',
          value: { enabled: true },
          valueType: 'object',
          variant: 'on',
          reason: 'TARGETING_MATCH',
          allocationKey: 'allocation',
          targetingRuleKey: 'rule',
          serialId: 42,
          doLog: true,
          isPresentInAssignment: true,
          exposureCacheHit: false,
          evaluatedAtMs: 100,
          observeFullEvaluationData: false,
          features: {
            publicHook: {
              'holdout.assignment_group': 'treatment',
              'holdout.key': '06ad',
            },
            exposureEvent: { 'holdout.assignment_group': 'treatment' },
            evaluationEvent: { 'holdout.ratio': 0.5 },
          },
        },
      ],
    })
    expect(details.parentEvaluations[0]).not.toHaveProperty('parentEvaluations')
  })

  it('keeps timestamp and privacy out of the wire and projects one root-derived snapshot', () => {
    const encoded = encodeExtendedEvaluationDetails({ version: 1, parentEvaluations: [parent] })
    if (encoded === undefined) throw new Error('expected a valid envelope')
    expect(JSON.parse(encoded)).toEqual({ version: 1, parentEvaluations: [parent] })

    const details = rootWithEnvelope(encoded)
    const metadata = details.flagMetadata
    if (metadata === undefined) throw new Error('expected root metadata')
    delete metadata.__dd_eval_timestamp_ms
    delete metadata.__dd_observe_full_evaluation_data
    const now = jest.spyOn(Date, 'now').mockReturnValue(321)
    try {
      const extended = rehydrateEvaluationDetails(details)
      expect([extended, ...extended.parentEvaluations].map(({ evaluatedAtMs }) => evaluatedAtMs)).toEqual([321, 321])
      expect([extended, ...extended.parentEvaluations].every(({ observeFullEvaluationData }) => !observeFullEvaluationData)).toBe(true)
    } finally {
      now.mockRestore()
    }
  })

  it('keeps the optional exposure cache verdict three-state', () => {
    const wire: ExtendedEvaluationDetailsWire = {
      version: 1,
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

  it('stamps dependency exposure verdicts without changing other envelope fields', () => {
    const details = rootWithEnvelope(
      encodeExtendedEvaluationDetails({
        version: 1,
        parentEvaluations: [
          { ...parent, flagKey: 'miss', exposureCacheHit: undefined },
          { ...parent, flagKey: 'hit', exposureCacheHit: undefined },
          { ...parent, flagKey: 'not-an-exposure', isPresentInAssignment: false, exposureCacheHit: undefined },
        ],
      })!
    )

    expect(
      updateParentExposureCacheVerdicts(details.flagMetadata!, (record) => {
        if (!record.isPresentInAssignment) return undefined
        return record.flagKey === 'hit'
      })
    ).toBe(true)

    const extended = rehydrateEvaluationDetails(details)
    expect(extended.observeFullEvaluationData).toBe(false)
    expect(extended.parentEvaluations).toMatchObject([
      { flagKey: 'miss', exposureCacheHit: false, observeFullEvaluationData: false },
      { flagKey: 'hit', exposureCacheHit: true, observeFullEvaluationData: false },
      { flagKey: 'not-an-exposure', observeFullEvaluationData: false },
    ])
    expect(extended.parentEvaluations[2]).not.toHaveProperty('exposureCacheHit')
  })

  it('projects prefixed metadata into one deterministic value table and destination indices', () => {
    const projected = createParentEvaluationDetailsWire(
      'parent',
      {
        value: true,
        variant: 'on',
        reason: 'TARGETING_MATCH',
        flagMetadata: {
          '__dd_evaluation_feature.z-last': false,
          '__dd_feature.shared': 'same',
          '__dd_exposure_feature.shared': 'same',
          '__dd_feature.a-first': 1,
          '__dd_exposure_feature.exposure-only': true,
        },
      },
      true
    )

    expect(projected?.features).toEqual({
      values: [
        ['a-first', 1],
        ['exposure-only', true],
        ['shared', 'same'],
        ['z-last', false],
      ],
      publicHook: [0, 2],
      exposureEvent: [1, 2],
      evaluationEvent: [3],
    })
  })

  it('fails closed when destination metadata disagrees about one logical feature', () => {
    expect(
      createParentEvaluationDetailsWire(
        'parent',
        {
          value: true,
          variant: 'on',
          reason: 'TARGETING_MATCH',
          flagMetadata: {
            '__dd_feature.holdout.key': 'first',
            '__dd_exposure_feature.holdout.key': 'second',
          },
        },
        true
      )
    ).toBeUndefined()
  })

  it('canonicalizes the value table and remaps routes while encoding', () => {
    const encoded = encodeExtendedEvaluationDetails({
      version: 1,
      parentEvaluations: [
        {
          ...parent,
          features: {
            values: [
              ['z', true],
              ['a', 'first'],
            ],
            publicHook: [0, 1],
            exposureEvent: [1],
          },
        },
      ],
    })

    expect(JSON.parse(encoded!).parentEvaluations[0].features).toEqual({
      values: [
        ['a', 'first'],
        ['z', true],
      ],
      publicHook: [0, 1],
      exposureEvent: [0],
    })
  })

  it.each([
    { values: [['key', true]], publicHook: [1] },
    { values: [['key', true]], publicHook: [-1] },
    { values: [['key', true]], publicHook: [0, 0] },
    { values: [['key', true]], publicHook: [0.5] },
    { values: [['key', true]], publicHook: [Number.MAX_SAFE_INTEGER + 1] },
    {
      values: [
        ['duplicate', true],
        ['duplicate', false],
      ],
      publicHook: [0],
    },
  ])('rejects an invalid indexed feature table: %j', (features) => {
    expect(
      encodeExtendedEvaluationDetails({
        version: 1,
        parentEvaluations: [{ ...parent, features } as ParentEvaluationDetailsWire],
      })
    ).toBeUndefined()
  })

  it('rehydrates root feature metadata into the same destination maps without prefixes', () => {
    const root = rootWithEnvelope(
      encodeExtendedEvaluationDetails({
        version: 1,
        parentEvaluations: [],
      })!
    )
    root.flagMetadata = {
      ...root.flagMetadata,
      '__dd_feature.shared': 'value',
      '__dd_exposure_feature.shared': 'value',
      '__dd_evaluation_feature.count': 2,
    }

    expect(rehydrateEvaluationDetails(root).features).toEqual({
      publicHook: { shared: 'value' },
      exposureEvent: { shared: 'value' },
      evaluationEvent: { count: 2 },
    })
  })

  it('ignores unknown fields while encoding and decoding', () => {
    const encoded = encodeExtendedEvaluationDetails({
      version: 1,
      parentEvaluations: [{ ...parent, futureParentField: true }],
      evaluatedAtMs: 999,
      observeFullEvaluationData: true,
      futureEnvelopeField: 'ignored',
    } as unknown as ExtendedEvaluationDetailsWire)
    expect(JSON.parse(encoded!)).not.toHaveProperty('evaluatedAtMs')
    expect(JSON.parse(encoded!)).not.toHaveProperty('observeFullEvaluationData')
    expect(JSON.parse(encoded!)).not.toHaveProperty('futureEnvelopeField')
    expect(JSON.parse(encoded!).parentEvaluations[0]).not.toHaveProperty('futureParentField')

    const decoded = rehydrateEvaluationDetails(
      rootWithEnvelope(
        JSON.stringify({
          version: 1,
          evaluatedAtMs: 999,
          observeFullEvaluationData: true,
          parentEvaluations: [{ ...parent, futureParentField: true }],
          futureEnvelopeField: true,
        })
      )
    )
    expect(decoded.parentEvaluations).toHaveLength(1)
    expect(decoded.parentEvaluations[0]).toMatchObject({ evaluatedAtMs: 100, observeFullEvaluationData: false })
  })

  it.each([
    'not json',
    JSON.stringify({ version: 2, parentEvaluations: [] }),
    JSON.stringify({
      version: 1,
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
        parentEvaluations: [{ ...parent, reason: '' }],
      })
    ).toBeUndefined()
    expect(
      encodeExtendedEvaluationDetails({
        version: 1,
        parentEvaluations: [{ ...parent, value: 'x'.repeat(70 * 1024) as FlagValue }],
      })
    ).toBeUndefined()
  })

  it('maps only bounded Datadog metadata and never nests parent flag metadata', () => {
    const encoded = encodeExtendedEvaluationDetails({
      version: 1,
      parentEvaluations: [
        {
          flagKey: 'failed-parent',
          reason: 'ERROR',
          errorCode: ErrorCode.FLAG_NOT_FOUND,
          sanitizedErrorMessage: 'FLAG_NOT_FOUND',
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
      isPresentInAssignment: false,
    })
    expect(failed).not.toHaveProperty('flagMetadata')
    expect(failed).not.toHaveProperty('value')
    expect(failed).not.toHaveProperty('runtimeDefault')
  })

  it('rejects unknown or native-only error codes', () => {
    expect(
      encodeExtendedEvaluationDetails({
        version: 1,
        parentEvaluations: [{ ...parent, errorCode: 'NATIVE_DEPENDENCY_ERROR' }],
      } as unknown as ExtendedEvaluationDetailsWire)
    ).toBeUndefined()
    expect(toOpenFeatureErrorCode('NATIVE_DEPENDENCY_ERROR')).toBe(ErrorCode.GENERAL)
    expect(toOpenFeatureErrorCode(ErrorCode.PARSE_ERROR)).toBe(ErrorCode.PARSE_ERROR)
  })

  it('rejects more than the bounded number of unique feature values', () => {
    expect(
      encodeExtendedEvaluationDetails({
        version: 1,
        parentEvaluations: [
          {
            ...parent,
            features: {
              values: Array.from({ length: 129 }, (_, index) => [`feature-${index}`, index]),
              publicHook: Array.from({ length: 129 }, (_, index) => index),
            },
          },
        ],
      })
    ).toBeUndefined()
  })
})
