import { createResponseSigningController } from './transport/responseSigning/controller'
import { registerResponseSigning } from './transport/responseSigning/registry'

/**
 * Experimental. Response signing is in preview and works only on the Datadog staging site. The API can change or be
 * removed in a minor release, based on customer feedback.
 *
 * Opt in to response signing. Call it once, before you create a provider or call `fetchPrecomputedConfiguration` with
 * `experimentalResponseSigning`. An app that never calls it loads no response signing code. Without it,
 * `experimentalResponseSigning` mode `observe` warns and sends unsigned requests, and mode `required` fails at
 * construction.
 * @experimental
 */
export function enableResponseSigning(): void {
  registerResponseSigning(createResponseSigningController)
}

export type { ResponseSigningConfiguration, ResponseSigningMode } from './transport/responseSigning/controller'
