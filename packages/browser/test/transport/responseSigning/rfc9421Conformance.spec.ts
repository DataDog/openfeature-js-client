/** @jest-environment node */
/**
 * The shared response signing corpus (`response-signing/v1/corpus.json` of the ffe-response-signing-data
 * submodule). Each response case runs through verifyResponse with the browser's view of the headers: repeated field
 * lines arrive joined with ", ", as `fetch` gives them. The test skips `signing_cases`, because they apply only to
 * signers.
 */
import { createHash, webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TextDecoder, TextEncoder } from 'node:util'
import { setBuildFloorForTests } from '../../../src/transport/responseSigning/exchange'
import { BUILD_FLOOR, ResponseVerificationError } from '../../../src/transport/responseSigning/protocol'
import { verifyResponse } from '../../../src/transport/responseSigning/rfc9421'

const directory = join(__dirname, '../../ffe-response-signing-data/response-signing/v1')
/** Update with the submodule commit, after a review of the corpus changes. */
const MANIFEST_SHA256 = '69d8408edc61117d8223c385d3b001d3f4eca1326e5f47f4ca8dbec916742bf6'

interface Case {
  id: string
  group: string
  now?: number
  site: string
  anchor_der_base64?: string
  request: { method: string; url: string; headers: Array<[string, string]>; body_base64: string }
  response: { status: number; headers: Array<[string, string]>; body_base64: string }
  expected_accept: boolean
  rejection_reason: string | null
  sdk_reason?: string | null
  rule_code_informative?: boolean
  /** The result depends on how the platform joins field lines: assert only a rejection. */
  platform_dependent?: boolean
  signature_base?: string
  verified_response_headers?: Record<string, string>
}
const manifestBytes = readFileSync(join(directory, 'manifest.json'))
const manifest = JSON.parse(manifestBytes.toString('utf8'))
const corpusBytes = readFileSync(join(directory, 'corpus.json'))
const corpus = JSON.parse(corpusBytes.toString('utf8')) as { now: number; anchor_der_base64: string; cases: Case[] }

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
/** Records the data of each verify call. The last call verifies the signature base. */
const verified: Uint8Array[] = []
const recordingCrypto = {
  getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
  subtle: {
    digest: webcrypto.subtle.digest.bind(webcrypto.subtle),
    importKey: webcrypto.subtle.importKey.bind(webcrypto.subtle),
    verify: (algorithm: EcdsaParams, key: CryptoKey, signature: ArrayBuffer, data: ArrayBuffer) => {
      verified.push(new Uint8Array(data))
      return webcrypto.subtle.verify(algorithm, key, signature, data)
    },
  },
}
const previousCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
beforeAll(() => {
  setBuildFloorForTests(0)
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: recordingCrypto })
  Object.assign(globalThis, { TextEncoder, TextDecoder })
})
afterAll(() => {
  setBuildFloorForTests(BUILD_FLOOR)
  Object.defineProperty(globalThis, 'crypto', previousCrypto)
})

test('the corpus matches the pinned manifest', () => {
  expect(sha(manifestBytes)).toBe(MANIFEST_SHA256)
  expect(sha(corpusBytes)).toBe(manifest.files['corpus.json'].sha256)
  expect(corpus.cases).toHaveLength(manifest.files['corpus.json'].response_cases)
})

function headersOf(lines: Array<[string, string]>): Headers {
  const headers = new Headers()
  for (const [name, value] of lines) headers.append(name, value)
  return headers
}

describe.each(corpus.cases.map((value) => [value.id, value] as const))('%s', (_, vector) => {
  test(
    vector.expected_accept ? 'accepts' : `rejects with ${vector.sdk_reason} (${vector.rejection_reason})`,
    async () => {
      const request = {
        url: vector.request.url,
        method: vector.request.method,
        headers: headersOf(vector.request.headers),
        body: new Uint8Array(Buffer.from(vector.request.body_base64, 'base64')),
        fieldLines: vector.request.headers.map(([name, value]) => [name.toLowerCase(), value] as const),
      }
      const response = {
        status: vector.response.status,
        headers: headersOf(vector.response.headers),
        body: new Uint8Array(Buffer.from(vector.response.body_base64, 'base64')),
      }
      verified.length = 0
      const result = verifyResponse(
        request,
        response,
        [vector.anchor_der_base64 ?? corpus.anchor_der_base64],
        `ff-cdn.${vector.site}`,
        vector.now ?? corpus.now
      )
      if (vector.expected_accept) {
        const proof = await result
        expect(new TextDecoder().decode(verified[verified.length - 1])).toBe(vector.signature_base)
        expect(proof.verifiedResponseHeaders).toEqual(vector.verified_response_headers ?? {})
        return
      }
      let error: unknown
      try {
        await result
      } catch (caught) {
        error = caught
      }
      expect(error).toBeInstanceOf(ResponseVerificationError)
      if (vector.platform_dependent) return
      const { reason, rule } = error as ResponseVerificationError
      expect(reason).toBe(vector.sdk_reason)
      // The browser reports one generic code for the chain rules (rule 8). Repeated-field-line codes are informative.
      if (rule !== 'chain' && rule !== 'certificate-time' && !vector.rule_code_informative)
        expect(rule).toBe(vector.rejection_reason)
    }
  )
})
