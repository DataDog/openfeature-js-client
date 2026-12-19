import type {
  ErrorCode,
  EvaluationContext,
  EvaluationContextValue,
  FlagValue,
  FlagValueType,
  Logger,
  ResolutionDetails,
  ResolutionReason,
} from '@openfeature/core'
import type { FlagTypeToValue, PrecomputedFlag, PrecomputedFlagMetadata } from '../configuration'
import type {
  Allocation,
  Condition,
  Feature,
  Flag,
  Split,
  VariationType,
  Version,
} from '../configuration/generated/ufc_pb'
import { isRepresentableNumber } from '../configuration/numeric-value'
import type { PreparedRulesResponse } from '../configuration/prepared-rules-response'
import { type TimeStamp, timeStampNow } from '../time'
import { compareBytes, encodeUtf8 } from '../utf8'
import { coerceToNumber, coerceToString, compileRegex } from './condition-helpers'
import { type EvaluationDiagnostics, traceEvaluation } from './diagnostics'
import { DependencyGraphError, FlagConfigurationError, InvalidContextError, TargetingKeyMissingError } from './errors'
import { createEvaluationTimestampMetadata } from './evaluationMetadata'
import { type ExperimentationOptOutPolicy, excludesExperimentAt, needsActivation } from './experimentation-opt-out'
import { getOwnProperty } from './getOwnProperty'
import { MIN_INDEXED_LIST_LENGTH } from './membership-index'
import type { DependencyExposureTransaction } from './rules'
import { compareVersions, isParsedVersion, parseVersion } from './semver'
import { sha256 } from './sha256'
import { MD5Sharder } from './sharders'
import { createSplitFeatureMetadata, HAS_EVALUATION_FEATURES_METADATA_KEY } from './split-features'
import {
  UFC_NUMERIC_COMPARATOR,
  UFC_REASON,
  UFC_SHA256_STRING_COMPARATOR,
  UFC_STRING_COMPARATOR,
  UFC_VARIATION_TYPE,
  UFC_VERSION_COMPARATOR,
} from './ufc-enums'

const SUPPORTED_FEATURE_LEVEL = 0
const MAX_UINT32 = 0xffffffff

export type ResolveProtobufFlagEvaluation = ((flagKey: string) => string | undefined) & DependencyExposureTransaction

type ConditionOutcome = {
  matches: boolean
  dependencyKeys: readonly string[]
}

export function evaluateProtobufConfiguration<T extends FlagValueType>(
  configuration: PreparedRulesResponse,
  type: T,
  flagKey: string,
  defaultValue: FlagTypeToValue<T>,
  context: EvaluationContext,
  logger: Logger,
  evaluationTimestampMs: TimeStamp = timeStampNow(),
  excludeExperiments: ExperimentationOptOutPolicy | boolean = false,
  resolveFlagEvaluation?: ResolveProtobufFlagEvaluation,
  diagnostics?: EvaluationDiagnostics
): ResolutionDetails<FlagTypeToValue<T>> {
  const result = resolveProtobufAssignment(
    configuration,
    flagKey,
    context,
    logger,
    evaluationTimestampMs,
    excludeExperiments,
    type,
    resolveFlagEvaluation,
    diagnostics
  )
  if (result.kind !== 'assignment') {
    return {
      value: defaultValue,
      reason: result.kind === 'error' ? 'ERROR' : 'DEFAULT',
      ...(result.kind === 'error'
        ? {
            errorCode: result.errorCode,
            ...(result.errorMessage === undefined ? {} : { errorMessage: result.errorMessage }),
          }
        : {}),
      flagMetadata: createEvaluationTimestampMetadata(evaluationTimestampMs),
    }
  }
  const { assignment } = result
  const { entries: featureEntries, hasEvaluationFeatures } = createSplitFeatureMetadata(assignment.features, logger)
  return {
    value: assignment.variationValue as FlagTypeToValue<T>,
    reason: assignment.reason,
    variant: assignment.variationKey,
    flagMetadata: {
      ...createEvaluationTimestampMetadata(evaluationTimestampMs),
      __dd_allocation_key: assignment.allocationKey,
      __dd_do_log: assignment.doLog,
      __dd_split_serial_id: assignment.serialId,
      ...featureEntries,
      ...(hasEvaluationFeatures ? { [HAS_EVALUATION_FEATURES_METADATA_KEY]: true } : {}),
      allocationKey: assignment.allocationKey,
      variationType: assignment.variationType,
      doLog: assignment.doLog,
    } as PrecomputedFlagMetadata,
  }
}

