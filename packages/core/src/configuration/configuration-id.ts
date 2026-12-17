import type { FlagsConfiguration } from './configuration'

type Lanes = { h1: number; h2: number }

const FLOAT = new Float64Array(1)
const FLOAT_WORDS = new Uint32Array(FLOAT.buffer)

function mix(lanes: Lanes, word: number): void {
  lanes.h1 = Math.imul(lanes.h1 ^ word, 2654435761)
  lanes.h2 = Math.imul(lanes.h2 ^ word, 1597334677)
}

function mixString(lanes: Lanes, value: string): void {
  mix(lanes, value.length)
  for (let i = 0; i < value.length; i++) mix(lanes, value.charCodeAt(i))
}

function mixNumber(lanes: Lanes, value: number): void {
  FLOAT[0] = value
  mix(lanes, FLOAT_WORDS[0])
  mix(lanes, FLOAT_WORDS[1])
}

function mixValue(lanes: Lanes, value: unknown): void {
  if (value === undefined || value === null) {
    mix(lanes, 1)
  } else if (typeof value === 'string') {
    mix(lanes, 2)
    mixString(lanes, value)
  } else if (typeof value === 'number') {
    mix(lanes, 3)
    mixNumber(lanes, value)
  } else if (typeof value === 'boolean') {
    mix(lanes, value ? 4 : 5)
  } else if (typeof value === 'bigint') {
    mix(lanes, 6)
    mixString(lanes, value.toString())
  } else if (value instanceof Uint8Array) {
    mix(lanes, 7)
    mix(lanes, value.length)
    for (let i = 0; i < value.length; i++) mix(lanes, value[i])
  } else if (Array.isArray(value)) {
    mix(lanes, 8)
    mix(lanes, value.length)
    for (const element of value) mixValue(lanes, element)
  } else {
    mix(lanes, 9)
    const record = value as Record<string, unknown>
    const isMessage = '$typeName' in record
    // A message has a fixed field order. A map or a JSON object has the order the server happened to write it in.
    const keys = isMessage ? Object.keys(record) : Object.keys(record).sort()
    for (const key of keys) {
      const field = record[key]
      if (key === '$typeName' || field === undefined || (isMessage && isProtoDefault(field))) continue
      mixString(lanes, key)
      mixValue(lanes, field)
    }
    mix(lanes, 12)
  }
}

// Protobuf encoding omits default values, so the walk skips them too. A field added to the schema with its default
// value then leaves every ID unchanged.
function isProtoDefault(field: unknown): boolean {
  if (field === '' || field === 0 || field === false || field === BigInt(0)) return true
  if (field instanceof Uint8Array || Array.isArray(field)) return field.length === 0
  if (typeof field === 'object' && field !== null && !('$typeName' in field)) {
    for (const _ in field) return false
    return true
  }
  return false
}

function finish({ h1, h2 }: Lanes): string {
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

/**
 * A 64-bit structural hash of the decoded configuration: 16 hexadecimal characters.
 * Equal configurations give equal IDs without re-encoding to protobuf. Retrieval metadata (fetchedAt, etag), the
 * rules' createdAt and the parse error fields do not count, so a refetch of the same rules keeps the ID.
 */
export function computeConfigurationId(configuration: FlagsConfiguration): string {
  const lanes: Lanes = { h1: 0xdeadbeef, h2: 0x41c6ce57 }
  const { precomputed, rules } = configuration
  if (precomputed) {
    mix(lanes, 10)
    mixValue(lanes, precomputed.context)
    mixValue(lanes, precomputed.response)
    mixValue(lanes, precomputed.invalidNumericSources)
  }
  if (rules) {
    mix(lanes, 11)
    const { createdAt: _createdAt, ...response } = rules.response
    mixValue(lanes, response)
  }
  return finish(lanes)
}
