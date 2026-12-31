import type { EvaluationContext, EvaluationDetails, FlagMetadata, FlagValue, Logger } from '@openfeature/core'
import type { FlagsConfiguration as ProtobufFlagsConfiguration } from '../configuration/generated/ufc_pb'
import {
  cloneFlagValue,
  configuredFlagType,
  type DependencyEvaluation,
  type DependencyExposureCandidate,
  evaluateRulesBasedConfigurationWithTrace,
} from './evaluation'
import type { ExperimentationOptOutOption } from './experimentation-opt-out'
import type { UniversalFlagConfigurationV1 } from './ufc-v1'

export interface EvaluateFlagsOptions {
  /** The flags that the caller uses, in result order. Duplicates are evaluated once. */
  flagKeys: readonly string[]
  /** Default: a logger that does nothing. */
  logger?: Logger
  /** Default: false. Same values as evaluate(). */
  experimentationOptOutMode?: ExperimentationOptOutOption
}

/** The fields of a result that createExposureEvent reads. */
export type ExposureCandidate = Pick<EvaluationDetails<FlagValue>, 'flagKey' | 'variant' | 'flagMetadata'>

export interface FlagEvaluationResult extends Omit<EvaluationDetails<FlagValue>, 'value'> {
  /** The assigned value. Undefined when no variant is assigned: the caller's default applies. */
  value: FlagValue | undefined
  /** Exposures to log for this result: prerequisites in evaluation order, then this flag. */
  exposures: readonly ExposureCandidate[]
  /** Prerequisite results, to count together with this flag. */
  dependencyEvaluations: readonly DependencyEvaluation[]
}

const NOOP_LOGGER: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

/**
 * Evaluate the given flags of a rules-based configuration for one context.
 * The type of each flag comes from the configuration, so a result has no caller default.
 * Prerequisites come from the full configuration, also when they are not in flagKeys.
 */
export function evaluateFlags(
  configuration: UniversalFlagConfigurationV1 | ProtobufFlagsConfiguration | undefined,
  context: EvaluationContext,
  options: EvaluateFlagsOptions
): FlagEvaluationResult[] {
  const flagKeys = options?.flagKeys
  if (!Array.isArray(flagKeys) || !flagKeys.every((flagKey) => typeof flagKey === 'string')) {
    throw new TypeError('evaluateFlags: options.flagKeys must be an array of strings')
  }
  const logger = options.logger ?? NOOP_LOGGER
  const experimentationOptOutMode = options.experimentationOptOutMode ?? false

  const results: FlagEvaluationResult[] = []
  const evaluated = new Set<string>()
  for (const flagKey of flagKeys) {
    if (evaluated.has(flagKey)) continue
    evaluated.add(flagKey)
    results.push(evaluateFlag(configuration, flagKey, context, logger, experimentationOptOutMode))
  }
  return results
}

function evaluateFlag(
  configuration: UniversalFlagConfigurationV1 | ProtobufFlagsConfiguration | undefined,
  flagKey: string,
  context: EvaluationContext,
  logger: Logger,
  experimentationOptOutMode: ExperimentationOptOutOption
): FlagEvaluationResult {
  // A missing key still goes through the evaluator, so that the result has the usual FLAG_NOT_FOUND details.
  const { type, defaultValue } = configuredFlagType(configuration, flagKey) ?? { type: 'boolean', defaultValue: false }
  const trace = evaluateRulesBasedConfigurationWithTrace(
    configuration,
    type,
    flagKey,
    defaultValue,
    context,
    logger,
    experimentationOptOutMode
  )
  const { value, ...details } = trace.details
  const flagMetadata: FlagMetadata = details.flagMetadata ?? {}
  const assigned = isAssigned(details)

  const exposures: ExposureCandidate[] = trace.dependencyExposures.filter(isExposureCandidate).map(toExposureCandidate)
  if (assigned && isExposureCandidate({ flagKey, details })) {
    exposures.push({ flagKey, variant: details.variant, flagMetadata })
  }

  return {
    ...details,
    flagKey,
    flagMetadata,
    value: assigned ? cloneFlagValue(value) : undefined,
    exposures,
    dependencyEvaluations: trace.dependencyEvaluations,
  }
}

function isAssigned(details: Pick<EvaluationDetails<FlagValue>, 'variant' | 'reason' | 'errorCode'>): boolean {
  return details.variant !== undefined && details.reason !== 'ERROR' && details.errorCode === undefined
}

// Same conditions as createExposureEvent, so that every candidate makes an event.
function isExposureCandidate({ details }: DependencyExposureCandidate): boolean {
  const metadata = details.flagMetadata
  return (
    isAssigned(details) &&
    Boolean(details.variant) &&
    Boolean(metadata?.doLog) &&
    typeof metadata?.allocationKey === 'string' &&
    metadata.allocationKey !== ''
  )
}

function toExposureCandidate({ flagKey, details }: DependencyExposureCandidate): ExposureCandidate {
  return { flagKey, variant: details.variant, flagMetadata: details.flagMetadata ?? {} }
}
