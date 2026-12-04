import type { ChainTrust } from './chain/endpoints'
import { SIGNING_HEADER, signingHeaderValueForTrust } from './chain/signingHeader'
import { ResponseVerificationError } from './controller'
import { hex, type SignedRequest, sha256, utf8 } from './protocol'
import {
  ACCEPT_SIGNATURE_HEADER,
  CONTENT_DIGEST_HEADER,
  REQUESTED_COMPONENTS,
  SIGNATURE_ALG,
  SIGNATURE_LABEL,
  SIGNATURE_TAG,
} from './rfc9421'

/** The PROFILE.md Accept-Signature value for a nonce. */
export function acceptSignature(nonce: string): string {
  const list = REQUESTED_COMPONENTS.map(({ name, req }) => `"${name}"${req ? ';req' : ''}`).join(' ')
  return `${SIGNATURE_LABEL}=(${list});nonce="${nonce}";tag="${SIGNATURE_TAG}";alg="${SIGNATURE_ALG}"`
}

/** RFC 9530 Content-Digest of the exact request body bytes. The SDK does not compress the request body. */
export async function contentDigest(body: Uint8Array): Promise<string> {
  return `sha-256=:${btoa(String.fromCharCode(...(await sha256(body))))}:`
}

/**
 * The signed request. The SDK's own copy keeps each field line in lowercase, so that the verifier builds the base
 * from what the SDK sent. The `x-dd-feature-flags-signing` hint lists the pins of `trust`; it is not a covered
 * component.
 */
export async function signedRequest(
  url: string,
  headers: Record<string, string>,
  body: string,
  trust: ChainTrust
): Promise<SignedRequest> {
  const lines: Array<[string, string]> = []
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase()
    // Case-distinct object keys become duplicate HTTP fields, even if Headers later coalesces them.
    if (lines.some(([existing]) => existing === name))
      throw new ResponseVerificationError('unsupported-request', 'duplicate-request-header')
    // The SDK sets these headers itself.
    if (name === ACCEPT_SIGNATURE_HEADER || name === CONTENT_DIGEST_HEADER || name === SIGNING_HEADER)
      throw new ResponseVerificationError('unsupported-request', 'accept-signature')
    lines.push([name, value])
  }
  if (!globalThis.crypto?.subtle || !globalThis.crypto.getRandomValues)
    throw new ResponseVerificationError('unavailable-crypto', 'unavailable-crypto')
  const bytes = utf8(body)
  const nonce = hex(globalThis.crypto.getRandomValues(new Uint8Array(16)))
  lines.push([ACCEPT_SIGNATURE_HEADER, acceptSignature(nonce)], [CONTENT_DIGEST_HEADER, await contentDigest(bytes)])
  const hint = await signingHeaderValueForTrust(trust)
  if (hint) lines.push([SIGNING_HEADER, hint])
  // No transport override: the edge buffers a response that it signs, so the SDK never sends X-stream.
  return { url, method: 'POST', headers: new Headers(lines), body: bytes, fieldLines: lines }
}
