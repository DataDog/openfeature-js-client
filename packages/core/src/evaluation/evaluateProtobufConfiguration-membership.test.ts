import { fromJson, type JsonObject } from '@bufbuild/protobuf'
import type { EvaluationContext, Logger, ResolutionDetails } from '@openfeature/core'
import { FlagsConfigurationSchema } from '../configuration/generated/ufc_pb'
import { prepareRulesResponse } from '../configuration/prepared-rules-response'
import { encodeUtf8 } from '../utf8'
import { evaluateRulesBasedConfiguration } from './evaluation'
import { sha256 } from './sha256'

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

// The first strings name the attribute and the variations; the rest are list elements.
const FIXED_STRINGS = ['value', 'in', 'out', 'parent']
const MEMBER_STRINGS = ['42', '042', '4.2e1', ' 42 ', '-0', '0', 'NaN', 'Infinity', 'true', 'null', '', 'é', 'é']
const STRINGS = [...FIXED_STRINGS, ...MEMBER_STRINGS, ...Array.from({ length: 40 }, (_, index) => `id-${index}`)]
const ATTRIBUTES: unknown[] = [
  ...MEMBER_STRINGS,
  'id-3',
  'id-39',
  'missing',
  42,
  -0,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  true,
  BigInt(42),
  null,
  undefined,
  { toString: () => 'id-7' },
  [1, 2],
  {},
]
const SALT = encodeUtf8('salt-')

