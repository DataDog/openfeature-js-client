import type { EvaluationContext, EvaluationDetails, FlagValue } from '@openfeature/core'
import type { DatadogEvaluationDetails } from '../evaluation/extended-evaluation-details'
import type { ExposureEvent } from './exposureEvent.types'

export function createExposureEvent<T extends FlagValue>(
  context: EvaluationContext,
  details: EvaluationDetails<T>
): ExposureEvent | undefined
export function createExposureEvent(
  context: EvaluationContext,
  details: Pick<EvaluationDetails<FlagValue>, 'flagKey' | 'variant' | 'flagMetadata'>
): ExposureEvent | undefined
export function createExposureEvent(
  context: EvaluationContext,
  details: Pick<EvaluationDetails<FlagValue>, 'flagKey' | 'variant' | 'flagMetadata'>
): ExposureEvent | undefined {
  // Only log if doLog flag is true
  if (!details.flagMetadata?.doLog) {
    return
  }

  // Skip logging if allocation key or variant is missing (this should never happen)
  const allocationKey = details.flagMetadata?.allocationKey as string
  const variantKey = details.variant
  if (!allocationKey || !variantKey) {
    return
  }

  const { targetingKey: id = '', ...attributes } = context
  const serialId = details.flagMetadata?.__dd_split_serial_id

  return {
    allocation: {
      key: allocationKey,
    },
    flag: {
      key: details.flagKey,
    },
    variant: {
      key: variantKey,
    },
    ...(typeof serialId === 'number' ? { serial_id: serialId } : {}),
    subject: {
      id,
      attributes,
    },
  } satisfies ExposureEvent
}

/**
 * Builds an exposure from rehydrated Datadog evaluation details without
 * manufacturing OpenFeature flag metadata for dependency evaluations.
 */
export function createExposureEventFromEvaluationDetails(
  context: EvaluationContext,
  details: Pick<
    DatadogEvaluationDetails,
    'allocationKey' | 'doLog' | 'flagKey' | 'isPresentInAssignment' | 'serialId' | 'variant'
  >
): ExposureEvent | undefined {
  if (!details.isPresentInAssignment || !details.doLog || !details.allocationKey || !details.variant) return undefined

  const { targetingKey: id = '', ...attributes } = context
  return {
    allocation: { key: details.allocationKey },
    flag: { key: details.flagKey },
    variant: { key: details.variant },
    ...(typeof details.serialId === 'number' ? { serial_id: details.serialId } : {}),
    subject: { id, attributes },
  } satisfies ExposureEvent
}
