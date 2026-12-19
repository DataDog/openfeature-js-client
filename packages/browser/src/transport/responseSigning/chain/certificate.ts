import type { VerificationFailure } from '../controller'
import { R1_ROOT } from './endpoints'
import r1 from './root.json'

/**
 * Certificate parsing for the response signing chain verifier (PROFILE.md "Chain and certificate rules"). It follows
 * the corpus reference `ci/response_signing_certificates.py`: its own strict DER reader, the certificate profile and the
 * libdd-rc read of a sent certificate.
 * INTERNAL: no package entry point exports or imports this module. tsc emits it to cjs/ and esm/, but the
 * exports map does not expose it and the CDN bundle does not include it.
 */

export const MAX_CERTIFICATE = 4096
/** An EKU, when present, contains codeSigning, as libdd-rc `required_if_present(codeSigning)` checks it. */
const CODE_SIGNING = '1.3.6.1.5.5.7.3.3'
/** libdd-rc: an SKI and an AKI keyIdentifier have 16 to 64 bytes. */
const MIN_KEY_IDENTIFIER = 16
const MAX_KEY_IDENTIFIER = 64
/** webpki reads a pathLenConstraint as one octet. */
export const MAX_PATH_LENGTH = 255
/** jiff Timestamp::MAX (9999-12-30T22:00:00Z). libdd-rc rejects a later notAfter in every sent certificate. */
const MAX_TIME = 253402207200
/** The AlgorithmIdentifier of ECDSA with SHA-256, and of a P-256 public key. */
const ECDSA_SHA256 = hex('300a06082a8648ce3d040302')
const P256_KEY = hex('301306072a8648ce3d020106082a8648ce3d030107')
/** Policy mappings, policy constraints and inhibitAnyPolicy: a reject when critical, ignored otherwise. */
const FORBIDDEN_EXTENSIONS = ['2.5.29.33', '2.5.29.36', '2.5.29.54']
/** The signed certificate timestamp list (RFC 6962). webpki reads it and accepts it critical. */
const SCT_LIST = '1.3.6.1.4.1.11129.2.4.2'
/** The extensions whose value libdd-rc reads. It reads only the start of the AKI, so the AKI is not in it. */
const READ_EXTENSIONS = [
  '2.5.29.14',
  '2.5.29.15',
  '2.5.29.17',
  '2.5.29.19',
  '2.5.29.30',
  '2.5.29.31',
  '2.5.29.37',
  SCT_LIST,
]
/** The extensions that webpki accepts critical. A critical SKI or AKI is a reject. */
const UNDERSTOOD_EXTENSIONS = ['2.5.29.15', '2.5.29.17', '2.5.29.19', '2.5.29.30', '2.5.29.31', '2.5.29.37', SCT_LIST]

function hex(value: string): Uint8Array {
  return Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16))
}

/** The SDK reasons of the chain verifier: a subset of the controller reasons, so the wiring can pass them on. */
export type ChainFailure = Extract<
  VerificationFailure,
  | 'unavailable-crypto'
  | 'unsupported-site'
  | 'missing-anchor'
  | 'invalid-proof'
  | 'invalid-certificate'
  | 'expired-proof'
>

/**
 * The rule codes of the feature-flags-v1 corpus (`rule_code`, PROFILE.md rule 8 with the RC certificate profile), as Android
 * reports them, and three browser codes: no endpoint entry, no bundled root that decodes, and no WebCrypto.
 */
export type ChainRule =
  | 'chain-count'
  | 'certificate-size'
  | 'certificate-encoding'
  | 'certificate-serial'
  | 'certificate-time'
  | 'unsupported-constraint'
  | 'critical-extension'
  | 'key-identifier'
  | 'name-constraints'
  | 'name-constraints-permitted'
  | 'leaf-san'
  | 'leaf-site-host'
  | 'leaf-eku'
  | 'leaf-basic-constraints'
  | 'leaf-lifetime'
  | 'intermediate-eku'
  | 'intermediate-basic-constraints'
  | 'intermediate-path-length'
  | 'root-eku'
  | 'chain-link'
  | 'chain-root'
  | 'chain-name'
  | 'unsupported-site'
  | 'missing-anchor'
  | 'unavailable-crypto'

/** The SDK reason of a rule code (the table in `response-signing/v1/README.md` of the corpus). */
function chainFailure(rule: ChainRule): ChainFailure {
  switch (rule) {
    case 'chain-count':
    case 'certificate-size':
      return 'invalid-proof'
    case 'certificate-time':
      return 'expired-proof'
    case 'unsupported-site':
    case 'missing-anchor':
    case 'unavailable-crypto':
      return rule
    default:
      return 'invalid-certificate'
  }
}

