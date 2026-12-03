/**
 * An independent response signer for tests (the RFC 9421 profile, public name v1). It is written from PROFILE.md and RFC 9421 only, and does not
 * call the SDK. The RFC 9421 verifier does not parse certificates, so the signer sends fixed opaque bytes as the leaf
 * and chain, and the tests pass its public key to the verifier.
 */
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'
import type { SigningRequest } from '../../../src/transport/responseSigning/rfc9421'

export const FIXTURE_NOW = 1795089600

export const TAG = 'datadog.feature-flags.precomputed-assignments.v1'
export const NONCE = '00112233445566778899aabbccddeeff'
export const PROFILE_COMPONENTS = [
  '"@status"',
  '"content-type"',
  '"x-datadog-feature-flags-content-digest"',
  '"x-datadog-feature-flags-signing-certificate"',
  '"x-datadog-feature-flags-signing-chain"',
  '"@method";req',
  '"@authority";req',
  '"@path";req',
  '"@query";req',
  '"content-digest";req',
  '"dd-client-token";req',
]
/** The rule 2 request headers, in the order of the rule 2 list. */
const ALLOWED_REQUEST = [
  'content-digest',
  'dd-client-token',
  'authorization',
  'content-type',
  'dd-application-id',
  'dd-assignment-token',
  'dd-service',
  'x-rkyv',
  'x-dd-feature-flags-capabilities',
]
const ACT_ON = ['dd-flag-selection-ignored', 'x-datadog-feature-flags-minimum-leaf-not-before']

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest()
export const digestOf = (bytes: Uint8Array | string) => `sha-256=:${sha(bytes).toString('base64')}:`

export function acceptSignature(nonce = NONCE, components = PROFILE_COMPONENTS): string {
  return `ffe=(${components.join(' ')});nonce="${nonce}";tag="${TAG}";alg="ecdsa-p256-sha256"`
}

export type Lines = Array<[string, string]>
export interface RequestOptions {
  url?: string
  body?: string
  nonce?: string
  /** Extra request field lines, after the default ones. */
  extra?: Lines
  /** Replace the default field lines. */
  lines?: Lines
}
export function signingRequest(options: RequestOptions = {}): SigningRequest {
  const body = options.body ?? '{"data":{"type":"precompute-assignments-request"}}'
  const lines: Lines = options.lines ?? [
    ['content-type', 'application/vnd.api+json'],
    ['dd-client-token', 'pubfixture-token'],
    ['accept-signature', acceptSignature(options.nonce)],
    ['content-digest', digestOf(body)],
    ...(options.extra ?? []),
  ]
  const headers = new Headers()
  for (const [name, value] of lines) headers.append(name, value)
  return {
    url: options.url ?? 'https://preview.ff-cdn.datad0g.com/precompute-assignments',
    method: 'POST',
    headers,
    body: new Uint8Array(Buffer.from(body)),
    fieldLines: lines,
  }
}

export interface Signer {
  privateKey: KeyObject
  /** The SPKI DER of the signing key, as the caller would take it from the leaf. */
  publicKeySpki: Buffer
  leafBase64: string
  intermediatesBase64: string[]
}
/** A P-256 signer with opaque leaf and intermediate bytes. */
export function createSigner(intermediates = 2): Signer {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return {
    privateKey,
    publicKeySpki: publicKey.export({ type: 'spki', format: 'der' }),
    leafBase64: randomBytes(480).toString('base64'),
    intermediatesBase64: Array.from({ length: intermediates }, () => randomBytes(540).toString('base64')),
  }
}
export interface SignOptions {
  now?: number
  status?: number
  body?: string
  /** Response field lines added before signing. */
  extra?: Lines
  /** The covered component identifiers. Default: PROFILE order, then the sent allowed headers, then act-on headers. */
  components?: string[]
  /** The signature parameters after the inner list. Default: created, expires, nonce, keyid, alg, tag. */
  params?: string
  created?: number
  expires?: number
  nonce?: string
  /** Change the response field lines after the edge computed the base. */
  after?: (lines: Lines) => Lines
  /** Change the signature bytes (raw r || s). The default signature is low-s. */
  signature?: (raw: Buffer) => Buffer
  /** Replace the whole Signature-Input value. */
  signatureInput?: (value: string) => string
}

