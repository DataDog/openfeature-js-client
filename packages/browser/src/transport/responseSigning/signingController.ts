import { display } from '@datadog/browser-core'
import { type FlagsConfiguration, parsePrecomputedConfigurationJson } from '@datadog/flagging-core'
import type { EvaluationContext } from '@openfeature/web-sdk'
import { type DebugLogger, NO_DEBUG } from '../../debug'
import { buildConfigurationUrl, type ConfigurationEndpointOptions } from '../configurationEndpoint'
import { type ChainTrust, chainTrustForEndpoint } from './chain/endpoints'
import { signingContextKey } from './context'
import {
  type ResponseSigningController,
  type ResponseSigningMode,
  ResponseVerificationError,
  type SigningRequest,
  type VerificationFailure,
} from './controller'
import {
  CLOCK_TOLERANCE_SECONDS,
  hex,
  monotonicNow,
  type SignedRequest,
  sha256,
  signingFailureMessage,
  utf8,
  type VerifiedProof,
} from './protocol'

type Exchange = typeof import('./exchange')

/** Required mode fails closed with this message when the verifier chunk does not load. */
export const VERIFIER_UNAVAILABLE_MESSAGE = signingFailureMessage('verifier-unavailable')
/** The longest time that a request waits for the verifier chunk. A later load still serves the next request. */
export const VERIFIER_LOAD_TIMEOUT_MS = 5000

const OBSERVE_UNSUPPORTED_SITE_MESSAGE = `${signingFailureMessage('unsupported-site')} Flags are not verified, and requests are sent without signing.`

/** The controller options that `experimentalResponseSigning` gives, and test-only trust. */
export interface SigningControllerOptions {
  mode: ResponseSigningMode
  /** @internal Tests only: roots and host instead of the endpoint table. */
  trust?: ChainTrust
}

/**
 * The response signing controller of a provider: the endpoint gate, the signed request, the verifier chunk, and the
 * verified proof of each configuration. Undefined in mode `off`, and in mode `observe` on an endpoint without trust.
 * Mode `required` on an endpoint without trust fails closed: every flags request throws `unsupported-site`.
 */
