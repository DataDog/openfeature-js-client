import { display } from '@datadog/browser-core'
import { type DebugLogger, NO_DEBUG } from '../../debug'
import type { ConfigurationEndpointOptions } from '../configurationEndpoint'
import type { ResponseSigningConfiguration, ResponseSigningController } from './controller'

/**
 * The only response signing code in the default entry point. The signing code (controller, protocol, trust roots and
 * the verifier chunk loader) is in the `@datadog/openfeature-browser/signing` entry point. `enableResponseSigning()`
 * from that entry point registers the controller factory here. An app that never calls it loads no signing code.
 *
 * To make signing the default later: import `./signing` from the default entry point and call
 * `enableResponseSigning()` there, as `cdn/index.ts` does for the CDN bundle.
 */
export type ResponseSigningControllerFactory = (
  options: ResponseSigningConfiguration | undefined,
  scope: ConfigurationEndpointOptions & Record<string, unknown>,
  debug: DebugLogger
) => ResponseSigningController | undefined

/** Response signing is available only on the Datadog staging site. */
export const SIGNING_SITE = 'datad0g.com'

/** The site value that `buildEndpointHost` resolves, with the same default. */
export function isSigningSite(site: string | undefined): boolean {
  return (site || 'datadoghq.com') === SIGNING_SITE
}

export const SIGNING_NOT_ENABLED_MESSAGE =
  'Response signing is not enabled. Call enableResponseSigning() from @datadog/openfeature-browser/signing before you create the provider.'

let registered: ResponseSigningControllerFactory | undefined

/** @internal Called by `enableResponseSigning()`. */
export function registerResponseSigning(factory: ResponseSigningControllerFactory): void {
  registered = factory
}

/** @internal Test hook: return to the state of an app that did not opt in. */
export function unregisterResponseSigningForTests(): void {
  registered = undefined
}

/**
 * The controller for these options, from the registered factory. Without a registered factory, `off` works as before,
 * `observe` warns and sends unsigned requests, and any other mode fails at construction, so it never runs unverified.
 */
export function createResponseSigningController(
  options: ResponseSigningConfiguration | undefined,
  scope: ConfigurationEndpointOptions & Record<string, unknown> = {},
  debug: DebugLogger = NO_DEBUG
): ResponseSigningController | undefined {
  if (registered) return registered(options, scope, debug)
  const mode = options?.mode ?? 'off'
  debug.event('signing.configured', () => ({ mode }))
  if (mode === 'off') return undefined
  debug.event('signing.unavailable', () => ({ mode, reason: 'signing-not-enabled' }))
  if (mode !== 'observe') throw new Error(SIGNING_NOT_ENABLED_MESSAGE)
  display.warn(`${SIGNING_NOT_ENABLED_MESSAGE} Flags are not verified.`)
}
