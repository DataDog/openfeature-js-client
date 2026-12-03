import stagingRoot from './staging-root.json'

/**
 * Response signing is available only on the Datadog staging site. The staging root in
 * `staging-root.json` is the only bundled trust anchor. There is no production root yet.
 */
export const SIGNING_SITE = 'datad0g.com'

/** The site value that `buildEndpointHost` resolves, with the same default. */
export function isSigningSite(site: string | undefined): boolean {
  return (site || 'datadoghq.com') === SIGNING_SITE
}

// Exact HTTPS origins only, each with its roots and its expected leaf SAN host (`ff-cdn.` + site). Add aliases with
// their deployment ownership reviewed; never discover trust from a response or inherit it from an overridden site.
const ENDPOINTS = new Map([['https://preview.ff-cdn.datad0g.com', 'ff-cdn.datad0g.com']])

/** The expected leaf SAN host of an endpoint, or undefined for a custom or proxy endpoint (fail closed). */
export function endpointHost(endpoint: URL): string | undefined {
  return endpoint.username || endpoint.password ? undefined : ENDPOINTS.get(endpoint.origin)
}

export function bundledRootsForEndpoint(endpoint: URL): readonly string[] {
  return endpointHost(endpoint) ? [stagingRoot.certificateDerBase64] : []
}
