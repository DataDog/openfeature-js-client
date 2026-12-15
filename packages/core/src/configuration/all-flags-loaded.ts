/**
 * How the full configuration ended up, as reported by the provider's `allFlagsLoaded()`:
 * - `complete`: the stream's end record arrived.
 * - `partial`: the stream ended without its end record, after the initial flags.
 * - `cached`: a cached configuration was served because the fetch failed or timed out.
 * - `superseded`: the context changed or the provider closed first.
 * - `failed`: cold start with no configuration.
 */
export type AllFlagsLoadedOutcome = 'complete' | 'partial' | 'cached' | 'superseded' | 'failed'

export type AllFlagsLoadedTracker = {
  /** Resolves once with the first outcome settled. Never rejects. */
  readonly promise: Promise<AllFlagsLoadedOutcome>
  readonly outcome: AllFlagsLoadedOutcome | undefined
  /** Returns whether this call decided the outcome; later calls change nothing. */
  settle(outcome: AllFlagsLoadedOutcome): boolean
}

export function createAllFlagsLoadedTracker(): AllFlagsLoadedTracker {
  let outcome: AllFlagsLoadedOutcome | undefined
  let resolve!: (value: AllFlagsLoadedOutcome) => void
  const promise = new Promise<AllFlagsLoadedOutcome>((resolver) => {
    resolve = resolver
  })
  return {
    promise,
    get outcome() {
      return outcome
    },
    settle(next) {
      if (outcome !== undefined) return false
      outcome = next
      resolve(next)
      return true
    },
  }
}

/** The outcome of a stream that was read to its end, from whether its end record arrived. */
export const streamEndOutcome = (sawEndRecord: boolean): AllFlagsLoadedOutcome => (sawEndRecord ? 'complete' : 'partial')