type RulesAssignmentResult =
  | { kind: 'assignment'; assignment: PrecomputedFlag }
  | { kind: 'unassigned' }
  | { kind: 'error'; errorCode: ErrorCode; errorMessage?: string }

/** Resolve an assignment without substituting an application's code default. */
export function resolveProtobufAssignment(
  configuration: PreparedRulesResponse,
  flagKey: string,
  context: EvaluationContext,
  logger: Logger,
  evaluationTimestampMs: TimeStamp,
  excludeExperiments: ExperimentationOptOutPolicy | boolean = false,
  expectedType?: FlagValueType,
  resolveFlagEvaluation?: ResolveProtobufFlagEvaluation,
  diagnostics?: EvaluationDiagnostics
): RulesAssignmentResult {
  const { targetingKey } = context
  const flag = getOwnProperty(configuration.flags, flagKey)
  if (!flag) {
    logger.debug('returning default value because flag is not found', { flagKey, targetingKey })
    return {
      kind: 'error',
      errorCode: 'FLAG_NOT_FOUND' as ErrorCode,
    }
  }

  try {
    if (flag.minimumFeatureLevel > SUPPORTED_FEATURE_LEVEL) {
      throw new FlagConfigurationError('Flag requires an unsupported feature level')
    }
    const flagValueType = protobufVariationTypeToFlagValueType(flag.variationType)
    if (expectedType !== undefined && expectedType !== flagValueType) {
      logger.debug('variant value type mismatch, returning default value', {
        flagKey,
        targetingKey,
        expectedType,
        variantType: flag.variationType,
      })
      return {
        kind: 'error',
        errorCode: 'TYPE_MISMATCH' as ErrorCode,
      }
    }

    const prepared = configuration.randomizationActivations.get(flag)
    if (!prepared || (!prepared.valid && needsActivation(excludeExperiments))) {
      throw new FlagConfigurationError('Invalid randomization activation timestamp')
    }
    const conditionResults = new Map<number, ConditionOutcome>()
    for (const { allocation, activation } of prepared.allocations) {
      if (excludesExperimentAt(excludeExperiments, allocation.logExposureEvent, activation)) {
        traceEvaluation(diagnostics, 'allocation excluded by experimentation policy', () => ({
          allocationKey: allocation.key,
          excludeExperiments,
          activation,
        }))
        continue
      }
      const exposureCheckpoint = resolveFlagEvaluation?.checkpoint?.()
      if (
        !matchesCondition(
          allocation.targetingConditionIndex,
          configuration,
          context,
          conditionResults,
          resolveFlagEvaluation,
          diagnostics
        )
      ) {
        resolveFlagEvaluation?.rollback?.(exposureCheckpoint)
        continue
      }
      const partitionKey = createPartitionKey(allocation, configuration, context, evaluationTimestampMs, diagnostics)
      const split = allocation.splits.find((candidate) => {
        const matched = matchesSplit(candidate, allocation, partitionKey)
        traceEvaluation(diagnostics, 'split evaluated', () => ({
          allocationKey: allocation.key,
          candidate,
          partitionKey: partitionKey.values,
          matched,
          evaluationTimestampMs,
        }))
        return matched
      })
      if (!split) {
        resolveFlagEvaluation?.rollback?.(exposureCheckpoint)
        continue
      }

      const variation = atIndex(flag.variations, split.variationIndex, 'split variation')
      const variationKey = atIndex(configuration.strings, variation.keyStringIndex, 'variation key')
      const value = variationValue(flag, variation.value, configuration)
      logger.debug('evaluated a flag', { flagKey, targetingKey, assignment: value })
      return {
        kind: 'assignment',
        assignment: {
          variationValue: value,
          variationKey,
          reason: resolutionReason(split),
          allocationKey: allocation.key,
          variationType: flagValueType,
          doLog: allocation.logExposureEvent,
          ...(split.serialId === undefined ? {} : { serialId: split.serialId }),
          ...(split.features.length === 0 ? {} : { features: splitFeaturesMetadataInput(split.features) }),
        },
      }
    }
  } catch (error) {
    if (error instanceof DependencyGraphError) throw error
    if (error instanceof NumericValueConversionError) {
      return { kind: 'error', errorCode: 'TYPE_MISMATCH' as ErrorCode, errorMessage: error.message }
    }
    if (error instanceof FlagConfigurationError) {
      logger.error('returning default value because flag configuration is invalid', {
        flagKey,
        targetingKey,
        error: error.message,
      })
      return {
        kind: 'error',
        errorCode: 'PARSE_ERROR' as ErrorCode,
        errorMessage: error.message,
      }
    }
    if (error instanceof TargetingKeyMissingError) {
      return {
        kind: 'error',
        errorCode: 'TARGETING_KEY_MISSING' as ErrorCode,
        errorMessage: error.message,
      }
    }
    if (error instanceof InvalidContextError) {
      return {
        kind: 'error',
        errorCode: 'INVALID_CONTEXT' as ErrorCode,
      }
    }
    logger.error('Error evaluating flag', { error })
    return {
      kind: 'error',
      errorCode: 'GENERAL' as ErrorCode,
    }
  }

  logger.debug('returning default assignment because no allocation matched', { flagKey, targetingKey })
  return { kind: 'unassigned' }
}

