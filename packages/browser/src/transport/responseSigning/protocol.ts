import type { SigningRequest, VerifiedResponse } from './controller'

/**
 * Response signing parts that the default provider path needs: header names, limits, the clock floors and the
 * failure messages. This module must not import the chain verifier, the RFC 9421 verifier or their ASN.1 libraries:
 * `exchange.ts` loads them as a dynamic chunk only when signing is on.
 */
/**
 * The edge sets this header when it does not sign a response. It is not covered by a signature, so the SDK never acts
 * on it: it goes only to debug logs and observe-mode telemetry.
 */
export const SIGNING_SKIPPED_HEADER = 'x-datadog-feature-flags-signing-skipped'
/**
 * Clock tolerance in seconds. A proof can be issued at most this far in the future. Verified flags stay current
 * after a backward clock step of at most this size. A larger step is handled as proof expiry.
 */
export const CLOCK_TOLERANCE_SECONDS = 30
/**
 * The lowest time, in Unix seconds, that the verifier accepts as the current time. A release build sets it from the
 * release commit time minus a margin (`scripts/lib/buildEnv.js`), so it is never later than the release build. An
 * older device clock cannot make a leaf that expired before the release valid again. It is 0 in dev and test builds.
 */
export const BUILD_FLOOR: number = __BUILD_ENV__BUILD_FLOOR__

/** Milliseconds from a monotonic clock. A wall-clock change does not change it. 0 when it is not available. */
export function monotonicNow(): number {
  return globalThis.performance?.now() ?? 0
}
export const MAX_SIGNED_REQUEST = 1024 * 1024
export const MAX_SIGNED_RESPONSE = 2 * 1024 * 1024

/** The request that the controller signed: the seam request and the SDK's own field lines, as it sends them. */
export interface SignedRequest extends SigningRequest {
  fieldLines: ReadonlyArray<readonly [string, string]>
}

/** The verified proof that the controller keeps for a configuration. */
export interface VerifiedProof extends VerifiedResponse {
  /** max(device clock, build floor, high-water mark) at verification: the time that the checks used. */
  effectiveVerifiedAt: number
  /** performance.now() at verification, so that a wall-clock step cannot extend the proof. */
  verifiedMonotonicMs: number
  issuedAt: number
  /** The pin-sha256 of the root that the chain ended at, as in the `x-dd-feature-flags-signing` anchors list. */
  anchorKey: string
  /** notBefore of the leaf that signed the response, unix seconds. */
  leafNotBefore: number
  /** DRAFT: the signed minimum leaf not-before value, when the response has one. */
  minimumNotBefore?: number
  /** The covered act-on response headers and their verified values. */
  verifiedResponseHeaders: Record<string, string>
}

export { signingFailureMessage } from './controller'

export function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}
export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer))
}
export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}
