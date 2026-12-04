import {
  type ClockFloors,
  cryptoProvider,
  hex,
  MAX_SIGNED_REQUEST,
  MAX_SIGNED_RESPONSE,
  MINIMUM_LEAF_NOT_BEFORE_HEADER,
  monotonicNow,
  NO_CLOCK_FLOORS,
  ResponseVerificationError,
  SIGNING_CHAIN_HEADER,
  SIGNING_HINT_HEADER,
  type SigningRequest,
  type SigningResponse,
  sha256,
  utf8,
  type VerificationFailure,
  type VerifiedResponse,
} from './protocol'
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
import {
  decodeBase64,
  importPublicKey,
  type ParsedCertificate,
  parseCertificate,
  spkiPin,
  verifyChain,
} from './verification'

/**
 * Response signing: the FFE profile of RFC 9421 HTTP Message Signatures (ffe-system-test-data
 * `response-signing/v1/PROFILE.md`). This is response signing v1. The chain and time rules are
 * in `verification.ts`. This module is part of the verifier chunk.
 */
export const SIGNATURE_LABEL = 'feature-flags'
export const SIGNATURE_TAG = 'datadog.feature-flags.precomputed-assignments.v1'
export const SIGNATURE_ALG = 'ecdsa-p256-sha256'
export const ACCEPT_SIGNATURE_HEADER = 'accept-signature'
export const CONTENT_DIGEST_HEADER = 'content-digest'
export const RESPONSE_DIGEST_HEADER = 'x-datadog-feature-flags-content-digest'
export const SIGNING_CERTIFICATE_HEADER = 'x-datadog-feature-flags-signing-certificate'
const FLAG_SELECTION_IGNORED_HEADER = 'dd-flag-selection-ignored'
const CAPABILITIES_HEADER = 'x-dd-feature-flags-capabilities'
const MAX_CERTIFICATE = 4096
const MAX_INTERMEDIATES = 3
const MAX_BASE64_CERTIFICATE = 4 * Math.ceil(MAX_CERTIFICATE / 3)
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
/** Rule 4: the response headers that the SDK acts on, only when the signature covers them. */
/** Rule 6: the only signature parameters. */
const SIGNATURE_PARAMETERS = ['created', 'expires', 'nonce', 'keyid', 'alg', 'tag']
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

/**
 * The rule codes (the corpus `rejection_reason`) and the shared SDK reason code of each. Debug logs report the
 * rule code; errors and warnings report only the SDK reason code.
 */
const RULES = {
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
} as const satisfies Record<string, VerificationFailure>
export type SignatureRule = keyof typeof RULES

function check(condition: unknown, rule: SignatureRule): asserts condition {
  if (!condition) throw new ResponseVerificationError(RULES[rule], undefined, rule)
}

/** One field line: a header name in lowercase and its value. The SDK's own request keeps its lines in order. */
export type FieldLine = readonly [string, string]

