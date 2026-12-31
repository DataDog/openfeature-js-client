import fs from 'node:fs'
import path from 'node:path'
import { create } from '@bufbuild/protobuf'
import type { EvaluationContext, FlagValue, FlagValueType, Logger } from '@openfeature/core'
import { createExposureEvent } from '../../src/configuration'
import { FlagsConfigurationSchema, Reason, VariationType } from '../../src/configuration/generated/ufc_pb'
import { decodeFlagsConfiguration, encodeFlagsConfiguration } from '../../src/configuration/ufc-protobuf'
import {
  evaluateFlags,
  evaluateRulesBasedConfiguration,
  type Flag,
  type FlagEvaluationResult,
  type UniversalFlagConfigurationV1,
  variantTypeToFlagValueType,
} from '../../src/evaluation'
import { OperatorType } from '../../src/evaluation/rules'
import type { TestCase } from '../TestCaseResult.types'

const logger: Logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }
const fixtureDirectory = path.join(__dirname, '../ffe-system-test-data')

describe('evaluateFlags', () => {
  it('returns one result per key in flagKeys order and evaluates a duplicate once', () => {
    const config = configuration({ a: booleanFlag('a', 'on'), b: booleanFlag('b', 'off') })

    const results = evaluateFlags(config, { targetingKey: 'subject' }, { flagKeys: ['b', 'a', 'b'] })

    expect(results.map(({ flagKey, value }) => ({ flagKey, value }))).toEqual([
      { flagKey: 'b', value: false },
      { flagKey: 'a', value: true },
    ])
  })

  it('returns an empty list for empty flagKeys', () => {
    expect(evaluateFlags(configuration({ a: booleanFlag('a', 'on') }), {}, { flagKeys: [] })).toEqual([])
  })

  it.each([
    ['missing options', undefined],
    ['missing flagKeys', {}],
    ['a string', { flagKeys: 'a' }],
    ['a non-string key', { flagKeys: ['a', 1] }],
  ])('throws TypeError for %s', (_name, options) => {
    expect(() => evaluateFlags(configuration({}), {}, options as never)).toThrow(TypeError)
  })

  it('takes the type of each flag from its variationType', () => {
    const config = configuration({
      bool: booleanFlag('bool', 'on'),
      text: valueFlag('text', 'STRING', 'blue'),
      count: valueFlag('count', 'INTEGER', 3),
      ratio: valueFlag('ratio', 'NUMERIC', 0.5),
      json: valueFlag('json', 'JSON', { theme: 'dark' }),
    })

    const results = evaluateFlags(config, { targetingKey: 'subject' }, { flagKeys: Object.keys(config.flags) })

    expect(results.map(({ flagKey, value, reason, errorCode }) => ({ flagKey, value, reason, errorCode }))).toEqual([
      { flagKey: 'bool', value: true, reason: 'STATIC', errorCode: undefined },
      { flagKey: 'text', value: 'blue', reason: 'STATIC', errorCode: undefined },
      { flagKey: 'count', value: 3, reason: 'STATIC', errorCode: undefined },
      { flagKey: 'ratio', value: 0.5, reason: 'STATIC', errorCode: undefined },
      { flagKey: 'json', value: { theme: 'dark' }, reason: 'STATIC', errorCode: undefined },
    ])
  })

  it('takes the type from a protobuf configuration', () => {
    const config = decodeFlagsConfiguration(
      encodeFlagsConfiguration(
        create(FlagsConfigurationSchema, {
          environmentName: 'test',
          strings: ['blue'],
          flags: {
            text: {
              variationType: VariationType.STRING,
              variations: [{ keyStringIndex: 0, value: { case: 'stringValueIndex', value: 0 } }],
              allocations: [
                {
                  key: 'static',
                  partitionKey: [],
                  splits: [{ ranges: [], variationIndex: 0, serialId: 7, reason: Reason.STATIC }],
                  logExposureEvent: true,
                },
              ],
            },
          },
        })
      )
    )

    const [result] = evaluateFlags(config, { targetingKey: 'subject' }, { flagKeys: ['text'] })

    expect(result).toMatchObject({ flagKey: 'text', value: 'blue', variant: 'blue', reason: 'STATIC' })
    expect(result.exposures).toEqual([{ flagKey: 'text', variant: 'blue', flagMetadata: result.flagMetadata }])
  })

  it('gives FLAG_NOT_FOUND and no value for a key that is not configured', () => {
    const [result] = evaluateFlags(configuration({}), {}, { flagKeys: ['missing'] })

    expect(result).toMatchObject({ flagKey: 'missing', value: undefined, reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' })
    expect(result.exposures).toEqual([])
  })

  it('gives PROVIDER_NOT_READY for every key when there is no configuration', () => {
    const results = evaluateFlags(undefined, {}, { flagKeys: ['a', 'b'] })

    expect(results.map(({ errorCode, value }) => ({ errorCode, value }))).toEqual([
      { errorCode: 'PROVIDER_NOT_READY', value: undefined },
      { errorCode: 'PROVIDER_NOT_READY', value: undefined },
    ])
  })

  it('gives no value for a disabled or unassigned flag', () => {
    const config = configuration({
      disabled: { ...booleanFlag('disabled', 'on'), enabled: false },
      unassigned: { ...booleanFlag('unassigned', 'on'), allocations: [] },
    })

    const results = evaluateFlags(config, { targetingKey: 'subject' }, { flagKeys: ['disabled', 'unassigned'] })

    expect(results.map(({ value, variant, exposures }) => ({ value, variant, exposures }))).toEqual([
      { value: undefined, variant: undefined, exposures: [] },
      { value: undefined, variant: undefined, exposures: [] },
    ])
  })

  it('returns detached object values', () => {
    const config = configuration({ json: valueFlag('json', 'JSON', { nested: { theme: 'dark' } }) })

    const [first] = evaluateFlags(config, { targetingKey: 'subject' }, { flagKeys: ['json'] })
    ;(first.value as { nested: { theme: string } }).nested.theme = 'changed'
    const [second] = evaluateFlags(config, { targetingKey: 'subject' }, { flagKeys: ['json'] })

    expect(second.value).toEqual({ nested: { theme: 'dark' } })
  })

  it('gives INVALID_CONTEXT on every result for an invalid opt-out timestamp', () => {
    const config = configuration({ a: booleanFlag('a', 'on'), b: booleanFlag('b', 'on') })

    const results = evaluateFlags(
      config,
      { targetingKey: 'subject', dd_experimentation_opt_out_at: 'not a timestamp' },
      { flagKeys: ['a', 'b'], experimentationOptOutMode: 'immediate' }
    )

    expect(results.map(({ errorCode, value }) => ({ errorCode, value }))).toEqual([
      { errorCode: 'INVALID_CONTEXT', value: undefined },
      { errorCode: 'INVALID_CONTEXT', value: undefined },
    ])
  })

  it('gives no exposure when the allocation does not log', () => {
    const flag = booleanFlag('quiet', 'on')
    flag.allocations[0].doLog = false

    const [result] = evaluateFlags(configuration({ quiet: flag }), { targetingKey: 'subject' }, { flagKeys: ['quiet'] })

    expect(result.value).toBe(true)
    expect(result.exposures).toEqual([])
  })

  describe('dependent flags', () => {
    const config = configuration({
      root: dependentBooleanFlag('root', [flagCondition('prerequisite', ['on'])]),
      prerequisite: booleanFlag('prerequisite', 'on'),
      broken: dependentBooleanFlag('broken', [flagCondition('absent', ['on'])]),
    })

    it('evaluates, exposes and returns a prerequisite that is not in flagKeys', () => {
      const [root] = evaluateFlags(config, { targetingKey: 'subject' }, { flagKeys: ['root'] })

      expect(root).toMatchObject({ flagKey: 'root', value: true, variant: 'on' })
      expect(root.exposures.map(({ flagKey, variant }) => ({ flagKey, variant }))).toEqual([
        { flagKey: 'prerequisite', variant: 'on' },
        { flagKey: 'root', variant: 'on' },
      ])
      expect(root.dependencyEvaluations.map(({ flagKey, details }) => [flagKey, details.variant])).toEqual([
        ['prerequisite', 'on'],
      ])
    })

    it('makes an exposure event for every exposure candidate', () => {
      const [root] = evaluateFlags(config, { targetingKey: 'subject' }, { flagKeys: ['root'] })

      for (const candidate of root.exposures) {
        expect(createExposureEvent({ targetingKey: 'subject' }, candidate)).toBeDefined()
      }
    })

    it('gives the root GENERAL and counts a missing prerequisite as FLAG_NOT_FOUND', () => {
      const [broken] = evaluateFlags(config, { targetingKey: 'subject' }, { flagKeys: ['broken'] })

      expect(broken).toMatchObject({ value: undefined, reason: 'ERROR', errorCode: 'GENERAL' })
      expect(broken.exposures).toEqual([])
      expect(broken.dependencyEvaluations.map(({ flagKey, details }) => [flagKey, details.errorCode])).toEqual([
        ['absent', 'FLAG_NOT_FOUND'],
      ])
    })
  })
})

describe('evaluateFlags with the shared dependent-flag fixtures', () => {
  type ExpectedEvent = {
    _count?: number
    flag: string
    allocation?: string
    variant?: string
    errorCode?: string | null
  }
  type DependentFlagCase = Omit<TestCase, 'result'> & {
    description: string
    result: { reason: string; value: FlagValue; errorCode?: string }
    expectations?: { exposures?: ExpectedEvent[]; evaluationEvents?: ExpectedEvent[]; noUnmatchedEvents?: boolean }
  }
  type ActualEvent = { flag: string; allocation?: string; variant?: string; errorCode: string | null }

  const suite = path.join(fixtureDirectory, 'evaluation-suites/dependent-flags')
  const config = readJson<UniversalFlagConfigurationV1>(path.join(suite, 'ufc-config.json'))
  const cases = readJson<DependentFlagCase[]>(path.join(suite, 'cases/dependent-flags.json'))

  it.each(cases)('$description', (testCase) => {
    const [result] = evaluateFlags(config, contextOf(testCase), { flagKeys: [testCase.flag], logger })

    const assigned = result.variant !== undefined && result.reason !== 'ERROR'
    expect(result.value).toStrictEqual(assigned ? testCase.result.value : undefined)
    expect(result.reason).toBe(testCase.result.reason)
    if (testCase.result.errorCode !== undefined || testCase.result.reason !== 'ERROR') {
      expect(result.errorCode).toBe(testCase.result.errorCode)
    }

    const expectations = testCase.expectations
    if (expectations?.evaluationEvents) {
      const actual: ActualEvent[] = [
        ...result.dependencyEvaluations.map(({ flagKey, details }) => ({
          flag: flagKey,
          errorCode: details.errorCode ?? null,
        })),
        { flag: testCase.flag, errorCode: result.errorCode ?? null },
      ]
      expectEvents(actual, expectations.evaluationEvents, expectations.noUnmatchedEvents)
    }
    if (expectations?.exposures) {
      const actual: ActualEvent[] = result.exposures.map(({ flagKey, variant, flagMetadata }) => ({
        flag: flagKey,
        allocation: flagMetadata.__dd_allocation_key as string | undefined,
        variant,
        errorCode: null,
      }))
      expectEvents(actual, expectations.exposures, expectations.noUnmatchedEvents)
    }
  })

  function expectEvents(actual: ActualEvent[], expected: ExpectedEvent[], exact = false): void {
    const remaining = [...actual]
    for (const event of expected) {
      const expectedCount = event._count ?? 1
      let matchedCount = 0
      for (let index = 0; index < remaining.length && matchedCount < expectedCount;) {
        const matches = Object.entries(event).every(
          ([key, value]) => key === '_count' || remaining[index][key as keyof ActualEvent] === value
        )
        if (matches) {
          remaining.splice(index, 1)
          matchedCount += 1
        } else {
          index += 1
        }
      }
      expect(matchedCount).toBe(expectedCount)
    }
    if (exact) expect(remaining).toHaveLength(0)
  }
})

describe('evaluateFlags parity with evaluateRulesBasedConfiguration', () => {
  const config = readJson<UniversalFlagConfigurationV1>(path.join(fixtureDirectory, 'ufc-config.json'))
  const caseFiles = fs.readdirSync(path.join(fixtureDirectory, 'evaluation-cases')).sort()
  const cases = caseFiles.flatMap((file) =>
    readJson<TestCase[]>(path.join(fixtureDirectory, 'evaluation-cases', file)).map((testCase, index) => ({
      name: `${file} #${index} ${testCase.flag}`,
      testCase,
    }))
  )

  it('has fixture cases', () => {
    expect(cases.length).toBeGreaterThan(0)
  })

  it.each(cases)('$name', ({ testCase }) => {
    const context = contextOf(testCase)
    const [result] = evaluateFlags(config, context, { flagKeys: [testCase.flag], logger })
    const expected = evaluateRulesBasedConfiguration(
      config,
      configuredType(config, testCase.flag),
      testCase.flag,
      defaultFor(configuredType(config, testCase.flag)),
      context,
      logger
    )

    expect(comparable(result)).toEqual({
      value: expected.variant === undefined || expected.reason === 'ERROR' ? undefined : expected.value,
      variant: expected.variant,
      reason: expected.reason,
      errorCode: expected.errorCode,
    })
  })

  function comparable({ value, variant, reason, errorCode }: FlagEvaluationResult) {
    return { value, variant, reason, errorCode }
  }
})

function contextOf(testCase: Pick<TestCase, 'targetingKey' | 'attributes'>): EvaluationContext {
  return {
    ...(testCase.targetingKey === null ? {} : { targetingKey: testCase.targetingKey }),
    ...(testCase.attributes as EvaluationContext),
  }
}

function configuredType(config: UniversalFlagConfigurationV1, flagKey: string): FlagValueType {
  // biome-ignore lint/suspicious/noPrototypeBuiltins: Object.hasOwn is outside the ES2018 target.
  const flag = Object.prototype.hasOwnProperty.call(config.flags, flagKey) ? config.flags[flagKey] : undefined
  if (flag === undefined) return 'boolean'
  try {
    return variantTypeToFlagValueType(flag.variationType)
  } catch {
    return 'boolean'
  }
}

function defaultFor(type: FlagValueType): never {
  const defaults: Record<FlagValueType, FlagValue> = { boolean: false, number: 0, string: '', object: {} }
  return defaults[type] as never
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T
}

function configuration(flags: Record<string, Flag>): UniversalFlagConfigurationV1 {
  return { createdAt: '2026-12-31T00:00:00Z', format: 'SERVER', environment: { name: 'test' }, flags }
}

function booleanFlag(key: string, variant: 'on' | 'off'): Flag {
  return {
    key,
    enabled: true,
    variationType: 'BOOLEAN',
    variations: { on: { key: 'on', value: true }, off: { key: 'off', value: false } },
    allocations: [{ key: 'default', doLog: true, rules: [], splits: [{ variationKey: variant, shards: [] }] }],
  }
}

function valueFlag(key: string, variationType: Flag['variationType'], value: FlagValue): Flag {
  return {
    key,
    enabled: true,
    variationType,
    variations: { only: { key: 'only', value } } as Flag['variations'],
    allocations: [{ key: 'default', doLog: true, rules: [], splits: [{ variationKey: 'only', shards: [] }] }],
  }
}

function dependentBooleanFlag(
  key: string,
  conditions: NonNullable<Flag['allocations'][number]['rules']>[number]['conditions']
): Flag {
  return {
    key,
    enabled: true,
    variationType: 'BOOLEAN',
    variations: { on: { key: 'on', value: true }, off: { key: 'off', value: false } },
    allocations: [
      { key: 'targeted', doLog: true, rules: [{ conditions }], splits: [{ variationKey: 'on', shards: [] }] },
      { key: 'default', doLog: true, rules: [], splits: [{ variationKey: 'off', shards: [] }] },
    ],
  }
}

function flagCondition(key: string, value: string[]) {
  return { flagEvaluation: { key }, operator: OperatorType.ONE_OF as const, value }
}
