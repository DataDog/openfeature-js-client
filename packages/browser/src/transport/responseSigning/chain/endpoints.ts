import stagingRoot from './staging-root.json'

/** The trust of one flags endpoint: its bundled roots and the host that one leaf SAN entry must equal. */
export interface ChainTrust {
  roots: readonly string[]
  host: string
}

/**
 * PINNED ROOTS AND ENDPOINTS: the only trust configuration of the SDK. Each root is a bundled JSON file next to this
 * one, and each endpoint is an exact HTTPS origin with its roots and expected leaf SAN host.
 *
 * Staging only in this release: `staging-root.json`, for https://preview.ff-cdn.datad0g.com. The production change
 * adds a `production-root*.json` file for each production root and one entry for each production endpoint, and changes
 * nothing else. Add aliases with their deployment ownership reviewed; never discover trust from a response or inherit
 * it from an overridden site.
 */
const STAGING_ROOTS = [stagingRoot.certificateDerBase64]
const ENDPOINTS = new Map<string, ChainTrust>([
  ['https://preview.ff-cdn.datad0g.com', { roots: STAGING_ROOTS, host: 'ff-cdn.datad0g.com' }],
])

/** The trust of an endpoint, or undefined for any other endpoint, a custom or proxy one included (fail closed). */
export function chainTrustForEndpoint(endpoint: URL): ChainTrust | undefined {
  return endpoint.protocol !== 'https:' || endpoint.username || endpoint.password
    ? undefined
    : ENDPOINTS.get(endpoint.origin)
}
