/** `initialFlagsLoaded` reports ready when the initial flags arrive. Default `allFlagsLoaded`. */
export type ProviderReadyWhen = 'allFlagsLoaded' | 'initialFlagsLoaded'

export interface InitialFlags {
  /** Whole-key globs where only `*` is special. These flags are delivered first. */
  keyPatterns?: string[]
  /** Exact tags. These flags are delivered first. */
  tags?: string[]
}
