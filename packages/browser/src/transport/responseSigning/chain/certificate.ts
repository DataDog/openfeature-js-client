import { AsnConvert } from '@peculiar/asn1-schema'
import { Certificate, ExtendedKeyUsage, SubjectKeyIdentifier } from '@peculiar/asn1-x509'
import type { VerificationFailure } from '../controller'
import { R1_ROOT } from './endpoints'
import r1 from './root.json'

/**
 * Certificate parsing for the response signing chain verifier (PROFILE.md rule 8 with the RC certificate profile).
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
const ECDSA_SHA256 = '1.2.840.10045.4.3.2'
const P256_PARAMETERS = new Uint8Array([6, 8, 42, 134, 72, 206, 61, 3, 1, 7])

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
/** The [start, end) content bounds of the DER value at `offset`. checkDer has validated the encoding. */
function content(der: Uint8Array, offset: number): [number, number] {
  let length = der[offset + 1]
  let start = offset + 2
  if (length & 128) {
    const count = length & 127
    length = 0
    for (let i = 0; i < count; i++) length = length * 256 + der[start++]
  }
  return [start, start + length]
}
/** A DNS label as webpki reads it: 1 to 63 letters, digits, hyphens and `_`, no hyphen at either end. */
const DNS_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/
/**
 * The lowercase dNSName at `offset`, as webpki reads it: at most 253 ASCII bytes of DNS labels. A leaf SAN entry can
 * start with a `*` label. A nameConstraints subtree (`subtree`) cannot, but it can be empty (every name) or start with
 * a dot (the names below it).
 */
function dnsName(der: Uint8Array, offset: number, subtree: boolean, rule: ChainRule): string {
  const [start, end] = content(der, offset)
  const raw = der.slice(start, end)
  requireCondition(raw.length <= 253 && raw.every((byte) => byte < 128), rule)
  const name = String.fromCharCode(...raw).toLowerCase()
  let labels = name
  if (subtree) {
    if (name === '') return name
    if (name.startsWith('.')) labels = name.slice(1)
  } else if (name.startsWith('*.')) labels = name.slice(2)
  requireCondition(
    labels.split('.').every((label) => DNS_LABEL.test(label)),
    rule
  )
  return name
}
/** The dNSName entries of the leaf SAN: one or more entries, each dNSName valid. Other name types are not read. */
function subjectAltNames(der: Uint8Array): string[] {
  const [start, end] = content(der, 0)
  requireCondition(der[0] === 0x30 && end === der.length && start < end, 'leaf-san')
  const names: string[] = []
  for (let offset = start; offset < end; offset = content(der, offset)[1]) {
    if (der[offset] === 0x82) names.push(dnsName(der, offset, false, 'leaf-san'))
  }
  return names
}
/**
 * The permitted and excluded dNSName subtrees of a nameConstraints, as webpki reads it. `permitted` is undefined when
 * there is no permitted dNSName subtree: a subtree of another name type does not constrain a DNS name. A subtree with
 * a minimum or a maximum is a reject.
 */
function nameConstraints(der: Uint8Array): { permitted?: string[]; excluded: string[] } {
  const [start, end] = content(der, 0)
  requireCondition(der[0] === 0x30 && end === der.length, 'name-constraints')
  for (let part = start; part < end; part = content(der, part)[1]) {
    requireCondition(der[part] === 0xa0 || der[part] === 0xa1, 'name-constraints')
  }
  let permitted: string[] | undefined
  const excluded: string[] = []
  for (let part = start; part < end; part = content(der, part)[1]) {
    const [partStart, partEnd] = content(der, part)
    const names: string[] = []
    for (let subtree = partStart; subtree < partEnd; subtree = content(der, subtree)[1]) {
      const [base, subtreeEnd] = content(der, subtree)
      requireCondition(
        der[subtree] === 0x30 && base < subtreeEnd && content(der, base)[1] === subtreeEnd,
        'name-constraints'
      )
      if (der[base] === 0x82) names.push(dnsName(der, base, true, 'name-constraints'))
    }
    if (der[part] === 0xa1) excluded.push(...names)
    else if (names.length > 0) permitted = (permitted ?? []).concat(names)
  }
  return { permitted, excluded }
}
/** webpki: an empty subtree has every name, and `.x` has the names below x. */
export function inSubtree(name: string, subtree: string): boolean {
  if (subtree === '' || subtree.startsWith('.')) return name.endsWith(subtree)
  return name === subtree || name.endsWith(`.${subtree}`)
}
/** The position of the serial number in a certificate: item 1 of the TBSCertificate (item 0). */
const SERIAL = '.0.1'
/**
 * Bounded DER validation before the standard X.509 schema parser. Reject BER and nonminimal primitives. Without
 * `times`, a UTCTime or GeneralizedTime is not checked: libdd-rc does not read the time form inside an extension or in
 * the pinned root. With `certificate`, the serial INTEGER may have a redundant leading octet, as webpki and x509-parser
 * accept it.
 */