function matchesCondition(
  index: number | undefined,
  configuration: PreparedRulesResponse,
  attributes: EvaluationContext,
  results: Map<number, ConditionOutcome>,
  resolveFlagEvaluation: ResolveProtobufFlagEvaluation | undefined,
  diagnostics?: EvaluationDiagnostics
): boolean {
  return conditionOutcome(index, configuration, attributes, results, resolveFlagEvaluation, diagnostics).matches
}

function conditionOutcome(
  index: number | undefined,
  configuration: PreparedRulesResponse,
  attributes: EvaluationContext,
  results: Map<number, ConditionOutcome>,
  resolveFlagEvaluation: ResolveProtobufFlagEvaluation | undefined,
  diagnostics?: EvaluationDiagnostics
): ConditionOutcome {
  if (index === undefined) return { matches: true, dependencyKeys: [] }
  const retainDependencyKeys = resolveFlagEvaluation?.checkpoint !== undefined
  const cached = results.get(index)
  if (cached !== undefined) {
    if (retainDependencyKeys) {
      for (const dependencyKey of cached.dependencyKeys) {
        resolveFlagEvaluation(dependencyKey)
      }
    }
    return cached
  }
  const exposureCheckpoint = resolveFlagEvaluation?.checkpoint?.()
  const condition = atIndex(configuration.conditions, index, 'condition')
  let outcome: ConditionOutcome
  if (condition.kind.case === 'all') {
    outcome = { matches: true, dependencyKeys: [] }
    for (const child of condition.kind.value.conditionIndexes) {
      if (child >= index) throw new FlagConfigurationError('Condition must only reference preceding conditions')
      const childOutcome = conditionOutcome(
        child,
        configuration,
        attributes,
        results,
        resolveFlagEvaluation,
        diagnostics
      )
      if (!childOutcome.matches) {
        outcome = { matches: false, dependencyKeys: [] }
        break
      }
      if (retainDependencyKeys) {
        outcome = {
          matches: true,
          dependencyKeys: mergeDependencyKeys(outcome.dependencyKeys, childOutcome.dependencyKeys),
        }
      }
    }
  } else if (condition.kind.case === 'any') {
    outcome = { matches: false, dependencyKeys: [] }
    for (const child of condition.kind.value.conditionIndexes) {
      if (child >= index) throw new FlagConfigurationError('Condition must only reference preceding conditions')
      const childOutcome = conditionOutcome(
        child,
        configuration,
        attributes,
        results,
        resolveFlagEvaluation,
        diagnostics
      )
      if (childOutcome.matches) {
        outcome = childOutcome
        break
      }
    }
  } else {
    const matches = matchesLeafCondition(condition, configuration, attributes, resolveFlagEvaluation, diagnostics)
    outcome = {
      matches,
      dependencyKeys:
        retainDependencyKeys && matches && condition.kind.case === 'flagEvaluationStringMembership'
          ? [atIndex(configuration.strings, condition.kind.value.flagKeyStringIndex, 'flag key')]
          : [],
    }
  }
  if (!outcome.matches) {
    // A false condition node is a provenance barrier. This discards dependency
    // exposures from a failed ALL and from each failed branch visited by ANY.
    resolveFlagEvaluation?.rollback?.(exposureCheckpoint)
  }
  traceEvaluation(diagnostics, 'condition evaluated', () => ({ index, condition, matched: outcome.matches }))
  results.set(index, outcome)
  return outcome
}