/** A chain rule failed. `rule` is the code of the first rule that failed. Errors contain only fixed codes. */
export class ChainError extends Error {
  readonly reason: ChainFailure
  constructor(readonly rule: ChainRule) {
    super(`Response signing chain: ${chainFailure(rule)} (${rule})`)
    Object.setPrototypeOf(this, new.target.prototype)
    this.name = 'ChainError'
    this.reason = chainFailure(rule)
  }
}
export function requireCondition(condition: unknown, rule: ChainRule): asserts condition {
  if (!condition) throw new ChainError(rule)
}
function encoding(condition: unknown): asserts condition {
  requireCondition(condition, 'certificate-encoding')
}
export function cryptoProvider(): Crypto {
  requireCondition(globalThis.crypto?.subtle, 'unavailable-crypto')
  return globalThis.crypto
}
function buffer(bytes: Uint8Array): ArrayBuffer {
  return new Uint8Array(bytes).buffer
}
export function equal(a: ArrayBuffer | Uint8Array, b: ArrayBuffer | Uint8Array): boolean {
  const aa = new Uint8Array(a),
    bb = new Uint8Array(b)
  return aa.length === bb.length && aa.every((value, index) => value === bb[index])
}
/** Canonical standard base64 of at most `maxBytes` decoded bytes. Used for the bundled roots. */
export function decodeBase64(value: string, maxBytes: number): Uint8Array {
  requireCondition(value.length > 0 && value.length <= 4 * Math.ceil(maxBytes / 3), 'missing-anchor')
  requireCondition(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value), 'missing-anchor')
  const raw = atob(value)
  requireCondition(raw.length <= maxBytes && btoa(raw) === value, 'missing-anchor')
  return Uint8Array.from(raw, (char) => char.charCodeAt(0))
}

/** One DER value: its tag, its TLV bytes, its content bytes, and the items of a constructed value. */
interface Node {
  tag: number
  raw: Uint8Array
  content: Uint8Array
  items?: Node[]
}
interface DerOptions {
  /** Check the form of a UTCTime and a GeneralizedTime. libdd-rc does not read it inside an extension or in the root. */
  times?: boolean
  /** An INTEGER is in the shortest form. libdd-rc accepts a redundant leading octet where it does not read it. */
  minimalIntegers?: boolean
  /** A SET OF is in DER order. webpki does not check the order of a name RDN or inside a SAN entry. */
  setOrder?: boolean
}
/** Lexicographic byte order, a prefix first. */
function lessOrEqual(a: Uint8Array, b: Uint8Array): boolean {
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) return a[index] < b[index]
  }
  return a.length <= b.length
}
/** Parse one complete strict-DER value, bounded to 512 nodes and depth 24. Any BER form fails `rule`. */
function der(
  data: Uint8Array,
  rule: ChainRule = 'certificate-encoding',
  { times = true, minimalIntegers = true, setOrder = true }: DerOptions = {}
): Node {
  let budget = 512
  const check: (condition: unknown) => asserts condition = (condition) => requireCondition(condition, rule)
  function read(offset: number, limit: number, depth: number): Node {
    check(depth <= 24 && budget > 0 && offset + 2 <= limit)
    budget--
    const tag = data[offset]
    check((tag & 0x1f) !== 0x1f)
    let length = data[offset + 1]
    let cursor = offset + 2
    if (length & 0x80) {
      const count = length & 0x7f
      check(count >= 1 && count <= 3 && cursor + count <= limit && data[cursor] !== 0)
      length = 0
      for (let i = 0; i < count; i++) length = length * 256 + data[cursor++]
      check(length >= 128)
    }
    const end = cursor + length
    check(end <= limit)
    const node: Node = { tag, raw: data.subarray(offset, end), content: data.subarray(cursor, end) }
    const content = node.content
    if (tag & 0x20) {
      // Only SEQUENCE and SET are constructed universal types in this profile.
      check(tag & 0xc0 || tag === 0x30 || tag === 0x31)
      node.items = []
      let previous: Uint8Array | undefined
      for (let position = cursor; position < end;) {
        const child = read(position, end, depth + 1)
        if (tag === 0x31 && setOrder) {
          check(!previous || lessOrEqual(previous, child.raw))
          previous = child.raw
        }
        node.items.push(child)
        position += child.raw.length
      }
    } else if (tag === 0x01) {
      check(length === 1 && (content[0] === 0 || content[0] === 0xff))
    } else if (tag === 0x02) {
      check(
        length > 0 &&
          (!minimalIntegers ||
            !(length > 1 && ((content[0] === 0 && content[1] < 0x80) || (content[0] === 0xff && content[1] >= 0x80))))
      )
    } else if (tag === 0x03) {
      check(length > 0 && content[0] <= 7 && (length > 1 || content[0] === 0))
      check((content[length - 1] & ((1 << content[0]) - 1)) === 0)
    } else if (tag === 0x05) {
      check(length === 0)
    } else if (tag === 0x06) {
      check(length > 0 && content[length - 1] < 0x80)
      for (let i = 0; i < length; i++) check(content[i] !== 0x80 || (i > 0 && content[i - 1] >= 0x80))
    } else if ((tag === 0x17 || tag === 0x18) && times) {
      decodeTime(tag, content, rule)
    }
    return node
  }
  check(data.length > 0)
  const node = read(0, data.length, 0)
  check(node.raw.length === data.length)
  return node
}
/** A UTCTime (`YYMMDDHHMMSSZ`) or GeneralizedTime (`YYYYMMDDHHMMSSZ`) in Unix seconds. webpki rejects a time before 1970. */
function decodeTime(tag: number, content: Uint8Array, rule: ChainRule): number {
  const text = String.fromCharCode(...content)
  const width = tag === 0x17 ? 2 : 4
  requireCondition(new RegExp(`^[0-9]{${width + 10}}Z$`).test(text), rule)
  let year = Number(text.slice(0, width))
  if (width === 2) year += year >= 50 ? 1900 : 2000
  requireCondition(year >= 1970, rule)
  const [month, day, hour, minute, second] = [0, 2, 4, 6, 8].map((at) => Number(text.slice(width + at, width + at + 2)))
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  requireCondition(
    date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day &&
      date.getUTCHours() === hour &&
      date.getUTCMinutes() === minute &&
      date.getUTCSeconds() === second,
    rule
  )
  return date.getTime() / 1000
}
function oidText(content: Uint8Array): string {
  const values: number[] = []
  let current = 0
  for (const byte of content) {
    current = current * 128 + (byte & 0x7f)
    if (!(byte & 0x80)) {
      values.push(current)
      current = 0
    }
  }
  const first = Math.min(Math.floor(values[0] / 40), 2)
  return [first, values[0] - 40 * first, ...values.slice(1)].join('.')
}
/** The [start, end) content bounds of a minimal DER header at `offset`, inside `limit`, or undefined. */
function header(data: Uint8Array, offset: number, limit: number): [number, number] | undefined {
  if (offset + 2 > limit) return undefined
  let length = data[offset + 1]
  let start = offset + 2
  if (length & 0x80) {
    const count = length & 0x7f
    if (count < 1 || count > 3 || start + count > limit || data[start] === 0) return undefined
    length = 0
    for (let i = 0; i < count; i++) length = length * 256 + data[start++]
    if (length < 128) return undefined
  }
  return start + length <= limit ? [start, start + length] : undefined
}
/**
 * The keyIdentifier of an AKI value, as libdd-rc reads it (x509-parser): a SEQUENCE that starts with [0]. libdd-rc
 * ignores the fields and bytes after [0] (authorityCertIssuer, authorityCertSerialNumber, other data), so this does
 * not read them. Undefined when the value is not a SEQUENCE or [0] is not its first item.
 */
