import type {
  ErrorCode,
  EvaluationDetails,
  FlagMetadata,
  FlagValue,
  Logger,
  ResolutionDetails,
} from '@openfeature/core'
import { encodeUtf8 } from '../utf8'
import {
  type FeatureValue,
  featuresWithPrefix,
  METADATA_EVALUATION_FEATURE_PREFIX,
  METADATA_EXPOSURE_FEATURE_PREFIX,
  METADATA_FEATURE_PREFIX,
} from './split-features'

export const EXTENDED_EVALUATION_DETAILS_METADATA_KEY = '__dd_extended_evaluation_details'
export const TELEMETRY_POLICY_EVALUATIONS_METADATA_KEY = '__dd_telemetry_policy.evaluations'
export const TELEMETRY_POLICY_EXPOSURES_METADATA_KEY = '__dd_telemetry_policy.exposures'

const ENVELOPE_VERSION = 1 as const
const MAX_ENVELOPE_BYTES = 64 * 1024
const MAX_PARENT_EVALUATIONS = 64
const NOOP_LOGGER: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

export type EvaluationValueType = 'boolean' | 'string' | 'integer' | 'double' | 'object'
export type TelemetryDetailLevel = 'NONE' | 'ANONYMOUS' | 'PSEUDONYMOUS' | 'FULL'
export type TelemetryPolicy = Readonly<{
  evaluations: TelemetryDetailLevel
  exposures: TelemetryDetailLevel
}>

