/** @jest-environment node */
/**
 * The chain verifier with synthetic chains: each test re-signs the certificates of the feature-flags-v1 `rc_valid` case with
 * fresh keys and changes one certificate-profile rule. The verifier still parses every certificate from DER.
 */

import { createHash, generateKeyPairSync, type KeyObject, sign, X509Certificate } from 'node:crypto'
import { AsnConvert, OctetString } from '@peculiar/asn1-schema'
import {
  AlgorithmIdentifier,
  AttributeTypeAndValue,
  AttributeValue,
  AuthorityKeyIdentifier,
  BasicConstraints,
  Certificate,
  ExtendedKeyUsage,
  Extension,
  Extensions,
  KeyIdentifier,
  Name,
  RelativeDistinguishedName,
  SubjectKeyIdentifier,
  SubjectPublicKeyInfo,
  Validity,
} from '@peculiar/asn1-x509'
import {
  bundledRoot,
  ChainError,
  type ChainRule,
  decodeBase64,
  decodeCertificate,
  parseCertificate,
  validSerial,
} from '../../../../src/transport/responseSigning/chain/certificate'
import { chainTrustForEndpoint, R1_ROOT } from '../../../../src/transport/responseSigning/chain/endpoints'
import root from '../../../../src/transport/responseSigning/chain/root.json'
import { verifyChain, verifyChainWithTrust } from '../../../../src/transport/responseSigning/chain/verifyChain'
import { bytes, loadCases, useNodeWebCrypto } from './corpus'
import prodAp1 from './prod-ap1-chain.json'
import prodAp2 from './prod-ap2-chain.json'
import prodEu1 from './prod-eu1-chain.json'
import prodUk1 from './prod-uk1-chain.json'
import prodUs1 from './prod-us1-chain.json'
import prodUs3 from './prod-us3-chain.json'
import prodUs5 from './prod-us5-chain.json'
import stagingUs1 from './staging-us1-chain.json'

useNodeWebCrypto()

const base = loadCases('v1-rc-profile.json').find(({ name }) => name === 'rc_valid')!
const NOW = base.now
/** A proof window of the instant `NOW`. */
const AT_NOW = { created: NOW, expires: NOW }
const HOST = `ff-cdn.${base.site}`
/** A private EKU OID that is not codeSigning: the corpus uses it for the retired FFE placeholder. */
const PRIVATE_EKU = '1.3.6.1.4.1.99999.1.1'
const ANY_EKU = '2.5.29.37.0'
const CODE_SIGNING = '1.3.6.1.5.5.7.3.3'

const templates = {
  root: base.root_b64,
  upper: base.intermediates_b64[1],
  lower: base.intermediates_b64[0],
  leaf: base.leaf_b64,
}

/** Synthetic certificate helpers: re-sign real corpus certificates with fresh keys. */
interface Node {
  certificate: Certificate
  der: Uint8Array
  privateKey: KeyObject
  /** The SHA-1 of the public key point: the SKI that forge() gives the certificate. */
  ski: Uint8Array
}
function ext(id: string, critical: boolean, value: object): Extension {
  return new Extension({ extnID: id, critical, extnValue: new OctetString(AsnConvert.serialize(value)) })
}
const caBasic = (pathLenConstraint?: number, critical = true, cA = true) =>
  ext(
    '2.5.29.19',
    critical,
    new BasicConstraints({ cA, ...(pathLenConstraint !== undefined && { pathLenConstraint }) })
  )
const eku = (...purposes: string[]) => ext('2.5.29.37', false, new ExtendedKeyUsage(purposes))
const skiExtension = (value: Uint8Array) => ext('2.5.29.14', false, new SubjectKeyIdentifier(value))
const akiExtension = (value: Uint8Array) =>
  ext('2.5.29.35', false, new AuthorityKeyIdentifier({ keyIdentifier: new KeyIdentifier(value) }))
const rawExtension = (id: string, hex: string) =>
  new Extension({ extnID: id, critical: true, extnValue: new OctetString(Buffer.from(hex, 'hex')) })
/** forge() starts a leaf 1 h before NOW, so this lifetime gives a 72 h leaf, inside the 120 days + 5 min limit. */
const LEAF_LIFETIME = 71 * 3600
function forge(
  templateBase64: string,
  issuer: Node | 'self',
  replace: Extension[],
  remove: string[] = [],
  lifetime = 10 * 24 * 3600
): Node {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const certificate = AsnConvert.parse(Buffer.from(templateBase64, 'base64'), Certificate)
  const tbs = certificate.tbsCertificate
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  tbs.subjectPublicKeyInfo.subjectPublicKey = new Uint8Array(spki.subarray(spki.length - 65)).buffer
  tbs.issuer = issuer === 'self' ? tbs.subject : issuer.certificate.tbsCertificate.subject
  tbs.validity = new Validity({
    notBefore: new Date((NOW - 3600 - (issuer === 'self' ? 1000 : 0)) * 1000),
    notAfter: new Date((NOW + lifetime) * 1000),
  })
  // New key identifiers for the fresh key: an SKI, and an AKI that names the issuer SKI (a root names its own SKI, as
  // R1 does). `replace` and `remove` can change or drop them.
  const ski = new Uint8Array(
    createHash('sha1')
      .update(spki.subarray(spki.length - 65))
      .digest()
  )
  const identifiers = [skiExtension(ski), akiExtension(issuer === 'self' ? ski : issuer.ski)]
  const dropped = new Set([...remove, ...replace.map((e) => e.extnID)])
  const extensions = (tbs.extensions || []).filter((e) => !['2.5.29.14', '2.5.29.35'].includes(e.extnID))
  tbs.extensions = new Extensions([...extensions, ...identifiers].filter((e) => !dropped.has(e.extnID)).concat(replace))
  const tbsDer = Buffer.from(AsnConvert.serialize(tbs))
  const signer = issuer === 'self' ? privateKey : issuer.privateKey
  const forged = new Certificate({
    tbsCertificate: tbs,
    signatureAlgorithm: certificate.signatureAlgorithm,
    signatureValue: new Uint8Array(sign('sha256', tbsDer, signer)).buffer,
  })
  const der = new Uint8Array(AsnConvert.serialize(forged))
  return { certificate: AsnConvert.parse(der, Certificate), der, privateKey, ski }
}
const b64 = (node: Node) => Buffer.from(node.der).toString('base64')
/** The `pin-sha256` of a root, with node:crypto: base64 SHA-256 of its DER SPKI. */
const pin = (der: Uint8Array) =>
  createHash('sha256')
    .update(new X509Certificate(der).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64')

interface Shape {
  root?: Extension[]
  rootRemove?: string[]
  intermediates?: Extension[][]
  leaf?: Extension[]
  leafRemove?: string[]
  intermediateRemove?: string[][]
}
/** Root -> intermediate[n-1] -> ... -> intermediate[0] -> leaf. Defaults mirror the corpus chain. */
function chain(shape: Shape = {}) {
  const root = forge(templates.root, 'self', shape.root ?? [caBasic(2)], shape.rootRemove)
  const intermediateShapes = shape.intermediates ?? [[caBasic(0)], [caBasic(1)]]
  const intermediates: Node[] = []
  let parent = root
  for (let index = intermediateShapes.length - 1; index >= 0; index--) {
    parent = forge(
      index === 0 ? templates.lower : templates.upper,
      parent,
      intermediateShapes[index],
      shape.intermediateRemove?.[index]
    )
    intermediates.unshift(parent)
  }
  const leaf = forge(
    templates.leaf,
    intermediates[0],
    shape.leaf ?? [eku(CODE_SIGNING)],
    shape.leafRemove,
    LEAF_LIFETIME
  )
  return { root, intermediates, leaf }
}
type Nodes = ReturnType<typeof chain>
function verifyNodes(nodes: Nodes, now = NOW) {
  return verifyChainWithTrust(
    nodes.leaf.der,
    nodes.intermediates.map(({ der }) => der),
    { roots: [b64(nodes.root)], host: HOST },
    now,
    { created: now, expires: now }
  )
}
function verify(shape: Shape, mutate?: (nodes: Nodes) => void) {
  const nodes = chain(shape)
  mutate?.(nodes)
  return verifyNodes(nodes)
}
const accepts = async (shape: Shape) => expect(await verify(shape)).toMatchObject({ ok: true })
const rejects = async (shape: Shape, rule: ChainRule) =>
  expect(await verify(shape)).toEqual({ ok: false, reason: 'invalid-certificate', rule })

test('the corpus base chain verifies, and returns the leaf and the root hash', async () => {
  const result = await verifyChainWithTrust(
    bytes(base.leaf_b64),
    base.intermediates_b64.map(bytes),
    { roots: [base.root_b64], host: HOST },
    NOW,
    AT_NOW
  )
  expect(result).toMatchObject({
    ok: true,
    anchorKey: pin(Buffer.from(base.root_b64, 'base64')),
  })
  expect(result.ok && result.leaf.names).toContain(HOST)
})

test('the test EKU OIDs have the expected DER', () => {
  expect(Buffer.from(AsnConvert.serialize(new ExtendedKeyUsage([PRIVATE_EKU]))).toString('hex')).toBe(
    '300c060a2b0601040186' + '8d1f0101'
  )
  expect(Buffer.from(AsnConvert.serialize(new ExtendedKeyUsage([ANY_EKU]))).toString('hex')).toBe(
    '3006060455' + '1d2500'
  )
})

describe('limits', () => {
  test.each([0, 7])('%i intermediates is chain-count', async (count) => {
    const nodes = chain()
    const intermediates = Array.from({ length: count }, (_, index) => nodes.intermediates[index % 2].der)
    expect(
      await verifyChainWithTrust(nodes.leaf.der, intermediates, { roots: [b64(nodes.root)], host: HOST }, NOW, AT_NOW)
    ).toEqual({ ok: false, reason: 'invalid-proof', rule: 'chain-count' })
  })
  test('three intermediates are accepted', () =>
    accepts({ root: [caBasic(3)], intermediates: [[caBasic(0)], [caBasic(1)], [caBasic(2)]] }))
  test('six intermediates are accepted', () =>
    accepts({ root: [caBasic(6)], intermediates: [0, 1, 2, 3, 4, 5].map((pathLength) => [caBasic(pathLength)]) }))
  // webpki does not check the basicConstraints of a trust anchor.
  test('a root pathLen below the intermediate count is accepted', () => accepts({ root: [caBasic(1)] }))
  test.each(['leaf', 'intermediate'])('a %s of 4097 bytes is certificate-size', async (role) => {
    const nodes = chain()
    const large = new Uint8Array(4097)
    const leaf = role === 'leaf' ? large : nodes.leaf.der
    const intermediates = role === 'leaf' ? nodes.intermediates.map(({ der }) => der) : [large]
    expect(
      await verifyChainWithTrust(leaf, intermediates, { roots: [b64(nodes.root)], host: HOST }, NOW, AT_NOW)
    ).toEqual({
      ok: false,
      reason: 'invalid-proof',
      rule: 'certificate-size',
    })
  })
  describe('the leaf lifetime limit: 120 days + 5 min, until the leaf rotator ships', () => {
    const LIMIT = 120 * 86_400 + 300
    // The CAs live 200 days, so the leaf stays inside their validity. forge() starts a leaf 1 h before NOW.
    const withLeafSpan = (span: number) => {
      const long = 200 * 86_400
      const root = forge(templates.root, 'self', [caBasic(2)], [], long)
      const upper = forge(templates.upper, root, [caBasic(1)], [], long)
      const lower = forge(templates.lower, upper, [caBasic(0)], [], long)
      const leaf = forge(templates.leaf, lower, [eku(CODE_SIGNING)], [], span - 3600)
      return verifyNodes({ root, intermediates: [lower, upper], leaf })
    }
    test('a leaf of exactly 120 days + 5 min is accepted', async () => {
      expect(await withLeafSpan(LIMIT)).toMatchObject({ ok: true })
    })
    test('a leaf of 120 days + 5 min + 1 s is rejected', async () => {
      expect(await withLeafSpan(LIMIT + 1)).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'leaf-lifetime' })
    })
  })
})

