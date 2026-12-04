import stagingRoot from './staging-root.json'

/** The trust of one flags endpoint: its bundled roots and the host that one leaf SAN entry must equal. */
export interface ChainTrust {
  roots: readonly string[]
  host: string
}

/**
 * Exact HTTPS origins only. Staging only: there is no production root yet. Add aliases with their deployment
 * ownership reviewed; never discover trust from a response or inherit it from an overridden site.
 */
const ENDPOINTS = new Map<string, ChainTrust>([
  ['https://preview.ff-cdn.datad0g.com', { roots: [stagingRoot.certificateDerBase64], host: 'ff-cdn.datad0g.com' }],
])

/** The trust of an endpoint, or undefined for any other endpoint, a custom or proxy one included (fail closed). */
export function chainTrustForEndpoint(endpoint: URL): ChainTrust | undefined {
  return endpoint.protocol !== 'https:' || endpoint.username || endpoint.password
    ? undefined
    : ENDPOINTS.get(endpoint.origin)
}