function mergeDependencyKeys(left: readonly string[], right: readonly string[]): readonly string[] {
  if (right.length === 0) return left
  if (left.length === 0) return right
  const merged = [...left]
  const seen = new Set(left)
  for (const key of right) {
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(key)
    }
  }
  return merged
}

function matchesLeafCondition(
  condition: Condition,
  configuration: PreparedRulesResponse,
  context: EvaluationContext,
  resolveFlagEvaluation: ResolveProtobufFlagEvaluation | undefined,
  diagnostics?: EvaluationDiagnostics
): boolean {
  const kind = condition.kind
  if (kind.case === undefined || kind.case === 'all' || kind.case === 'any') {
    throw new FlagConfigurationError('Unsupported condition')
  }
  if (kind.case === 'flagEvaluationStringMembership') {
    if (resolveFlagEvaluation === undefined) throw new FlagConfigurationError('Flag evaluation is not supported')
    const flagKey = atIndex(configuration.strings, kind.value.flagKeyStringIndex, 'flag key')
    if (flagKey.length === 0) throw new FlagConfigurationError('Flag evaluation key must not be empty')
    const variantKey = resolveFlagEvaluation(flagKey)
    if (variantKey === undefined) return false
    const included = containsInternedString(kind.value.variantKeyStringIndexes, variantKey, configuration.strings)
    return kind.value.negate ? !included : included
  }
  const attribute = atIndex(configuration.attributes, kind.value.attributeIndex, 'condition attribute')
  const value = attributeValue(attribute, configuration, context)
  traceEvaluation(diagnostics, 'condition operand', () => ({ condition, value, attribute }))
  if (kind.case === 'attributePresence') return kind.value.expectNull ? value == null : value != null
  if (value == null) return false

  if (kind.case === 'numeric') {
    const expected = kind.value.comparand
    if (Number.isNaN(expected)) throw new FlagConfigurationError('Invalid numeric comparator')
    const actual = coerceToNumber(value)
    traceEvaluation(diagnostics, 'numeric condition coercion', () => ({ rawValue: value, actual, expected }))
    if (actual === undefined) return false
    const comparator = kind.value.comparator as number
    if (comparator === UFC_NUMERIC_COMPARATOR.LESS_THAN) return actual < expected
    if (comparator === UFC_NUMERIC_COMPARATOR.LESS_THAN_OR_EQUAL) return actual <= expected
    if (comparator === UFC_NUMERIC_COMPARATOR.GREATER_THAN) return actual > expected
    if (comparator === UFC_NUMERIC_COMPARATOR.GREATER_THAN_OR_EQUAL) return actual >= expected
    throw new FlagConfigurationError('Unsupported numeric comparator')
  }
  if (kind.case === 'regex') {
    const attributeValue = coerceToString(value)
    if (attributeValue === undefined) return false
    const matches = compiledRegexAt(configuration, kind.value.regexIndex).test(attributeValue) // dd-iac-scan ignore-line
    return kind.value.negate ? !matches : matches
  }
  if (kind.case === 'stringMembership') {
    const attributeValue = coerceToString(value)
    if (attributeValue === undefined) return false
    const included = containsInternedString(kind.value.stringIndexes, attributeValue, configuration.strings)
    return kind.value.negate ? !included : included
  }
  if (kind.case === 'sha256Membership') {
    const attributeValue = coerceToString(value)
    if (attributeValue === undefined) return false
    const included = containsBytes(kind.value.sha256, saltedSha256(kind.value.salt, encodeUtf8(attributeValue)))
    return kind.value.negate ? !included : included
  }
  if (kind.case === 'version') {
    const expected = versionAt(configuration.versions, kind.value.versionIndex)
    if (typeof value !== 'string') return false
    const actual = parseVersion(value)
    if (!actual) return false
    const comparison = compareVersions(actual, expected)
    const comparator = kind.value.comparator as number
    if (comparator === UFC_VERSION_COMPARATOR.EQUAL) return comparison === 0
    if (comparator === UFC_VERSION_COMPARATOR.NOT_EQUAL) return comparison !== 0
    if (comparator === UFC_VERSION_COMPARATOR.LESS_THAN) return comparison < 0
    if (comparator === UFC_VERSION_COMPARATOR.LESS_THAN_OR_EQUAL) return comparison <= 0
    if (comparator === UFC_VERSION_COMPARATOR.GREATER_THAN) return comparison > 0
    if (comparator === UFC_VERSION_COMPARATOR.GREATER_THAN_OR_EQUAL) return comparison >= 0
    throw new FlagConfigurationError('Unsupported version comparator')
  }
  if (kind.case === 'stringComparison') {
    const attributeValue = coerceToString(value)
    if (attributeValue === undefined) return false
    const expected = atIndex(configuration.strings, kind.value.stringIndex, 'condition string')
    const comparator = kind.value.comparator as number
    let matches: boolean
    if (comparator === UFC_STRING_COMPARATOR.STARTS_WITH) matches = attributeValue.startsWith(expected)
    else if (comparator === UFC_STRING_COMPARATOR.ENDS_WITH) matches = attributeValue.endsWith(expected)
    else if (comparator === UFC_STRING_COMPARATOR.CONTAINS) matches = attributeValue.includes(expected)
    else throw new FlagConfigurationError('Unsupported string comparator')
    return kind.value.negate ? !matches : matches
  }
  if (kind.case === 'sha256StringComparison') {
    const attributeValue = coerceToString(value)
    if (attributeValue === undefined) return false
    const encoded = encodeUtf8(attributeValue)
    const extracted = extractUtf8Bytes(encoded, kind.value.length, kind.value.comparator)
    const matches =
      extracted !== undefined && compareBytes(saltedSha256(kind.value.salt, extracted), kind.value.sha256) === 0
    return kind.value.negate ? !matches : matches
  }
  throw new FlagConfigurationError('Unsupported condition')
}

