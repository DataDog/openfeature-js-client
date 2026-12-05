import type { ErrorCode, EvaluationDetails, FlagMetadata, FlagValue, Logger } from '@openfeature/core'
import type { PrecomputedDependencyEvaluation, PrecomputedErrorFlag, PrecomputedFlag } from '../configuration'
import { createDependencyFlagKeyDecryptor } from '../configuration/dependency-key-encryption'
import type { FlagKeyObfuscation } from '../configuration/flag-key-obfuscation'
import { encodePrecomputedFlagKey } from '../configuration/flag-key-obfuscation'
import { INVALID_PRECOMPUTED_NUMBER } from '../configuration/precomputed-json'
import { isDependencyEvaluations, isPrecomputedErrorFlag, precomputedFlagIssue } from '../configuration/wire-validation'
import {
  createParentEvaluationDetailsWire,
  EXTENDED_EVALUATION_DETAILS_METADATA_KEY,
  encodeExtendedEvaluationDetails,
  rehydrateEvaluationDetails,
} from './extended-evaluation-details'
import { getOwnProperty, hasOwnKey } from './getOwnProperty'
import { createSplitFeatureMetadata, HAS_EVALUATION_FEATURES_METADATA_KEY } from './split-features'

const NOOP_LOGGER: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

export type PrecomputedDependencyEvaluationDetails = Omit<EvaluationDetails<FlagValue>, 'value'> & {
  value?: FlagValue
  /** Successful dependencies only; errors are reached-evaluation telemetry. */
  isPresentInAssignment?: boolean
}

export function bindPrecomputedDependencyEvaluations(
  metadata: FlagMetadata,
  dependencies: readonly PrecomputedDependencyEvaluation[] | undefined,
  flags: Record<string, PrecomputedFlag>,
  flagErrors?: Record<string, string>,
  logger: Logger = NOOP_LOGGER,
  identity?: {
    rootFlagKey: string
    encoding?: FlagKeyObfuscation
    allowDependencyErrors?: boolean
    flagEvaluationErrors?: Record<string, PrecomputedErrorFlag>
    invalidNumericSources?: Record<string, string>
  }
): string | undefined {
  if (!isDependencyEvaluations(dependencies, identity?.encoding)) {
    return 'Invalid precomputed dependency evaluations'
  }
  if (!dependencies?.length) return undefined
  const resolved: PrecomputedDependencyEvaluationDetails[] = []
  const decryptDependencyFlagKey = identity?.encoding
    ? createDependencyFlagKeyDecryptor(identity.rootFlagKey, identity.encoding)
    : undefined
  for (const dependency of dependencies) {
    const details = toEvaluationDetails(
      dependency,
      flags,
      identity?.encoding,
      decryptDependencyFlagKey,
      identity?.flagEvaluationErrors,
      flagErrors,
      identity?.invalidNumericSources,
      logger
    )
    if ('bindingError' in details) return details.bindingError
    if (!identity?.allowDependencyErrors && details.reason === 'ERROR') {
      return 'Successful root assignment contains a failed dependency evaluation'
    }
    resolved.push(details)
  }
  const envelope = encodeExtendedEvaluationDetails({
    version: 1,
    parentEvaluations: resolved.map((details) =>
      // Precomputed dependency errors are schema-validated output from the trusted UFC producer.
      createParentEvaluationDetailsWire(
        details.flagKey,
        details,
        details.isPresentInAssignment === true,
        details.errorMessage
      )
    ),
  })
  if (envelope !== undefined) metadata[EXTENDED_EVALUATION_DETAILS_METADATA_KEY] = envelope
  return undefined
}

export function getPrecomputedDependencyEvaluations(details: {
  flagMetadata?: FlagMetadata
}): readonly PrecomputedDependencyEvaluationDetails[] {
  if (details.flagMetadata === undefined) return []
  const evaluatedAtMs = details.flagMetadata.__dd_eval_timestamp_ms
  const observeFullEvaluationData = details.flagMetadata.__dd_observe_full_evaluation_data
  return rehydrateEvaluationDetails({
    flagKey: '',
    value: false,
    reason: 'UNKNOWN',
    flagMetadata: details.flagMetadata,
  }).parentEvaluations.map((parent) => ({
    flagKey: parent.flagKey,
    ...(parent.value === undefined ? {} : { value: parent.value }),
    ...(parent.variant === undefined ? {} : { variant: parent.variant }),
    reason: parent.reason,
    ...(parent.errorCode === undefined ? {} : { errorCode: parent.errorCode }),
    ...(parent.errorMessage === undefined ? {} : { errorMessage: parent.errorMessage }),
    ...(parent.reason === 'ERROR' ? {} : { isPresentInAssignment: parent.isPresentInAssignment }),
    flagMetadata: {
      ...(typeof evaluatedAtMs === 'number' ? { __dd_eval_timestamp_ms: evaluatedAtMs } : {}),
      ...(typeof observeFullEvaluationData === 'boolean'
        ? { __dd_observe_full_evaluation_data: observeFullEvaluationData }
        : {}),
      ...(parent.allocationKey === undefined
        ? {}
        : {
            __dd_allocation_key: parent.allocationKey,
            allocationKey: parent.allocationKey,
          }),
      ...(parent.serialId === undefined ? {} : { __dd_split_serial_id: parent.serialId }),
      ...(parent.reason === 'ERROR' ? {} : { __dd_do_log: parent.doLog, doLog: parent.doLog }),
      ...featureMetadata(parent.features),
    },
  }))
}

