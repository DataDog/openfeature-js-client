import type { EvaluationDetails, FlagMetadata, FlagValue } from '@openfeature/core'
import type { AssignmentCache } from '../cache'
import type { ExposureEvent } from './exposureEvent.types'

const EXPOSURE_CACHE_HIT_METADATA_KEY = '__dd_exposure_cache_hit'

/**
 * Capture an immutable exposure-cache verdict before OpenFeature freezes metadata.
 * Admission is completed synchronously so the wire value has no hidden object-identity
 * or lifecycle dependency.
 */
export function prepareExposureDecision(metadata: FlagMetadata, cache: AssignmentCache, event: ExposureEvent): void {
  const hit = cache.has(event)
  Object.defineProperty(metadata, EXPOSURE_CACHE_HIT_METADATA_KEY, {
    enumerable: true,
    value: hit,
  })
}

/**
 * Report whether a successful result already captured its shared cache admission.
 */
export function completeExposureDecision(
  details: Pick<EvaluationDetails<FlagValue>, 'flagMetadata' | 'errorCode' | 'reason'>
): boolean {
  if (details.errorCode || details.reason === 'ERROR') return false
  return typeof details.flagMetadata?.[EXPOSURE_CACHE_HIT_METADATA_KEY] === 'boolean'
}
