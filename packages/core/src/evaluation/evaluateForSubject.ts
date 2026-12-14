import type { ErrorCode, EvaluationContext, FlagValueType, Logger, ResolutionDetails } from '@openfeature/core'
import type { FlagTypeToValue, PrecomputedFlagMetadata } from '../configuration'
import { prepareJsonFlagActivations } from '../configuration/prepared-activation'
import { type TimeStamp, timeStampNow } from '../time'
import { type EvaluationDiagnostics, traceEvaluation } from './diagnostics'
import { TargetingKeyMissingError } from './errors'
import { createEvaluationTimestampMetadata } from './evaluationMetadata'
import { type ExperimentationOptOutPolicy, excludesExperimentAt, needsActivation } from './experimentation-opt-out'
import { matchesShard } from './matchesShard'
import { isValidRule, matchesRule, type ResolveFlagEvaluation, type Rule } from './rules'
import { createSplitFeatureMetadata, HAS_EVALUATION_FEATURES_METADATA_KEY } from './split-features'
import { type Flag, type Split, type VariantType, variantTypeToFlagValueType } from './ufc-v1'

export function evaluateForSubject<T extends FlagValueType>(
  flag: Flag,
  type: T,
  subjectKey: string | null | undefined,
  subjectAttributes: EvaluationContext,
  defaultValue: FlagTypeToValue<T>,
  logger: Logger,
  evaluationTimestampMs: TimeStamp = timeStampNow(),
  excludeExperiments: ExperimentationOptOutPolicy | boolean = false,
  resolveFlagEvaluation?: ResolveFlagEvaluation,
  diagnostics?: EvaluationDiagnostics
): ResolutionDetails<FlagTypeToValue<T>> {
  if (!isValidFlag(flag)) {
    logger.debug(`returning default assignment because flag configuration is invalid`, {
      flagKey: isRecord(flag) && typeof flag.key === 'string' ? flag.key : undefined,
      subjectKey,
    })
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'PARSE_ERROR' as ErrorCode,
      flagMetadata: createEvaluationTimestampMetadata(evaluationTimestampMs),
    }
  }

  if (!flag.enabled) {
    logger.debug(`returning default assignment because flag is disabled`, {
      flagKey: flag.key,
      subjectKey,
    })
    return {
      value: defaultValue,
      reason: 'DISABLED',
      flagMetadata: createEvaluationTimestampMetadata(evaluationTimestampMs),
    }
  }

  const isValid = validateTypeMatch(type, flag.variationType)
  if (!isValid) {
    logger.debug(`variant value type mismatch, returning default value`, {
      flagKey: flag.key,
      subjectKey,
      expectedType: type,
      variantType: flag.variationType,
    })
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'TYPE_MISMATCH' as ErrorCode,
      flagMetadata: createEvaluationTimestampMetadata(evaluationTimestampMs),
    }
  }

  const now = new Date(evaluationTimestampMs)
  const prepared = excludeExperiments ? prepareJsonFlagActivations(flag) : undefined
  if (prepared && !prepared.valid && needsActivation(excludeExperiments)) {
    return { value: defaultValue, reason: 'ERROR', errorCode: 'PARSE_ERROR' as ErrorCode }
  }
  for (let index = 0; index < flag.allocations.length; index++) {
    const allocation = flag.allocations[index]
    if (
      prepared &&
      excludesExperimentAt(excludeExperiments, allocation.doLog !== false, prepared.allocations[index].activation)
    ) {
      traceEvaluation(diagnostics, 'allocation excluded by experimentation policy', () => ({
        allocationKey: allocation.key,
        excludeExperiments,
        activation: prepared.allocations[index].activation,
      }))
      continue
    }
    if (allocation.startAt && now < new Date(allocation.startAt)) {
      logger.debug(`allocation before start date`, {
        flagKey: flag.key,
        subjectKey,
        allocationKey: allocation.key,
        startAt: allocation.startAt,
      })
      continue
    }

    if (allocation.endAt && now >= new Date(allocation.endAt)) {
      logger.debug(`allocation after end date`, {
        flagKey: flag.key,
        subjectKey,
        allocationKey: allocation.key,
        endAt: allocation.endAt,
      })
      continue
    }

    const exposureCheckpoint = resolveFlagEvaluation?.checkpoint?.()
    const matched = containsMatchingRule(
      allocation.rules,
      subjectAttributes,
      logger,
      resolveFlagEvaluation,
      diagnostics
    )
    if (!matched) {
      resolveFlagEvaluation?.rollback?.(exposureCheckpoint)
      continue
    }

    const selectedSplit = selectSplitUsingSharding(allocation.splits, subjectKey, flag.key, logger, diagnostics)
    if (selectedSplit) {
      const variant = flag.variations[selectedSplit.variationKey]
      if (variant) {
        logger.debug(`evaluated a flag`, {
          flagKey: flag.key,
          subjectKey,
          assignment: variant.value,
        })

        const reason = allocation.rules?.length
          ? 'TARGETING_MATCH'
          : selectedSplit.shards.length
            ? 'SPLIT'
            : allocation.startAt || allocation.endAt
              ? 'DEFAULT'
              : 'STATIC'

        const { entries: featureEntries, hasEvaluationFeatures } = createSplitFeatureMetadata(
          selectedSplit.features,
          logger
        )

        return {
          value: variant.value as FlagTypeToValue<T>,
          reason,
          variant: variant.key,
          flagMetadata: {
            ...createEvaluationTimestampMetadata(evaluationTimestampMs),
            // Keys for dd-trace-js
            __dd_allocation_key: allocation.key,
            __dd_do_log: allocation.doLog,
            __dd_split_serial_id: selectedSplit.serialId,
            ...featureEntries,
            ...(hasEvaluationFeatures ? { [HAS_EVALUATION_FEATURES_METADATA_KEY]: true } : {}),
            // Legacy keys (internal) - to be removed from server-side
            allocationKey: allocation.key,
            variationType:
              flag.variationType === 'INTEGER' ? 'integer' : variantTypeToFlagValueType(flag.variationType),
            doLog: !!allocation.doLog,
          } as PrecomputedFlagMetadata,
        }
      }
    } else {
      logger.debug(`no matching split found for subject`, {
        flagKey: flag.key,
        subjectKey,
        allocationKey: allocation.key,
      })
      resolveFlagEvaluation?.rollback?.(exposureCheckpoint)
    }
  }

  // This shouldn't happen since a default allocation is generated by the server
  logger.debug(`returning default assignment because no allocation matched`, {
    flagKey: flag.key,
    subjectKey,
  })

  return {
    value: defaultValue,
    reason: 'DEFAULT',
    flagMetadata: createEvaluationTimestampMetadata(evaluationTimestampMs),
  }
}

