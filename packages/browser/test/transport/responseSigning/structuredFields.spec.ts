/** @jest-environment node */
import {
  type InnerList,
  isInnerList,
  parseDictionary,
  StructuredFieldError,
  serializeInnerList,
} from '../../../src/transport/responseSigning/structuredFields'

/** Parse one inner-list member and serialize it again. */
function roundTrip(input: string): string {
  const [[, member]] = parseDictionary(input)
  if (!isInnerList(member)) throw new Error('not an inner list')
  return serializeInnerList(member as InnerList)
}

test.each([
  ['a=("x" "y";req);n=1', '("x" "y";req);n=1'],
  ['a=( "x"  "y" );n=1', '("x" "y");n=1'],
  ['a=();k', '();k'],
  ['a=("q\\"b\\\\");s="v"', '("q\\"b\\\\");s="v"'],
  ['a=(1);d=1.50', '(1);d=1.5'],
  ['a=(1);d=-0.0;e=007;f=-0', '(1);d=0.0;e=7;f=0'],
  ['a=(1);t=tok/en:x;b=?0;c=?1', '(1);t=tok/en:x;b=?0;c'],
  ['a=(1);y=:AAAA:', '(1);y=:AAAA:'],
  ['a=(1);i=-999999999999999', '(1);i=-999999999999999'],
])('%s serializes as %s', (input, expected) => {
  expect(roundTrip(input)).toBe(expected)
})

test('a dictionary keeps every member in order, also a repeated key', () => {
  const dictionary = parseDictionary('a=1, b, a=(2);x,\tc=:AA==:')
  expect(dictionary.map(([key]) => key)).toEqual(['a', 'b', 'a', 'c'])
  expect(dictionary[1][1]).toEqual({ item: { type: 'boolean', value: true }, params: [] })
})

test.each([
  ['an empty field', ''],
  ['a trailing comma', 'a=1,'],
  ['an uppercase key', 'A=1'],
  ['a key that starts with a digit', '1a=1'],
  ['a duplicate parameter key', 'a=(1);k=1;k=2'],
  ['a duplicate item parameter key', 'a=("x";req;req)'],
  ['an unterminated inner list', 'a=("x"'],
  ['items without a space', 'a=("x""y")'],
  ['an unterminated string', 'a="x'],
  ['an escape of another character', 'a="\\n"'],
  ['a control character in a string', 'a="\t"'],
  ['a non-ASCII string', 'a="é"'],
  ['an integer of 16 digits', 'a=1234567890123456'],
  ['a decimal with 4 fraction digits', 'a=1.2345'],
  ['a decimal with 13 integer digits', 'a=1234567890123.1'],
  ['a decimal without fraction digits', 'a=1.'],
  ['a sign without digits', 'a=-'],
  ['a boolean other than 0 or 1', 'a=?2'],
  ['an RFC 9651 date', 'a=@1'],
  ['an RFC 9651 display string', 'a=%"x"'],
  ['an unterminated byte sequence', 'a=:AAAA'],
  ['a byte sequence with a character outside base64', 'a=:AA-A:'],
  ['a tab before a parameter key', 'a=1;\tk'],
  ['text after the last member', 'a=1 b'],
])('rejects %s', (_, input) => {
  expect(() => parseDictionary(input)).toThrow(StructuredFieldError)
})

test('a byte sequence records whether its base64 is canonical', () => {
  const canonical = parseDictionary('a=:AAAA:')[0][1]
  const unpadded = parseDictionary('a=:AA:')[0][1]
  expect(!isInnerList(canonical) && canonical.item).toMatchObject({ type: 'bytes', canonical: true })
  expect(!isInnerList(unpadded) && unpadded.item).toMatchObject({ type: 'bytes', canonical: false })
})

test('a long list of unique parameters parses in linear time', () => {
  const input = `feature-flags=("@status")${Array.from({ length: 40000 }, (_, index) => `;k${index.toString(36)}`).join('')}`
  const start = Date.now()
  expect(parseDictionary(input)).toHaveLength(1)
  expect(Date.now() - start).toBeLessThan(1000)
})