const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')
/** r || (n - s): the other valid encoding of the same signature. */
export function flipS(raw: Buffer): Buffer {
  const s = BigInt(`0x${raw.subarray(32).toString('hex')}`)
  return Buffer.concat([raw.subarray(0, 32), Buffer.from((P256_ORDER - s).toString(16).padStart(64, '0'), 'hex')])
}
/** True when s > n / 2. */
export function isHighS(raw: Buffer): boolean {
  return BigInt(`0x${raw.subarray(32).toString('hex')}`) > P256_ORDER / BigInt(2)
}

function requestLine(request: SigningRequest, name: string): string {
  const values = request.fieldLines.filter(([key]) => key === name).map(([, value]) => value.trim())
  if (values.length !== 1) throw new Error(`test signer: request header ${name}`)
  return values[0]
}
function responseLine(lines: Lines, name: string): string {
  const values = lines.filter(([key]) => key === name).map(([, value]) => value.trim())
  if (values.length !== 1) throw new Error(`test signer: response header ${name}`)
  return values[0]
}
/** RFC 9421 section 2.5, built with plain string operations. */
export function base(request: SigningRequest, status: number, lines: Lines, components: string[], params: string) {
  const url = new URL(request.url)
  const out = components.map((identifier) => {
    const [, name, req] = /^"([^"]+)"(;req)?$/.exec(identifier)!
    let value: string
    if (name === '@status') value = String(status)
    else if (name === '@method') value = request.method
    else if (name === '@authority') value = url.host
    else if (name === '@path') value = url.pathname
    else if (name === '@query') value = url.search || '?'
    else value = req ? requestLine(request, name) : responseLine(lines, name)
    return `${identifier}: ${value}`
  })
  out.push(`"@signature-params": (${components.join(' ')})${params}`)
  return out.join('\n')
}

export function signResponse(request: SigningRequest, signer: Signer, options: SignOptions = {}) {
  const now = options.now ?? FIXTURE_NOW
  const status = options.status ?? 200
  const body = Buffer.from(options.body ?? '{"data":{"attributes":{"flags":{}}}}')
  const created = options.created ?? now
  const expires = options.expires ?? created + 300
  const keyid = sha(Buffer.from(signer.leafBase64, 'base64')).toString('hex')
  let lines: Lines = [
    ['content-type', 'application/json'],
    ['x-datadog-feature-flags-content-digest', digestOf(body)],
    ['x-datadog-feature-flags-signing-certificate', signer.leafBase64],
    ['x-datadog-feature-flags-signing-chain', signer.intermediatesBase64.join(',')],
    ...(options.extra ?? []),
  ]
  const sent = new Set(request.fieldLines.map(([name]) => name))
  const components = options.components ?? [
    ...PROFILE_COMPONENTS,
    ...ALLOWED_REQUEST.filter((name) => sent.has(name) && !PROFILE_COMPONENTS.includes(`"${name}";req`)).map(
      (name) => `"${name}";req`
    ),
    ...ACT_ON.filter((name) => lines.some(([key]) => key === name)).map((name) => `"${name}"`),
  ]
  const params =
    options.params ??
    `;created=${created};expires=${expires};nonce="${options.nonce ?? NONCE}";keyid="${keyid}";alg="ecdsa-p256-sha256";tag="${TAG}"`
  const text = base(request, status, lines, components, params)
  let raw: Buffer = sign('sha256', Buffer.from(text), { key: signer.privateKey, dsaEncoding: 'ieee-p1363' })
  if (isHighS(raw)) raw = flipS(raw)
  if (options.signature) raw = options.signature(raw)
  const input = `ffe=(${components.join(' ')})${params}`
  lines.push(
    ['signature-input', options.signatureInput ? options.signatureInput(input) : input],
    ['signature', `ffe=:${raw.toString('base64')}:`]
  )
  if (options.after) lines = options.after(lines)
  // Fetch joins repeated field lines with ", ", as a browser does.
  const headers = new Headers()
  for (const [name, value] of lines) headers.append(name, value)
  return { status, headers, body: new Uint8Array(body), base: text, lines }
}