describe('time', () => {
  // RFC 5280 section 4.1.2.5: the validity includes notAfter.
  test('a time at the leaf notAfter is accepted', async () => {
    expect(await verifyNodes(chain(), NOW + LEAF_LIFETIME)).toMatchObject({ ok: true })
  })
  test.each([
    ['before the leaf notBefore', NOW - 3601],
    ['after the leaf notAfter', NOW + LEAF_LIFETIME + 1],
  ])('a time %s is certificate-time', async (_name, now) => {
    expect(await verifyNodes(chain(), now)).toEqual({ ok: false, reason: 'expired-proof', rule: 'certificate-time' })
  })
  // webpki does not check the validity of a trust anchor.
  test('a time after the root notAfter is accepted', async () => {
    const nodes = chain()
    nodes.root = forge(templates.root, 'self', [caBasic(2)], [], 1)
    // The new root has a new key and SKI, so the old chain does not reach it. Re-issue the chain under the short root.
    expect(await verifyNodes(nodes, NOW + 2)).toEqual({
      ok: false,
      reason: 'invalid-certificate',
      rule: 'key-identifier',
    })
    const upper = forge(templates.upper, nodes.root, [caBasic(1)])
    const lower = forge(templates.lower, upper, [caBasic(0)])
    const leaf = forge(templates.leaf, lower, [eku(CODE_SIGNING)], [], LEAF_LIFETIME)
    expect(await verifyNodes({ root: nodes.root, intermediates: [lower, upper], leaf }, NOW + 2)).toMatchObject({
      ok: true,
    })
  })
  test.each([
    ['created before the leaf notBefore', { created: NOW - 3601, expires: NOW }],
    ['expires after the leaf notAfter', { created: NOW, expires: NOW + LEAF_LIFETIME + 1 }],
  ])('a proof window with %s is certificate-time', async (_name, window) => {
    const nodes = chain()
    const intermediates = nodes.intermediates.map(({ der }) => der)
    const trust = { roots: [b64(nodes.root)], host: HOST }
    expect(await verifyChainWithTrust(nodes.leaf.der, intermediates, trust, NOW, window)).toEqual({
      ok: false,
      reason: 'expired-proof',
      rule: 'certificate-time',
    })
    expect(
      await verifyChainWithTrust(nodes.leaf.der, intermediates, trust, NOW, { created: NOW - 3600, expires: NOW + 300 })
    ).toMatchObject({ ok: true })
  })
})

