// Indexes of the ONE_OF and NOT_ONE_OF lists of UFC v1 (JSON) rules. Internal: the package
// entrypoints do not export this module.

/** Lists shorter than this keep the scan; a Set is not faster for them. */
export const MIN_INDEXED_LIST_LENGTH = 2

// Lists of MIN_INDEXED_LIST_LENGTH or more elements that passed validation, with a Set of their
// elements. Validity and the Set are cached by the list's identity, so a list must not change
// once it is prepared or first validated: configurations are replaced, not mutated (see
// prepareUniversalFlagConfiguration).
const stringListIndexes = new WeakMap<readonly unknown[], ReadonlySet<string>>()

function isString(item: unknown): item is string {
  return typeof item === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Validate a ONE_OF or NOT_ONE_OF list and index it for membership tests. A list that passed
 * stays valid: a later call costs one lookup instead of a walk over the list.
 */
export function isValidStringList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false
  if (value.length < MIN_INDEXED_LIST_LENGTH) return value.every(isString)
  if (stringListIndexes.has(value)) return true
  if (!value.every(isString)) return false
  stringListIndexes.set(value, new Set(value))
  return true
}

/** The index of a validated list, or undefined for a list that keeps the scan. */
export function stringListIndex(list: readonly string[]): ReadonlySet<string> | undefined {
  return list.length < MIN_INDEXED_LIST_LENGTH ? undefined : stringListIndexes.get(list)
}

/** Index the ONE_OF and NOT_ONE_OF lists of a flag's rules ahead of its first evaluation. */
export function prepareJsonMembershipIndexes(allocations: readonly unknown[]): void {
  for (const allocation of allocations) {
    const rules = isRecord(allocation) ? allocation.rules : undefined
    if (!Array.isArray(rules)) continue
    for (const rule of rules) {
      const conditions = isRecord(rule) ? rule.conditions : undefined
      if (!Array.isArray(conditions)) continue
      for (const condition of conditions) {
        if (isRecord(condition) && (condition.operator === 'ONE_OF' || condition.operator === 'NOT_ONE_OF')) {
          isValidStringList(condition.value)
        }
      }
    }
  }
}
