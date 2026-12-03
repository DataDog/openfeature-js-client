import { AsnConvert } from '@peculiar/asn1-schema'
import {
  AuthorityKeyIdentifier,
  Certificate,
  ExtendedKeyUsage,
  KeyUsage,
  SubjectKeyIdentifier,
} from '@peculiar/asn1-x509'

/**
 * Certificate parsing for the response signing chain verifier (PROFILE.md rule 8 with the RC certificate profile).
 * INTERNAL: no package entry point exports or imports this module, so it is not in a published bundle.
 */

export const MAX_CERTIFICATE = 4096
/**
 * FFE assignment-signing extended key usage (DER 06 0a 2b 06 01 04 01 86 8d 1f 01 01).
 * PLACEHOLDER: 1.3.6.1.4.1.99999 is not a Datadog-owned arc. Datadog must assign the
 * production OID before the verifier ships. Keep this the only definition of the OID in the SDK.
 */
const FFE_ASSIGNMENT_SIGNING_EKU = '1.3.6.1.4.1.99999.1.1'
const ANY_EXTENDED_KEY_USAGE = '2.5.29.37.0'
/** The leaf and intermediate EKU contain codeSigning, as webpki `required_if_present(codeSigning)` checks it. */
const CODE_SIGNING = '1.3.6.1.5.5.7.3.3'
/** libdd-rc: an SKI and an AKI keyIdentifier have 16 to 64 bytes. */
const MIN_KEY_IDENTIFIER = 16
const MAX_KEY_IDENTIFIER = 64
/** webpki reads a pathLenConstraint as one octet. */
export const MAX_PATH_LENGTH = 255
const ECDSA_SHA256 = '1.2.840.10045.4.3.2'
const P256_PARAMETERS = new Uint8Array([6, 8, 42, 134, 72, 206, 61, 3, 1, 7])

export type ChainFailure = 'unavailable-crypto' | 'missing-anchor' | 'invalid-certificate' | 'expired-proof'

/**
 * A chain rule failed. `rule` is the corpus `rejection_reason` where the browser reports one exactly
 * (`certificate-size`, `chain-count`, `certificate-time`), and `chain` for every other rule 8 code.
 * Errors contain only fixed codes, never certificate contents.
 */
