import { runInNewContext } from 'node:vm'
import { cloneSigningContext, signingContextKey } from '../../../src/transport/responseSigning/context'

test('copies __proto__ as an ordinary own context property', () => {
  const input = JSON.parse('{"__proto__":{"plan":"team"},"nested":{"__proto__":{"active":true}}}')
  const copy = cloneSigningContext(input)
  expect(copy).toEqual(input)
  expect(Object.getPrototypeOf(copy)).toBe(Object.prototype)
  expect(Object.getPrototypeOf(copy.nested)).toBe(Object.prototype)
  expect(signingContextKey(copy)).toBe(signingContextKey(input))
  input.__proto__.plan = 'changed'
  expect(signingContextKey(copy)).not.toBe(signingContextKey(input))
})

test('copies dates from another realm and gives them the same identity as local dates', () => {
  const foreign = runInNewContext('new Date(1234)') as Date
  expect(foreign instanceof Date).toBe(false)
  const input = { nested: { date: foreign }, dates: [foreign] }
  const copy = cloneSigningContext(input)
  expect(copy).toEqual({ nested: { date: new Date(1234) }, dates: [new Date(1234)] })
  expect(signingContextKey(input)).toBe(signingContextKey(copy))
  foreign.setTime(5678)
  expect(signingContextKey(input)).not.toBe(signingContextKey(copy))
  expect(copy).toEqual({ nested: { date: new Date(1234) }, dates: [new Date(1234)] })
})

test('preserves invalid dates in detached snapshots without confusing them with null', () => {
  const date = new Date(Number.NaN)
  const copy = cloneSigningContext({ date })
  expect(copy.date).toBeInstanceOf(Date)
  expect(copy.date).not.toBe(date)
  expect(Number.isNaN((copy.date as Date).getTime())).toBe(true)
  expect(signingContextKey(copy)).not.toBe(signingContextKey({ date: null }))
})

test('distinguishes null and non-finite numbers in context keys', () => {
  const keys = [null, NaN, Infinity, -Infinity].map((value) => signingContextKey({ nested: { value } }))
  expect(new Set(keys).size).toBe(keys.length)
})

describe('Date-valued signing contexts', () => {
  test.each([
    ['top-level', { d: new Date(0) }, { d: new Date(1) }],
    ['nested', { n: { d: new Date(0) } }, { n: { d: new Date(1) } }],
    ['array', { dates: [new Date(0)] }, { dates: [new Date(1)] }],
    ['Date versus string', { d: new Date(0) }, { d: new Date(0).toISOString() }],
    ['Date versus object', { d: new Date(0) }, { d: {} }],
    ['Date versus tag-shaped array', { d: new Date(0) }, { d: ['date', 0] }],
    ['invalid Date versus null', { d: new Date(Number.NaN) }, { d: null }],
  ])('context identity distinguishes %s values', (_name, first, second) => {
    expect(signingContextKey(first)).not.toBe(signingContextKey(second))
  })

  test('context identity is stable for equal Date values and reordered keys', () => {
    expect(signingContextKey({ d: new Date(0), n: { b: 2, a: new Date(1) } })).toBe(
      signingContextKey({ n: { a: new Date(1), b: 2 }, d: new Date(0) })
    )
  })
})
