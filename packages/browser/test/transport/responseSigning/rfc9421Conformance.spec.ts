/** @jest-environment node */
/**
 * The shared response signing corpus (`response-signing/v1/corpus.json` of ffe-system-test-data, copied into
 * `test/data/response-signing/v1`). Each response case runs through the RFC 9421 verifier with the browser's view of
 * the headers: repeated field lines arrive joined with ", ", as `fetch` gives them. The test skips `signing_cases`,
 * because they apply only to signers.
 *
 * The RFC 9421 verifier does not check the certificate chain (PROFILE.md rule 8). A case whose expected result comes
 * from a chain rule must pass every other check, so the verifier must accept it here.
 */
import { createHash, webcrypto, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TextDecoder, TextEncoder } from 'node:util'
import { verifyResponse } from '../../../src/transport/responseSigning/rfc9421'

const directory = join(__dirname, '../../data/response-signing/v1')
/**
 * ffe-system-test-data#95 at 60f8276e3501fc05b616291ba5a477ca9c5ff50f. Update with the corpus files, after a review of
 * the corpus changes.
 */
const MANIFEST_SHA256 = '59f47e2fb79d6f4ce898719ff9ebe1919e8b250ef2531688c9e28cc7149b2e5b'
/** The chain rules of PROFILE.md rule 8, which the caller checks after the RFC 9421 verifier. */
const CHAIN_RULES = new Set([
  'certificate-encoding',
  'certificate-time',
  'chain-link',
  'chain-name',
  'chain-root',
  'critical-extension',
  'intermediate-basic-constraints',
  'intermediate-eku',
  'intermediate-key-usage',
  'intermediate-path-length',
  'key-identifier',
  'leaf-basic-constraints',
  'leaf-eku',
  'leaf-key-usage',
  'leaf-lifetime',
  'leaf-site-host',
  'name-constraints',
  'root-eku',
  'root-path-length',
  'unsupported-constraint',
  'validity-containment',
])

interface Case {
  id: string
  group: string
  now?: number
  site: string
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
const corpus = JSON.parse(corpusBytes.toString('utf8')) as { now: number; cases: Case[] }

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
/** Records the data of each verify call. The last call verifies the signature base. */
const verifiedData: Uint8Array[] = []
const recordingCrypto = {
  getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
  subtle: {
    digest: webcrypto.subtle.digest.bind(webcrypto.subtle),
    verify: (algorithm: EcdsaParams, key: CryptoKey, signature: ArrayBuffer, data: ArrayBuffer) => {
      verifiedData.push(new Uint8Array(data))
      return webcrypto.subtle.verify(algorithm, key, signature, data)
    },
  },
}
const previousCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
beforeAll(() => {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: recordingCrypto })
  Object.assign(globalThis, { TextEncoder, TextDecoder })
})
afterAll(() => Object.defineProperty(globalThis, 'crypto', previousCrypto))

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

/**
 * The leaf public key, as the chain step would give it. The test takes it from the leaf certificate of the case with
 * Node, because the RFC 9421 verifier has no certificate code. A leaf that Node cannot read gives an unrelated key.
 */
const subtle = globalThis.crypto.subtle
const unrelatedKey = subtle
  .generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  .then((pair) => pair.publicKey)
/** The DER prefix of a P-256 SubjectPublicKeyInfo with an uncompressed point: 26 bytes, then the 65-byte point. */
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex')
function leafSpki(der: Buffer): Buffer {
  try {
    return new X509Certificate(der).publicKey.export({ type: 'spki', format: 'der' })
  } catch {
    // Node rejects some DER that the corpus uses for the chain rules, such as a non-minimal integer.
    const start = der.indexOf(P256_SPKI_PREFIX)
    if (start < 0) throw new Error('no P-256 key in the leaf')
    return der.subarray(start, start + P256_SPKI_PREFIX.length + 65)
  }
}
async function leafPublicKey(vector: Case): Promise<CryptoKey> {
  const leaf = vector.response.headers.find(
    ([name]) => name.toLowerCase() === 'x-datadog-feature-flags-signing-certificate'
  )
  try {
    const spki = leafSpki(Buffer.from(leaf![1], 'base64'))
    return await subtle.importKey('spki', new Uint8Array(spki), { name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'verify',
    ])
  } catch {
    return unrelatedKey
  }
}

function title(vector: Case): string {
  if (vector.expected_accept) return 'accepts'
  if (CHAIN_RULES.has(vector.rejection_reason!))
    return `passes every rule but the chain rule ${vector.rejection_reason}`
  return `rejects with ${vector.sdk_reason} (${vector.rejection_reason})`
}

describe.each(corpus.cases.map((value) => [value.id, value] as const))('%s', (_, vector) => {
  test(title(vector), async () => {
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
    verifiedData.length = 0
    const result = await verifyResponse(request, response, vector.now ?? corpus.now, await leafPublicKey(vector))
    if (vector.expected_accept || CHAIN_RULES.has(vector.rejection_reason!)) {
      expect(result.ok ? 'accepted' : `${result.reason} (${result.rule})`).toBe('accepted')
      if (vector.signature_base !== undefined)
        expect(new TextDecoder().decode(verifiedData[verifiedData.length - 1])).toBe(vector.signature_base)
      if (result.ok && vector.expected_accept)
        expect(result.signature.verifiedResponseHeaders).toEqual(vector.verified_response_headers ?? {})
      return
    }
    expect(result.ok).toBe(false)
    if (result.ok || vector.platform_dependent) return
    expect(result.reason).toBe(vector.sdk_reason)
    // Repeated-field-line codes are informative: fetch joins the lines before the verifier sees them.
    if (!vector.rule_code_informative) expect(result.rule).toBe(vector.rejection_reason)
  })
})
