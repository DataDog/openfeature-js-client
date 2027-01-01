// Initialization belongs to the entrypoint, not a second list in the bundler configuration.
import './configuration/protobuf-text-encoding'

export type { AllFlagsLoadedOutcome, AllFlagsLoadedTracker } from './configuration/all-flags-loaded'
/** @internal Used by the browser package; not part of the public API. */
export { createAllFlagsLoadedTracker } from './configuration/all-flags-loaded'
export {
  DEPENDENCY_KEY_ENCRYPTION_SCHEME,
  encodePrecomputedFlagKey,
  type FlagKeyObfuscation,
} from './configuration/flag-key-obfuscation'
/** @internal Used by the browser package; not part of the public API. */
export { markPartialRulesResponse } from './configuration/partial-rules-response'
export {
  ConfigurationPrecomputeError,
  type ConfigurationPrecomputeErrorCode,
  type PrecomputeConfigurationOptions,
  type PrecomputeEvaluationError,
  precomputeConfiguration,
} from './configuration/precompute-configuration'
export { getPrecomputedContext } from './configuration/precomputed-context'
/** @internal Used by the browser package; not part of the public API. */
export { readRulesFrames } from './configuration/progressive-frames'
/** @internal Used by the browser package; not part of the public API. */
export { bodyChunks, ProgressiveProtocolError } from './configuration/progressive-stream'
/** @internal Used by the browser package; not part of the public API. */
export { configurationFromRulesFrame } from './configuration/rules-frame'
export { configurationFromRulesBinary } from './configuration/rules-wire'
export { configurationFromString, configurationToString } from './configuration/wire'
export type { FlagsConfigurationWire } from './configuration/wire-types'