export type RoutedFeatureWireEntry = { key: string; value: FeatureValue }
export type RoutedFeaturesWire = {
  values: RoutedFeatureWireEntry[]
  publicHook?: number[]
  exposureEvent?: number[]
  evaluationEvent?: number[]
}
export type FeatureMap = Record<string, FeatureValue>
export type RoutedFeatureMaps = {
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

export type ExtendedEvaluationDetailsWire = {
  version: 1
  parentEvaluations: ParentEvaluationDetailsWire[]
}

export type DatadogFlagEvaluationDetails<T extends FlagValue = FlagValue> = {
  flagKey: string
  value?: T
  valueType?: EvaluationValueType
  variant?: string
  reason: string
  errorCode?: ErrorCode
  errorMessage?: string
  evaluatedAtMs: number
  telemetryPolicy: TelemetryPolicy
  allocationKey?: string
  targetingRuleKey?: string
  serialId?: number
  doLog: boolean
  isPresentInAssignment: boolean
  exposureCacheHit?: boolean
  features?: RoutedFeatureMaps
}

export type ExtendedEvaluationDetails<T extends FlagValue = FlagValue> = DatadogFlagEvaluationDetails<T> & {
  parentEvaluations: DatadogFlagEvaluationDetails[]
}

/** Project one evaluator-owned dependency result into the parent wire model. */
export function createParentEvaluationDetailsWire(
  flagKey: string,
  details: Omit<ResolutionDetails<FlagValue>, 'value'> & { value?: FlagValue },
  isPresentInAssignment: boolean,
  sanitizedErrorMessage?: string
): ParentEvaluationDetailsWire {
  const metadata = details.flagMetadata
  const features = parentWireFeatures(metadata)
  const succeeded = details.errorCode === undefined && details.reason !== 'ERROR'
  return {
    flagKey,
    ...(!succeeded || details.value === undefined ? {} : { value: details.value }),
    ...(!succeeded || readValueType(metadata, details.value) === undefined
      ? {}
      : { valueType: readValueType(metadata, details.value) }),
    ...(details.variant == null ? {} : { variant: details.variant }),
    reason: details.reason ?? 'UNKNOWN',
    ...(details.errorCode == null ? {} : { errorCode: toOpenFeatureErrorCode(details.errorCode) }),
    ...(sanitizedErrorMessage == null ? {} : { sanitizedErrorMessage }),
    ...(readString(metadata, '__dd_allocation_key', 'allocationKey') === undefined
      ? {}
      : { allocationKey: readString(metadata, '__dd_allocation_key', 'allocationKey') }),
    ...(readString(metadata, 'targetingRuleKey') === undefined
      ? {}
      : { targetingRuleKey: readString(metadata, 'targetingRuleKey') }),
    ...(readFiniteNumber(metadata, '__dd_split_serial_id') === undefined
      ? {}
      : { serialId: readFiniteNumber(metadata, '__dd_split_serial_id') }),
    doLog: readBoolean(metadata, '__dd_do_log', 'doLog') === true,
    isPresentInAssignment,
    ...(readBoolean(metadata, '__dd_exposure_cache_hit') === undefined
      ? {}
      : { exposureCacheHit: readBoolean(metadata, '__dd_exposure_cache_hit') }),
    ...(features === undefined ? {} : { features }),
  } as ParentEvaluationDetailsWire
}

type WireFeatureEntry = { k: string; v: FeatureValue }
type WireFeatures = { v: WireFeatureEntry[]; h?: number[]; x?: number[]; e?: number[] }
type WireParent = {
  k: string
  v?: FlagValue
  t?: EvaluationValueType
  vr?: string
  r: string
  ec?: ErrorCode
  em?: string
  a?: string
  tr?: string
  s?: number
  l: boolean
  p: boolean
  c?: boolean
  f?: WireFeatures
}
type WireEnvelope = { v: 1; p: WireParent[] }
type DecodedRoutedFeatures = {
  values: unknown[]
  publicHook?: unknown[]
  exposureEvent?: unknown[]
  evaluationEvent?: unknown[]
}
type DecodedParent = Omit<ParentEvaluationDetailsWire, 'features'> & { features?: DecodedRoutedFeatures }

/** Encode the trusted producer model into the compact, abbreviated JSON wire. */
export function encodeExtendedEvaluationDetails(value: ExtendedEvaluationDetailsWire): string | undefined {
  if (value.version !== ENVELOPE_VERSION || value.parentEvaluations.length > MAX_PARENT_EVALUATIONS) return undefined
  try {
    const encoded = JSON.stringify({
      v: ENVELOPE_VERSION,
      p: value.parentEvaluations.map(encodeParent),
    } satisfies WireEnvelope)
    return encodeUtf8(encoded).length <= MAX_ENVELOPE_BYTES ? encoded : undefined
  } catch {
    return undefined
  }
}

/** Stamp immutable parent cache verdicts into an already encoded producer envelope. */
export function updateParentExposureCacheVerdicts(
  metadata: FlagMetadata,
  getVerdict: (parent: Readonly<DatadogFlagEvaluationDetails>) => boolean | undefined,
  logger: Logger = NOOP_LOGGER
): boolean {
  const evaluatedAtMs = readFiniteNumber(metadata, '__dd_eval_timestamp_ms') ?? Date.now()
  const policy = readTelemetryPolicy(metadata, logger)
  try {
    const encoded = metadata[EXTENDED_EVALUATION_DETAILS_METADATA_KEY]
    if (typeof encoded !== 'string' || encodeUtf8(encoded).length > MAX_ENVELOPE_BYTES) return false
    const parsed: unknown = JSON.parse(encoded)
    if (!isRecord(parsed) || parsed.v !== ENVELOPE_VERSION || !Array.isArray(parsed.p)) return false
    if (parsed.p.length > MAX_PARENT_EVALUATIONS) return false
    const parents = parsed.p.map((raw) => {
      const decoded = decodeParent(raw)
      if (decoded === undefined || !isRecord(raw)) return raw
      try {
        const verdict = getVerdict(parentDetails(decoded, evaluatedAtMs, policy, logger))
        return verdict === undefined ? raw : { ...raw, c: verdict }
      } catch {
        return raw
      }
    })
    const updated = JSON.stringify({ ...parsed, p: parents })
    if (encodeUtf8(updated).length > MAX_ENVELOPE_BYTES) return false
    metadata[EXTENDED_EVALUATION_DETAILS_METADATA_KEY] = updated
    return true
  } catch {
    return false
  }
}

function encodeParent(parent: ParentEvaluationDetailsWire): WireParent {
  return {
    k: parent.flagKey,
    ...(parent.value == null ? {} : { v: parent.value }),
    ...(parent.valueType == null ? {} : { t: parent.valueType }),
    ...(parent.variant == null ? {} : { vr: parent.variant }),
    r: parent.reason,
    ...(parent.errorCode == null ? {} : { ec: parent.errorCode }),
    ...(parent.sanitizedErrorMessage == null ? {} : { em: parent.sanitizedErrorMessage }),
    ...(parent.allocationKey == null ? {} : { a: parent.allocationKey }),
    ...(parent.targetingRuleKey == null ? {} : { tr: parent.targetingRuleKey }),
    ...(parent.serialId == null ? {} : { s: parent.serialId }),
    l: parent.doLog,
    p: parent.isPresentInAssignment,
    ...(parent.exposureCacheHit == null ? {} : { c: parent.exposureCacheHit }),
    ...(parent.features == null ? {} : { f: encodeFeatures(parent.features) }),
  }
}

function encodeFeatures(features: RoutedFeaturesWire): WireFeatures {
  return {
    v: features.values.map(({ key, value }) => ({ k: key, v: value })),
    ...(features.publicHook == null ? {} : { h: [...features.publicHook] }),
    ...(features.exposureEvent == null ? {} : { x: [...features.exposureEvent] }),
    ...(features.evaluationEvent == null ? {} : { e: [...features.evaluationEvent] }),
  }
}

/**
 * Decode once and combine the root OpenFeature result with Datadog metadata.
 * Invalid envelope data never changes the usable root result.
 */
export function rehydrateEvaluationDetails<T extends FlagValue>(
  details: EvaluationDetails<T>,
  logger: Logger = NOOP_LOGGER
): ExtendedEvaluationDetails<T> {
  const evaluatedAtMs = readFiniteNumber(details.flagMetadata, '__dd_eval_timestamp_ms') ?? Date.now()
  const telemetryPolicy = readTelemetryPolicy(details.flagMetadata, logger)
  const root = rootDetails(details, evaluatedAtMs, telemetryPolicy)
  const parents = decodeParents(details.flagMetadata, logger).map((parent) =>
    parentDetails(parent, evaluatedAtMs, telemetryPolicy, logger)
  )
  return { ...root, parentEvaluations: parents }
}

function decodeParents(metadata: FlagMetadata | undefined, logger: Logger): DecodedParent[] {
  let encoded: unknown
  try {
    encoded = metadata?.[EXTENDED_EVALUATION_DETAILS_METADATA_KEY]
  } catch {
    warn(logger, 'Ignoring unreadable extended evaluation details metadata')
    return []
  }
  if (encoded === undefined) return []
  if (typeof encoded !== 'string' || encodeUtf8(encoded).length > MAX_ENVELOPE_BYTES) {
    warn(logger, 'Ignoring invalid extended evaluation details envelope')
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(encoded)
  } catch {
    warn(logger, 'Ignoring invalid extended evaluation details envelope')
    return []
  }
  if (!isRecord(parsed) || parsed.v !== ENVELOPE_VERSION || !Array.isArray(parsed.p)) {
    warn(logger, 'Ignoring unsupported extended evaluation details envelope')
    return []
  }
  if (parsed.p.length > MAX_PARENT_EVALUATIONS) {
    warn(logger, 'Ignoring oversized extended evaluation details envelope')
    return []
  }
  const parents: DecodedParent[] = []
  for (const value of parsed.p) {
    const parent = decodeParent(value)
    if (parent === undefined) {
      warn(logger, 'Ignoring malformed parent evaluation details')
    } else {
      parents.push(parent)
    }
  }
  return parents
}

function decodeParent(value: unknown): DecodedParent | undefined {
  if (!isRecord(value) || typeof value.k !== 'string' || typeof value.r !== 'string') return undefined
  if (typeof value.l !== 'boolean' || typeof value.p !== 'boolean') return undefined
  if (!optional(value.v, isFlagValue) || !optional(value.t, isEvaluationValueType)) return undefined
  if (!optional(value.vr, isString) || !optional(value.em, isString)) return undefined
  if (!optional(value.a, isString) || !optional(value.tr, isString)) return undefined
  if (!optional(value.s, isFiniteNumber) || !optional(value.c, isBoolean)) return undefined
  if (!optional(value.ec, isString)) return undefined
  return {
    flagKey: value.k,
    ...(value.v == null ? {} : { value: value.v as FlagValue }),
    ...(value.t == null ? {} : { valueType: value.t as EvaluationValueType }),
    ...(value.vr == null ? {} : { variant: value.vr as string }),
    reason: value.r,
    ...(value.ec == null ? {} : { errorCode: toOpenFeatureErrorCode(value.ec as string) }),
    ...(value.em == null ? {} : { sanitizedErrorMessage: value.em as string }),
    ...(value.a == null ? {} : { allocationKey: value.a as string }),
    ...(value.tr == null ? {} : { targetingRuleKey: value.tr as string }),
    ...(value.s == null ? {} : { serialId: value.s as number }),
    doLog: value.l,
    isPresentInAssignment: value.p,
    ...(value.c == null ? {} : { exposureCacheHit: value.c as boolean }),
    ...(isRecord(value.f) ? { features: decodeFeatures(value.f) } : {}),
  }
}

function decodeFeatures(value: Record<string, unknown>): DecodedRoutedFeatures {
  return {
    values: Array.isArray(value.v) ? value.v : [],
    ...(Array.isArray(value.h) ? { publicHook: value.h } : {}),
    ...(Array.isArray(value.x) ? { exposureEvent: value.x } : {}),
    ...(Array.isArray(value.e) ? { evaluationEvent: value.e } : {}),
  }
}

function rootDetails<T extends FlagValue>(
  details: EvaluationDetails<T>,
  evaluatedAtMs: number,
  telemetryPolicy: TelemetryPolicy
): DatadogFlagEvaluationDetails<T> {
  const metadata = details.flagMetadata
  const features = rootFeatures(metadata)
  const succeeded = details.errorCode === undefined && details.reason !== 'ERROR'
  return {
    flagKey: details.flagKey,
    value: details.value,
    ...(readValueType(metadata, details.value) === undefined
      ? {}
      : { valueType: readValueType(metadata, details.value) }),
    ...(details.variant == null ? {} : { variant: details.variant }),
    reason: details.reason ?? 'UNKNOWN',
    ...(details.errorCode == null ? {} : { errorCode: toOpenFeatureErrorCode(details.errorCode) }),
    ...(details.errorMessage == null ? {} : { errorMessage: details.errorMessage }),
    evaluatedAtMs,
    telemetryPolicy,
    ...(readString(metadata, '__dd_allocation_key', 'allocationKey') === undefined
      ? {}
      : { allocationKey: readString(metadata, '__dd_allocation_key', 'allocationKey') }),
    ...(readString(metadata, 'targetingRuleKey') === undefined
      ? {}
      : { targetingRuleKey: readString(metadata, 'targetingRuleKey') }),
    ...(readFiniteNumber(metadata, '__dd_split_serial_id') === undefined
      ? {}
      : { serialId: readFiniteNumber(metadata, '__dd_split_serial_id') }),
    doLog: readBoolean(metadata, '__dd_do_log', 'doLog') === true,
    isPresentInAssignment: succeeded && details.variant != null,
    ...(readBoolean(metadata, '__dd_exposure_cache_hit') === undefined
      ? {}
      : { exposureCacheHit: readBoolean(metadata, '__dd_exposure_cache_hit') }),
    ...(features === undefined ? {} : { features }),
  } as DatadogFlagEvaluationDetails<T>
}

function parentDetails(
  parent: DecodedParent,
  evaluatedAtMs: number,
  telemetryPolicy: TelemetryPolicy,
  logger: Logger
): DatadogFlagEvaluationDetails {
  const features = parent.features === undefined ? undefined : runtimeFeatures(parent.features, logger)
  return {
    flagKey: parent.flagKey,
    ...(parent.value === undefined ? {} : { value: parent.value }),
    ...(parent.valueType === undefined ? {} : { valueType: parent.valueType }),
    ...(parent.variant === undefined ? {} : { variant: parent.variant }),
    reason: parent.reason,
    ...(parent.errorCode === undefined ? {} : { errorCode: parent.errorCode }),
    ...(parent.sanitizedErrorMessage === undefined ? {} : { errorMessage: parent.sanitizedErrorMessage }),
    evaluatedAtMs,
    telemetryPolicy,
    ...(parent.allocationKey === undefined ? {} : { allocationKey: parent.allocationKey }),
    ...(parent.targetingRuleKey === undefined ? {} : { targetingRuleKey: parent.targetingRuleKey }),
    ...(parent.serialId === undefined ? {} : { serialId: parent.serialId }),
    doLog: parent.doLog,
    isPresentInAssignment: parent.isPresentInAssignment,
    ...(parent.exposureCacheHit === undefined ? {} : { exposureCacheHit: parent.exposureCacheHit }),
    ...(features === undefined ? {} : { features }),
  }
}

function runtimeFeatures(features: DecodedRoutedFeatures, logger: Logger): RoutedFeatureMaps | undefined {
  let malformed = false
  const result: RoutedFeatureMaps = {}
  for (const [route, indices] of [
    ['publicHook', features.publicHook],
    ['exposureEvent', features.exposureEvent],
    ['evaluationEvent', features.evaluationEvent],
  ] as const) {
    if (indices === undefined) continue
    const map: FeatureMap = Object.create(null)
    for (const index of indices) {
      if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) >= features.values.length) {
        malformed = true
        continue
      }
      const entry = features.values[index as number] as unknown
      if (!isRecord(entry) || typeof entry.k !== 'string' || !isFeatureValue(entry.v)) {
        malformed = true
        continue
      }
      map[entry.k] = entry.v
    }
    if (Object.keys(map).length > 0) result[route] = map
  }
  if (malformed) warn(logger, 'Ignoring malformed routed feature references')
  return Object.keys(result).length === 0 ? undefined : result
}

