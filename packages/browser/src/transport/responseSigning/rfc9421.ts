import {
  type BareItem,
  type Dictionary,
  type InnerList,
  type Item,
  isInnerList,
  parseDictionary,
  serializeInnerList,
  serializeItem,
} from './structuredFields'

/**
 * Response signing v1: the FFE profile of RFC 9421 HTTP Message Signatures (ffe-system-test-data
 * `response-signing/v1/PROFILE.md`). This module checks the signature headers, the signature base, the digests, the
 * proof window and the ECDSA P-256 signature with the leaf public key. It does not parse certificates and does not
 * check the chain (PROFILE.md rule 8): the caller does that with the leaf and chain that this module returns.
 *
 * Internal: no entry point imports this module yet.
 */
export const SIGNATURE_LABEL = 'feature-flags'
export const SIGNATURE_TAG = 'datadog.feature-flags.precomputed-assignments.v1'
export const SIGNATURE_ALG = 'ecdsa-p256-sha256'
export const ACCEPT_SIGNATURE_HEADER = 'accept-signature'
export const CONTENT_DIGEST_HEADER = 'content-digest'
export const RESPONSE_DIGEST_HEADER = 'x-datadog-feature-flags-content-digest'
export const SIGNING_CERTIFICATE_HEADER = 'x-datadog-feature-flags-signing-certificate'
/** Intermediate certificates: 1 to 3 standard base64 DER entries joined by ',', index 0 issued the leaf. */
export const SIGNING_CHAIN_HEADER = 'x-datadog-feature-flags-signing-chain'
/** DRAFT wire, pending the edge. Unix seconds: the signed minimum not-before of a leaf for the trust anchor. */
export const MINIMUM_LEAF_NOT_BEFORE_HEADER = 'x-datadog-feature-flags-minimum-leaf-not-before'
const FLAG_SELECTION_IGNORED_HEADER = 'dd-flag-selection-ignored'
const CAPABILITIES_HEADER = 'x-dd-feature-flags-capabilities'
const MAX_SIGNED_REQUEST = 1024 * 1024
const MAX_SIGNED_RESPONSE = 2 * 1024 * 1024
const MAX_CERTIFICATE = 4096
const MAX_INTERMEDIATES = 3
const MAX_BASE64_CERTIFICATE = 4 * Math.ceil(MAX_CERTIFICATE / 3)
/** Rule 9: a proof can be issued at most this far in the future. */
const CLOCK_TOLERANCE_SECONDS = 30
/** Rule 9: the longest proof window. */
const MAX_PROOF_WINDOW_SECONDS = 300
const bigEndian = (value: string) => Uint8Array.from(value.match(/../g)!, (pair) => parseInt(pair, 16))
/** The P-256 group order n. */
const P256_ORDER = bigEndian('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')
/** floor(n / 2): the largest low-s value. */
const P256_HALF_ORDER = bigEndian('7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a8')

/** Rule 2, request side: the components that a signature can cover with `;req`. */
export const ALLOWED_REQUEST_HEADERS = [
  'content-digest',
  'dd-client-token',
  'authorization',
  'content-type',
  'dd-application-id',
  'dd-assignment-token',
  'dd-service',
  'x-rkyv',
  CAPABILITIES_HEADER,
] as const
const ALLOWED_REQUEST_COMPONENTS = new Set<string>([
  '@method',
  '@authority',
  '@path',
  '@query',
  ...ALLOWED_REQUEST_HEADERS,
])
/** Rule 2, response side. */
const ALLOWED_RESPONSE_COMPONENTS = new Set([
  '@status',
  'content-type',
  RESPONSE_DIGEST_HEADER,
  SIGNING_CERTIFICATE_HEADER,
  SIGNING_CHAIN_HEADER,
  MINIMUM_LEAF_NOT_BEFORE_HEADER,
  FLAG_SELECTION_IGNORED_HEADER,
])
/** Rule 6: the only signature parameters. */
const SIGNATURE_PARAMETERS = ['created', 'expires', 'nonce', 'keyid', 'alg', 'tag']
/** Rule 4: the response headers that the SDK acts on, only when the signature covers them. */
const ACT_ON_HEADERS = [FLAG_SELECTION_IGNORED_HEADER, MINIMUM_LEAF_NOT_BEFORE_HEADER]

interface Component {
  name: string
  req: boolean
}
/**
 * The components that the SDK requests, in PROFILE.md "Request" order. The verifier also requires each one, so a
 * shorter Accept-Signature cannot leave the body, the chain or the client token unbound.
 */
