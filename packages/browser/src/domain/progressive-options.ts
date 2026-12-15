import { display } from '@datadog/browser-core'
import { canonicalizeFlagSelection } from '@datadog/flagging-core'

export interface InitialFlagsOption {
  /** Whole-key globs where only `*` is special. These flags are delivered first. */
  keyPatterns?: string[]
  /** Not used by the precomputed endpoint, which ignores tags. */
  tags?: string[]
}

export interface ProgressiveLoadingOptions {
  initialFlags?: InitialFlagsOption
  /** `initialFlagsLoaded` reports ready when the initial flags arrive. Default `allFlagsLoaded`. */
  providerReadyWhen?: 'allFlagsLoaded' | 'initialFlagsLoaded'
  /** Milliseconds to wait for the first flags before serving cached ones. Default 1000. 0 never serves the cache early. */
  initialFetchTimeoutMs?: number
}

export interface ResolvedProgressiveLoading {
  keyPatterns: string[]
  readyWhen: 'allFlagsLoaded' | 'initialFlagsLoaded'
  initialFetchTimeoutMs: number
}

const DEFAULT_INITIAL_FETCH_TIMEOUT_MS = 1000
let warnedTagsIgnored = false

export function resolveProgressiveLoading(options: ProgressiveLoadingOptions): ResolvedProgressiveLoading | undefined {
  const initial = options.initialFlags
  if (!initial || typeof initial !== 'object') return undefined
  if (initial.tags?.length && !warnedTagsIgnored) {
    warnedTagsIgnored = true
    display.warn('initialFlags.tags is ignored by the precomputed endpoint; only initialFlags.keyPatterns is used.')
  }
  const { selection } = canonicalizeFlagSelection({ keyPatterns: initial.keyPatterns })
  if (!selection?.keyPatterns?.length) return undefined
  const timeout = options.initialFetchTimeoutMs
  return {
    keyPatterns: selection.keyPatterns,
    readyWhen: options.providerReadyWhen === 'initialFlagsLoaded' ? 'initialFlagsLoaded' : 'allFlagsLoaded',
    initialFetchTimeoutMs: typeof timeout === 'number' && timeout >= 0 ? timeout : DEFAULT_INITIAL_FETCH_TIMEOUT_MS,
  }
}