export function createResponseSigningController(
  options: SigningControllerOptions,
  scope: ConfigurationEndpointOptions & Record<string, unknown> = {},
  debug: DebugLogger = NO_DEBUG
): ResponseSigningController | undefined {
  const { mode } = options
  debug.event('signing.configured', () => ({ mode }))
  if (!['off', 'observe', 'required'].includes(mode)) {
    debug.event('init.failed', () => ({ field: 'experimentalResponseSigning.mode', reason: 'invalid_signing_mode' }))
    throw new Error('experimentalResponseSigning.mode must be off, observe, or required')
  }
  if (mode === 'off') return undefined
  // Only an exact endpoint of the table has trust. A custom or proxy endpoint has none, so it is unsupported.
  const endpoint = buildConfigurationUrl(scope, 'precomputed')
  const trust = options.trust ?? chainTrustForEndpoint(endpoint)
  if (!trust) {
    debug.event('signing.unavailable', () => ({
      mode,
      reason: 'unsupported-site',
      action: mode === 'required' ? 'reject_all_requests' : 'send_unsigned_request',
    }))
    if (mode === 'observe') {
      display.warn(OBSERVE_UNSUPPORTED_SITE_MESSAGE)
      return undefined
    }
    display.error(signingFailureMessage('unsupported-site'))
  }
  debug.event('signing.trust', () => ({ mode, trustAnchorCount: trust?.roots.length ?? 0 }))
  if (trust && !trust.roots.length) {
    // No root can verify a response. Required fails closed now; observe sends ordinary requests without the chunk.
    debug.event('signing.unavailable', () => ({
      mode,
      reason: 'missing-anchor',
      action: mode === 'required' ? 'reject_provider' : 'send_unsigned_request',
    }))
    if (mode === 'required') throw new ResponseVerificationError('missing-anchor')
    display.warn(`${signingFailureMessage('missing-anchor')} Flags are not verified.`)
    return undefined
  }
  // The verifier loads as a dynamic chunk while signing is experimental. Load it now, in parallel with the first
  // request. A failed load is tried again on the next request.
  let exchange: Promise<Exchange> | undefined
  function loadExchange(): Promise<Exchange> {
    exchange ??= import('./exchange').catch((error: unknown) => {
      exchange = undefined
      throw error
    })
    return exchange
  }
  if (trust) loadExchange().catch(() => undefined)
  /**
   * A stalled chunk must not hold the assignment request. A cancelled request stops waiting at once; the shared chunk
   * load continues for later requests.
   */
  function loadExchangeWithin(ms: number, signal?: AbortSignal): Promise<Exchange> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const stop = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('verifier load timed out')), ms)
      onAbort = () => reject(signal?.reason)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    return Promise.race([loadExchange(), stop]).finally(() => {
      clearTimeout(timer)
      if (onAbort) signal?.removeEventListener('abort', onAbort)
    })
  }
  // Observe mode warns once for each reason code, so that failures are visible without debug mode.
  const reported = new Set<VerificationFailure>()
  function reportObserved(reason: VerificationFailure): undefined {
    if (!reported.has(reason)) {
      reported.add(reason)
      display.warn(`${signingFailureMessage(reason)} Flags are not verified.`)
    }
    return undefined
  }
  type Proof = Pick<
    VerifiedProof,
    'expiresAt' | 'verifiedAt' | 'effectiveVerifiedAt' | 'issuedAt' | 'verifiedMonotonicMs'
  > & {
    /** Set when a check sees the time at or past expires-at. It is never cleared. */
    deadlinePassed?: boolean
  }
  const verified = new WeakMap<FlagsConfiguration, Proof & { context: string }>()
  /**
   * A proof is current from its verification time until expires-at. Expiry uses
   * max(device clock, max(effective verification time, issued-at) + monotonic time since verification), so a
   * wall-clock step back, also one inside the tolerance, cannot extend the proof. When a check sees the deadline, the
   * proof stays expired, even if the clock moves back. A backward step of at most CLOCK_TOLERANCE_SECONDS keeps the
   * proof current. A larger step before the deadline is handled as expiry, and the proof is current again when the
   * clock returns into the window.
   */
  function outsideValidity(proof: Proof): boolean {
    if (proof.deadlinePassed) return true
    const now = Date.now() / 1000
    const elapsed = Math.max(0, (monotonicNow() - proof.verifiedMonotonicMs) / 1000)
    const start = Math.max(proof.effectiveVerifiedAt, proof.issuedAt)
    if (proof.expiresAt <= Math.max(now, start + elapsed)) {
      proof.deadlinePassed = true
      return true
    }
    return proof.verifiedAt > now + CLOCK_TOLERANCE_SECONDS
  }
  // Evaluations pass the provider's own context snapshot, so its key is computed once and not on every read.
  const contextKeys = new WeakMap<EvaluationContext, string>()
  function contextKey(context: EvaluationContext): string {
    let key = contextKeys.get(context)
    if (key === undefined) {
      key = signingContextKey(context)
      contextKeys.set(context, key)
    }
    return key
  }
  const serializedScope = JSON.stringify({ mode, roots: trust?.roots ?? [], host: trust?.host, scope })
  let namespace: Promise<string | undefined> | undefined
  function failure(error: unknown, logger = debug, stage = 'verification'): undefined {
    const reason = error instanceof ResponseVerificationError ? error.reason : 'invalid-proof'
    const rule = error instanceof ResponseVerificationError ? error.rule : undefined
    logger.event('signing.failed', () => ({
      mode,
      stage,
      reason,
      ...(rule && { rule }),
      action: mode === 'required' ? 'reject_response' : 'continue_unverified',
    }))
    if (mode === 'required')
      throw error instanceof ResponseVerificationError ? error : new ResponseVerificationError(reason)
    return reportObserved(reason)
  }
  return {
    mode,
    /** Hash the full immutable provider scope only when the cache is used; never expose tokens in storage keys. */
    cacheNamespace(): Promise<string | undefined> {
      namespace ??= sha256(utf8(serializedScope)).then(
        (digest) => `response-signing-v1-${hex(digest)}`,
        () => {
          debug.event('cache.namespace_unavailable', () => ({
            reason: 'signing_digest_failed',
            action: 'skip_persistence',
          }))
          return undefined
        }
      )
      return namespace
    },
    async prepare(
      url: string,
      headers: Record<string, string>,
      body: string,
      logger = debug,
      signal?: AbortSignal
    ): Promise<SigningRequest | undefined> {
      signal?.throwIfAborted()
      try {
        // Thrown before the request is sent, so no assignment request leaves the client.
        if (!trust) throw new ResponseVerificationError('unsupported-site', 'unsupported-site')
        if (new URL(url).origin !== endpoint.origin)
          throw new ResponseVerificationError('unsupported-request', 'endpoint')
      } catch (error) {
        return failure(error, logger, 'request_preparation')
      }
      let loaded: Exchange
      try {
        loaded = await loadExchangeWithin(VERIFIER_LOAD_TIMEOUT_MS, signal)
      } catch (error) {
        // A cancellation is not a verifier failure: re-throw it, and report nothing.
        if (signal?.aborted) throw signal.reason ?? error
        logger.event('signing.failed', () => ({
          mode,
          stage: 'verifier_load',
          reason: 'verifier-unavailable',
          action: mode === 'required' ? 'reject_request' : 'send_unsigned_request',
        }))
        // Observe sends the request without signing; required sends no assignment request.
        if (mode === 'required') throw new ResponseVerificationError('verifier-unavailable')
        return reportObserved('verifier-unavailable')
      }
      try {
        const request = await loaded.signedRequest(url, headers, body, trust)
        // The pin-sha256 of each bundled root, as the x-dd-feature-flags-signing hint lists them.
        const anchors = (request.headers.get('x-dd-feature-flags-signing') ?? '')
          .match(/:[A-Za-z0-9+/=]+:/g)
          ?.map((item) => item.slice(1, -1))
        logger.event('signing.prepared', () => ({ mode, noncePresent: true, protocol: 'v1', anchors }))
        return request
      } catch (error) {
        return failure(error, logger, 'request_preparation')
      }
    },
    async read(
      response: Response,
      request: SigningRequest | undefined,
      logger = debug,
      bodyReceived?: () => void
    ): Promise<{ json: unknown; proof?: VerifiedProof }> {
      // A custom fetch may ignore redirect: 'error'. Redirects are transport failures, even in observe mode.
      if (response.redirected) {
        logger.event('signing.failed', () => ({
          mode,
          stage: 'response',
          reason: 'redirected_response',
          action: 'reject_response',
        }))
        throw new Error('Flag configuration redirects are not supported with response signing')
      }
      if (!request) {
        const text = await response.text()
        bodyReceived?.()
        return { json: parsePrecomputedConfigurationJson(text) }
      }
      // A request is signed only after the chunk loaded and with trust, so neither fails here.
      return (await loadExchange()).readSignedResponse(
        response,
        request as SignedRequest,
        { mode, trust: trust!, failure },
        logger,
        bodyReceived
      )
    },
    admit(
      config: FlagsConfiguration,
      context: EvaluationContext,
      proof: VerifiedProof | undefined,
      signal?: AbortSignal,
      logger = debug
    ): void {
      signal?.throwIfAborted()
      if (proof) {
        const entry = { ...proof, context: signingContextKey(context) }
        if (outsideValidity(entry)) {
          failure(new ResponseVerificationError('expired-proof', 'admission'), logger, 'admission')
          return
        }
        logger.event('signing.admitted', () => ({ mode, expiresAt: proof.expiresAt, verifiedAt: proof.verifiedAt }))
        verified.set(config, entry)
      }
    },
    /** The proof expired, or the clock moved back more than the tolerance, for the requested context. */
    isExpired(config: FlagsConfiguration | undefined, context: EvaluationContext): boolean {
      const proof = config && verified.get(config)
      return !!proof && outsideValidity(proof) && proof.context === contextKey(context)
    },
    isVerified(config: FlagsConfiguration | undefined, context: EvaluationContext): boolean {
      if (!config) return false
      const proof = verified.get(config)
      return !!proof && !outsideValidity(proof) && proof.context === contextKey(context)
    },
  }
}