export const REQUESTED_COMPONENTS: readonly Component[] = [
  { name: '@status', req: false },
  { name: 'content-type', req: false },
  { name: RESPONSE_DIGEST_HEADER, req: false },
  { name: SIGNING_CERTIFICATE_HEADER, req: false },
  { name: SIGNING_CHAIN_HEADER, req: false },
  { name: '@method', req: true },
  { name: '@authority', req: true },
  { name: '@path', req: true },
  { name: '@query', req: true },
  { name: 'content-digest', req: true },
  { name: 'dd-client-token', req: true },
]

/** The shared SDK reason codes that this module can report. */
export type ResponseFailureReason =
  | 'unsupported-request'
  | 'unavailable-crypto'
  | 'missing-proof'
  | 'invalid-proof'
  | 'response-too-large'
  | 'invalid-signature'
  | 'expired-proof'

/**
 * The rule codes (the corpus `rejection_reason`) and the shared SDK reason code of each. Debug logs report the
 * rule code; errors and warnings report only the SDK reason code.
 */
const RULES = {
  'unavailable-crypto': 'unavailable-crypto',
  'accept-signature': 'unsupported-request',
  'request-digest': 'unsupported-request',
  'duplicate-request-header': 'unsupported-request',
  'request-header-not-ascii': 'unsupported-request',
  'combined-semantic-header': 'unsupported-request',
  'request-shape': 'unsupported-request',
  'response-too-large': 'response-too-large',
  'response-status': 'invalid-proof',
  'signature-input-syntax': 'invalid-proof',
  'signature-syntax': 'invalid-proof',
  'missing-proof': 'missing-proof',
  'duplicate-proof': 'invalid-proof',
  'component-not-allowed': 'invalid-proof',
  'component-duplicate': 'invalid-proof',
  'required-component-missing': 'invalid-proof',
  'request-header-not-covered': 'invalid-proof',
  'parameter-unknown': 'invalid-proof',
  'parameter-alg': 'invalid-proof',
  'parameter-tag': 'invalid-proof',
  'parameter-nonce': 'invalid-proof',
  'parameter-keyid': 'invalid-proof',
  'parameter-created': 'invalid-proof',
  'parameter-expires': 'invalid-proof',
  'certificate-base64': 'invalid-proof',
  'certificate-size': 'invalid-proof',
  'chain-count': 'invalid-proof',
  'chain-encoding': 'invalid-proof',
  'covered-component-absent': 'invalid-proof',
  'combined-response-header': 'invalid-proof',
  'header-value-not-ascii': 'invalid-proof',
  'minimum-leaf-not-before-syntax': 'invalid-proof',
  'response-time': 'expired-proof',
  'response-digest-syntax': 'invalid-proof',
  'response-digest': 'invalid-signature',
  'signature-length': 'invalid-proof',
  'signature-encoding': 'invalid-proof',
  'signature-high-s': 'invalid-proof',
  'signature-mismatch': 'invalid-signature',
} as const satisfies Record<string, ResponseFailureReason>
export type SignatureRule = keyof typeof RULES

/** A failed check. It holds only fixed codes, never request or response contents. */
class RuleFailure extends Error {
  constructor(readonly rule: SignatureRule) {
    super(rule)
  }
}
function check(condition: unknown, rule: SignatureRule): asserts condition {
  if (!condition) throw new RuleFailure(rule)
}

/** One field line: a header name in lowercase and its value. The SDK's own request keeps its lines in order. */
export type FieldLine = readonly [string, string]
export interface SigningRequest {
  url: string
  method: string
  body: Uint8Array
  /** The SDK's own field lines (lowercase names, in order). The caller sends exactly these lines. */
  fieldLines: readonly FieldLine[]
}
export interface SigningResponse {
  status: number
  headers: Headers
  body: Uint8Array
}

/**
 * A response that passed every check before the chain. Its values are not trusted until the chain check accepts
 * `leafDer` and verifySignature accepts the signature with the key of that leaf.
 */
