import type { ErrorCode, EvaluationContext, FlagValueType, Logger, ResolutionDetails } from '@openfeature/core'
import {
  configMatchesContext,
  type FlagsConfiguration,
  type FlagTypeToValue,
  type PrecomputedConfiguration,
  type PrecomputedFlagMetadata,
} from '../configuration'
import {
  encodePrecomputedFlagKey,
  type FlagKeyObfuscation,
  readFlagKeyObfuscation,
} from '../configuration/flag-key-obfuscation'
import { INVALID_PRECOMPUTED_NUMBER } from '../configuration/precomputed-json'
import { isPrecomputedErrorFlag } from '../configuration/wire-validation'
import { timeStampNow } from '../time'
import { type EvaluationDiagnostics, traceEvaluation } from './diagnostics'
import { precomputedEnvironmentIdentity, withEnvironmentIdentity } from './environment-identity'
import { createEvaluationMetadata } from './evaluationMetadata'
import {
  acknowledgesExperimentationOptOut,
  type ExperimentationOptOutOption,
  experimentationOptOutPolicy,
  INVALID_EXPERIMENTATION_OPT_OUT,
} from './experimentation-opt-out'
import { getOwnProperty, hasOwnKey } from './getOwnProperty'
import { bindPrecomputedDependencyEvaluations, getPrecomputedDependencyEvaluations } from './precomputed-dependencies'
import { createSplitFeatureMetadata, HAS_EVALUATION_FEATURES_METADATA_KEY } from './split-features'

const NOOP_LOGGER: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

export function evaluatePrecomputedConfiguration<T extends FlagValueType>(
  flagsConfiguration: FlagsConfiguration | undefined,
  type: T,
  flagKey: string,
  defaultValue: FlagTypeToValue<T>,
  context: EvaluationContext,
  experimentationOptOutMode: ExperimentationOptOutOption = false,
  logger: Logger = NOOP_LOGGER,
  diagnostics?: EvaluationDiagnostics
): ResolutionDetails<FlagTypeToValue<T>> {
  const environmentIdentity = precomputedEnvironmentIdentity(flagsConfiguration?.precomputed?.response)
  const withIdentity = (details: ResolutionDetails<FlagTypeToValue<T>>) =>
    withEnvironmentIdentity(details, environmentIdentity)
  const optedOut = experimentationOptOutPolicy(context, experimentationOptOutMode)
  if (optedOut === undefined) {
    return withIdentity({
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'INVALID_CONTEXT' as ErrorCode,
      flagMetadata: createEvaluationMetadata(timeStampNow(), false),
      errorMessage: INVALID_EXPERIMENTATION_OPT_OUT,
    })
  }
  if (
    (optedOut && !flagsConfiguration?.precomputed?.context) ||
    !acknowledgesExperimentationOptOut(flagsConfiguration, optedOut)
  ) {
    return withIdentity({
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'INVALID_CONTEXT' as ErrorCode,
      flagMetadata: createEvaluationMetadata(timeStampNow(), false),
      errorMessage:
        'Precomputed configuration must match the subject and acknowledge the requested experimentation opt-out policy',
    })
  }
  const selection = selectPrecomputedFlagsConfiguration(flagsConfiguration, context)
  // Capture the selected configuration's consent before evaluating the flag.
  // No usable configuration (including a context mismatch) defaults to protected mode.
  const metadata = createEvaluationMetadata(
    timeStampNow(),
    selection.kind === 'precomputed' && selection.configuration.response.data.attributes.observeFullEvaluationData
  )
  if (selection.kind === 'precomputed') {
    const details = evaluatePrecomputedFlag(
      selection.configuration,
      type,
      flagKey,
      defaultValue,
      selection.encoding,
      logger,
      diagnostics
    )
    const flagMetadata = details.flagMetadata ?? {}
    Object.assign(flagMetadata, metadata)
    for (const dependency of getPrecomputedDependencyEvaluations(details)) {
      Object.assign(dependency.flagMetadata, metadata)
      withEnvironmentIdentity(dependency, environmentIdentity)
    }
    return withIdentity({ ...details, flagMetadata })
  }

  const { error } = selection
  return withIdentity({
    value: defaultValue,
    reason: 'ERROR',
    errorCode: error.errorCode as ErrorCode,
    flagMetadata: metadata,
    ...(error.errorMessage === undefined ? {} : { errorMessage: error.errorMessage }),
  })
}