function rootFeatures(metadata: FlagMetadata | undefined): RoutedFeatureMaps | undefined {
  const publicHook = featuresWithPrefix(metadata, METADATA_FEATURE_PREFIX)
  const exposureEvent = featuresWithPrefix(metadata, METADATA_EXPOSURE_FEATURE_PREFIX)
  const evaluationEvent = featuresWithPrefix(metadata, METADATA_EVALUATION_FEATURE_PREFIX)
  return publicHook || exposureEvent || evaluationEvent
    ? {
        ...(publicHook === undefined ? {} : { publicHook }),
        ...(exposureEvent === undefined ? {} : { exposureEvent }),
        ...(evaluationEvent === undefined ? {} : { evaluationEvent }),
      }
    : undefined
}

function parentWireFeatures(metadata: FlagMetadata | undefined): RoutedFeaturesWire | undefined {
  if (metadata === undefined) return undefined
  const values: RoutedFeatureWireEntry[] = []
  const indexByPair = new Map<string, Map<FeatureValue, number>>()
  const publicHook: number[] = []
  const exposureEvent: number[] = []
  const evaluationEvent: number[] = []
  try {
    for (const [metadataKey, value] of Object.entries(metadata)) {
      if (!isFeatureValue(value)) continue
      let key: string
      let destination: number[]
      if (metadataKey.startsWith(METADATA_FEATURE_PREFIX)) {
        key = metadataKey.slice(METADATA_FEATURE_PREFIX.length)
        destination = publicHook
      } else if (metadataKey.startsWith(METADATA_EXPOSURE_FEATURE_PREFIX)) {
        key = metadataKey.slice(METADATA_EXPOSURE_FEATURE_PREFIX.length)
        destination = exposureEvent
      } else if (metadataKey.startsWith(METADATA_EVALUATION_FEATURE_PREFIX)) {
        key = metadataKey.slice(METADATA_EVALUATION_FEATURE_PREFIX.length)
        destination = evaluationEvent
      } else {
        continue
      }
      let indicesForKey = indexByPair.get(key)
      if (indicesForKey === undefined) {
        indicesForKey = new Map()
        indexByPair.set(key, indicesForKey)
      }
      let index = indicesForKey.get(value)
      if (index === undefined) {
        index = values.length
        indicesForKey.set(value, index)
        values.push({ key, value })
      }
      destination.push(index)
    }
  } catch {
    return undefined
  }
  return values.length === 0
    ? undefined
    : {
        values,
        ...(publicHook.length === 0 ? {} : { publicHook }),
        ...(exposureEvent.length === 0 ? {} : { exposureEvent }),
        ...(evaluationEvent.length === 0 ? {} : { evaluationEvent }),
      }
}

