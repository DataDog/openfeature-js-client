import type { FlagsConfiguration } from '@datadog/flagging-core'
import {
  type EvaluationContext,
  GeneralError,
  type ProviderEmittableEvents,
  ProviderEvents,
  ProviderStatus,
} from '@openfeature/web-sdk'
import type { DebugLogger } from '../../debug'
import { toProviderErrorEvent } from '../../openfeature/error-event'
import type { ResponseSigningController } from './controller'

/** The provider state that proof expiry reads and changes. */
export interface ProofExpiryHost {
  status: ProviderStatus
  readonly flagsConfiguration: FlagsConfiguration | undefined
  readonly requestedEvaluationContext: EvaluationContext
  readonly configurationRevision: number
  readonly closed: boolean
  readonly debug: DebugLogger
  emit(event: ProviderEmittableEvents, details?: ReturnType<typeof toProviderErrorEvent>): void
}

/** The provider expiry and stale state of required mode. */
export type ProofExpiry = ReturnType<typeof createProofExpiry>

/**
 * The provider expiry and stale state of required mode. It is in the signing entry point, so an app that does not opt
 * in to response signing does not load it. The provider creates it only when signing is configured.
 */
export function createProofExpiry(signing: ResponseSigningController, host: ProofExpiryHost) {
  /** The current expiry episode has changed the provider state. */
  let signaled = false
  let previousState: ProviderStatus | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const expiry = {
    /**
     * Installation of a usable configuration. A proof that is expired on install starts its own STALE episode.
     * Returns whether the install ends an earlier expiry episode.
     */
    install(expiredOnInstall: boolean, fromCache: boolean, debug: DebugLogger): boolean {
      const recovered = signaled && !expiredOnInstall
      signaled = expiredOnInstall
      if (expiredOnInstall) {
        previousState = fromCache ? ProviderStatus.STALE : ProviderStatus.READY
        debug.event('signing.expired', () => ({ stage: 'installation', action: 'serve_verified_flags_stale' }))
      }
      return recovered
    },
    stop(): void {
      clearTimeout(timer)
      timer = undefined
    },
    /** Expiry is detected by a timer at expires-at and by the check on each read; both use this transition. */
    schedule(): void {
      expiry.stop()
      const expiresAt = signing.mode === 'required' ? signing.expiresAt(host.flagsConfiguration) : undefined
      if (expiresAt === undefined || host.closed) return
      const config = host.flagsConfiguration
      // While STALE after expiry, the next deadline is the end of the stale time (maxStaleAge).
      const staleTimeLeft = signaled ? signing.staleTimeLeft(config) : undefined
      const delay = staleTimeLeft ?? expiresAt * 1000 - Date.now()
      if (signaled && staleTimeLeft === undefined && delay <= 0) return
      timer = setTimeout(
        () => {
          timer = undefined
          if (host.flagsConfiguration !== config) return
          if (expiry.signal()) {
            if (host.status === ProviderStatus.STALE) expiry.schedule()
            return
          }
          // A timer can fire a little early: re-arm only before expires-at. After it, only a read checks again.
          if (!signaled && Date.now() < expiresAt * 1000) expiry.schedule()
        },
        // Clamp the delay to the signed 32-bit timer range.
        Math.min(2 ** 31 - 1, Math.max(0, delay))
      )
    },
    /**
     * Returns whether the current verified proof has expired, and changes the state once per expiry episode.
     * Default: the verified flags stay in use and the provider is STALE, for at most maxStaleAge. After that, or at
     * once with expireVerifiedFlags: ERROR and defaults. Both apply from READY and from STALE.
     */
    signal(): boolean {
      const config = host.flagsConfiguration
      const context = host.requestedEvaluationContext
      if (!(signing.mode === 'required' && signing.isExpired(config, context))) {
        recover()
        return false
      }
      const previous = host.status
      if (previous !== ProviderStatus.READY && previous !== ProviderStatus.STALE) return true
      const usable = signing.isUsable(config, context)
      if (signaled && (usable || previous !== ProviderStatus.STALE)) return true
      // A second transition in one episode: the stale time is over.
      const staleTimeOver = signaled
      signaled = true
      const state = usable ? ProviderStatus.STALE : ProviderStatus.ERROR
      host.debug.event('signing.expired', () => ({
        configurationRevision: host.configurationRevision,
        action: usable ? 'serve_verified_flags_stale' : 'runtime_default_until_verified_refresh',
        ...(staleTimeOver && { reason: 'max-stale-age' }),
      }))
      host.debug.event('provider.state_changed', () => ({
        previousState: previous,
        state,
        reason: staleTimeOver ? 'max-stale-age' : 'expired-proof',
      }))
      if (!staleTimeOver) previousState = previous
      host.status = state
      if (!usable)
        host.emit(ProviderEvents.Error, toProviderErrorEvent(new GeneralError(signing.expiredProofMessage)))
      else if (previous !== ProviderStatus.STALE) host.emit(ProviderEvents.Stale)
      return true
    },
  }
  /**
   * After a backward clock step larger than the tolerance, the proof is current again when the clock returns into its
   * window before the deadline. Restore the state from before the expiry, and schedule the timer at expires-at again.
   * After the controller sees the deadline, the proof does not become current again.
   */
  function recover(): void {
    const from = host.status
    if (
      !signaled ||
      (from !== ProviderStatus.STALE && from !== ProviderStatus.ERROR) ||
      !signing.isVerified(host.flagsConfiguration, host.requestedEvaluationContext)
    )
      return
    const state = previousState ?? ProviderStatus.READY
    signaled = false
    host.debug.event('provider.state_changed', () => ({ previousState: from, state, reason: 'proof-current' }))
    host.status = state
    if (state === ProviderStatus.READY) host.emit(ProviderEvents.Ready)
    else if (from === ProviderStatus.ERROR) host.emit(ProviderEvents.Stale)
    expiry.schedule()
  }
  return expiry
}
