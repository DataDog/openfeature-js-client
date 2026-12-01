import type { EvaluationContext, EvaluationContextValue } from '@openfeature/core'
import { coerceToNumber, coerceToString, compileRegex } from './condition-helpers'
import { type EvaluationDiagnostics, traceEvaluation } from './diagnostics'
import { compareSemver, parseSemver } from './semver'

export type ConditionValueType = EvaluationContextValue | EvaluationContextValue[]

export enum OperatorType {
  MATCHES = 'MATCHES',
  NOT_MATCHES = 'NOT_MATCHES',
  GTE = 'GTE',
  GT = 'GT',
  LTE = 'LTE',
  LT = 'LT',
  ONE_OF = 'ONE_OF',
  NOT_ONE_OF = 'NOT_ONE_OF',
  IS_NULL = 'IS_NULL',
  SEMVER_EQ = 'SEMVER_EQ',
  SEMVER_NEQ = 'SEMVER_NEQ',
  SEMVER_LT = 'SEMVER_LT',
  SEMVER_LTE = 'SEMVER_LTE',
  SEMVER_GT = 'SEMVER_GT',
  SEMVER_GTE = 'SEMVER_GTE',
}

const supportedOperators = new Set<string>(Object.values(OperatorType))

// A list of one element keeps the scan; a Set is not faster there.
const MIN_INDEXED_LIST_LENGTH = 2

// ONE_OF and NOT_ONE_OF lists that passed validation, with a Set of their elements. A list is
// part of a configuration snapshot and must not change after its first evaluation, so the
// list's identity is the key (see prepareUniversalFlagConfiguration).
const validatedStringLists = new WeakMap<readonly unknown[], ReadonlySet<string> | undefined>()

type NumericOperator = OperatorType.GTE | OperatorType.GT | OperatorType.LTE | OperatorType.LT

type SemVerOperator =
  | OperatorType.SEMVER_EQ
  | OperatorType.SEMVER_NEQ
  | OperatorType.SEMVER_GTE
  | OperatorType.SEMVER_GT
  | OperatorType.SEMVER_LTE
  | OperatorType.SEMVER_LT

type MatchesCondition = {
  operator: OperatorType.MATCHES
  attribute: string
  value: string
}

type NotMatchesCondition = {
  operator: OperatorType.NOT_MATCHES
  attribute: string
  value: string
}

type OneOfCondition = {
  operator: OperatorType.ONE_OF
  attribute: string
  value: string[]
}

type NotOneOfCondition = {
  operator: OperatorType.NOT_ONE_OF
  attribute: string
  value: string[]
}

export type FlagEvaluation = {
  key: string
}

type FlagEvaluationCondition = {
  operator: OperatorType.ONE_OF | OperatorType.NOT_ONE_OF
  flagEvaluation: FlagEvaluation
  value: string[]
}

export type DependencyExposureTransaction = {
  checkpoint?: () => unknown
  rollback?: (checkpoint: unknown) => void
}

export type ResolveFlagEvaluation = ((flagEvaluation: FlagEvaluation) => string | undefined) &
  DependencyExposureTransaction

type NumericCondition = {
  operator: NumericOperator
  attribute: string
  value: number
}

type NullCondition = {
  operator: OperatorType.IS_NULL
  attribute: string
  value: boolean
}

type SemVerCondition = {
  operator: SemVerOperator
  attribute: string
  value: string
}

export type Condition =
  | MatchesCondition
  | NotMatchesCondition
  | OneOfCondition
  | NotOneOfCondition
  | FlagEvaluationCondition
  | NumericCondition
  | NullCondition
  | SemVerCondition

export interface Rule {
  conditions: Condition[]
}

export function isValidRule(rule: unknown): rule is Rule {
  if (!isRecord(rule) || !Array.isArray(rule.conditions)) {
    return false
  }

  return rule.conditions.every((condition) => {
    if (!isRecord(condition) || typeof condition.operator !== 'string') {
      return false
    }
    if (!supportedOperators.has(condition.operator)) {
      return false
    }
    const hasAttribute = Object.prototype.hasOwnProperty.call(condition, 'attribute')
    const hasFlagEvaluation = Object.prototype.hasOwnProperty.call(condition, 'flagEvaluation')
    if (hasAttribute === hasFlagEvaluation) {
      return false
    }
    if (hasFlagEvaluation) {
      if (!isValidFlagEvaluation(condition.flagEvaluation) || !isFlagEvaluationOperator(condition.operator)) {
        return false
      }
    } else if (typeof condition.attribute !== 'string') {
      return false
    }
    return isValidOperatorOperand(condition.operator, condition.value)
  })
}

