/**
 * A strict RFC 8941 Structured Field Values parser and serializer for dictionaries, as response signing v1 needs.
 * It accepts only the RFC 8941 grammar: no RFC 9651 dates or display strings, and no lenient forms.
 * It differs from RFC 8941 in three points: a parameter key that occurs twice is a syntax error, not "last value wins";
 * a dictionary keeps every member in order, also a repeated key, so that the caller can reject a duplicate label; and
 * an empty field is a syntax error.
 */
export type BareItem =
  | { type: 'integer'; value: number }
  /** The RFC 8941 serialization of the decimal, so that re-serialization is exact. */
  | { type: 'decimal'; value: string }
  | { type: 'string'; value: string }
  | { type: 'token'; value: string }
  | { type: 'bytes'; value: Uint8Array; canonical: boolean }
  | { type: 'boolean'; value: boolean }
export type Parameters = Array<[string, BareItem]>
export interface Item {
  item: BareItem
  params: Parameters
}
export interface InnerList {
  list: Item[]
  params: Parameters
}
export type Member = Item | InnerList
export type Dictionary = Array<[string, Member]>

export class StructuredFieldError extends Error {}

const KEY_START = /[a-z*]/
const KEY_CHAR = /[a-z0-9_\-.*]/
const ALPHA = /[A-Za-z]/
const DIGIT = /[0-9]/
// RFC 9110 tchar, plus ':' and '/' for sf-token.
const TOKEN_CHAR = /[!#$%&'*+\-.^_`|~0-9A-Za-z:/]/
const BASE64_CHAR = /[A-Za-z0-9+/=]/

export function isInnerList(member: Member): member is InnerList {
  return 'list' in member
}

/** RFC 8941 section 4.2.2. Throws StructuredFieldError for any input outside the grammar. */
export function parseDictionary(input: string): Dictionary {
  let position = 0
  const fail = (): never => {
    throw new StructuredFieldError('invalid structured field')
  }
  const peek = () => input[position]
  const discardSpaces = () => {
    while (peek() === ' ') position++
  }
  const discardOws = () => {
    while (peek() === ' ' || peek() === '\t') position++
  }
  function key(): string {
    if (position >= input.length || !KEY_START.test(peek())) fail()
    const start = position
    while (position < input.length && KEY_CHAR.test(peek())) position++
    return input.slice(start, position)
  }
  function number(): BareItem {
    let sign = ''
    if (peek() === '-') {
      sign = '-'
      position++
    }
    if (position >= input.length || !DIGIT.test(peek())) fail()
    const start = position
    while (position < input.length && DIGIT.test(peek())) position++
    const integer = input.slice(start, position)
    if (peek() !== '.') {
      if (integer.length > 15) fail()
      // Number() gives -0 for "-0"; String(-0) is "0", as RFC 8941 serializes it.
      return { type: 'integer', value: Number(sign + integer) || 0 }
    }
    if (integer.length > 12) fail()
    position++
    const fractionStart = position
    while (position < input.length && DIGIT.test(peek())) position++
    const fraction = input.slice(fractionStart, position)
    if (fraction.length < 1 || fraction.length > 3) fail()
    const whole = integer.replace(/^0+(?=.)/, '')
    const decimals = fraction.replace(/0+$/, '') || '0'
    const zero = /^0+$/.test(integer) && /^0+$/.test(fraction)
    return { type: 'decimal', value: `${zero ? '' : sign}${whole}.${decimals}` }
  }
  function string(): BareItem {
    position++
    let value = ''
    for (;;) {
      if (position >= input.length) fail()
      const char = input[position++]
      if (char === '\\') {
        const next = input[position++]
        if (next !== '"' && next !== '\\') fail()
        value += next
      } else if (char === '"') {
        return { type: 'string', value }
      } else {
        const code = char.charCodeAt(0)
        if (code < 0x20 || code > 0x7e) fail()
        value += char
      }
    }
  }
  function token(): BareItem {
    const start = position
    position++
    while (position < input.length && TOKEN_CHAR.test(peek())) position++
    return { type: 'token', value: input.slice(start, position) }
  }
  function bytes(): BareItem {
    position++
    const start = position
    while (position < input.length && BASE64_CHAR.test(peek())) position++
    if (peek() !== ':') fail()
    const text = input.slice(start, position)
    position++
    let raw: string
    try {
      raw = atob(text)
    } catch {
      return fail()
    }
    const value = Uint8Array.from(raw, (char) => char.charCodeAt(0))
    return { type: 'bytes', value, canonical: btoa(raw) === text }
  }
  function bareItem(): BareItem {
    const char = peek()
    if (char === undefined) return fail()
    if (char === '-' || DIGIT.test(char)) return number()
    if (char === '"') return string()
    if (char === ':') return bytes()
    if (char === '?') {
      position++
      const value = input[position++]
      if (value !== '0' && value !== '1') fail()
      return { type: 'boolean', value: value === '1' }
    }
    if (ALPHA.test(char) || char === '*') return token()
    return fail()
  }
  function parameters(): Parameters {
    const result: Parameters = []
    const seen = new Set<string>()
    while (peek() === ';') {
      position++
      discardSpaces()
      const name = key()
      let value: BareItem = { type: 'boolean', value: true }
      if (peek() === '=') {
        position++
        value = bareItem()
      }
      // A Set keeps a long parameter list linear: a header of many unique keys must not block the main thread.
      if (seen.has(name)) fail()
      seen.add(name)
      result.push([name, value])
    }
    return result
  }
  function item(): Item {
    const value = bareItem()
    return { item: value, params: parameters() }
  }
  function itemOrInnerList(): Member {
    if (peek() !== '(') return item()
    position++
    const list: Item[] = []
    for (;;) {
      discardSpaces()
      if (position >= input.length) fail()
      if (peek() === ')') {
        position++
        return { list, params: parameters() }
      }
      list.push(item())
      if (peek() !== ' ' && peek() !== ')') fail()
    }
  }

  discardSpaces()
  const result: Dictionary = []
  while (position < input.length) {
    const name = key()
    let member: Member
    if (peek() === '=') {
      position++
      member = itemOrInnerList()
    } else {
      member = { item: { type: 'boolean', value: true }, params: parameters() }
    }
    result.push([name, member])
    discardOws()
    if (position >= input.length) return result
    if (peek() !== ',') fail()
    position++
    discardOws()
    if (position >= input.length) fail()
  }
  // RFC 8941 parses an empty field as an empty dictionary; a signature field is never empty, so reject it.
  return fail()
}

function serializeBareItem(value: BareItem): string {
  switch (value.type) {
    case 'integer':
      return String(value.value)
    case 'decimal':
    case 'token':
      return value.value
    case 'string':
      return `"${value.value.replace(/[\\"]/g, '\\$&')}"`
    case 'bytes':
      return `:${btoa(String.fromCharCode(...value.value))}:`
    case 'boolean':
      return value.value ? '?1' : '?0'
  }
}
function serializeParameters(params: Parameters): string {
  return params
    .map(([name, value]) =>
      value.type === 'boolean' && value.value ? `;${name}` : `;${name}=${serializeBareItem(value)}`
    )
    .join('')
}
export function serializeItem(value: Item): string {
  return serializeBareItem(value.item) + serializeParameters(value.params)
}
/** RFC 8941 section 4.1.1.1. */
export function serializeInnerList(value: InnerList): string {
  return `(${value.list.map(serializeItem).join(' ')})${serializeParameters(value.params)}`
}
