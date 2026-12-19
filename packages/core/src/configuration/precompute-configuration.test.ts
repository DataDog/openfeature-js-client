import { createHash } from 'node:crypto'
import { fromJson, type JsonObject } from '@bufbuild/protobuf'
import type { EvaluationContext } from '@openfeature/core'
import { evaluate } from '../evaluation/evaluation'
import * as clock from '../time'
import type { FlagsConfiguration } from './configuration'
import { createExposureEvent } from './exposureEvent'
import { FlagsConfigurationSchema, VariationType } from './generated/ufc_pb'
import {
  ConfigurationPrecomputeError,
  type PrecomputeConfigurationOptions,
  precomputeConfiguration,
} from './precompute-configuration'
import { getPrecomputedContext } from './precomputed-context'
import { configurationFromRulesBinary } from './rules-wire'
import { encodeFlagsConfiguration } from './ufc-protobuf'
import { configurationFromString, configurationToString } from './wire'

const now = new Date('2026-10-30T12:00:00Z')
const context = { targetingKey: 'subject', country: 'US' }
const environmentId = '11111111-1111-4111-8111-111111111111'

function flag(overrides: JsonObject = {}): JsonObject {
  return {
    variationType: 'VARIATION_TYPE_BOOLEAN',
    variations: [{ keyStringIndex: 0, booleanValue: true }],
    allocations: [{ key: 'allocation', splits: [{ variationIndex: 0, reason: 'REASON_STATIC' }] }],
    ...overrides,
  }
}

function rules(flags: JsonObject = { flag: flag() }, overrides: JsonObject = {}): FlagsConfiguration {
  return configurationFromRulesBinary(
    encodeFlagsConfiguration(
      fromJson(FlagsConfigurationSchema, {
        environmentName: 'test',
        environmentId,
        createdAt: '2026-01-01T00:00:00Z',
        strings: ['on', 'off', 'hello', 'country', 'US'],
        flags,
        ...overrides,
      })
    )
  )
}

function roundTrip(configuration: FlagsConfiguration): FlagsConfiguration {
  return configurationFromString(configurationToString(configuration))
}

beforeEach(() => jest.useFakeTimers().setSystemTime(now))
afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

