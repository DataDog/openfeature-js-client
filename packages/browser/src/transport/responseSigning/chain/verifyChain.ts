import {
  type BundledRoot,
  bundledRoot,
  ChainError,
  type ChainFailure,
  type ChainRule,
  checkProfile,
  cryptoProvider,
  decodeCertificate,
  equal,
  importPublicKey,
  type ParsedCertificate,
  requireCondition,
  spkiPin,
  validSerial,
  verifyChild,
} from './certificate'
import { type ChainTrust, chainTrustForEndpoint } from './endpoints'

/**
 * The response signing certificate chain verifier: leaf -> 1 to 3 intermediates -> a bundled root.
 * INTERNAL: no package entry point exports or imports this module. tsc emits it to cjs/ and esm/, but the
 * exports map does not expose it and the CDN bundle does not include it.
 */

/** Intermediates: index 0 issued the leaf. */
const MAX_INTERMEDIATES = 3
/** The longest leaf validity, notAfter - notBefore, in seconds: 72 h + 5 min. */
const MAX_LEAF_LIFETIME_SECONDS = 259_500

/** The RFC 9421 `created` and `expires` of the proof, Unix seconds. Every certificate validity must contain them. */
export interface ProofWindow {
  created: number
  expires: number
}

export type ChainResult =
  | {
      ok: true
      leaf: ParsedCertificate
      /** The P-256 key of the leaf, for the payload signature. */
      leafKey: CryptoKey
      /**
       * The `pin-sha256` (base64 SHA-256 of the DER SPKI) of the root that the chain ended at, as in the
       * `x-dd-feature-flags-signing` request header.
       */
      anchorKey: string
    }
  | {
      ok: false
      reason: ChainFailure
      /** The code of the first rule that failed: the corpus `rule_code`, or a browser code. */
      rule: ChainRule
    }

/**
 * Verify the chain of a response for `endpoint` at `now` (Unix seconds), with the roots and host of the endpoint
 * table, and the proof window of the signature. An endpoint without an entry has no trust: `unsupported-site`.
 */
export function verifyChain(
  leafDer: Uint8Array,
  intermediateDers: readonly Uint8Array[],
  endpoint: URL,
  now: number,
  window: ProofWindow
): Promise<ChainResult> {
  const trust = chainTrustForEndpoint(endpoint)
  if (!trust) return Promise.resolve({ ok: false, reason: 'unsupported-site', rule: 'unsupported-site' })
  return verifyChainWithTrust(leafDer, intermediateDers, trust, now, window)
}

/** `verifyChain` with explicit roots and host. Exported for tests only; it is not part of the package entry points. */
export async function verifyChainWithTrust(
  leafDer: Uint8Array,
  intermediateDers: readonly Uint8Array[],
  trust: ChainTrust,
  now: number,
  window: ProofWindow
): Promise<ChainResult> {
  try {
    return { ok: true, ...(await checkChain(leafDer, intermediateDers, trust, now, window)) }
  } catch (error) {
    // Any other error is a bug: let it surface.
    if (!(error instanceof ChainError)) throw error
    return { ok: false, reason: error.reason, rule: error.rule }
  }
}

/** The chain rules (PROFILE.md rule 8, with the RC certificate profile), under each bundled root of the endpoint. */
async function checkChain(
  leafDer: Uint8Array,
  intermediateDers: readonly Uint8Array[],
  { roots, host }: ChainTrust,
  now: number,
  window: ProofWindow
): Promise<{ leaf: ParsedCertificate; leafKey: CryptoKey; anchorKey: string }> {
  requireCondition(intermediateDers.length >= 1 && intermediateDers.length <= MAX_INTERMEDIATES, 'chain-count')
  cryptoProvider()
  // Try only the bundled roots; never learn roots from the response. A root that is not canonical base64 is
  // skipped; a root with bad DER fails its encoding rule, as the reference verifier.
  // A loop, not flatMap: the CDN bundle targets ES2018.
  const anchors: BundledRoot[] = []
  for (const root of roots) {
    const anchor = bundledRoot(root)
    if (anchor) anchors.push(anchor)
  }
  requireCondition(anchors.length > 0, 'missing-anchor')
  // The first root that verifies the chain wins. Else report the first failure that is not chain-root, and
  // chain-root only when every root gives it, as Android. With one root, this is that root's failure.
  let failure: ChainError | undefined
  for (const anchorRoot of anchors) {
    try {
      const { leaf, leafKey, anchor } = await checkPath(leafDer, intermediateDers, anchorRoot, host, now, window)
      return { leaf, leafKey, anchorKey: await spkiPin(anchor) }
    } catch (error) {
      if (!(error instanceof ChainError)) throw error
      if (!failure || failure.rule === 'chain-root') failure = error
    }
  }
  throw failure
}

/**
 * The path leaf -> intermediate[0] -> ... -> intermediate[n-1] -> root, with the checks in the order of the corpus
 * reference verifier, so that the first rule that fails is the corpus rule code: the encoding rules of every
 * certificate, the profile of every certificate, the leaf SKI, each link, the names, the leaf lifetime, the time
 * and the serials.
 */
async function checkPath(
  leafDer: Uint8Array,
  intermediateDers: readonly Uint8Array[],
  anchorRoot: BundledRoot,
  host: string,
  now: number,
  { created, expires }: ProofWindow
): Promise<{ leaf: ParsedCertificate; leafKey: CryptoKey; anchor: ParsedCertificate }> {
  const decoded = [leafDer, ...intermediateDers].map(decodeCertificate)
  // The bundled root is decoded once; its encoding failure, if any, comes after those of the response.
  if (anchorRoot instanceof ChainError) throw anchorRoot
  decoded.push(anchorRoot)
  const leaf = checkProfile(decoded[0], 'leaf')
  const intermediates = decoded
    .slice(1, -1)
    .map((certificate, index) => checkProfile(certificate, 'intermediate', index))
  const path = [leaf, ...intermediates, checkProfile(decoded[decoded.length - 1], 'anchor', intermediates.length)]
  // libdd-rc selects the leaf by its SKI, so no other certificate in the chain can have it.
  requireCondition(
    path.slice(1).every(({ ski }) => !equal(ski, leaf.ski)),
    'key-identifier'
  )
  for (let index = 0; index + 1 < path.length; index++) {
    await verifyChild(path[index], path[index + 1], index + 2 === path.length ? 'chain-root' : 'chain-link')
  }
  // Each SAN name is inside one permitted subtree of each name-constrained intermediate.
  requireCondition(
    intermediates.every(
      ({ permitted }) =>
        !permitted || leaf.names!.every((name) => permitted.some((tree) => name === tree || name.endsWith(`.${tree}`)))
    ),
    'name-constraints-permitted'
  )
  requireCondition(leaf.names!.includes(host), 'leaf-site-host')
  // As the edge and the issuance policy: a leaf lives at most 72 h, plus 5 min of backdating. Leaf only.
  requireCondition(leaf.notAfter - leaf.notBefore <= MAX_LEAF_LIFETIME_SECONDS, 'leaf-lifetime')
  // not_before <= now < not_after, not_before <= created, expires <= not_after, for every certificate.
  requireCondition(
    path.every(
      ({ notBefore, notAfter }) => now >= notBefore && now < notAfter && created >= notBefore && expires <= notAfter
    ),
    'certificate-time'
  )
  requireCondition(path.every(validSerial), 'certificate-serial')
  // WebCrypto rejects a leaf point that is not on the curve: a certificate failure, not a later signature failure.
  return { leaf, leafKey: await importPublicKey(leaf, 'certificate-encoding'), anchor: path[path.length - 1] }
}
