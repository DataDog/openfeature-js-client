import type { ErrorCode, EvaluationDetails, FlagMetadata, FlagValue, ResolutionDetails } from '@openfeature/core'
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

export type ExtendedEvaluationDetailsWire = {
  version: 1
  parentEvaluations: ParentEvaluationDetailsWire[]
}

export type FeatureMap = Record<string, FeatureValue>

export type RoutedFeaturesWire = {
  values: Array<[key: string, value: FeatureValue]>
  publicHook?: number[]
  exposureEvent?: number[]
  evaluationEvent?: number[]
}

export type RoutedFeatures = {
  publicHook?: FeatureMap
  exposureEvent?: FeatureMap
  evaluationEvent?: FeatureMap
}

export type ParentEvaluationDetailsWire = {
  flagKey: string
  value?: FlagValue
  valueType?: EvaluationValueType
  variant?: string
  reason: string
  errorCode?: ErrorCode
  sanitizedErrorMessage?: string
  allocationKey?: string
  targetingRuleKey?: string
  serialId?: number
  doLog: boolean
  isPresentInAssignment: boolean
  exposureCacheHit?: boolean
  features?: RoutedFeaturesWire
}

export type DatadogEvaluationDetails<T extends FlagValue = FlagValue> = {
  flagKey: string
  value?: T
  valueType?: EvaluationValueType
  variant?: string
  reason: string
  errorCode?: ErrorCode
  errorMessage?: string
  evaluatedAtMs: number
  observeFullEvaluationData: boolean
  allocationKey?: string
  targetingRuleKey?: string
  serialId?: number
  doLog: boolean
  isPresentInAssignment: boolean
  exposureCacheHit?: boolean
  features?: RoutedFeatures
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
): ParentEvaluationDetailsWire | undefined {
  const metadata = details.flagMetadata
  const valueType = readValueType(metadata, details.value)
  const allocationKey = readStringMetadata(metadata, '__dd_allocation_key', 'allocationKey')
  const targetingRuleKey = readStringMetadata(metadata, 'targetingRuleKey')
  const serialId = readFiniteNumberMetadata(metadata, '__dd_split_serial_id')
  const exposureCacheHit = readBooleanMetadata(metadata, '__dd_exposure_cache_hit')
  const routedFeatures = readRoutedFeaturesWire(metadata)
  if (!routedFeatures.valid) return undefined
  const succeeded = details.errorCode === undefined && details.reason !== 'ERROR'
  return {
    flagKey,
    ...(!succeeded || details.value === undefined ? {} : { value: details.value }),
    ...(!succeeded || valueType === undefined ? {} : { valueType }),
    ...(details.variant === undefined ? {} : { variant: details.variant }),
    reason: details.reason ?? 'UNKNOWN',
    ...(details.errorCode === undefined ? {} : { errorCode: details.errorCode }),
    ...(allocationKey === undefined ? {} : { allocationKey }),
    ...(targetingRuleKey === undefined ? {} : { targetingRuleKey }),
    ...(serialId === undefined ? {} : { serialId }),
    doLog: readBooleanMetadata(metadata, '__dd_do_log', 'doLog') === true,
    isPresentInAssignment,
    ...(exposureCacheHit === undefined ? {} : { exposureCacheHit }),
    ...(routedFeatures.features === undefined ? {} : { features: routedFeatures.features }),
  }
}

/** Encodes the canonical V1 envelope. Invalid or excessive input is omitted. */
export function encodeExtendedEvaluationDetails(wire: ExtendedEvaluationDetailsWire): string | undefined {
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
 * Adds immutable exposure-cache verdicts to dependency records before
 * OpenFeature freezes the root metadata. A missing verdict remains absent.
 * Invalid envelopes and callback failures leave the metadata unchanged.
 */
export function updateParentExposureCacheVerdicts(
  metadata: FlagMetadata,
  getVerdict: (parent: Readonly<ParentEvaluationDetailsWire>) => boolean | undefined
): boolean {
  try {
    const envelope = decodeEnvelope(metadata)
    if (envelope === undefined) return false
    const parentEvaluations = envelope.parentEvaluations.map((parent) => {
      const verdict = getVerdict(parent)
      return verdict === undefined ? parent : { ...parent, exposureCacheHit: verdict }
    })
    const encoded = encodeExtendedEvaluationDetails({ ...envelope, parentEvaluations })
    if (encoded === undefined) return false
    metadata[EXTENDED_EVALUATION_DETAILS_METADATA_KEY] = encoded
    return true
  } catch {
    return false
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
        toDatadogParentDetails(parent, evaluatedAtMs, observeFullEvaluationData)
      ) ?? [],
  }
}

function decodeEnvelope(metadata: FlagMetadata | undefined): ExtendedEvaluationDetailsWire | undefined {
  try {
    const encoded = metadata?.[EXTENDED_EVALUATION_DETAILS_METADATA_KEY]
    if (typeof encoded !== 'string' || encodeUtf8(encoded).length > MAX_ENVELOPE_BYTES) return undefined
    return normalizeEnvelope(JSON.parse(encoded))
  } catch {
    return undefined
  }
}