describe('certificate profile', () => {
  test('leaf EKU criticality is not checked', () =>
    accepts({ leaf: [ext('2.5.29.37', true, new ExtendedKeyUsage([CODE_SIGNING]))] }))
  // X.690 11.2.2: DER omits every trailing zero bit of a named-bit list.
  test('canonical leaf KeyUsage digitalSignature (03 02 07 80) is accepted', () =>
    accepts({ leaf: [eku(CODE_SIGNING), rawExtension('2.5.29.15', '03020780')] }))
  // libdd-rc does not check the keyUsage of any certificate.
  test('nonminimal leaf KeyUsage digitalSignature (03 03 00 80 00) is accepted', () =>
    accepts({ leaf: [eku(CODE_SIGNING), rawExtension('2.5.29.15', '0303008000')] }))
  // webpki accepts an encoded cA FALSE, although DER leaves out a default value.
  test('leaf basicConstraints with an explicit default cA FALSE (30 03 01 01 00) is accepted', () =>
    accepts({ leaf: [eku(CODE_SIGNING), rawExtension('2.5.29.19', '3003010100')] }))
  test('nonminimal root KeyUsage (03 03 01 06 00) is accepted', () =>
    accepts({ root: [caBasic(2), rawExtension('2.5.29.15', '0303010600')] }))
  test('intermediate EKU with codeSigning and a private OID is accepted', () =>
    accepts({ intermediates: [[caBasic(0), eku(CODE_SIGNING, PRIVATE_EKU)], [caBasic(1)]] }))
  // webpki checks the EKU of each certificate that has one, and anyExtendedKeyUsage is not a wildcard.
  test.each([
    ['private OID', [PRIVATE_EKU]],
    ['anyExtendedKeyUsage', [ANY_EKU]],
  ])('intermediate EKU %s without codeSigning is rejected', (_name, purposes) =>
    rejects({ intermediates: [[caBasic(0), eku(...purposes)], [caBasic(1)]] }, 'intermediate-eku')
  )
  test.each([
    ['private OID', [PRIVATE_EKU]],
    ['anyExtendedKeyUsage', [ANY_EKU]],
    ['serverAuth', ['1.3.6.1.5.5.7.3.1']],
  ])('leaf EKU %s without codeSigning is rejected', (_name, purposes) =>
    rejects({ leaf: [eku(...purposes)] }, 'leaf-eku')
  )
  // libdd-rc `required_if_present(codeSigning)`: a leaf without an EKU is accepted.
  test('a leaf without an EKU is accepted', () => accepts({ leaf: [], leafRemove: ['2.5.29.37'] }))
  test.each([
    ['codeSigning and a private OID', [CODE_SIGNING, PRIVATE_EKU]],
    ['codeSigning and serverAuth', [CODE_SIGNING, '1.3.6.1.5.5.7.3.1']],
    ['codeSigning and anyExtendedKeyUsage', [CODE_SIGNING, ANY_EKU]],
  ])('leaf EKU %s is accepted: the leaf EKU contains codeSigning', (_name, purposes) =>
    accepts({ leaf: [eku(...purposes)] })
  )
  // webpki does not check the EKU of a trust anchor.
  test.each([
    ['codeSigning', [CODE_SIGNING]],
    ['anyExtendedKeyUsage', [ANY_EKU]],
    ['private OID', [PRIVATE_EKU]],
    ['serverAuth', ['1.3.6.1.5.5.7.3.1']],
  ])('root EKU %s is accepted', (_name, purposes) => accepts({ root: [caBasic(2), eku(...purposes)] }))
  test('a root EKU that is not a list of OIDs is root-eku', () =>
    rejects({ root: [caBasic(2), ext('2.5.29.37', false, new ExtendedKeyUsage([]))] }, 'root-eku'))
  test('root without pathLen is accepted', () => accepts({ root: [caBasic()] }))
  // webpki reads a pathLenConstraint as one octet.
  test('intermediate pathLen 255 is accepted', () => accepts({ intermediates: [[caBasic(255)], [caBasic(255)]] }))
  test('intermediate pathLen 256 is rejected', () =>
    rejects({ intermediates: [[caBasic(0)], [caBasic(256)]] }, 'intermediate-path-length'))
  test('intermediate[1] pathLen 0 is rejected: pathLen >= index', () =>
    rejects({ intermediates: [[caBasic(0)], [caBasic(0)]] }, 'intermediate-path-length'))
  test('a critical cA TRUE basicConstraints with a 123-byte pathLen is intermediate-path-length, as the reference', () =>
    rejects(
      { intermediates: [[rawExtension('2.5.29.19', `308180${'0101ff'}027b01${'00'.repeat(122)}`)], [caBasic(1)]] },
      'intermediate-path-length'
    ))
  // libdd-rc accepts a basicConstraints that is not critical, and no pathLenConstraint.
  test('a non-critical intermediate basicConstraints is accepted', () =>
    accepts({ intermediates: [[caBasic(0, false)], [caBasic(1)]] }))
  test('an intermediate without pathLen is accepted', () => accepts({ intermediates: [[caBasic()], [caBasic()]] }))
  test('an intermediate basicConstraints with cA FALSE is rejected', () =>
    rejects({ intermediates: [[caBasic(0, true, false)], [caBasic(1)]] }, 'intermediate-basic-constraints'))
  test('root pathLen 256 is accepted', () => accepts({ root: [caBasic(256)] }))
  // libdd-rc: every certificate, the pinned root included, has an SKI and an AKI of 16 to 64 bytes.
  test('root without AKI is rejected', () => rejects({ rootRemove: ['2.5.29.35'] }, 'key-identifier'))
  test('root without SKI is rejected', () => rejects({ rootRemove: ['2.5.29.14'] }, 'key-identifier'))
  test.each([
    ['leaf SKI', { leafRemove: ['2.5.29.14'] }],
    ['leaf AKI', { leafRemove: ['2.5.29.35'] }],
    ['intermediate SKI', { intermediateRemove: [['2.5.29.14'], []] }],
    ['intermediate AKI', { intermediateRemove: [[], ['2.5.29.35']] }],
  ] as Array<[string, Shape]>)('missing %s is rejected', (_name, shape) => rejects(shape, 'key-identifier'))
  test.each([15, 65])('a leaf SKI of %i bytes is rejected', (size) =>
    rejects({ leaf: [eku(CODE_SIGNING), skiExtension(new Uint8Array(size).fill(0x42))] }, 'key-identifier')
  )
  test.each([16, 64])('a leaf SKI of %i bytes is accepted', (size) =>
    accepts({ leaf: [eku(CODE_SIGNING), skiExtension(new Uint8Array(size).fill(0x42))] })
  )
  test('a leaf AKI that is not the intermediate SKI is rejected', () =>
    rejects({ leaf: [eku(CODE_SIGNING), akiExtension(new Uint8Array(20).fill(0x42))] }, 'key-identifier'))
  // libdd-rc (x509-parser) reads the [0] keyIdentifier at the start of the AKI SEQUENCE and ignores what follows.
  describe('AKI fields after the keyIdentifier, as libdd-rc reads them', () => {
    const der = (tag: string, hex: string) => `${tag}${(hex.length / 2).toString(16).padStart(2, '0')}${hex}`
    /** A leaf AKI of `before`, [0] intermediate SKI and `after` in a SEQUENCE, then `trailing`. */
    const leafAki = (nodes: Nodes, before: string, after: string, trailing = '') => {
      const identifier = der('80', Buffer.from(nodes.intermediates[0].ski).toString('hex'))
      const aki = new Extension({
        extnID: '2.5.29.35',
        critical: false,
        extnValue: new OctetString(Buffer.from(der('30', before + identifier + after) + trailing, 'hex')),
      })
      nodes.leaf = forge(templates.leaf, nodes.intermediates[0], [eku(CODE_SIGNING), aki], [], LEAF_LIFETIME)
    }
    test.each([
      ['a 7-byte iPAddress authorityCertIssuer', der('a1', der('87', '01020304050607'))],
      ['an authorityCertIssuer without a serial number', der('a1', der('87', '01020304'))],
      ['an authorityCertSerialNumber without an issuer', der('82', '2a')],
      ['an empty authorityCertIssuer', der('a1', '')],
      ['an authorityCertIssuer that is not DER', der('a1', 'ff0500')],
      ['an unknown [3] field', der('83', '00')],
    ])('%s is accepted', async (_name, after) => {
      expect(await verify({}, (nodes) => leafAki(nodes, '', after))).toMatchObject({ ok: true })
    })
    test('bytes after the AKI SEQUENCE are accepted', async () => {
      expect(await verify({}, (nodes) => leafAki(nodes, '', '', '0500'))).toMatchObject({ ok: true })
    })
    test.each([
      ['an authorityCertIssuer', der('a1', der('87', '01020304'))],
      ['an authorityCertSerialNumber', der('82', '2a')],
    ])('%s before the keyIdentifier is key-identifier', async (_name, before) => {
      expect(await verify({}, (nodes) => leafAki(nodes, before, ''))).toEqual({
        ok: false,
        reason: 'invalid-certificate',
        rule: 'key-identifier',
      })
    })
  })
  const leafWithSki = (ski: (nodes: Nodes) => Uint8Array) => (nodes: Nodes) => {
    nodes.leaf = forge(
      templates.leaf,
      nodes.intermediates[0],
      [eku(CODE_SIGNING), skiExtension(ski(nodes))],
      [],
      LEAF_LIFETIME
    )
  }
  // libdd-rc selects the leaf by its SKI among the sent certificates; the pinned root is not one of them.
  test('a leaf SKI that is the intermediate SKI is rejected', async () => {
    expect(
      await verify(
        {},
        leafWithSki((nodes) => nodes.intermediates[0].ski)
      )
    ).toEqual({
      ok: false,
      reason: 'invalid-certificate',
      rule: 'key-identifier',
    })
  })
  test('a leaf SKI that is the root SKI is accepted', async () => {
    expect(
      await verify(
        {},
        leafWithSki((nodes) => nodes.root.ski)
      )
    ).toMatchObject({ ok: true })
  })
  test('every link is checked: intermediate[0] not issued by intermediate[1] is rejected', async () => {
    expect(
      await verify({}, (nodes) => {
        // Re-issue intermediate[0] from another chain, keeping intermediate[1].
        const other = chain()
        nodes.intermediates[0] = other.intermediates[0]
        nodes.leaf = forge(templates.leaf, other.intermediates[0], [eku(CODE_SIGNING)], [], LEAF_LIFETIME)
      })
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'key-identifier' })
  })
  test('a chain under another root is rejected', async () => {
    const nodes = chain()
    nodes.root = chain().root
    expect(await verifyNodes(nodes)).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'key-identifier' })
  })
  // libdd-rc builds the path by AKI from the sent certificates.
  describe('the path that libdd-rc builds', () => {
    const withIntermediates = (pick: (nodes: Nodes) => Uint8Array[]) =>
      verify({}, (nodes) => {
        const ders = pick(nodes)
        nodes.intermediates = ders.map((der) => ({ ...nodes.intermediates[0], der }))
      })
    test('the intermediates in reverse order are accepted', async () => {
      expect(
        await withIntermediates((nodes) => [nodes.intermediates[1].der, nodes.intermediates[0].der])
      ).toMatchObject({ ok: true })
    })
    test('a copy of the pinned root (pathLen 2) after the intermediates is accepted', async () => {
      expect(
        await withIntermediates((nodes) => [nodes.intermediates[0].der, nodes.intermediates[1].der, nodes.root.der])
      ).toMatchObject({ ok: true })
    })
    test('an unused certificate is accepted', async () => {
      expect(
        await withIntermediates((nodes) => [chain().intermediates[0].der, ...nodes.intermediates.map(({ der }) => der)])
      ).toMatchObject({ ok: true })
    })
    test('a missing intermediate is key-identifier', async () => {
      expect(await withIntermediates((nodes) => [nodes.intermediates[0].der])).toEqual({
        ok: false,
        reason: 'invalid-certificate',
        rule: 'key-identifier',
      })
    })
  })
  test('the first root that links is used: an unrelated root first, then the chain root', async () => {
    const nodes = chain()
    const result = await verifyChainWithTrust(
      nodes.leaf.der,
      nodes.intermediates.map(({ der }) => der),
      { roots: [b64(chain().root), 'not base64', b64(nodes.root)], host: HOST },
      NOW,
      AT_NOW
    )
    expect(result).toMatchObject({
      ok: true,
      anchorKey: pin(nodes.root.der),
    })
  })
  // 'AAAA' is canonical base64 (3 bytes) but not a certificate.
  test('a bundled root with bad DER is skipped when another root decodes', async () => {
    const nodes = chain()
    expect(
      await verifyChainWithTrust(
        nodes.leaf.der,
        nodes.intermediates.map(({ der }) => der),
        { roots: ['AAAA', b64(nodes.root)], host: HOST },
        NOW,
        AT_NOW
      )
    ).toMatchObject({ ok: true, anchorKey: pin(nodes.root.der) })
  })
  test('when no bundled root decodes, the first one fails its encoding rule', async () => {
    const nodes = chain()
    expect(
      await verifyChainWithTrust(
        nodes.leaf.der,
        nodes.intermediates.map(({ der }) => der),
        { roots: ['AAAA'], host: HOST },
        NOW,
        AT_NOW
      )
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'certificate-encoding' })
  })
  test('a leaf without the endpoint host is leaf-site-host', async () => {
    const nodes = chain()
    expect(
      await verifyChainWithTrust(
        nodes.leaf.der,
        nodes.intermediates.map(({ der }) => der),
        { roots: [b64(nodes.root)], host: 'ff-cdn.datadoghq.com' },
        NOW,
        AT_NOW
      )
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'leaf-site-host' })
  })
})