export interface ParsedProof {
  /** `created`, unix seconds. */
  issuedAt: number
  /** `expires`, unix seconds. */
  expiresAt: number
  /** The leaf DER from the signing certificate header. `keyid` is its SHA-256. */
  leafDer: Uint8Array
  /** The intermediate DERs from the signing chain header, index 0 issued the leaf. */
  intermediateDers: Uint8Array[]
  /** DRAFT: the signed minimum leaf not-before value, when the signature covers it. */
  minimumNotBefore?: number
  /** Rule 4: only covered act-on headers and their values. */
  verifiedResponseHeaders: Record<string, string>
  /** The RFC 9421 signature base. Never log it: it holds the client token and authorization in clear text. */
  signatureBase: Uint8Array
  /** The raw signature bytes of the `feature-flags` member. verifySignature checks their length and encoding. */
  signature: Uint8Array
  /** The response digest header value. verifySignature checks it against `body`. */
  responseDigest: string
  /** The response body bytes, after content decoding. */
  body: Uint8Array
}
export type RuleResult = { ok: false; reason: ResponseFailureReason; rule: SignatureRule }
export type CheckResult = { ok: true; proof: ParsedProof } | RuleResult
export type SignatureResult = { ok: true } | RuleResult

/** Runs `step` and maps a failed rule to its result. An unexpected error still throws. */
async function ruleResult<T>(step: () => Promise<T>): Promise<T | RuleResult> {
  try {
    return await step()
  } catch (error) {
    if (!(error instanceof RuleFailure)) throw error
    return { ok: false, reason: RULES[error.rule], rule: error.rule }
  }
}

function cryptoProvider(): Crypto {
  check(globalThis.crypto?.subtle && globalThis.crypto?.getRandomValues, 'unavailable-crypto')
  return globalThis.crypto
}
function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}
async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await cryptoProvider().subtle.digest('SHA-256', new Uint8Array(bytes).buffer))
}
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}

function requestValues(lines: readonly FieldLine[], name: string): string[] {
  // RFC 9421 section 2.1 strips only SP and HTAB. String.prototype.trim also strips U+00A0, which would hide it from
  // the printable ASCII check.
  return lines.filter(([key]) => key.toLowerCase() === name).map(([, value]) => value.replace(/^[ \t]+|[ \t]+$/g, ''))
}
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/

function componentKey({ name, req }: Component): string {
  return req ? `${name};req` : name
}
/** An inner list of component strings where only the bare `;req` parameter is allowed. */
function components(list: InnerList, rule: 'accept-signature' | 'component-not-allowed'): Component[] {
  return list.list.map(({ item, params }) => {
    check(item.type === 'string', rule === 'accept-signature' ? rule : 'signature-input-syntax')
    const req =
      params.length === 1 && params[0][0] === 'req' && params[0][1].type === 'boolean' && params[0][1].value === true
    check(params.length === 0 || req, rule)
    check((req ? ALLOWED_REQUEST_COMPONENTS : ALLOWED_RESPONSE_COMPONENTS).has(item.value), rule)
    return { name: item.value, req }
  })
}

function parameter(list: InnerList, name: string): BareItem | undefined {
  return list.params.find(([key]) => key === name)?.[1]
}
function stringParameter(list: InnerList, name: string, rule: SignatureRule): string {
  const value = parameter(list, name)
  check(value?.type === 'string', rule)
  return value.value
}
function integerParameter(list: InnerList, name: string, rule: SignatureRule): number {
  const value = parameter(list, name)
  check(value?.type === 'integer' && value.value >= 0, rule)
  return value.value
}

/** `sha-256=:<32 bytes>:`, the only form that the profile allows. */
function digestValue(value: string, rule: 'request-digest' | 'response-digest-syntax'): Uint8Array {
  let dictionary: Dictionary
  try {
    dictionary = parseDictionary(value)
  } catch {
    return check(false, rule) as never
  }
  check(dictionary.length === 1 && dictionary[0][0] === 'sha-256', rule)
  const member = dictionary[0][1]
  check(!isInnerList(member) && member.params.length === 0, rule)
  const item = (member as Item).item
  check(item.type === 'bytes' && item.canonical && item.value.length === 32, rule)
  return item.value
}
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/** Canonical standard base64, at most `maxBytes` decoded. */
function base64(value: string, maxBytes: number, syntaxRule: SignatureRule, sizeRule: SignatureRule): Uint8Array {
  check(value.length <= 4 * Math.ceil(maxBytes / 3), sizeRule)
  check(value.length > 0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value), syntaxRule)
  const raw = atob(value)
  check(btoa(raw) === value, syntaxRule)
  check(raw.length <= maxBytes, sizeRule)
  return Uint8Array.from(raw, (char) => char.charCodeAt(0))
}

interface CheckedRequest {
  url: URL
  nonce: string
  requested: Component[]
  lines: readonly FieldLine[]
}

