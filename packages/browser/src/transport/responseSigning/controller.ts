import type { FlagsConfiguration } from '@datadog/flagging-core'
import { type EvaluationContext, GeneralError } from '@openfeature/web-sdk'
import type { DebugLogger } from '../../debug'

/**
 * The seam between the flags fetch, the provider and the IndexedDB cache on one side, and response signing on the
 * other. The fetch, the provider and the cache use only this interface. `signingController.ts` implements it with the
 * chain verifier (`chain/`) and the RFC 9421 verifier. The `experimentalResponseSigning` option builds one.
 */

export { signingContextKey } from './context'

/**
 * Experimental. Response signing is in preview. The API can change or be removed in a minor release, based on
 * customer feedback.
 * @experimental
 */
export type ResponseSigningMode = 'off' | 'observe' | 'required'

/**
 * Experimental. Response signing is in preview. The API can change or be removed in a minor release, based on
 * customer feedback.
 * @experimental
 */
export interface ResponseSigningConfiguration {
  /**
   * Default: off. `off` sends ordinary requests and does not load the verifier. `observe` verifies each response and
   * uses its flags even when verification fails, with one warning for each reason code. `required` uses only verified
   * flags, and not `initialFlagsConfiguration` or the persisted cache: a failure makes evaluations return defaults,
   * and the provider changes to ERROR. A proof is valid for at most 5 minutes, and the provider does not refresh on
   * its own: call `OpenFeature.setContext(...)` more often than that. When a proof expires, the next evaluation
   * returns the default and changes the provider to ERROR. When a refresh of the same context fails while its
   * verified flags are still current, the provider keeps them and changes to STALE.
   *
   * The default flags endpoint of each supported site has the pinned root. With a custom or proxy endpoint,
   * `observe` sends ordinary requests with one warning, and `required` fails closed: the provider sends no assignment
   * request.
   */
  mode: ResponseSigningMode
}

export type VerificationFailure =
  | 'unsupported-request'
  | 'unsupported-site'
  | 'unavailable-crypto'
  | 'missing-anchor'
  | 'missing-proof'
  | 'invalid-proof'
  | 'response-too-large'
  | 'invalid-certificate'
  | 'invalid-signature'
  | 'expired-proof'
  // Browser only: the verifier loads as a separate chunk.
  | 'verifier-unavailable'
  // DRAFT: the leaf starts before the signed minimum not-before of its root.
  | 'revoked-certificate'

/**
 * The shared reason-code table of iOS, Android and the browser: what failed, then a fix hint.
 * `revoked-certificate` is a draft rule and keeps its earlier text.
 */
const FAILURES: Record<Exclude<VerificationFailure, 'revoked-certificate'>, [string, string]> = {
  'unsupported-request': [
    'The SDK cannot sign this request shape',
    'Use the default flags endpoint and request options',
  ],
  'unavailable-crypto': ['The platform crypto API is not available', 'Use a secure (HTTPS) context'],
  'missing-anchor': [
    'No trusted root is configured for this site',
    'Use the default flags endpoint without flaggingProxy',
  ],
  'missing-proof': [
    'The response has no signature headers',
    'A proxy, CDN or custom endpoint removed the signature headers, or the organization is not enrolled',
  ],
  'invalid-proof': ['The signature headers are present but not valid', 'A proxy or CDN changed the response headers'],
  'response-too-large': ['The body is larger than the signed size limit', 'Contact Datadog support'],
  'invalid-certificate': [
    'The certificate chain does not chain to the pinned root, or a chain rule fails',
    'The response did not come from Datadog, or the network intercepts TLS. Contact Datadog support',
  ],
  'invalid-signature': ['The signature does not match the request and response', 'The response changed in transit'],
  'expired-proof': ['The proof is expired or not yet valid', 'Check the device clock'],
  'unsupported-site': [
    'Signing is not available on this Datadog site',
    'Use the default flags endpoint of the Datadog site. A custom or proxy endpoint has no pinned root',
  ],
  // Browser only: the verifier loads as a separate chunk.
  'verifier-unavailable': [
    'The response signing verifier did not load',
    'Check that the page can load the SDK chunk files',
  ],
}
/** `Flag response signing failed (<code>): <what failed>. <fix hint>.` The console message of a failure. */
export function signingFailureMessage(reason: VerificationFailure): string {
  if (reason === 'revoked-certificate') return `Response signing: ${reason}`
  const [what, hint] = FAILURES[reason]
  return `Flag response signing failed (${reason}): ${what}. ${hint}.`
}

// Errors contain only fixed diagnostic codes, never request or certificate contents.
export class ResponseVerificationError extends GeneralError {
  constructor(
    readonly reason: VerificationFailure,
    /** The fixed rule code of the check that failed (the corpus `rule_code`). Debug logs only. */
    readonly rule?: string
  ) {
    super(signingFailureMessage(reason))
    Object.setPrototypeOf(this, new.target.prototype)
    this.name = 'ResponseVerificationError'
  }
}

/** The request that the controller prepared. The fetch sends its headers. */
export interface SigningRequest {
  url: string
  method: string
  headers: Headers
  body: Uint8Array
}

/** A verified proof: when it was verified and when it expires, in Unix seconds. */
export interface VerifiedResponse {
  verifiedAt: number
  expiresAt: number
}

export interface ResponseSigningController {
  /** A controller means signing is on: for `off`, pass no controller. */
  readonly mode: Exclude<ResponseSigningMode, 'off'>
  /** The cache key prefix of this signing scope, or undefined when the cache must not persist. */
  cacheNamespace(): Promise<string | undefined>
  /**
   * The signed request for a flags fetch, or undefined to send the request unsigned (observe mode). Async: it loads
   * the verifier chunk and computes the request digest and the root pins.
   */
  prepare(
    url: string,
    headers: Record<string, string>,
    body: string,
    logger?: DebugLogger,
    signal?: AbortSignal
  ): Promise<SigningRequest | undefined>
  /** Read and verify the response. In required mode, a failure throws ResponseVerificationError. */
  read(
    response: Response,
    request: SigningRequest | undefined,
    logger?: DebugLogger,
    bodyReceived?: () => void
  ): Promise<{ json: unknown; proof?: VerifiedResponse }>
  /** Record the proof of a configuration for a context, after the fetch has parsed it. */
  admit(
    config: FlagsConfiguration,
    context: EvaluationContext,
    proof: VerifiedResponse | undefined,
    signal?: AbortSignal,
    logger?: DebugLogger
  ): void
  /** True when the configuration had a proof for this context and the proof has expired. */
  isExpired(config: FlagsConfiguration | undefined, context: EvaluationContext): boolean
  /** True when the configuration has a current proof for this context. */
  isVerified(config: FlagsConfiguration | undefined, context: EvaluationContext): boolean
}
