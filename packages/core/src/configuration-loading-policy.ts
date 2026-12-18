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
}

const DEFAULT: ConfigurationLoadingPolicy = Object.freeze({ clientReadyOn: 'FETCH' })

function createConfigurationLoadingPolicy(
  clientReadyOn: ConfigurationLoadingPolicy['clientReadyOn'] = 'FETCH'
): ConfigurationLoadingPolicy {
  return clientReadyOn === 'FETCH' ? DEFAULT : Object.freeze({ clientReadyOn })
}

export const ConfigurationLoadingPolicy = Object.freeze({
  /** Preserve the provider's existing fetch/recovery behaviour. */
  DEFAULT,
  /** Build a policy, defaulting clientReadyOn to FETCH when omitted. */
  create: createConfigurationLoadingPolicy,
})