function versionAt(versions: Version[], index: number): Version {
  const version = atIndex(versions, index, 'version')
  if (!isParsedVersion(version)) throw new FlagConfigurationError('Invalid version comparator')
  return version
}

function saltedSha256(salt: Uint8Array, value: Uint8Array): Uint8Array {
  const input = new Uint8Array(salt.length + value.length)
  input.set(salt)
  input.set(value, salt.length)
  return sha256(input)
}

function extractUtf8Bytes(value: Uint8Array, length: number, comparator: number): Uint8Array | undefined {
  let start: number
  if (comparator === UFC_SHA256_STRING_COMPARATOR.STARTS_WITH) start = 0
  else if (comparator === UFC_SHA256_STRING_COMPARATOR.ENDS_WITH) start = value.length - length
  else throw new FlagConfigurationError('Unsupported SHA-256 string comparator')
  if (length > value.length) return undefined
  const end = start + length
  if (!isUtf8Boundary(value, start) || !isUtf8Boundary(value, end)) return undefined
  return value.subarray(start, end)
}

function isUtf8Boundary(value: Uint8Array, index: number): boolean {
  return index === 0 || index === value.length || (value[index] & 0xc0) !== 0x80
}

function compiledRegexAt(configuration: PreparedRulesResponse, index: number): RegExp {
  const cache = configuration.evaluationRegexCache
  const cached = cache.get(index)
  if (cached === null) throw new FlagConfigurationError('Invalid regular expression')
  if (cached) return cached

  const pattern = atIndex(configuration.regexes, index, 'regex')
  try {
    const regex = compileRegex(pattern)
    cache.set(index, regex)
    return regex
  } catch {
    cache.set(index, null)
    throw new FlagConfigurationError('Invalid regular expression')
  }
}