/** Step 1: the SDK's own request. A failure here is the SDK's error, so it maps to `unsupported-request`. */
function validateSigningRequest(request: SigningRequest): CheckedRequest {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return check(false, 'request-shape') as never
  }
  check(
    url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      request.method === 'POST' &&
      request.body.length <= MAX_SIGNED_REQUEST,
    'request-shape'
  )
  const lines = request.fieldLines
  const accept = requestValues(lines, ACCEPT_SIGNATURE_HEADER)
  check(accept.length === 1, 'accept-signature')
  let dictionary: Dictionary
  try {
    dictionary = parseDictionary(accept[0])
  } catch {
    return check(false, 'accept-signature') as never
  }
  const members = dictionary.filter(([label]) => label === SIGNATURE_LABEL)
  // Exactly one member, label feature-flags.
  check(dictionary.length === 1 && members.length === 1 && isInnerList(members[0][1]), 'accept-signature')
  const list = members[0][1] as InnerList
  const requested = components(list, 'accept-signature')
  const keys = requested.map(componentKey)
  check(new Set(keys).size === keys.length, 'accept-signature')
  check(
    keys.length === REQUESTED_COMPONENTS.length &&
      REQUESTED_COMPONENTS.every((component) => keys.includes(componentKey(component))),
    'accept-signature'
  )
  check(
    list.params.length === 3 && list.params.every(([key]) => key === 'nonce' || key === 'tag' || key === 'alg'),
    'accept-signature'
  )
  const nonce = stringParameter(list, 'nonce', 'accept-signature')
  check(/^[0-9a-f]{32}$/.test(nonce), 'accept-signature')
  check(stringParameter(list, 'tag', 'accept-signature') === SIGNATURE_TAG, 'accept-signature')
  check(stringParameter(list, 'alg', 'accept-signature') === SIGNATURE_ALG, 'accept-signature')

  const digest = requestValues(lines, CONTENT_DIGEST_HEADER)
  check(digest.length === 1, 'request-digest')
  // The hash comparison is asynchronous; see checkResponse.
  digestValue(digest[0], 'request-digest')

  for (const name of ALLOWED_REQUEST_HEADERS) {
    const values = requestValues(lines, name)
    check(values.length <= 1, 'duplicate-request-header')
    if (!values.length) continue
    check(PRINTABLE_ASCII.test(values[0]), 'request-header-not-ascii')
    check(name === CAPABILITIES_HEADER || !values[0].includes(','), 'combined-semantic-header')
  }
  return { url, nonce, requested, lines }
}

/** RFC 9421 section 2.2: derived component values from the SDK's own request copy. */
function derived(name: string, request: SigningRequest, url: URL): string {
  switch (name) {
    case '@method':
      return request.method
    // WHATWG URL host: lowercase, IPv6 in brackets, and no port when it is the scheme default.
    case '@authority':
      return url.host.toLowerCase()
    case '@path':
      return url.pathname || '/'
    // RFC 9421 section 2.2.7: '?' alone when the query is empty or absent.
    case '@query':
      return url.search || '?'
    // The SDK verifies only responses with status 200.
    case '@status':
      return '200'
    default:
      throw new Error(`no value for the derived component ${name}`)
  }
}

/**
 * A covered response header value. Rule 5: a comma is a reject, except in the chain, which joins its entries with ','.
 * Fetch joins repeated field lines with ", ", so two lines also fail here.
 */
function responseValue(headers: Headers, name: string): string {
  const value = headers.get(name)
  check(value !== null, 'covered-component-absent')
  check(name === SIGNING_CHAIN_HEADER || !value.includes(','), 'combined-response-header')
  check(PRINTABLE_ASCII.test(value), 'header-value-not-ascii')
  return value.trim()
}

/** Step 3: one field, a valid dictionary, and exactly one `feature-flags` member. */
function labelled(headers: Headers, name: string, syntaxRule: SignatureRule): Item | InnerList {
  const value = headers.get(name)
  // RFC 8941 section 3.2: an empty dictionary is the same as an absent field, so it has no feature-flags member.
  check(value !== null && value !== '', 'missing-proof')
  let dictionary: Dictionary
  try {
    dictionary = parseDictionary(value)
  } catch {
    return check(false, syntaxRule) as never
  }
  const members = dictionary.filter(([label]) => label === SIGNATURE_LABEL)
  check(members.length > 0, 'missing-proof')
  check(members.length === 1, 'duplicate-proof')
  return members[0][1]
}
function proofHeader(headers: Headers, name: string): string {
  const value = headers.get(name)
  check(value !== null && value.length > 0, 'missing-proof')
  return value
}