function authorityKeyIdentifier(value: Uint8Array): Uint8Array | undefined {
  const sequence = value[0] === 0x30 ? header(value, 0, value.length) : undefined
  if (!sequence || value[sequence[0]] !== 0x80) return undefined
  const identifier = header(value, sequence[0], sequence[1])
  return identifier && value.slice(identifier[0], identifier[1])
}
function keyIdentifier(identifier?: Uint8Array): identifier is Uint8Array {
  return identifier !== undefined && identifier.length >= MIN_KEY_IDENTIFIER && identifier.length <= MAX_KEY_IDENTIFIER
}

/** Convert strictly minimal, positive P-256 DER integers to WebCrypto's fixed-width signature, or undefined. */
export function ecdsaSignature(der: Uint8Array): Uint8Array | undefined {
  if (der.length < 8 || der.length > 72 || der[0] !== 48 || der[1] !== der.length - 2) return undefined
  const result = new Uint8Array(64)
  let offset = 2
  for (let part = 0; part < 2; part++) {
    if (der[offset++] !== 2) return undefined
    let length = der[offset++]
    if (length < 1 || length > 33 || offset + length > der.length || der[offset] & 128) return undefined
    if (der[offset] === 0) {
      if (length === 1 || !(der[offset + 1] & 128)) return undefined
      offset++
      length--
    }
    if (length > 32 || der.slice(offset, offset + length).every((value) => value === 0)) return undefined
    result.set(der.slice(offset, offset + length), part * 32 + 32 - length)
    offset += length
  }
  return offset === der.length ? result : undefined
}

// ---------------------------------------------------------------- names

/** A dNSName label as webpki reads it: 1 to 63 letters, digits, hyphens and `_`, no hyphen first or last. */
const DNS_LABEL = /^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$/
/**
 * A dNSName as webpki reads it: at most 253 ASCII bytes, labels of DNS_LABEL, and a last label that is not only digits.
 * A leaf SAN entry can start with a `*` label followed by two or more labels. A nameConstraints subtree (`subtree`)
 * cannot, but it can be empty (every name) or start with a dot (the names below it).
 */
function validDnsName(name: string, subtree = false): boolean {
  if (name.length > 253 || [...name].some((character) => character.charCodeAt(0) > 0x7f)) return false
  let text = name
  let minimum = 1
  if (subtree) {
    if (text === '') return true
    if (text.startsWith('.')) text = text.slice(1)
  } else if (text.startsWith('*.')) {
    text = text.slice(2)
    minimum = 2
  }
  const labels = text.split('.')
  return (
    labels.length >= minimum &&
    !/^[0-9]*$/.test(labels[labels.length - 1]) &&
    labels.every((label) => DNS_LABEL.test(label))
  )
}
/** The bytes of a name as a string of char codes, with ASCII letters in lowercase. */
function lowercase(bytes: Uint8Array): string {
  return String.fromCharCode(...Array.from(bytes, (byte) => (byte >= 65 && byte <= 90 ? byte + 32 : byte)))
}
/** A GeneralName as webpki reads it. webpki reads the content of a dNSName and of an iPAddress only. */
type GeneralName =
  | { kind: 'dns'; value: string }
  | { kind: 'ip'; value: Uint8Array }
  | { kind: 'directory' | 'uri' }
  | { kind: 'unsupported'; value: number }
