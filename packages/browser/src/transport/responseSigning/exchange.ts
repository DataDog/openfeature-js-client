import { addTelemetryDebug } from '@datadog/browser-core'
import { parsePrecomputedConfigurationJson } from '@datadog/flagging-core'
import type { DebugLogger } from '../../debug'
import type { ChainTrust } from './chain/endpoints'
import { type ChainResult, verifyChainWithTrust } from './chain/verifyChain'
import { ResponseVerificationError } from './controller'
import {
  raiseHighWaterMark,
  raiseMinimumNotBefore,
  storedHighWaterMark,
  storedMinimumNotBefore,
} from './minimumNotBefore'
import {
  BUILD_FLOOR,
  CLOCK_TOLERANCE_SECONDS,
  MAX_SIGNED_RESPONSE,
  monotonicNow,
  SIGNING_SKIPPED_HEADER,
  type SignedRequest,
  type VerifiedProof,
} from './protocol'
import { checkResponse, type SigningResponse, verifySignature } from './rfc9421'

export { signedRequest } from './signedRequest'

/**
 * The signed request and response path: the RFC 9421 checks (`rfc9421.ts`) and the chain verifier (`chain/`). The
 * controller loads this module as a dynamic chunk only when signing is on, so the default bundle does not contain
 * them or their ASN.1 libraries.
 */
export interface ExchangeOptions {
  mode: 'observe' | 'required'
  /** The bundled roots and the expected leaf SAN host of the endpoint. */
  trust: ChainTrust
  /** Logs the failure. Throws in required mode and returns in observe mode. */
  failure(error: unknown, logger: DebugLogger, stage?: string): undefined
}

let buildFloor = BUILD_FLOOR

/** @internal Test hook: the shared fixtures use times before the build floor. */
export function setBuildFloorForTests(value: number): void {
  buildFloor = value
}

function chainOrThrow(result: ChainResult): Extract<ChainResult, { ok: true }> {
  if (!result.ok) throw new ResponseVerificationError(result.reason, result.rule)
  return result
}

/**
 * PROFILE.md steps 1 to 11 with the browser clock floors. The RFC 9421 checks run at max(now, build floor). The chain
 * then runs at that time raised to the high-water mark of the root that it ends at, and the proof window is checked
 * again at that time. The leaf floor of that root applies before the signature.
 */
export async function verifySignedResponse(
  request: SignedRequest,
  response: SigningResponse,
  trust: ChainTrust,
  now: number
): Promise<VerifiedProof> {
  const floorNow = Math.max(now, buildFloor)
  const checked = await checkResponse(request, response, floorNow)
  if (!checked.ok) throw new ResponseVerificationError(checked.reason, checked.rule)
  const { proof } = checked
  const window = { created: proof.issuedAt, expires: proof.expiresAt }
  let chain = chainOrThrow(await verifyChainWithTrust(proof.leafDer, proof.intermediateDers, trust, floorNow, window))
  const effectiveNow = Math.max(floorNow, storedHighWaterMark(chain.anchorKey))
  if (effectiveNow > floorNow) {
    // A clock set back below the last verified issued-at cannot make an older proof current again.
    if (!(proof.issuedAt <= effectiveNow + CLOCK_TOLERANCE_SECONDS && proof.expiresAt > effectiveNow))
      throw new ResponseVerificationError('expired-proof', 'response-time')
    chain = chainOrThrow(await verifyChainWithTrust(proof.leafDer, proof.intermediateDers, trust, effectiveNow, window))
  }
  // Leaf only: intermediates live for years, so comparing them would block every later leaf.
  if (chain.leaf.notBefore < storedMinimumNotBefore(chain.anchorKey))
    throw new ResponseVerificationError('revoked-certificate', 'leaf-floor')
  const signature = await verifySignature(proof, chain.leafKey)
  if (!signature.ok) throw new ResponseVerificationError(signature.reason, signature.rule)
  return {
    issuedAt: proof.issuedAt,
    expiresAt: proof.expiresAt,
    verifiedAt: now,
    effectiveVerifiedAt: effectiveNow,
    verifiedMonotonicMs: monotonicNow(),
    anchorKey: chain.anchorKey,
    leafNotBefore: chain.leaf.notBefore,
    minimumNotBefore: proof.minimumNotBefore,
    verifiedResponseHeaders: proof.verifiedResponseHeaders,
  }
}

