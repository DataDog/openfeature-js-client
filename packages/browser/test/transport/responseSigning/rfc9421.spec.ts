/** @jest-environment node */
/**
 * Response signing (the FFE profile of RFC 9421, public name v1): one test group for each verifier step and rule of
 * PROFILE.md, without the chain rules (rule 8). The responses come from the independent test signer in
 * `rfc9421Fixtures.ts`.
 */
import { createHash } from 'node:crypto'
import {
  type CheckResult,
  checkResponse,
  type ResponseFailureReason,
  type SigningRequest,
  type SigningResponse,
  verifySignature,
} from '../../../src/transport/responseSigning/rfc9421'
import {
  acceptSignature,
  createSigner,
  digestOf,
  FIXTURE_NOW,
  flipS,
  isHighS,
  type Lines,
  NONCE,
  PROFILE_COMPONENTS,
  type RequestOptions,
  type SignOptions,
  signingRequest,
  signResponse,
  TAG,
} from './rfc9421Fixtures'

const importKey = (spki: Buffer) =>
  globalThis.crypto.subtle.importKey('spki', new Uint8Array(spki), { name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'verify',
  ])
const credential = createSigner()
let publicKey: CryptoKey
beforeAll(async () => {
  publicKey = await importKey(credential.publicKeySpki)
})
const replace = (name: string, value: string | null) => (lines: Lines) => {
  const kept = lines.filter(([key]) => key !== name)
  return value === null ? kept : [...kept, [name, value] as [string, string]]
}
const add = (name: string, value: string) => (lines: Lines) => [...lines, [name, value] as [string, string]]