function normalizeEnvelope(value: unknown): ExtendedEvaluationDetailsWire | undefined {
  if (!isRecord(value) || value.version !== ENVELOPE_VERSION) return undefined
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
    parentEvaluations,
  }
}

function normalizeParent(value: unknown): ParentEvaluationDetailsWire | undefined {
  if (!isRecord(value)) return undefined
  if (!isBoundedString(value.flagKey) || !isBoundedString(value.reason)) return undefined
  if (typeof value.doLog !== 'boolean') return undefined
  if (typeof value.isPresentInAssignment !== 'boolean') return undefined
  if (value.value !== undefined && !isBoundedFlagValue(value.value)) return undefined
  if (value.valueType !== undefined && !isEvaluationValueType(value.valueType)) return undefined
  if (!isOptionalBoundedString(value.variant)) return undefined
  if (value.errorCode !== undefined && !isOpenFeatureErrorCode(value.errorCode)) return undefined
  if (!isOptionalBoundedString(value.sanitizedErrorMessage)) return undefined
  if (!isOptionalBoundedString(value.allocationKey)) return undefined
  if (!isOptionalBoundedString(value.targetingRuleKey)) return undefined
  if (value.serialId !== undefined && !isFiniteNumber(value.serialId)) return undefined
  if (value.exposureCacheHit !== undefined && typeof value.exposureCacheHit !== 'boolean') return undefined
  const features = normalizeRoutedFeaturesWire(value.features)
  if (value.features !== undefined && features === undefined) return undefined
  return {
    flagKey: value.flagKey,
    ...(value.value === undefined ? {} : { value: value.value as FlagValue }),
    ...(value.valueType === undefined ? {} : { valueType: value.valueType }),
    ...(value.variant === undefined ? {} : { variant: value.variant }),
    reason: value.reason,
    ...(value.errorCode === undefined ? {} : { errorCode: value.errorCode }),
    ...(value.sanitizedErrorMessage === undefined ? {} : { sanitizedErrorMessage: value.sanitizedErrorMessage }),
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
  const features = readRuntimeFeatures(metadata)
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
    ...(parent.allocationKey === undefined ? {} : { allocationKey: parent.allocationKey }),
    ...(parent.targetingRuleKey === undefined ? {} : { targetingRuleKey: parent.targetingRuleKey }),
    ...(parent.serialId === undefined ? {} : { serialId: parent.serialId }),
    doLog: parent.doLog,
    isPresentInAssignment: parent.isPresentInAssignment,
    ...(parent.exposureCacheHit === undefined ? {} : { exposureCacheHit: parent.exposureCacheHit }),
    ...(parent.features === undefined ? {} : { features: toRuntimeFeatures(parent.features) }),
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

type FeatureRoute = 'publicHook' | 'exposureEvent' | 'evaluationEvent'

type RoutedFeaturesReadResult =
  { valid: true; features: RoutedFeaturesWire | undefined } | { valid: false; features?: never }

const FEATURE_ROUTES: FeatureRoute[] = ['publicHook', 'exposureEvent', 'evaluationEvent']

function readRoutedFeaturesWire(metadata: FlagMetadata | undefined): RoutedFeaturesReadResult {
  if (metadata === undefined) return { valid: true, features: undefined }
  try {
    const byKey = new Map<string, { value: FeatureValue; routes: Set<FeatureRoute> }>()
    for (const [metadataKey, value] of Object.entries(metadata)) {
      const feature = parseFeatureMetadataKey(metadataKey)
      if (feature === undefined) continue
      if (!isBoundedFeatureKey(feature.key) || !isBoundedFeatureValue(value)) return { valid: false }
      const existing = byKey.get(feature.key)
      if (existing !== undefined && existing.value !== value) return { valid: false }
      if (existing === undefined) {
        if (byKey.size >= MAX_FEATURES) return { valid: false }
        byKey.set(feature.key, { value, routes: new Set([feature.route]) })
      } else {
        existing.routes.add(feature.route)
      }
    }
    if (byKey.size === 0) return { valid: true, features: undefined }

    const values = [...byKey.entries()]
      .sort(([left], [right]) => compareFeatureKeys(left, right))
      .map(([key, { value }]) => [key, value] as [string, FeatureValue])
    const routeIndices: Record<FeatureRoute, number[]> = {
      publicHook: [],
      exposureEvent: [],
      evaluationEvent: [],
    }
    values.forEach(([key], index) => {
      for (const route of byKey.get(key)!.routes) routeIndices[route].push(index)
    })
    return {
      valid: true,
      features: {
        values,
        ...(routeIndices.publicHook.length === 0 ? {} : { publicHook: routeIndices.publicHook }),
        ...(routeIndices.exposureEvent.length === 0 ? {} : { exposureEvent: routeIndices.exposureEvent }),
        ...(routeIndices.evaluationEvent.length === 0 ? {} : { evaluationEvent: routeIndices.evaluationEvent }),
      },
    }
  } catch {
    return { valid: false }
  }
}

function parseFeatureMetadataKey(key: string): { key: string; route: FeatureRoute } | undefined {
  if (key.startsWith(METADATA_FEATURE_PREFIX)) {
    return { key: key.slice(METADATA_FEATURE_PREFIX.length), route: 'publicHook' }
  }
  if (key.startsWith(METADATA_EXPOSURE_FEATURE_PREFIX)) {
    return { key: key.slice(METADATA_EXPOSURE_FEATURE_PREFIX.length), route: 'exposureEvent' }
  }
  if (key.startsWith(METADATA_EVALUATION_FEATURE_PREFIX)) {
    return { key: key.slice(METADATA_EVALUATION_FEATURE_PREFIX.length), route: 'evaluationEvent' }
  }
  return undefined
}

function normalizeRoutedFeaturesWire(value: unknown): RoutedFeaturesWire | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || !Array.isArray(value.values) || value.values.length > MAX_FEATURES) return undefined

  const indexedValues: Array<{ oldIndex: number; key: string; value: FeatureValue }> = []
  const seenKeys = new Set<string>()
  for (let oldIndex = 0; oldIndex < value.values.length; oldIndex++) {
    const tuple = value.values[oldIndex]
    if (!Array.isArray(tuple) || tuple.length !== 2) return undefined
    const [key, feature] = tuple
    if (!isBoundedFeatureKey(key) || !isBoundedFeatureValue(feature) || seenKeys.has(key)) return undefined
    seenKeys.add(key)
    indexedValues.push({ oldIndex, key, value: feature })
  }

  const normalizedRoutes = new Map<FeatureRoute, number[]>()
  for (const route of FEATURE_ROUTES) {
    const indices = normalizeRouteIndices(value[route], indexedValues.length)
    if (value[route] !== undefined && indices === undefined) return undefined
    if (indices !== undefined) normalizedRoutes.set(route, indices)
  }

  indexedValues.sort(({ key: left }, { key: right }) => compareFeatureKeys(left, right))
  const newIndexByOldIndex = new Map(indexedValues.map(({ oldIndex }, newIndex) => [oldIndex, newIndex]))
  const normalized: RoutedFeaturesWire = {
    values: indexedValues.map(({ key, value: feature }) => [key, feature]),
  }
  for (const route of FEATURE_ROUTES) {
    const indices = normalizedRoutes.get(route)
    if (indices === undefined || indices.length === 0) continue
    normalized[route] = indices.map((index) => newIndexByOldIndex.get(index)!).sort((left, right) => left - right)
  }
  return normalized
}