/** An unknown tag fails `rule`, as in webpki (`BadDer`). */
function generalName(node: Node, rule: ChainRule): GeneralName {
  if (node.tag === 0x82) return { kind: 'dns', value: lowercase(node.content) }
  if (node.tag === 0x87) return { kind: 'ip', value: node.content }
  if (node.tag === 0xa4) return { kind: 'directory' }
  if (node.tag === 0x86) return { kind: 'uri' }
  // otherName, rfc822Name, x400Address, ediPartyName and registeredID.
  requireCondition([0xa0, 0x81, 0xa3, 0xa5, 0x88].includes(node.tag), rule)
  return { kind: 'unsupported', value: node.tag & 0x1f }
}
/** The permitted and excluded subtrees of a nameConstraints. Each part is undefined when it is absent. */
export interface NameConstraints {
  permitted?: GeneralName[]
  excluded?: GeneralName[]
}
/**
 * A nameConstraints value, as webpki reads it: `[0]` at most once and first, `[1]` at most once, and nothing else.
 * Each GeneralSubtree has a base and no minimum or maximum. webpki does not read inside an otherName or a
 * directoryName base, so an INTEGER there can have a redundant leading octet and a SET OF can be in any order.
 */
function nameConstraints(value: Uint8Array): NameConstraints {
  const node = der(value, 'certificate-encoding', { minimalIntegers: false, setOrder: false })
  const parts = [...(node.items ?? [])]
  const subtrees = (tag: number): GeneralName[] | undefined => {
    if (parts.length === 0 || parts[0].tag !== tag) return undefined
    const names: GeneralName[] = []
    for (const subtree of parts.shift()!.items ?? []) {
      requireCondition(subtree.tag === 0x30 && subtree.items?.length === 1, 'name-constraints')
      const base = subtree.items[0]
      const name = generalName(base, 'name-constraints')
      if (name.kind === 'dns') requireCondition(validDnsName(lowercase(base.content), true), 'name-constraints')
      names.push(name)
    }
    return names
  }
  const permitted = subtrees(0xa0)
  const excluded = subtrees(0xa1)
  requireCondition(node.tag === 0x30 && parts.length === 0, 'name-constraints')
  return { permitted, excluded }
}
/**
 * The webpki dNSName constraint, for names in ASCII lowercase: an empty subtree has every name, `.x` has the names
 * below x, and `x` has x and the names below it. A wildcard name `*.x` is in a permitted subtree only when every name
 * that it covers is in it, and in an excluded subtree when one name that it covers is in it (CVE-2025-61727).
 * Undefined when the name or the subtree is malformed: webpki rejects the chain.
 */
function dnsInside(name: string, subtree: string, excluded: boolean): boolean | undefined {
  if (!validDnsName(name) || !validDnsName(subtree, true)) return undefined
  let presented = name
  let reference = subtree
  if (presented.length > reference.length) {
    if (!reference) return true
    if (reference.startsWith('.')) presented = presented.slice(presented.length - reference.length)
    else {
      presented = presented.slice(presented.length - reference.length - 1)
      if (!presented.startsWith('.')) return false
      presented = presented.slice(1)
    }
  }
  if (excluded && presented.startsWith('*')) {
    // The wildcard label covers one label of the subtree: skip it.
    presented = presented.slice(1)
    for (;;) {
      if (!reference) return false
      reference = reference.slice(1)
      if (reference.startsWith('.')) break
    }
  }
  while (presented) {
    const character = presented[0]
    presented = presented.slice(1)
    if (reference[0] !== character) return false
    reference = reference.slice(1)
    if (!presented && character === '.') return undefined
  }
  return !reference
}
/**
 * The webpki iPAddress constraint: a 4-byte address and an 8-byte range (or 16 and 32 bytes) match when the address is
 * in the range. An address of the other family is not in the range. Undefined for another length or a mask that is
 * not contiguous: webpki rejects the chain.
 */
function ipInside(address: Uint8Array, subtree: Uint8Array): boolean | undefined {
  const sizes = `${address.length},${subtree.length}`
  if (sizes === '4,32' || sizes === '16,8') return false
  if (sizes !== '4,8' && sizes !== '16,32') return undefined
  let seenZeroBit = false
  for (let index = 0; index < address.length; index++) {
    const mask = subtree[address.length + index]
    const leadingOnes = 8 - (~mask & 0xff).toString(2).replace(/^0+/, '').length
    const trailingZeros = mask === 0 ? 8 : Math.log2(mask & -mask)
    if (leadingOnes + trailingZeros !== 8 || (seenZeroBit && mask !== 0)) return undefined
    seenZeroBit = seenZeroBit || mask !== 0xff
    if ((address[index] ^ subtree[index]) & mask) return false
  }
  return true
}
/**
 * webpki `check_presented_id_conforms_to_constraints`: when the permitted subtrees have a name of the type of `name`,
 * one of them has `name`. No excluded subtree has `name`. A directoryName or URI subtree has every name of its type,
 * and a permitted one has none. A subtree of an unsupported type rejects every name of that type. A malformed name or
 * subtree is a reject.
 */