function saltedHash(value: string): Uint8Array {
  const input = new Uint8Array(SALT.length + encodeUtf8(value).length)
  input.set(SALT)
  input.set(encodeUtf8(value), SALT.length)
  return sha256(input)
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

type ListKind = 'stringMembership' | 'sha256Membership'

/**
 * One configuration with four flags over the same list: the list as one condition (indexed),
 * and as `any` / `all` of one-element conditions, which keep the scan, element by element.
 */
function configuration(kind: ListKind, list: Array<number | Uint8Array>) {
  const leaf = (elements: Array<number | Uint8Array>, negate: boolean): JsonObject =>
    kind === 'stringMembership'
      ? { stringMembership: { attributeIndex: 0, stringIndexes: elements as number[], negate } }
      : {
          sha256Membership: {
            attributeIndex: 0,
            salt: base64(SALT),
            sha256: (elements as Uint8Array[]).map(base64),
            negate,
          },
        }
  const conditions: JsonObject[] = [leaf(list, false), leaf(list, true)]
  const singles = list.map((element) => {
    conditions.push(leaf([element], false))
    return conditions.length - 1
  })
  const negatedSingles = list.map((element) => {
    conditions.push(leaf([element], true))
    return conditions.length - 1
  })
  conditions.push({ any: { conditionIndexes: singles } })
  const anyIndex = conditions.length - 1
  conditions.push({ all: { conditionIndexes: negatedSingles } })
  const allIndex = conditions.length - 1
  const flag = (targetingConditionIndex: number): JsonObject => ({
    variationType: 'VARIATION_TYPE_BOOLEAN',
    variations: [
      { keyStringIndex: 1, booleanValue: true },
      { keyStringIndex: 2, booleanValue: false },
    ],
    allocations: [
      { key: 'in', targetingConditionIndex, splits: [{ variationIndex: 0, reason: 'REASON_TARGETING_MATCH' }] },
      { key: 'out', splits: [{ variationIndex: 1, reason: 'REASON_STATIC' }] },
    ],
  })
  return prepareRulesResponse(
    fromJson(FlagsConfigurationSchema, {
      environmentName: 'test',
      createdAt: '2026-01-01T00:00:00Z',
      strings: STRINGS,
      attributes: [{ attributePath: { segments: [{ objectKeyStringIndex: 0 }] } }],
      conditions,
      flags: {
        indexed: flag(0),
        indexedNegated: flag(1),
        scanned: flag(anyIndex),
        scannedNegated: flag(allIndex),
      },
    })
  )
}

function outcome(details: ResolutionDetails<boolean>) {
  return {
    value: details.value,
    reason: details.reason,
    errorCode: details.errorCode,
    errorMessage: details.errorMessage,
  }
}

function randomStringList(next: () => number): number[] {
  const length = next() < 0.02 ? 200 + Math.floor(next() * 300) : 2 + Math.floor(next() * 10)
  return Array.from({ length }, () =>
    // Indexes past the string table make the scan throw when it reaches them.
    next() < 0.04
      ? STRINGS.length + Math.floor(next() * 3)
      : FIXED_STRINGS.length + Math.floor(next() * (STRINGS.length - FIXED_STRINGS.length))
  )
}

function randomHashList(next: () => number): Uint8Array[] {
  const length = 2 + Math.floor(next() * 10)
  return Array.from({ length }, () => {
    const hash = saltedHash(STRINGS[FIXED_STRINGS.length + Math.floor(next() * MEMBER_STRINGS.length)])
    const roll = next()
    // A prefix or an extension of a hash must not match it.
    if (roll < 0.1) return hash.subarray(0, 31)
    if (roll < 0.2) return Uint8Array.from([...hash, 0])
    if (roll < 0.25) return new Uint8Array(0)
    return hash
  })
}

describe('protobuf membership index', () => {
  it.each([
    ['stringMembership', randomStringList, 1500],
    ['sha256Membership', randomHashList, 300],
  ] as const)('returns the results of the scan for random %s lists', (kind, randomList, lists) => {
    const next = random(kind === 'stringMembership' ? 0xabc : 0xdef)
    let errors = 0
    let matches = 0
    for (let iteration = 0; iteration < lists; iteration++) {
      const list = randomList(next)
      const prepared = configuration(kind, list)
      for (const value of ATTRIBUTES) {
        const context = { targetingKey: 'subject', value } as EvaluationContext
        const evaluate = (flag: string) =>
          outcome(evaluateRulesBasedConfiguration(prepared, 'boolean', flag, false, context, logger))
        const expected = evaluate('scanned')
        const expectedNegated = evaluate('scannedNegated')
        if (expected.reason === 'ERROR') errors++
        if (expected.reason === 'TARGETING_MATCH') matches++
        const actual = evaluate('indexed')
        const actualNegated = evaluate('indexedNegated')
        if (JSON.stringify([actual, actualNegated]) !== JSON.stringify([expected, expectedNegated])) {
          throw new Error(
            `${kind} ${JSON.stringify(list, (_key, item) => (item instanceof Uint8Array ? base64(item) : item))} ` +
              `with ${String(value)}: ${JSON.stringify([actual, actualNegated])} !== ${JSON.stringify([expected, expectedNegated])}`
          )
        }
      }
    }
    // Both kinds must match some attributes, or the comparison would only see misses.
    expect(matches).toBeGreaterThan(lists)
    if (kind === 'stringMembership') expect(errors).toBeGreaterThan(100)
  })

  it('throws the scan error only when no element before the invalid index matches', () => {
    const invalid = STRINGS.length
    const first = FIXED_STRINGS.length
    const prepared = configuration('stringMembership', [first, invalid, first + 1])
    const evaluate = (value: string) =>
      evaluateRulesBasedConfiguration(prepared, 'boolean', 'indexed', false, { targetingKey: 's', value }, logger)

    expect(evaluate(STRINGS[first])).toMatchObject({ value: true, reason: 'TARGETING_MATCH' })
    expect(evaluate(STRINGS[first + 1])).toMatchObject({
      reason: 'ERROR',
      errorCode: 'PARSE_ERROR',
      errorMessage: 'Invalid condition string index',
    })
    expect(evaluate('absent')).toMatchObject({ reason: 'ERROR', errorMessage: 'Invalid condition string index' })
  })

  it('does not key a SHA-256 list entry that is not 32 bytes long', () => {
    const hash = saltedHash(MEMBER_STRINGS[0])
    const prepared = configuration('sha256Membership', [hash, new Uint8Array(100_000), new Uint8Array(0)])
    const evaluate = (value: string) =>
      evaluateRulesBasedConfiguration(prepared, 'boolean', 'indexed', false, { targetingKey: 's', value }, logger)
    const fromCharCode = jest.spyOn(String, 'fromCharCode')
    try {
      expect(evaluate(MEMBER_STRINGS[0])).toMatchObject({ value: true, reason: 'TARGETING_MATCH' })
      expect(evaluate('absent')).toMatchObject({ value: false, reason: 'STATIC' })
      // One key for the 32-byte entry and one for each digest that is looked up.
      expect(fromCharCode.mock.calls.length).toBeLessThanOrEqual(32 * 3)
    } finally {
      fromCharCode.mockRestore()
    }
  })

  it('does not scan an indexed list', () => {
    const list = Array.from({ length: 2000 }, (_, index) => FIXED_STRINGS.length + (index % MEMBER_STRINGS.length))
    const prepared = configuration('stringMembership', list)
    const evaluate = () =>
      evaluateRulesBasedConfiguration(prepared, 'boolean', 'indexed', false, { targetingKey: 's', value: 'x' }, logger)
    const condition = prepared.conditions[0].kind
    if (condition.case !== 'stringMembership') throw new Error('Expected a string membership condition')
    const some = jest.spyOn(Array.prototype, 'some')
    try {
      expect(evaluate()).toMatchObject({ value: false, reason: 'STATIC' })
      expect(evaluate()).toMatchObject({ value: false, reason: 'STATIC' })
      expect(some.mock.contexts).not.toContain(condition.value.stringIndexes)
    } finally {
      some.mockRestore()
    }
  })
})

describe('protobuf membership index, constructed configurations', () => {
  const evaluate = (prepared: ReturnType<typeof configuration>, value: string) =>
    evaluateRulesBasedConfiguration(prepared, 'boolean', 'indexed', false, { targetingKey: 's', value }, logger)

  it('reads a list shared by two configurations through each one’s string table', () => {
    const first = FIXED_STRINGS.length
    const one = configuration('stringMembership', [first, first + 1])
    const other = configuration('stringMembership', [first + 2, first + 3])
    const shared = one.conditions[0].kind
    const target = other.conditions[0].kind
    if (shared.case !== 'stringMembership' || target.case !== 'stringMembership')
      throw new Error('unexpected condition')
    target.value.stringIndexes = shared.value.stringIndexes
    other.strings = [...other.strings]
    other.strings[first] = 'only-in-other'

    expect(evaluate(one, STRINGS[first])).toMatchObject({ value: true, reason: 'TARGETING_MATCH' })
    expect(evaluate(other, STRINGS[first])).toMatchObject({ value: false, reason: 'STATIC' })
    expect(evaluate(other, 'only-in-other')).toMatchObject({ value: true, reason: 'TARGETING_MATCH' })
  })

  it('skips the holes of a sparse list, as the scan does', () => {
    const first = FIXED_STRINGS.length
    const prepared = configuration('stringMembership', [first, first + 1])
    const condition = prepared.conditions[0].kind
    if (condition.case !== 'stringMembership') throw new Error('unexpected condition')
    delete (condition.value.stringIndexes as unknown as Record<number, number>)[0]

    expect(evaluate(prepared, STRINGS[first + 1])).toMatchObject({ value: true, reason: 'TARGETING_MATCH' })
    expect(evaluate(prepared, STRINGS[first])).toMatchObject({ value: false, reason: 'STATIC' })
  })

  it.each([
    ['a match before the invalid index', [1, STRINGS.length, 2], { value: true, reason: 'TARGETING_MATCH' }],
    [
      'a match after the invalid index',
      [2, STRINGS.length, 1],
      { reason: 'ERROR', errorCode: 'PARSE_ERROR', errorMessage: 'Invalid condition string index' },
    ],
    ['no match', [2, 0], { value: false, reason: 'STATIC' }],
  ] as const)('indexes a flag-dependency variant list with %s', (_description, variantKeyStringIndexes, expected) => {
    const variations = [
      { keyStringIndex: 1, booleanValue: true },
      { keyStringIndex: 2, booleanValue: false },
    ]
    const prepared = prepareRulesResponse(
      fromJson(FlagsConfigurationSchema, {
        environmentName: 'test',
        createdAt: '2026-01-01T00:00:00Z',
        strings: STRINGS,
        conditions: [
          {
            flagEvaluationStringMembership: {
              flagKeyStringIndex: 3,
              variantKeyStringIndexes: [...variantKeyStringIndexes],
            },
          },
        ],
        flags: {
          // The parent always evaluates to its variant "in" (string 1).
          parent: {
            variationType: 'VARIATION_TYPE_BOOLEAN',
            variations,
            allocations: [{ key: 'in', splits: [{ variationIndex: 0, reason: 'REASON_STATIC' }] }],
          },
          child: {
            variationType: 'VARIATION_TYPE_BOOLEAN',
            variations,
            allocations: [
              {
                key: 'in',
                targetingConditionIndex: 0,
                splits: [{ variationIndex: 0, reason: 'REASON_TARGETING_MATCH' }],
              },
              { key: 'out', splits: [{ variationIndex: 1, reason: 'REASON_STATIC' }] },
            ],
          },
        },
      })
    )

    expect(
      evaluateRulesBasedConfiguration(prepared, 'boolean', 'child', false, { targetingKey: 's' }, logger)
    ).toMatchObject(expected)
  })
})
