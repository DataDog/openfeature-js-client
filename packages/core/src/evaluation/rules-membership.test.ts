import type { EvaluationContext, EvaluationContextValue, Logger } from '@openfeature/core'
import { prepareUniversalFlagConfiguration } from '../configuration/prepared-activation'
import { evaluateRulesBasedConfiguration } from './evaluation'
import { isValidStringList } from './membership-index'
import { isValidRule, matchesRule, OperatorType, type Rule } from './rules'
import type { UniversalFlagConfigurationV1 } from './ufc-v1'

const logger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

/** Deterministic PRNG (mulberry32) so a failure reproduces. */
function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const date = new Date('2026-01-01T00:00:00.000Z')

// Strings that a coerced attribute can produce, and near misses of them.
const MEMBERSHIP_STRINGS = [
  '42',
  '042',
  '42.0',
  '4.2e1',
  ' 42 ',
  '-0',
  '0',
  'NaN',
  'Infinity',
  '-Infinity',
  '1e+21',
  '1e21',
  '9007199254740993',
  '9007199254740992',
  'true',
  'false',
  'True',
  'null',
  'undefined',
  '',
  ' ',
  '[object Object]',
  '1,2',
  'custom',
  String(date),
  date.toISOString(),
  'acct-00001',
  'ACCT-00001',
  'é',
  'é',
  '\u{1F600}',
  '\ud83d',
]

// Every kind of context value, including ones that coerceToString rejects.
const MEMBERSHIP_ATTRIBUTES: Array<[string, EvaluationContextValue | unknown]> = [
  ...MEMBERSHIP_STRINGS.map((value): [string, unknown] => [`string ${JSON.stringify(value)}`, value]),
  ['number 42', 42],
  ['number 4.2e1', 4.2e1],
  ['number 42.5', 42.5],
  ['number 0', 0],
  ['number -0', -0],
  ['number NaN', Number.NaN],
  ['number Infinity', Number.POSITIVE_INFINITY],
  ['number -Infinity', Number.NEGATIVE_INFINITY],
  ['number 1e21', 1e21],
  ['number above 2^53', 2 ** 53 + 2],
  ['bigint 42', BigInt(42)],
  ['boolean true', true],
  ['boolean false', false],
  ['null', null],
  ['undefined', undefined],
  ['Date', date],
  ['custom toString', { toString: () => 'custom' }],
  [
    'throwing toString',
    {
      toString: () => {
        throw new Error('boom')
      },
    },
  ],
  ['null-prototype object', Object.create(null)],
  ['array', [1, 2]],
  ['plain object', { a: 1 }],
  ['empty object', {}],
]

function randomList(next: () => number): string[] {
  const length = next() < 0.01 ? 200 + Math.floor(next() * 800) : Math.floor(next() * 12)
  const list: string[] = []
  for (let i = 0; i < length; i++) {
    list.push(
      next() < 0.6
        ? MEMBERSHIP_STRINGS[Math.floor(next() * MEMBERSHIP_STRINGS.length)]
        : `id-${Math.floor(next() * 1000)}`
    )
  }
  return list
}

function rule(operator: OperatorType.ONE_OF | OperatorType.NOT_ONE_OF, value: string[]): Rule {
  return { conditions: [{ operator, attribute: 'value', value }] } as Rule
}

