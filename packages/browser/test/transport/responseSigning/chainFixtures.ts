/**
 * Certificate-chain test helpers for response signing.
 *
 * `../../ffe-response-signing-v1-data/response-signing/chain/` holds test credentials issued by a local test CA (credential JSON `version` 1) and the two
 * public test roots. The private keys are test-only. The test signer is in `rfc9421Fixtures.ts`.
 */
import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = join(__dirname, '../../ffe-response-signing-v1-data/response-signing/chain')

export const CREDENTIAL_NAMES = [
  'two-intermediates',
  'backup-root',
  'rotated-lower-intermediate',
  'other-product',
  'missing-upper-intermediate',
  'one-intermediate',
  'codesigning-leaf',
  'unrelated-root',
] as const
export type CredentialName = (typeof CREDENTIAL_NAMES)[number]

/** A test signer in the shape of `rfc9421Fixtures.ts` `Signer`, with a real chain. */
export interface Credential {
  privateKey: KeyObject
  publicKeySpki: Buffer
  leafBase64: string
  intermediatesBase64: string[]
}

export function loadCredential(name: CredentialName): Credential {
  const json = JSON.parse(readFileSync(join(directory, `${name}.json`), 'utf8')) as {
    version: number
    private_key_pkcs8_der_base64: string
    certificate_der_base64: string
    intermediates_der_base64: string[]
  }
  if (json.version !== 1) throw new Error(`unexpected credential version in ${name}`)
  const privateKey = createPrivateKey({
    key: Buffer.from(json.private_key_pkcs8_der_base64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  return {
    privateKey,
    publicKeySpki: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }),
    leafBase64: json.certificate_der_base64,
    intermediatesBase64: json.intermediates_der_base64,
  }
}

function pemToBase64(pem: string): string {
  return pem
    .replace(/-----(BEGIN|END) CERTIFICATE-----/g, '')
    .replace(/\s+/g, '')
    .trim()
}
export const ROOT_A = pemToBase64(readFileSync(join(directory, 'root-a.pem'), 'utf8'))
export const ROOT_B = pemToBase64(readFileSync(join(directory, 'root-b.pem'), 'utf8'))

/** The fixed test time from `manifest.json`, inside the validity of every fixture leaf. */
export const FIXTURE_NOW: number = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')).now