function requestValues(lines: readonly FieldLine[], name: string): string[] {
  return lines.filter(([key]) => key.toLowerCase() === name).map(([, value]) => value.trim())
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
export function validateSigningRequest(request: SigningRequest): CheckedRequest {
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
  // Exactly one member, label ffe.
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
  // The hash comparison is asynchronous; see verifyResponse.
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
    default:
      return '200'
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

/** Step 3: one field, a valid dictionary, and exactly one `ffe` member. */
function labelled(headers: Headers, name: string, syntaxRule: SignatureRule): Item | InnerList {
  const value = headers.get(name)
  check(value !== null, 'missing-proof')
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

/** a < b, or a <= b when `orEqual`, for 32-byte big-endian integers. The bundle target has no BigInt. */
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
export function proofCertificates(
  certificateValue: string,
  chainValue: string
): { leafDer: Uint8Array; intermediateDers: Uint8Array[] } {
  const leafDer = base64(certificateValue, MAX_CERTIFICATE, 'certificate-base64', 'certificate-size')
  check(chainValue.length <= MAX_INTERMEDIATES * (MAX_BASE64_CERTIFICATE + 1) - 1, 'chain-count')
  // An empty value has no entries. verifyResponse reports an empty header earlier, as missing-proof.
  const entries = chainValue === '' ? [] : chainValue.split(',')
  check(entries.length >= 1 && entries.length <= MAX_INTERMEDIATES, 'chain-count')
  const intermediateDers = entries.map((entry) => base64(entry, MAX_CERTIFICATE, 'chain-encoding', 'certificate-size'))
  return { leafDer, intermediateDers }
}

/** Step 11 (rule 11): raw r || s, 64 bytes, 0 < r, s < n, low-s, then ECDSA P-256 SHA-256 with the leaf key. */
export async function verifyLeafSignature(
  leaf: ParsedCertificate,
  signature: Uint8Array,
  message: Uint8Array
): Promise<void> {
  check(signature.length === 64, 'signature-length')
  const s = signature.slice(32)
  check(inScalarRange(signature.slice(0, 32)) && inScalarRange(s), 'signature-encoding')
  // Low-s only: s and n - s both verify, so one signature would have two encodings.
  check(below(s, P256_HALF_ORDER, true), 'signature-high-s')
  let key: CryptoKey
  try {
    key = await importPublicKey(leaf)
  } catch (error) {
    throw new ResponseVerificationError((error as ResponseVerificationError).reason, undefined, 'chain')
  }
  check(
    await cryptoProvider().subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      new Uint8Array(signature).buffer,
      new Uint8Array(message).buffer
    ),
    'signature-mismatch'
  )
}

export async function verifyResponse(
  request: SigningRequest,
  response: SigningResponse,
  trustedRoots: readonly string[],
  host: string,
  now = Date.now() / 1000,
  storedMinimumNotBefore: (anchorKey: string) => number = () => 0,
  floors: ClockFloors = NO_CLOCK_FLOORS
): Promise<VerifiedResponse> {
  cryptoProvider()
  // Step 1.
  const { url, nonce, requested, lines } = validateSigningRequest(request)
  const requestDigest = digestValue(requestValues(lines, CONTENT_DIGEST_HEADER)[0], 'request-digest')
  check(equalBytes(requestDigest, await sha256(request.body)), 'request-digest')
  if (!trustedRoots.length) throw new ResponseVerificationError('missing-anchor')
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

  // Step 8: rule 9 at max(now, build floor). The high-water mark applies after the anchor is known.
  const floorNow = Math.max(now, floors.build)
  check(expires > floorNow && expires > created && expires - created <= 300, 'response-time')
  // Step 9: rules 8, 9 and 10.
  let chain: Awaited<ReturnType<typeof verifyChain>>
  try {
    chain = await verifyChain(
      leafDer,
      intermediateDers,
      trustedRoots,
      host,
      created,
      expires,
      floorNow,
      storedMinimumNotBefore,
      floors
    )
  } catch (error) {
    if (error instanceof ResponseVerificationError && !error.rule)
      throw new ResponseVerificationError(error.reason, undefined, 'chain')
    throw error
  }

  // Step 10: the response digest, over the application bytes after content decoding.
  const responseDigest = digestValue(proofHeader(response.headers, RESPONSE_DIGEST_HEADER), 'response-digest-syntax')
  check(equalBytes(responseDigest, await sha256(response.body)), 'response-digest')

  // Step 11: rule 11. Never log the base: it holds the client token and authorization in clear text.
  await verifyLeafSignature(chain.leaf, signatureItem.value, signatureBase(baseLines, input))
  // Step 12 is the caller's: it parses these same bytes only after this function returns.
  return {
    issuedAt: created,
    expiresAt: expires,
    verifiedAt: now,
    effectiveVerifiedAt: chain.effectiveNow,
    verifiedMonotonicMs: monotonicNow(),
    anchorKey: chain.anchorKey,
    anchorPin: chain.anchorPin,
    leafNotBefore: chain.leaf.notBefore,
    minimumNotBefore,
    // Rule 4: only covered act-on headers. A present header that is not covered is not a key.
    verifiedResponseHeaders: actOn,
  }
}

/** The PROFILE.md Accept-Signature value for a nonce. */
export function acceptSignature(nonce: string): string {
  const list = REQUESTED_COMPONENTS.map(({ name, req }) => `"${name}"${req ? ';req' : ''}`).join(' ')
  return `${SIGNATURE_LABEL}=(${list});nonce="${nonce}";tag="${SIGNATURE_TAG}";alg="${SIGNATURE_ALG}"`
}

/** The profile tags that the client can verify, for the `x-dd-feature-flags-signing` hint. */
export const SIGNING_PROFILES = ['feature-flags-v1'] as const
const pins = new WeakMap<readonly string[], Promise<string[]>>()

/**
 * The pin of each pinned root, in pin order. A root that does not parse as a trust anchor cannot verify a chain, so it
 * has no pin. The result is the same for every install of one build and configuration.
 */
export function anchorPins(roots: readonly string[]): Promise<string[]> {
  let result = pins.get(roots)
  if (!result) {
    result = Promise.all(
      roots.map(async (root) => {
        try {
          return await spkiPin(parseCertificate(decodeBase64(root, 4096), 'anchor'))
        } catch {
          return undefined
        }
      })
    ).then((values) => values.filter((value): value is string => value !== undefined))
    pins.set(roots, result)
  }
  return result
}

/**
 * The `x-dd-feature-flags-signing` value, an RFC 9651 dictionary: `profiles` lists the profile tags that the client verifies, and
 * `anchors` the pin-sha256 of each pinned root, in pin order. It has no device, user or app value.
 */
export async function signingHint(roots: readonly string[]): Promise<string> {
  const anchors = (await anchorPins(roots)).map((pin) => `:${pin}:`).join(' ')
  return `profiles=(${SIGNING_PROFILES.map((tag) => `"${tag}"`).join(' ')}), anchors=(${anchors})`
}

/** RFC 9530 Content-Digest of the exact request body bytes. The SDK does not compress the request body. */
export async function contentDigest(body: Uint8Array): Promise<string> {
  return `sha-256=:${btoa(String.fromCharCode(...(await sha256(body))))}:`
}

/**
 * The signed request. The SDK's own copy keeps each field line in lowercase, so that the verifier builds the base
 * from what the SDK sent.
 */
export async function signedRequest(
  url: string,
  headers: Record<string, string>,
  body: string,
  /** The pinned roots. With none, the request has no `x-dd-feature-flags-signing` hint. */
  roots: readonly string[] = []
): Promise<SigningRequest> {
  const lines: Array<[string, string]> = []
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase()
    // Case-distinct object keys become duplicate HTTP fields, even if Headers later coalesces them.
    if (lines.some(([existing]) => existing === name))
      throw new ResponseVerificationError('unsupported-request', undefined, 'duplicate-request-header')
    // The SDK sets these headers itself.
    if (name === ACCEPT_SIGNATURE_HEADER || name === CONTENT_DIGEST_HEADER || name === SIGNING_HINT_HEADER)
      throw new ResponseVerificationError('unsupported-request', undefined, 'accept-signature')
    lines.push([name, value])
  }
  const bytes = utf8(body)
  const nonce = hex(cryptoProvider().getRandomValues(new Uint8Array(16)))
  lines.push([ACCEPT_SIGNATURE_HEADER, acceptSignature(nonce)], [CONTENT_DIGEST_HEADER, await contentDigest(bytes)])
  // Not a covered component: the hint is not in Accept-Signature or the signature base.
  if (roots.length) lines.push([SIGNING_HINT_HEADER, await signingHint(roots)])
  // No transport override: the edge buffers a response that it signs, so the SDK never sends X-stream.
  const request: SigningRequest = {
    url,
    method: 'POST',
    headers: new Headers(lines),
    body: bytes,
    fieldLines: lines,
  }
  validateSigningRequest(request)
  return request
}
