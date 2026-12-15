import { display } from '@datadog/browser-core'
import { canonicalizeFlagSelection, type ProviderReadyWhen, type StartupOptions } from '@datadog/flagging-core'
import { reportDroppedFlagSelection } from '../transport/flagSelection'

export interface ProgressiveLoadingOptions {
  /**
   * Loads the flags matching `initialFlags` first. `streamIdleTimeoutMs`: integer from 1 to 2147483647, default 10000;
   * the stream is treated as cut after this long without data once the initial flags have arrived.
   */
  startupOptions?: StartupOptions
  /**
   * Milliseconds to wait for the first flags of an initialization before serving cached ones. Integer from 0 to
   * 2147483647. Default 1000. 0 never serves the cache early.
   */
  initialFetchTimeoutMs?: number
}

export interface ResolvedProgressiveLoading {
  keyPatterns: string[]
  readyWhen: ProviderReadyWhen
  initialFetchTimeoutMs: number
  streamIdleTimeoutMs: number
}

export const DEFAULT_INITIAL_FETCH_TIMEOUT_MS = 1000
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 10000
const MAX_TIMEOUT_MS = 2_147_483_647
let warnedTagsIgnored = false

/** @internal Resets the once-per-page warning, for tests. */
export function resetProgressiveLoadingWarnings(): void {
  warnedTagsIgnored = false
}

function integerOption(value: unknown, name: string, minimum: number, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= MAX_TIMEOUT_MS) return value
  display.warn(`${name} must be an integer between ${minimum} and ${MAX_TIMEOUT_MS}. Using ${fallback}.`)
  return fallback
}

/** Resolves the progressive loading options once. Returns undefined when progressive loading is off. */
export function resolveProgressiveLoading(
  options: ProgressiveLoadingOptions,
  signingEnabled: boolean
): ResolvedProgressiveLoading | undefined {
  const startup = options.startupOptions
  const initial = startup?.initialFlags
  if (!initial || typeof initial !== 'object') return undefined
  if (signingEnabled) {
    display.warn('startupOptions.initialFlags is ignored while experimentalResponseSigning is on. Loading all flags.')
    return undefined
  }
  if (initial.tags?.length && !warnedTagsIgnored) {
    warnedTagsIgnored = true
    display.warn('initialFlags.tags is ignored by the precomputed endpoint; only initialFlags.keyPatterns is used.')
  }
  const { selection, error } = canonicalizeFlagSelection({ keyPatterns: initial.keyPatterns })
  if (error) reportDroppedFlagSelection(error, undefined, 'initialFlags')
  if (!selection?.keyPatterns?.length) return undefined
  const readyWhen = startup?.providerReadyWhen
  if (readyWhen !== undefined && readyWhen !== 'allFlagsLoaded' && readyWhen !== 'initialFlagsLoaded') {
    display.warn(
      "startupOptions.providerReadyWhen must be 'allFlagsLoaded' or 'initialFlagsLoaded'. Using 'allFlagsLoaded'."
    )
  }
  return {
    keyPatterns: selection.keyPatterns,
    readyWhen: readyWhen === 'initialFlagsLoaded' ? 'initialFlagsLoaded' : 'allFlagsLoaded',
    initialFetchTimeoutMs: integerOption(
      options.initialFetchTimeoutMs,
      'initialFetchTimeoutMs',
      0,
      DEFAULT_INITIAL_FETCH_TIMEOUT_MS
    ),
    streamIdleTimeoutMs: integerOption(
      startup?.streamIdleTimeoutMs,
      'startupOptions.streamIdleTimeoutMs',
      1,
      DEFAULT_STREAM_IDLE_TIMEOUT_MS
    ),
  }
}
