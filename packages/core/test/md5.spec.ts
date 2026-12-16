import SparkMD5 from 'spark-md5'
import { getMD5Hash } from '../src/obfuscation'

const spark = (input: string, salt = '') => new SparkMD5().append(salt).append(input).end()

function ascii(length: number, seed: number): string {
  let state = seed
  let out = ''
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    out += String.fromCharCode(32 + ((state >>> 24) % 95))
  }
  return out
}

describe('getMD5Hash', () => {
  it.each([0, 1, 55, 56, 63, 64, 65, 119, 120, 4095, 4096, 4097, 8191, 100_000, 335_457])(
    'matches SparkMD5 for %d ASCII characters, with and without salt',
    (length) => {
      const input = ascii(length, length + 3)
      expect(getMD5Hash(input)).toBe(spark(input))
      expect(getMD5Hash(input, 'salt-1')).toBe(spark(input, 'salt-1'))
    }
  )

  it.each([
    ['é'],
    ['日本語😀'],
    ['é'.repeat(5000)],
    ['日本語😀'.repeat(2000)],
    [`${ascii(5000, 1)}é${ascii(5000, 2)}`],
  ])('matches SparkMD5 for non-ASCII input %#', (input) => {
    expect(getMD5Hash(input)).toBe(spark(input))
    expect(getMD5Hash(input, 'sàlt')).toBe(spark(input, 'sàlt'))
  })

  it('throws on a lone surrogate, as SparkMD5 does', () => {
    for (const [input, salt] of [
      ['\ud800', ''],
      [`${ascii(5000, 1)}\ud800${ascii(5000, 2)}`, ''],
      ['\udc00', '\ud800'],
    ]) {
      expect(() => spark(input, salt)).toThrow()
      expect(() => getMD5Hash(input, salt)).toThrow()
    }
  })
})
