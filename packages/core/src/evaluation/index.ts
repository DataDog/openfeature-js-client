export type { EvaluationDiagnostics } from './diagnostics'
export {
  type EnvironmentIdentity,
  metadataEnvironmentIdentity,
  precomputedEnvironmentIdentity,
  withEnvironmentIdentity,
} from './environment-identity'
export * from './errors'
export {
  type EvaluateFlagsOptions,
  type ExposureCandidate,
  evaluateFlags,
  type FlagEvaluationResult,
} from './evaluate-flags'
export * from './evaluateForSubject'
export {
  type DependencyEvaluation,
  type DependencyExposureCandidate,
  type EvaluationTrace,
  type EvaluationTraceOptions,
  evaluate,
  evaluateRulesBasedConfiguration,
  evaluateRulesBasedConfigurationWithTrace,
  type FlagsConfigurationError,
  getFlagsConfigurationError,
} from './evaluation'
export * from './evaluationMetadata'
export * from './experimentation-opt-out'
export * from './matchesShard'
export * from './precomputed-evaluation'
export * from './rules'
export * from './sharders'
export * from './split-features'
export * from './ufc-v1'