function validateTypeMatch(expectedType: FlagValueType, variantType: VariantType): boolean {
  if (expectedType === 'boolean') {
    return variantType === 'BOOLEAN'
  }
  if (expectedType === 'string') {
    return variantType === 'STRING'
  }
  if (expectedType === 'number') {
    return variantType === 'INTEGER' || variantType === 'NUMERIC'
  }
  if (expectedType === 'object') {
    return variantType === 'JSON'
  }
  throw new Error(`Invalid expected type: ${expectedType}`)
}

function isValidFlag(flag: unknown): boolean {
  if (!isRecord(flag) || typeof flag.key !== 'string' || typeof flag.enabled !== 'boolean') {
    return false
  }
  if (!isVariantType(flag.variationType) || !isRecord(flag.variations) || !Array.isArray(flag.allocations)) {
    return false
  }
  const variationType = flag.variationType
  const variations = flag.variations
  if (
    !Object.entries(variations).every(
      ([variationKey, variation]) =>
        isRecord(variation) && variation.key === variationKey && isValidVariationValue(variationType, variation.value)
    )
  ) {
    return false
  }

  return flag.allocations.every(
    (allocation) =>
      isRecord(allocation) &&
      typeof allocation.doLog === 'boolean' &&
      Array.isArray(allocation.splits) &&
      allocation.splits.every(
        (split) =>
          isRecord(split) &&
          typeof split.variationKey === 'string' &&
          Object.prototype.hasOwnProperty.call(variations, split.variationKey) &&
          Array.isArray(split.shards) &&
          split.shards.every(isValidShard)
      ) &&
      (allocation.rules === undefined ||
        (Array.isArray(allocation.rules) && allocation.rules.every((rule) => isValidRule(rule))))
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isVariantType(value: unknown): value is VariantType {
  return value === 'BOOLEAN' || value === 'INTEGER' || value === 'NUMERIC' || value === 'STRING' || value === 'JSON'
}

function isValidVariationValue(variationType: VariantType, value: unknown): boolean {
  switch (variationType) {
    case 'BOOLEAN':
      return typeof value === 'boolean'
    case 'INTEGER':
      return typeof value === 'number' && Number.isSafeInteger(value)
    case 'NUMERIC':
      return typeof value === 'number' && Number.isFinite(value)
    case 'STRING':
      return typeof value === 'string'
    case 'JSON':
      return typeof value === 'object' && value !== null
  }
}

function isValidShard(shard: unknown): boolean {
  if (
    !isRecord(shard) ||
    typeof shard.salt !== 'string' ||
    !Number.isInteger(shard.totalShards) ||
    (shard.totalShards as number) <= 0 ||
    (shard.totalShards as number) > 0xffffffff ||
    !Array.isArray(shard.ranges)
  ) {
    return false
  }

  return shard.ranges.every(
    (range) =>
      isRecord(range) &&
      Number.isInteger(range.start) &&
      Number.isInteger(range.end) &&
      (range.start as number) >= 0 &&
      (range.end as number) >= (range.start as number) &&
      (range.end as number) <= (shard.totalShards as number)
  )
}

export function containsMatchingRule(
  rules: Rule[] | undefined,
  subjectAttributes: EvaluationContext,
  logger: Logger,
  resolveFlagEvaluation?: ResolveFlagEvaluation,
  diagnostics?: EvaluationDiagnostics
): boolean {
  if (!rules?.length) {
    return true
  }
  // Pass the rules, not their JSON: a logger with debug off must not pay to serialize them.
  logger.debug(`evaluating rules`, {
    rules,
    subjectAttributes,
  })
  return rules.some((rule) => matchesRule(rule, subjectAttributes, resolveFlagEvaluation, diagnostics))
}

function selectSplitUsingSharding(
  splits: Split[],
  subjectKey: string | null | undefined,
  flagKey: string,
  logger: Logger,
  diagnostics?: EvaluationDiagnostics
): Split | null {
  if (!splits || splits.length === 0) {
    return null
  }

  for (const split of splits) {
    logger.debug(`evaluating split sharding`, {
      flagKey,
      subjectKey,
      variationKey: split.variationKey,
      shards: split.shards,
    })

    const matches = split.shards.every((shard) => {
      if (subjectKey == null) {
        throw new TargetingKeyMissingError()
      }
      const shardMatches = matchesShard(shard, subjectKey, undefined, diagnostics)
      logger.debug(`shard match result`, {
        flagKey,
        subjectKey,
        variationKey: split.variationKey,
        shard: shard,
        matches: shardMatches,
      })
      return shardMatches
    })

    if (matches) {
      logger.debug(`subject matches split`, {
        flagKey,
        subjectKey,
        variationKey: split.variationKey,
      })
      return split
    }
  }

  logger.debug(`subject matches no splits`, {
    flagKey,
    subjectKey,
  })

  return null
}