function checkDer(bytes: Uint8Array, times = true, certificate = false): void {
  let nodes = 0
  function read(start: number, limit: number, depth: number, path = ''): number {
    encoding(depth <= 24 && ++nodes <= 512 && start + 2 <= limit)
    const tag = bytes[start++]
    encoding((tag & 31) !== 31)
    let length = bytes[start++]
    if (length & 128) {
      const count = length & 127
      encoding(count > 0 && count <= 3 && start + count <= limit && bytes[start] !== 0)
      length = 0
      for (let i = 0; i < count; i++) length = length * 256 + bytes[start++]
      encoding(length >= 128)
    }
    const end = start + length
    encoding(end <= limit)
    if (tag & 32) {
      // Only SEQUENCE/SET are constructed universal types in this restricted profile.
      encoding((tag & 192) !== 0 || tag === 48 || tag === 49)
      let previous: Uint8Array | undefined
      for (let index = 0; start < end; index++) {
        const next = read(start, end, depth + 1, `${path}.${index}`)
        if (tag === 49) {
          const item = bytes.slice(start, next)
          if (previous) {
            let index = 0
            while (index < Math.min(previous.length, item.length) && previous[index] === item[index]) index++
            encoding(index === previous.length || (index < item.length && previous[index] < item[index]))
          }
          previous = item
        }
        start = next
      }
    } else if (tag === 1) {
      encoding(length === 1 && (bytes[start] === 0 || bytes[start] === 255))
    } else if (tag === 2) {
      encoding(
        length > 0 &&
          !(
            !(certificate && path === SERIAL) &&
            length > 1 &&
            ((bytes[start] === 0 && !(bytes[start + 1] & 128)) || (bytes[start] === 255 && bytes[start + 1] & 128))
          )
      )
    } else if (tag === 3) {
      const unused = bytes[start]
      encoding(
        length > 0 && unused <= 7 && (length > 1 || unused === 0) && (bytes[end - 1] & ((1 << unused) - 1)) === 0
      )
    } else if (tag === 5) {
      encoding(length === 0)
    } else if (tag === 6) {
      encoding(length > 0 && !(bytes[end - 1] & 128))
      for (let i = start; i < end; i++) encoding(bytes[i] !== 128 || (i > start && !!(bytes[i - 1] & 128)))
    } else if ((tag === 23 || tag === 24) && times) {
      const value = String.fromCharCode(...bytes.slice(start, end))
      encoding((tag === 23 ? /^[0-9]{12}Z$/ : /^[0-9]{14}Z$/).test(value))
      const full = tag === 23 ? (Number(value.slice(0, 2)) >= 50 ? '19' : '20') + value : value
      const date = new Date(
        `${full.slice(0, 4)}-${full.slice(4, 6)}-${full.slice(6, 8)}T${full.slice(8, 10)}:${full.slice(10, 12)}:${full.slice(12, 14)}Z`
      )
      encoding(
        // Not before 1970, as webpki.
        date.getTime() >= 0 && date.toISOString().replace(/[-:T]/g, '').slice(0, 14) === full.slice(0, 14)
      )
    }
    return end
  }
  encoding(read(0, bytes.length, 0) === bytes.length)
}
/** The DER encodings of the items of the constructed value at the start of `der`, which is minimal DER. */
function items(der: Uint8Array): Uint8Array[] {
  const [start, end] = content(der, 0)
  const result: Uint8Array[] = []
  for (let offset = start; offset < end; offset = content(der, offset)[1]) {
    result.push(der.slice(offset, content(der, offset)[1]))
  }
  return result
}
/** Two minimal DER certificates have the same items, except the validity (TBSCertificate item 4). */
function equalExceptValidity(a: Uint8Array, b: Uint8Array): boolean {
  const fields = (der: Uint8Array) => {
    const [tbs, ...rest] = items(der)
    return [...items(tbs), ...rest]
  }
  const [left, right] = [fields(a), fields(b)]
  return left.length === right.length && left.every((item, index) => index === 4 || equal(item, right[index]))
}
/** An extension value that checkDer has accepted, as `schema`. A schema or round-trip failure is `rule`. */
function parseDer<T>(bytes: Uint8Array, schema: new () => T, rule: ChainRule): T {
  try {
    const value = AsnConvert.parse(buffer(bytes), schema, {
      berOptions: { maxDepth: 24, maxNodes: 512, maxContentLength: MAX_CERTIFICATE },
    })
    // serialize can throw too, for example on an iPAddress GeneralName that is not 4, 8 or 16 bytes.
    if (equal(bytes, AsnConvert.serialize(value))) return value
  } catch {}
  throw new ChainError(rule)
}
/** The [start, end) content bounds of a minimal DER header at `offset`, inside `limit`, or undefined. */
function header(der: Uint8Array, offset: number, limit: number): [number, number] | undefined {
  if (offset + 2 > limit) return undefined
  let length = der[offset + 1]
  let start = offset + 2
  if (length & 128) {
    const count = length & 127
    if (count < 1 || count > 3 || start + count > limit || der[start] === 0) return undefined
    length = 0
    for (let i = 0; i < count; i++) length = length * 256 + der[start++]
    if (length < 128) return undefined
  }
  return start + length <= limit ? [start, start + length] : undefined
}
/**
 * The keyIdentifier of an AKI value, as libdd-rc reads it (x509-parser): a SEQUENCE that starts with [0]. libdd-rc
 * ignores the fields and bytes after [0] (authorityCertIssuer, authorityCertSerialNumber, other data), so this does
 * not read them. Undefined when the value is not a SEQUENCE or [0] is not its first item.
 */
