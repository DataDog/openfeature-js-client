/** The trust of one flags endpoint: its bundled roots and the host that one leaf SAN entry must equal. */
export interface ChainTrust {
  roots: readonly string[]
  host: string
}

/**
 * Exact HTTPS origins only. Every endpoint pins the one Remote Config root R1 (`root.json`) and names its own leaf
 * SAN host. Add an endpoint only after its DC serves signed responses. Add aliases with their deployment ownership
 * reviewed; never discover trust from a response or inherit it from an overridden site. The precompute host
 * `compute.ff-cdn.<site>` and the legacy host `preview.ff-cdn.<site>` share the signing leaf of their DC.
 */
/**
 * The name of the Remote Config root R1 in `roots`. `bundledRoot`, in the verifier chunk, reads its certificate from
 * `root.json`, so the main file does not carry it. The name ends with the first 16 hex digits of the SHA-256 of the
 * root DER, so a new root gets a new name, and a new cache namespace.
 */
export const R1_ROOT = 'remote-config-r1-dd6943ca4f8395eb'
const ROOTS = [R1_ROOT]
const ENDPOINTS = new Map<string, ChainTrust>([
  ['https://compute.ff-cdn.datad0g.com', { roots: ROOTS, host: 'ff-cdn.datad0g.com' }],
  ['https://preview.ff-cdn.datad0g.com', { roots: ROOTS, host: 'ff-cdn.datad0g.com' }],
  ['https://compute.ff-cdn.ap1.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.ap1.datadoghq.com' }],
  ['https://preview.ff-cdn.ap1.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.ap1.datadoghq.com' }],
  ['https://compute.ff-cdn.ap2.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.ap2.datadoghq.com' }],
  ['https://preview.ff-cdn.ap2.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.ap2.datadoghq.com' }],
  ['https://compute.ff-cdn.uk1.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.uk1.datadoghq.com' }],
  ['https://preview.ff-cdn.uk1.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.uk1.datadoghq.com' }],
  ['https://compute.ff-cdn.datadoghq.eu', { roots: ROOTS, host: 'ff-cdn.datadoghq.eu' }],
  ['https://preview.ff-cdn.datadoghq.eu', { roots: ROOTS, host: 'ff-cdn.datadoghq.eu' }],
  ['https://compute.ff-cdn.us5.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.us5.datadoghq.com' }],
  ['https://preview.ff-cdn.us5.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.us5.datadoghq.com' }],
  ['https://compute.ff-cdn.us3.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.us3.datadoghq.com' }],
  ['https://preview.ff-cdn.us3.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.us3.datadoghq.com' }],
  ['https://compute.ff-cdn.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.datadoghq.com' }],
  ['https://preview.ff-cdn.datadoghq.com', { roots: ROOTS, host: 'ff-cdn.datadoghq.com' }],
])

/** The trust of an endpoint, or undefined for any other endpoint, a custom or proxy one included (fail closed). */
export function chainTrustForEndpoint(endpoint: URL): ChainTrust | undefined {
  return endpoint.protocol !== 'https:' || endpoint.username || endpoint.password
    ? undefined
    : ENDPOINTS.get(endpoint.origin)
}
