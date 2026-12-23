/**
 * The feature-flags-v1 chain-only cases: `response-signing/rc-detached/feature-flags-v1/` of the `ffe-response-signing-v1-data`
 * submodule, pinned to DataDog/ffe-system-test-data main at 54ccf0b81cb428ea34b1bd58ce737e8dd31d0ea9 (the #107 merge commit). Run
 * `git submodule update --init packages/browser/test/ffe-response-signing-v1-data` first. Move the pin and the hashes
 * in `featureFlagsV1Chain.spec.ts` together, after a review of the changes.
 */
import { webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const CORPUS_DIRECTORY = join(
  __dirname,
  '../../../ffe-response-signing-v1-data/response-signing/rc-detached/feature-flags-v1'
)

export interface Case {
  name: string
  leaf_b64: string
  intermediates_b64: string[]
  root_b64: string
  now: number
  site: string
  created: number
  expires: number
  leaf_signature?: { message_b64: string; signature_b64: string }
  expected: { 'feature-flags-v1': { verdict: 'accept' | 'reject'; rule_code: string | null } }
}

export function loadCases(name: string): Case[] {
  return (JSON.parse(readFileSync(join(CORPUS_DIRECTORY, name), 'utf8')) as { cases: Case[] }).cases
}

export const bytes = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'))

/** Install Node WebCrypto for the test file, and restore the previous crypto after it. */
export function useNodeWebCrypto(): void {
  const previousCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  beforeAll(() => Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto }))
  afterAll(() => {
    if (previousCrypto) Object.defineProperty(globalThis, 'crypto', previousCrypto)
    else delete (globalThis as { crypto?: Crypto }).crypto
  })
}