function readTelemetryPolicy(metadata: FlagMetadata | undefined, logger: Logger): TelemetryPolicy {
  const evaluations = readPolicyCategory(metadata, TELEMETRY_POLICY_EVALUATIONS_METADATA_KEY, logger)
  const exposures = readPolicyCategory(metadata, TELEMETRY_POLICY_EXPOSURES_METADATA_KEY, logger)
  return {
    evaluations:
      evaluations ?? (readBoolean(metadata, '__dd_observe_full_evaluation_data') === true ? 'FULL' : 'PSEUDONYMOUS'),
    exposures: exposures ?? 'FULL',
  }
}

function readPolicyCategory(
  metadata: FlagMetadata | undefined,
  key: string,
  logger: Logger
): TelemetryDetailLevel | undefined {
  let value: unknown
  try {
    value = metadata?.[key]
  } catch {
    warn(logger, 'Invalid telemetry policy category; disabling category')
    return 'NONE'
  }
  if (value === undefined) return undefined
  if (value === 'NONE' || value === 'ANONYMOUS' || value === 'PSEUDONYMOUS' || value === 'FULL') return value
  warn(logger, 'Invalid telemetry policy category; disabling category')
  return 'NONE'
}

function readString(metadata: FlagMetadata | undefined, ...keys: string[]): string | undefined {
  try {
    for (const key of keys) if (typeof metadata?.[key] === 'string') return metadata[key] as string
  } catch {}
  return undefined
}