function isValidOperatorOperand(operator: string, value: unknown): boolean {
  if (isNumericOperator(operator)) {
    return typeof value === 'number' && Number.isFinite(value)
  }
  if (operator === OperatorType.ONE_OF || operator === OperatorType.NOT_ONE_OF) {
    return isValidStringList(value)
  }
  if (operator === OperatorType.IS_NULL) {
    return typeof value === 'boolean'
  }
  if (isSemVerOperator(operator)) {
    return parseSemver(value) !== null
  }
  if (typeof value !== 'string') {
    return false
  }
  try {
    compileRegex(value)
    return true
  } catch {
    return false
  }
}

export function matchesRule(
  rule: Rule,
  subjectAttributes: EvaluationContext,
  resolveFlagEvaluation?: ResolveFlagEvaluation,
  diagnostics?: EvaluationDiagnostics
): boolean {
  const checkpoint = resolveFlagEvaluation?.checkpoint?.()
  for (const condition of rule.conditions) {
    if (evaluateCondition(subjectAttributes, condition, resolveFlagEvaluation, diagnostics)) {
      continue
    }
    resolveFlagEvaluation?.rollback?.(checkpoint)
    traceEvaluation(diagnostics, 'rule evaluated', () => ({ rule, matched: false }))
    return false
  }
  traceEvaluation(diagnostics, 'rule evaluated', () => ({ rule, matched: true }))
  return true
}

function evaluateCondition(
  subjectAttributes: EvaluationContext,
  condition: Condition,
  resolveFlagEvaluation?: ResolveFlagEvaluation,
  diagnostics?: EvaluationDiagnostics
): boolean {
  if ('flagEvaluation' in condition) {
    const flagValue = resolveFlagEvaluation?.(condition.flagEvaluation)
    if (flagValue === undefined) {
      return false
    }
    return evaluateStringCondition(flagValue, condition.operator, condition.value)
  }

  const value = subjectAttributes[condition.attribute]
  const matched = evaluateConditionValue(value, condition, diagnostics)
  traceEvaluation(diagnostics, 'condition evaluated', () => ({ condition, rawValue: value, matched }))
  return matched
}

function evaluateConditionValue(
  value: EvaluationContextValue,
  condition: Condition,
  diagnostics?: EvaluationDiagnostics
): boolean {
  if (condition.operator === OperatorType.IS_NULL) {
    if (condition.value) {
      return value === null || value === undefined
    }
    return value !== null && value !== undefined
  }

  if (value !== null && value !== undefined) {
    switch (condition.operator) {
      case OperatorType.GTE:
      case OperatorType.GT:
      case OperatorType.LTE:
      case OperatorType.LT: {
        const comparator = (a: number, b: number) =>
          condition.operator === OperatorType.GTE
            ? a >= b
            : condition.operator === OperatorType.GT
              ? a > b
              : condition.operator === OperatorType.LTE
                ? a <= b
                : a < b
        return compareNumber(value, condition.value, comparator, diagnostics)
      }
      case OperatorType.MATCHES: {
        const attributeValue = coerceToString(value)
        if (attributeValue === undefined) return false
        // ReDoS mitigation should happen on user input to avoid event loop saturation (https://datadoghq.atlassian.net/browse/FFL-1060)
        return compileRegex(condition.value).test(attributeValue) // dd-iac-scan ignore-line
      }
      case OperatorType.NOT_MATCHES: {
        const attributeValue = coerceToString(value)
        if (attributeValue === undefined) return false
        // ReDoS mitigation should happen on user input to avoid event loop saturation (https://datadoghq.atlassian.net/browse/FFL-1060)
        return !compileRegex(condition.value).test(attributeValue) // dd-iac-scan ignore-line
      }
      case OperatorType.ONE_OF: {
        const attributeValue = coerceToString(value)
        return attributeValue !== undefined && isOneOf(attributeValue, condition.value)
      }
      case OperatorType.NOT_ONE_OF: {
        const attributeValue = coerceToString(value)
        return attributeValue !== undefined && isNotOneOf(attributeValue, condition.value)
      }
      case OperatorType.SEMVER_EQ:
      case OperatorType.SEMVER_NEQ:
      case OperatorType.SEMVER_LT:
      case OperatorType.SEMVER_LTE:
      case OperatorType.SEMVER_GT:
      case OperatorType.SEMVER_GTE:
        return evaluateSemverCondition(value, condition.value, condition.operator)
    }
  }
  return false
}