describe('feature-flags-v1 algorithm rules', () => {
  const root = forge(templates.root, 'self', [caBasic(2)], [], 40 * 24 * 3600)
  const upper = forge(templates.upper, root, [caBasic(1)], [], 30 * 24 * 3600)
  const lower = forge(templates.lower, upper, [caBasic(0)], [], 20 * 24 * 3600)
  const leaf = forge(templates.leaf, lower, [eku(CODE_SIGNING)], [], LEAF_LIFETIME)
  const roles = {
    leaf: { node: leaf, issuer: lower.privateKey },
    intermediate: { node: lower, issuer: upper.privateKey },
    anchor: { node: root, issuer: root.privateKey },
  } as const
  type Role = keyof typeof roles
  const ECDSA_SHA256 = '1.2.840.10045.4.3.2'
  const P256_OID_DER = new Uint8Array([6, 8, 42, 134, 72, 206, 61, 3, 1, 7]).buffer
  const algorithm = (oid: string, parameters?: ArrayBuffer) =>
    new AlgorithmIdentifier({ algorithm: oid, ...(parameters && { parameters }) })
  const spkiOf = (key: KeyObject) => new Uint8Array(key.export({ format: 'der', type: 'spki' }))
  interface Change {
    serial?: Uint8Array
    spki?: Uint8Array
    tbsAlgorithm?: AlgorithmIdentifier
    outerAlgorithm?: AlgorithmIdentifier
    hash?: string
  }
  /** Re-sign the certificate of `role` with one change. The issuer key signs, so only the changed rule fails. */
  function vary(role: Role, change: Change = {}): Uint8Array {
    const { node, issuer } = roles[role]
    const certificate = AsnConvert.parse(Buffer.from(node.der), Certificate)
    const tbs = certificate.tbsCertificate
    if (change.serial) tbs.serialNumber = new Uint8Array(change.serial).buffer
    if (change.spki) tbs.subjectPublicKeyInfo = AsnConvert.parse(Buffer.from(change.spki), SubjectPublicKeyInfo)
    if (change.tbsAlgorithm) tbs.signature = change.tbsAlgorithm
    const tbsDer = Buffer.from(AsnConvert.serialize(tbs))
    const forged = new Certificate({
      tbsCertificate: tbs,
      signatureAlgorithm: change.outerAlgorithm ?? change.tbsAlgorithm ?? certificate.signatureAlgorithm,
      signatureValue: new Uint8Array(sign(change.hash ?? 'sha256', tbsDer, issuer)).buffer,
    })
    return new Uint8Array(AsnConvert.serialize(forged))
  }
  function compressedP256(): Uint8Array {
    const point = new Uint8Array(
      generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'der', type: 'spki' })
    ).slice(-65)
    const compressed = new Uint8Array(33)
    compressed[0] = point[64] % 2 === 0 ? 2 : 3
    compressed.set(point.subarray(1, 33), 1)
    return new Uint8Array(
      AsnConvert.serialize(
        new SubjectPublicKeyInfo({
          algorithm: algorithm('1.2.840.10045.2.1', P256_OID_DER),
          subjectPublicKey: compressed.buffer,
        })
      )
    )
  }

  test.each(Object.keys(roles) as Role[])('the re-signed %s without a change is accepted', (role) => {
    expect(() => parseCertificate(vary(role), role)).not.toThrow()
  })

  const signatureCases: Array<[string, Change]> = [
    ['ecdsa-with-SHA384', { tbsAlgorithm: algorithm('1.2.840.10045.4.3.3'), hash: 'sha384' }],
    ['ecdsa-with-SHA512', { tbsAlgorithm: algorithm('1.2.840.10045.4.3.4'), hash: 'sha512' }],
    [
      'ecdsa-with-SHA256 with NULL parameters',
      { tbsAlgorithm: algorithm(ECDSA_SHA256, new Uint8Array([5, 0]).buffer) },
    ],
    ['sha256WithRSAEncryption', { tbsAlgorithm: algorithm('1.2.840.113549.1.1.11', new Uint8Array([5, 0]).buffer) }],
    ['Ed25519', { tbsAlgorithm: algorithm('1.3.101.112') }],
    [
      'an outer algorithm that differs from the TBS algorithm (SHA-384 outside)',
      { outerAlgorithm: algorithm('1.2.840.10045.4.3.3'), hash: 'sha384' },
    ],
    [
      'a TBS algorithm that differs from the outer algorithm (SHA-384 inside)',
      { tbsAlgorithm: algorithm('1.2.840.10045.4.3.3'), outerAlgorithm: algorithm(ECDSA_SHA256) },
    ],
  ]
  describe.each(Object.keys(roles) as Role[])('%s', (role) => {
    test.each(signatureCases)('signature algorithm %s is rejected', (_name, change) => {
      expect(() => parseCertificate(vary(role, change), role)).toThrow(new ChainError('certificate-encoding'))
    })
    test.each([
      ['P-384', () => spkiOf(generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey)],
      ['secp256k1', () => spkiOf(generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey)],
      ['Ed25519', () => spkiOf(generateKeyPairSync('ed25519').publicKey)],
      ['RSA 2048', () => spkiOf(generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey)],
      ['a compressed P-256 point', compressedP256],
      [
        'id-ecPublicKey without the curve parameter',
        () => {
          const info = AsnConvert.parse(
            Buffer.from(spkiOf(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey)),
            SubjectPublicKeyInfo
          )
          info.algorithm = algorithm('1.2.840.10045.2.1')
          return new Uint8Array(AsnConvert.serialize(info))
        },
      ],
    ])('a %s key is rejected', (_name, spki) => {
      expect(() => parseCertificate(vary(role, { spki: spki() }), role)).toThrow(new ChainError('certificate-encoding'))
    })
    test('a serial of 21 octets is certificate-serial', () => {
      const serial = new Uint8Array([0, ...new Uint8Array(20).fill(0x80)])
      expect(() => parseCertificate(vary(role, { serial }), role)).not.toThrow()
      expect(validSerial(decodeCertificate(vary(role, { serial }), role === 'anchor'))).toBe(false)
    })
    // libdd-rc accepts a zero serial, a negative serial and a redundant leading octet.
    test.each([
      ['zero', new Uint8Array([0])],
      ['negative', new Uint8Array([0x80])],
      ['non-minimal', new Uint8Array([0, 1])],
      ['20-octet', new Uint8Array(20).fill(0x7f)],
    ])('a %s serial is accepted', (_name, serial) => {
      expect(validSerial(parseCertificate(vary(role, { serial }), role))).toBe(true)
    })
  })

  /** A P-256 SPKI whose point is not on the curve: the DER is valid, and WebCrypto rejects the key. */
  function offCurveSpki(): Uint8Array {
    const spki = spkiOf(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey)
    spki[spki.length - 1] ^= 1
    return spki
  }
  // The intermediate key verifies the leaf link, so an off-curve intermediate point fails that link.
  test.each([
    [
      'leaf',
      'certificate-encoding',
      (): [Uint8Array, Uint8Array[]] => [vary('leaf', { spki: offCurveSpki() }), [lower.der, upper.der]],
    ],
    [
      'intermediate',
      'chain-link',
      (): [Uint8Array, Uint8Array[]] => [leaf.der, [vary('intermediate', { spki: offCurveSpki() }), upper.der]],
    ],
  ] as const)(
    'a validly signed %s with an off-curve P-256 point is %s, not a WebCrypto error',
    async (_role, rule, parts) => {
      const [leafDer, intermediateDers] = parts()
      expect(() => parseCertificate(leafDer, 'leaf')).not.toThrow()
      expect(
        await verifyChainWithTrust(leafDer, intermediateDers, { roots: [b64(root)], host: HOST }, NOW, AT_NOW)
      ).toEqual({
        ok: false,
        reason: 'invalid-certificate',
        rule,
      })
    }
  )
})

