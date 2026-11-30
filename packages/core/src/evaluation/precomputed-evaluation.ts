import type { ErrorCode, EvaluationContext, FlagValueType, Logger, ResolutionDetails } from '@openfeature/core'
import {
  configMatchesContext,
  type FlagsConfiguration,
  type FlagTypeToValue,
  type PrecomputedConfiguration,
  type PrecomputedDependencyEvaluation,
  type PrecomputedFlag,
  type PrecomputedFlagMetadata,
} from '../configuration'
import { decryptDependencyFlagKey } from '../configuration/dependency-key-encryption'
import {
  encodePrecomputedFlagKey,
  type FlagKeyObfuscation,
  readFlagKeyObfuscation,
} from '../configuration/flag-key-obfuscation'
import { timeStampNow } from '../time'
import { type EvaluationDiagnostics, traceEvaluation } from './diagnostics'
import { createEvaluationMetadata } from './evaluationMetadata'
import {
  acknowledgesExperimentationOptOut,
  type ExperimentationOptOutOption,
  experimentationOptOutPolicy,
  INVALID_EXPERIMENTATION_OPT_OUT,
} from './experimentation-opt-out'
import {
  createParentEvaluationDetailsWire,
  EXTENDED_EVALUATION_DETAILS_METADATA_KEY,
  encodeExtendedEvaluationDetails,
  type ParentEvaluationDetailsWire,
} from './extended-evaluation-details'
import { getOwnProperty } from './getOwnProperty'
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
  const optedOut = experimentationOptOutPolicy(context, experimentationOptOutMode)
  if (optedOut === undefined) {
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'INVALID_CONTEXT' as ErrorCode,
      flagMetadata: createEvaluationMetadata(timeStampNow(), false),
      errorMessage: INVALID_EXPERIMENTATION_OPT_OUT,
    }
  }
  if (
    (optedOut && !flagsConfiguration?.precomputed?.context) ||
    !acknowledgesExperimentationOptOut(flagsConfiguration, optedOut)
  ) {
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'INVALID_CONTEXT' as ErrorCode,
      flagMetadata: createEvaluationMetadata(timeStampNow(), false),
      errorMessage:
        'Precomputed configuration must match the subject and acknowledge the requested experimentation opt-out policy',
    }
  }
  const selection = selectPrecomputedFlagsConfiguration(flagsConfiguration, context)
  // Capture the selected configuration's consent before evaluating the flag.
  // No usable configuration (including a context mismatch) defaults to protected mode.
  const evaluatedAtMs = timeStampNow()
  const observeFullEvaluationData =
    selection.kind === 'precomputed' &&
    selection.configuration.response.data.attributes.observeFullEvaluationData === true
  const metadata = createEvaluationMetadata(evaluatedAtMs, observeFullEvaluationData)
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
    return attachPrecomputedExtendedEvaluationDetails(
      { ...details, flagMetadata: { ...details.flagMetadata, ...metadata } },
      selection.configuration,
      flagKey,
      selection.encoding,
      evaluatedAtMs,
      observeFullEvaluationData,
      logger
    )
  }

  const { error } = selection
  return {
    value: defaultValue,
    reason: 'ERROR',
    errorCode: error.errorCode as ErrorCode,
    flagMetadata: metadata,
    ...(error.errorMessage === undefined ? {} : { errorMessage: error.errorMessage }),
  }
}

function attachPrecomputedExtendedEvaluationDetails<T extends FlagValueType>(
  details: ResolutionDetails<FlagTypeToValue<T>>,
  precomputed: PrecomputedConfiguration,
  rootFlagKey: string,
  encoding: FlagKeyObfuscation | undefined,
  evaluatedAtMs: number,
  observeFullEvaluationData: boolean,
  logger: Logger
): ResolutionDetails<FlagTypeToValue<T>> {
  const rootLookup = encoding ? encodePrecomputedFlagKey(rootFlagKey, encoding) : { key: rootFlagKey }
  if ('error' in rootLookup) return details
  const root = getOwnProperty(precomputed.response.data.attributes.flags, rootLookup.key)
  if (root?.dependencyEvaluations === undefined || root.dependencyEvaluations.length === 0) return details
  const parentEvaluations = createPrecomputedParentEvaluations(
    precomputed,
    rootFlagKey,
    root.dependencyEvaluations,
    encoding,
    logger
  )
  if (parentEvaluations === undefined) return details
  const encoded = encodeExtendedEvaluationDetails({
    version: 1,
    evaluatedAtMs,
    observeFullEvaluationData,
    parentEvaluations,
  })
  if (encoded === undefined) return details
  return {
    ...details,
    flagMetadata: {
      ...details.flagMetadata,
      [EXTENDED_EVALUATION_DETAILS_METADATA_KEY]: encoded,
    },
  }
}