/**
 * The edge's reason for an unsigned response. The header is not signed, so the SDK never acts on it. Only a short
 * token value is reported; any other value is reported as `invalid-value`.
 */
function signingSkipped(headers: Headers): string | undefined {
  const value = headers.get(SIGNING_SKIPPED_HEADER)
  if (value === null) return undefined
  return /^[a-z0-9._-]{1,64}$/.test(value) ? value : 'invalid-value'
}

/**
 * DRAFT: keep a signed minimum leaf not-before only when it cannot revoke the leaf that signed it.
 * It is never compared with intermediates.
 */
function recordMinimumNotBefore(proof: VerifiedProof, mode: string, logger: DebugLogger): void {
  const value = proof.minimumNotBefore
  if (value === undefined) return
  const outcome =
    value > proof.leafNotBefore
      ? 'minimum-not-before-ignored'
      : raiseMinimumNotBefore(proof.anchorKey, value)
        ? 'stored'
        : 'not-higher-than-stored'
  logger.event('signing.minimum_not_before', () => ({ mode, value, outcome }))
}

export async function readSignedResponse(
  response: Response,
  request: SignedRequest,
  { mode, trust, failure }: ExchangeOptions,
  logger: DebugLogger,
  bodyReceived?: () => void
): Promise<{ json: unknown; proof?: VerifiedProof }> {
  // Response bodies are application bytes: fetch has already decompressed HTTP content-encoding.
  let bytes: Uint8Array
  if (mode === 'required' && response.body) {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    try {
      for (;;) {
        const result = await reader.read()
        if (result.done) break
        length += result.value.length
        if (length > MAX_SIGNED_RESPONSE) {
          void reader.cancel().catch(() => undefined)
          bodyReceived?.()
          failure(new ResponseVerificationError('response-too-large', 'response-size'), logger)
        }
        chunks.push(result.value)
      }
    } finally {
      reader.releaseLock()
    }
    bytes = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
  } else bytes = new Uint8Array(await response.arrayBuffer())
  bodyReceived?.()
  let proof: VerifiedProof | undefined
  const now = Date.now() / 1000
  try {
    proof = await verifySignedResponse(
      request,
      { status: response.status, headers: response.headers, body: bytes },
      trust,
      now
    )
  } catch (error) {
    const skipped = signingSkipped(response.headers)
    if (skipped !== undefined) {
      logger.event('signing.skipped', () => ({ mode, signingSkipped: skipped }))
      if (mode === 'observe') addTelemetryDebug('Flag response signing skipped', { reason: skipped })
    }
    failure(error, logger)
  }
  // Observe mode also records values, but only from a response that verified fully.
  if (proof) {
    recordMinimumNotBefore(proof, mode, logger)
    // Bounded by the device clock: a leaked signing key can move the mark at most 30 s past it.
    raiseHighWaterMark(proof.anchorKey, Math.floor(Math.min(proof.issuedAt, now + CLOCK_TOLERANCE_SECONDS)))
  }
  // Fixed metadata only: verified response header values can echo credentials, so they stay out of debug logs.
  logger.event('signing.verified', () => ({
    mode,
    outcome: proof ? 'verified' : 'unverified',
    ...(proof && { verifiedAt: proof.verifiedAt, expiresAt: proof.expiresAt, anchorPin: proof.anchorKey }),
  }))
  // Parse failures remain ordinary errors; never treat malformed application JSON as optional crypto failure.
  return { json: parsePrecomputedConfigurationJson(new TextDecoder().decode(bytes)), proof }
}