function readFiniteNumber(metadata: FlagMetadata | undefined, key: string): number | undefined {
  try {
    return isFiniteNumber(metadata?.[key]) ? (metadata?.[key] as number) : undefined
  } catch {
    return undefined
  }
}

function readBoolean(metadata: FlagMetadata | undefined, ...keys: string[]): boolean | undefined {
  try {
    for (const key of keys) if (typeof metadata?.[key] === 'boolean') return metadata[key] as boolean
  } catch {}
  return undefined
}

function readValueType(metadata: FlagMetadata | undefined, value: unknown): EvaluationValueType | undefined {
  const configured = readString(metadata, 'variationType')?.toLowerCase()
  if (configured === 'boolean' || configured === 'string' || configured === 'integer') return configured
  if (configured === 'numeric' || configured === 'number' || configured === 'float' || configured === 'double')
    return 'double'
  if (configured === 'json' || configured === 'object') return 'object'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'string') return 'string'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'double'
  if (value !== undefined) return 'object'
  return undefined
}

const OPEN_FEATURE_ERROR_CODES = new Set([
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
  return (OPEN_FEATURE_ERROR_CODES.has(value) ? value : 'GENERAL') as ErrorCode
}

function optional(value: unknown, predicate: (value: unknown) => boolean): boolean {
  return value == null || predicate(value)
}
function isString(value: unknown): value is string {
  return typeof value === 'string'
}
function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean'
}
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
function isEvaluationValueType(value: unknown): value is EvaluationValueType {
  return value === 'boolean' || value === 'string' || value === 'integer' || value === 'double' || value === 'object'
}
function isFeatureValue(value: unknown): value is FeatureValue {
  return (
    typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
  )
}
function isFlagValue(value: unknown): value is FlagValue {
  const pending = [value]
  while (pending.length > 0) {
    const current = pending.pop()
    if (current === null || typeof current === 'string' || typeof current === 'boolean') continue
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return false
      continue
    }
    if (Array.isArray(current)) {
      for (const item of current) pending.push(item)
      continue
    }
    if (isRecord(current)) {
      for (const item of Object.values(current)) pending.push(item)
      continue
    }
    return false
  }
  return true
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function warn(logger: Logger, message: string): void {
  try {
    logger.warn(message)
  } catch {}
}
