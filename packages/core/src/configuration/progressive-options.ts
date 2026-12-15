/** `initialFlagsLoaded` reports ready when the initial flags arrive. Default `allFlagsLoaded`. */
export type ProviderReadyWhen = 'allFlagsLoaded' | 'initialFlagsLoaded'

export interface InitialFlags {
  /** Whole-key globs where only `*` is special. These flags are delivered first. */
  keyPatterns?: string[]
  /** Exact tags. These flags are delivered first. */
  tags?: string[]
}

export interface StartupOptions {
  /** Off by default. Flags that match are delivered first. */
  initialFlags?: InitialFlags
  /** Default `allFlagsLoaded`. */
  providerReadyWhen?: ProviderReadyWhen
  /** A stream is treated as cut after this long without data. Default 10000. */
  streamIdleTimeoutMs?: number
  /**
   * Milliseconds before an unready provider reports an error. Reading continues, and the provider is ready when the
   * flags that make it ready arrive. Default 5000. 0 never reports.
   */
  initTimeoutMs?: number
}
