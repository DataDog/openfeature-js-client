import type { EvaluationDetails, FlagMetadata, FlagValue, ResolutionDetails } from '@openfeature/core'
import { encodeUtf8 } from '../utf8'
import {
  type FeatureValue,
  METADATA_EVALUATION_FEATURE_PREFIX,
  METADATA_EXPOSURE_FEATURE_PREFIX,
  METADATA_FEATURE_PREFIX,
} from './split-features'

export const EXTENDED_EVALUATION_DETAILS_METADATA_KEY = '__dd_extended_evaluation_details'

const ENVELOPE_VERSION = 1
const MAX_ENVELOPE_BYTES = 64 * 1024
const MAX_PARENT_EVALUATIONS = 64
const MAX_STRING_LENGTH = 2 * 1024
const MAX_FEATURES = 128
const MAX_FEATURE_KEY_LENGTH = 256
const MAX_VALUE_DEPTH = 16
const MAX_VALUE_NODES = 2 * 1024

export type EvaluationValueType = 'boolean' | 'string' | 'integer' | 'double' | 'object'

export type ExtendedEvaluationDetailsWireV1 = {
  version: 1
  evaluatedAtMs: number
  observeFullEvaluationData: boolean
  parentEvaluations: ParentEvaluationDetailsWire[]
}

export type ParentEvaluationDetailsWire = {
  flagKey: string
  value?: FlagValue
  valueType?: EvaluationValueType
  variant?: string
  reason: string
  errorCode?: string
  sanitizedErrorMessage?: string
  runtimeDefault: boolean
  allocationKey?: string
  targetingRuleKey?: string
  serialId?: number
  doLog: boolean
  isPresentInAssignment: boolean
  exposureCacheHit?: boolean
  features?: Record<string, FeatureValue>
}

export type DatadogEvaluationDetails<T extends FlagValue = FlagValue> = {
  flagKey: string
  value?: T
  valueType?: EvaluationValueType
  variant?: string
  reason: string
  errorCode?: string
  errorMessage?: string
  evaluatedAtMs: number
  observeFullEvaluationData: boolean
  runtimeDefault: boolean
  allocationKey?: string
  targetingRuleKey?: string
  serialId?: number
  doLog: boolean
  isPresentInAssignment: boolean
  exposureCacheHit?: boolean
  features?: Record<string, FeatureValue>
}

export type ExtendedEvaluationDetails<T extends FlagValue = FlagValue> = DatadogEvaluationDetails<T> & {
  parentEvaluations: DatadogEvaluationDetails[]
}

/**
 * Projects one evaluator-owned dependency result into the portable parent shape.
 * Raw error messages and arbitrary flag metadata are deliberately excluded.
 */
export function createParentEvaluationDetailsWire(
  flagKey: string,
  details: Omit<ResolutionDetails<FlagValue>, 'value'> & { value?: FlagValue },
  isPresentInAssignment: boolean
): ParentEvaluationDetailsWire {
  const metadata = details.flagMetadata
  const valueType = readValueType(metadata, details.value)
  const allocationKey = readStringMetadata(metadata, '__dd_allocation_key', 'allocationKey')
  const targetingRuleKey = readStringMetadata(metadata, 'targetingRuleKey')
  const serialId = readFiniteNumberMetadata(metadata, '__dd_split_serial_id')
  const exposureCacheHit = readBooleanMetadata(metadata, '__dd_exposure_cache_hit')
  const features = readObserverFeatures(metadata)
  const succeeded = details.errorCode === undefined && details.reason !== 'ERROR'
  return {
    flagKey,
    ...(!succeeded || details.value === undefined ? {} : { value: details.value }),
    ...(!succeeded || valueType === undefined ? {} : { valueType }),
    ...(details.variant === undefined ? {} : { variant: details.variant }),
    reason: details.reason ?? 'UNKNOWN',
    ...(details.errorCode === undefined ? {} : { errorCode: details.errorCode }),
    runtimeDefault: details.variant == null,
    ...(allocationKey === undefined ? {} : { allocationKey }),
    ...(targetingRuleKey === undefined ? {} : { targetingRuleKey }),
    ...(serialId === undefined ? {} : { serialId }),
    doLog: readBooleanMetadata(metadata, '__dd_do_log', 'doLog') === true,
    isPresentInAssignment,
    ...(exposureCacheHit === undefined ? {} : { exposureCacheHit }),
    ...(features === undefined ? {} : { features }),
  }
}

