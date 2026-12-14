import type { EvaluationDetails, Logger } from '@openfeature/core'
import {
  createParentEvaluationDetailsWire,
  EXTENDED_EVALUATION_DETAILS_METADATA_KEY,
  type ExtendedEvaluationDetailsWire,
  encodeExtendedEvaluationDetails,
  rehydrateEvaluationDetails,
} from '../../src/evaluation/extended-evaluation-details'

const logger = (): Logger & { warn: jest.Mock } => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
})

function details(
  envelope?: string,
  metadata: Record<string, boolean | number | string> = {}
): EvaluationDetails<boolean> {
  return {
    flagKey: 'root',
    value: true,
    variant: 'root-on',
    reason: 'TARGETING_MATCH',
    flagMetadata: {
      __dd_eval_timestamp_ms: 123,
      __dd_allocation_key: 'root-allocation',
      __dd_do_log: true,
      '__dd_feature.root': 'hook',
      '__dd_exposure_feature.root': 'exposure',
      '__dd_evaluation_feature.root': 'evaluation',
      ...metadata,
      ...(envelope === undefined ? {} : { [EXTENDED_EVALUATION_DETAILS_METADATA_KEY]: envelope }),
    },
  }
}

const parent = {
  flagKey: 'parent',
  value: true,
  valueType: 'boolean' as const,
  variant: 'parent-on',
  reason: 'TARGETING_MATCH',
  allocationKey: 'parent-allocation',
  doLog: true,
  isPresentInAssignment: true,
}