export class ChainError extends Error {
  constructor(
    readonly reason: ChainFailure,
    readonly rule: string = 'chain'
  ) {
    super(`Response signing chain: ${reason} (${rule})`)
    Object.setPrototypeOf(this, new.target.prototype)
    this.name = 'ChainError'
  }
}
export function requireCondition(
  condition: unknown,
  reason: ChainFailure = 'invalid-certificate',
  rule?: string
): asserts condition {
  if (!condition) throw new ChainError(reason, rule)
}
export function cryptoProvider(): Crypto {
  requireCondition(globalThis.crypto?.subtle, 'unavailable-crypto', 'unavailable-crypto')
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
  requireCondition(value.length > 0 && value.length <= 4 * Math.ceil(maxBytes / 3))
  requireCondition(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
  const raw = atob(value)
  requireCondition(raw.length <= maxBytes && btoa(raw) === value)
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
const DNS_LABEL = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?'
const DNS_NAME = new RegExp(`^${DNS_LABEL}(?:\\.${DNS_LABEL})*$`)
const SAN_DNS_NAME = new RegExp(`^(?:\\*\\.)?${DNS_LABEL}(?:\\.${DNS_LABEL})*$`)
/**
 * The [2]-tagged dNSName strings of the SEQUENCE in `der`, lowercase. With `subtrees`, each item is a GeneralSubtree
 * with a base only, inside the [0] permitted subtrees of nameConstraints (critical, permitted only).
 */
function dnsNames(der: Uint8Array, subtrees: boolean): string[] {
  let [offset, end] = content(der, 0)
  requireCondition(der[0] === 48 && end === der.length)
  if (subtrees) {
    requireCondition(der[offset] === 160 && content(der, offset)[1] === end)
    offset = content(der, offset)[0]
  }
  const names: string[] = []
  while (offset < end) {
    let [start, next] = content(der, offset)
    if (subtrees) {
      requireCondition(der[offset] === 48 && content(der, start)[1] === next)
      offset = start
      start = content(der, offset)[0]
    }
    requireCondition(der[offset] === 130)
    const name = String.fromCharCode(...der.slice(start, next)).toLowerCase()
    // libdd-rc (webpki) DNS grammar: labels of 1 to 63 of [a-z0-9_-], no hyphen at either end, at most 253 octets.
    // A SAN name may also have a wildcard first label.
    requireCondition(name.length <= 253 && (subtrees ? DNS_NAME : SAN_DNS_NAME).test(name))
    names.push(name)
    offset = next
  }
  requireCondition(names.length > 0)
  return names
}
/** Bounded DER validation before the standard X.509 schema parser. Reject BER and nonminimal primitives. */
function checkDer(bytes: Uint8Array): void {
  let nodes = 0
  function read(start: number, limit: number, depth: number): number {
    requireCondition(depth <= 24 && ++nodes <= 512 && start + 2 <= limit)
    const tag = bytes[start++]
    requireCondition((tag & 31) !== 31)
    let length = bytes[start++]
    if (length & 128) {
      const count = length & 127
      requireCondition(count > 0 && count <= 3 && start + count <= limit && bytes[start] !== 0)
      length = 0
      for (let i = 0; i < count; i++) length = length * 256 + bytes[start++]
      requireCondition(length >= 128)
    }
    const end = start + length
    requireCondition(end <= limit)
    if (tag & 32) {
      // Only SEQUENCE/SET are constructed universal types in this restricted profile.
      requireCondition((tag & 192) !== 0 || tag === 48 || tag === 49)
      let previous: Uint8Array | undefined
      while (start < end) {
        const next = read(start, end, depth + 1)
        if (tag === 49) {
          const item = bytes.slice(start, next)
          if (previous) {
            let index = 0
            while (index < Math.min(previous.length, item.length) && previous[index] === item[index]) index++
            requireCondition(index === previous.length || (index < item.length && previous[index] < item[index]))
          }
          previous = item
        }
        start = next
      }
    } else if (tag === 1) {
      requireCondition(length === 1 && (bytes[start] === 0 || bytes[start] === 255))
    } else if (tag === 2) {
      requireCondition(
        length > 0 &&
          !(
            length > 1 &&
            ((bytes[start] === 0 && !(bytes[start + 1] & 128)) || (bytes[start] === 255 && bytes[start + 1] & 128))
          )
      )
    } else if (tag === 3) {
      const unused = bytes[start]
      requireCondition(
        length > 0 && unused <= 7 && (length > 1 || unused === 0) && (bytes[end - 1] & ((1 << unused) - 1)) === 0
      )
    } else if (tag === 5) {
      requireCondition(length === 0)
    } else if (tag === 6) {
      requireCondition(length > 0 && !(bytes[end - 1] & 128))
      for (let i = start; i < end; i++) requireCondition(bytes[i] !== 128 || (i > start && !!(bytes[i - 1] & 128)))
    } else if (tag === 23 || tag === 24) {
      const value = String.fromCharCode(...bytes.slice(start, end))
      requireCondition((tag === 23 ? /^[0-9]{12}Z$/ : /^[0-9]{14}Z$/).test(value))
      const full = tag === 23 ? (Number(value.slice(0, 2)) >= 50 ? '19' : '20') + value : value
      const date = new Date(
        `${full.slice(0, 4)}-${full.slice(4, 6)}-${full.slice(6, 8)}T${full.slice(8, 10)}:${full.slice(10, 12)}:${full.slice(12, 14)}Z`
      )
      requireCondition(
        Number.isFinite(date.getTime()) && date.toISOString().replace(/[-:T]/g, '').slice(0, 14) === full.slice(0, 14)
      )
    }
    return end
  }
  requireCondition(read(0, bytes.length, 0) === bytes.length)
}
function parseDer<T>(bytes: Uint8Array, schema: new () => T): T {
  checkDer(bytes)
  const value = AsnConvert.parse(buffer(bytes), schema, {
    berOptions: { maxDepth: 24, maxNodes: 512, maxContentLength: MAX_CERTIFICATE },
  })
  requireCondition(equal(bytes, AsnConvert.serialize(value)))
  return value
}

/** Convert strictly minimal, positive P-256 DER integers to WebCrypto's fixed-width signature. */
export function ecdsaSignature(der: Uint8Array): Uint8Array {
  requireCondition(der.length >= 8 && der.length <= 72 && der[0] === 48 && der[1] === der.length - 2)
  const result = new Uint8Array(64)
  let offset = 2
  for (let part = 0; part < 2; part++) {
    requireCondition(der[offset++] === 2)
    let length = der[offset++]
    requireCondition(length >= 1 && length <= 33 && offset + length <= der.length && !(der[offset] & 128))
    if (der[offset] === 0) {
      requireCondition(length > 1 && !!(der[offset + 1] & 128))
      offset++
      length--
    }
    requireCondition(length <= 32 && der.slice(offset, offset + length).some((value) => value !== 0))
    result.set(der.slice(offset, offset + length), part * 32 + 32 - length)
    offset += length
  }
  requireCondition(offset === der.length)
  return result
}

/**
 * X.690 11.2.2: a DER named-bit list omits every trailing zero bit. The schema serializer keeps the input
 * bytes, so check minimality directly: the lowest bit kept is set, or the list is empty.
 */
function minimalNamedBits(der: Uint8Array): boolean {
  if (der.length < 3 || der[0] !== 3 || der[1] !== der.length - 2) return false
  const unused = der[2]
  if (der.length === 3) return unused === 0
  const last = der[der.length - 1]
  return unused <= 7 && ((last >> unused) & 1) === 1
}

/**
 * basicConstraints: SEQUENCE { cA BOOLEAN DEFAULT FALSE, pathLenConstraint INTEGER OPTIONAL }, strict DER. The ASN.1
 * library gives a 4-byte or longer INTEGER as a string, and encodes 2^63 and more as an empty INTEGER, so its round
 * trip rejects valid large values. A non-negative pathLenConstraint above Number.MAX_SAFE_INTEGER becomes
 * Number.MAX_SAFE_INTEGER: the rules compare it only with the intermediate count and 255. A negative value is -1.
 */
function parseBasicConstraints(der: Uint8Array): { cA: boolean; pathLength?: number } {
  checkDer(der)
  // checkDer accepts only minimal lengths, and an extension value is far below 128 bytes here.
  requireCondition(der[0] === 0x30 && der[1] === der.length - 2)
  let offset = 2
  let cA = false
  // DER omits the DEFAULT FALSE value, so an encoded cA must be TRUE.
  if (der[offset] === 0x01) {
    requireCondition(der[offset + 1] === 1 && der[offset + 2] === 0xff)
    cA = true
    offset += 3
  }
  let pathLength: number | undefined
  if (offset < der.length) {
    requireCondition(der[offset] === 0x02)
    const length = der[offset + 1]
    const end = offset + 2 + length
    requireCondition(length > 0 && end === der.length)
    if (der[offset + 2] & 0x80) pathLength = -1
    else {
      pathLength = 0
      for (let index = offset + 2; index < end && pathLength < Number.MAX_SAFE_INTEGER; index++)
        pathLength = Math.min(pathLength * 256 + der[index], Number.MAX_SAFE_INTEGER)
    }
    offset = end
  }
  requireCondition(offset === der.length)
  return { cA, pathLength }
}

export interface ParsedCertificate {
  certificate: Certificate
  notBefore: number
  notAfter: number
  ski: Uint8Array
  /** Required on the leaf and each intermediate, optional on the anchor. */
  aki?: Uint8Array
  /** Decoded basicConstraints pathLenConstraint, when present. */
  pathLength?: number
  /** Leaf only: the lowercase SAN dNSNames. */
  names?: string[]
  /** Intermediate only: the lowercase permitted dNSName subtrees of nameConstraints. */
  permitted?: string[]
}
/** `index` is the intermediate position: 0 issued the leaf. It is ignored for other roles. */
export function parseCertificate(
  der: Uint8Array,
  role: 'leaf' | 'intermediate' | 'anchor',
  index = 0
): ParsedCertificate {
  try {
    checkDer(der)
    const certificate = AsnConvert.parse(buffer(der), Certificate, {
      berOptions: { maxDepth: 24, maxNodes: 512, maxContentLength: MAX_CERTIFICATE },
    })
    // The library preserves raw TBS bytes. Reconstruct without that shortcut so the full DER/schema is checked.
    requireCondition(
      equal(
        der,
        AsnConvert.serialize(
          new Certificate({
            tbsCertificate: certificate.tbsCertificate,
            signatureAlgorithm: certificate.signatureAlgorithm,
            signatureValue: certificate.signatureValue,
          })
        )
      )
    )
    const tbs = certificate.tbsCertificate
    requireCondition(tbs.version === 2 && tbs.issuerUniqueID === undefined && tbs.subjectUniqueID === undefined)
    // RFC 5280 section 4.1.2.2: a positive, non-zero serial of 1 to 20 content octets. checkDer has checked minimal DER.
    const serial = new Uint8Array(tbs.serialNumber)
    requireCondition(
      serial.length >= 1 && serial.length <= 20 && !(serial[0] & 0x80) && serial.some((byte) => byte !== 0)
    )
    for (const algorithm of [tbs.signature, certificate.signatureAlgorithm]) {
      requireCondition(algorithm.algorithm === ECDSA_SHA256 && algorithm.parameters === undefined)
    }
    const key = tbs.subjectPublicKeyInfo
    requireCondition(
      key.algorithm.algorithm === '1.2.840.10045.2.1' &&
        key.algorithm.parameters instanceof ArrayBuffer &&
        equal(key.algorithm.parameters, P256_PARAMETERS) &&
        key.subjectPublicKey.byteLength === 65 &&
        new Uint8Array(key.subjectPublicKey)[0] === 4
    )
    const notBefore = tbs.validity.notBefore.getTime().getTime() / 1000
    const notAfter = tbs.validity.notAfter.getTime().getTime() / 1000
    requireCondition(Number.isSafeInteger(notBefore) && Number.isSafeInteger(notAfter) && notBefore < notAfter)
    const extensions = new Map<string, NonNullable<typeof tbs.extensions>[number]>()
    for (const extension of tbs.extensions || []) {
      checkDer(new Uint8Array(extension.extnValue.buffer))
      requireCondition(!extensions.has(extension.extnID))
      requireCondition(!['2.5.29.33', '2.5.29.36', '2.5.29.54'].includes(extension.extnID))
      requireCondition(
        !extension.critical ||
          ['2.5.29.19', '2.5.29.15', '2.5.29.37', '2.5.29.14', '2.5.29.35', '2.5.29.17', '2.5.29.30'].includes(
            extension.extnID
          )
      )
      extensions.set(extension.extnID, extension)
    }
    const basic = extensions.get('2.5.29.19'),
      usage = extensions.get('2.5.29.15'),
      eku = extensions.get('2.5.29.37'),
      constraints = extensions.get('2.5.29.30'),
      san = extensions.get('2.5.29.17')
    // RC profile: nameConstraints only on an intermediate, critical (RFC 5280 section 4.2.1.10). The leaf has a SAN.
    requireCondition(!constraints || (role === 'intermediate' && constraints.critical))
    const permitted = constraints && dnsNames(new Uint8Array(constraints.extnValue.buffer), true)
    requireCondition(role !== 'leaf' || san)
    const names = role === 'leaf' ? dnsNames(new Uint8Array(san!.extnValue.buffer), false) : undefined
    // A CA SAN is checked and not used: libdd-rc (webpki) rejects a malformed SAN on any certificate.
    if (san && role !== 'leaf') dnsNames(new Uint8Array(san.extnValue.buffer), false)
    let pathLength: number | undefined
    if (role === 'anchor') {
      // The anchor pathLenConstraint is read for the chain-length check. Present values must be canonical DER.
      if (basic) pathLength = parseBasicConstraints(new Uint8Array(basic.extnValue.buffer)).pathLength
      if (usage) {
        const keyUsageDer = new Uint8Array(usage.extnValue.buffer)
        parseDer(keyUsageDer, KeyUsage)
        requireCondition(minimalNamedBits(keyUsageDer))
      }
    }
    if (role !== 'anchor') {
      requireCondition(usage?.critical && (role === 'leaf' || basic?.critical))
      // An optional leaf basicConstraints is exactly the empty SEQUENCE (30 00): cA FALSE is the omitted default.
      const basicDer = new Uint8Array(basic ? basic.extnValue.buffer : [48, 0])
      requireCondition(role !== 'leaf' || equal(basicDer, new Uint8Array([48, 0])))
      const decoded = parseBasicConstraints(basicDer)
      pathLength = decoded.pathLength
      // Decode pathLenConstraint; never compare fixed bytes. Intermediate i has i CAs below it, so pathLen >= i.
      requireCondition(
        role === 'leaf'
          ? !decoded.cA && pathLength === undefined
          : decoded.cA && pathLength !== undefined && pathLength >= index && pathLength <= MAX_PATH_LENGTH
      )
      const keyUsageDer = new Uint8Array(usage.extnValue.buffer)
      // KeyUsage is a named-bit list: DER omits every trailing zero bit, not just zero padding within an octet.
      requireCondition(equal(keyUsageDer, new Uint8Array(role === 'leaf' ? [3, 2, 7, 128] : [3, 2, 1, 6])))
      const keyUsage = parseDer(keyUsageDer, KeyUsage)
      requireCondition(keyUsage.toNumber() === (role === 'leaf' ? 1 : 96))
      requireCondition(role !== 'leaf' || eku)
    }
    if (eku) {
      const purposes = parseDer(new Uint8Array(eku.extnValue.buffer), ExtendedKeyUsage)
      requireCondition(purposes.length > 0)
      requireCondition(
        role === 'anchor'
          ? // webpki does not check the EKU of a trust anchor. The anchor keeps the earlier rule.
            purposes.some((purpose) =>
              [CODE_SIGNING, FFE_ASSIGNMENT_SIGNING_EKU, ANY_EXTENDED_KEY_USAGE].includes(purpose)
            )
          : purposes.includes(CODE_SIGNING)
      )
    }
    const skiExtension = extensions.get('2.5.29.14'),
      akiExtension = extensions.get('2.5.29.35')
    const ski = skiExtension
      ? new Uint8Array(parseDer(new Uint8Array(skiExtension.extnValue.buffer), SubjectKeyIdentifier).buffer)
      : undefined
    const keyIdentifier = (value?: Uint8Array) =>
      value !== undefined && value.length >= MIN_KEY_IDENTIFIER && value.length <= MAX_KEY_IDENTIFIER
    requireCondition(keyIdentifier(ski))
    let aki: Uint8Array | undefined
    if (akiExtension) {
      const identifier = parseDer(new Uint8Array(akiExtension.extnValue.buffer), AuthorityKeyIdentifier)
      requireCondition(
        identifier.authorityCertIssuer === undefined && identifier.authorityCertSerialNumber === undefined
      )
      aki = identifier.keyIdentifier ? new Uint8Array(identifier.keyIdentifier.buffer) : undefined
      requireCondition(keyIdentifier(aki))
    }
    // libdd-rc: the leaf and each intermediate have an SKI and an AKI. The anchor needs only an SKI.
    requireCondition(role === 'anchor' || aki)
    return { certificate, notBefore, notAfter, ski: ski!, aki, pathLength, names, permitted }
  } catch {
    throw new ChainError('invalid-certificate')
  }
}
/**
 * The P-256 key of a parsed certificate. WebCrypto rejects a point that is not on the curve with a DOMException; that is
 * a certificate failure, so it maps to `invalid-certificate`.
 */
export async function importPublicKey(certificate: ParsedCertificate): Promise<CryptoKey> {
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
    throw new ChainError('invalid-certificate')
  }
}
/** The issuer name, AKI = issuer SKI, validity nesting, and the ECDSA P-256 SHA-256 signature of `parent` on `child`. */
export async function verifyChild(child: ParsedCertificate, parent: ParsedCertificate): Promise<void> {
  requireCondition(
    equal(
      AsnConvert.serialize(child.certificate.tbsCertificate.issuer),
      AsnConvert.serialize(parent.certificate.tbsCertificate.subject)
    )
  )
  requireCondition(equal(child.aki!, parent.ski))
  requireCondition(child.notBefore >= parent.notBefore && child.notAfter <= parent.notAfter)
  const tbs = child.certificate.tbsCertificateRaw
  requireCondition(tbs)
  requireCondition(
    await cryptoProvider().subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      await importPublicKey(parent),
      buffer(ecdsaSignature(new Uint8Array(child.certificate.signatureValue))),
      buffer(new Uint8Array(tbs))
    )
  )
}