describe('ONE_OF and NOT_ONE_OF membership index', () => {
  it('returns the results of the scan for random lists and every attribute type', () => {
    const next = random(0x5eed)
    let comparisons = 0
    for (let iteration = 0; iteration < 2000; iteration++) {
      const list = randomList(next)
      for (const operator of [OperatorType.ONE_OF, OperatorType.NOT_ONE_OF] as const) {
        const indexed = rule(operator, list)
        expect(isValidRule(indexed)).toBe(true)
        // A copy that never passes validation keeps the scan.
        const scanned = rule(operator, [...list])
        for (const [description, value] of MEMBERSHIP_ATTRIBUTES) {
          const context = { value } as EvaluationContext
          const actual = matchesRule(indexed, context)
          const expected = matchesRule(scanned, context)
          if (actual !== expected) {
            throw new Error(`${operator} ${JSON.stringify(list)} with ${description}: ${actual} !== ${expected}`)
          }
          comparisons++
        }
        // A flag dependency is a string, as a coerced attribute is.
        for (const variant of MEMBERSHIP_STRINGS) {
          const dependent = (values: string[]) =>
            ({ conditions: [{ operator, flagEvaluation: { key: 'parent' }, value: values }] }) as Rule
          const indexedDependent = dependent(list)
          expect(isValidRule(indexedDependent)).toBe(true)
          expect(matchesRule(indexedDependent, {}, () => variant)).toBe(
            matchesRule(dependent([...list]), {}, () => variant)
          )
          comparisons++
        }
      }
    }
    expect(comparisons).toBeGreaterThan(200_000)
  })

  it('returns the results of the scan through a full evaluation', () => {
    const next = random(0xf1a9)
    for (let iteration = 0; iteration < 200; iteration++) {
      const list = randomList(next)
      for (const operator of [OperatorType.ONE_OF, OperatorType.NOT_ONE_OF] as const) {
        const configuration = prepareUniversalFlagConfiguration(jsonConfiguration(operator, list))
        const scanned = rule(operator, [...list])
        for (const [description, value] of MEMBERSHIP_ATTRIBUTES) {
          const context = { targetingKey: 'subject', value } as EvaluationContext
          const details = evaluateRulesBasedConfiguration(configuration, 'string', 'flag', 'default', context, logger)
          const expected = matchesRule(scanned, context)
            ? { value: 'listed', reason: 'TARGETING_MATCH' }
            : { value: 'unlisted', reason: 'STATIC' }
          if (details.value !== expected.value || details.reason !== expected.reason || details.errorCode) {
            throw new Error(`${operator} ${JSON.stringify(list)} with ${description}: ${JSON.stringify(details)}`)
          }
        }
      }
    }
  })

  it('does not scan an indexed list', () => {
    const list = Array.from({ length: 10_000 }, (_, index) => `acct-${String(index).padStart(5, '0')}`)
    const indexed = rule(OperatorType.ONE_OF, list)
    expect(isValidRule(indexed)).toBe(true)
    const includes = jest.spyOn(Array.prototype, 'includes')
    const every = jest.spyOn(Array.prototype, 'every')
    try {
      expect(matchesRule(indexed, { value: 'acct-09999' })).toBe(true)
      expect(matchesRule(indexed, { value: 'acct-10000' })).toBe(false)
      expect(isValidRule(indexed)).toBe(true)
      expect(includes.mock.contexts).not.toContain(list)
      expect(every.mock.contexts).not.toContain(list)
    } finally {
      includes.mockRestore()
      every.mockRestore()
    }
  })

  it('indexes lists of 2 or more elements and scans a list of 1', () => {
    const includes = jest.spyOn(Array.prototype, 'includes')
    try {
      const single = ['only']
      expect(isValidStringList(single)).toBe(true)
      expect(matchesRule(rule(OperatorType.ONE_OF, single), { value: 'only' })).toBe(true)
      expect(includes.mock.contexts).toContain(single)

      const pair = ['first', 'second']
      expect(isValidStringList(pair)).toBe(true)
      expect(matchesRule(rule(OperatorType.ONE_OF, pair), { value: 'second' })).toBe(true)
      expect(includes.mock.contexts).not.toContain(pair)
    } finally {
      includes.mockRestore()
    }
  })

  it.each([
    ['a number', ['a', 1]],
    ['null', ['a', null]],
    ['a nested list', ['a', ['b']]],
    ['an object', ['a', { b: 'c' }]],
  ])('rejects a list that contains %s, on every validation', (_description, list) => {
    const condition = rule(OperatorType.ONE_OF, list as string[])
    expect(isValidRule(condition)).toBe(false)
    expect(isValidRule(condition)).toBe(false)
  })

  it('indexes the lists when the provider prepares the configuration', () => {
    const list = ['first', 'second', 'third']
    prepareUniversalFlagConfiguration(jsonConfiguration(OperatorType.NOT_ONE_OF, list))
    const every = jest.spyOn(Array.prototype, 'every')
    try {
      expect(isValidStringList(list)).toBe(true)
      expect(every.mock.contexts).not.toContain(list)
    } finally {
      every.mockRestore()
    }
  })

  it('does not serialize the rules for a debug log', () => {
    const stringify = jest.spyOn(JSON, 'stringify')
    try {
      const configuration = prepareUniversalFlagConfiguration(jsonConfiguration(OperatorType.ONE_OF, ['a', 'b']))
      evaluateRulesBasedConfiguration(
        configuration,
        'string',
        'flag',
        'default',
        { targetingKey: 's', value: 'a' },
        logger
      )
      expect(stringify).not.toHaveBeenCalled()
    } finally {
      stringify.mockRestore()
    }
  })
})