function permits(constraints: NameConstraints, name: GeneralName): boolean {
  for (const [subtrees, excluded] of [
    [constraints.permitted, false],
    [constraints.excluded, true],
  ] as const) {
    if (!subtrees) continue
    let matched = false,
      mismatched = false
    for (const subtree of subtrees) {
      if (subtree.kind !== name.kind) continue
      let inside: boolean | undefined
      if (name.kind === 'dns') inside = dnsInside(name.value, (subtree as typeof name).value, excluded)
      else if (name.kind === 'ip') inside = ipInside(name.value, (subtree as typeof name).value)
      else if (name.kind !== 'unsupported') inside = excluded
      else if (name.value === (subtree as typeof name).value) return false
      else continue
      if (inside === undefined || (excluded && inside)) return false
      if (!excluded) {
        matched = matched || inside
        mismatched = mismatched || !inside
      }
    }
    if (mismatched && !matched) return false
  }
  return true
}
const hasDnsSubtree = ({ permitted, excluded }: NameConstraints) =>
  [...(permitted ?? []), ...(excluded ?? [])].some(({ kind }) => kind === 'dns')

// ---------------------------------------------------------------- certificates

interface Extension {
  id: string
  critical: boolean
  value: Uint8Array
}
/** A certificate after the encoding rules (`certificate-size`, `certificate-encoding`); the profile rules come later. */
export interface DecodedCertificate {
  der: Uint8Array
  /** The TBSCertificate TLV, which the issuer signs. */
  tbs: Uint8Array
  /** The ECDSA-Sig-Value of the issuer. */
  signature: Uint8Array
  issuer: Uint8Array
  subject: Uint8Array
  /** The DER SubjectPublicKeyInfo, and its uncompressed P-256 point. */
  spki: Uint8Array
  point: Uint8Array
  /** The content octets of the serial INTEGER. */
  serial: Uint8Array
  /** Unix seconds. For the pinned root, -Infinity and Infinity: webpki does not read its validity. */
  notBefore: number
  notAfter: number
  extensions: Extension[]
}
export interface ParsedCertificate extends DecodedCertificate {
  ski: Uint8Array
  aki: Uint8Array
  /** Leaf only: the valid lowercase SAN dNSNames, in order. */
  names?: string[]
  /** The SAN entries, not decoded: webpki decodes them for the name constraints above and for the site host. */
  san: Node[]
  /** Intermediate or anchor only: the nameConstraints, when it has them. */
  constraints?: NameConstraints
}
export type Role = 'leaf' | 'intermediate' | 'anchor'

/**
 * The encoding rules of a certificate on the path: one strict-DER ECDSA P-256 SHA-256 X.509 v3 certificate with
 * extensions, with no unique IDs. As in libdd-rc, the serial can have a redundant leading octet and a name RDN can be
 * in any order. With `anchor`, the validity is not read, as webpki does not read the validity of a trust anchor.
 */
export function decodeCertificate(data: Uint8Array, anchor = false): DecodedCertificate {
  requireCondition(data.length > 0 && data.length <= MAX_CERTIFICATE, 'certificate-size')
  const root = der(data, 'certificate-encoding', { times: !anchor, minimalIntegers: false, setOrder: false })
  encoding(root.tag === 0x30 && root.items?.length === 3)
  const [tbs, algorithm, signature] = root.items
  encoding(tbs.tag === 0x30 && tbs.items?.length === 8)
  const [version, serial, innerAlgorithm, issuer, validity, subject, spki, extensions] = tbs.items
  encoding(equal(version.raw, hex('a003020102')) && serial.tag === 0x02)
  encoding(equal(algorithm.raw, ECDSA_SHA256) && equal(innerAlgorithm.raw, ECDSA_SHA256))
  encoding(signature.tag === 0x03 && signature.content[0] === 0)
  for (const name of [issuer, subject]) {
    encoding(name.tag === 0x30)
    for (const rdn of name.items!) {
      encoding(rdn.tag === 0x31 && rdn.items!.length > 0)
      for (const attribute of rdn.items!) {
        encoding(attribute.tag === 0x30 && attribute.items?.length === 2 && attribute.items[0].tag === 0x06)
      }
    }
  }
  encoding(validity.tag === 0x30 && validity.items!.length === 2)
  let notBefore = -Infinity,
    notAfter = Infinity
  if (!anchor) {
    const times = validity.items!.filter(({ tag }) => tag === 0x17 || tag === 0x18)
    encoding(times.length === 2)
    ;[notBefore, notAfter] = times.map(({ tag, content }) => decodeTime(tag, content, 'certificate-encoding'))
    encoding(notBefore <= notAfter && notAfter <= Number.MAX_SAFE_INTEGER)
  }
  encoding(spki.tag === 0x30 && spki.items?.length === 2 && equal(spki.items[0].raw, P256_KEY))
  const point = spki.items[1].content
  encoding(spki.items[1].tag === 0x03 && point.length === 66 && point[0] === 0 && point[1] === 4)
  encoding(extensions.tag === 0xa3 && extensions.items!.length === 1 && extensions.items![0].tag === 0x30)
  const parsed: Extension[] = []
  for (const item of extensions.items![0].items!) {
    const parts = item.items
    encoding(item.tag === 0x30 && parts && (parts.length === 2 || parts.length === 3) && parts[0].tag === 0x06)
    // webpki accepts an encoded critical FALSE, which DER leaves out.
    if (parts.length === 3) encoding(parts[1].tag === 0x01)
    encoding(parts[parts.length - 1].tag === 0x04)
    parsed.push({
      id: oidText(parts[0].content),
      critical: parts.length === 3 && parts[1].content[0] === 0xff,
      value: parts[parts.length - 1].content,
    })
  }
  return {
    der: data,
    tbs: tbs.raw,
    signature: signature.content.subarray(1),
    issuer: issuer.raw,
    subject: subject.raw,
    spki: spki.raw,
    point: point.subarray(1),
    serial: serial.content,
    notBefore,
    notAfter,
    extensions: parsed,
  }
}

