export {
  type DatadogEvaluationDetails,
  type ExtendedEvaluationDetails,
  rehydrateEvaluationDetails,
} from '@datadog/flagging-core'

export type {
  EvaluationTelemetryOptOutConfiguration,
  FlaggingInitConfiguration,
  FlaggingTrackingInitConfiguration,
} from './domain/configuration'
export { DatadogDevtools } from './openfeature/devtools-provider'
export {
  type ExperimentationOptOutConfiguration,
  ExperimentationOptOutMode,
} from './openfeature/experimentation-opt-out'
export type { ExposureEvaluation } from './openfeature/exposure-hook'
export { ExposureHook } from './openfeature/exposure-hook'
export type { DatadogExposureLoggingHook } from './openfeature/exposures'
export { createDatadogExposureLoggingHook } from './openfeature/exposures'
export { createDatadogEvaluationLoggingHook } from './openfeature/flagEvaluations'
export { DatadogProvider } from './openfeature/provider'
export { createDatadogRumTrackingHook } from './openfeature/rumIntegration'
export type { DatadogTrackingHook, DatadogTrackingHooks, DatadogTrackingHooksOptions } from './openfeature/tracking'
export { composeDatadogTrackingHooks } from './openfeature/tracking'

export type { ResponseSigningConfiguration, ResponseSigningMode } from './transport/responseSigning/controller'
