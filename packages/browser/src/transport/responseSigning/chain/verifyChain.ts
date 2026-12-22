import {
  type BundledRoot,
  bundledRoot,
  ChainError,
  type ChainFailure,
  type ChainRule,
  cacheIdentifier,
  checkNameConstraints,
  checkProfile,
  cryptoProvider,
  type DecodedCertificate,
  decodeCertificate,
  equal,
  hasSiteHost,
  importPublicKey,
  type ParsedCertificate,
  requireCondition,
  spkiPin,
  subjectKeyIdentifier,
  validSerial,
  verifyChild,
} from './certificate'
import { type ChainTrust, chainTrustForEndpoint } from './endpoints'

/**
 * The response signing certificate chain verifier: leaf -> intermediates -> a bundled root, with the path that
 * libdd-rc builds from up to 6 sent intermediates.
 * INTERNAL: no package entry point exports or imports this module. tsc emits it to cjs/ and esm/, but the
 * exports map does not expose it and the CDN bundle does not include it.
 */

/** The chain header entries, and the intermediates of a built path (libdd-rc `MAX_INTERMEDIATES`). */
const MAX_INTERMEDIATES = 6
/**
 * The longest leaf validity, notAfter - notBefore, in seconds: 120 days + 5 min. It was 72 h; it is 120 days until
 * the leaf rotator ships.
 */
const MAX_LEAF_LIFETIME_SECONDS = 120 * 86_400 + 300

/**
 * The RFC 9421 `created` and `expires` of the proof, Unix seconds. The validity of the leaf and of each intermediate
 * must contain them. webpki does not check the validity of the pinned root.
 */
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
  // skipped here, and missing-anchor means none is left. checkPath skips a root with bad DER, unless no root
  // decodes: then the first one fails its encoding rule, as in the reference verifier.
  // A loop, not flatMap: the CDN bundle targets ES2018.
  const anchors: BundledRoot[] = []
  for (const root of roots) {
    const anchor = bundledRoot(root)
    if (anchor) anchors.push(anchor)
  }
  requireCondition(anchors.length > 0, 'missing-anchor')
  const { leaf, leafKey, anchor } = await checkPath(leafDer, intermediateDers, anchors, host, now, window)
  return { leaf, leafKey, anchorKey: await spkiPin(anchor) }
}

/** A Map key for a key identifier. */
const identifierKey = (identifier: Uint8Array) =>
  Array.from(identifier, (byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * The path leaf -> intermediate[0] -> ... -> intermediate[n-1] -> root, built as libdd-rc builds it, with the checks
 * in the order of the corpus reference verifier (`validate_chain`), so that the first rule that fails is the corpus
 * rule code.
 *
 * libdd-rc reads every sent certificate (`cacheIdentifier`) and caches it by its SKI (a later one replaces an earlier
 * one with the same SKI). A byte-identical copy of the leaf is the leaf. From the leaf, libdd-rc follows each AKI to
 * the cached certificate with that SKI, until an AKI is the SKI of the pinned root. So the sent order does not
 * matter, and a copy of the root is not used. Then: each link, the name constraints and the site host, the leaf
 * lifetime, the time, the read of each entry that is not on the path, and the serials.
 */
async function checkPath(
  leafDer: Uint8Array,
  intermediateDers: readonly Uint8Array[],
  anchorRoots: readonly BundledRoot[],
  host: string,
  now: number,
  { created, expires }: ProofWindow
): Promise<{ leaf: ParsedCertificate; leafKey: CryptoKey; anchor: ParsedCertificate }> {
  const leaf = checkProfile(decodeCertificate(leafDer), 'leaf')
  // libdd-rc has one set of roots: the path ends at the first root whose SKI is the next AKI. A bundled root that
  // does not decode is skipped; when none decodes, its failure is the result.
  const anchors: { decoded: DecodedCertificate; ski?: Uint8Array }[] = []
  let anchorFailure: ChainError | undefined
  for (const root of anchorRoots) {
    if (root instanceof ChainError) {
      if (!anchorFailure) anchorFailure = root
      continue
    }
    anchors.push({ decoded: root, ski: undefined })
  }
  if (anchors.length === 0) throw anchorFailure
  const cache = new Map<string, Uint8Array>()
  // A read failure counts only when the path needs a certificate that is not in the cache.
  let undecoded: ChainError | undefined
  for (const der of intermediateDers) {
    if (equal(der, leafDer)) continue
    let ski: Uint8Array | undefined
    try {
      ski = cacheIdentifier(der)
    } catch (error) {
      if (!(error instanceof ChainError)) throw error
      if (!undecoded) undecoded = error
      continue
    }
    if (ski) cache.set(identifierKey(ski), der)
  }
  for (const anchor of anchors) anchor.ski = subjectKeyIdentifier(anchor.decoded)
  const anchorFor = (aki: Uint8Array) => anchors.find(({ ski }) => ski && equal(aki, ski))
  // libdd-rc selects the leaf by its SKI, so no cached certificate can have it.
  requireCondition(!cache.has(identifierKey(leaf.ski)), 'key-identifier')
  const intermediates: ParsedCertificate[] = []
  let current = leaf
  let anchor = anchorFor(current.aki)
  while (!anchor) {
    requireCondition(intermediates.length < MAX_INTERMEDIATES, 'chain-count')
    const issuer = cache.get(identifierKey(current.aki))
    if (!issuer && undecoded) throw undecoded
    requireCondition(issuer, 'key-identifier')
    current = checkProfile(decodeCertificate(issuer), 'intermediate', intermediates.length)
    intermediates.push(current)
    anchor = anchorFor(current.aki)
  }
  const root = checkProfile(anchor.decoded, 'anchor')
  const path = [leaf, ...intermediates, root]
  for (let index = 0; index + 1 < path.length; index++) {
    await verifyChild(path[index], path[index + 1], index + 2 === path.length ? 'chain-root' : 'chain-link')
  }
  // The nameConstraints of each intermediate and of the pinned root apply to each certificate below it on the path.
  for (let index = 1; index < path.length; index++) {
    const { constraints } = path[index]
    if (!constraints) continue
    for (let below = 0; below < index; below++) checkNameConstraints(constraints, path[below], below === 0)
  }
  requireCondition(hasSiteHost(leaf, host), 'leaf-site-host')
  // A leaf lives at most 120 days, plus 5 min of backdating, until the leaf rotator ships. Leaf only.
  requireCondition(leaf.notAfter - leaf.notBefore <= MAX_LEAF_LIFETIME_SECONDS, 'leaf-lifetime')
  // not_before <= now <= not_after (RFC 5280 section 4.1.2.5 includes notAfter), not_before <= created and
  // expires <= not_after, for the leaf and each intermediate. webpki does not check the validity of a trust anchor.
  requireCondition(
    path
      .slice(0, -1)
      .every(
        ({ notBefore, notAfter }) => now >= notBefore && now <= notAfter && created >= notBefore && expires <= notAfter
      ),
    'certificate-time'
  )
  // libdd-rc reads every sent entry before it builds the path, and one read error rejects the whole cert push. So an
  // entry that is not on the path, or that a later entry replaced, must pass the read and have an SKI and an AKI.
  for (const der of intermediateDers) {
    if (!intermediates.some((item) => equal(item.der, der))) requireCondition(cacheIdentifier(der), 'key-identifier')
  }
  requireCondition(path.every(validSerial), 'certificate-serial')
  // WebCrypto rejects a leaf point that is not on the curve: a certificate failure, not a later signature failure.
  return { leaf, leafKey: await importPublicKey(leaf, 'certificate-encoding'), anchor: root }
}