describe('endpoint table', () => {
  // The Remote Config root R1: the same certificate as r1.crt of libdd-rc rc-x509-roots.
  const STAGING_ROOT_SHA256 = 'dd6943ca4f8395eb7ea2cccae04cab3274db9b4b5808d66ad89665ea2a04c681'
  test('the staging root is the Remote Config root Attestation Root R1, with its own SKI as AKI', () => {
    const der = Buffer.from(root.certificateDerBase64, 'base64')
    expect(createHash('sha256').update(der).digest('hex')).toBe(STAGING_ROOT_SHA256)
    expect(root.sha256).toBe(STAGING_ROOT_SHA256)
    const certificate = new X509Certificate(der)
    expect(certificate.subject).toBe('CN=Attestation Root R1\nO=Datadog Inc.\nOU=Remote Config')
    expect(certificate.issuer).toBe(certificate.subject)
    expect(certificate.ca).toBe(true)
    expect(certificate.verify(certificate.publicKey)).toBe(true)
    const anchor = parseCertificate(decodeBase64(root.certificateDerBase64, 4096), 'anchor')
    expect(Buffer.from(anchor.ski).toString('hex')).toBe(root.subjectKeyIdentifier)
    // Self-signed: the AKI is its own SKI.
    expect(Buffer.from(anchor.aki).toString('hex')).toBe(root.subjectKeyIdentifier)
  })
  test('the us1 staging chain (leaf, A1, S1) verifies under the staging root, inside the leaf validity', async () => {
    const at = (iso: string) => Date.parse(iso) / 1000
    for (const [now, expected] of [
      [at('2026-12-08T00:00:00Z'), { ok: true }],
      [at('2027-03-07T16:18:11Z'), { ok: true }],
      [at('2027-03-07T16:18:12Z'), { ok: true }],
      [at('2027-03-07T16:18:13Z'), { ok: false, reason: 'expired-proof', rule: 'certificate-time' }],
    ] as const) {
      expect(
        await verifyChain(
          bytes(stagingUs1.leaf_b64),
          stagingUs1.intermediates_b64.map(bytes),
          new URL('https://preview.ff-cdn.datad0g.com/precompute-assignments'),
          now,
          { created: now, expires: now }
        )
      ).toMatchObject(expected)
    }
  })
  test.each([
    ['ap1', prodAp1, 'https://preview.ff-cdn.ap1.datadoghq.com', '2027-03-07T17:20:27Z'],
    ['us1', prodUs1, 'https://preview.ff-cdn.datadoghq.com', '2027-03-08T13:12:42Z'],
    ['us3', prodUs3, 'https://preview.ff-cdn.us3.datadoghq.com', '2027-03-07T22:29:29Z'],
    ['us5', prodUs5, 'https://preview.ff-cdn.us5.datadoghq.com', '2027-03-08T13:10:21Z'],
    ['eu1', prodEu1, 'https://preview.ff-cdn.datadoghq.eu', '2027-03-08T13:09:01Z'],
    ['uk1', prodUk1, 'https://preview.ff-cdn.uk1.datadoghq.com', '2027-03-08T13:04:06Z'],
    ['ap2', prodAp2, 'https://preview.ff-cdn.ap2.datadoghq.com', '2027-03-07T16:59:08Z'],
  ] as const)(
    'the %s production chain (leaf, A1, S1) verifies for its endpoint only, inside the leaf validity',
    async (_dc, chain, origin, notAfter) => {
      const at = (iso: string) => Date.parse(iso) / 1000
      const verifyAt = (endpoint: string, now: number) =>
        verifyChain(bytes(chain.leaf_b64), chain.intermediates_b64.map(bytes), new URL(endpoint), now, {
          created: now,
          expires: now,
        })
      const endpoint = `${origin}/precompute-assignments`
      expect(await verifyAt(endpoint, at('2026-12-09T00:00:00Z'))).toMatchObject({ ok: true })
      expect(await verifyAt(endpoint, at(notAfter))).toMatchObject({ ok: true })
      expect(await verifyAt(endpoint, at(notAfter) + 1)).toMatchObject({
        ok: false,
        reason: 'expired-proof',
        rule: 'certificate-time',
      })
      // The A1 name constraints and the leaf SAN bind the chain to its DC: it does not verify for staging.
      expect(
        await verifyAt('https://preview.ff-cdn.datad0g.com/precompute-assignments', at('2026-12-09T00:00:00Z'))
      ).toMatchObject({ ok: false })
    }
  )
  test('each signing endpoint has the one root and its own host; no other endpoint has trust', () => {
    for (const [origin, host] of [
      ['https://compute.ff-cdn.datad0g.com', 'ff-cdn.datad0g.com'],
      ['https://preview.ff-cdn.datad0g.com', 'ff-cdn.datad0g.com'],
      ['https://compute.ff-cdn.ap1.datadoghq.com', 'ff-cdn.ap1.datadoghq.com'],
      ['https://preview.ff-cdn.ap1.datadoghq.com', 'ff-cdn.ap1.datadoghq.com'],
      ['https://compute.ff-cdn.datadoghq.com', 'ff-cdn.datadoghq.com'],
      ['https://preview.ff-cdn.datadoghq.com', 'ff-cdn.datadoghq.com'],
      ['https://compute.ff-cdn.us3.datadoghq.com', 'ff-cdn.us3.datadoghq.com'],
      ['https://preview.ff-cdn.us3.datadoghq.com', 'ff-cdn.us3.datadoghq.com'],
      ['https://compute.ff-cdn.us5.datadoghq.com', 'ff-cdn.us5.datadoghq.com'],
      ['https://preview.ff-cdn.us5.datadoghq.com', 'ff-cdn.us5.datadoghq.com'],
      ['https://compute.ff-cdn.datadoghq.eu', 'ff-cdn.datadoghq.eu'],
      ['https://preview.ff-cdn.datadoghq.eu', 'ff-cdn.datadoghq.eu'],
      ['https://compute.ff-cdn.uk1.datadoghq.com', 'ff-cdn.uk1.datadoghq.com'],
      ['https://preview.ff-cdn.uk1.datadoghq.com', 'ff-cdn.uk1.datadoghq.com'],
      ['https://compute.ff-cdn.ap2.datadoghq.com', 'ff-cdn.ap2.datadoghq.com'],
      ['https://preview.ff-cdn.ap2.datadoghq.com', 'ff-cdn.ap2.datadoghq.com'],
    ])
      expect(chainTrustForEndpoint(new URL(`${origin}/precompute-assignments`))).toEqual({
        roots: [R1_ROOT],
        host,
      })
    for (const url of [
      'http://preview.ff-cdn.datad0g.com/precompute-assignments',
      'https://preview.ff-cdn.datad0g.com:8443/precompute-assignments',
      'https://user:password@preview.ff-cdn.datad0g.com/precompute-assignments',
      'https://proxy.test/assign',
    ])
      expect(chainTrustForEndpoint(new URL(url))).toBeUndefined()
  })
  test('the corpus test roots are not bundled', () => {
    expect(root.certificateDerBase64).not.toBe(base.root_b64)
  })
  test('the R1 root name carries the SHA-256 prefix of root.json, and names that certificate', () => {
    const der = Buffer.from(root.certificateDerBase64, 'base64')
    expect(R1_ROOT).toBe(`remote-config-r1-${createHash('sha256').update(der).digest('hex').slice(0, 16)}`)
    expect(bundledRoot(R1_ROOT)).toEqual(bundledRoot(root.certificateDerBase64))
  })
  test('verifyChain uses the endpoint table: a test chain does not verify for the staging endpoint', async () => {
    const leafDer = bytes(base.leaf_b64)
    const intermediateDers = base.intermediates_b64.map(bytes)
    expect(
      await verifyChain(
        leafDer,
        intermediateDers,
        new URL('https://preview.ff-cdn.datad0g.com/precompute-assignments'),
        NOW,
        AT_NOW
      )
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'key-identifier' })
    expect(await verifyChain(leafDer, intermediateDers, new URL('https://proxy.test/assign'), NOW, AT_NOW)).toEqual({
      ok: false,
      reason: 'unsupported-site',
      rule: 'unsupported-site',
    })
  })
  test('a known endpoint without a root that decodes is missing-anchor', async () => {
    expect(
      await verifyChainWithTrust(
        bytes(base.leaf_b64),
        base.intermediates_b64.map(bytes),
        { roots: ['not base64'], host: HOST },
        NOW,
        AT_NOW
      )
    ).toEqual({ ok: false, reason: 'missing-anchor', rule: 'missing-anchor' })
  })
  test('without WebCrypto the result is unavailable-crypto', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined })
    try {
      expect(
        await verifyChainWithTrust(
          bytes(base.leaf_b64),
          base.intermediates_b64.map(bytes),
          { roots: [], host: HOST },
          NOW,
          AT_NOW
        )
      ).toEqual({
        ok: false,
        reason: 'unavailable-crypto',
        rule: 'unavailable-crypto',
      })
    } finally {
      Object.defineProperty(globalThis, 'crypto', descriptor)
    }
  })
})