function jsonConfiguration(
  operator: OperatorType.ONE_OF | OperatorType.NOT_ONE_OF,
  value: string[]
): UniversalFlagConfigurationV1 {
  return {
    createdAt: '2026-01-01T00:00:00Z',
    format: 'SERVER',
    environment: { name: 'test' },
    flags: {
      flag: {
        key: 'flag',
        enabled: true,
        variationType: 'STRING',
        variations: {
          listed: { key: 'listed', value: 'listed' },
          unlisted: { key: 'unlisted', value: 'unlisted' },
        },
        allocations: [
          {
            key: 'listed',
            rules: [{ conditions: [{ operator, attribute: 'value', value }] }],
            splits: [{ variationKey: 'listed', shards: [] }],
            doLog: false,
          },
          { key: 'unlisted', splits: [{ variationKey: 'unlisted', shards: [] }], doLog: false },
        ],
      },
    },
  } as unknown as UniversalFlagConfigurationV1
}

describe('ONE_OF index, configuration shapes', () => {
  const evaluateFlag = (configuration: UniversalFlagConfigurationV1, value: string) =>
    evaluateRulesBasedConfiguration(configuration, 'string', 'flag', 'default', { targetingKey: 's', value }, logger)

  it.each([OperatorType.ONE_OF, OperatorType.NOT_ONE_OF] as const)(
    'keeps a %s flag with a non-string element invalid, prepared or not',
    (operator) => {
      const list = ['a', 1, 'b'] as unknown as string[]
      for (const configuration of [
        prepareUniversalFlagConfiguration(jsonConfiguration(operator, list)),
        jsonConfiguration(operator, [...list]),
      ]) {
        for (let attempt = 0; attempt < 2; attempt++) {
          expect(evaluateFlag(configuration, 'a')).toMatchObject({
            value: 'default',
            reason: 'ERROR',
            errorCode: 'PARSE_ERROR',
          })
        }
      }
    }
  )

  it.each([
    ['an indexed list', ['a', 'b', 'c']],
    ['a one-element list', ['a']],
  ])('does not match ONE_OF or NOT_ONE_OF on %s when the attribute is omitted', (_description, list) => {
    const withoutAttribute = {} as EvaluationContext
    for (const operator of [OperatorType.ONE_OF, OperatorType.NOT_ONE_OF] as const) {
      const prepared = rule(operator, list)
      expect(isValidRule(prepared)).toBe(true)
      expect(matchesRule(prepared, withoutAttribute)).toBe(false)
      expect(matchesRule(prepared, { value: undefined } as unknown as EvaluationContext)).toBe(false)
      // A copy that never passes validation keeps the scan.
      expect(matchesRule(rule(operator, [...list]), withoutAttribute)).toBe(false)
    }
  })

  it('reads no element of an indexed list after validation', () => {
    let counting = false
    let reads = 0
    const list = new Proxy(
      Array.from({ length: 1000 }, (_, index) => `id-${index}`),
      {
        get(target, key, receiver) {
          if (counting && typeof key === 'string' && /^\d+$/.test(key)) reads++
          return Reflect.get(target, key, receiver)
        },
      }
    )
    const indexed = rule(OperatorType.ONE_OF, list)
    expect(isValidRule(indexed)).toBe(true)
    counting = true
    expect(matchesRule(indexed, { value: 'id-999' })).toBe(true)
    expect(matchesRule(indexed, { value: 'id-1000' })).toBe(false)
    expect(matchesRule(rule(OperatorType.NOT_ONE_OF, list), { value: 'id-1000' })).toBe(true)
    expect(isValidRule(indexed)).toBe(true)
    expect(reads).toBe(0)
  })

  it('prepares the other flags when one flag has a throwing accessor', () => {
    const configuration = jsonConfiguration(OperatorType.ONE_OF, ['a', 'b'])
    Object.assign(configuration.flags, {
      broken: {
        key: 'broken',
        enabled: true,
        variationType: 'STRING',
        variations: {},
        allocations: [
          {
            key: 'broken',
            get rules() {
              throw new Error('accessor')
            },
            splits: [],
          },
        ],
      },
    })

    const prepared = prepareUniversalFlagConfiguration(configuration)
    expect(evaluateFlag(prepared, 'a')).toMatchObject({ value: 'listed', reason: 'TARGETING_MATCH' })
  })
})
