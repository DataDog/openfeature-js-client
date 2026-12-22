/**
 * Controls configuration loading during initialisation and context changes.
 * Readiness does not guarantee freshness or the existence of an individual flag.
 */
export interface ConfigurationLoadingPolicy {
  /**
   * CONFIGURATION permits readiness once eligible cached or fetched configuration is installed.
   * FETCH preserves the provider's fetch/recovery path, including existing request suppression.
   * Cache matching, age limits and failed-fetch recovery remain separate provider rules.
   */
  readonly clientReadyOn: 'CONFIGURATION' | 'FETCH'

  /**
   * When a fetched configuration replaces flags that are already in use for the same evaluation context. The default is
   * NEXT_LAUNCH with CONFIGURATION, and IMMEDIATE with FETCH.
   *
   * - IMMEDIATE: the fetched flags replace the flags in use, and the provider emits `ConfigurationChanged`.
   * - NEXT_LAUNCH: the flags in use keep their values. The provider stores the fetched flags for the next page load, and
   *   storing them does not emit `ConfigurationChanged`.
   *
   * With NEXT_LAUNCH, a flag that you turn off stays on in open pages, and a page can stay open for days. With
   * CONFIGURATION, it also stays on in the next page, or after a change of context, that starts from flags stored before
   * the change. Use IMMEDIATE if a change must reach users quickly.
   *
   * With both values, fetched flags apply at once when no usable flags for the evaluation context are in use. Initial
   * flags without a context do not count as flags for the context, so the first response replaces them.
   *
   * A stored response does not renew the flags in use: `staleAfter` and `expireAfter` count from when the flags in use
   * were fetched. When they expire, the provider uses the newest stored response, if it has not expired, and emits
   * `ConfigurationChanged`.
   */
  readonly backgroundUpdates?: 'IMMEDIATE' | 'NEXT_LAUNCH'
}

const DEFAULT: ConfigurationLoadingPolicy = Object.freeze({ clientReadyOn: 'FETCH' })

function createConfigurationLoadingPolicy(
  clientReadyOn: ConfigurationLoadingPolicy['clientReadyOn'] = 'FETCH',
  { backgroundUpdates }: Pick<ConfigurationLoadingPolicy, 'backgroundUpdates'> = {}
): ConfigurationLoadingPolicy {
  if (backgroundUpdates !== undefined) return Object.freeze({ clientReadyOn, backgroundUpdates })
  return clientReadyOn === 'FETCH' ? DEFAULT : Object.freeze({ clientReadyOn })
}

export const ConfigurationLoadingPolicy = Object.freeze({
  /** Preserve the provider's existing fetch/recovery behaviour. */
  DEFAULT,
  /** Build a policy, defaulting clientReadyOn to FETCH when omitted. Without backgroundUpdates, its default applies. */
  create: createConfigurationLoadingPolicy,
})