function signatureBase(lines: string[], list: InnerList): Uint8Array {
  return utf8([...lines, `"@signature-params": ${serializeInnerList(list)}`].join('\n'))
}

/** a < b, or a <= b when `orEqual`, for 32-byte big-endian integers. ES2018 target: no bigint literals, and the SDK avoids BigInt for runtimes without it. */
function below(a: Uint8Array, b: Uint8Array, orEqual: boolean): boolean {
  for (let index = 0; index < 32; index++) {
    if (a[index] !== b[index]) return a[index] < b[index]
  }
  return orEqual
}
/** 0 < value < n. */
function inScalarRange(value: Uint8Array): boolean {
  return !value.every((byte) => byte === 0) && below(value, P256_ORDER, false)
}

/** Step 6: the leaf and 1 to 3 intermediates, canonical base64 DER of at most 4096 bytes each. */
function proofCertificates(
  certificateValue: string,
  chainValue: string
): { leafDer: Uint8Array; intermediateDers: Uint8Array[] } {
  const leafDer = base64(certificateValue, MAX_CERTIFICATE, 'certificate-base64', 'certificate-size')
  check(chainValue.length <= MAX_INTERMEDIATES * (MAX_BASE64_CERTIFICATE + 1) - 1, 'chain-count')
  // An empty value has no entries. checkResponse reports an empty header earlier, as missing-proof.
  const entries = chainValue === '' ? [] : chainValue.split(',')
  check(entries.length >= 1 && entries.length <= MAX_INTERMEDIATES, 'chain-count')
  const intermediateDers = entries.map((entry) => base64(entry, MAX_CERTIFICATE, 'chain-encoding', 'certificate-size'))
  return { leafDer, intermediateDers }
}

/** Rule 11, encoding: raw r || s, 64 bytes, 0 < r, s < n, and low-s. */
function checkSignatureEncoding(signature: Uint8Array): void {
  check(signature.length === 64, 'signature-length')
  const s = signature.slice(32)
  check(inScalarRange(signature.slice(0, 32)) && inScalarRange(s), 'signature-encoding')
  // Low-s only: s and n - s both verify, so one signature would have two encodings.
  check(below(s, P256_HALF_ORDER, true), 'signature-high-s')
}