function normalizeRouteIndices(value: unknown, valueCount: number): number[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return undefined
  const indices: number[] = []
  const seen = new Set<number>()
  for (const index of value) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= valueCount || seen.has(index)) return undefined
    seen.add(index)
    indices.push(index)
  }
  return indices
}

function readRuntimeFeatures(metadata: FlagMetadata | undefined): RoutedFeatures | undefined {
  const result = readRoutedFeaturesWire(metadata)
  return result.valid && result.features !== undefined ? toRuntimeFeatures(result.features) : undefined
}

function toRuntimeFeatures(features: RoutedFeaturesWire): RoutedFeatures {
  const result: RoutedFeatures = {}
  for (const route of FEATURE_ROUTES) {
    const indices = features[route]
    if (indices === undefined || indices.length === 0) continue
    const map: FeatureMap = Object.create(null)
    for (const index of indices) {
      const [key, value] = features.values[index]
      map[key] = value
    }
    result[route] = map
  }
  return result
}

function isBoundedFeatureKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_FEATURE_KEY_LENGTH
}

function isBoundedFeatureValue(value: unknown): value is FeatureValue {
  if (typeof value === 'string') return value.length <= MAX_STRING_LENGTH
  if (typeof value === 'number') return Number.isFinite(value)
  return typeof value === 'boolean'
}

function compareFeatureKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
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

// @openfeature/core exposes a runtime enum, but flagging-core otherwise keeps it
// type-only so consumers do not acquire a new runtime dependency.
const OPEN_FEATURE_ERROR_CODES = new Set<string>([
  'PROVIDER_NOT_READY',
  'PROVIDER_FATAL',
  'FLAG_NOT_FOUND',
  'PARSE_ERROR',
  'TYPE_MISMATCH',
  'TARGETING_KEY_MISSING',
  'INVALID_CONTEXT',
  'GENERAL',
])

export function toOpenFeatureErrorCode(value: string): ErrorCode {
  return isOpenFeatureErrorCode(value) ? value : ('GENERAL' as ErrorCode)
}

function isOpenFeatureErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && OPEN_FEATURE_ERROR_CODES.has(value)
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
