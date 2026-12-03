/** @jest-environment node */
/**
 * Response signing (the FFE profile of RFC 9421, public name v1): one test group for each verifier step and rule of PROFILE.md.
 * The responses come from the independent test signer in `rfc9421Fixtures.ts`.
 */
import { webcrypto } from 'node:crypto'
import { TextDecoder, TextEncoder } from 'node:util'
import { setBuildFloorForTests } from '../../../src/transport/responseSigning/exchange'
import { forgetHighWaterMarks } from '../../../src/transport/responseSigning/minimumNotBefore'
import {
  BUILD_FLOOR,
  ResponseVerificationError,
  type SigningRequest,
  type SigningResponse,
  type VerificationFailure,
} from '../../../src/transport/responseSigning/protocol'
import {
  acceptSignature as sdkAcceptSignature,
  signedRequest,
  verifyResponse,
} from '../../../src/transport/responseSigning/rfc9421'
import { decodeBase64, parseCertificate } from '../../../src/transport/responseSigning/verification'
import { FIXTURE_NOW, loadCredential, ROOT_A } from './chainFixtures'
import {
  acceptSignature,
  digestOf,
  type Lines,
  PROFILE_COMPONENTS,
  type RequestOptions,
  type SignOptions,
  signingRequest,
  signResponse,
} from './rfc9421Fixtures'

beforeAll(() => setBuildFloorForTests(0))
afterAll(() => setBuildFloorForTests(BUILD_FLOOR))
beforeEach(() => forgetHighWaterMarks())
const previousCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
beforeAll(() => {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto })
  Object.assign(globalThis, { TextEncoder, TextDecoder })
})
afterAll(() => Object.defineProperty(globalThis, 'crypto', previousCrypto))

const credential = loadCredential('two-intermediates')
const roots = [ROOT_A]
const add = (name: string, value: string) => (lines: Lines) => [...lines, [name, value] as [string, string]]

function verify(request: SigningRequest, response: SigningResponse, now = FIXTURE_NOW, floor = () => 0) {
  return verifyResponse(request, response, roots, now, floor)
}
function signed(options: SignOptions = {}, requestOptions: RequestOptions = {}) {
  const request = signingRequest(requestOptions)
  return { request, response: signResponse(request, credential, options) }
}
async function rejection(promise: Promise<unknown>): Promise<ResponseVerificationError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ResponseVerificationError) return error
    throw error
  }
  throw new Error('expected a rejection')
}
async function expectRule(promise: Promise<unknown>, rule: string, reason: VerificationFailure) {
  const error = await rejection(promise)
  expect({ rule: error.rule, reason: error.reason }).toEqual({ rule, reason })
}
async function rejectsResponse(options: SignOptions, rule: string, reason: VerificationFailure = 'invalid-proof') {
  const { request, response } = signed(options)
  await expectRule(verify(request, response), rule, reason)
}
async function rejectsRequest(requestOptions: RequestOptions, rule: string) {
  const request = signingRequest(requestOptions)
  // The response is valid for the default request, so only the request check can fail first.
  const response = signResponse(signingRequest(), credential)
  await expectRule(verify(request, response), rule, 'unsupported-request')
}
/** The PROFILE components plus the request content-type, which the default request sends (rule 3). */
const MINIMAL = [...PROFILE_COMPONENTS, '"content-type";req']