/** Encodes the canonical V1 envelope. Invalid or excessive input is omitted. */
export function encodeExtendedEvaluationDetails(wire: ExtendedEvaluationDetailsWireV1): string | undefined {
  try {
    const normalized = normalizeEnvelope(wire)
    if (normalized === undefined) return undefined
    const encoded = JSON.stringify(normalized)
    return encodeUtf8(encoded).length <= MAX_ENVELOPE_BYTES ? encoded : undefined
  } catch {
    return undefined
  }
}

/**
 * Combines OpenFeature details, Datadog root metadata, and the serialized parent
 * envelope. Invalid parent metadata is ignored and never changes the root result.
 */
export function rehydrateEvaluationDetails<T extends FlagValue>(
  details: EvaluationDetails<T>
): ExtendedEvaluationDetails<T> {
  const metadata = details.flagMetadata
  const envelope = decodeEnvelope(metadata)
  const evaluatedAtMs = readFiniteNumberMetadata(metadata, '__dd_eval_timestamp_ms') ?? Date.now()
  const observeFullEvaluationData = readBooleanMetadata(metadata, '__dd_observe_full_evaluation_data') === true
  const root = toDatadogRootDetails(details, evaluatedAtMs, observeFullEvaluationData)
  return {
    ...root,
    parentEvaluations:
      envelope?.parentEvaluations.map((parent) =>
        toDatadogParentDetails(parent, envelope.evaluatedAtMs, envelope.observeFullEvaluationData)
      ) ?? [],
  }
}

function decodeEnvelope(metadata: FlagMetadata | undefined): ExtendedEvaluationDetailsWireV1 | undefined {
  try {
    const encoded = metadata?.[EXTENDED_EVALUATION_DETAILS_METADATA_KEY]
    if (typeof encoded !== 'string' || encodeUtf8(encoded).length > MAX_ENVELOPE_BYTES) return undefined
    return normalizeEnvelope(JSON.parse(encoded))
  } catch {
    return undefined
  }
}

function normalizeEnvelope(value: unknown): ExtendedEvaluationDetailsWireV1 | undefined {
  if (!isRecord(value) || value.version !== ENVELOPE_VERSION) return undefined
  if (!isFiniteNumber(value.evaluatedAtMs) || typeof value.observeFullEvaluationData !== 'boolean') return undefined
  if (!Array.isArray(value.parentEvaluations) || value.parentEvaluations.length > MAX_PARENT_EVALUATIONS) {
    return undefined
  }
  const parentEvaluations: ParentEvaluationDetailsWire[] = []
  for (const parent of value.parentEvaluations) {
    const normalized = normalizeParent(parent)
    if (normalized === undefined) return undefined
    parentEvaluations.push(normalized)
  }
  return {
    version: ENVELOPE_VERSION,
    evaluatedAtMs: value.evaluatedAtMs,
    observeFullEvaluationData: value.observeFullEvaluationData,
    parentEvaluations,
  }
}

function normalizeParent(value: unknown): ParentEvaluationDetailsWire | undefined {
  if (!isRecord(value)) return undefined
  if (!isBoundedString(value.flagKey) || !isBoundedString(value.reason)) return undefined
  if (typeof value.runtimeDefault !== 'boolean' || typeof value.doLog !== 'boolean') return undefined
  if (typeof value.isPresentInAssignment !== 'boolean') return undefined
  if (value.value !== undefined && !isBoundedFlagValue(value.value)) return undefined
  if (value.valueType !== undefined && !isEvaluationValueType(value.valueType)) return undefined
  if (!isOptionalBoundedString(value.variant)) return undefined
  if (!isOptionalBoundedString(value.errorCode)) return undefined
  if (!isOptionalBoundedString(value.sanitizedErrorMessage)) return undefined
  if (!isOptionalBoundedString(value.allocationKey)) return undefined
  if (!isOptionalBoundedString(value.targetingRuleKey)) return undefined
  if (value.serialId !== undefined && !isFiniteNumber(value.serialId)) return undefined
  if (value.exposureCacheHit !== undefined && typeof value.exposureCacheHit !== 'boolean') return undefined
  const features = normalizeFeatures(value.features)
  if (value.features !== undefined && features === undefined) return undefined
  return {
    flagKey: value.flagKey,
    ...(value.value === undefined ? {} : { value: value.value as FlagValue }),
    ...(value.valueType === undefined ? {} : { valueType: value.valueType }),
    ...(value.variant === undefined ? {} : { variant: value.variant }),
    reason: value.reason,
    ...(value.errorCode === undefined ? {} : { errorCode: value.errorCode }),
    ...(value.sanitizedErrorMessage === undefined ? {} : { sanitizedErrorMessage: value.sanitizedErrorMessage }),
    runtimeDefault: value.runtimeDefault,
    ...(value.allocationKey === undefined ? {} : { allocationKey: value.allocationKey }),
    ...(value.targetingRuleKey === undefined ? {} : { targetingRuleKey: value.targetingRuleKey }),
    ...(value.serialId === undefined ? {} : { serialId: value.serialId }),
    doLog: value.doLog,
    isPresentInAssignment: value.isPresentInAssignment,
    ...(value.exposureCacheHit === undefined ? {} : { exposureCacheHit: value.exposureCacheHit }),
    ...(features === undefined ? {} : { features }),
  }
}