describe('extended evaluation details contract', () => {
  it('uses only compact abbreviated wire keys and object feature entries', () => {
    const encoded = encodeExtendedEvaluationDetails({
      version: 1,
      parentEvaluations: [
        {
          ...parent,
          exposureCacheHit: false,
          features: {
            values: [
              { key: 'second', value: 2 },
              { key: 'first', value: 1 },
            ],
            publicHook: [1, 0],
            exposureEvent: [0],
            evaluationEvent: [1],
          },
        },
      ],
    })

    expect(encoded).toBe(
      '{"v":1,"p":[{"k":"parent","v":true,"t":"boolean","vr":"parent-on","r":"TARGETING_MATCH","a":"parent-allocation","l":true,"p":true,"c":false,"f":{"v":[{"k":"second","v":2},{"k":"first","v":1}],"h":[1,0],"x":[0],"e":[1]}}]}'
    )
    expect(encoded).not.toContain('flagKey')
    expect(encoded).not.toContain('\n')
  })

  it('reads the existing root feature metadata without rewriting it', () => {
    const original = details()
    const before = { ...original.flagMetadata }
    const result = rehydrateEvaluationDetails(original)

    expect(result.features).toEqual({
      publicHook: { root: 'hook' },
      exposureEvent: { root: 'exposure' },
      evaluationEvent: { root: 'evaluation' },
    })
    expect(original.flagMetadata).toEqual(before)
    expect(original.flagMetadata).not.toHaveProperty(EXTENDED_EVALUATION_DETAILS_METADATA_KEY)
  })

  it('preserves the value of the same feature key independently for each destination', () => {
    const wireParent = createParentEvaluationDetailsWire(
      'parent',
      {
        value: true,
        reason: 'TARGETING_MATCH',
        flagMetadata: {
          '__dd_feature.same': 'hook-value',
          '__dd_exposure_feature.same': 'exposure-value',
        },
      },
      true
    )
    const envelope = encodeExtendedEvaluationDetails({ version: 1, parentEvaluations: [wireParent] })!

    expect(rehydrateEvaluationDetails(details(envelope)).parentEvaluations[0].features).toEqual({
      publicHook: { same: 'hook-value' },
      exposureEvent: { same: 'exposure-value' },
    })
  })

  it('stores an identical feature pair once and references it from each destination', () => {
    const wireParent = createParentEvaluationDetailsWire(
      'parent',
      {
        value: true,
        reason: 'TARGETING_MATCH',
        flagMetadata: {
          '__dd_feature.same': 1,
          '__dd_exposure_feature.same': 1,
          '__dd_evaluation_feature.same': '1',
        },
      },
      true
    )

    expect(wireParent.features).toEqual({
      values: [
        { key: 'same', value: 1 },
        { key: 'same', value: '1' },
      ],
      publicHook: [0],
      exposureEvent: [0],
      evaluationEvent: [1],
    })
  })

  it('keeps the root routed-feature object sparse', () => {
    const result = rehydrateEvaluationDetails({
      flagKey: 'root',
      value: true,
      reason: 'TARGETING_MATCH',
      flagMetadata: { '__dd_feature.only': true },
    })
    expect(result.features).toEqual({ publicHook: { only: true } })
    expect(result.features).not.toHaveProperty('exposureEvent')
    expect(result.features).not.toHaveProperty('evaluationEvent')
  })

  it('resolves telemetry policy once and copies it to every parent', () => {
    const envelope = encodeExtendedEvaluationDetails({ version: 1, parentEvaluations: [parent] })!
    const result = rehydrateEvaluationDetails(
      details(envelope, {
        '__dd_telemetry_policy.evaluations': 'ANONYMOUS',
        '__dd_telemetry_policy.exposures': 'NONE',
      })
    )
    expect(result.telemetryPolicy).toEqual({ evaluations: 'ANONYMOUS', exposures: 'NONE' })
    expect(result.parentEvaluations[0].telemetryPolicy).toEqual(result.telemetryPolicy)
    expect(result.parentEvaluations[0].evaluatedAtMs).toBe(123)
  })

  it('uses the legacy evaluations fallback and independent exposure default', () => {
    expect(rehydrateEvaluationDetails(details(undefined)).telemetryPolicy).toEqual({
      evaluations: 'PSEUDONYMOUS',
      exposures: 'FULL',
    })
    expect(
      rehydrateEvaluationDetails(details(undefined, { __dd_observe_full_evaluation_data: true })).telemetryPolicy
    ).toEqual({ evaluations: 'FULL', exposures: 'FULL' })
  })

  it('fails malformed policy categories closed and warns without payloads', () => {
    const log = logger()
    const result = rehydrateEvaluationDetails(
      details(undefined, {
        '__dd_telemetry_policy.evaluations': 'future',
        '__dd_telemetry_policy.exposures': 'bad',
      }),
      log
    )
    expect(result.telemetryPolicy).toEqual({ evaluations: 'NONE', exposures: 'NONE' })
    expect(log.warn).toHaveBeenCalledTimes(2)
    expect(log.warn.mock.calls.every((call) => call.length === 1)).toBe(true)
  })

  it.each([false, true, undefined])('round trips the three-state cache verdict %s', (verdict) => {
    const envelope = encodeExtendedEvaluationDetails({
      version: 1,
      parentEvaluations: [{ ...parent, ...(verdict === undefined ? {} : { exposureCacheHit: verdict }) }],
    })!
    expect(rehydrateEvaluationDetails(details(envelope)).parentEvaluations[0].exposureCacheHit).toBe(verdict)
  })

  it('treats an optional null parent value as absent', () => {
    const encoded = encodeExtendedEvaluationDetails({
      version: 1,
      parentEvaluations: [{ ...parent, value: null }],
    })!
    const decoded = rehydrateEvaluationDetails(
      details('{"v":1,"p":[{"k":"parent","v":null,"r":"DEFAULT","l":false,"p":false}]}')
    ).parentEvaluations[0]

    expect(encoded).not.toContain('"v":null')
    expect(decoded).not.toHaveProperty('value')
  })

  it('maps an unknown error code to GENERAL without dropping its sanitized message', () => {
    const raw = JSON.stringify({
      v: 1,
      p: [{ k: 'parent', r: 'ERROR', ec: 'NATIVE_ONLY', em: 'safe', l: false, p: false }],
    })
    expect(rehydrateEvaluationDetails(details(raw)).parentEvaluations[0]).toMatchObject({
      errorCode: 'GENERAL',
      errorMessage: 'safe',
    })
  })

  it('drops only malformed parents and treats optional null as absent', () => {
    const raw = JSON.stringify({
      v: 1,
      p: [
        { k: 'valid', r: 'DEFAULT', l: false, p: false, vr: null, c: null },
        { k: null, r: 'DEFAULT', l: false, p: false },
        { k: 'bad-optional', r: 'DEFAULT', l: false, p: false, c: 'false' },
        { k: 'also-valid', r: 'ERROR', l: false, p: false },
      ],
    })
    const log = logger()
    const result = rehydrateEvaluationDetails(details(raw), log)
    expect(result.parentEvaluations.map(({ flagKey }) => flagKey)).toEqual(['valid', 'also-valid'])
    expect(result.parentEvaluations[0]).not.toHaveProperty('variant')
    expect(result.parentEvaluations[0]).not.toHaveProperty('exposureCacheHit')
    expect(log.warn).toHaveBeenCalledTimes(2)
  })

  it('drops a non-finite top-level numeric value without losing neighboring parents', () => {
    const raw =
      '{"v":1,"p":[{"k":"before","r":"DEFAULT","l":false,"p":false},{"k":"invalid","v":1e400,"r":"DEFAULT","l":false,"p":false},{"k":"after","r":"DEFAULT","l":false,"p":false}]}'

    expect(rehydrateEvaluationDetails(details(raw)).parentEvaluations.map(({ flagKey }) => flagKey)).toEqual([
      'before',
      'after',
    ])
  })

  it.each(['{"p":[]}', '{"v":2,"p":[]}', '{"v":1,"p":"bad"}', 'not-json'])(
    'keeps the root and rejects all parents for top-level input %s',
    (raw) => {
      const result = rehydrateEvaluationDetails(details(raw))
      expect(result.flagKey).toBe('root')
      expect(result.parentEvaluations).toEqual([])
    }
  )

  it('validates feature entries and indices lazily without dropping the parent', () => {
    const raw = JSON.stringify({
      v: 1,
      p: [
        {
          k: 'parent',
          r: 'TARGETING_MATCH',
          l: true,
          p: true,
          f: {
            v: [
              { k: 'good', v: 1 },
              { k: 42, v: true },
              { k: 'bad-value', v: null },
            ],
            h: [0, 1, -1, 0.5, 99, 0],
            x: 'not-an-array',
            e: [2],
          },
        },
      ],
    })
    const log = logger()
    const result = rehydrateEvaluationDetails(details(raw), log)
    expect(result.parentEvaluations).toHaveLength(1)
    expect(result.parentEvaluations[0].features).toEqual({ publicHook: { good: 1 } })
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it.each([
    { v: 'not-an-array', h: [0] },
    { v: [{ k: 42, v: true }], h: [0] },
    { v: [{ k: 'good', v: true }], h: [-1, 0.5, 4] },
  ])('omits parent runtime features when no valid destination survives: %j', (f) => {
    const raw = JSON.stringify({ v: 1, p: [{ k: 'parent', r: 'DEFAULT', l: false, p: false, f }] })
    expect(rehydrateEvaluationDetails(details(raw)).parentEvaluations[0]).not.toHaveProperty('features')
  })

  it('enforces only the 64-parent and 64KiB envelope-wide bounds', () => {
    const sixtyFour: ExtendedEvaluationDetailsWire = {
      version: 1,
      parentEvaluations: Array.from({ length: 64 }, (_, index) => ({ ...parent, flagKey: String(index) })),
    }
    expect(encodeExtendedEvaluationDetails(sixtyFour)).toBeDefined()
    expect(
      encodeExtendedEvaluationDetails({ ...sixtyFour, parentEvaluations: [...sixtyFour.parentEvaluations, parent] })
    ).toBeUndefined()
    expect(
      encodeExtendedEvaluationDetails({
        version: 1,
        parentEvaluations: [{ ...parent, sanitizedErrorMessage: 'x'.repeat(70 * 1024) }],
      })
    ).toBeUndefined()
    expect(
      encodeExtendedEvaluationDetails({
        version: 1,
        parentEvaluations: [{ ...parent, flagKey: 'x'.repeat(4 * 1024) }],
      })
    ).toBeDefined()
  })
})