async function parseProof(request: SigningRequest, response: SigningResponse, now: number): Promise<ParsedProof> {
  cryptoProvider()
  // Step 1.
  const { url, nonce, requested, lines } = validateSigningRequest(request)
  const requestDigest = digestValue(requestValues(lines, CONTENT_DIGEST_HEADER)[0], 'request-digest')
  check(equalBytes(requestDigest, await sha256(request.body)), 'request-digest')
  check(response.body.length <= MAX_SIGNED_RESPONSE, 'response-too-large')
  // Step 2.
  check(response.status === 200, 'response-status')
  // Step 3.
  const input = labelled(response.headers, 'signature-input', 'signature-input-syntax')
  const signatureMember = labelled(response.headers, 'signature', 'signature-syntax')
  check(isInnerList(input), 'signature-input-syntax')
  check(!isInnerList(signatureMember), 'signature-syntax')
  const signatureItem = signatureMember.item
  // Rule 6: the Signature member has no parameters.
  check(signatureItem.type === 'bytes' && signatureItem.canonical && !signatureMember.params.length, 'signature-syntax')
  const certificateValue = proofHeader(response.headers, SIGNING_CERTIFICATE_HEADER)
  const chainValue = proofHeader(response.headers, SIGNING_CHAIN_HEADER)
  proofHeader(response.headers, RESPONSE_DIGEST_HEADER)

  // Step 4: rules 1, 2 and 3.
  const covered = components(input, 'component-not-allowed')
  const coveredKeys = covered.map(componentKey)
  check(new Set(coveredKeys).size === coveredKeys.length, 'component-duplicate')
  check(
    requested.every((component) => coveredKeys.includes(componentKey(component))),
    'required-component-missing'
  )
  for (const name of ALLOWED_REQUEST_HEADERS) {
    if (requestValues(lines, name).length) check(coveredKeys.includes(`${name};req`), 'request-header-not-covered')
  }

  // Step 5: rule 6. Only the six named parameters are allowed.
  check(
    input.params.every(([key]) => SIGNATURE_PARAMETERS.includes(key)),
    'parameter-unknown'
  )
  check(stringParameter(input, 'alg', 'parameter-alg') === SIGNATURE_ALG, 'parameter-alg')
  check(stringParameter(input, 'tag', 'parameter-tag') === SIGNATURE_TAG, 'parameter-tag')
  check(stringParameter(input, 'nonce', 'parameter-nonce') === nonce, 'parameter-nonce')
  const keyid = stringParameter(input, 'keyid', 'parameter-keyid')
  check(/^[0-9a-f]{64}$/.test(keyid), 'parameter-keyid')
  const created = integerParameter(input, 'created', 'parameter-created')
  const expires = integerParameter(input, 'expires', 'parameter-expires')

  // Step 6.
  const { leafDer, intermediateDers } = proofCertificates(certificateValue, chainValue)
  check(keyid === hex(await sha256(leafDer)), 'parameter-keyid')

  // Step 7: rule 5, and the signature base lines.
  const baseLines: string[] = []
  const actOn: Record<string, string> = {}
  for (const component of covered) {
    let value: string
    if (component.name.startsWith('@')) value = derived(component.name, request, url)
    else if (component.req) {
      const values = requestValues(lines, component.name)
      check(values.length === 1, 'covered-component-absent')
      value = values[0]
    } else {
      value = responseValue(response.headers, component.name)
      if (ACT_ON_HEADERS.includes(component.name)) actOn[component.name] = value
    }
    baseLines.push(
      `${serializeItem({ item: { type: 'string', value: component.name }, params: component.req ? [['req', { type: 'boolean', value: true }]] : [] })}: ${value}`
    )
  }
  let minimumNotBefore: number | undefined
  const minimumValue = actOn[MINIMUM_LEAF_NOT_BEFORE_HEADER]
  if (minimumValue !== undefined) {
    check(minimumValue.length <= 16 && /^(0|[1-9][0-9]*)$/.test(minimumValue), 'minimum-leaf-not-before-syntax')
    minimumNotBefore = Number(minimumValue)
    check(Number.isSafeInteger(minimumNotBefore), 'minimum-leaf-not-before-syntax')
  }

  // Step 8: rule 9 at `now`. The caller applies its clock floors to `now`; the chain step checks the certificate times.
  check(
    expires > now &&
      expires > created &&
      expires - created <= MAX_PROOF_WINDOW_SECONDS &&
      created <= now + CLOCK_TOLERANCE_SECONDS,
    'response-time'
  )

  // Step 9 (the chain) is the caller's. Steps 10 and 11 are in verifySignature.
  return {
    issuedAt: created,
    expiresAt: expires,
    leafDer,
    intermediateDers,
    minimumNotBefore,
    verifiedResponseHeaders: actOn,
    signatureBase: signatureBase(baseLines, input),
    signature: signatureItem.value,
    responseDigest: proofHeader(response.headers, RESPONSE_DIGEST_HEADER),
    body: response.body,
  }
}

/**
 * Steps 1 to 8, the RFC 9421 checks of a flags response that come before the chain (PROFILE.md rule 8): the request,
 * the signature headers, the covered components and parameters, the certificate header encodings, and the proof window
 * at `now` (unix seconds). The caller then checks `leafDer` and `intermediateDers` with the chain verifier, and calls
 * verifySignature with the public key of that leaf.
 */
export function checkResponse(request: SigningRequest, response: SigningResponse, now: number): Promise<CheckResult> {
  return ruleResult(async () => ({ ok: true as const, proof: await parseProof(request, response, now) }))
}

/**
 * Steps 10 and 11, after the chain: the response digest over the body, then the signature encoding, then ECDSA P-256
 * SHA-256 over the signature base with the leaf key. `leafPublicKey` must be the key of `proof.leafDer`, as the chain
 * verifier parsed it. A key that cannot verify ECDSA makes WebCrypto throw.
 */
export function verifySignature(proof: ParsedProof, leafPublicKey: CryptoKey): Promise<SignatureResult> {
  return ruleResult(async () => {
    // Step 10: the response digest, over the application bytes after content decoding.
    const digest = digestValue(proof.responseDigest, 'response-digest-syntax')
    check(equalBytes(digest, await sha256(proof.body)), 'response-digest')
    // Step 11.
    checkSignatureEncoding(proof.signature)
    check(
      await cryptoProvider().subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        leafPublicKey,
        new Uint8Array(proof.signature).buffer,
        new Uint8Array(proof.signatureBase).buffer
      ),
      'signature-mismatch'
    )
    return { ok: true as const }
  })
}