function toDatadogRootDetails<T extends FlagValue>(
  details: EvaluationDetails<T>,
  evaluatedAtMs: number,
  observeFullEvaluationData: boolean
): DatadogEvaluationDetails<T> {
  const metadata = details.flagMetadata
  const valueType = readValueType(metadata, details.value)
  const allocationKey = readStringMetadata(metadata, '__dd_allocation_key', 'allocationKey')
  const targetingRuleKey = readStringMetadata(metadata, 'targetingRuleKey')
  const serialId = readFiniteNumberMetadata(metadata, '__dd_split_serial_id')
  const exposureCacheHit = readBooleanMetadata(metadata, '__dd_exposure_cache_hit')
  const features = readObserverFeatures(metadata)
  const succeeded = details.errorCode === undefined && details.reason !== 'ERROR'
  return {
    flagKey: details.flagKey,
    value: details.value,
    ...(valueType === undefined ? {} : { valueType }),
    ...(details.variant === undefined ? {} : { variant: details.variant }),
    reason: details.reason ?? 'UNKNOWN',
    ...(details.errorCode === undefined ? {} : { errorCode: details.errorCode }),
    ...(details.errorMessage === undefined ? {} : { errorMessage: details.errorMessage }),
    evaluatedAtMs,
    observeFullEvaluationData,
    runtimeDefault: details.variant == null,
    ...(allocationKey === undefined ? {} : { allocationKey }),
    ...(targetingRuleKey === undefined ? {} : { targetingRuleKey }),
    ...(serialId === undefined ? {} : { serialId }),
    doLog: readBooleanMetadata(metadata, '__dd_do_log', 'doLog') === true,
    isPresentInAssignment: succeeded && details.variant != null,
    ...(exposureCacheHit === undefined ? {} : { exposureCacheHit }),
    ...(features === undefined ? {} : { features }),
  }
}

function toDatadogParentDetails(
  parent: ParentEvaluationDetailsWire,
  evaluatedAtMs: number,
  observeFullEvaluationData: boolean
): DatadogEvaluationDetails {
  return {
    flagKey: parent.flagKey,
    ...(parent.value === undefined ? {} : { value: parent.value }),
    ...(parent.valueType === undefined ? {} : { valueType: parent.valueType }),
    ...(parent.variant === undefined ? {} : { variant: parent.variant }),
    reason: parent.reason,
    ...(parent.errorCode === undefined ? {} : { errorCode: parent.errorCode }),
    ...(parent.sanitizedErrorMessage === undefined ? {} : { errorMessage: parent.sanitizedErrorMessage }),
    evaluatedAtMs,
    observeFullEvaluationData,
    runtimeDefault: parent.runtimeDefault,
    ...(parent.allocationKey === undefined ? {} : { allocationKey: parent.allocationKey }),
    ...(parent.targetingRuleKey === undefined ? {} : { targetingRuleKey: parent.targetingRuleKey }),
    ...(parent.serialId === undefined ? {} : { serialId: parent.serialId }),
    doLog: parent.doLog,
    isPresentInAssignment: parent.isPresentInAssignment,
    ...(parent.exposureCacheHit === undefined ? {} : { exposureCacheHit: parent.exposureCacheHit }),
    ...(parent.features === undefined ? {} : { features: parent.features }),
  }
}