/** checkResponse, then verifySignature with the leaf key, as the caller runs them around the chain check. */
async function verify(
  request: SigningRequest,
  response: SigningResponse,
  now = FIXTURE_NOW,
  key = publicKey
): Promise<CheckResult> {
  const checked = await checkResponse(request, response, now)
  if (!checked.ok) return checked
  const signature = await verifySignature(checked.proof, key)
  return signature.ok ? checked : signature
}
async function verified(request: SigningRequest, response: SigningResponse, now = FIXTURE_NOW) {
  const result = await verify(request, response, now)
  if (!result.ok) throw new Error(`expected an accept, got ${result.reason} (${result.rule})`)
  return result.proof
}
function signed(options: SignOptions = {}, requestOptions: RequestOptions = {}) {
  const request = signingRequest(requestOptions)
  return { request, response: signResponse(request, credential, options) }
}
async function expectRule(promise: ReturnType<typeof verify>, rule: string, reason: ResponseFailureReason) {
  const result = await promise
  expect(result.ok ? { accepted: true } : { rule: result.rule, reason: result.reason }).toEqual({ rule, reason })
}
async function rejectsResponse(options: SignOptions, rule: string, reason: ResponseFailureReason = 'invalid-proof') {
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
const withoutComponent = (identifier: string) => PROFILE_COMPONENTS.filter((value) => value !== identifier)

describe('accepted responses', () => {
  test('a response signed over the PROFILE components verifies, with created and expires as the proof times', async () => {
    const { request, response } = signed()
    const proof = await verified(request, response)
    expect(proof).toMatchObject({ issuedAt: FIXTURE_NOW, expiresAt: FIXTURE_NOW + 300, verifiedResponseHeaders: {} })
    expect(proof.minimumNotBefore).toBeUndefined()
    expect(Buffer.from(proof.leafDer).toString('base64')).toBe(credential.leafBase64)
    expect(proof.intermediateDers.map((der) => Buffer.from(der).toString('base64'))).toEqual(
      credential.intermediatesBase64
    )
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
  test('components in another order, extra allowed request headers and a comma in capabilities verify', async () => {
    const extra: Lines = [
      ['dd-application-id', 'app-a'],
      ['dd-assignment-token', 'token.v1'],
      ['dd-service', 'checkout'],
      ['authorization', 'Bearer abc'],
      ['x-dd-feature-flags-capabilities', 'a, b'],
      ['x-rkyv', '1'],
    ]
    const request = signingRequest({ extra })
    const components = [...[...MINIMAL].reverse(), ...extra.map(([name]) => `"${name}";req`)]
    await verified(request, signResponse(request, credential, { components }))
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
      await verified(request, response)
      if (url.includes('8443')) expect(response.base).toContain('"@authority";req: preview.ff-cdn.datad0g.com:8443')
      if (url.includes(':443')) expect(response.base).toContain('"@authority";req: preview.ff-cdn.datad0g.com\n')
      if (url.includes('dd_env')) expect(response.base).toContain('"@query";req: ?dd_env=prod&a=%20b')
    }
  })
  test('rule 6: an unknown signature parameter is parameter-unknown', async () => {
    const keyid = createHash('sha256').update(Buffer.from(credential.leafBase64, 'base64')).digest('hex')
    for (const extra of [';x=1.5', ';y=tok', ';z=?0', ';zz=1']) {
      const params = `;created=${FIXTURE_NOW};expires=${FIXTURE_NOW + 300};nonce="${NONCE}";keyid="${keyid}";alg="ecdsa-p256-sha256";tag="${TAG}"${extra}`
      await rejectsResponse({ params }, 'parameter-unknown')
    }
  })
  test('rule 6: a wrong alg with an unknown parameter reports parameter-alg, the first failing rule', async () => {
    const keyid = createHash('sha256').update(Buffer.from(credential.leafBase64, 'base64')).digest('hex')
    const params = `;created=${FIXTURE_NOW};expires=${FIXTURE_NOW + 300};nonce="${NONCE}";keyid="${keyid}";alg="ed25519";tag="${TAG}";x=1`
    await rejectsResponse({ params }, 'parameter-alg')
  })
  test('rule 6: ;req=?1 is the same value as ;req, and the base serializes it as ;req', async () => {
    const { request, response } = signed({
      signatureInput: (value) => value.replace('"@method";req', '"@method";req=?1'),
    })
    await verified(request, response)
    expect(response.base).toContain('"@method";req: POST')
  })
  test('RFC 8941 whitespace in Signature-Input does not change the base', async () => {
    const { request, response } = signed({
      signatureInput: (value) => `other=:AAAA:,   ${value.replace('("@status" ', '( "@status" ').replace('")', '" )')}`,
    })
    await verified(request, response)
  })
  test('other labels are ignored', async () => {
    const { request, response } = signed({ after: (lines) => [...lines, ['signature', 'sig2=:AAAA:']] })
    await verified(request, response)
  })
  test('rule 4: a covered act-on header is verified, and a present header that is not covered is not', async () => {
    const extra: Lines = [
      ['dd-flag-selection-ignored', 'true'],
      ['x-datadog-feature-flags-minimum-leaf-not-before', '1000'],
    ]
    const covered = signed({ extra })
    const proof = await verified(covered.request, covered.response)
    expect(proof.verifiedResponseHeaders).toEqual({
      'dd-flag-selection-ignored': 'true',
      'x-datadog-feature-flags-minimum-leaf-not-before': '1000',
    })
    expect(proof.minimumNotBefore).toBe(1000)
    const uncovered = signed({ extra, components: MINIMAL })
    const plain = await verified(uncovered.request, uncovered.response)
    expect(plain.verifiedResponseHeaders).toEqual({})
    expect(plain.minimumNotBefore).toBeUndefined()
  })
})

describe('step 1: the SDK request (unsupported-request)', () => {
  const lines = (accept: string, digest = digestOf('{}')): Lines => [
    ['content-type', 'application/json'],
    ['dd-client-token', 'pubfixture-token'],
    ['accept-signature', accept],
    ['content-digest', digest],
  ]
  test.each([
    ['absent', [] as Lines],
    ['malformed', [['accept-signature', 'feature-flags=("@status"']] as Lines],
    [
      'without member feature-flags',
      [['accept-signature', acceptSignature().replace(/^feature-flags=/, 'sig=')]] as Lines,
    ],
    ['with a short list', [['accept-signature', acceptSignature(NONCE, withoutComponent('"@query";req'))]] as Lines],
    [
      'with a component outside the allowed set',
      [['accept-signature', acceptSignature(NONCE, [...PROFILE_COMPONENTS, '"x-foo";req'])]] as Lines,
    ],
    ['with an uppercase nonce', [['accept-signature', acceptSignature(NONCE.toUpperCase())]] as Lines],
    ['with the wrong tag', [['accept-signature', acceptSignature().replace(TAG, 'other')]] as Lines],
    ['with an extra parameter', [['accept-signature', `${acceptSignature()};created=1`]] as Lines],
    [
      'with an extra allowed component',
      [['accept-signature', acceptSignature(NONCE, [...PROFILE_COMPONENTS, '"dd-service";req'])]] as Lines,
    ],
    [
      'with a repeated component',
      [['accept-signature', acceptSignature(NONCE, [...PROFILE_COMPONENTS, '"@status"'])]] as Lines,
    ],
    ['with a second member', [['accept-signature', `${acceptSignature()}, sig1=("@status")`]] as Lines],
    [
      'on two lines',
      [
        ['accept-signature', acceptSignature()],
        ['accept-signature', acceptSignature()],
      ] as Lines,
    ],
  ])('Accept-Signature %s is accept-signature', async (_, accept) => {
    const all = lines('').filter(([name]) => name !== 'accept-signature')
    await rejectsRequest({ body: '{}', lines: [...all, ...accept] }, 'accept-signature')
  })
  test.each([
    ['absent', null],
    ['for another body', digestOf('other')],
    ['with another algorithm', `sha-512=:${Buffer.alloc(64).toString('base64')}:`],
    ['with two members', `${digestOf('{}')}, sha-512=:AAAA:`],
  ])('Content-Digest %s is request-digest', async (_, digest) => {
    const all = lines(acceptSignature()).filter(([name]) => name !== 'content-digest')
    await rejectsRequest(
      { body: '{}', lines: digest === null ? all : [...all, ['content-digest', digest]] },
      'request-digest'
    )
  })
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
  test('the first failing rule wins: a changed body and a repeated header report request-digest', async () => {
    const request = signingRequest({
      extra: [
        ['dd-service', 'a'],
        ['dd-service', 'b'],
      ],
    })
    const response = signResponse(signingRequest(), credential)
    await expectRule(
      verify({ ...request, body: new Uint8Array(Buffer.from('{}')) }, response),
      'request-digest',
      'unsupported-request'
    )
  })
  test('an http URL or a fragment is request-shape', async () => {
    await rejectsRequest({ url: 'http://preview.ff-cdn.datad0g.com/precompute-assignments' }, 'request-shape')
    await rejectsRequest({ url: 'https://preview.ff-cdn.datad0g.com/p#x' }, 'request-shape')
  })
})

describe('steps 2 and 3: status and proof syntax', () => {
  test('a status other than 200 is response-status', () => rejectsResponse({ status: 500 }, 'response-status'))
  test.each([
    ['garbage', () => 'feature-flags=(', 'signature-input-syntax'],
    ['a duplicate parameter key', (value: string) => `${value};alg="ecdsa-p256-sha256"`, 'signature-input-syntax'],
    ['a feature-flags member that is not an inner list', () => 'feature-flags="x"', 'signature-input-syntax'],
    [
      'a component that is not a string',
      (value: string) => value.replace('"@status"', 'status'),
      'signature-input-syntax',
    ],
    ['an RFC 9651 date', (value: string) => `${value};d=@1`, 'signature-input-syntax'],
    ['a trailing comma', (value: string) => `${value},`, 'signature-input-syntax'],
    ['only another label', (value: string) => value.replace(/^feature-flags=/, 'sig1='), 'missing-proof'],
    ['two feature-flags members', (value: string) => `${value}, ${value}`, 'duplicate-proof'],
  ])('Signature-Input with %s', (_, signatureInput, rule) =>
    rejectsResponse({ signatureInput }, rule, rule === 'missing-proof' ? 'missing-proof' : 'invalid-proof')
  )
  test.each([
    ['a token', 'feature-flags=abc', 'signature-syntax'],
    ['non-canonical base64', 'feature-flags=:AB:', 'signature-syntax'],
    ['an inner list', 'feature-flags=(:AAAA:)', 'signature-syntax'],
    ['a parameter', 'feature-flags=:AAAA:;key=1', 'signature-syntax'],
    ['only another label', 'sig1=:AAAA:', 'missing-proof'],
  ])('Signature with %s', (_, value, rule) =>
    rejectsResponse(
      { after: replace('signature', value) },
      rule,
      rule === 'missing-proof' ? 'missing-proof' : 'invalid-proof'
    )
  )
  test.each([
    'signature-input',
    'signature',
    'x-datadog-feature-flags-signing-certificate',
    'x-datadog-feature-flags-signing-chain',
    'x-datadog-feature-flags-content-digest',
  ])('an absent %s is missing-proof', (name) =>
    rejectsResponse({ after: replace(name, null) }, 'missing-proof', 'missing-proof')
  )
  test('a second feature-flags member on another line is duplicate-proof, and joined proof header lines fail their encoding', async () => {
    await rejectsResponse({ after: add('signature', 'feature-flags=:AAAA:') }, 'duplicate-proof')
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

describe('step 4: covered components (rules 1, 2 and 3)', () => {
  test.each([
    ['a component outside the allowed set', [...PROFILE_COMPONENTS, '"x-foo"']],
    ['a response component with ;req', [...PROFILE_COMPONENTS, '"@status";req']],
    ['a request component without ;req', [...PROFILE_COMPONENTS, '"@method"']],
    ['a parameter other than req', [...PROFILE_COMPONENTS, '"dd-client-token";key="a"']],
    ['req=?0', [...PROFILE_COMPONENTS, '"content-digest";req=?0']],
    ['an uppercase name', [...PROFILE_COMPONENTS, '"Content-Type"']],
  ])('%s is component-not-allowed', async (_, components) => {
    const { request } = signed()
    // The signer cannot compute a value for some of these, so the edge never signs: the input alone fails.
    const response = signResponse(request, credential)
    response.headers.set(
      'signature-input',
      response.headers
        .get('signature-input')!
        .replace(/^feature-flags=\([^)]*\)/, `feature-flags=(${components.join(' ')})`)
    )
    await expectRule(verify(request, response), 'component-not-allowed', 'invalid-proof')
  })
  test('a repeated component is component-duplicate', () =>
    rejectsResponse({ components: [...PROFILE_COMPONENTS, '"@status"'] }, 'component-duplicate'))
  test.each(PROFILE_COMPONENTS)('rule 1: a missing %s is required-component-missing', (identifier) =>
    rejectsResponse({ components: withoutComponent(identifier) }, 'required-component-missing')
  )
  test.each([
    'dd-application-id',
    'dd-assignment-token',
    'dd-service',
    'authorization',
    'x-rkyv',
    'x-dd-feature-flags-capabilities',
  ])('rule 3: a sent %s that is not covered is request-header-not-covered', async (name) => {
    const request = signingRequest({ extra: [[name, 'value']] })
    await expectRule(
      verify(request, signResponse(request, credential, { components: MINIMAL })),
      'request-header-not-covered',
      'invalid-proof'
    )
  })
})

describe('step 5: signature parameters (rule 6)', () => {
  const keyid = createHash('sha256').update(Buffer.from(credential.leafBase64, 'base64')).digest('hex')
  const params = (values: Record<string, string | undefined>) => {
    const all: Record<string, string | undefined> = {
      created: String(FIXTURE_NOW),
      expires: String(FIXTURE_NOW + 300),
      nonce: `"${NONCE}"`,
      keyid: `"${keyid}"`,
      alg: '"ecdsa-p256-sha256"',
      tag: `"${TAG}"`,
      ...values,
    }
    return Object.entries(all)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `;${key}=${value}`)
      .join('')
  }
  test.each([
    ['alg', { alg: '"ed25519"' }],
    ['alg', { alg: undefined }],
    ['alg', { alg: 'ecdsa-p256-sha256' }],
    ['tag', { tag: '"datadog.feature-flags.precomputed-assignments.v2"' }],
    ['tag', { tag: undefined }],
    ['nonce', { nonce: '"ffeeddccbbaa99887766554433221100"' }],
    ['nonce', { nonce: undefined }],
    ['keyid', { keyid: `"${keyid.toUpperCase()}"` }],
    ['keyid', { keyid: `"${'0'.repeat(64)}"` }],
    ['keyid', { keyid: undefined }],
    ['created', { created: undefined }],
    ['created', { created: `"${FIXTURE_NOW}"` }],
    ['created', { created: '-1' }],
    ['created', { created: `${FIXTURE_NOW}.0` }],
    ['expires', { expires: undefined }],
    ['expires', { expires: '?1' }],
  ])('parameter-%s: %j', (name, values) => rejectsResponse({ params: params(values) }, `parameter-${name}`))
  test('replay to another nonce is parameter-nonce', async () => {
    const response = signResponse(signingRequest(), credential)
    await expectRule(
      verify(signingRequest({ nonce: 'ffeeddccbbaa99887766554433221100' }), response),
      'parameter-nonce',
      'invalid-proof'
    )
  })
})

describe('steps 6 and 7: proof headers and covered values (rule 5)', () => {
  test('the leaf and chain encodings', async () => {
    await rejectsResponse(
      { after: replace('x-datadog-feature-flags-signing-certificate', `${credential.leafBase64.slice(0, -4)}====`) },
      'certificate-base64'
    )
    await rejectsResponse(
      { after: replace('x-datadog-feature-flags-signing-certificate', 'A'.repeat(5500)) },
      'certificate-size'
    )
    await rejectsResponse(
      {
        after: replace(
          'x-datadog-feature-flags-signing-chain',
          `${credential.intermediatesBase64[0]},${'A'.repeat(5500)}`
        ),
      },
      'certificate-size'
    )
    // One entry over the size limit is certificate-size, not chain-count: the count is valid.
    await rejectsResponse(
      { after: replace('x-datadog-feature-flags-signing-chain', 'A'.repeat(17000)) },
      'certificate-size'
    )
    const seven = Array.from(
      { length: 7 },
      (_, index) => credential.intermediatesBase64[index % credential.intermediatesBase64.length]
    ).join(',')
    await rejectsResponse({ after: replace('x-datadog-feature-flags-signing-chain', seven) }, 'chain-count')
    await rejectsResponse(
      { after: replace('x-datadog-feature-flags-signing-chain', `${credential.intermediatesBase64[0]},@@@@`) },
      'chain-encoding'
    )
  })
  test('another leaf than keyid is parameter-keyid', async () => {
    await rejectsResponse(
      { after: replace('x-datadog-feature-flags-signing-certificate', createSigner().leafBase64) },
      'parameter-keyid'
    )
  })
  test('an absent covered component is covered-component-absent', async () => {
    await rejectsResponse({ after: replace('content-type', null) }, 'covered-component-absent')
    const extra: Lines = [['dd-flag-selection-ignored', 'true']]
    await rejectsResponse({ extra, after: replace('dd-flag-selection-ignored', null) }, 'covered-component-absent')
  })
  test('rule 5: a covered response header on two lines, or with a comma, is combined-response-header', async () => {
    await rejectsResponse({ after: add('content-type', 'application/json') }, 'combined-response-header')
    await rejectsResponse(
      { extra: [['dd-flag-selection-ignored', 'true']], after: add('dd-flag-selection-ignored', 'false') },
      'combined-response-header'
    )
  })
  test('a covered value outside printable ASCII is header-value-not-ascii', () =>
    rejectsResponse({ extra: [['dd-flag-selection-ignored', 'tr\tue']] }, 'header-value-not-ascii'))
  test('a covered minimum leaf not-before that is not a decimal is minimum-leaf-not-before-syntax', async () => {
    for (const value of ['1e3', '01', '-1', '99999999999999999'])
      await rejectsResponse(
        { extra: [['x-datadog-feature-flags-minimum-leaf-not-before', value]] },
        'minimum-leaf-not-before-syntax'
      )
  })
})

describe('step 8: the proof window (rule 9)', () => {
  test.each([
    ['expired', { created: FIXTURE_NOW - 300, expires: FIXTURE_NOW }],
    ['created after now + 30', { created: FIXTURE_NOW + 31, expires: FIXTURE_NOW + 300 }],
    ['a window longer than 300 s', { created: FIXTURE_NOW, expires: FIXTURE_NOW + 301 }],
    ['created equal to expires', { created: FIXTURE_NOW + 10, expires: FIXTURE_NOW + 10 }],
  ])('%s is response-time', (_, times) => rejectsResponse(times, 'response-time', 'expired-proof'))
  test('created 30 s in the future is accepted', async () => {
    const { request, response } = signed({ created: FIXTURE_NOW + 30, expires: FIXTURE_NOW + 300 })
    await verified(request, response)
  })
  test('the window uses the given now', async () => {
    const { request, response } = signed()
    await expectRule(verify(request, response, FIXTURE_NOW + 300), 'response-time', 'expired-proof')
    await verified(request, response, FIXTURE_NOW + 299)
  })
})

describe('steps 10 and 11: body digest and signature (rules 11 and 12)', () => {
  test('the response digest syntax', async () => {
    await rejectsResponse(
      { after: replace('x-datadog-feature-flags-content-digest', `sha-512=:${Buffer.alloc(64).toString('base64')}:`) },
      'response-digest-syntax'
    )
    await rejectsResponse(
      { after: replace('x-datadog-feature-flags-content-digest', `sha-256=:${Buffer.alloc(31).toString('base64')}:`) },
      'response-digest-syntax'
    )
    await rejectsResponse(
      { after: add('x-datadog-feature-flags-content-digest', digestOf('x')) },
      'combined-response-header'
    )
  })
  test('a changed body is response-digest', async () => {
    const { request, response } = signed()
    await expectRule(
      verify(request, { ...response, body: new Uint8Array(Buffer.from('{"data":{}}')) }),
      'response-digest',
      'invalid-signature'
    )
  })
  test.each([63, 65, 70])('a signature of %d bytes is signature-length', (length) =>
    rejectsResponse(
      { signature: (raw) => Buffer.concat([raw, Buffer.alloc(8)]).subarray(0, length) },
      'signature-length'
    )
  )
  test('a DER signature is signature-length', () =>
    rejectsResponse({ signature: () => Buffer.alloc(71, 1) }, 'signature-length'))
  test('r or s of 0 or n is signature-encoding', async () => {
    const n = Buffer.from('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551', 'hex')
    await rejectsResponse(
      { signature: (raw) => Buffer.concat([Buffer.alloc(32), raw.subarray(32)]) },
      'signature-encoding'
    )
    await rejectsResponse({ signature: (raw) => Buffer.concat([raw.subarray(0, 32), n]) }, 'signature-encoding')
  })
  test('the other encoding of a valid signature, s > n / 2, is signature-high-s', async () => {
    const { request, response } = signed({ signature: flipS })
    expect(isHighS(Buffer.from(/feature-flags=:([^:]+):/.exec(response.headers.get('signature')!)![1], 'base64'))).toBe(
      true
    )
    await expectRule(verify(request, response), 'signature-high-s', 'invalid-proof')
  })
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
  test('another public key is signature-mismatch', async () => {
    const { request, response } = signed()
    const other = await importKey(createSigner().publicKeySpki)
    await expectRule(verify(request, response, FIXTURE_NOW, other), 'signature-mismatch', 'invalid-signature')
  })
  test('a changed signature, covered value or request is signature-mismatch', async () => {
    await rejectsResponse(
      { signature: (raw) => Buffer.concat([raw.subarray(0, 63), Buffer.from([raw[63] ^ 1])]) },
      'signature-mismatch',
      'invalid-signature'
    )
    await rejectsResponse({ after: replace('content-type', 'text/plain') }, 'signature-mismatch', 'invalid-signature')
    const extra: Lines = [['dd-flag-selection-ignored', 'true']]
    await rejectsResponse(
      { extra, after: replace('dd-flag-selection-ignored', 'false') },
      'signature-mismatch',
      'invalid-signature'
    )
    // Replay to another client token or path.
    const response = signResponse(signingRequest(), credential)
    const otherToken = signingRequest({
      lines: signingRequest().fieldLines.map(([name, value]) => [
        name,
        name === 'dd-client-token' ? 'pubother' : value,
      ]),
    })
    await expectRule(verify(otherToken, response), 'signature-mismatch', 'invalid-signature')
    await expectRule(
      verify(signingRequest({ url: 'https://preview.ff-cdn.datad0g.com/other' }), response),
      'signature-mismatch',
      'invalid-signature'
    )
  })
  test('an uncovered response header can change without a failure', async () => {
    const { request, response } = signed({
      components: MINIMAL,
      extra: [['dd-flag-selection-ignored', 'true']],
      after: replace('dd-flag-selection-ignored', 'false'),
    })
    await expect(verified(request, response)).resolves.toMatchObject({ verifiedResponseHeaders: {} })
  })
})

describe('the two steps around the chain check', () => {
  test('checkResponse returns the signature base and the raw signature', async () => {
    const { request, response } = signed()
    const checked = await checkResponse(request, response, FIXTURE_NOW)
    if (!checked.ok) throw new Error(checked.rule)
    expect(new TextDecoder().decode(checked.proof.signatureBase)).toBe(response.base)
    expect(checked.proof.signature).toHaveLength(64)
  })
  // Steps 10 and 11 come after the chain (step 9), so checkResponse accepts these responses and verifySignature
  // rejects them.
  test.each([
    [
      'a changed body',
      { after: (lines: Lines) => lines },
      { body: new Uint8Array(Buffer.from('{"data":{}}')) },
      'response-digest',
      'invalid-signature',
    ],
    [
      'a digest of another algorithm',
      {
        after: replace('x-datadog-feature-flags-content-digest', `sha-512=:${Buffer.alloc(64).toString('base64')}:`),
      },
      {},
      'response-digest-syntax',
      'invalid-proof',
    ],
    [
      'a signature of 63 bytes',
      { signature: (raw: Buffer) => raw.subarray(0, 63) },
      {},
      'signature-length',
      'invalid-proof',
    ],
    ['a high-s signature', { signature: flipS }, {}, 'signature-high-s', 'invalid-proof'],
    [
      'a changed signature',
      { signature: (raw: Buffer) => Buffer.concat([raw.subarray(0, 63), Buffer.from([raw[63] ^ 1])]) },
      {},
      'signature-mismatch',
      'invalid-signature',
    ],
  ] as const)('%s passes checkResponse and fails verifySignature', async (_, options, change, rule, reason) => {
    const { request, response } = signed(options as SignOptions)
    const checked = await checkResponse(request, { ...response, ...change }, FIXTURE_NOW)
    if (!checked.ok) throw new Error(checked.rule)
    expect(await verifySignature(checked.proof, publicKey)).toEqual({ ok: false, reason, rule })
  })
  test('verifySignature checks the digest before the signature', async () => {
    const { request, response } = signed({ signature: flipS })
    const checked = await checkResponse(request, { ...response, body: new Uint8Array(1) }, FIXTURE_NOW)
    if (!checked.ok) throw new Error(checked.rule)
    expect(await verifySignature(checked.proof, publicKey)).toMatchObject({ ok: false, rule: 'response-digest' })
  })
})

describe('arms without a corpus case', () => {
  test('a body of 2 MiB verifies, and one byte more is response-too-large', async () => {
    const big = 'x'.repeat(2 * 1024 * 1024)
    const fits = signed({ body: big })
    await verified(fits.request, fits.response)
    await rejectsResponse({ body: `${big}x` }, 'response-too-large', 'response-too-large')
  })
  test('no WebCrypto is unavailable-crypto, not a throw', async () => {
    const { request, response } = signed()
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined })
    try {
      await expectRule(verify(request, response), 'unavailable-crypto', 'unavailable-crypto')
    } finally {
      Object.defineProperty(globalThis, 'crypto', saved)
    }
  })
  test('credentials, another method, a large body or a bad URL is request-shape', async () => {
    await rejectsRequest({ url: 'https://u@preview.ff-cdn.datad0g.com/precompute-assignments' }, 'request-shape')
    await rejectsRequest({ url: 'https://:p@preview.ff-cdn.datad0g.com/precompute-assignments' }, 'request-shape')
    await rejectsRequest({ url: 'not a url' }, 'request-shape')
    await rejectsRequest({ body: 'x'.repeat(1024 * 1024 + 1) }, 'request-shape')
    const response = signResponse(signingRequest(), credential)
    await expectRule(verify({ ...signingRequest(), method: 'GET' }, response), 'request-shape', 'unsupported-request')
  })
  test('Accept-Signature with another alg is accept-signature', () =>
    rejectsRequest(
      {
        lines: signingRequest().fieldLines.map(([name, value]) => [
          name,
          name === 'accept-signature' ? value.replace('ecdsa-p256-sha256', 'ed25519') : value,
        ]),
      },
      'accept-signature'
    ))
  test('a minimum leaf not-before above 2^53 is a syntax error, and 0 is a value', async () => {
    await rejectsResponse(
      { extra: [['x-datadog-feature-flags-minimum-leaf-not-before', '9007199254740993']] },
      'minimum-leaf-not-before-syntax'
    )
    const zero = signed({ extra: [['x-datadog-feature-flags-minimum-leaf-not-before', '0']] })
    expect((await verified(zero.request, zero.response)).minimumNotBefore).toBe(0)
  })
  test.each([
    'x-datadog-feature-flags-signing-certificate',
    'x-datadog-feature-flags-signing-chain',
    'x-datadog-feature-flags-content-digest',
    'signature-input',
    'signature',
  ])('an empty %s is missing-proof', (name) =>
    rejectsResponse({ after: replace(name, '') }, 'missing-proof', 'missing-proof')
  )
  test('a key that cannot verify ECDSA throws instead of returning a rule', async () => {
    const { request, response } = signed()
    const checked = await checkResponse(request, response, FIXTURE_NOW)
    if (!checked.ok) throw new Error(checked.rule)
    const hmac = await globalThis.crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
      'verify',
    ])
    await expect(verifySignature(checked.proof, hmac as CryptoKey)).rejects.toThrow()
  })
  test('rule 5: a no-break space at the edge of a request header is request-header-not-ascii', () =>
    rejectsRequest({ extra: [['dd-service', ' svc']] }, 'request-header-not-ascii'))
})
