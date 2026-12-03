/** @jest-environment node */
/**
 * The chain verifier with synthetic chains: each test re-signs the certificates of the ffe-v1 `rc_valid` case with
 * fresh keys and changes one certificate-profile rule. The verifier still parses every certificate from DER.
 */
import { createHash, generateKeyPairSync, type KeyObject, sign, X509Certificate } from 'node:crypto'
import { AsnConvert, OctetString } from '@peculiar/asn1-schema'
import {
  AlgorithmIdentifier,
  AuthorityKeyIdentifier,
  BasicConstraints,
  Certificate,
  ExtendedKeyUsage,
  Extension,
  Extensions,
  KeyIdentifier,
  SubjectKeyIdentifier,
  SubjectPublicKeyInfo,
  Validity,
} from '@peculiar/asn1-x509'
import { ChainError, decodeBase64, parseCertificate } from '../../../../src/transport/responseSigning/chain/certificate'
import { chainTrustForEndpoint } from '../../../../src/transport/responseSigning/chain/endpoints'
import stagingRoot from '../../../../src/transport/responseSigning/chain/staging-root.json'
import { verifyChain, verifyChainWithTrust } from '../../../../src/transport/responseSigning/chain/verifyChain'
import { bytes, loadCases, useNodeWebCrypto } from './corpus'

useNodeWebCrypto()

const base = loadCases('v1-rc-profile.json').find(({ name }) => name === 'rc_valid')!
const NOW = base.now
const HOST = `ff-cdn.${base.site}`
const FFE_EKU = '1.3.6.1.4.1.99999.1.1'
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
/** forge() starts a leaf 1 h before NOW, so this lifetime gives a 72 h leaf, inside the 72 h + 5 min limit. */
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
  // New key identifiers for the fresh key: an SKI, and an AKI that names the issuer SKI (a root has no AKI).
  // `replace` and `remove` can change or drop them.
  const ski = new Uint8Array(
    createHash('sha1')
      .update(spki.subarray(spki.length - 65))
      .digest()
  )
  const identifiers = [skiExtension(ski), ...(issuer === 'self' ? [] : [akiExtension(issuer.ski)])]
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
    now
  )
}
function verify(shape: Shape, mutate?: (nodes: Nodes) => void) {
  const nodes = chain(shape)
  mutate?.(nodes)
  return verifyNodes(nodes)
}
const accepts = async (shape: Shape) => expect(await verify(shape)).toMatchObject({ ok: true })
const rejects = async (shape: Shape) =>
  expect(await verify(shape)).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'chain' })

test('the corpus base chain verifies, and returns the leaf and the root hash', async () => {
  const result = await verifyChainWithTrust(
    bytes(base.leaf_b64),
    base.intermediates_b64.map(bytes),
    { roots: [base.root_b64], host: HOST },
    NOW
  )
  expect(result).toMatchObject({
    ok: true,
    anchorKey: createHash('sha256').update(Buffer.from(base.root_b64, 'base64')).digest('hex'),
  })
  expect(result.ok && result.leaf.names).toContain(HOST)
})

test('the test EKU OIDs have the expected DER', () => {
  expect(Buffer.from(AsnConvert.serialize(new ExtendedKeyUsage([FFE_EKU]))).toString('hex')).toBe(
    '300c060a2b0601040186' + '8d1f0101'
  )
  expect(Buffer.from(AsnConvert.serialize(new ExtendedKeyUsage([ANY_EKU]))).toString('hex')).toBe(
    '3006060455' + '1d2500'
  )
})