type PartitionKey = {
  values: Array<number | undefined>
  valueAt: (index: number) => number
}

function createPartitionKey(
  allocation: Allocation,
  configuration: PreparedRulesResponse,
  context: EvaluationContext,
  evaluationTimestampMs: TimeStamp,
  diagnostics?: EvaluationDiagnostics
): PartitionKey {
  const values: Array<number | undefined> = new Array(allocation.partitionKey.length).fill(undefined)
  return {
    values,
    valueAt(index) {
      const cached = values[index]
      if (cached !== undefined) return cached
      const partition = atIndex(allocation.partitionKey, index, 'partition key')
      let coordinate: number
      if (partition.kind.case === 'time') {
        coordinate = evaluationTimestampMs
      } else if (partition.kind.case === 'shardMd5') {
        const attribute = atIndex(configuration.attributes, partition.kind.value.attributeIndex, 'partition attribute')
        const value = attributeValue(attribute, configuration, context)
        if (value == null) {
          if (attribute.kind.case === 'targetingKey') throw new TargetingKeyMissingError()
          throw new InvalidContextError()
        }
        const upperBound = positiveShardCount(partition.kind.value.totalShards)
        const partitionValue = coerceToString(value)
        if (partitionValue === undefined) throw new InvalidContextError()
        const salt = partition.kind.value.salt
        coordinate = new MD5Sharder().getShard(`${salt}${partitionValue}`, upperBound)
        traceEvaluation(diagnostics, 'bucket evaluated', () => ({
          rawValue: value,
          partitionValue,
          salt,
          totalShards: upperBound,
          bucket: coordinate,
        }))
      } else {
        throw new FlagConfigurationError('Unsupported partition key')
      }
      values[index] = coordinate
      return coordinate
    },
  }
}

function unsigned32(value: bigint, description: string): number {
  if (value < 0 || value > MAX_UINT32) {
    throw new FlagConfigurationError(`${description} must fit in an unsigned 32-bit integer`)
  }
  return Number(value)
}

function positiveShardCount(value: bigint): number {
  const count = unsigned32(value, 'Total shards')
  if (count === 0) throw new FlagConfigurationError('Total shards must be positive')
  return count
}

function attributeValue(
  attribute: PreparedRulesResponse['attributes'][number],
  configuration: PreparedRulesResponse,
  context: EvaluationContext
): EvaluationContextValue | undefined {
  if (attribute.kind.case === 'targetingKey') return context.targetingKey
  if (attribute.kind.case !== 'attributePath') throw new FlagConfigurationError('Unsupported attribute reference')

  const { segments } = attribute.kind.value
  if (segments.length === 0 || segments[0].kind.case !== 'objectKeyStringIndex') {
    throw new FlagConfigurationError('Invalid attribute path')
  }

  let value: unknown = context
  for (const segment of segments) {
    if (segment.kind.case === 'objectKeyStringIndex') {
      if (!isContextObject(value)) return undefined
      const key = atIndex(configuration.strings, segment.kind.value, 'attribute path')
      value = getOwnProperty(value, key)
    } else if (segment.kind.case === 'arrayIndex') {
      if (!Array.isArray(value)) return undefined
      value = Object.prototype.hasOwnProperty.call(value, segment.kind.value) ? value[segment.kind.value] : undefined
    } else {
      throw new FlagConfigurationError('Invalid attribute path')
    }
  }
  return value as EvaluationContextValue | undefined
}