/**
 * The SKI under which libdd-rc caches a sent certificate, or undefined. This is the libdd-rc read of every chain entry
 * (x509-parser and rc-crypto `Certificate::from_der`), with strict DER (an SDK-only rule): the serial length, each
 * extension at most once, a keyUsage BIT STRING and a notAfter of at most 9999-12-30T22:00:00Z. A read failure is a
 * ChainError. libdd-rc caches the certificate only when it has an SKI and an AKI keyIdentifier of 16 to 64 bytes.
 */
export function cacheIdentifier(data: Uint8Array): Uint8Array | undefined {
  requireCondition(data.length > 0 && data.length <= MAX_CERTIFICATE, 'certificate-size')
  const root = der(data, 'certificate-encoding', { times: false, minimalIntegers: false, setOrder: false })
  const fields = root.items?.[0]?.items ?? []
  const offset = fields[0]?.tag === 0xa0 ? 1 : 0
  encoding(root.tag === 0x30 && root.items?.length === 3 && fields.length > offset + 3)
  const serial = fields[offset]
  requireCondition(
    serial.tag === 0x02 && serial.content.length >= 1 && serial.content.length <= 20,
    'certificate-serial'
  )
  const validity = fields[offset + 3]
  if (validity.tag === 0x30 && validity.items?.length === 2 && validity.items[1].tag === 0x18) {
    // jiff, which libdd-rc uses, cannot hold a later time (`InvalidDer::InvalidTimestamp`).
    let notAfter: number | undefined
    try {
      notAfter = decodeTime(0x18, validity.items[1].content, 'certificate-encoding')
    } catch (error) {
      if (!(error instanceof ChainError)) throw error
    }
    encoding(notAfter === undefined || notAfter <= MAX_TIME)
  }
  const last = fields[fields.length - 1]
  if (last.tag !== 0xa3 || last.items?.length !== 1) return undefined
  const values = new Map<string, Uint8Array>()
  for (const item of last.items[0].items ?? []) {
    const parts = item.items ?? []
    encoding(item.tag === 0x30 && parts.length >= 2 && parts[0].tag === 0x06 && parts[parts.length - 1].tag === 0x04)
    const identifier = oidText(parts[0].content)
    encoding(!values.has(identifier))
    values.set(identifier, parts[parts.length - 1].content)
  }
  const usage = values.get('2.5.29.15')
  if (usage) {
    let tag: number | undefined
    try {
      tag = der(usage).tag
    } catch (error) {
      if (!(error instanceof ChainError)) throw error
    }
    encoding(tag === 0x03)
  }
  const skiValue = values.get('2.5.29.14'),
    akiValue = values.get('2.5.29.35')
  if (!skiValue || !akiValue) return undefined
  let ski: Node
  try {
    ski = der(skiValue)
  } catch (error) {
    if (!(error instanceof ChainError)) throw error
    return undefined
  }
  return ski.tag === 0x04 && keyIdentifier(ski.content) && keyIdentifier(authorityKeyIdentifier(akiValue))
    ? ski.content
    : undefined
}

/** The SKI of a decoded pinned root (strict DER; a failure is a ChainError), or undefined when it has none. */
export function subjectKeyIdentifier({ extensions }: DecodedCertificate): Uint8Array | undefined {
  const value = extensions.find(({ id }) => id === '2.5.29.14')?.value
  return value && der(value).content
}

/** The value type that webpki and x509-parser require for an extension that libdd-rc reads. */
function hasValueType(identifier: string, tag: number, role: Role): boolean {
  switch (identifier) {
    case '2.5.29.15':
      return tag === 0x03
    case '2.5.29.31':
      return tag === 0x30
    case '2.5.29.17':
      return role === 'leaf' || tag === 0x30
    case '2.5.29.30':
      return role !== 'leaf' || tag === 0x30
    default:
      return identifier !== SCT_LIST || tag === 0x04
  }
}

/**
 * basicConstraints: SEQUENCE { cA BOOLEAN DEFAULT FALSE, pathLenConstraint INTEGER OPTIONAL }, strict DER. webpki
 * accepts an encoded cA FALSE. A pathLenConstraint above Number.MAX_SAFE_INTEGER becomes Number.MAX_SAFE_INTEGER: the
 * rules compare it only with the intermediate count and 255. A negative value fails `rule`.
 */
function parseBasicConstraints(value: Uint8Array, rule: ChainRule): { cA: boolean; pathLength?: number } {
  const node = der(value)
  requireCondition(node.tag === 0x30 && node.items && node.items.length <= 2, rule)
  const items = [...node.items]
  let cA = false
  if (items[0]?.tag === 0x01) cA = items.shift()!.content[0] === 0xff
  let pathLength: number | undefined
  if (items.length > 0) {
    requireCondition(items.length === 1 && items[0].tag === 0x02 && items[0].content[0] < 0x80, rule)
    pathLength = 0
    for (const byte of items[0].content) pathLength = Math.min(pathLength * 256 + byte, Number.MAX_SAFE_INTEGER)
  }
  return { cA, pathLength }
}