describe('limits', () => {
  test.each([0, 4])('%i intermediates is chain-count', async (count) => {
    const nodes = chain()
    const intermediates = Array.from({ length: count }, (_, index) => nodes.intermediates[index % 2].der)
    expect(
      await verifyChainWithTrust(nodes.leaf.der, intermediates, { roots: [b64(nodes.root)], host: HOST }, NOW)
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'chain-count' })
  })
  test('three intermediates are accepted', () =>
    accepts({ root: [caBasic(3)], intermediates: [[caBasic(0)], [caBasic(1)], [caBasic(2)]] }))
  test('a root pathLen below the intermediate count is rejected', () => rejects({ root: [caBasic(1)] }))
  test.each(['leaf', 'intermediate'])('a %s of 4097 bytes is certificate-size', async (role) => {
    const nodes = chain()
    const large = new Uint8Array(4097)
    const leaf = role === 'leaf' ? large : nodes.leaf.der
    const intermediates = role === 'leaf' ? nodes.intermediates.map(({ der }) => der) : [large]
    expect(await verifyChainWithTrust(leaf, intermediates, { roots: [b64(nodes.root)], host: HOST }, NOW)).toEqual({
      ok: false,
      reason: 'invalid-certificate',
      rule: 'certificate-size',
    })
  })
  test('a leaf lifetime of 72 h + 5 min + 1 s is rejected', async () => {
    expect(
      await verify({}, (nodes) => {
        nodes.leaf = forge(templates.leaf, nodes.intermediates[0], [eku(CODE_SIGNING)], [], 3600 * 71 + 301)
      })
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'chain' })
  })
})

