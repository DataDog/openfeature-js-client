import { fromJson } from '@bufbuild/protobuf'
import type { Logger } from '@openfeature/core'
import type { FlagsConfiguration } from '../configuration/configuration'
import { FlagsConfigurationSchema } from '../configuration/generated/ufc_pb'
import { configurationFromRulesBinary } from '../configuration/rules-wire'
import { encodeFlagsConfiguration } from '../configuration/ufc-protobuf'
import { configurationFromString, configurationToString } from '../configuration/wire'
import { evaluate, evaluateRulesBasedConfiguration } from './evaluation'
import type { UniversalFlagConfigurationV1, VariantType } from './ufc-v1'

const logger: Logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
const context = { targetingKey: 'subject' }
const defaultValue = -99

function jsonConfiguration(value: number, variationType: VariantType): UniversalFlagConfigurationV1 {
  return {
    createdAt: '2026-01-01T00:00:00Z',
    format: 'SERVER',
    environment: { name: 'test' },
    flags: {
      integer: {
        key: 'integer',
        enabled: true,
        variationType,
        variations: { value: { key: 'value', value } },
        allocations: [{ key: 'static', doLog: false, splits: [{ variationKey: 'value', shards: [] }] }],
      },
    },
  }
}

function protobufConfiguration(source: string): FlagsConfiguration {
  return configurationFromRulesBinary(
    encodeFlagsConfiguration(
      fromJson(FlagsConfigurationSchema, {
        strings: ['value'],
        flags: {
          integer: {
            variationType: 'VARIATION_TYPE_INTEGER',
            variations: [{ keyStringIndex: 0, integerValue: source }],
            allocations: [{ key: 'static', splits: [{ variationIndex: 0, reason: 'REASON_STATIC' }] }],
          },
          healthy: {
            variationType: 'VARIATION_TYPE_BOOLEAN',
            variations: [{ keyStringIndex: 0, booleanValue: true }],
            allocations: [{ key: 'static', splits: [{ variationIndex: 0, reason: 'REASON_STATIC' }] }],
          },
        },
      })
    )
  )
}

function numericProtobufConfiguration(value: number): FlagsConfiguration {
  return configurationFromRulesBinary(
    encodeFlagsConfiguration(
      fromJson(FlagsConfigurationSchema, {
        strings: ['value'],
        flags: {
          numeric: {
            variationType: 'VARIATION_TYPE_NUMERIC',
            variations: [{ keyStringIndex: 0, numericValue: value }],
            allocations: [{ key: 'static', splits: [{ variationIndex: 0, reason: 'REASON_STATIC' }] }],
          },
        },
      })
    )
  )
}

describe('rules numeric conversions', () => {
  it.each([2 ** 53, 2 ** 53 + 2, 2 ** 60, -(2 ** 63), 2 ** 63 - 1024])(
    'returns the exactly representable INTEGER object value %s',
    (value) => {
      const result = evaluateRulesBasedConfiguration(
        jsonConfiguration(value, 'INTEGER'),
        'number',
        'integer',
        defaultValue,
        context,
        logger
      )

      expect(result).toMatchObject({ value })
      expect(result.reason).not.toBe('ERROR')
    }
  )

  it.each([2 ** 63, -(2 ** 63) - 2048, 1e100, 2.5, NaN, Infinity])(
    'rejects INTEGER object value %s outside the signed int64 domain',
    (value) => {
      expect(
        evaluateRulesBasedConfiguration(
          jsonConfiguration(value, 'INTEGER'),
          'number',
          'integer',
          defaultValue,
          context,
          logger
        )
      ).toMatchObject({ value: defaultValue, reason: 'ERROR', errorCode: 'PARSE_ERROR' })
    }
  )

  it.each([2.5, 3, 2 ** 53, -1e300, 1e300])('keeps the finite NUMERIC JSON value %s', (value) => {
    expect(
      evaluateRulesBasedConfiguration(
        jsonConfiguration(value, 'NUMERIC'),
        'number',
        'integer',
        defaultValue,
        context,
        logger
      )
    ).toMatchObject({ value, reason: 'STATIC', variant: 'value' })
  })

  it.each([-1e300, 1e300])('keeps the finite NUMERIC protobuf value %s after decoding', (value) => {
    const configuration = numericProtobufConfiguration(value)
    expect(configuration.rules?.response.flags.numeric.variations[0].value).toEqual({ case: 'numericValue', value })
    const result = evaluate(configuration, 'number', 'numeric', defaultValue, context)
    expect(result).toMatchObject({ value, reason: 'STATIC', variant: 'value' })
    expect(result.errorCode).toBeUndefined()
  })

  it.each([-1e300, 1e300])('keeps the finite NUMERIC value %s through repeated portable serialization', (value) => {
    let configuration = numericProtobufConfiguration(value)
    for (let generation = 0; generation < 3; generation++) {
      configuration = configurationFromString(configurationToString(configuration))
      expect(configuration.rules?.response.flags.numeric.variations[0].value).toEqual({ case: 'numericValue', value })
      const result = evaluate(configuration, 'number', 'numeric', defaultValue, context)
      expect(result).toMatchObject({ value, reason: 'STATIC', variant: 'value' })
      expect(result.errorCode).toBeUndefined()
    }
  })

  it.each([
    '9007199254740992',
    '9007199254740994',
    '1152921504606846976',
    '-9007199254740992',
    '-9223372036854775808',
    '9223372036854774784',
  ])('returns exact protobuf int64 %s through portable configuration', (source) => {
    const configuration = configurationFromString(configurationToString(protobufConfiguration(source)))

    expect(evaluate(configuration, 'number', 'integer', defaultValue, context)).toMatchObject({
      value: Number(source),
      reason: 'STATIC',
    })
  })

  it.each(['9007199254740993', '-9007199254740993', '9223372036854775807'])(
    'preserves protobuf int64 %s and returns TYPE_MISMATCH for its Number conversion',
    (source) => {
      let configuration = protobufConfiguration(source)
      for (let generation = 0; generation < 3; generation++) {
        configuration = configurationFromString(configurationToString(configuration))
        expect(configuration.rules?.response.flags.integer.variations[0].value).toEqual({
          case: 'integerValue',
          value: BigInt(source),
        })
        expect(evaluate(configuration, 'number', 'integer', defaultValue, context)).toMatchObject({
          value: defaultValue,
          reason: 'ERROR',
          errorCode: 'TYPE_MISMATCH',
        })
        expect(evaluate(configuration, 'boolean', 'healthy', false, context)).toMatchObject({
          value: true,
          reason: 'STATIC',
        })
      }
    }
  )
})