function isContextObject(value: unknown): value is Record<string, EvaluationContextValue | undefined> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

function matchesSplit(split: Split, allocation: Allocation, partitionKey: PartitionKey): boolean {
  if (split.ranges.length !== allocation.partitionKey.length) {
    throw new FlagConfigurationError('Invalid split')
  }
  for (let index = 0; index < split.ranges.length; index++) {
    const range = atIndex(split.ranges, index, 'partition range')
    const partition = atIndex(allocation.partitionKey, index, 'partition key')
    if (partition.kind.case === 'shardMd5') {
      positiveShardCount(partition.kind.value.totalShards)
      if (range.from !== undefined) unsigned32(range.from, 'Shard range start')
      if (range.to !== undefined) unsigned32(range.to, 'Shard range end')
      // An unconstrained dimension does not read an attribute or require a subject key.
      if (range.from === undefined && range.to === undefined) continue
    }
    const value = partitionKey.valueAt(index)
    if ((range.from !== undefined && value < range.from) || (range.to !== undefined && value >= range.to)) {
      return false
    }
  }
  return true
}

function variationValue(
  flag: Flag,
  value: Flag['variations'][number]['value'],
  configuration: PreparedRulesResponse
): FlagValue {
  const expectedCase = variationValueCase(flag.variationType)
  if (value.case !== expectedCase) {
    throw new FlagConfigurationError('Variation value does not match flag variation type')
  }
  if (value.case === 'stringValueIndex') {
    return atIndex(configuration.strings, value.value, 'string variation value')
  }
  if (value.case === 'integerValue') return integerVariationValue(value.value)
  if (value.case === 'numericValue') {
    if (!Number.isFinite(value.value)) throw new FlagConfigurationError('Numeric variation value is not finite')
    return value.value
  }
  if (value.case === 'booleanValue') return value.value
  if (value.case === 'jsonStringIndex') return jsonValueAt(configuration, value.value)
  throw new FlagConfigurationError('Variation value is missing')
}

function splitFeaturesMetadataInput(
  features: Feature[]
): Array<{ key: string; value: string | number | boolean; destinations: string[] }> {
  const result: Array<{ key: string; value: string | number | boolean; destinations: string[] }> = []
  for (const feature of features) {
    if (feature.value.case === undefined) continue
    result.push({ key: feature.key, value: feature.value.value, destinations: feature.destinations })
  }
  return result
}

function resolutionReason(split: Split): ResolutionReason {
  const reason = split.reason as number
  if (reason === UFC_REASON.TARGETING_MATCH) return 'TARGETING_MATCH'
  if (reason === UFC_REASON.SPLIT) return 'SPLIT'
  if (reason === UFC_REASON.STATIC) return 'STATIC'
  if (reason === UFC_REASON.DEFAULT) return 'DEFAULT'
  return 'UNKNOWN'
}

export function protobufVariationTypeToFlagValueType(variationType: VariationType): FlagValueType {
  const ufcVariationType = variationType as number
  if (ufcVariationType === UFC_VARIATION_TYPE.BOOLEAN) return 'boolean'
  if (ufcVariationType === UFC_VARIATION_TYPE.STRING) return 'string'
  if (ufcVariationType === UFC_VARIATION_TYPE.INTEGER || ufcVariationType === UFC_VARIATION_TYPE.NUMERIC)
    return 'number'
  if (ufcVariationType === UFC_VARIATION_TYPE.JSON) return 'object'
  throw new FlagConfigurationError('Unsupported variation type')
}

function variationValueCase(
  variationType: VariationType
): 'stringValueIndex' | 'integerValue' | 'numericValue' | 'booleanValue' | 'jsonStringIndex' {
  const ufcVariationType = variationType as number
  if (ufcVariationType === UFC_VARIATION_TYPE.STRING) return 'stringValueIndex'
  if (ufcVariationType === UFC_VARIATION_TYPE.INTEGER) return 'integerValue'
  if (ufcVariationType === UFC_VARIATION_TYPE.NUMERIC) return 'numericValue'
  if (ufcVariationType === UFC_VARIATION_TYPE.BOOLEAN) return 'booleanValue'
  if (ufcVariationType === UFC_VARIATION_TYPE.JSON) return 'jsonStringIndex'
  throw new FlagConfigurationError('Unsupported variation type')
}