describe('time', () => {
  test.each([
    ['before the leaf notBefore', NOW - 3601],
    ['at the leaf notAfter', NOW + LEAF_LIFETIME],
  ])('a time %s is certificate-time', async (_name, now) => {
    expect(await verifyNodes(chain(), now)).toEqual({ ok: false, reason: 'expired-proof', rule: 'certificate-time' })
  })
  test('a time after the root notAfter is certificate-time', async () => {
    const nodes = chain()
    nodes.root = forge(templates.root, 'self', [caBasic(2)], [], 1)
    // Re-issue the chain under the short root; the leaf and intermediates must lie inside its validity.
    expect(await verifyNodes(nodes, NOW + 2)).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'chain' })
    const upper = forge(templates.upper, nodes.root, [caBasic(1)], [], 1)
    const lower = forge(templates.lower, upper, [caBasic(0)], [], 1)
    const leaf = forge(templates.leaf, lower, [eku(CODE_SIGNING)], [], 1)
    expect(await verifyNodes({ root: nodes.root, intermediates: [lower, upper], leaf }, NOW + 1)).toEqual({
      ok: false,
      reason: 'expired-proof',
      rule: 'certificate-time',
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
  test('a child that outlives its issuer is rejected', async () => {
    expect(
      await verify({}, (nodes) => {
        nodes.leaf = forge(templates.leaf, nodes.intermediates[0], [eku(CODE_SIGNING)], [], 11 * 24 * 3600)
      })
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'chain' })
  })
})

describe('certificate profile', () => {
  test('leaf EKU criticality is not checked', () =>
    accepts({ leaf: [ext('2.5.29.37', true, new ExtendedKeyUsage([CODE_SIGNING]))] }))
  // X.690 11.2.2: DER omits every trailing zero bit of a named-bit list.
  test('canonical leaf KeyUsage digitalSignature (03 02 07 80) is accepted', () =>
    accepts({ leaf: [eku(CODE_SIGNING), rawExtension('2.5.29.15', '03020780')] }))
  test('nonminimal leaf KeyUsage digitalSignature (03 03 00 80 00) is rejected', () =>
    rejects({ leaf: [eku(CODE_SIGNING), rawExtension('2.5.29.15', '0303008000')] }))
  test('leaf basicConstraints with an explicit default cA FALSE (30 03 01 01 00) is rejected', () =>
    rejects({ leaf: [eku(CODE_SIGNING), rawExtension('2.5.29.19', '3003010100')] }))
  test('nonminimal root KeyUsage (03 03 01 06 00) is rejected', () =>
    rejects({ root: [caBasic(2), rawExtension('2.5.29.15', '0303010600')] }))
  test('intermediate EKU with codeSigning and FFE is accepted', () =>
    accepts({ intermediates: [[caBasic(0), eku(CODE_SIGNING, FFE_EKU)], [caBasic(1)]] }))
  // webpki checks the EKU of each certificate that has one, and anyExtendedKeyUsage is not a wildcard.
  test.each([
    ['FFE', [FFE_EKU]],
    ['anyExtendedKeyUsage', [ANY_EKU]],
  ])('intermediate EKU %s without codeSigning is rejected', (_name, purposes) =>
    rejects({ intermediates: [[caBasic(0), eku(...purposes)], [caBasic(1)]] })
  )
  test.each([
    ['FFE', [FFE_EKU]],
    ['anyExtendedKeyUsage', [ANY_EKU]],
    ['serverAuth', ['1.3.6.1.5.5.7.3.1']],
  ])('leaf EKU %s without codeSigning is rejected', (_name, purposes) => rejects({ leaf: [eku(...purposes)] }))
  test('a leaf without an EKU is rejected', () => rejects({ leaf: [], leafRemove: ['2.5.29.37'] }))
  test.each([
    ['codeSigning and FFE', [CODE_SIGNING, FFE_EKU]],
    ['codeSigning and serverAuth', [CODE_SIGNING, '1.3.6.1.5.5.7.3.1']],
    ['codeSigning and anyExtendedKeyUsage', [CODE_SIGNING, ANY_EKU]],
  ])('leaf EKU %s is accepted: the leaf EKU contains codeSigning', (_name, purposes) =>
    accepts({ leaf: [eku(...purposes)] })
  )
  // webpki does not check the EKU of a trust anchor, so the anchor keeps the earlier rule.
  test.each([
    ['FFE', [FFE_EKU]],
    ['anyExtendedKeyUsage', [ANY_EKU]],
  ])('root EKU %s is accepted', (_name, purposes) => accepts({ root: [caBasic(2), eku(...purposes)] }))
  test('root EKU of another product only is rejected', () =>
    rejects({ root: [caBasic(2), eku('1.3.6.1.4.1.99999.1.2')] }))
  test('root without pathLen is accepted', () => accepts({ root: [caBasic()] }))
  // webpki reads a pathLenConstraint as one octet.
  test('intermediate pathLen 255 is accepted', () => accepts({ intermediates: [[caBasic(255)], [caBasic(255)]] }))
  test('intermediate pathLen 256 is rejected', () => rejects({ intermediates: [[caBasic(0)], [caBasic(256)]] }))
  test('intermediate[1] pathLen 0 is rejected: pathLen >= index', () =>
    rejects({ intermediates: [[caBasic(0)], [caBasic(0)]] }))
  test('a non-critical intermediate basicConstraints is rejected', () =>
    rejects({ intermediates: [[caBasic(0, false)], [caBasic(1)]] }))
  test('root pathLen 256 is rejected', () => rejects({ root: [caBasic(256)] }))
  // libdd-rc: the leaf and each intermediate have an SKI and an AKI of 16 to 64 bytes; the root has an SKI.
  test('root without AKI is accepted', () => accepts({}))
  test('root without SKI is rejected', () => rejects({ rootRemove: ['2.5.29.14'] }))
  test.each([
    ['leaf SKI', { leafRemove: ['2.5.29.14'] }],
    ['leaf AKI', { leafRemove: ['2.5.29.35'] }],
    ['intermediate SKI', { intermediateRemove: [['2.5.29.14'], []] }],
    ['intermediate AKI', { intermediateRemove: [[], ['2.5.29.35']] }],
  ] as Array<[string, Shape]>)('missing %s is rejected', (_name, shape) => rejects(shape))
  test.each([15, 65])('a leaf SKI of %i bytes is rejected', (size) =>
    rejects({ leaf: [eku(CODE_SIGNING), skiExtension(new Uint8Array(size).fill(0x42))] })
  )
  test.each([16, 64])('a leaf SKI of %i bytes is accepted', (size) =>
    accepts({ leaf: [eku(CODE_SIGNING), skiExtension(new Uint8Array(size).fill(0x42))] })
  )
  test('a leaf AKI that is not the intermediate SKI is rejected', () =>
    rejects({ leaf: [eku(CODE_SIGNING), akiExtension(new Uint8Array(20).fill(0x42))] }))
  test.each([
    ['intermediate', (nodes: Nodes) => nodes.intermediates[0].ski],
    ['root', (nodes: Nodes) => nodes.root.ski],
  ])('a leaf SKI that is the %s SKI is rejected', async (_name, ski) => {
    expect(
      await verify({}, (nodes) => {
        nodes.leaf = forge(
          templates.leaf,
          nodes.intermediates[0],
          [eku(CODE_SIGNING), skiExtension(ski(nodes))],
          [],
          LEAF_LIFETIME
        )
      })
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'chain' })
  })
  test('every link is checked: intermediate[0] not issued by intermediate[1] is rejected', async () => {
    expect(
      await verify({}, (nodes) => {
        // Re-issue intermediate[0] from another chain, keeping intermediate[1].
        const other = chain()
        nodes.intermediates[0] = other.intermediates[0]
        nodes.leaf = forge(templates.leaf, other.intermediates[0], [eku(CODE_SIGNING)], [], LEAF_LIFETIME)
      })
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'chain' })
  })
  test('a chain under another root is rejected', async () => {
    const nodes = chain()
    nodes.root = chain().root
    expect(await verifyNodes(nodes)).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'chain' })
  })
  test('the first root that links is used: an unrelated root first, then the chain root', async () => {
    const nodes = chain()
    const result = await verifyChainWithTrust(
      nodes.leaf.der,
      nodes.intermediates.map(({ der }) => der),
      { roots: [b64(chain().root), 'not base64', b64(nodes.root)], host: HOST },
      NOW
    )
    expect(result).toMatchObject({
      ok: true,
      anchorKey: createHash('sha256').update(nodes.root.der).digest('hex'),
    })
  })
  test('a leaf without the endpoint host is leaf-site-host (reported as chain)', async () => {
    const nodes = chain()
    expect(
      await verifyChainWithTrust(
        nodes.leaf.der,
        nodes.intermediates.map(({ der }) => der),
        { roots: [b64(nodes.root)], host: 'ff-cdn.datadoghq.com' },
        NOW
      )
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'chain' })
  })
})