function featureMetadata(features: ReturnType<typeof rehydrateEvaluationDetails>['features']): FlagMetadata {
  const metadata: FlagMetadata = {}
  for (const [route, prefix] of [
    ['publicHook', '__dd_feature.'],
    ['exposureEvent', '__dd_exposure_feature.'],
    ['evaluationEvent', '__dd_evaluation_feature.'],
  ] as const) {
    const values = features?.[route]
    if (values === undefined) continue
    for (const [key, value] of Object.entries(values)) metadata[`${prefix}${key}`] = value
  }
  if (features?.evaluationEvent !== undefined) metadata.__dd_has_evaluation_features = true
  return metadata
}

function toEvaluationDetails(
  dependency: PrecomputedDependencyEvaluation,
  flags: Record<string, PrecomputedFlag>,
  encoding: FlagKeyObfuscation | undefined,
  decryptDependencyFlagKey: ((encryptedFlagKey: string) => { key: string } | { error: string }) | undefined,
  flagEvaluationErrors: Record<string, PrecomputedErrorFlag> | undefined,
  flagErrors: Record<string, string> | undefined,
  invalidNumericSources: Record<string, string> | undefined,
  logger: Logger
): PrecomputedDependencyEvaluationDetails | { bindingError: string } {
  const decrypted = decryptDependencyFlagKey
    ? decryptDependencyFlagKey(dependency.flagKey)
    : { key: dependency.flagKey }
  if ('error' in decrypted) {
    return { bindingError: decrypted.error }
  }
  const lookup = encoding ? encodePrecomputedFlagKey(decrypted.key, encoding) : { key: decrypted.key }
  if ('error' in lookup) {
    return { bindingError: lookup.error }
  }
  const flag = getOwnProperty(flags, lookup.key)
  const evaluationError = flagEvaluationErrors ? getOwnProperty(flagEvaluationErrors, lookup.key) : undefined
  const hasFlag = hasOwnKey(flags, lookup.key)
  const hasEvaluationError = flagEvaluationErrors ? hasOwnKey(flagEvaluationErrors, lookup.key) : false
  if (hasFlag && hasEvaluationError) {
    return { bindingError: 'A precomputed flag cannot have both an assignment and an evaluation error' }
  }
  if (hasEvaluationError && !isPrecomputedErrorFlag(evaluationError, encoding)) {
    return { bindingError: 'Invalid precomputed flag evaluation error' }
  }
  if (isDependencyError(dependency)) {
    return {
      flagKey: decrypted.key,
      reason: 'ERROR',
      errorCode: dependency.errorCode as ErrorCode,
      ...(dependency.errorMessage === undefined ? {} : { errorMessage: dependency.errorMessage }),
      flagMetadata: {},
    }
  }
  const flagError = flagErrors ? getOwnProperty(flagErrors, lookup.key) : undefined
  if (flag && invalidNumericSources !== undefined && hasOwnKey(invalidNumericSources, lookup.key)) {
    return { bindingError: INVALID_PRECOMPUTED_NUMBER }
  }
  const hasFlagError = flagErrors ? hasOwnKey(flagErrors, lookup.key) : false
  if (hasFlagError || hasEvaluationError || !flag || precomputedFlagIssue(flag, encoding) !== undefined) {
    return {
      bindingError: hasFlagError
        ? typeof flagError === 'string' && flagError.length > 0
          ? flagError
          : 'Invalid precomputed flag configuration'
        : 'Successful dependency evaluation is missing its top-level assignment',
    }
  }
  const { entries: featureEntries, hasEvaluationFeatures } = createSplitFeatureMetadata(flag.features, logger)
  return {
    flagKey: decrypted.key,
    value: flag.variationValue,
    variant: flag.variationKey,
    reason: flag.reason,
    isPresentInAssignment: dependency.isPresentInAssignment,
    flagMetadata: {
      __dd_allocation_key: flag.allocationKey,
      __dd_do_log: flag.doLog,
      allocationKey: flag.allocationKey,
      doLog: flag.doLog,
      variationType: flag.variationType,
      ...(typeof flag.serialId === 'number' ? { __dd_split_serial_id: flag.serialId } : {}),
      ...featureEntries,
      ...(hasEvaluationFeatures ? { [HAS_EVALUATION_FEATURES_METADATA_KEY]: true } : {}),
    },
  }
}

function isDependencyError(
  dependency: PrecomputedDependencyEvaluation
): dependency is Extract<PrecomputedDependencyEvaluation, { reason: 'ERROR' }> {
  return 'reason' in dependency && dependency.reason === 'ERROR' && typeof dependency.errorCode === 'string'
}
