import type { FlagsConfiguration } from '@datadog/flagging-core'
import type { EvaluationContext } from '@openfeature/web-sdk'
import {
  type ResponseSigningController,
  type ResponseSigningMode,
  ResponseVerificationError,
  signingContextKey,
  type VerifiedResponse,
} from '../../../src/transport/responseSigning/controller'

/**
 * A test controller for the fetch, provider and cache wiring. It does no cryptography: a test gives `read` the proof.
 * `admit`, `isVerified` and `isExpired` keep the proof of each configuration for its context, as a real controller
 * must, so the wiring tests can check the gate.
 */
export function fakeSigningController(mode: ResponseSigningMode = 'required'): ResponseSigningController {
  const verified = new WeakMap<FlagsConfiguration, VerifiedResponse & { context: string }>()
  const now = () => Date.now() / 1000
  return {
    mode,
    cacheNamespace: async () => `fake-signing-${mode}`,
    prepare: async (url, headers) => ({ url, method: 'POST', headers: new Headers(headers), body: new Uint8Array() }),
    async read(response) {
      // A custom fetch may ignore redirect: 'error'. A redirect is a transport failure, also in observe mode.
      if (response.redirected) throw new Error('Flag configuration redirects are not supported with response signing')
      return { json: await response.json() }
    },
    admit(config: FlagsConfiguration, context: EvaluationContext, proof, signal) {
      signal?.throwIfAborted()
      if (!proof) return
      if (proof.expiresAt <= now() || proof.verifiedAt > now()) {
        if (mode === 'required') throw new ResponseVerificationError('expired-proof')
        return
      }
      verified.set(config, { ...proof, context: signingContextKey(context) })
    },
    isExpired(config, context) {
      const proof = config && verified.get(config)
      return !!proof && proof.expiresAt <= now() && proof.context === signingContextKey(context)
    },
    isVerified(config, context) {
      const proof = config && verified.get(config)
      return (
        !!proof && proof.verifiedAt <= now() && proof.expiresAt > now() && proof.context === signingContextKey(context)
      )
    },
  }
}