type PrecomputedFlagsConfigurationError = {
  errorCode: 'INVALID_CONTEXT' | 'PARSE_ERROR' | 'PROVIDER_NOT_READY'
  errorMessage?: string
}

type PrecomputedFlagsConfigurationSelection =
  | { kind: 'precomputed'; configuration: PrecomputedConfiguration; encoding?: FlagKeyObfuscation }
  | { kind: 'error'; error: PrecomputedFlagsConfigurationError }

function selectPrecomputedFlagsConfiguration(
  configuration: FlagsConfiguration | undefined,
  context: EvaluationContext
): PrecomputedFlagsConfigurationSelection {
  if (configuration === undefined) {
    return {
      kind: 'error',
      error: { errorCode: 'PROVIDER_NOT_READY', errorMessage: 'No flags configuration has been set' },
    }
  }

  if (configuration.precomputed && configMatchesContext(configuration, context)) {
    // Initial configurations and persistent caches can bypass the wire parser.
    // Reject unusable encoding before capturing configuration-wide telemetry consent.
    const attributes = configuration.precomputed.response.data.attributes
    const encoding = readFlagKeyObfuscation(attributes.obfuscated, attributes.obfuscation)
    if ('error' in encoding) {
      return { kind: 'error', error: { errorCode: 'PARSE_ERROR', errorMessage: encoding.error } }
    }
    return { kind: 'precomputed', configuration: configuration.precomputed, encoding: encoding.encoding }
  }

  const parseError = configuration.configurationError ?? configuration.precomputedError ?? configuration.rulesError
  if (parseError !== undefined) {
    return { kind: 'error', error: { errorCode: 'PARSE_ERROR', errorMessage: parseError } }
  }

  if (configuration.precomputed) {
    return {
      kind: 'error',
      error: {
        errorCode: 'INVALID_CONTEXT',
        errorMessage: 'Precomputed flags configuration does not match the current context',
      },
    }
  }

  return {
    kind: 'error',
    error: { errorCode: 'PARSE_ERROR', errorMessage: 'Flags configuration contains no usable capability' },
  }
}

