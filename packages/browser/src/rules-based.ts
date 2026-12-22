import { registerRulesBasedGlobal } from './register-rules-based-global'

registerRulesBasedGlobal()

export type { ClientFingerprint, InitialFlags, ProviderReadyWhen, StartupOptions } from '@datadog/flagging-core'
export type { FlagsConfigurationWire } from '@datadog/flagging-core/rules-based'
export {
  configurationFromString,
  configurationToString,
  getPrecomputedContext,
} from '@datadog/flagging-core/rules-based'
export { getClientFingerprint } from './client-fingerprint'
export { DatadogCoreProvider, type DatadogCoreProviderConfiguration } from './openfeature/core-provider'
export * from './provider-entrypoint'
export type {
  PrecomputedConfigurationFetchOptions,
  RulesConfigurationFetchOptions,
} from './transport/fetchConfiguration'
export { fetchPrecomputedConfiguration } from './transport/fetchConfiguration'
export type { ProgressiveRulesConfigurationFetchOptions } from './transport/fetchRulesConfiguration'
export { fetchRulesConfiguration, fetchRulesConfigurationProgressively } from './transport/fetchRulesConfiguration'
export type { ProgressiveRulesFetch } from './transport/progressiveRules'