describe('ffe-v1 algorithm rules', () => {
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
      expect(() => parseCertificate(vary(role, change), role)).toThrow(ChainError)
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
      expect(() => parseCertificate(vary(role, { spki: spki() }), role)).toThrow(ChainError)
    })
    test.each([
      ['zero', new Uint8Array([0])],
      ['negative', new Uint8Array([0x80])],
      ['21 octets', new Uint8Array([0, ...new Uint8Array(20).fill(0x80)])],
    ])('a %s serial is rejected', (_name, serial) => {
      expect(() => parseCertificate(vary(role, { serial }), role)).toThrow(ChainError)
    })
  })

  /** A P-256 SPKI whose point is not on the curve: the DER is valid, and WebCrypto rejects the key. */
  function offCurveSpki(): Uint8Array {
    const spki = spkiOf(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey)
    spki[spki.length - 1] ^= 1
    return spki
  }
  test.each([
    ['leaf', (): [Uint8Array, Uint8Array[]] => [vary('leaf', { spki: offCurveSpki() }), [lower.der, upper.der]]],
    [
      'intermediate',
      (): [Uint8Array, Uint8Array[]] => [leaf.der, [vary('intermediate', { spki: offCurveSpki() }), upper.der]],
    ],
  ])(
    'a validly signed %s with an off-curve P-256 point is invalid-certificate, not a WebCrypto error',
    async (_role, parts) => {
      const [leafDer, intermediateDers] = parts()
      expect(() => parseCertificate(leafDer, 'leaf')).not.toThrow()
      expect(await verifyChainWithTrust(leafDer, intermediateDers, { roots: [b64(root)], host: HOST }, NOW)).toEqual({
        ok: false,
        reason: 'invalid-certificate',
        rule: 'chain',
      })
    }
  )
})