function evaluatePrecomputedFlag<T extends FlagValueType>(
  precomputed: PrecomputedConfiguration,
  type: T,
  flagKey: string,
  defaultValue: FlagTypeToValue<T>,
  encoding: FlagKeyObfuscation | undefined,
  logger: Logger,
  diagnostics?: EvaluationDiagnostics
): ResolutionDetails<FlagTypeToValue<T>> {
  const attributes = precomputed.response.data.attributes
  const lookup = encoding ? encodePrecomputedFlagKey(flagKey, encoding) : { key: flagKey }
  if ('error' in lookup) {
    return { value: defaultValue, reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' as ErrorCode }
  }
  const flagError = precomputed.flagErrors ? getOwnProperty(precomputed.flagErrors, lookup.key) : undefined
  const hasFlagError = precomputed.flagErrors ? hasOwnKey(precomputed.flagErrors, lookup.key) : false
  if (hasFlagError) {
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'PARSE_ERROR' as ErrorCode,
      errorMessage:
        typeof flagError === 'string' && flagError.length > 0 ? flagError : 'Invalid precomputed flag configuration',
    }
  }

  const evaluationError = attributes.flagEvaluationErrors
    ? getOwnProperty(attributes.flagEvaluationErrors, lookup.key)
    : undefined
  const flag = getOwnProperty(attributes.flags, lookup.key)
  const hasEvaluationError = attributes.flagEvaluationErrors
    ? hasOwnKey(attributes.flagEvaluationErrors, lookup.key)
    : false
  const hasFlag = hasOwnKey(attributes.flags, lookup.key)
  traceEvaluation(diagnostics, 'precomputed flag lookup', () => ({
    flagKey,
    lookupKey: lookup.key,
    encoding,
    requestedType: type,
    rawFlag: flag,
  }))
  if (hasEvaluationError && hasFlag) {
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'PARSE_ERROR' as ErrorCode,
      errorMessage: 'A precomputed flag cannot have both an assignment and an evaluation error',
    }
  }
  if (hasEvaluationError) {
    if (!isPrecomputedErrorFlag(evaluationError, encoding)) {
      return {
        value: defaultValue,
        reason: 'ERROR',
        errorCode: 'PARSE_ERROR' as ErrorCode,
        errorMessage: 'Invalid precomputed flag evaluation error',
      }
    }
    const flagMetadata = {}
    const dependencyError = bindPrecomputedDependencyEvaluations(
      flagMetadata,
      evaluationError.dependencyEvaluations,
      attributes.flags,
      precomputed.flagErrors,
      logger,
      {
        rootFlagKey: flagKey,
        encoding,
        allowDependencyErrors: true,
        flagEvaluationErrors: attributes.flagEvaluationErrors,
        invalidNumericSources: precomputed.invalidNumericSources,
      }
    )
    if (dependencyError) {
      return {
        value: defaultValue,
        reason: 'ERROR',
        errorCode: 'PARSE_ERROR' as ErrorCode,
        errorMessage: dependencyError,
      }
    }
    return {
      value: defaultValue,
      reason: evaluationError.reason,
      errorCode: evaluationError.errorCode as ErrorCode,
      ...(evaluationError.errorMessage === undefined ? {} : { errorMessage: evaluationError.errorMessage }),
      ...(evaluationError.dependencyEvaluations?.length ? { flagMetadata } : {}),
    }
  }
  if (!flag) {
    if (precomputed.progressive?.state === 'pending') return { value: defaultValue, reason: 'PENDING' }
    if (precomputed.progressive?.state === 'incomplete') {
      return {
        value: defaultValue,
        reason: 'ERROR',
        errorCode: 'GENERAL' as ErrorCode,
        errorMessage: 'The flag configuration is incomplete',
      }
    }
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'FLAG_NOT_FOUND' as ErrorCode,
    }
  }

  const invalidNumber =
    precomputed.invalidNumericSources !== undefined && hasOwnKey(precomputed.invalidNumericSources, lookup.key)
  if ((flag.variationType && variationTypeToOpenFeature(flag.variationType) !== type) || invalidNumber) {
    const flagMetadata = {}
    const dependencyError = bindPrecomputedDependencyEvaluations(
      flagMetadata,
      flag.dependencyEvaluations,
      attributes.flags,
      precomputed.flagErrors,
      logger,
      {
        rootFlagKey: flagKey,
        encoding,
        flagEvaluationErrors: attributes.flagEvaluationErrors,
        invalidNumericSources: precomputed.invalidNumericSources,
      }
    )
    if (dependencyError) {
      return {
        value: defaultValue,
        reason: 'ERROR',
        errorCode: 'PARSE_ERROR' as ErrorCode,
        errorMessage: dependencyError,
      }
    }
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'TYPE_MISMATCH' as ErrorCode,
      ...(invalidNumber ? { errorMessage: INVALID_PRECOMPUTED_NUMBER } : {}),
      ...(flag.dependencyEvaluations?.length ? { flagMetadata } : {}),
    }
  }

  const { entries: featureEntries, hasEvaluationFeatures } = createSplitFeatureMetadata(flag.features, logger)
  const flagMetadata = {
    __dd_allocation_key: flag.allocationKey,
    __dd_do_log: flag.doLog,
    allocationKey: flag.allocationKey,
    variationType: flag.variationType,
    doLog: flag.doLog,
    ...(typeof flag.serialId === 'number' ? { __dd_split_serial_id: flag.serialId } : {}),
    ...featureEntries,
    ...(hasEvaluationFeatures ? { [HAS_EVALUATION_FEATURES_METADATA_KEY]: true } : {}),
  } as PrecomputedFlagMetadata
  const dependencyError = bindPrecomputedDependencyEvaluations(
    flagMetadata,
    flag.dependencyEvaluations,
    attributes.flags,
    precomputed.flagErrors,
    logger,
    {
      rootFlagKey: flagKey,
      encoding,
      flagEvaluationErrors: attributes.flagEvaluationErrors,
      invalidNumericSources: precomputed.invalidNumericSources,
    }
  )
  if (dependencyError) {
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'PARSE_ERROR' as ErrorCode,
      errorMessage: dependencyError,
    }
  }
  return {
    value: flag.variationValue as FlagTypeToValue<T>,
    variant: flag.variationKey,
    flagMetadata,
    reason: flag.reason,
  } as ResolutionDetails<FlagTypeToValue<T>>
}

function variationTypeToOpenFeature(s: string): FlagValueType {
  const typeMap: Record<string, FlagValueType> = {
    string: 'string',
    boolean: 'boolean',
    number: 'number',
    integer: 'number',
    float: 'number',
    object: 'object',

    BOOLEAN: 'boolean',
    STRING: 'string',
    NUMERIC: 'number',
    INTEGER: 'number',
    JSON: 'object',
  }

  return typeMap[s] || s.toLowerCase()
}
