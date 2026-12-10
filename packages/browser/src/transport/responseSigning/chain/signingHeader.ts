import { bundledRoot, ChainError, spkiPin } from './certificate'
import { type ChainTrust, chainTrustForEndpoint } from './endpoints'

/**
 * The `x-dd-feature-flags-signing` request header: the profiles this build verifies and the `pin-sha256` of each
 * bundled root of the endpoint, in pin order. An RFC 9651 dictionary, the same for every install of a build. It is a
 * hint, not a covered component: the client verifies against its own pins whatever the edge does with it.
 * INTERNAL: no package entry point exports or imports this module. tsc emits it to cjs/ and esm/, but the
 * exports map does not expose it and the CDN bundle does not include it.
 */
export const SIGNING_HEADER = 'x-dd-feature-flags-signing'
const PROFILES = ['feature-flags-v1']

/**
 * The `x-dd-feature-flags-signing` value for `endpoint`, or undefined for an endpoint without trust or without a
 * decodable root.
 */
export async function signingHeaderValue(endpoint: URL): Promise<string | undefined> {
  const trust = chainTrustForEndpoint(endpoint)
  return trust && signingHeaderValueForTrust(trust)
}

/** The `x-dd-feature-flags-signing` value for these roots, or undefined when no root decodes. */
export async function signingHeaderValueForTrust(trust: ChainTrust): Promise<string | undefined> {
  const pins: string[] = []
  for (const root of trust.roots) {
    // A root that fails decodeBase64 or the certificate encoding rules gets no pin. verifyChain skips only the
    // first kind; with the second, that root fails its encoding rule.
    const decoded = bundledRoot(root)
    if (!decoded || decoded instanceof ChainError) continue
    try {
      pins.push(await spkiPin(decoded))
    } catch (error) {
      // Without WebCrypto there is no pin either.
      if (!(error instanceof ChainError)) throw error
    }
  }
  if (pins.length === 0) return undefined
  return `profiles=(${PROFILES.map((profile) => `"${profile}"`).join(' ')}), anchors=(${pins.map((pin) => `:${pin}:`).join(' ')})`
}
