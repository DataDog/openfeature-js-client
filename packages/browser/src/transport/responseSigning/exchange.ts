import { addTelemetryDebug } from '@datadog/browser-core'
import { parsePrecomputedConfigurationJson } from '@datadog/flagging-core'
import type { DebugLogger } from '../../debug'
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
  ResponseVerificationError,
  SIGNING_SKIPPED_HEADER,
  type SigningRequest,
  type VerifiedResponse,
} from './protocol'
import { verifyResponse } from './rfc9421'

export { anchorPins, signedRequest } from './rfc9421'

/**
 * The signed request and response path. The controller loads this module and the certificate verifier as a dynamic
 * chunk only when signing is on, so the default bundle does not contain them.
 */
export interface ExchangeOptions {
  mode: 'observe' | 'required'
  roots: readonly string[]
  /** The expected leaf SAN host of the endpoint. */
  host: string
  /** Logs the failure. Throws in required mode and returns in observe mode. */
  failure(error: unknown, logger: DebugLogger, stage?: string): undefined
}

let buildFloor = BUILD_FLOOR

/** @internal Test hook: the shared fixtures use times before the build floor. */
export function setBuildFloorForTests(value: number): void {
  buildFloor = value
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
function recordMinimumNotBefore(proof: VerifiedResponse, mode: string, logger: DebugLogger): void {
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
  request: SigningRequest,
  { mode, roots, host, failure }: ExchangeOptions,
  logger: DebugLogger
): Promise<{ json: unknown; proof?: VerifiedResponse }> {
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
          failure(new ResponseVerificationError('response-too-large'), logger)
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
  let proof: VerifiedResponse | undefined
  const now = Date.now() / 1000
  try {
    proof = await verifyResponse(
      request,
      { status: response.status, headers: response.headers, body: bytes },
      roots,
      host,
      now,
      storedMinimumNotBefore,
      { build: buildFloor, highWaterMark: storedHighWaterMark }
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
    ...(proof && { verifiedAt: proof.verifiedAt, expiresAt: proof.expiresAt, anchorPin: proof.anchorPin }),
  }))
  // Parse failures remain ordinary errors; never treat malformed application JSON as optional crypto failure.
  return { json: parsePrecomputedConfigurationJson(new TextDecoder().decode(bytes)), proof }
}