describe('accepted responses', () => {
  test('a response signed over the PROFILE components verifies, with created and expires as the proof times', async () => {
    const { request, response } = signed()
    const proof = await verify(request, response)
    expect(proof).toMatchObject({ issuedAt: FIXTURE_NOW, expiresAt: FIXTURE_NOW + 300, verifiedResponseHeaders: {} })
    expect(proof.minimumNotBefore).toBeUndefined()
    expect(proof.anchorKey).toMatch(/^[0-9a-f]{64}$/)
  })
  test('the base is the RFC 9421 text of the PROFILE example', () => {
    const { response } = signed()
    const lines = response.base.split('\n')
    expect(lines.slice(0, 2)).toEqual(['"@status": 200', '"content-type": application/json'])
    expect(lines).toContain('"@method";req: POST')
    expect(lines).toContain('"@authority";req: preview.ff-cdn.datad0g.com')
    expect(lines).toContain('"@path";req: /precompute-assignments')
    expect(lines).toContain('"@query";req: ?')
    expect(lines[lines.length - 1]).toMatch(/^"@signature-params": \("@status" "content-type" /)
  })
  test('@query is "?" plus the raw query, and @authority keeps a port that is not the default', async () => {
    for (const url of [
      'https://preview.ff-cdn.datad0g.com/precompute-assignments?dd_env=prod&a=%20b',
      'https://preview.ff-cdn.datad0g.com/precompute-assignments?',
      'https://Preview.FF-CDN.datad0g.com:8443/precompute-assignments',
      'https://preview.ff-cdn.datad0g.com:443/precompute-assignments',
    ]) {
      const request = signingRequest({ url })
      const response = signResponse(request, credential)
      await expect(verify(request, response)).resolves.toBeDefined()
      if (url.includes('8443')) expect(response.base).toContain('"@authority";req: preview.ff-cdn.datad0g.com:8443')
      if (url.includes(':443')) expect(response.base).toContain('"@authority";req: preview.ff-cdn.datad0g.com\n')
      if (url.includes('dd_env')) expect(response.base).toContain('"@query";req: ?dd_env=prod&a=%20b')
    }
  })
  test('rule 4: a covered act-on header is verified, and a present header that is not covered is not', async () => {
    const extra: Lines = [
      ['dd-flag-selection-ignored', 'true'],
      ['x-datadog-feature-flags-minimum-leaf-not-before', '1000'],
    ]
    const covered = signed({ extra })
    const proof = await verify(covered.request, covered.response)
    expect(proof.verifiedResponseHeaders).toEqual({
      'dd-flag-selection-ignored': 'true',
      'x-datadog-feature-flags-minimum-leaf-not-before': '1000',
    })
    expect(proof.minimumNotBefore).toBe(1000)
    const uncovered = signed({ extra, components: MINIMAL })
    const plain = await verify(uncovered.request, uncovered.response)
    expect(plain.verifiedResponseHeaders).toEqual({})
    expect(plain.minimumNotBefore).toBeUndefined()
  })
})

describe('step 1: the SDK request (unsupported-request)', () => {
  test('rule 5: an allowed request header on two lines, outside ASCII, or with a comma', async () => {
    await rejectsRequest(
      {
        extra: [
          ['dd-application-id', 'a'],
          ['dd-application-id', 'b'],
        ],
      },
      'duplicate-request-header'
    )
    await rejectsRequest({ extra: [['dd-service', 'a\tb']] }, 'request-header-not-ascii')
    await rejectsRequest({ extra: [['dd-application-id', 'a,b']] }, 'combined-semantic-header')
  })
  test('an http URL or a fragment is request-shape', async () => {
    await rejectsRequest({ url: 'http://preview.ff-cdn.datad0g.com/precompute-assignments' }, 'request-shape')
    await rejectsRequest({ url: 'https://preview.ff-cdn.datad0g.com/p#x' }, 'request-shape')
  })
})

describe('signedRequest', () => {
  test('sends Accept-Signature and Content-Digest and no transcript headers, with a new nonce for each request', async () => {
    const first = await signedRequest(
      'https://preview.ff-cdn.datad0g.com/precompute-assignments',
      { 'Content-Type': 'application/json', 'dd-client-token': 'pub' },
      '{"a":1}'
    )
    const second = await signedRequest(
      'https://preview.ff-cdn.datad0g.com/precompute-assignments',
      { 'dd-client-token': 'pub' },
      '{}'
    )
    expect(first.headers.get('content-digest')).toBe(digestOf('{"a":1}'))
    const nonce = /nonce="([0-9a-f]{32})"/.exec(first.headers.get('accept-signature')!)![1]
    expect(first.headers.get('accept-signature')).toBe(acceptSignature(nonce))
    expect(second.headers.get('accept-signature')).not.toContain(nonce)
    expect(sdkAcceptSignature(nonce)).toBe(acceptSignature(nonce))
    expect(first.fieldLines).toContainEqual(['content-type', 'application/json'])
    expect(first.headers.get('accept-signature')).toContain(';tag="datadog.feature-flags.precomputed-assignments.v1";')
  })
  test('rejects case-distinct duplicate headers and headers that the SDK sets itself', async () => {
    const url = 'https://preview.ff-cdn.datad0g.com/p'
    await expect(signedRequest(url, { 'dd-client-token': 'a', 'DD-Client-Token': 'b' }, '{}')).rejects.toThrow(
      'unsupported-request'
    )
    await expect(signedRequest(url, { 'dd-client-token': 'a', 'Accept-Signature': 'x' }, '{}')).rejects.toThrow(
      'unsupported-request'
    )
    await expect(signedRequest(url, { 'dd-client-token': 'a', 'dd-service': 'a,b' }, '{}')).rejects.toThrow(
      'unsupported-request'
    )
  })
  test('a response to an SDK request verifies end to end', async () => {
    const request = await signedRequest(
      'https://preview.ff-cdn.datad0g.com/precompute-assignments',
      { 'content-type': 'application/json', 'dd-client-token': 'pub', 'dd-application-id': 'app' },
      '{}'
    )
    const nonce = /nonce="([0-9a-f]{32})"/.exec(request.headers.get('accept-signature')!)![1]
    await expect(verify(request, signResponse(request, credential, { nonce }))).resolves.toBeDefined()
  })
})

describe('steps 2 and 3: status and proof syntax', () => {
  test('two ffe members on one line are duplicate-proof', () =>
    rejectsResponse({ signatureInput: (value) => `${value}, ${value}` }, 'duplicate-proof'))
  test('a second ffe member on another line is duplicate-proof, and joined proof header lines fail their encoding', async () => {
    await rejectsResponse({ after: add('signature', 'ffe=:AAAA:') }, 'duplicate-proof')
    await rejectsResponse(
      { after: add('x-datadog-feature-flags-signing-certificate', credential.leafBase64) },
      'certificate-base64'
    )
    await rejectsResponse(
      { after: add('x-datadog-feature-flags-signing-chain', credential.intermediatesBase64[0]) },
      'chain-encoding'
    )
  })
})

describe('steps 6 and 7: proof headers and covered values (rule 5)', () => {
  test('rule 5: a covered response header on two lines, or with a comma, is combined-response-header', async () => {
    await rejectsResponse({ after: add('content-type', 'application/json') }, 'combined-response-header')
    await rejectsResponse(
      { extra: [['dd-flag-selection-ignored', 'true']], after: add('dd-flag-selection-ignored', 'false') },
      'combined-response-header'
    )
  })
  test('a covered minimum leaf not-before that is not a decimal is minimum-leaf-not-before-syntax', async () => {
    for (const value of ['1e3', '01', '-1', '99999999999999999'])
      await rejectsResponse(
        { extra: [['x-datadog-feature-flags-minimum-leaf-not-before', value]] },
        'minimum-leaf-not-before-syntax'
      )
  })
})

describe('steps 8 and 9: time, chain and client state (rules 8, 9 and 10)', () => {
  test('a chain to another root is a chain failure', async () => {
    const request = signingRequest()
    const response = signResponse(request, loadCredential('unrelated-root'))
    await expectRule(verify(request, response), 'chain', 'invalid-certificate')
  })
  test('a root that issued the chain but is outside its validity is expired-proof (certificate-time)', async () => {
    const rootNotBefore = parseCertificate(decodeBase64(ROOT_A, 4096), 'anchor').notBefore
    const now = rootNotBefore - 100
    const request = signingRequest()
    const response = signResponse(request, credential, { now })
    await expectRule(verify(request, response, now), 'certificate-time', 'expired-proof')
  })
  test('the leaf floor applies to the leaf', async () => {
    const { request, response } = signed()
    await expectRule(
      verify(request, response, FIXTURE_NOW, () => Number.MAX_SAFE_INTEGER),
      'leaf-floor',
      'revoked-certificate'
    )
  })
  test('the high-water mark applies to created', async () => {
    const { request, response } = signed()
    const floors = { build: 0, highWaterMark: () => FIXTURE_NOW + 400 }
    await expectRule(
      verifyResponse(request, response, roots, FIXTURE_NOW, () => 0, floors),
      'response-time',
      'expired-proof'
    )
  })
})

describe('steps 10 and 11: body digest and signature (rules 11 and 12)', () => {
  test('a second digest line is combined-response-header', () =>
    rejectsResponse(
      { after: add('x-datadog-feature-flags-content-digest', digestOf('x')) },
      'combined-response-header'
    ))
  test('s = floor(n / 2) is low-s, and s = floor(n / 2) + 1 is high-s', async () => {
    const half = Buffer.from('7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a8', 'hex')
    const halfPlusOne = Buffer.from('7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a9', 'hex')
    await rejectsResponse(
      { signature: (raw) => Buffer.concat([raw.subarray(0, 32), half]) },
      'signature-mismatch',
      'invalid-signature'
    )
    await rejectsResponse({ signature: (raw) => Buffer.concat([raw.subarray(0, 32), halfPlusOne]) }, 'signature-high-s')
  })
})