function authorityKeyIdentifier(der: Uint8Array): Uint8Array | undefined {
  const sequence = der[0] === 48 ? header(der, 0, der.length) : undefined
  if (!sequence || der[sequence[0]] !== 128) return undefined
  const identifier = header(der, sequence[0], sequence[1])
  return identifier && der.slice(identifier[0], identifier[1])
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

/**
 * basicConstraints: SEQUENCE { cA BOOLEAN DEFAULT FALSE, pathLenConstraint INTEGER OPTIONAL }, strict DER. The ASN.1
 * library gives a 4-byte or longer INTEGER as a string, and encodes 2^63 and more as an empty INTEGER, so its round
 * trip rejects valid large values. A pathLenConstraint above Number.MAX_SAFE_INTEGER becomes Number.MAX_SAFE_INTEGER:
 * the rules compare it only with the intermediate count and 255. A negative value fails `rule`.
 */
function parseBasicConstraints(der: Uint8Array, rule: ChainRule): { cA: boolean; pathLength?: number } {
  // checkDer has accepted the value: minimal lengths, short or long form.
  const [start, end] = content(der, 0)
  requireCondition(der[0] === 0x30 && end === der.length, rule)
  let offset = start
  let cA = false
  // DER omits the DEFAULT FALSE value, so an encoded cA must be TRUE.
  if (der[offset] === 0x01) {
    requireCondition(der[offset + 1] === 1 && der[offset + 2] === 0xff, rule)
    cA = true
    offset += 3
  }
  let pathLength: number | undefined
  if (offset < der.length) {
    requireCondition(der[offset] === 0x02, rule)
    const [integerStart, integerEnd] = content(der, offset)
    requireCondition(integerEnd > integerStart && integerEnd === der.length && !(der[integerStart] & 0x80), rule)
    pathLength = 0
    for (let index = integerStart; index < integerEnd && pathLength < Number.MAX_SAFE_INTEGER; index++)
      pathLength = Math.min(pathLength * 256 + der[index], Number.MAX_SAFE_INTEGER)
    offset = integerEnd
  }
  requireCondition(offset === der.length, rule)
  return { cA, pathLength }
}

type Extension = NonNullable<Certificate['tbsCertificate']['extensions']>[number]

/** A certificate after the encoding rules (`certificate-size`, `certificate-encoding`); the profile rules come later. */
export interface DecodedCertificate {
  certificate: Certificate
  notBefore: number
  notAfter: number
}
export interface ParsedCertificate extends DecodedCertificate {
  ski: Uint8Array
  aki: Uint8Array
  /** Leaf only: the lowercase SAN dNSNames. */
  names?: string[]
  /** Intermediate or anchor only: the lowercase dNSName subtrees of nameConstraints, when it has them. */
  constraints?: { permitted?: string[]; excluded: string[] }
}
export type Role = 'leaf' | 'intermediate' | 'anchor'

const extensionValue = (extension: Extension) => new Uint8Array(extension.extnValue.buffer)
/** libdd-rc: an SKI and an AKI keyIdentifier have 16 to 64 bytes. */
function keyIdentifier(identifier?: Uint8Array): identifier is Uint8Array {
  return identifier !== undefined && identifier.length >= MIN_KEY_IDENTIFIER && identifier.length <= MAX_KEY_IDENTIFIER
}
/** The SKI of a decoded certificate, or undefined when it has none or it does not parse. */
export function subjectKeyIdentifier(decoded: DecodedCertificate): Uint8Array | undefined {
  let ski: Uint8Array | undefined
  for (const extension of decoded.certificate.tbsCertificate.extensions ?? []) {
    if (extension.extnID !== '2.5.29.14') continue
    try {
      checkDer(extensionValue(extension))
      ski = new Uint8Array(parseDer(extensionValue(extension), SubjectKeyIdentifier, 'key-identifier').buffer)
    } catch (error) {
      if (!(error instanceof ChainError)) throw error
      ski = undefined
    }
  }
  return ski
}
/**
 * The SKI under which libdd-rc caches a sent certificate, or undefined. libdd-rc caches a certificate only when it
 * has an SKI and an AKI keyIdentifier of 16 to 64 bytes; it ignores the others.
 */
export function cacheIdentifier(decoded: DecodedCertificate): Uint8Array | undefined {
  let aki: Uint8Array | undefined
  for (const extension of decoded.certificate.tbsCertificate.extensions ?? []) {
    if (extension.extnID === '2.5.29.35') aki = authorityKeyIdentifier(extensionValue(extension))
  }
  const ski = subjectKeyIdentifier(decoded)
  return keyIdentifier(ski) && keyIdentifier(aki) ? ski : undefined
}

const KNOWN_EXTENSIONS = ['2.5.29.19', '2.5.29.15', '2.5.29.37', '2.5.29.14', '2.5.29.35', '2.5.29.17', '2.5.29.30']
/** Policy mappings, policy constraints and inhibitAnyPolicy. */
const FORBIDDEN_EXTENSIONS = ['2.5.29.33', '2.5.29.36', '2.5.29.54']

/**
 * The encoding rules: one strict-DER ECDSA P-256 SHA-256 X.509 v3 certificate with extensions. With `anchor`, the
 * validity is not checked, as webpki does not check the validity of a trust anchor.
 */
export function decodeCertificate(der: Uint8Array, anchor = false): DecodedCertificate {
  requireCondition(der.length > 0 && der.length <= MAX_CERTIFICATE, 'certificate-size')
  checkDer(der, !anchor, true)
  let certificate: Certificate
  try {
    // checkDer bounds the nodes as the reference reader: 512, without the nested extension values. The library
    // counts those too, so its own bound must not decide first.
    certificate = AsnConvert.parse(buffer(der), Certificate, {
      berOptions: { maxDepth: 24, maxNodes: MAX_CERTIFICATE, maxContentLength: MAX_CERTIFICATE },
    })
    // The library preserves raw TBS bytes. Reconstruct without that shortcut so the full DER/schema is checked.
    const serialized = new Uint8Array(
      AsnConvert.serialize(
        new Certificate({
          tbsCertificate: certificate.tbsCertificate,
          signatureAlgorithm: certificate.signatureAlgorithm,
          signatureValue: certificate.signatureValue,
        })
      )
    )
    // The library re-encodes a time in its own form, so the unchecked validity of an anchor does not round trip.
    encoding(anchor ? equalExceptValidity(der, serialized) : equal(der, serialized))
  } catch (error) {
    if (error instanceof ChainError) throw error
    throw new ChainError('certificate-encoding')
  }
  const tbs = certificate.tbsCertificate
  encoding(
    tbs.version === 2 &&
      tbs.issuerUniqueID === undefined &&
      tbs.subjectUniqueID === undefined &&
      tbs.extensions !== undefined &&
      certificate.tbsCertificateRaw !== undefined &&
      // As the reference: each RDN has at least one attribute.
      [tbs.issuer, tbs.subject].every((name) => name.every((rdn) => rdn.length > 0))
  )
  for (const algorithm of [tbs.signature, certificate.signatureAlgorithm]) {
    encoding(algorithm.algorithm === ECDSA_SHA256 && algorithm.parameters === undefined)
  }
  const key = tbs.subjectPublicKeyInfo
  encoding(
    key.algorithm.algorithm === '1.2.840.10045.2.1' &&
      key.algorithm.parameters instanceof ArrayBuffer &&
      equal(key.algorithm.parameters, P256_PARAMETERS) &&
      key.subjectPublicKey.byteLength === 65 &&
      new Uint8Array(key.subjectPublicKey)[0] === 4
  )
  const notBefore = tbs.validity.notBefore.getTime().getTime() / 1000
  const notAfter = tbs.validity.notAfter.getTime().getTime() / 1000
  encoding(anchor || (Number.isSafeInteger(notBefore) && Number.isSafeInteger(notAfter) && notBefore <= notAfter))
  return { certificate, notBefore, notAfter }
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

/**
 * The extension and role rules, in the corpus reference order, as libdd-rc applies them. `index` is the intermediate
 * position (0 issued the leaf).
 */
export function checkProfile(decoded: DecodedCertificate, role: Role, index = 0): ParsedCertificate {
  const extensions = new Map<string, Extension>()
  for (const extension of decoded.certificate.tbsCertificate.extensions!) {
    encoding(!extensions.has(extension.extnID))
    // libdd-rc reads only the start of the AKI (see authorityKeyIdentifier), so its other bytes have no DER rule.
    // libdd-rc does not read the time form inside an extension.
    if (extension.extnID !== '2.5.29.35') checkDer(new Uint8Array(extension.extnValue.buffer), false)
    // webpki ignores a policy extension that is not critical, as libdd-rc does.
    requireCondition(!extension.critical || !FORBIDDEN_EXTENSIONS.includes(extension.extnID), 'unsupported-constraint')
    requireCondition(!extension.critical || KNOWN_EXTENSIONS.includes(extension.extnID), 'critical-extension')
    extensions.set(extension.extnID, extension)
  }
  const value = extensionValue
  const basic = extensions.get('2.5.29.19'),
    eku = extensions.get('2.5.29.37'),
    skiExtension = extensions.get('2.5.29.14'),
    akiExtension = extensions.get('2.5.29.35'),
    san = extensions.get('2.5.29.17'),
    nameConstraintsExtension = extensions.get('2.5.29.30')
  let ski: Uint8Array | undefined
  if (skiExtension) {
    ski = new Uint8Array(parseDer(value(skiExtension), SubjectKeyIdentifier, 'key-identifier').buffer)
    requireCondition(keyIdentifier(ski), 'key-identifier')
  }
  let aki: Uint8Array | undefined
  if (akiExtension) {
    aki = authorityKeyIdentifier(value(akiExtension))
    requireCondition(keyIdentifier(aki), 'key-identifier')
  }
  // libdd-rc applies the nameConstraints of each intermediate and of the pinned root, critical or not. It does not
  // apply those of the leaf.
  const constraints =
    nameConstraintsExtension && role !== 'leaf' ? nameConstraints(value(nameConstraintsExtension)) : undefined
  let names: string[] | undefined
  if (role === 'leaf') {
    requireCondition(san, 'leaf-san')
    names = subjectAltNames(value(san))
  }
  const ekuRule = role === 'leaf' ? 'leaf-eku' : role === 'intermediate' ? 'intermediate-eku' : 'root-eku'
  const purposes = eku && parseDer(value(eku), ExtendedKeyUsage, ekuRule)
  requireCondition(!purposes || purposes.length > 0, ekuRule)
  // libdd-rc does not check the keyUsage of any certificate, nor the basicConstraints or the EKU of the pinned root.
  if (role === 'leaf') {
    requireCondition(
      !basic || !parseBasicConstraints(value(basic), 'leaf-basic-constraints').cA,
      'leaf-basic-constraints'
    )
    requireCondition(!purposes || purposes.includes(CODE_SIGNING), 'leaf-eku')
  } else if (role === 'intermediate') {
    requireCondition(basic, 'intermediate-basic-constraints')
    // libdd-rc accepts a basicConstraints that is not critical, and no pathLenConstraint.
    const { cA, pathLength } = parseBasicConstraints(value(basic), 'intermediate-basic-constraints')
    requireCondition(cA, 'intermediate-basic-constraints')
    // Decode pathLenConstraint; never compare fixed bytes. Intermediate i has i CAs below it, so pathLen >= i.
    requireCondition(
      pathLength === undefined || (pathLength >= index && pathLength <= MAX_PATH_LENGTH),
      'intermediate-path-length'
    )
    requireCondition(!purposes || purposes.includes(CODE_SIGNING), 'intermediate-eku')
  }
  // libdd-rc: every certificate, the pinned root included, has an SKI and an AKI.
  requireCondition(ski && aki, 'key-identifier')
  return { ...decoded, ski, aki, names, constraints }
}

/** decodeCertificate, then checkProfile: the rules of one certificate on its own. */
export function parseCertificate(der: Uint8Array, role: Role, index = 0): ParsedCertificate {
  return checkProfile(decodeCertificate(der, role === 'anchor'), role, index)
}

/**
 * A serial of 1 to 20 content octets, as libdd-rc requires. A serial of 0 or a negative serial is accepted, as in
 * libdd-rc (RFC 5280 section 4.1.2.2 asks certificate users to tolerate them), and so is a redundant leading octet.
 */
export function validSerial({ certificate }: DecodedCertificate): boolean {
  const serial = new Uint8Array(certificate.tbsCertificate.serialNumber)
  return serial.length >= 1 && serial.length <= 20
}

/**
 * The HPKP `pin-sha256` of a certificate (RFC 7469): base64 of the SHA-256 of its DER SubjectPublicKeyInfo.
 * decodeCertificate has checked that the DER round trips, so the serialized SPKI is the certificate's own bytes.
 */
export async function spkiPin({ certificate }: DecodedCertificate): Promise<string> {
  const spki = AsnConvert.serialize(certificate.tbsCertificate.subjectPublicKeyInfo)
  const digest = new Uint8Array(await cryptoProvider().subtle.digest('SHA-256', spki))
  return btoa(String.fromCharCode(...digest))
}

/** The P-256 key of a certificate. WebCrypto rejects a point that is not on the curve: that fails `rule`. */
export async function importPublicKey(certificate: DecodedCertificate, rule: ChainRule): Promise<CryptoKey> {
  const subtle = cryptoProvider().subtle
  try {
    return await subtle.importKey(
      'raw',
      certificate.certificate.tbsCertificate.subjectPublicKeyInfo.subjectPublicKey,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    )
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
  const signature = ecdsaSignature(new Uint8Array(child.certificate.signatureValue))
  requireCondition(signature, rule)
  const key = await importPublicKey(parent, rule)
  requireCondition(
    await cryptoProvider().subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      buffer(signature),
      buffer(new Uint8Array(child.certificate.tbsCertificateRaw!))
    ),
    rule
  )
  requireCondition(
    equal(
      AsnConvert.serialize(child.certificate.tbsCertificate.issuer),
      AsnConvert.serialize(parent.certificate.tbsCertificate.subject)
    ),
    rule === 'chain-root' ? rule : 'chain-name'
  )
}
