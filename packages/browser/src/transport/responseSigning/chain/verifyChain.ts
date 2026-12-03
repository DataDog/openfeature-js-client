import {
  ChainError,
  type ChainFailure,
  cryptoProvider,
  decodeBase64,
  equal,
  importPublicKey,
  MAX_CERTIFICATE,
  MAX_PATH_LENGTH,
  type ParsedCertificate,
  parseCertificate,
  requireCondition,
  verifyChild,
} from './certificate'
import { type ChainTrust, chainTrustForEndpoint } from './endpoints'

/**
 * The response signing certificate chain verifier: leaf -> 1 to 3 intermediates -> a bundled root.
 * INTERNAL: no package entry point exports or imports this module, so it is not in a published bundle.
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
      /** SHA-256 hex of the DER of the root that the chain ended at. */
      anchorKey: string
    }
  | {
      ok: false
      reason: ChainFailure
      /** The fixed rule code of the check that failed (the corpus `rule_code`, or `chain`). */
      rule: string
    }

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await cryptoProvider().subtle.digest('SHA-256', new Uint8Array(bytes).buffer))
  return Array.from(digest, (value) => value.toString(16).padStart(2, '0')).join('')
}

/**
 * Verify the chain of a response for `endpoint` at `now` (Unix seconds), with the roots and host of the endpoint
 * table. An endpoint without an entry has no trust: `missing-anchor`. The proof window defaults to `now`.
 */
export function verifyChain(
  leafDer: Uint8Array,
  intermediateDers: readonly Uint8Array[],
  endpoint: URL,
  now: number,
  window: ProofWindow = { created: now, expires: now }
): Promise<ChainResult> {
  const trust = chainTrustForEndpoint(endpoint)
  if (!trust) return Promise.resolve({ ok: false, reason: 'missing-anchor', rule: 'missing-anchor' })
  return verifyChainWithTrust(leafDer, intermediateDers, trust, now, window)
}

/** `verifyChain` with explicit roots and host. Exported for tests only; it is not part of the package entry points. */
export async function verifyChainWithTrust(
  leafDer: Uint8Array,
  intermediateDers: readonly Uint8Array[],
  trust: ChainTrust,
  now: number,
  window: ProofWindow = { created: now, expires: now }
): Promise<ChainResult> {
  try {
    return { ok: true, ...(await checkChain(leafDer, intermediateDers, trust, now, window)) }
  } catch (error) {
    // Any other error is a bug: let it surface.
    if (!(error instanceof ChainError)) throw error
    return { ok: false, reason: error.reason, rule: error.rule }
  }
}

/** The chain, anchor and time rules (PROFILE.md rule 8, with the RC certificate profile). */
async function checkChain(
  leafDer: Uint8Array,
  intermediateDers: readonly Uint8Array[],
  { roots, host }: ChainTrust,
  now: number,
  { created, expires }: ProofWindow
): Promise<{ leaf: ParsedCertificate; leafKey: CryptoKey; anchorKey: string }> {
  /** not_before <= now < not_after, not_before <= created, expires <= not_after. */
  const current = ({ notBefore, notAfter }: ParsedCertificate) =>
    now >= notBefore && now < notAfter && created >= notBefore && expires <= notAfter
  cryptoProvider()
  requireCondition(leafDer.length <= MAX_CERTIFICATE, 'invalid-proof', 'certificate-size')
  requireCondition(
    intermediateDers.length >= 1 && intermediateDers.length <= MAX_INTERMEDIATES,
    'invalid-proof',
    'chain-count'
  )
  requireCondition(
    intermediateDers.every((der) => der.length <= MAX_CERTIFICATE),
    'invalid-proof',
    'certificate-size'
  )
  const leaf = parseCertificate(leafDer, 'leaf')
  // As the edge and the issuance policy: a leaf lives at most 72 h, plus 5 min of backdating. Leaf only.
  requireCondition(leaf.notAfter - leaf.notBefore <= MAX_LEAF_LIFETIME_SECONDS)
  const intermediates = intermediateDers.map((der, index) => parseCertificate(der, 'intermediate', index))
  // libdd-rc selects the leaf by its SKI, so no other certificate in the chain can have it.
  requireCondition(intermediates.every(({ ski }) => !equal(ski, leaf.ski)))
  // Each SAN name is inside one permitted subtree of each name-constrained intermediate, and one name is the host.
  requireCondition(
    intermediates.every(
      ({ permitted }) =>
        !permitted || leaf.names!.every((name) => permitted.some((tree) => name === tree || name.endsWith(`.${tree}`)))
    ) && leaf.names!.includes(host)
  )
  // Path: leaf -> intermediate[0] -> ... -> intermediate[n-1] -> bundled root. Every link is checked.
  await verifyChild(leaf, intermediates[0])
  for (let index = 0; index + 1 < intermediates.length; index++) {
    await verifyChild(intermediates[index], intermediates[index + 1])
  }
  const last = intermediates[intermediates.length - 1]
  let anchorKey: string | undefined
  /** A root links to the chain, but the time or the proof window is outside its validity. */
  let anchorOutsideValidity = false
  /** A bundled root is larger than 4096 bytes. */
  let anchorTooLarge = false
  for (const root of roots) {
    try {
      const candidateDer = decodeBase64(root, Number.MAX_SAFE_INTEGER)
      if (candidateDer.length > MAX_CERTIFICATE) {
        anchorTooLarge = true
        continue
      }
      const candidate = parseCertificate(candidateDer, 'anchor')
      requireCondition(
        (candidate.pathLength === undefined ||
          (candidate.pathLength >= intermediates.length && candidate.pathLength <= MAX_PATH_LENGTH)) &&
          !equal(candidate.ski, leaf.ski)
      )
      await verifyChild(last, candidate)
      if (current(candidate)) {
        anchorKey = await sha256Hex(candidateDer)
        break
      }
      anchorOutsideValidity = true
    } catch (error) {
      // Try only the bundled roots; never learn roots from the response.
      if (!(error instanceof ChainError)) throw error
    }
  }
  requireCondition(anchorKey !== undefined || !anchorOutsideValidity, 'expired-proof', 'certificate-time')
  requireCondition(anchorKey !== undefined || !anchorTooLarge, 'invalid-proof', 'certificate-size')
  requireCondition(anchorKey !== undefined)
  for (const certificate of [leaf, ...intermediates]) {
    requireCondition(current(certificate), 'expired-proof', 'certificate-time')
  }
  // WebCrypto rejects a leaf point that is not on the curve: a certificate failure, not a later signature failure.
  return { leaf, leafKey: await importPublicKey(leaf), anchorKey }
}
