import type { FlagsConfiguration } from '@datadog/flagging-core'
import { type EvaluationContext, GeneralError } from '@openfeature/web-sdk'
import type { DebugLogger } from '../../debug'

/**
 * The seam between the flags fetch, the provider and the IndexedDB cache on one side, and response signing on the
 * other. The fetch, the provider and the cache use only this interface. No public option builds a controller yet, so
 * only tests pass one. PR C implements it with the chain verifier (`chain/`) and the RFC 9421 verifier.
 */

export { signingContextKey } from './context'

export type ResponseSigningMode = 'off' | 'observe' | 'required'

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

// Errors contain only fixed diagnostic codes, never request or certificate contents.
export class ResponseVerificationError extends GeneralError {
  constructor(readonly reason: VerificationFailure) {
    super(`Response signing: ${reason}`)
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
  readonly mode: ResponseSigningMode
  /** The cache key prefix of this signing scope, or undefined when the cache must not persist. */
  cacheNamespace(): Promise<string | undefined>
  /** The signed request for a flags fetch, or undefined to send the request unsigned (observe mode). */
  prepare(url: string, headers: Record<string, string>, body: string, logger?: DebugLogger): SigningRequest | undefined
  /** Read and verify the response. In required mode, a failure throws ResponseVerificationError. */
  read(
    response: Response,
    request: SigningRequest | undefined,
    logger?: DebugLogger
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