describe('precomputeConfiguration', () => {
  function dependentRules(parent: JsonObject = flag(), overrides: JsonObject = {}): FlagsConfiguration {
    return rules(
      {
        child: flag({
          variations: [
            { keyStringIndex: 0, booleanValue: true },
            { keyStringIndex: 1, booleanValue: false },
          ],
          allocations: [
            { key: 'matched', targetingConditionIndex: 0, splits: [{ reason: 'REASON_TARGETING_MATCH' }] },
            { key: 'fallback', splits: [{ variationIndex: 1, reason: 'REASON_DEFAULT' }] },
          ],
        }),
        parent,
        unrelated: flag(),
      },
      {
        strings: ['on', 'off', 'parent', 'child'],
        conditions: [{ flagEvaluationStringMembership: { flagKeyStringIndex: 2, variantKeyStringIndexes: [0] } }],
        ...overrides,
      }
    )
  }

  describe('flagSelection', () => {
    it.each([
      ['checkout', 'checkout', true],
      ['checkout-v2', 'checkout', false],
      ['checkout-v2', 'checkout-*', true],
      ['checkout', 'Checkout', false],
      ['my-checkout', '*checkout', true],
      ['my-checkout', 'checkout*', false],
      ['my-checkout-v2', '*checkout*', true],
      ['checkout-v2', '*checkout', false],
      ['checkout', 'check*out', true],
      ['checkout', 'check**out', true],
      ['checkout', 'checkout*', true],
      ['checkout', '*', true],
      ['a', 'a*a', false],
      ['ab', '*ab*b', false],
      ['ab', '*a*b', true],
      ['ab', 'a*a*b', false],
      ['xbyaz', '*a*b*', false],
      ['abxb', 'a*b*b', true],
      ['a-b-c', 'a*-*c', true],
      ['a\nb', 'a*b', true],
      ['a\nb\n', 'a*b', false],
      ['😀-checkout', '😀-*', true],
      ['a.b[0]?(x)!+{y}^$|\\', 'a.b[0]?(x)!+{y}^$|\\', true],
      ['axb', 'a.b', false],
      ['ab', 'a?', false],
    ])('matches key %j against whole-key glob %j: %s', (key, pattern, matches) => {
      const result = roundTrip(
        precomputeConfiguration(rules({ [key]: flag() }), context, { flagSelection: { keyPatterns: [pattern] } })
      )
      expect(Object.keys(result.precomputed!.response.data.attributes.flags)).toEqual(matches ? [key] : [])
      expect(result.precomputed?.context).toEqual(context)
    })

    it('normalizes readonly patterns, combines them with OR, and reuses the source for different selections', () => {
      const input = rules({ checkout: flag(), 'search-v2': flag(), other: flag() })
      const before = configurationToString(input)
      const flagSelection = Object.freeze({ keyPatterns: Object.freeze(['\u0085checkout\u3000', '*-v2', 'checkout']) })
      const result = precomputeConfiguration(input, context, { flagSelection })
      expect(Object.keys(result.precomputed!.response.data.attributes.flags)).toEqual(['checkout', 'search-v2'])
      const other = precomputeConfiguration(input, context, { flagSelection: { keyPatterns: ['other'] } })
      expect(Object.keys(other.precomputed!.response.data.attributes.flags)).toEqual(['other'])
      expect(configurationToString(input)).toBe(before)
      expect(flagSelection.keyPatterns).toEqual(['\u0085checkout\u3000', '*-v2', 'checkout'])
    })

    it.each([undefined, null, {}, { keyPatterns: [] }, { keyPatterns: [' ', '\u0085'] }])(
      'includes all assignments for an absent or empty selection: %j',
      (flagSelection) => {
        expect(precomputeConfiguration(rules(), context, { flagSelection } as PrecomputeConfigurationOptions)).toEqual(
          precomputeConfiguration(rules(), context)
        )
      }
    )

    it('does not evaluate or report errors for unselected root flags', () => {
      const onEvaluationError = jest.fn()
      const input = rules({ good: flag(), bad: flag({ minimumFeatureLevel: 999 }) })
      const result = precomputeConfiguration(input, context, {
        flagSelection: { keyPatterns: ['good'] },
        onEvaluationError,
      })
      expect(Object.keys(result.precomputed!.response.data.attributes.flags)).toEqual(['good'])
      expect(onEvaluationError).not.toHaveBeenCalled()
    })

    it.each([true, false])('retains prerequisite assignments with parent value %s for client telemetry', (value) => {
      const input = dependentRules(flag({ variations: [{ keyStringIndex: value ? 0 : 1, booleanValue: value }] }))
      const result = roundTrip(precomputeConfiguration(input, context, { flagSelection: { keyPatterns: ['child'] } }))
      expect(Object.keys(result.precomputed!.response.data.attributes.flags)).toEqual(['child', 'parent'])
      expect(result.precomputed!.response.data.attributes.flags.child.variationValue).toBe(value)
      expect(result.precomputed!.response.data.attributes.flags.child.dependencyEvaluations).toEqual([
        { flagKey: 'parent', isPresentInAssignment: value },
      ])
      const direct = evaluate(input, 'boolean', 'child', false, context)
      expect(evaluate(result, 'boolean', 'child', false, context)).toMatchObject({
        value: direct.value,
        variant: direct.variant,
        reason: direct.reason,
      })
    })

    it('reports selected root failures caused by unselected dependencies', () => {
      const onEvaluationError = jest.fn()
      const result = precomputeConfiguration(dependentRules(flag({ minimumFeatureLevel: 999 })), context, {
        flagSelection: { keyPatterns: ['child'] },
        onEvaluationError,
      })
      expect(result.precomputed!.response.data.attributes.flags).toEqual({})
      expect(onEvaluationError.mock.calls).toEqual([
        [{ flagKey: 'child', errorCode: 'GENERAL' }],
        [{ flagKey: 'parent', errorCode: 'PARSE_ERROR' }],
      ])
    })

    it.each([
      'checkout',
      [],
      { keyPatterns: 'checkout' },
      { keyPatterns: [1] },
      { keyPatterns: new Array(1) },
      { keyPatterns: ['\uD800'] },
      { keyPatterns: Array.from({ length: 32 }, (_, index) => `flag-${index}`) },
      { keyPatterns: ['é'.repeat(101)] },
      { tags: [] },
      { tags: null },
      { tags: ['checkout'], keyPatterns: ['checkout'] },
    ])('rejects invalid or unsupported selections with invalid_options: %j', (flagSelection) => {
      expect(() =>
        precomputeConfiguration(rules(), context, { flagSelection } as PrecomputeConfigurationOptions)
      ).toThrow(expect.objectContaining({ code: 'invalid_options', message: 'Invalid precomputation options' }))
    })

    it('keeps selection accessor failures out of diagnostics', () => {
      const flagSelection = {
        get keyPatterns(): string[] {
          throw new Error('secret')
        },
      }
      expect(() => precomputeConfiguration(rules(), context, { flagSelection })).toThrow(
        expect.objectContaining({ code: 'invalid_options', message: 'Invalid precomputation options' })
      )
    })

    it('accepts the canonical pattern limits after trimming and deduplication', () => {
      const keyPatterns = Array.from({ length: 31 }, (_, index) => `flag-${index}`)
      expect(() =>
        precomputeConfiguration(rules(), context, {
          flagSelection: { keyPatterns: [...keyPatterns, ` ${keyPatterns[0]} `, ''] },
        })
      ).not.toThrow()
      const key = 'é'.repeat(100)
      const result = precomputeConfiguration(rules({ [key]: flag() }), context, {
        flagSelection: { keyPatterns: [` ${key} `] },
      })
      expect(Object.keys(result.precomputed!.response.data.attributes.flags)).toEqual([key])
    })

    it('rejects tags in the public type and at runtime', () => {
      expect(() => {
        // @ts-expect-error Local rules do not carry tags; only keyPatterns are supported.
        precomputeConfiguration(rules(), context, { flagSelection: { tags: ['checkout'] } })
      }).toThrow(expect.objectContaining({ code: 'invalid_options' }))
    })
  })

  it.each([
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ])('matches dependency evaluation for parent=%s, parentFirst=%s', (parentValue, parentFirst) => {
    const input = dependentRules(
      flag({ variations: [{ keyStringIndex: parentValue ? 0 : 1, booleanValue: parentValue }] })
    )
    if (parentFirst) {
      const { child, parent, unrelated } = input.rules!.response.flags
      input.rules!.response.flags = { parent, child, unrelated }
    }
    const onEvaluationError = jest.fn()
    const result = roundTrip(precomputeConfiguration(input, context, { onEvaluationError }))
    for (const key of ['child', 'parent', 'unrelated']) {
      const direct = evaluate(input, 'boolean', key, false, context)
      expect(evaluate(result, 'boolean', key, false, context)).toMatchObject({
        value: direct.value,
        variant: direct.variant,
        reason: direct.reason,
      })
    }
    expect(result.precomputed?.response.data.attributes.flags.child.variationValue).toBe(parentValue)
    expect(result.precomputed?.response.data.attributes.flags.child).toMatchObject({
      variationKey: parentValue ? 'on' : 'off',
      reason: parentValue ? 'TARGETING_MATCH' : 'DEFAULT',
      allocationKey: parentValue ? 'matched' : 'fallback',
      dependencyEvaluations: [{ flagKey: 'parent', isPresentInAssignment: parentValue }],
    })
    expect(onEvaluationError).not.toHaveBeenCalled()
  })

  it.each([
    ['missing parent', 'GENERAL', undefined, 'FLAG_NOT_FOUND'],
    ['unassigned parent', 'GENERAL', undefined, 'GENERAL'],
    ['invalid parent', 'GENERAL', 'PARSE_ERROR', 'PARSE_ERROR'],
    ['cycle', 'GENERAL', 'GENERAL', 'GENERAL'],
    ['depth limit', 'GENERAL', undefined, 'GENERAL'],
  ])(
    'omits a child with %s, reports its error, and continues precomputing',
    (failure, rootErrorCode, parentErrorCode, dependencyErrorCode) => {
      const input = dependentRules()
      const source = input.rules!.response
      if (failure === 'missing parent') delete source.flags.parent
      if (failure === 'unassigned parent') source.flags.parent.allocations.length = 0
      if (failure === 'invalid parent') source.flags.parent.minimumFeatureLevel = 999
      if (failure === 'cycle') source.flags.parent.allocations[0].targetingConditionIndex = 0
      if (failure === 'depth limit') {
        source.evaluatorParams = fromJson(FlagsConfigurationSchema, {
          evaluatorParams: { maxDependencyDepth: 0 },
        }).evaluatorParams
      }
      const configuration = configurationFromRulesBinary(encodeFlagsConfiguration(source))
      const onEvaluationError = jest.fn()
      const result = roundTrip(precomputeConfiguration(configuration, context, { onEvaluationError }))
      expect(evaluate(configuration, 'boolean', 'child', false, context)).toMatchObject({
        reason: 'ERROR',
        errorCode: rootErrorCode,
      })
      const parentFails = failure === 'invalid parent' || failure === 'cycle'
      const parentAssigned = !parentFails && failure !== 'missing parent' && failure !== 'unassigned parent'
      expect(Object.keys(result.precomputed!.response.data.attributes.flags).sort()).toEqual(
        parentAssigned ? ['parent', 'unrelated'] : ['unrelated']
      )
      expect(result.precomputed?.response.data.attributes.flags.unrelated.variationValue).toBe(true)
      const evaluationErrors = result.precomputed?.response.data.attributes.flagEvaluationErrors ?? {}
      expect(evaluationErrors.child).toMatchObject({
        reason: 'ERROR',
        errorCode: rootErrorCode,
        dependencyEvaluations: [
          expect.objectContaining({ flagKey: 'parent', reason: 'ERROR', errorCode: dependencyErrorCode }),
        ],
      })
      if (parentErrorCode !== 'GENERAL') {
        expect(evaluationErrors.parent).toBeUndefined()
      } else {
        expect(evaluationErrors.parent).toMatchObject({ reason: 'ERROR', errorCode: parentErrorCode })
      }
      expect(
        onEvaluationError.mock.calls
          .map(([error]) => error)
          .sort((left, right) => left.flagKey.localeCompare(right.flagKey))
      ).toEqual([
        { flagKey: 'child', errorCode: rootErrorCode },
        ...(parentFails ? [{ flagKey: 'parent', errorCode: parentErrorCode }] : []),
      ])
    }
  )

  it('uses the default depth when precomputing malformed evaluator options', () => {
    const input = dependentRules()
    input.rules!.response.evaluatorParams = fromJson(FlagsConfigurationSchema, {
      evaluatorParams: { maxDependencyDepth: 256 },
    }).evaluatorParams
    const onEvaluationError = jest.fn()

    const result = roundTrip(precomputeConfiguration(input, context, { onEvaluationError }))

    expect(Object.keys(result.precomputed!.response.data.attributes.flags).sort()).toEqual([
      'child',
      'parent',
      'unrelated',
    ])
    expect(result.precomputed?.response.data.attributes.flagEvaluationErrors).toBeUndefined()
    expect(onEvaluationError).not.toHaveBeenCalled()
  })

  it('hashes both top-level maps and encrypts dependency keys with the shared fixed vector', () => {
    const input = dependentRules()
    const source = input.rules!.response
    const { child, parent } = source.flags
    source.flags = { 'checkout-redesign': child, 'new-payment-flow': parent }
    source.strings[2] = 'new-payment-flow'

    const result = roundTrip(
      precomputeConfiguration(input, context, {
        obfuscation: { scheme: 'flag-key-sha256-v1', salt: '000102030405060708090a0b0c0d0e0f' },
      })
    )
    const attributes = result.precomputed!.response.data.attributes
    const root = attributes.flags['48b7d4159a8d76fdedfe394963458bd62c086678150cc050f78fafd2a401ceb2']
    expect(attributes.obfuscated).toBe(true)
    expect(Object.keys(attributes.flags).sort()).toEqual([
      '48b7d4159a8d76fdedfe394963458bd62c086678150cc050f78fafd2a401ceb2',
      '759237c770620cac2495dcc9dc7e4ac5a1093cda7c1eb976f065e9066d55618a',
    ])
    expect(root.dependencyEvaluations).toEqual([
      {
        flagKey: 'tATBHdKpF-zxZ2Fr70UGwTMfPcXSdulh78uKYPpNzVBoSlNnB6qMCTtI1o8',
        isPresentInAssignment: true,
      },
    ])
    expect(attributes.obfuscation?.dependencyKeyEncryption).toEqual({
      scheme: 'dependency-key-hkdf-sha256-aes-256-gcm-v1',
    })
    expect(JSON.stringify(attributes)).not.toContain('checkout-redesign')
    expect(JSON.stringify(attributes)).not.toContain('new-payment-flow')
  })

  it('encodes dependent root failures without fabricating an assignment for an unassigned parent', () => {
    const input = dependentRules()
    input.rules!.response.flags.parent.allocations.length = 0
    const configuration = configurationFromRulesBinary(encodeFlagsConfiguration(input.rules!.response))
    const result = roundTrip(
      precomputeConfiguration(configuration, context, {
        obfuscation: { scheme: 'flag-key-sha256-v1', salt: '000102030405060708090a0b0c0d0e0f' },
      })
    )
    const attributes = result.precomputed!.response.data.attributes
    expect(Object.keys(attributes.flags)).toEqual(['e59b23d6a1d150b3c54f2d029d99081aafc65e4ea3b05200783adecc186f65a1'])
    expect(Object.keys(attributes.flagEvaluationErrors ?? {})).toEqual([
      'ee6ef10f7432d756d81d26ae3ee2790b22cac4358dc2192b8abc367a6fb6f4e8',
    ])
    expect(Object.values(attributes.flagEvaluationErrors ?? {})).toEqual([
      expect.objectContaining({
        reason: 'ERROR',
        errorCode: 'GENERAL',
        dependencyEvaluations: [expect.objectContaining({ reason: 'ERROR', errorCode: 'GENERAL' })],
      }),
    ])
    expect(JSON.stringify(attributes)).not.toContain('child')
    expect(JSON.stringify(attributes)).not.toContain('parent')
  })

  it('applies the same opt-out policy to parent and child assignments', () => {
    const input = dependentRules(
      flag({
        variations: [
          { keyStringIndex: 0, booleanValue: true },
          { keyStringIndex: 1, booleanValue: false },
        ],
        allocations: [
          { key: 'experiment', logExposureEvent: true, splits: [{ reason: 'REASON_SPLIT' }] },
          { key: 'fallback', splits: [{ variationIndex: 1, reason: 'REASON_DEFAULT' }] },
        ],
      })
    )
    const optedOutContext = { ...context, dd_experimentation_opt_out_at: '2026-10-01T00:00:00Z' }
    const active = precomputeConfiguration(input, optedOutContext)
    const optedOut = roundTrip(
      precomputeConfiguration(input, optedOutContext, { experimentationOptOutMode: 'immediate' })
    )
    for (const key of ['child', 'parent']) {
      expect(active.precomputed?.response.data.attributes.flags[key].variationValue).toBe(true)
      expect(optedOut.precomputed?.response.data.attributes.flags[key].variationValue).toBe(false)
    }
    expect(optedOut.precomputed?.response.data.attributes.evaluation_options).toEqual({ experimentation_opt_out: true })
  })

  it.each([
    ['BOOLEAN', { booleanValue: false }, 'boolean', false],
    ['STRING', { stringValueIndex: 2 }, 'string', 'hello'],
    ['INTEGER', { integerValue: '42' }, 'number', 42],
    ['NUMERIC', { numericValue: 3.5 }, 'number', 3.5],
    ['JSON', { jsonStringIndex: 0 }, 'object', { nested: [true, null, 42] }],
  ] as const)('precomputes %s without substituting defaults', (type, variation, expectedType, value) => {
    const input = rules(
      { flag: flag({ variationType: `VARIATION_TYPE_${type}`, variations: [{ keyStringIndex: 0, ...variation }] }) },
      { jsonStrings: [JSON.stringify(value)] }
    )
    const result = precomputeConfiguration(input, context)
    expect(result).toEqual({
      precomputed: {
        context,
        fetchedAt: now.getTime(),
        response: {
          data: {
            attributes: {
              createdAt: now.toISOString(),
              format: 'PRECOMPUTED',
              obfuscated: false,
              environment: { id: environmentId, name: 'test' },
              observeFullEvaluationData: false,
              flags: {
                flag: {
                  allocationKey: 'allocation',
                  variationKey: 'on',
                  variationType: expectedType,
                  variationValue: value,
                  doLog: false,
                  reason: 'STATIC',
                },
              },
            },
          },
        },
      },
    })
    expect(roundTrip(result)).toEqual(result)
    expect(evaluate(roundTrip(result), expectedType, 'flag', null, context)).toMatchObject({
      value,
      variant: 'on',
      reason: 'STATIC',
    })
  })

  it('retains the environment name when evaluating a legacy precomputed configuration without an id', () => {
    const result = precomputeConfiguration(rules(), context)
    delete result.precomputed?.response.data.attributes.environment?.id

    expect(evaluate(roundTrip(result), 'boolean', 'flag', false, context).flagMetadata).toMatchObject({
      __dd_environment_id: '',
      __dd_environment_name: 'test',
    })
  })

  // Rust precomputed.rs explicitly preserves scalar/null JSON with variationType "object".
  it.each([null, 'scalar-json', true, 42, 3.5, [1, false]])('round-trips JSON assignment %j', (value) => {
    const input = rules(
      { flag: flag({ variationType: 'VARIATION_TYPE_JSON', variations: [{ jsonStringIndex: 0 }] }) },
      { jsonStrings: [JSON.stringify(value)] }
    )
    const result = roundTrip(precomputeConfiguration(input, context))
    expect(result.precomputed?.flagErrors).toBeUndefined()
    expect(evaluate(result, 'object', 'flag', { fallback: true }, context)).toMatchObject({ value, reason: 'STATIC' })
  })

  it.each([0, 123])(
    'preserves serial %i, raw split features and consent, but never source rules or ETags',
    (serialId) => {
      const features = [
        { key: 'experiment', value: 'checkout', destinations: ['HOOK', 'EXPOSURE'] },
        { key: 'metric', value: 2, destinations: ['EVALUATION'] },
        { key: 'future', value: true, destinations: ['FUTURE_DESTINATION'] },
      ]
      const input = rules(
        {
          flag: flag({
            allocations: [
              {
                key: 'experiment-allocation',
                logExposureEvent: true,
                splits: [
                  {
                    reason: 'REASON_SPLIT',
                    serialId,
                    features: features.map(({ value, ...feature }) => ({
                      ...feature,
                      ...(typeof value === 'string'
                        ? { stringValue: value }
                        : typeof value === 'number'
                          ? { numberValue: value }
                          : { boolValue: value }),
                    })),
                  },
                ],
              },
            ],
          }),
        },
        { observeFullEvaluationData: true }
      )
      input.rules!.etag = 'rules-etag'
      const direct = evaluate(input, 'boolean', 'flag', false, context)
      expect(direct.flagMetadata?.__dd_split_serial_id).toBe(serialId)
      expect(
        createExposureEvent(context, { ...direct, flagKey: 'flag', flagMetadata: direct.flagMetadata ?? {} })?.serial_id
      ).toBe(serialId)
      const result = roundTrip(precomputeConfiguration(input, context))
      expect(result.rules).toBeUndefined()
      expect(result.precomputed?.etag).toBeUndefined()
      expect(result.precomputed?.response.data.attributes).toMatchObject({
        observeFullEvaluationData: true,
        flags: {
          flag: { allocationKey: 'experiment-allocation', reason: 'SPLIT', doLog: true, serialId, features },
        },
      })
      expect(evaluate(result, 'boolean', 'flag', false, context).flagMetadata).toMatchObject({
        __dd_environment_id: environmentId,
        __dd_environment_name: 'test',
        __dd_split_serial_id: serialId,
        '__dd_feature.experiment': 'checkout',
        '__dd_exposure_feature.experiment': 'checkout',
        '__dd_evaluation_feature.metric': 2,
        __dd_has_evaluation_features: true,
      })
    }
  )

  it.each([
    ['NaN', []],
    ['Infinity', []],
    ['-Infinity', []],
    ['NaN', ['HOOK']],
    ['Infinity', ['HOOK']],
    ['-Infinity', ['HOOK']],
  ])('retains assignments with nonportable feature %s for %j', (numberValue, destinations) => {
    const input = rules({
      flag: flag({
        allocations: [
          {
            key: 'allocation',
            splits: [
              {
                reason: 'REASON_STATIC',
                features: [
                  { key: 'invalid', numberValue, destinations },
                  { key: 'valid', numberValue: 42, destinations: ['HOOK', 'EXPOSURE'] },
                ],
              },
            ],
          },
        ],
      }),
    })
    expect(evaluate(input, 'boolean', 'flag', false, context)).toMatchObject({ value: true, reason: 'STATIC' })
    const onEvaluationError = jest.fn()
    const result = roundTrip(precomputeConfiguration(input, context, { onEvaluationError }))
    expect(evaluate(result, 'boolean', 'flag', false, context)).toMatchObject({
      value: true,
      reason: 'STATIC',
      flagMetadata: { '__dd_feature.valid': 42, '__dd_exposure_feature.valid': 42 },
    })
    expect(result.precomputed?.response.data.attributes.flags.flag.features).toEqual([
      { key: 'valid', value: 42, destinations: ['HOOK', 'EXPOSURE'] },
    ])
    expect(onEvaluationError).not.toHaveBeenCalled()
  })

  it('omits unassigned and failed flags but retains a successful DEFAULT-reason assignment', () => {
    const input = rules({
      assigned: flag({ allocations: [{ key: 'default', splits: [{ reason: 'REASON_DEFAULT' }] }] }),
      unassigned: flag({ allocations: [] }),
      unsupported: flag({ minimumFeatureLevel: 999 }),
      unsafeInteger: flag({
        variationType: 'VARIATION_TYPE_INTEGER',
        variations: [{ integerValue: '9007199254740993' }],
      }),
      badJson: flag({ variationType: 'VARIATION_TYPE_JSON', variations: [{ jsonStringIndex: 999 }] }),
      good: flag(),
    })
    const onEvaluationError = jest.fn()
    const result = roundTrip(precomputeConfiguration(input, context, { onEvaluationError }))
    expect(Object.keys(result.precomputed!.response.data.attributes.flags)).toEqual(['assigned', 'good'])
    expect(evaluate(result, 'boolean', 'assigned', false, context)).toMatchObject({ value: true, reason: 'DEFAULT' })
    expect(onEvaluationError.mock.calls).toEqual([
      [{ flagKey: 'unsupported', errorCode: 'PARSE_ERROR' }],
      [{ flagKey: 'unsafeInteger', errorCode: 'TYPE_MISMATCH' }],
      [{ flagKey: 'badJson', errorCode: 'PARSE_ERROR' }],
    ])
    expect(evaluate(result, 'boolean', 'unassigned', false, context)).toMatchObject({
      value: false,
      errorCode: 'FLAG_NOT_FOUND',
    })
    for (const key of ['unsupported', 'unsafeInteger', 'badJson']) {
      expect(evaluate(result, 'boolean', key, false, context)).toMatchObject({
        value: false,
        errorCode: 'FLAG_NOT_FOUND',
      })
    }
  })

  it('uses rules even if a matching precomputed capability is already present', () => {
    const input = rules()
    input.precomputed = precomputeConfiguration(rules({}), context).precomputed
    expect(evaluate(precomputeConfiguration(input, context), 'boolean', 'flag', false, context).value).toBe(true)
  })

  it('binds a detached context, supports empty rules, and rejects evaluation with another context', () => {
    const subject = { ...context, nested: { plans: ['free'] } }
    const result = precomputeConfiguration(rules(), subject)
    subject.nested.plans.push('paid')
    expect(result.precomputed?.context).toEqual({ ...context, nested: { plans: ['free'] } })
    expect(evaluate(result, 'boolean', 'flag', false, subject)).toMatchObject({ errorCode: 'INVALID_CONTEXT' })
    expect(precomputeConfiguration(rules({}), {}).precomputed?.context).toEqual({})
    expect(roundTrip(precomputeConfiguration(rules({}), {})).precomputed?.response.data.attributes.flags).toEqual({})
  })

  it('excludes the assignment token from snapshots and serialized context without mutating the input', () => {
    const jwt = 'private.jwt.signature'
    const subject = Object.freeze({ ...context, dd_assignment_token: jwt })
    const snapshot = precomputeConfiguration(rules(), subject)
    const wire = configurationToString(snapshot)
    const restored = configurationFromString(wire)
    expect(snapshot.precomputed?.context).toEqual(context)
    expect(getPrecomputedContext(restored)).toEqual(context)
    expect(wire).not.toContain('dd_assignment_token')
    expect(wire).not.toContain(jwt)
    expect(evaluate(restored, 'boolean', 'flag', false, context)).toMatchObject({ value: true, reason: 'STATIC' })
    expect(subject.dd_assignment_token).toBe(jwt)
  })

  it('ignores the assignment token before evaluating snapshot targeting rules', () => {
    const jwt = 'private.jwt.signature'
    const input = rules(
      {
        flag: flag({
          variations: [{ booleanValue: true }, { keyStringIndex: 1, booleanValue: false }],
          allocations: [
            { key: 'token-match', targetingConditionIndex: 0, splits: [{ reason: 'REASON_TARGETING_MATCH' }] },
            { key: 'fallback', splits: [{ variationIndex: 1, reason: 'REASON_DEFAULT' }] },
          ],
        }),
      },
      {
        strings: ['on', 'off', 'dd_assignment_token', jwt],
        attributes: [{ attributePath: { segments: [{ objectKeyStringIndex: 2 }] } }],
        conditions: [{ stringMembership: { attributeIndex: 0, stringIndexes: [3] } }],
      }
    )
    const subject = { ...context, dd_assignment_token: jwt }
    // The fixture would match if the token were passed to the evaluator.
    expect(evaluate(input, 'boolean', 'flag', false, subject).value).toBe(true)
    const snapshot = roundTrip(precomputeConfiguration(input, subject))
    expect(evaluate(snapshot, 'boolean', 'flag', true, context)).toMatchObject({ value: false, reason: 'DEFAULT' })
  })

  it('does not serialize an unusable reserved token value', () => {
    const subject: EvaluationContext = { ...context }
    subject.dd_assignment_token = subject
    expect(precomputeConfiguration(rules(), subject).precomputed?.context).toEqual(context)
    expect(subject.dd_assignment_token).toBe(subject)
  })

  it('does not expose cached JSON or raw feature arrays through the output', () => {
    const input = rules(
      {
        flag: flag({
          variationType: 'VARIATION_TYPE_JSON',
          variations: [{ jsonStringIndex: 0 }],
          allocations: [
            {
              key: 'allocation',
              splits: [
                { reason: 'REASON_STATIC', features: [{ key: 'feature', boolValue: true, destinations: ['HOOK'] }] },
              ],
            },
          ],
        }),
      },
      { jsonStrings: ['{"nested":[1]}'] }
    )
    const first = precomputeConfiguration(input, context)
    const assignment = first.precomputed!.response.data.attributes.flags.flag
    const value = assignment.variationValue as { nested: number[] }
    value.nested.push(2)
    const features = assignment.features as Array<{ destinations: string[] }>
    features[0].destinations.push('EXPOSURE')
    expect(precomputeConfiguration(input, context).precomputed?.response.data.attributes.flags.flag).toMatchObject({
      variationValue: { nested: [1] },
      features: [{ key: 'feature', value: true, destinations: ['HOOK'] }],
    })
  })

  it('omits a JSON assignment that cannot be represented faithfully in the portable wire', () => {
    const input = rules(
      {
        bad: flag({ variationType: 'VARIATION_TYPE_JSON', variations: [{ jsonStringIndex: 0 }] }),
        good: flag(),
      },
      { jsonStrings: ['{"overflow":1e400}'] }
    )
    const onEvaluationError = jest.fn()
    const result = roundTrip(precomputeConfiguration(input, context, { onEvaluationError }))
    expect(Object.keys(result.precomputed!.response.data.attributes.flags)).toEqual(['good'])
    expect(onEvaluationError).toHaveBeenCalledWith({ flagKey: 'bad', errorCode: 'PARSE_ERROR' })
  })

  it.each([false, true])(
    'fails a dependent root when its prerequisite is not portable, parentFirst=%s',
    (parentFirst) => {
      const input = dependentRules(
        flag({ variationType: 'VARIATION_TYPE_JSON', variations: [{ keyStringIndex: 0, jsonStringIndex: 0 }] }),
        { jsonStrings: ['{"overflow":1e400}'] }
      )
      if (parentFirst) {
        const { child, parent, unrelated } = input.rules!.response.flags
        input.rules!.response.flags = { parent, child, unrelated }
      }
      const onEvaluationError = jest.fn()
      const attributes = roundTrip(precomputeConfiguration(input, context, { onEvaluationError })).precomputed!.response
        .data.attributes
      expect(Object.keys(attributes.flags)).toEqual(['unrelated'])
      expect(attributes.flagEvaluationErrors).not.toHaveProperty('parent')
      expect(attributes.flagEvaluationErrors).toMatchObject({
        child: {
          reason: 'ERROR',
          errorCode: 'GENERAL',
          dependencyEvaluations: [{ flagKey: 'parent', reason: 'ERROR', errorCode: 'PARSE_ERROR' }],
        },
      })
      expect(onEvaluationError.mock.calls.map(([error]) => error)).toEqual(
        expect.arrayContaining([
          { flagKey: 'parent', errorCode: 'PARSE_ERROR' },
          { flagKey: 'child', errorCode: 'GENERAL' },
        ])
      )
    }
  )

  it('retains dependency status when a deeply nested prerequisite value cannot be cloned', () => {
    const depth = 10_000
    const deeplyNestedJson = `${'{"nested":'.repeat(depth)}null${'}'.repeat(depth)}`
    const input = dependentRules(
      flag({ variationType: 'VARIATION_TYPE_JSON', variations: [{ keyStringIndex: 0, jsonStringIndex: 0 }] }),
      { jsonStrings: [deeplyNestedJson] }
    )

    const attributes = roundTrip(precomputeConfiguration(input, context)).precomputed!.response.data.attributes
    expect(Object.keys(attributes.flags)).toEqual(['unrelated'])
    expect(attributes.flagEvaluationErrors).not.toHaveProperty('parent')
    expect(attributes.flagEvaluationErrors).toMatchObject({
      child: {
        reason: 'ERROR',
        errorCode: 'GENERAL',
        dependencyEvaluations: [{ flagKey: 'parent', reason: 'ERROR', errorCode: 'PARSE_ERROR' }],
      },
    })
  })

  it.each([false, true])(
    'reconciles transitive serialization failures against the final assignments, parentFirst=%s',
    (parentFirst) => {
      const dependent = (targetingConditionIndex: number): JsonObject =>
        flag({
          allocations: [
            {
              key: 'matched',
              targetingConditionIndex,
              splits: [{ reason: 'REASON_TARGETING_MATCH' }],
            },
          ],
        })
      const parent = dependent(0)
      const root = dependent(1)
      const grandparent = flag({
        variationType: 'VARIATION_TYPE_JSON',
        variations: [{ keyStringIndex: 0, jsonStringIndex: 0 }],
      })
      const input = rules(
        parentFirst
          ? { parent, root, grandparent, unrelated: flag() }
          : { root, parent, grandparent, unrelated: flag() },
        {
          strings: ['on', 'off', 'grandparent', 'parent'],
          jsonStrings: ['{"overflow":1e400}'],
          conditions: [
            { flagEvaluationStringMembership: { flagKeyStringIndex: 2, variantKeyStringIndexes: [0] } },
            { flagEvaluationStringMembership: { flagKeyStringIndex: 3, variantKeyStringIndexes: [0] } },
          ],
        }
      )

      const attributes = roundTrip(precomputeConfiguration(input, context)).precomputed!.response.data.attributes
      expect(Object.keys(attributes.flags)).toEqual(['unrelated'])
      expect(attributes.flagEvaluationErrors).not.toHaveProperty('grandparent')
      expect(attributes.flagEvaluationErrors).toMatchObject({
        parent: {
          reason: 'ERROR',
          errorCode: 'GENERAL',
          dependencyEvaluations: [{ flagKey: 'grandparent', reason: 'ERROR', errorCode: 'PARSE_ERROR' }],
        },
        root: {
          reason: 'ERROR',
          errorCode: 'GENERAL',
          dependencyEvaluations: expect.arrayContaining([
            { flagKey: 'grandparent', reason: 'ERROR', errorCode: 'PARSE_ERROR' },
            {
              flagKey: 'parent',
              reason: 'ERROR',
              errorCode: 'GENERAL',
              errorMessage: 'Dependency has no serializable assignment',
            },
          ]),
        },
      })
    }
  )

  it('keeps a nonportable root absent without fabricating an error-map assignment', () => {
    const input = dependentRules()
    const source = input.rules!.response
    source.flags.child.variationType = VariationType.JSON
    source.flags.child.variations = [
      { ...source.flags.child.variations[0], value: { case: 'jsonStringIndex', value: 0 } },
    ]
    source.jsonStrings = ['{"overflow":1e400}']
    const attributes = roundTrip(precomputeConfiguration(input, context)).precomputed!.response.data.attributes
    expect(attributes.flags).toHaveProperty('parent')
    expect(attributes.flags).not.toHaveProperty('child')
    expect(attributes.flagEvaluationErrors?.child).toBeUndefined()
  })

  it('evaluates targeting and sharding for the requested subject', () => {
    const input = rules(
      {
        flag: flag({
          variations: [{ booleanValue: true }, { keyStringIndex: 1, booleanValue: false }],
          allocations: [
            {
              key: 'us',
              targetingConditionIndex: 0,
              partitionKey: [{ shardMd5: { attributeIndex: 1, salt: 'test', totalShards: '100' } }],
              splits: [{ reason: 'REASON_TARGETING_MATCH', ranges: [{ from: '0', to: '100' }] }],
            },
            { key: 'other', splits: [{ variationIndex: 1, reason: 'REASON_DEFAULT' }] },
          ],
        }),
        static: flag(),
      },
      {
        attributes: [{ attributePath: { segments: [{ objectKeyStringIndex: 3 }] } }, { targetingKey: {} }],
        conditions: [{ stringMembership: { attributeIndex: 0, stringIndexes: [4] } }],
      }
    )
    for (const [country, value, reason] of [
      ['US', true, 'TARGETING_MATCH'],
      ['FR', false, 'DEFAULT'],
    ] as const) {
      const subject = { ...context, country }
      expect(
        evaluate(roundTrip(precomputeConfiguration(input, subject)), 'boolean', 'flag', !value, subject)
      ).toMatchObject({ value, reason })
    }
    const onEvaluationError = jest.fn()
    const result = precomputeConfiguration(input, { country: 'US' }, { onEvaluationError })
    expect(Object.keys(result.precomputed!.response.data.attributes.flags)).toEqual(['static'])
    expect(onEvaluationError).toHaveBeenCalledWith({ flagKey: 'flag', errorCode: 'TARGETING_KEY_MISSING' })
  })

  it('omits a flag with an invalid shard attribute without rejecting a valid context', () => {
    const input = rules(
      {
        sharded: flag({
          allocations: [
            {
              key: 'allocation',
              partitionKey: [{ shardMd5: { attributeIndex: 0, salt: 'test', totalShards: '100' } }],
              splits: [{ reason: 'REASON_SPLIT', ranges: [{ from: '0', to: '100' }] }],
            },
          ],
        }),
        static: flag(),
      },
      { attributes: [{ attributePath: { segments: [{ objectKeyStringIndex: 3 }] } }] }
    )
    const subject = { targetingKey: 'subject' }
    const onEvaluationError = jest.fn()
    const result = roundTrip(precomputeConfiguration(input, subject, { onEvaluationError }))
    expect(Object.keys(result.precomputed!.response.data.attributes.flags)).toEqual(['static'])
    expect(evaluate(result, 'boolean', 'static', false, subject).value).toBe(true)
    expect(evaluate(result, 'boolean', 'sharded', false, subject)).toMatchObject({
      value: false,
      reason: 'ERROR',
      errorCode: 'FLAG_NOT_FOUND',
    })
    expect(onEvaluationError).toHaveBeenCalledTimes(1)
    expect(onEvaluationError).toHaveBeenCalledWith({ flagKey: 'sharded', errorCode: 'INVALID_CONTEXT' })
  })

  it('selects different splits for distinct subjects across repeated snapshots', () => {
    const input = rules(
      {
        flag: flag({
          variations: [{ booleanValue: true }, { keyStringIndex: 1, booleanValue: false }],
          allocations: [
            {
              key: 'allocation',
              partitionKey: [{ shardMd5: { attributeIndex: 0, salt: '', totalShards: '100' } }],
              splits: [
                { variationIndex: 0, reason: 'REASON_SPLIT', ranges: [{ from: '0', to: '75' }] },
                { variationIndex: 1, reason: 'REASON_SPLIT', ranges: [{ from: '75', to: '100' }] },
              ],
            },
          ],
        }),
        static: flag(),
      },
      { attributes: [{ targetingKey: {} }] }
    )
    for (const [targetingKey, shard, value, variant] of [
      ['a', 77, false, 'off'],
      ['b', 70, true, 'on'],
      ['a', 77, false, 'off'],
    ] as const) {
      expect(createHash('md5').update(targetingKey).digest().readUInt32BE(0) % 100).toBe(shard)
      const subject = { targetingKey, country: 'US' }
      const snapshot = precomputeConfiguration(input, subject)
      for (const result of [snapshot, roundTrip(snapshot)]) {
        expect(result.precomputed?.context).toEqual(subject)
        expect(evaluate(result, 'boolean', 'flag', !value, subject)).toMatchObject({ value, variant, reason: 'SPLIT' })
        expect(evaluate(result, 'boolean', 'static', false, subject).value).toBe(true)
      }
    }
  })

  it('captures the time once for all time-partitioned flags', () => {
    const timedFlag = flag({
      allocations: [
        {
          key: 'time',
          partitionKey: [{ time: {} }],
          splits: [
            { reason: 'REASON_STATIC', ranges: [{ from: String(now.getTime()), to: String(now.getTime() + 1) }] },
          ],
        },
      ],
    })
    const time = jest
      .spyOn(clock, 'timeStampNow')
      .mockReturnValueOnce(now.getTime() as clock.TimeStamp)
      .mockReturnValue((now.getTime() + 1) as clock.TimeStamp)
    const result = precomputeConfiguration(rules({ first: timedFlag, second: timedFlag }), context)
    expect(time).toHaveBeenCalledTimes(1)
    expect(Object.keys(result.precomputed!.response.data.attributes.flags)).toEqual(['first', 'second'])
  })

  it.each(['disabled', 'immediate', 'future_experiments_only'] as const)(
    'acknowledges %s experimentation opt-out',
    (mode) => {
      const subject = { ...context, dd_experimentation_opt_out_at: '2026-10-01T08:00:00.123456789-04:00' }
      const experiment = (activation: string) =>
        flag({
          variations: [{ booleanValue: true }, { keyStringIndex: 1, booleanValue: false }],
          allocations: [
            {
              key: 'experiment',
              logExposureEvent: true,
              randomizationActivatedAt: activation,
              splits: [{ reason: 'REASON_STATIC' }],
            },
            { key: 'ordinary', splits: [{ variationIndex: 1, reason: 'REASON_DEFAULT' }] },
          ],
        })
      const input = rules({
        before: experiment('2026-10-01T12:00:00.123456788Z'),
        at: experiment('2026-10-01T12:00:00.123456789Z'),
      })
      const result = roundTrip(precomputeConfiguration(input, subject, { experimentationOptOutMode: mode }))
      for (const key of ['before', 'at']) {
        const expected = mode === 'disabled' || (mode === 'future_experiments_only' && key === 'before')
        expect(evaluate(result, 'boolean', key, !expected, subject, undefined, mode)).toMatchObject({ value: expected })
        expect(evaluate(result, 'boolean', key, !expected, subject, undefined, mode).errorCode).toBeUndefined()
      }
      expect(result.precomputed!.response.data.attributes.evaluation_options).toEqual(
        mode === 'disabled'
          ? undefined
          : mode === 'immediate'
            ? { experimentation_opt_out: true }
            : {
                experimentation_opt_out_mode: mode,
                dd_experimentation_opt_out_at: '2026-10-01T12:00:00.123456789Z',
              }
      )
      if (mode !== 'disabled')
        expect(evaluate(result, 'boolean', 'at', false, subject).errorCode).toBe('INVALID_CONTEXT')
    }
  )

  it('runs sanitized diagnostics after evaluation, without leaking source values or changing neighboring assignments', () => {
    const input = rules({ bad: flag({ minimumFeatureLevel: 1 }), good: flag() })
    const onEvaluationError = jest.fn(() => {
      input.rules!.response.flags.good.variations[0].value = { case: 'booleanValue', value: false }
    })
    const result = precomputeConfiguration(input, context, { onEvaluationError })
    expect(evaluate(result, 'boolean', 'good', false, context).value).toBe(true)
    expect(onEvaluationError.mock.calls).toEqual([[{ flagKey: 'bad', errorCode: 'PARSE_ERROR' }]])
    expect(() =>
      precomputeConfiguration(input, context, {
        onEvaluationError: () => {
          throw new Error('callback')
        },
      })
    ).toThrow('callback')
  })

  it('retains hostile flag and context keys as own data properties', () => {
    const subject = JSON.parse('{"__proto__":{"x":1},"targetingKey":"subject"}')
    const input = rules()
    const prepared = input.rules!.response
    prepared.flags = Object.fromEntries(
      ['__proto__', 'constructor', 'toString'].map((key) => [key, prepared.flags.flag])
    )
    const result = roundTrip(precomputeConfiguration(input, subject))
    for (const key of ['__proto__', 'constructor', 'toString']) {
      expect(evaluate(result, 'boolean', key, false, subject).value).toBe(true)
    }
    expect(Object.getPrototypeOf(result.precomputed?.context)).toBe(Object.prototype)
  })

  it.each([undefined, null, {}, { rulesError: 'bad wire' }, { rules: { response: {} } }])(
    'rejects missing/malformed rules input %j',
    (input) => {
      expect(() => precomputeConfiguration(input as FlagsConfiguration, context)).toThrow(ConfigurationPrecomputeError)
      expect(() => precomputeConfiguration(input as FlagsConfiguration, context)).toThrow(
        expect.objectContaining({ code: 'invalid_configuration' })
      )
    }
  )

  it.each([
    null,
    [],
    { experimentationOptOutMode: 'unknown' },
    { onEvaluationError: true },
    { obfuscation: { scheme: 'unknown', salt: '0'.repeat(32) } },
    { obfuscation: { scheme: 'flag-key-sha256-v1', salt: 'short' } },
    {
      obfuscation: {
        scheme: 'flag-key-sha256-v1',
        salt: '0'.repeat(32),
        dependencyKeyEncryption: { scheme: 'unknown' },
      },
    },
  ])('rejects invalid options %j', (options) => {
    expect(() => precomputeConfiguration(rules(), context, options as PrecomputeConfigurationOptions)).toThrow(
      expect.objectContaining({ code: 'invalid_options' })
    )
  })

  it.each([
    null,
    [],
    { targetingKey: 1 },
    { field: undefined },
    { field: Number.NaN },
    { field: new Date() },
    { field: BigInt(1) },
  ])('rejects nonportable context %#', (subject) => {
    expect(() => precomputeConfiguration(rules(), subject as unknown as EvaluationContext)).toThrow(
      expect.objectContaining({ code: 'invalid_context' })
    )
  })

  it('rejects circular or unreadable contexts without exposing their contents', () => {
    const circular: EvaluationContext = {}
    circular.self = circular
    const unreadable = {
      get targetingKey(): string {
        throw new Error('secret context')
      },
    }
    for (const subject of [circular, unreadable]) {
      expect(() => precomputeConfiguration(rules(), subject)).toThrow(
        expect.objectContaining({ code: 'invalid_context' })
      )
      expect(() => precomputeConfiguration(rules(), subject)).not.toThrow('secret context')
    }
  })

  it('only validates opt-out timestamps when opt-out is enabled', () => {
    const subject = { ...context, dd_experimentation_opt_out_at: 'invalid' }
    expect(() => precomputeConfiguration(rules(), subject)).not.toThrow()
    expect(() => precomputeConfiguration(rules(), subject, { experimentationOptOutMode: 'immediate' })).toThrow(
      expect.objectContaining({ code: 'invalid_context' })
    )
  })
})
