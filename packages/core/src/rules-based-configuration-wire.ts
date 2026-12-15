// Initialization belongs to the entrypoint, not a second list in the bundler configuration.
import './configuration/protobuf-text-encoding'

export {
  type AllFlagsLoadedOutcome,
  type AllFlagsLoadedTracker,
  createAllFlagsLoadedTracker,
} from './configuration/all-flags-loaded'
export {
  DEPENDENCY_KEY_ENCRYPTION_SCHEME,
  encodePrecomputedFlagKey,
  type FlagKeyObfuscation,
} from './configuration/flag-key-obfuscation'
export { markPartialRulesResponse } from './configuration/partial-rules-response'
export {
  ConfigurationPrecomputeError,
  type ConfigurationPrecomputeErrorCode,
  type PrecomputeConfigurationOptions,
  type PrecomputeEvaluationError,
  precomputeConfiguration,
} from './configuration/precompute-configuration'
export { getPrecomputedContext } from './configuration/precomputed-context'
export { readRulesFrames } from './configuration/progressive-frames'
export { bodyChunks, ProgressiveProtocolError } from './configuration/progressive-stream'
export { configurationFromRulesFrame } from './configuration/rules-frame'
export { configurationFromRulesBinary } from './configuration/rules-wire'
export { configurationFromString, configurationToString } from './configuration/wire'
export type { FlagsConfigurationWire } from './configuration/wire-types'