function readValueType(metadata: FlagMetadata | undefined, value: unknown): EvaluationValueType | undefined {
  let configured: unknown
  try {
    configured = metadata?.variationType
  } catch {
    return inferValueType(value)
  }
  if (typeof configured === 'string') {
    switch (configured.toLowerCase()) {
      case 'boolean':
        return 'boolean'
      case 'string':
        return 'string'
      case 'integer':
        return 'integer'
      case 'numeric':
      case 'number':
      case 'float':
      case 'double':
        return 'double'
      case 'json':
      case 'object':
        return 'object'
    }
  }
  return inferValueType(value)
}

function inferValueType(value: unknown): EvaluationValueType | undefined {
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'string') return 'string'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'double'
  if (value !== undefined) return 'object'
  return undefined
}

function readStringMetadata(metadata: FlagMetadata | undefined, ...keys: string[]): string | undefined {
  try {
    for (const key of keys) {
      const value = metadata?.[key]
      if (typeof value === 'string') return value
    }
  } catch {
    // Metadata is application-visible and can be wrapped by another provider.
  }
  return undefined
}

function readFiniteNumberMetadata(metadata: FlagMetadata | undefined, key: string): number | undefined {
  try {
    const value = metadata?.[key]
    return isFiniteNumber(value) ? value : undefined
  } catch {
    return undefined
  }
}

function readBooleanMetadata(metadata: FlagMetadata | undefined, ...keys: string[]): boolean | undefined {
  try {
    for (const key of keys) {
      const value = metadata?.[key]
      if (typeof value === 'boolean') return value
    }
  } catch {
    // Metadata is application-visible and can be wrapped by another provider.
  }
  return undefined
}

function readObserverFeatures(metadata: FlagMetadata | undefined): Record<string, FeatureValue> | undefined {
  if (metadata === undefined) return undefined
  try {
    const entries = Object.entries(metadata)
      .filter(
        ([key, value]) =>
          isFeatureMetadataKey(key) &&
          (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
      )
      .sort(([left], [right]) => left.localeCompare(right))
    if (entries.length === 0) return undefined
    const features: Record<string, FeatureValue> = Object.create(null)
    for (const [key, value] of entries) features[key] = value as FeatureValue
    return features
  } catch {
    return undefined
  }
}

function isFeatureMetadataKey(key: string): boolean {
  return (
    key.startsWith(METADATA_FEATURE_PREFIX) ||
    key.startsWith(METADATA_EXPOSURE_FEATURE_PREFIX) ||
    key.startsWith(METADATA_EVALUATION_FEATURE_PREFIX)
  )
}

function normalizeFeatures(value: unknown): Record<string, FeatureValue> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) return undefined
  const entries = Object.entries(value)
  if (entries.length > MAX_FEATURES) return undefined
  const result: Record<string, FeatureValue> = Object.create(null)
  for (const [key, feature] of entries) {
    if (key.length === 0 || key.length > MAX_FEATURE_KEY_LENGTH) return undefined
    if (typeof feature === 'number' && !Number.isFinite(feature)) return undefined
    if (typeof feature === 'string' && feature.length > MAX_STRING_LENGTH) return undefined
    if (typeof feature !== 'string' && typeof feature !== 'number' && typeof feature !== 'boolean') return undefined
    result[key] = feature
  }
  return result
}

function isBoundedFlagValue(value: unknown): value is FlagValue {
  const state = { nodes: 0 }
  return visitFlagValue(value, 0, state)
}

function visitFlagValue(value: unknown, depth: number, state: { nodes: number }): boolean {
  if (++state.nodes > MAX_VALUE_NODES || depth > MAX_VALUE_DEPTH) return false
  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'string') return value.length <= MAX_STRING_LENGTH
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every((item) => visitFlagValue(item, depth + 1, state))
  if (!isRecord(value)) return false
  return Object.entries(value).every(
    ([key, nested]) => key.length <= MAX_FEATURE_KEY_LENGTH && visitFlagValue(nested, depth + 1, state)
  )
}

function isEvaluationValueType(value: unknown): value is EvaluationValueType {
  return value === 'boolean' || value === 'string' || value === 'integer' || value === 'double' || value === 'object'
}

function isOptionalBoundedString(value: unknown): value is string | undefined {
  return value === undefined || isBoundedString(value)
}

function isBoundedString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_STRING_LENGTH
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
