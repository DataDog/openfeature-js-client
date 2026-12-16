import { fromJson, type JsonObject } from '@bufbuild/protobuf'
import type { EvaluationContext, Logger } from '@openfeature/core'
import { FlagsConfigurationSchema } from '../configuration/generated/ufc_pb'
import { prepareRulesResponse } from '../configuration/prepared-rules-response'
import type { TimeStamp } from '../time'
import { evaluateProtobufConfiguration } from './evaluateProtobufConfiguration'
import { MD5Sharder } from './sharders'

const logger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
const MAX_UINT32 = '4294967295'

function md5(totalShards = '100'): JsonObject {
  return { shardMd5: { salt: 'shard-', attributeIndex: 0, totalShards } }
}

function split(ranges: JsonObject[], variationIndex = 0, reason = 'REASON_SPLIT'): JsonObject {
  return { ranges, variationIndex, reason }
}

function configuration(partitionKey: JsonObject[], splits: JsonObject[]) {
  return prepareRulesResponse(
    fromJson(FlagsConfigurationSchema, {
      environmentName: 'test',
      createdAt: '2026-01-01T00:00:00Z',
      strings: ['match', 'trap'],
      attributes: [{ targetingKey: {} }],
      flags: {
        test: {
          variationType: 'VARIATION_TYPE_BOOLEAN',
          variations: [
            { keyStringIndex: 0, booleanValue: true },
            { keyStringIndex: 1, booleanValue: false },
          ],
          allocations: [{ key: 'allocation', partitionKey, splits }],
        },
        healthy: {
          variationType: 'VARIATION_TYPE_BOOLEAN',
          variations: [{ keyStringIndex: 0, booleanValue: true }],
          allocations: [{ key: 'healthy', splits: [{ variationIndex: 0, reason: 'REASON_STATIC' }] }],
        },
      },
    })
  )
}

function evaluate(
  config: ReturnType<typeof configuration>,
  context: EvaluationContext = { targetingKey: 'subject' },
  timestamp = Date.UTC(2026, 0, 1),
  flag = 'test'
) {
  return evaluateProtobufConfiguration(config, 'boolean', flag, false, context, logger, timestamp as TimeStamp)
}

describe('protobuf shard dimensions', () => {
  afterEach(() => jest.restoreAllMocks())

  it('accepts UInt32 maximum shard count and both range bounds', () => {
    const config = configuration(
      [md5(MAX_UINT32)],
      [split([{ from: MAX_UINT32, to: MAX_UINT32 }], 1), split([{ from: '0', to: MAX_UINT32 }])]
    )

    expect(evaluate(config)).toMatchObject({ value: true, reason: 'SPLIT' })
  })

  it.each([
    ['totalShards', '4294967296', { from: '0', to: '100' }],
    ['range start', MAX_UINT32, { from: '4294967296', to: '4294967296' }],
    ['range end', MAX_UINT32, { from: '0', to: '4294967296' }],
  ] as const)('rejects %s above UInt32 without affecting another flag', (_field, totalShards, range) => {
    const config = configuration([md5(totalShards)], [split([range])])

    expect(evaluate(config)).toMatchObject({ value: false, reason: 'ERROR', errorCode: 'PARSE_ERROR' })
    expect(evaluate(config, {}, undefined, 'healthy')).toMatchObject({ value: true, reason: 'STATIC' })
  })

  it('preserves exact time bounds wider than UInt32 and Number.MAX_SAFE_INTEGER', () => {
    const config = configuration([{ time: {} }], [split([{ from: '4294967296', to: '9007199254740993' }])])

    expect(evaluate(config, {}, Number.MAX_SAFE_INTEGER + 1)).toMatchObject({ value: true, reason: 'SPLIT' })
  })

  it.each<EvaluationContext>([{}, { targetingKey: '' }, { targetingKey: 'subject' }])(
    'selects an unconstrained split without hashing for context %j',
    (context) => {
      const hash = jest.spyOn(MD5Sharder.prototype, 'getShard')
      const config = configuration(
        [{ time: {} }, md5()],
        [split([{ from: '0' }, {}], 0, 'REASON_STATIC'), split([{}, { from: '0', to: '0' }], 1)]
      )

      expect(evaluate(config, context)).toMatchObject({ value: true, reason: 'STATIC' })
      expect(hash).not.toHaveBeenCalled()
    }
  )

  it('does not hash a later dimension after an earlier time range fails', () => {
    const hash = jest.spyOn(MD5Sharder.prototype, 'getShard')
    const config = configuration(
      [{ time: {} }, md5()],
      [split([{ from: '100' }, { from: '0', to: '100' }], 1), split([{}, {}], 0, 'REASON_STATIC')]
    )

    expect(evaluate(config, {}, 0)).toMatchObject({ value: true, reason: 'STATIC' })
    expect(hash).not.toHaveBeenCalled()
  })

  it('still requires a targeting key when an MD5 bound is reached', () => {
    const config = configuration([md5()], [split([{ from: '0', to: '100' }])])

    expect(evaluate(config, {})).toMatchObject({
      value: false,
      reason: 'ERROR',
      errorCode: 'TARGETING_KEY_MISSING',
    })
  })

  it('hashes an explicitly empty targeting key instead of reporting it missing', () => {
    const hash = jest.spyOn(MD5Sharder.prototype, 'getShard')
    const config = configuration(
      [{ shardMd5: { salt: 'constrained-shard-dimension-', attributeIndex: 0, totalShards: '100' } }],
      [split([{ from: '0', to: '50' }])]
    )

    const result = evaluate(config, { targetingKey: '' })
    expect(result).toMatchObject({ value: false, reason: 'DEFAULT' })
    expect(result.errorCode).toBeUndefined()
    expect(hash).toHaveBeenCalledWith('constrained-shard-dimension-', 100)
  })

  it('reuses a computed MD5 bucket across reached splits', () => {
    const hash = jest.spyOn(MD5Sharder.prototype, 'getShard').mockReturnValue(75)
    const config = configuration([md5()], [split([{ from: '0', to: '50' }], 1), split([{ from: '50', to: '100' }])])

    expect(evaluate(config)).toMatchObject({ value: true, reason: 'SPLIT' })
    expect(hash).toHaveBeenCalledTimes(1)
  })
})