/**
 * The extension and role rules, in the corpus reference order (`check_profile`), as libdd-rc applies them. `index`
 * is the intermediate position (0 issued the leaf).
 */
export function checkProfile(decoded: DecodedCertificate, role: Role, index = 0): ParsedCertificate {
  const values = new Map<string, Extension>()
  for (const extension of decoded.extensions) {
    const { id, critical, value } = extension
    encoding(!values.has(id))
    // The value of an extension that libdd-rc does not know is not read, and libdd-rc reads only the start of the
    // AKI. webpki checks only the outer header of a cRLDistributionPoints value.
    if (id === '2.5.29.31') {
      const span = value[0] === 0x30 ? header(value, 0, value.length) : undefined
      encoding(span && span[1] === value.length)
    } else if (READ_EXTENSIONS.includes(id)) {
      const node = der(value, 'certificate-encoding', { times: false, minimalIntegers: false, setOrder: false })
      encoding(hasValueType(id, node.tag, role))
    }
    // webpki ignores a policy extension that is not critical. It does not check the extensions of a trust anchor.
    if (role !== 'anchor') {
      requireCondition(!critical || !FORBIDDEN_EXTENSIONS.includes(id), 'unsupported-constraint')
      requireCondition(!critical || UNDERSTOOD_EXTENSIONS.includes(id), 'critical-extension')
    }
    values.set(id, extension)
  }
  const value = (id: string) => values.get(id)?.value
  let ski: Uint8Array | undefined
  const skiValue = value('2.5.29.14')
  if (skiValue) {
    const node = der(skiValue)
    requireCondition(node.tag === 0x04 && keyIdentifier(node.content), 'key-identifier')
    ski = node.content
  }
  let aki: Uint8Array | undefined
  const akiValue = value('2.5.29.35')
  if (akiValue) {
    aki = authorityKeyIdentifier(akiValue)
    requireCondition(keyIdentifier(aki), 'key-identifier')
  }
  // libdd-rc applies the nameConstraints of each intermediate and of the pinned root, critical or not. It does not
  // apply those of the leaf.
  const nameConstraintsValue = value('2.5.29.30')
  const constraints = nameConstraintsValue && role !== 'leaf' ? nameConstraints(nameConstraintsValue) : undefined
  const sanValue = value('2.5.29.17')
  const loose = { minimalIntegers: false, setOrder: false }
  const san = sanValue ? (der(sanValue, 'certificate-encoding', loose).items ?? []) : []
  let names: string[] | undefined
  if (role === 'leaf') {
    requireCondition(sanValue, 'leaf-san')
    // webpki skips a malformed dNSName entry, except under a dNSName subtree (see verifyChain).
    const node = der(sanValue, 'certificate-encoding', loose)
    requireCondition(node.tag === 0x30 && node.items && node.items.length > 0, 'leaf-san')
    names = node.items
      .filter(({ tag, content }) => tag === 0x82 && validDnsName(String.fromCharCode(...content)))
      .map(({ content }) => lowercase(content))
  }
  let purposes: string[] | undefined
  const ekuValue = value('2.5.29.37')
  if (ekuValue) {
    const node = der(ekuValue)
    const ekuRule = role === 'leaf' ? 'leaf-eku' : role === 'intermediate' ? 'intermediate-eku' : 'root-eku'
    requireCondition(
      node.tag === 0x30 && node.items && node.items.length > 0 && node.items.every(({ tag }) => tag === 0x06),
      ekuRule
    )
    purposes = node.items.map(({ content }) => oidText(content))
  }
  const basicValue = value('2.5.29.19')
  // libdd-rc does not check the keyUsage bits of any certificate, nor the basicConstraints of the root. A root EKU must
  // be a non-empty list of OIDs (root-eku), but its purposes are not checked.
  if (role === 'leaf') {
    if (basicValue) {
      const { cA, pathLength } = parseBasicConstraints(basicValue, 'leaf-basic-constraints')
      // webpki reads a pathLen as one octet, also for the leaf.
      requireCondition(!cA && (pathLength === undefined || pathLength <= MAX_PATH_LENGTH), 'leaf-basic-constraints')
    }
    requireCondition(!purposes || purposes.includes(CODE_SIGNING), 'leaf-eku')
  } else if (role === 'intermediate') {
    requireCondition(basicValue, 'intermediate-basic-constraints')
    // libdd-rc accepts a basicConstraints that is not critical, and no pathLenConstraint.
    const { cA, pathLength } = parseBasicConstraints(basicValue, 'intermediate-basic-constraints')
    requireCondition(cA, 'intermediate-basic-constraints')
    // Intermediate i has i CAs below it, so pathLen >= i.
    requireCondition(
      pathLength === undefined || (pathLength >= index && pathLength <= MAX_PATH_LENGTH),
      'intermediate-path-length'
    )
    requireCondition(!purposes || purposes.includes(CODE_SIGNING), 'intermediate-eku')
  }
  // libdd-rc: every certificate, the pinned root included, has an SKI and an AKI.
  requireCondition(ski && aki, 'key-identifier')
  return { ...decoded, ski, aki, names, san, constraints }
}