describe('endpoint table', () => {
  const STAGING_ROOT_SHA256 = '0e469f3cecc9cd51fd64373879636540512d56e99eecd70361c78b98c47ea934'
  test('the staging root is the Datadog Customer Signing Root CA - staging', () => {
    const der = Buffer.from(stagingRoot.certificateDerBase64, 'base64')
    expect(createHash('sha256').update(der).digest('hex')).toBe(STAGING_ROOT_SHA256)
    expect(stagingRoot.sha256).toBe(STAGING_ROOT_SHA256)
    const certificate = new X509Certificate(der)
    expect(certificate.subject).toBe(`CN=${stagingRoot.subject.slice(3)}`)
    expect(certificate.subject).toBe('CN=Datadog Customer Signing Root CA - staging')
    expect(certificate.issuer).toBe(certificate.subject)
    expect(certificate.ca).toBe(true)
    expect(certificate.verify(certificate.publicKey)).toBe(true)
    const anchor = parseCertificate(decodeBase64(stagingRoot.certificateDerBase64, 4096), 'anchor')
    expect(Buffer.from(anchor.ski).toString('hex')).toBe(stagingRoot.subjectKeyIdentifier)
    expect(anchor.pathLength).toBe(2)
  })
  test('the staging endpoint has exactly the staging root and host; no other endpoint has trust', () => {
    expect(chainTrustForEndpoint(new URL('https://preview.ff-cdn.datad0g.com/precompute-assignments'))).toEqual({
      roots: [stagingRoot.certificateDerBase64],
      host: 'ff-cdn.datad0g.com',
    })
    for (const url of [
      'https://preview.ff-cdn.datadoghq.com/precompute-assignments',
      'https://preview.ff-cdn.datadoghq.eu/precompute-assignments',
      'http://preview.ff-cdn.datad0g.com/precompute-assignments',
      'https://preview.ff-cdn.datad0g.com:8443/precompute-assignments',
      'https://user:password@preview.ff-cdn.datad0g.com/precompute-assignments',
      'https://proxy.test/assign',
    ])
      expect(chainTrustForEndpoint(new URL(url))).toBeUndefined()
  })
  test('the corpus test roots are not bundled', () => {
    expect(stagingRoot.certificateDerBase64).not.toBe(base.root_b64)
  })
  test('verifyChain uses the endpoint table: a test chain does not verify for the staging endpoint', async () => {
    const leafDer = bytes(base.leaf_b64)
    const intermediateDers = base.intermediates_b64.map(bytes)
    expect(
      await verifyChain(
        leafDer,
        intermediateDers,
        new URL('https://preview.ff-cdn.datad0g.com/precompute-assignments'),
        NOW
      )
    ).toEqual({ ok: false, reason: 'invalid-certificate', rule: 'chain' })
    expect(await verifyChain(leafDer, intermediateDers, new URL('https://proxy.test/assign'), NOW)).toEqual({
      ok: false,
      reason: 'missing-anchor',
      rule: 'missing-anchor',
    })
  })
  test('without WebCrypto the result is unavailable-crypto', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined })
    try {
      expect(await verifyChainWithTrust(bytes(base.leaf_b64), [], { roots: [], host: HOST }, NOW)).toEqual({
        ok: false,
        reason: 'unavailable-crypto',
        rule: 'unavailable-crypto',
      })
    } finally {
      Object.defineProperty(globalThis, 'crypto', descriptor)
    }
  })
})
