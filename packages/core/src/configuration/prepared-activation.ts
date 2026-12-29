import { type OptOutInstant, parseOptOutInstant } from '../evaluation/experimentation-opt-out'
import { prepareJsonMembershipIndexes } from '../evaluation/membership-index'
import type { Allocation, Flag, UniversalFlagConfigurationV1 } from '../evaluation/ufc-v1'

export type RandomizationActivation =
  { kind: 'missing' } | { kind: 'valid'; instant: OptOutInstant } | { kind: 'invalid' }

export type PreparedAllocations<T> = {
  /** False when any activation is invalid, including on unreachable allocations. */
  readonly valid: boolean
  readonly allocations: ReadonlyArray<{ allocation: T; activation: RandomizationActivation }>
}

/** Validate every allocation, including unreachable ones, before evaluating any subject. */
export function prepareAllocations<T>(
  allocations: readonly T[],
  activationFor: (allocation: T) => RandomizationActivation
): PreparedAllocations<T> {
  let valid = true
  const prepared = []
  for (const allocation of allocations) {
    const activation = activationFor(allocation)
    if (activation.kind === 'invalid') valid = false
    prepared.push({ allocation, activation })
  }
  return { valid, allocations: prepared }
}

const jsonActivations = new WeakMap<Flag, PreparedAllocations<Allocation>>()
const preparedConfigurations = new WeakSet<UniversalFlagConfigurationV1>()

/**
 * Prepare a received JSON configuration. Configurations are snapshots: replace changed
 * flags instead of mutating them after preparation. Nothing is added to the wire data.
 */
export function prepareUniversalFlagConfiguration(
  configuration: UniversalFlagConfigurationV1
): UniversalFlagConfigurationV1 {
  // Providers set one configuration object repeatedly, for example on every provider created with
  // it. Each pass only fills caches, and evaluation prepares any flag it finds unprepared.
  if (preparedConfigurations.has(configuration)) return configuration
  // Parsed UFC uses own data properties. Inspect descriptors so preparation does not
  // execute accessors on malformed or instrumented objects before evaluation.
  const flagsDescriptor = Object.getOwnPropertyDescriptor(configuration, 'flags')
  const flags = flagsDescriptor && 'value' in flagsDescriptor ? flagsDescriptor.value : undefined
  if (!flags || typeof flags !== 'object') return configuration
  // Read one descriptor per key instead of first building a descriptor map for every flag.
  for (const key of Object.keys(flags)) {
    const descriptor = Object.getOwnPropertyDescriptor(flags, key)
    if (!descriptor || !('value' in descriptor)) continue
    const flag = descriptor.value
    // Leave malformed flag shapes to the existing per-flag validation.
    if (flag && Array.isArray(flag.allocations)) {
      prepareJsonFlagActivations(flag)
      // Servers pay for the ONE_OF indexes here, on receipt, instead of on the first evaluation.
      // A shape that fails here, such as a throwing accessor, is left to per-flag validation.
      try {
        prepareJsonMembershipIndexes(flag.allocations)
      } catch {
        // The first evaluation of the flag reports it.
      }
    }
  }
  preparedConfigurations.add(configuration)
  return configuration
}

/** Raw low-level callers retain one-time preparation; providers prepare eagerly on receipt. */
export function prepareJsonFlagActivations(flag: Flag): PreparedAllocations<Allocation> {
  const cached = jsonActivations.get(flag)
  if (cached) return cached
  const prepared = prepareAllocations(flag.allocations, (allocation) => {
    const activation = allocation?.randomizationActivatedAt
    if (activation == null) return { kind: 'missing' }
    const instant = parseOptOutInstant(activation)
    return instant ? { kind: 'valid', instant } : { kind: 'invalid' }
  })
  jsonActivations.set(flag, prepared)
  return prepared
}
