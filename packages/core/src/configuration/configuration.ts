import type { EvaluationContext, FlagValueType, JsonValue, ResolutionReason } from '@openfeature/core'
import type { TimeStamp } from '../time'
import type { FlagKeyObfuscation } from './flag-key-obfuscation'
import type { PreparedRulesResponse } from './prepared-rules-response'

/**
 * Internal flags configuration for DatadogProvider.
 */
export type FlagsConfiguration = {
  /** The configuration wire could not be parsed, so no capability was decoded. @internal */
  configurationError?: string
  /** @internal */
  precomputed?: PrecomputedConfiguration
  /** The precomputed capability could not be decoded; a valid rules capability remains usable. @internal */
  precomputedError?: string
  /** @internal */
  rules?: RulesConfiguration
  /** The rules capability could not be decoded; a valid precomputed capability remains usable. @internal */
  rulesError?: string
  /**
   * Set on the initial set of a progressive response: `done` settles once the rest of the stream was read. The rest is
   * not read until `start()` (or an abort), so the consumer can install the initial flags first. @internal
   */
  progressiveLoad?: { done: Promise<ProgressiveLoadResult>; start(): void }
}

/** @internal */
export type ProgressiveLoadResult = { outcome: 'complete'; config: FlagsConfiguration } | { outcome: 'partial' }

/** @internal */
export type PrecomputedConfiguration = {
  response: PrecomputedConfigurationResponse
  context?: EvaluationContext
  fetchedAt?: TimeStamp
  etag?: string
  /** Parsing errors for malformed flags, retained by flag key. */
  flagErrors?: Record<string, string>
  /** Rejected JSON number tokens by flag key. Their variationValue is only a placeholder, not an evaluable value. */
  invalidNumericSources?: Record<string, string>
  /**
   * Set while only part of the flags was loaded. A flag that is not in the response is still loading (`pending`) or
   * will not arrive because the stream was cut (`incomplete`).
   */
  progressive?: { state: 'pending' | 'incomplete' }
}

/** @internal */
export type RulesConfiguration = {
  response: PreparedRulesResponse
  fetchedAt?: TimeStamp
  etag?: string
}

// Fancy way to map FlagValueType to expected FlagValue.
/** @internal */
export type FlagTypeToValue<T extends FlagValueType> = {
  boolean: boolean
  string: string
  number: number
  object: JsonValue
}[T]

/** @internal */
export type PrecomputedConfigurationResponse = {
  data: {
    attributes: {
      /** When configuration was generated. */
      createdAt: string
      format?: 'PRECOMPUTED'
      environment?: { id?: string; name: string }
      /** Allows full evaluation details in telemetry only when explicitly true; absent defaults to false. */
      observeFullEvaluationData?: boolean
      /** Effective server evaluation options, retained in portable and persisted configurations. */
      evaluation_options?: {
        experimentation_opt_out?: boolean
        experimentation_opt_out_mode?: string
        dd_experimentation_opt_out_at?: string
      }
      /** Absent or false for legacy plaintext assignments. */
      obfuscated?: boolean
      /** Required when obfuscated is true; retained with the map in caches. */
      obfuscation?: FlagKeyObfuscation
      /** Complete successful assignments only. */
      flags: Record<string, PrecomputedFlag>
      /** Terminal per-flag evaluation failures for dependent-flags-capable clients. */
      flagEvaluationErrors?: Record<string, PrecomputedErrorFlag>
    }
  }
}

/** @internal */
export type PrecomputedFlag<T extends FlagValueType = FlagValueType> = {
  allocationKey: string
  variationKey: string
  variationType: T
  variationValue: FlagTypeToValue<T>
  reason: ResolutionReason
  doLog: boolean
  serialId?: number | null
  dependencyEvaluations?: PrecomputedDependencyEvaluation[]
  /** Split features of the selected assignment; parsed leniently at evaluation time. */
  features?: unknown
}

/** @internal */
export type PrecomputedErrorFlag = {
  reason: 'ERROR'
  errorCode: string
  errorMessage?: string
  dependencyEvaluations?: PrecomputedDependencyEvaluation[]
}

/** @internal */
export type PrecomputedDependencyEvaluation =
  | {
      flagKey: string
      /** Whether this dependency belongs to the root flag's selected assignment path. */
      isPresentInAssignment: boolean
    }
  | {
      flagKey: string
      /** Root-relative prerequisite failure; error entries never belong to an assignment. */
      reason: 'ERROR'
      errorCode: string
      errorMessage?: string
    }

/** @internal */
export type PrecomputedFlagMetadata = {
  // Metadata carried on OpenFeature evaluation details. The type name is kept
  // for package API compatibility; server fallback/error results also use it.
  // Primary keys (used by browser and core readers)
  allocationKey?: string
  variationType?: FlagValueType
  doLog?: boolean

  // Evaluation-time metadata (also consumed by server-side dd-trace-js)
  __dd_allocation_key?: string
  __dd_do_log?: boolean
  __dd_split_serial_id?: number
  __dd_eval_timestamp_ms?: TimeStamp
  __dd_observe_full_evaluation_data?: boolean
  __dd_environment_id?: string
  __dd_environment_name?: string
  // Stamped by the provider after a successful evaluation of an allocation that
  // logs exposures: true when this subject's exposure was already recorded.
  __dd_exposure_cache_hit?: boolean
  // Present only when the selected split routes a feature to EVALUATION.
  __dd_has_evaluation_features?: boolean
}

/**
 * Check if a stored configuration matches the requested evaluation context.
 * - If the config has no context, it's context-agnostic and matches any request
 * - If the config has a context, it must match the requested context exactly
 */
export function configMatchesContext(
  config: FlagsConfiguration | undefined,
  requestedContext: EvaluationContext
): boolean {
  if (!config?.precomputed) return false

  const storedContext = config.precomputed.context

  // No stored context = context-agnostic config, matches any evaluation context
  if (!storedContext) return true

  // Stored context exists = must match exactly
  return contextsEqual(storedContext, requestedContext)
}

/**
 * Deep equality check for evaluation contexts
 */
function contextsEqual(a: EvaluationContext, b: EvaluationContext): boolean {
  return objectsEqual(a, b)
}

/**
 * Deep equality check for objects
 */
function objectsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a).sort()
  const keysB = Object.keys(b).sort()

  if (keysA.length !== keysB.length) return false

  for (let i = 0; i < keysA.length; i++) {
    if (keysA[i] !== keysB[i]) return false
    if (!valuesEqual(a[keysA[i]], b[keysB[i]])) return false
  }

  return true
}

/**
 * Type guard for record objects
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Deep equality check for values (handles primitives, arrays, objects, and dates)
 */
function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  if (typeof a !== typeof b) return false

  const aDate = contextDateValue(a)
  const bDate = contextDateValue(b)
  if (aDate !== undefined || bDate !== undefined) return aDate === bDate

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    return a.every((val, idx) => valuesEqual(val, b[idx]))
  }

  if (isRecord(a) && isRecord(b)) {
    return objectsEqual(a, b)
  }

  return false
}

function contextDateValue(value: unknown): number | undefined {
  if (value === null || typeof value !== 'object') return undefined
  try {
    // Avoid intrinsic-call exceptions for ordinary context containers.
    if (Array.isArray(value)) return undefined
    if (!(Symbol.toStringTag in value) && Object.prototype.toString.call(value) !== '[object Date]') {
      return undefined
    }
    return Date.prototype.getTime.call(value)
  } catch {
    return undefined
  }
}