const ENCODING_REJECT = { ok: false, reason: 'invalid-certificate', rule: 'certificate-encoding' }
/** Re-sign `node` with `issuer` after `edit` changes its TBS. */
function resign(node: Node, issuer: KeyObject, edit: (tbs: Certificate['tbsCertificate']) => void): Node {
  const certificate = AsnConvert.parse(Buffer.from(node.der), Certificate)
  edit(certificate.tbsCertificate)
  const tbsDer = Buffer.from(AsnConvert.serialize(certificate.tbsCertificate))
  const der = new Uint8Array(
    AsnConvert.serialize(
      new Certificate({
        tbsCertificate: certificate.tbsCertificate,
        signatureAlgorithm: certificate.signatureAlgorithm,
        signatureValue: new Uint8Array(sign('sha256', tbsDer, issuer)).buffer,
      })
    )
  )
  return { ...node, certificate: AsnConvert.parse(der, Certificate), der }
}

describe('errors that are not chain rule failures', () => {
  afterEach(() => jest.restoreAllMocks())
  test('a WebCrypto bug in a chain link propagates', async () => {
    const nodes = chain()
    jest.spyOn(crypto.subtle, 'verify').mockRejectedValueOnce(new TypeError('bug'))
    await expect(verifyNodes(nodes)).rejects.toThrow(TypeError)
  })
  test('a WebCrypto bug in the root loop propagates', async () => {
    const nodes = chain()
    jest.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new TypeError('bug'))
    await expect(verifyNodes(nodes)).rejects.toThrow(TypeError)
  })
})

describe('boundaries', () => {
  // libdd-rc does not nest the validity periods: each certificate must contain the time and the proof window.
  test('a leaf that outlives its issuer is accepted: a 72 h leaf under a 24 h intermediate[0]', async () => {
    const build = (leafLifetime: number) =>
      verify({}, (nodes) => {
        nodes.intermediates[0] = forge(templates.lower, nodes.intermediates[1], [caBasic(0)], [], 24 * 3600)
        nodes.leaf = forge(templates.leaf, nodes.intermediates[0], [eku(CODE_SIGNING)], [], leafLifetime)
      })
    expect(await build(LEAF_LIFETIME)).toMatchObject({ ok: true })
    expect(await build(22 * 3600)).toMatchObject({ ok: true })
  })
  test('a proof window that expires exactly at the leaf notAfter is accepted', async () => {
    const nodes = chain()
    expect(
      await verifyChainWithTrust(
        nodes.leaf.der,
        nodes.intermediates.map(({ der }) => der),
        { roots: [b64(nodes.root)], host: HOST },
        NOW,
        { created: NOW, expires: NOW + LEAF_LIFETIME }
      )
    ).toMatchObject({ ok: true })
  })
  test.each(['leaf', 'intermediate'])('a %s of exactly 4096 bytes passes the size limit', async (role) => {
    const nodes = chain()
    const large = new Uint8Array(4096)
    const leaf = role === 'leaf' ? large : nodes.leaf.der
    const intermediates = role === 'leaf' ? nodes.intermediates.map(({ der }) => der) : [large]
    expect(
      await verifyChainWithTrust(leaf, intermediates, { roots: [b64(nodes.root)], host: HOST }, NOW, AT_NOW)
    ).toEqual(ENCODING_REJECT)
  })
})

describe('encoding', () => {
  test('an intermediate basicConstraints with an explicit cA FALSE (30 06 01 01 00 02 01 00) is rejected', () =>
    rejects(
      { intermediates: [[rawExtension('2.5.29.19', '3006010100020100')], [caBasic(1)]] },
      'intermediate-basic-constraints'
    ))
  test.each([0, 1])('a leaf with X.509 version index %i is rejected', async (version) => {
    const resigned = await verify({}, (nodes) => {
      nodes.leaf = resign(nodes.leaf, nodes.intermediates[0].privateKey, () => {})
    })
    expect(resigned).toMatchObject({ ok: true })
    expect(
      await verify({}, (nodes) => {
        nodes.leaf = resign(nodes.leaf, nodes.intermediates[0].privateKey, (tbs) => {
          tbs.version = version
        })
      })
    ).toEqual(ENCODING_REJECT)
  })
  test('a leaf with an issuerUniqueID is rejected', async () => {
    expect(
      await verify({}, (nodes) => {
        nodes.leaf = resign(nodes.leaf, nodes.intermediates[0].privateKey, (tbs) => {
          tbs.issuerUniqueID = new Uint8Array([0, 1]).buffer
        })
      })
    ).toEqual(ENCODING_REJECT)
  })
})

describe('endpoint table: schemes, credentials and host forms', () => {
  test.each([
    'blob:https://preview.ff-cdn.datad0g.com/0b7e0a9c-0000-0000-0000-000000000000',
    'https://user@preview.ff-cdn.datad0g.com/precompute-assignments',
    'https://:password@preview.ff-cdn.datad0g.com/precompute-assignments',
    'https://preview.ff-cdn.datad0g.com./precompute-assignments',
  ])('%s has no trust', (url) => expect(chainTrustForEndpoint(new URL(url))).toBeUndefined())
  test.each(['https://preview.ff-cdn.datad0g.com:443/x', 'https://PREVIEW.FF-CDN.DATAD0G.COM/'])(
    '%s is the staging endpoint',
    (url) => expect(chainTrustForEndpoint(new URL(url))?.host).toBe('ff-cdn.datad0g.com')
  )
})