function createPrecomputedParentEvaluations(
  precomputed: PrecomputedConfiguration,
  rootFlagKey: string,
  dependencies: readonly PrecomputedDependencyEvaluation[],
  encoding: FlagKeyObfuscation | undefined,
  logger: Logger
): ParentEvaluationDetailsWire[] | undefined {
  const parents: ParentEvaluationDetailsWire[] = []
  for (const dependency of dependencies) {
    const decoded = encoding
      ? decryptDependencyFlagKey(dependency.flagKey, rootFlagKey, encoding)
      : { key: dependency.flagKey }
    if ('error' in decoded) return undefined
    if ('errorCode' in dependency) {
      parents.push({
        flagKey: decoded.key,
        reason: 'ERROR',
        errorCode: dependency.errorCode,
        runtimeDefault: true,
        doLog: false,
        isPresentInAssignment: false,
      })
      continue
    }
    const parent = lookupPrecomputedFlag(precomputed, decoded.key, encoding)
    if (parent === undefined) return undefined
    parents.push(createPrecomputedParentEvaluation(decoded.key, parent, dependency.isPresentInAssignment, logger))
  }
  return parents
}

function lookupPrecomputedFlag(
  precomputed: PrecomputedConfiguration,
  flagKey: string,
  encoding: FlagKeyObfuscation | undefined
): PrecomputedFlag | undefined {
  const lookup = encoding ? encodePrecomputedFlagKey(flagKey, encoding) : { key: flagKey }
  return 'error' in lookup ? undefined : getOwnProperty(precomputed.response.data.attributes.flags, lookup.key)
}

function createPrecomputedParentEvaluation(
  flagKey: string,
  flag: PrecomputedFlag,
  isPresentInAssignment: boolean,
  logger: Logger
): ParentEvaluationDetailsWire {
  const { entries: featureEntries, hasEvaluationFeatures } = createSplitFeatureMetadata(flag.features, logger)
  return createParentEvaluationDetailsWire(
    flagKey,
    {
      value: flag.variationValue,
      variant: flag.variationKey,
      reason: flag.reason,
      flagMetadata: {
        __dd_allocation_key: flag.allocationKey,
        __dd_do_log: flag.doLog,
        ...(typeof flag.serialId === 'number' ? { __dd_split_serial_id: flag.serialId } : {}),
        allocationKey: flag.allocationKey,
        variationType: flag.variationType,
        doLog: flag.doLog,
        ...featureEntries,
        ...(hasEvaluationFeatures ? { [HAS_EVALUATION_FEATURES_METADATA_KEY]: true } : {}),
      },
    },
    isPresentInAssignment
  )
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
  if (flagError) {
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'PARSE_ERROR' as ErrorCode,
      errorMessage: flagError,
    }
  }

  const flag = getOwnProperty(attributes.flags, lookup.key)
  traceEvaluation(diagnostics, 'precomputed flag lookup', () => ({
    flagKey,
    lookupKey: lookup.key,
    encoding,
    requestedType: type,
    rawFlag: flag,
  }))
  if (!flag) {
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'FLAG_NOT_FOUND' as ErrorCode,
    }
  }

  if (flag.variationType && variationTypeToOpenFeature(flag.variationType) !== type) {
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: 'TYPE_MISMATCH' as ErrorCode,
    }
  }

  const { entries: featureEntries, hasEvaluationFeatures } = createSplitFeatureMetadata(flag.features, logger)
  return {
    value: flag.variationValue as FlagTypeToValue<T>,
    variant: flag.variationKey,
    flagMetadata: {
      __dd_allocation_key: flag.allocationKey,
      __dd_do_log: flag.doLog,
      ...(typeof flag.serialId === 'number' ? { __dd_split_serial_id: flag.serialId } : {}),
      allocationKey: flag.allocationKey,
      variationType: flag.variationType,
      doLog: flag.doLog,
      ...featureEntries,
      ...(hasEvaluationFeatures ? { [HAS_EVALUATION_FEATURES_METADATA_KEY]: true } : {}),
    } as PrecomputedFlagMetadata,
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