/** decodeCertificate, then checkProfile: the rules of one certificate on its own. */
export function parseCertificate(der: Uint8Array, role: Role, index = 0): ParsedCertificate {
  return checkProfile(decodeCertificate(der, role === 'anchor'), role, index)
}

/**
 * RFC 5280 section 4.2.1.10, as webpki applies it: the nameConstraints of `issuer` apply to `certificate` below it on
 * the path, to each SAN entry and to the subject, a directoryName. `leaf` adds the webpki rule that a malformed leaf
 * dNSName is a reject under a dNSName subtree (`leaf-san`).
 */
export function checkNameConstraints(
  constraints: NameConstraints,
  certificate: ParsedCertificate,
  leaf: boolean
): void {
  let names: GeneralName[]
  try {
    names = certificate.san.map((entry) => generalName(entry, 'name-constraints-permitted'))
  } catch (error) {
    if (!(error instanceof ChainError)) throw error
    throw new ChainError('name-constraints-permitted')
  }
  names.push({ kind: 'directory' })
  if (leaf && hasDnsSubtree(constraints)) {
    requireCondition(
      names.every((name) => name.kind !== 'dns' || validDnsName(name.value)),
      'leaf-san'
    )
  }
  requireCondition(
    names.every((name) => permits(constraints, name)),
    'name-constraints-permitted'
  )
}

/**
 * The site host rule: the leaf SAN entries are read in order until one dNSName equals `host`, and an entry of an
 * unknown type before it is a reject, as in webpki. A wildcard entry does not match (an SDK-only rule).
 */
export function hasSiteHost(leaf: ParsedCertificate, host: string): boolean {
  for (const entry of leaf.san) {
    let name: GeneralName
    try {
      name = generalName(entry, 'leaf-site-host')
    } catch (error) {
      if (!(error instanceof ChainError)) throw error
      return false
    }
    if (name.kind === 'dns' && name.value === host.toLowerCase()) return true
  }
  return false
}

/**
 * A serial of 1 to 20 content octets, as libdd-rc requires. A serial of 0 or a negative serial is accepted, as in
 * libdd-rc (RFC 5280 section 4.1.2.2 asks certificate users to tolerate them), and so is a redundant leading octet.
 */
export function validSerial({ serial }: DecodedCertificate): boolean {
  return serial.length >= 1 && serial.length <= 20
}

/** A bundled root: its decoded certificate, or the ChainError of its encoding rules. */
export type BundledRoot = DecodedCertificate | ChainError
const bundledRoots = new Map<string, BundledRoot | undefined>()
/**
 * The bundled root `root`, decoded once per module instance: the roots are constants. `R1_ROOT` names the certificate
 * of `root.json`; any other root is its base64 DER (test roots). Undefined when its base64 is not canonical. An
 * encoding failure is kept, and the caller throws it at its place in the check order.
 */
export function bundledRoot(root: string): BundledRoot | undefined {
  if (!bundledRoots.has(root)) {
    let value: BundledRoot | undefined
    try {
      const der = decodeBase64(root === R1_ROOT ? r1.certificateDerBase64 : root, Number.MAX_SAFE_INTEGER)
      try {
        value = decodeCertificate(der, true)
      } catch (error) {
        if (!(error instanceof ChainError)) throw error
        value = error
      }
    } catch (error) {
      if (!(error instanceof ChainError)) throw error
    }
    bundledRoots.set(root, value)
  }
  return bundledRoots.get(root)
}

/** The HPKP `pin-sha256` of a certificate (RFC 7469): base64 of the SHA-256 of its DER SubjectPublicKeyInfo. */
export async function spkiPin({ spki }: DecodedCertificate): Promise<string> {
  const digest = new Uint8Array(await cryptoProvider().subtle.digest('SHA-256', buffer(spki)))
  return btoa(String.fromCharCode(...digest))
}

/** The P-256 key of a certificate. WebCrypto rejects a point that is not on the curve: that fails `rule`. */
export async function importPublicKey(certificate: DecodedCertificate, rule: ChainRule): Promise<CryptoKey> {
  const subtle = cryptoProvider().subtle
  try {
    return await subtle.importKey('raw', buffer(certificate.point), { name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'verify',
    ])
  } catch {
    throw new ChainError(rule)
  }
}

/**
 * One link, in the corpus order: the ECDSA P-256 SHA-256 signature of `parent` on `child` (`chain-link`, or
 * `chain-root` for the bundled root), then the issuer name (`chain-name`; `chain-root` for the root). The path is built
 * from AKI to SKI, and libdd-rc does not nest the validity periods.
 */
export async function verifyChild(
  child: ParsedCertificate,
  parent: ParsedCertificate,
  rule: 'chain-link' | 'chain-root'
): Promise<void> {
  const signature = ecdsaSignature(child.signature)
  requireCondition(signature, rule)
  const key = await importPublicKey(parent, rule)
  requireCondition(
    await cryptoProvider().subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, buffer(signature), buffer(child.tbs)),
    rule
  )
  requireCondition(equal(child.issuer, parent.subject), rule === 'chain-root' ? rule : 'chain-name')
}