describe('CA SAN', () => {
  // The SAN of an intermediate and of the pinned root has no rule, except its value type: a SEQUENCE, as webpki
  // and x509-parser read it.
  const dnsSan = (critical: boolean) =>
    new Extension({
      extnID: '2.5.29.17',
      critical,
      extnValue: new OctetString(Buffer.from(`3014${'8212'}${Buffer.from(HOST).toString('hex')}`, 'hex')),
    })
  test.each([false, true])('a well-formed SAN on intermediate[0] (critical %s) is accepted', (critical) =>
    accepts({ intermediates: [[caBasic(0), dnsSan(critical)], [caBasic(1)]] })
  )
  test('a critical NULL SAN on intermediate[1] is certificate-encoding', () =>
    rejects({ intermediates: [[caBasic(0)], [caBasic(1), rawExtension('2.5.29.17', '0500')]] }, 'certificate-encoding'))
  test('a critical NULL SAN on the root is certificate-encoding', () =>
    rejects({ root: [caBasic(2), rawExtension('2.5.29.17', '0500')] }, 'certificate-encoding'))
})

describe('leaf SAN names', () => {
  const san = (...names: string[]) => {
    const tlv = (tag: number, body: Buffer) =>
      Buffer.concat([
        Buffer.from([
          tag,
          ...(body.length < 128 ? [] : body.length < 256 ? [0x81] : [0x82, body.length >> 8]),
          body.length & 255,
        ]),
        body,
      ])
    return new Extension({
      extnID: '2.5.29.17',
      critical: false,
      extnValue: new OctetString(tlv(0x30, Buffer.concat(names.map((name) => tlv(0x82, Buffer.from(name)))))),
    })
  }
  // PROFILE.md "DNS names": as webpki reads them, with `_` and a leading `*` label.
  const label60 = 'a'.repeat(60)
  const label63 = 'a'.repeat(63)
  test.each([
    `.${HOST}`,
    `a..${HOST}`,
    `a.${HOST}.`,
    `-x.${HOST}`,
    `x-.${HOST}`,
    `${'a'.repeat(64)}.${HOST}`,
    `${[label60, label60, label60, label60].join('.')}.${HOST}`,
    `${[label63, label63, label63, 'a'.repeat(43)].join('.')}.${HOST}`,
    `*.*.${HOST}`,
    `a*.${HOST}`,
    `a b.${HOST}`,
    `\u00e9.${HOST}`,
  ])('a SAN entry %s is rejected', (name) => rejects({ leaf: [eku(CODE_SIGNING), san(HOST, name)] }, 'leaf-san'))
  test.each([
    `1.${HOST}`,
    `A-B.${HOST}`,
    `${label63}.${HOST}`,
    `${[label63, label63, label63, 'a'.repeat(42)].join('.')}.${HOST}`,
    `a_b.${HOST}`,
    `*.${HOST}`,
  ])('a SAN entry %s is accepted', (name) => accepts({ leaf: [eku(CODE_SIGNING), san(HOST, name)] }))
  test('a SAN with the host and a second valid name is accepted', () =>
    accepts({ leaf: [eku(CODE_SIGNING), san(HOST, `api.${HOST}`)] }))
})

/** Re-sign the leaf after replacing one hex sequence of its TBS DER (same length, so no TLV length changes). */
function patchLeaf(nodes: Nodes, from: string, to: string): void {
  const certificate = AsnConvert.parse(Buffer.from(nodes.leaf.der), Certificate)
  const tbsHex = Buffer.from(certificate.tbsCertificateRaw!).toString('hex')
  expect(tbsHex.split(from).length - 1).toBe(1)
  const tbsDer = Buffer.from(tbsHex.replace(from, to), 'hex')
  const signature = sign('sha256', tbsDer, nodes.intermediates[0].privateKey)
  const outer = (tag: number, body: Buffer) => {
    const n = body.length
    const length = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255]
    return Buffer.concat([Buffer.from([tag, ...length]), body])
  }
  const algorithm = Buffer.from(AsnConvert.serialize(certificate.signatureAlgorithm))
  const bitString = outer(3, Buffer.concat([Buffer.from([0]), signature]))
  nodes.leaf = { ...nodes.leaf, der: new Uint8Array(outer(0x30, Buffer.concat([tbsDer, algorithm, bitString]))) }
}

describe('strict DER', () => {
  test('the unpatched control re-encoding verifies', async () => {
    expect(await verify({}, (nodes) => patchLeaf(nodes, '0603551d0f', '0603551d0f'))).toMatchObject({ ok: true })
  })
  // Each patch is valid BER. The strict DER reader rejects it, and so does the schema round trip.
  test.each([
    // keyUsage critical TRUE encoded as 01 instead of ff
    ['a BOOLEAN that is not 00 or ff', '0603551d0f0101ff', '0603551d0f010101'],
    // keyUsage digitalSignature with a set padding bit (07 81 instead of 07 80)
    ['a BIT STRING with non-zero padding', '0403020780', '0403020781'],
    // the keyUsage extnValue as a constructed OCTET STRING (24 instead of 04)
    ['a constructed universal type', '0101ff040403020780', '0101ff240403020780'],
  ])('%s is rejected', async (_, from, to) => {
    expect(await verify({}, (nodes) => patchLeaf(nodes, from, to))).toEqual(ENCODING_REJECT)
  })
})

describe('each layer on its own', () => {
  // As in webpki, a name RDN SET can be in any order.
  const subject = (...names: [string, string][]) =>
    new Name([
      new RelativeDistinguishedName(
        names.map(
          ([type, value]) => new AttributeTypeAndValue({ type, value: new AttributeValue({ utf8String: value }) })
        )
      ),
    ])
  const COMMON_NAME = '2.5.4.3'
  const ORGANIZATION = '2.5.4.10'
  test.each([
    ['in DER order is accepted', [ORGANIZATION, 'x'], [COMMON_NAME, 'response signing leaf'], { ok: true }],
    ['out of DER order is accepted', [COMMON_NAME, 'response signing leaf'], [ORGANIZATION, 'x'], { ok: true }],
  ] as const)('a leaf subject RDN SET %s', async (_name, first, second, expected) => {
    expect(
      await verify({}, (nodes) => {
        nodes.leaf = resign(nodes.leaf, nodes.intermediates[0].privateKey, (tbs) => {
          tbs.subject = subject([...first], [...second])
        })
      })
    ).toMatchObject(expected)
  })
  // As in webpki, an encoded critical FALSE is accepted, although DER leaves out a default value.
  test('an explicit default critical FALSE on the leaf SKI extension is accepted', async () => {
    expect(
      await verify({}, (nodes) => {
        const ski = Buffer.from(nodes.leaf.ski).toString('hex')
        // 04 16 04 14 <20-byte SKI> becomes 01 01 00 04 13 04 11 <17-byte SKI>: same length, valid DER, not canonical.
        patchLeaf(nodes, `0603551d0e04160414${ski}`, `0603551d0e01010004130411${ski.slice(0, 34)}`)
      })
    ).toMatchObject({ ok: true })
  })
})

describe('browser codes and the reference order', () => {
  const corpusChain = () => [bytes(base.leaf_b64), base.intermediates_b64.map(bytes)] as const
  test('an unknown endpoint is unsupported-site before chain-count', async () => {
    expect(await verifyChain(bytes(base.leaf_b64), [], new URL('https://proxy.test/assign'), NOW, AT_NOW)).toEqual({
      ok: false,
      reason: 'unsupported-site',
      rule: 'unsupported-site',
    })
  })
  test('in an insecure context (crypto without subtle) the result is unavailable-crypto', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: () => undefined } })
    try {
      const [leaf, intermediates] = corpusChain()
      expect(
        await verifyChainWithTrust(leaf, intermediates, { roots: [base.root_b64], host: HOST }, NOW, AT_NOW)
      ).toEqual({ ok: false, reason: 'unavailable-crypto', rule: 'unavailable-crypto' })
    } finally {
      Object.defineProperty(globalThis, 'crypto', descriptor)
    }
  })
  test('with several roots, the path ends at the root that the chain reaches, in either order', async () => {
    const nodes = chain({ rootRemove: ['2.5.29.35'] })
    const other = b64(chain().root)
    for (const roots of [
      [other, b64(nodes.root)],
      [b64(nodes.root), other],
    ]) {
      expect(
        await verifyChainWithTrust(
          nodes.leaf.der,
          nodes.intermediates.map(({ der }) => der),
          { roots, host: HOST },
          NOW,
          AT_NOW
        )
      ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'key-identifier' })
    }
  })
})