type InternedStringIndex = {
  /** The string table the members were read from. */
  strings: string[]
  /** The strings before the first invalid index: the only ones the scan can reach. */
  members: ReadonlySet<string>
  /** The first invalid string index. The scan throws there unless an earlier element matches. */
  invalidIndex: number | undefined
}

// Decoded configurations are not mutated after decoding, so the index list's identity is the
// key. The index also records its string table, and a list read through another table is
// indexed again.
const internedStringIndexes = new WeakMap<number[], InternedStringIndex>()
const sha256Indexes = new WeakMap<Uint8Array[], ReadonlySet<string>>()
const SHA256_DIGEST_LENGTH = 32

function containsInternedString(indexes: number[], value: string, strings: string[]): boolean {
  if (indexes.length < MIN_INDEXED_LIST_LENGTH) {
    return indexes.some((index) => atIndex(strings, index, 'condition string') === value)
  }
  let index = internedStringIndexes.get(indexes)
  if (index?.strings !== strings) {
    const members = new Set<string>()
    let invalidIndex: number | undefined
    for (let position = 0; position < indexes.length; position++) {
      // Skip holes, as the scan's Array.some does.
      if (!(position in indexes)) continue
      const stringIndex = indexes[position]
      const member = strings[stringIndex]
      if (member === undefined) {
        invalidIndex = stringIndex
        break
      }
      members.add(member)
    }
    index = { strings, members, invalidIndex }
    internedStringIndexes.set(indexes, index)
  }
  if (index.members.has(value)) return true
  // Throw the scan's error at the element where the scan throws.
  if (index.invalidIndex !== undefined) atIndex(strings, index.invalidIndex, 'condition string')
  return false
}

class NumericValueConversionError extends Error {}

function integerVariationValue(value: bigint): number {
  if (!isRepresentableNumber(String(value))) {
    throw new NumericValueConversionError(
      'Integer variation value cannot be represented exactly as a JavaScript number'
    )
  }
  return Number(value)
}

function atIndex<T>(items: T[], index: number, description: string): T {
  const value = items[index]
  if (value === undefined) throw new FlagConfigurationError(`Invalid ${description} index`)
  return value
}

function jsonValueAt(configuration: PreparedRulesResponse, index: number): FlagValue {
  const cache = configuration.evaluationJsonCache
  const cached = cache.get(index)
  if (cached && !cached.valid) throw new FlagConfigurationError('JSON variation value is invalid')
  if (cached) return cached.value

  const serialized = atIndex(configuration.jsonStrings, index, 'JSON variation value')
  try {
    const parsed = JSON.parse(serialized) as FlagValue
    if (typeof parsed === 'number' && !Number.isFinite(parsed)) throw new Error()
    cache.set(index, { valid: true, value: parsed })
    return parsed
  } catch {
    cache.set(index, { valid: false })
    throw new FlagConfigurationError('JSON variation value is invalid')
  }
}

function containsBytes(values: Uint8Array[], value: Uint8Array): boolean {
  if (values.length < MIN_INDEXED_LIST_LENGTH) {
    return values.some((candidate) => compareBytes(candidate, value) === 0)
  }
  let index = sha256Indexes.get(values)
  if (!index) {
    // Only a 32-byte entry can equal a digest, so other entries are not keyed.
    index = new Set(values.filter((candidate) => candidate.length === SHA256_DIGEST_LENGTH).map(bytesKey))
    sha256Indexes.set(values, index)
  }
  return index.has(bytesKey(value))
}

/** One UTF-16 code unit per byte: equal keys mean equal length and equal bytes, as compareBytes. */
function bytesKey(bytes: Uint8Array): string {
  let key = ''
  for (let index = 0; index < bytes.length; index++) key += String.fromCharCode(bytes[index])
  return key
}
