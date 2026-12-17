/**
 * Startup readiness policy.
 * The browser provider retains this policy but does not apply it yet.
 * Readiness does not guarantee freshness or the existence of an individual flag.
 */
export interface ClientReadyPolicy {
  readonly readiness:
    /** Complete startup without waiting for configuration. */
    | { readonly type: 'IMMEDIATE' }
    /** A successful fetch or an accepted cached configuration completes startup. */
    | {
        readonly type: 'ON_CONFIGURATION'
        /**
         * Applies only to cached configuration; a successful fetch always qualifies.
         * BEFORE_CONTEXT permits the cached configuration and context before the initial
         * call to `setEvaluationContext`.
         * FULL_MATCH compares the targeting key and all attributes.
         * TARGETING_KEY_MATCH permits different attributes but retains the cached
         * configuration's originating context.
         */
        readonly cacheAcceptance: CacheAcceptance
      }
    /** Complete startup through the initial fetch path and its existing recovery rules. */
    | { readonly type: 'ON_FETCH' }
}

type CacheAcceptance = 'BEFORE_CONTEXT' | 'FULL_MATCH' | 'TARGETING_KEY_MATCH'
type Readiness = ClientReadyPolicy['readiness']['type']

const DEFAULT: ClientReadyPolicy = Object.freeze({
  readiness: Object.freeze({ type: 'ON_FETCH' as const }),
})

function createClientReadyPolicy(
  readiness: Readiness = 'ON_FETCH',
  cacheAcceptance: CacheAcceptance = 'FULL_MATCH'
): ClientReadyPolicy {
  if (readiness === 'ON_FETCH') return DEFAULT
  const resolvedReadiness: ClientReadyPolicy['readiness'] =
    readiness === 'ON_CONFIGURATION' ? { type: readiness, cacheAcceptance } : { type: readiness }
  return Object.freeze({
    readiness: Object.freeze(resolvedReadiness),
  })
}

/** Defining or supplying a policy does not change provider behaviour yet. */
export const ClientReadyPolicy = Object.freeze({
  /** Startup through the initial fetch path with the provider's existing recovery rules. */
  DEFAULT,
  /** Build a policy using ON_FETCH and cache-only FULL_MATCH defaults. */
  create: createClientReadyPolicy,
})