function evaluateStringCondition(
  value: string,
  operator: OperatorType.ONE_OF | OperatorType.NOT_ONE_OF,
  comparand: string[]
): boolean {
  switch (operator) {
    case OperatorType.ONE_OF:
      return isOneOf(value, comparand)
    case OperatorType.NOT_ONE_OF:
      return isNotOneOf(value, comparand)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isValidFlagEvaluation(value: unknown): value is FlagEvaluation {
  return isRecord(value) && typeof value.key === 'string' && value.key.length > 0
}

function isFlagEvaluationOperator(operator: string): boolean {
  return operator === OperatorType.ONE_OF || operator === OperatorType.NOT_ONE_OF
}

function isNumericOperator(operator: string): operator is NumericOperator {
  return (
    operator === OperatorType.GTE ||
    operator === OperatorType.GT ||
    operator === OperatorType.LTE ||
    operator === OperatorType.LT
  )
}

function isSemVerOperator(operator: string): operator is SemVerOperator {
  return (
    operator === OperatorType.SEMVER_EQ ||
    operator === OperatorType.SEMVER_NEQ ||
    operator === OperatorType.SEMVER_GTE ||
    operator === OperatorType.SEMVER_GT ||
    operator === OperatorType.SEMVER_LTE ||
    operator === OperatorType.SEMVER_LT
  )
}

function evaluateSemverCondition(
  attributeValue: EvaluationContextValue,
  comparandValue: string,
  operator: SemVerOperator
): boolean {
  if (typeof attributeValue !== 'string') {
    return false
  }

  const attribute = parseSemver(attributeValue)
  const comparand = parseSemver(comparandValue)
  if (!attribute || !comparand) {
    return false
  }

  const ordering = compareSemver(attribute, comparand)
  switch (operator) {
    case OperatorType.SEMVER_EQ:
      return ordering === 0
    case OperatorType.SEMVER_NEQ:
      return ordering !== 0
    case OperatorType.SEMVER_LT:
      return ordering < 0
    case OperatorType.SEMVER_LTE:
      return ordering <= 0
    case OperatorType.SEMVER_GT:
      return ordering > 0
    case OperatorType.SEMVER_GTE:
      return ordering >= 0
  }
}

/**
 * @internal Validate a ONE_OF or NOT_ONE_OF list once and index it for membership tests. A
 * list that passed stays valid: a later call costs one lookup instead of a walk over the list.
 */
export function isValidStringList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false
  if (validatedStringLists.has(value)) return true
  if (!value.every((item) => typeof item === 'string')) return false
  validatedStringLists.set(value, value.length >= MIN_INDEXED_LIST_LENGTH ? new Set(value) : undefined)
  return true
}

/** @internal Index the ONE_OF and NOT_ONE_OF lists of a flag's rules ahead of its first evaluation. */
export function prepareMembershipIndexes(allocations: readonly unknown[]): void {
  for (const allocation of allocations) {
    const rules = isRecord(allocation) ? allocation.rules : undefined
    if (!Array.isArray(rules)) continue
    for (const rule of rules) {
      const conditions = isRecord(rule) ? rule.conditions : undefined
      if (!Array.isArray(conditions)) continue
      for (const condition of conditions) {
        if (
          isRecord(condition) &&
          (condition.operator === OperatorType.ONE_OF || condition.operator === OperatorType.NOT_ONE_OF)
        ) {
          isValidStringList(condition.value)
        }
      }
    }
  }
}

function isOneOf(attributeValue: string, conditionValues: string[]) {
  // Set.has and Array.includes both use SameValueZero, so the index gives the scan's result.
  // Lists that skipped validation (direct matchesRule callers) keep the scan.
  const index = validatedStringLists.get(conditionValues)
  return index ? index.has(attributeValue) : conditionValues.includes(attributeValue)
}

function isNotOneOf(attributeValue: string, conditionValues: string[]) {
  return !isOneOf(attributeValue, conditionValues)
}

function compareNumber(
  attributeValue: EvaluationContextValue,
  conditionValue: ConditionValueType,
  compareFn: (a: number, b: number) => boolean,
  diagnostics?: EvaluationDiagnostics
): boolean {
  const attribute = coerceToNumber(attributeValue)
  const comparand = coerceToNumber(conditionValue)
  traceEvaluation(diagnostics, 'numeric condition coercion', () => ({
    attributeValue,
    conditionValue,
    attribute,
    comparand,
  }))
  return attribute !== undefined && comparand !== undefined && compareFn(attribute, comparand)
}
