import { isLosslessNumber, LosslessNumber, parse, stringify } from 'lossless-json'
import type { PrecomputedConfigurationResponse } from './configuration'
import { integerToDecimal, isRepresentableNumber } from './numeric-value'

export const PRECOMPUTED_NUMERIC_TYPES = new Set(['NUMBER', 'NUMERIC', 'INTEGER', 'number', 'integer', 'float'])
export const INVALID_PRECOMPUTED_NUMBER =
  'Precomputed numeric assignment cannot be represented exactly as a JavaScript number'

/** @internal Preserve rejected numeric tokens for validation and portable serialization. */
export function parsePrecomputedConfigurationJson(text: string): unknown {
  return parseRetainingNumericAssignments(text, (value) => {
    if (isRecord(value) && isRecord(value.data) && isRecord(value.data.attributes)) {
      const flags = value.data.attributes.flags
      if (isRecord(flags)) return Object.values(flags)
    }
    return []
  })
}

/** @internal Parses one progressive NDJSON record with the same numeric rules as a whole response. */
export function parsePrecomputedRecordJson(text: string): unknown {
  return parseRetainingNumericAssignments(text, (value) =>
    isRecord(value) && value.type === 'flag' ? [value.flag] : []
  )
}

function parseRetainingNumericAssignments(text: string, flagsOf: (value: unknown) => unknown[]): unknown {
  let hasUnrepresentableNumber = false
  const value = parse(text, undefined, {
    parseNumber: (source) => {
      if (isRepresentableNumber(source)) return Number(source)
      hasUnrepresentableNumber = true
      return new LosslessNumber(source)
    },
    // Match JSON.parse's last-key-wins behavior.
    onDuplicateKey: ({ newValue }) => newValue,
  })
  if (!hasUnrepresentableNumber) return value
  const retained = new Set<LosslessNumber>()
  for (const flag of flagsOf(value)) {
    if (
      isRecord(flag) &&
      PRECOMPUTED_NUMERIC_TYPES.has(flag.variationType as string) &&
      isLosslessNumber(flag.variationValue)
    ) {
      retained.add(flag.variationValue)
    }
  }

  // Only numeric assignments have the strict conversion contract. Other JSON
  // values retain the ordinary JSON.parse conversion behavior.
  function normalize(item: unknown): unknown {
    if (isLosslessNumber(item)) return retained.has(item) ? item : Number(item.value)
    if (item !== null && typeof item === 'object') {
      for (const key of Object.keys(item)) {
        const record = item as Record<string, unknown>
        Object.defineProperty(item, key, {
          ...Object.getOwnPropertyDescriptor(item, key),
          value: normalize(record[key]),
        })
      }
    }
    return item
  }
  return normalize(value)
}

export function stringifyPrecomputedConfigurationJson(
  response: PrecomputedConfigurationResponse,
  invalidNumericSources?: Record<string, string>
): string {
  const attributes = response.data.attributes
  // JSON.stringify's shortest integer text may not equal the exact double.
  const sources = new Map<string, string>()
  for (const [key, flag] of Object.entries(attributes.flags)) {
    const value = isRecord(flag) ? flag.variationValue : undefined
    const source =
      (invalidNumericSources && Object.getOwnPropertyDescriptor(invalidNumericSources, key)?.value) ??
      (isRecord(flag) &&
      PRECOMPUTED_NUMERIC_TYPES.has(flag.variationType as string) &&
      typeof value === 'number' &&
      Number.isInteger(value) &&
      !Number.isSafeInteger(value)
        ? integerToDecimal(value)
        : undefined)
    if (source !== undefined) sources.set(key, source)
  }
  if (sources.size === 0) return JSON.stringify(response)
  const flags = Object.fromEntries(
    Object.entries(attributes.flags).map(([key, flag]) => {
      const source = sources.get(key)
      return [key, source === undefined ? flag : { ...flag, variationValue: new LosslessNumber(source) }]
    })
  )
  return stringify({ ...response, data: { ...response.data, attributes: { ...attributes, flags } } })!
}

export function isUnrepresentablePrecomputedNumber(value: unknown): boolean {
  return isLosslessNumber(value)
}

export function precomputedNumberSource(value: unknown): string | undefined {
  return isLosslessNumber(value) ? value.value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