describe('an extension value that the schema cannot re-encode', () => {
  const plainExtension = (id: string, hex: string) =>
    new Extension({ extnID: id, critical: false, extnValue: new OctetString(Buffer.from(hex, 'hex')) })
  /** A minimal DER length, below 256. */
  const derLength = (length: number) =>
    length < 128 ? length.toString(16).padStart(2, '0') : `81${length.toString(16).padStart(2, '0')}`
  const tlv = (tag: string, hex: string) => `${tag}${derLength(hex.length / 2)}${hex}`
  test('an AKI with a 7-byte iPAddress authorityCertIssuer is key-identifier, not a thrown error', () =>
    rejects(
      {
        leaf: [
          eku(CODE_SIGNING),
          plainExtension('2.5.29.35', tlv('30', tlv('80', '42'.repeat(20)) + tlv('a1', tlv('87', '01020304050607')))),
        ],
      },
      'key-identifier'
    ))
})

describe('names and DER bounds of the reference reader (ci/response_signing_certificates.py)', () => {
  test('a leaf subject with an empty RDN is certificate-encoding', async () => {
    expect(
      await verify({}, (nodes) => {
        const { tbsCertificate, signatureAlgorithm, signatureValue } = nodes.leaf.certificate
        tbsCertificate.subject = new Name([...tbsCertificate.subject, new RelativeDistinguishedName([])])
        nodes.leaf.der = new Uint8Array(
          AsnConvert.serialize(new Certificate({ tbsCertificate, signatureAlgorithm, signatureValue }))
        )
      })
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'certificate-encoding' })
  })
  /** `count` SEQUENCEs, each inside the previous: the innermost is at depth `count - 1`. */
  const nested = (count: number) => {
    let hex = '3000'
    for (let level = 1; level < count; level++) hex = `30${(hex.length / 2).toString(16).padStart(2, '0')}${hex}`
    return hex
  }
  /** A SEQUENCE of `count` NULLs: `count + 1` nodes. */
  const sequenceOfNulls = (count: number) => {
    const content = '0500'.repeat(count)
    return `3082${(content.length / 2).toString(16).padStart(4, '0')}${content}`
  }
  const tlvHex = (tag: string, hex: string) => {
    const size = hex.length / 2
    const length =
      size < 128
        ? size.toString(16).padStart(2, '0')
        : size < 256
          ? `81${size.toString(16)}`
          : `82${size.toString(16).padStart(4, '0')}`
    return `${tag}${length}${hex}`
  }
  /**
   * A leaf SAN with the host and an otherName that holds `hex`. The reader counts the SAN SEQUENCE, the dNSName and the
   * otherName: `hex` starts at depth 2, and has 509 nodes at most.
   */
  const sanWith = (hex: string) =>
    new Extension({
      extnID: '2.5.29.17',
      critical: false,
      extnValue: new OctetString(
        Buffer.from(tlvHex('30', tlvHex('82', Buffer.from(HOST).toString('hex')) + tlvHex('a0', hex)), 'hex')
      ),
    })
  test('a leaf SAN value nested to depth 24 is accepted', () =>
    accepts({ leaf: [eku(CODE_SIGNING), sanWith(nested(23))] }))
  test('a leaf SAN value nested to depth 25 is certificate-encoding', () =>
    rejects({ leaf: [eku(CODE_SIGNING), sanWith(nested(24))] }, 'certificate-encoding'))
  test('a leaf SAN value of 512 nodes is accepted', () =>
    accepts({ leaf: [eku(CODE_SIGNING), sanWith(sequenceOfNulls(508))] }))
  test('a leaf SAN value of 513 nodes is certificate-encoding', () =>
    rejects({ leaf: [eku(CODE_SIGNING), sanWith(sequenceOfNulls(509))] }, 'certificate-encoding'))
  // libdd-rc does not read the value of an extension that it does not know: any bytes are accepted there.
  test('a noncritical private extension value of 513 nodes is accepted', () =>
    accepts({
      leaf: [
        eku(CODE_SIGNING),
        new Extension({
          extnID: '1.3.6.1.4.1.99999.2',
          critical: false,
          extnValue: new OctetString(Buffer.from(sequenceOfNulls(512), 'hex')),
        }),
      ],
    }))
})

describe('a noncritical private extension value is not read (PROFILE.md "Chain and certificate rules")', () => {
  const privateValue = (hex: string) =>
    new Extension({
      extnID: '1.3.6.1.4.1.99999.3',
      critical: false,
      extnValue: new OctetString(Buffer.from(hex, 'hex')),
    })
  test('a minimal value is accepted', () => accepts({ leaf: [eku(CODE_SIGNING), privateValue('30020500')] }))
  test.each([
    ['a long-form length below 128 (30 81 02)', '3081020500'],
    ['a long-form length with a leading zero octet (30 82 00 80)', `30820080${'0500'.repeat(64)}`],
    ['a high-tag-number form (1f 01 00)', '30031f0100'],
  ])('%s is accepted', (_name, hex) => accepts({ leaf: [eku(CODE_SIGNING), privateValue(hex)] }))
})

describe('check order (PROFILE.md Check order 2.4, 6 and 7)', () => {
  const BEFORE_EVERY_NOT_BEFORE = NOW - 7200
  test('leaf-lifetime is checked before certificate-time', async () => {
    // The CAs live 200 days, so the 121-day leaf stays inside their validity.
    const long = 200 * 86_400
    const root = forge(templates.root, 'self', [caBasic(2)], [], long)
    const upper = forge(templates.upper, root, [caBasic(1)], [], long)
    const lower = forge(templates.lower, upper, [caBasic(0)], [], long)
    const leaf = forge(templates.leaf, lower, [eku(CODE_SIGNING)], [], 121 * 86_400)
    expect(await verifyNodes({ root, intermediates: [lower, upper], leaf }, BEFORE_EVERY_NOT_BEFORE)).toEqual({
      ok: false,
      reason: 'invalid-certificate',
      rule: 'leaf-lifetime',
    })
  })
  test('certificate-time is checked before certificate-serial', async () => {
    const nodes = chain()
    nodes.leaf = resign(nodes.leaf, nodes.intermediates[0].privateKey, (tbs) => {
      tbs.serialNumber = new Uint8Array(21).fill(1).buffer
    })
    expect(await verifyNodes(nodes)).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'certificate-serial' })
    expect(await verifyNodes(nodes, BEFORE_EVERY_NOT_BEFORE)).toEqual({
      ok: false,
      reason: 'expired-proof',
      rule: 'certificate-time',
    })
  })
})

// libdd-rc has one set of roots: the path ends at the root whose SKI is the next AKI, and no other root is checked.
describe('several bundled roots', () => {
  const run = (nodes: Nodes, roots: string[], host = HOST) =>
    verifyChainWithTrust(
      nodes.leaf.der,
      nodes.intermediates.map(({ der }) => der),
      { roots, host },
      NOW,
      AT_NOW
    )
  test('a root off the path that fails its own profile is not checked', async () => {
    const nodes = chain()
    const badRoot = forge(templates.root, 'self', [caBasic(2), rawExtension('1.3.6.1.4.1.99999.2', '0500')])
    expect(await run(nodes, [b64(badRoot), b64(nodes.root)])).toMatchObject({
      ok: true,
      anchorKey: pin(nodes.root.der),
    })
  })
  test('a root off the path first does not hide a later failure under the issuing root', async () => {
    const nodes = chain()
    expect(await run(nodes, [b64(chain().root), b64(nodes.root)], 'ff-cdn.datadoghq.com')).toEqual({
      ok: false,
      reason: 'invalid-certificate',
      rule: 'leaf-site-host',
    })
  })
  test('no root on the path is key-identifier', async () => {
    const nodes = chain()
    expect(await run(nodes, [b64(chain().root), b64(chain().root)])).toEqual({
      ok: false,
      reason: 'invalid-certificate',
      rule: 'key-identifier',
    })
  })
})

describe('bundled roots across calls', () => {
  const run = (leaf: Uint8Array, roots: string[]) =>
    verifyChainWithTrust(leaf, base.intermediates_b64.map(bytes), { roots, host: HOST }, NOW, AT_NOW)
  test('a root with bad DER: certificate-encoding for a valid response and certificate-size for an oversized leaf, on each call', async () => {
    for (let call = 0; call < 2; call++) {
      expect(await run(bytes(base.leaf_b64), ['AAAA'])).toEqual({
        ok: false,
        reason: 'invalid-certificate',
        rule: 'certificate-encoding',
      })
      expect(await run(new Uint8Array(4097), ['AAAA'])).toEqual({
        ok: false,
        reason: 'invalid-proof',
        rule: 'certificate-size',
      })
    }
  })
  test('a cached root still verifies its chain on a later call', async () => {
    for (let call = 0; call < 2; call++)
      expect(await run(bytes(base.leaf_b64), [base.root_b64])).toMatchObject({ ok: true })
  })
})
