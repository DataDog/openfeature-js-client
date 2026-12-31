import type { EvaluationContextValue, EvaluationDetails, FlagMetadata, FlagValue } from '@openfeature/core'
import {
  type FeatureValue,
  featuresWithPrefix,
  HAS_EVALUATION_FEATURES_METADATA_KEY,
  METADATA_EVALUATION_FEATURE_PREFIX,
} from '../evaluation/split-features'
import { getMD5Hash } from '../obfuscation'
import { type TimeStamp, timeStampNow } from '../time'
import { type captureEvaluationContext, sanitizeEvaluationError } from './evaluation-privacy'

const EVALUATION_TIMESTAMP_METADATA_KEY = '__dd_eval_timestamp_ms'
const ENVIRONMENT_ID_METADATA_KEY = '__dd_environment_id'
const ENVIRONMENT_NAME_METADATA_KEY = '__dd_environment_name'

/** @internal The fields of an evaluation that the aggregation reads. */
export type AggregatedEvaluation = Pick<
  EvaluationDetails<FlagValue>,
  'flagKey' | 'variant' | 'reason' | 'errorCode'
> & {
  flagMetadata?: Readonly<FlagMetadata>
}

/** @internal The output of captureEvaluationContext. */
export type CapturedEvaluationContext = ReturnType<typeof captureEvaluationContext>

type EnvironmentIdentity = {
  id?: string
  name: string
}

/** @internal The fields that decide which bucket an evaluation is counted in. */
export interface FlagEvaluationBucketIdentity {
  environment?: EnvironmentIdentity
  flagKey: string
  variantKey?: string
  allocationKey?: string
  targetingRuleKey?: string
  targetingKey?: string
  targetingContext?: Record<string, EvaluationContextValue>
  features?: Record<string, FeatureValue>
  error?: string
}

/** @internal One aggregated row of evaluation counts. */
export interface FlagEvaluationBucket extends FlagEvaluationBucketIdentity {
  count: number
  firstEvaluation: TimeStamp
  lastEvaluation: TimeStamp
  runtimeDefaultUsed: boolean
}

/** @internal Only literal true allows full evaluation data. */
export function observesFullEvaluationData(details: Pick<AggregatedEvaluation, 'flagMetadata'>): boolean {
  return details.flagMetadata?.__dd_observe_full_evaluation_data === true
}

/** @internal */
export function evaluationBucketIdentity(
  details: AggregatedEvaluation,
  capturedContext: CapturedEvaluationContext,
  error?: string
): FlagEvaluationBucketIdentity {
  // The order of these fields is part of the bucket key. Do not change it.
  return {
    environment: readEnvironmentIdentity(details.flagMetadata),
    flagKey: details.flagKey,
    variantKey: details.variant,
    allocationKey: details.flagMetadata?.allocationKey as string | undefined,
    targetingRuleKey: details.flagMetadata?.targetingRuleKey as string | undefined,
    ...capturedContext,
    features: canonicalEvaluationFeatures(details.flagMetadata),
    error: sanitizeEvaluationError(error ?? details.errorCode ?? (details.reason === 'ERROR' ? 'GENERAL' : undefined)),
  }
}

/** @internal */
export function evaluationBucketKey(identity: FlagEvaluationBucketIdentity, observeFullData: boolean): string {
  // Consent keeps protected and full-data evaluations in separate buckets even
  // when their visible fields happen to match (for example, an empty key).
  return `${observeFullData}:${getMD5Hash(JSON.stringify(identity))}`
}

/** @internal */
export function newEvaluationBucket(
  identity: FlagEvaluationBucketIdentity,
  details: AggregatedEvaluation
): FlagEvaluationBucket {
  const timestamp = evaluationTimestamp(details)
  return {
    ...identity,
    count: 1,
    firstEvaluation: timestamp,
    lastEvaluation: timestamp,
    runtimeDefaultUsed: isRuntimeDefaultUsed(details),
  }
}

/** @internal */
export function mergeEvaluation(bucket: FlagEvaluationBucket, details: AggregatedEvaluation): void {
  bucket.count++
  bucket.lastEvaluation = evaluationTimestamp(details)
}

function readEnvironmentIdentity(metadata: FlagMetadata | undefined): EnvironmentIdentity | undefined {
  const id = metadata?.[ENVIRONMENT_ID_METADATA_KEY]
  const name = metadata?.[ENVIRONMENT_NAME_METADATA_KEY]
  if (typeof id !== 'string' || typeof name !== 'string' || (!id && !name)) return undefined
  return { ...(id ? { id } : {}), name }
}

function readEvaluationFeatures(metadata: FlagMetadata | undefined): Record<string, FeatureValue> | undefined {
  if (metadata?.[HAS_EVALUATION_FEATURES_METADATA_KEY] !== true) return undefined
  return featuresWithPrefix(metadata, METADATA_EVALUATION_FEATURE_PREFIX)
}

function canonicalEvaluationFeatures(metadata: FlagMetadata | undefined): Record<string, FeatureValue> | undefined {
  const features = readEvaluationFeatures(metadata)
  if (features === undefined) return undefined
  // Null prototype: a feature literally named `__proto__` must not hit the
  // inherited setter on an ordinary object.
  const canonical: Record<string, FeatureValue> = Object.create(null)
  for (const key of Object.keys(features).sort()) {
    canonical[key] = features[key]
  }
  return canonical
}

function evaluationTimestamp(details: Pick<AggregatedEvaluation, 'flagMetadata'>): TimeStamp {
  const metadataTimestamp = details.flagMetadata?.[EVALUATION_TIMESTAMP_METADATA_KEY]
  return Number.isFinite(metadataTimestamp) ? (metadataTimestamp as TimeStamp) : timeStampNow()
}

function isRuntimeDefaultUsed(details: Pick<AggregatedEvaluation, 'variant'>): boolean {
  // Datadog-assigned evaluations attach a platform variation key to OpenFeature
  // details.variant. Browser precomputed flags model variationKey as a string, and
  // server UFC variants are keyed by string. Default/error fallback paths omit the
  // variant, so nullish variant is the SDK-visible signal that the caller's default
  // value was returned.
  return details.variant == null
}
