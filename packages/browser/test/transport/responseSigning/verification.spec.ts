/** @jest-environment node */
/**
 * Response signing with a certificate chain: leaf -> 1 to 3 intermediates -> pinned root.
 *
 * The chain tests use the test-CA-issued credentials in `response-signing/chain` of the ffe-response-signing-data
 * submodule, and synthetic chains that change one certificate-profile rule at a time. The responses come from the
 * independent test signer in `rfc9421Fixtures.ts`.
 */
import { createHash, generateKeyPairSync, type KeyObject, sign, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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
import { createResponseSigningController } from '../../../src/transport/responseSigning/controller'
import { setBuildFloorForTests } from '../../../src/transport/responseSigning/exchange'
import {
  forgetHighWaterMarks,
  forgetMinimumNotBeforeInMemory,
  storedHighWaterMark,
  storedMinimumNotBefore,
} from '../../../src/transport/responseSigning/minimumNotBefore'
import { BUILD_FLOOR } from '../../../src/transport/responseSigning/protocol'
import { verifyResponse } from '../../../src/transport/responseSigning/rfc9421'
import stagingRoot from '../../../src/transport/responseSigning/staging-root.json'
import { bundledRootsForEndpoint } from '../../../src/transport/responseSigning/trustRoots'
import {
  decodeBase64,
  parseCertificate,
  type SigningRequest,
  sha256,
  verifyChild,
} from '../../../src/transport/responseSigning/verification'
import { type CredentialName, FIXTURE_NOW, loadCredential, ROOT_A, ROOT_B } from './chainFixtures'
import { signingRequest as fixtureRequest, type Signer, signResponse } from './rfc9421Fixtures'
import { useNodeWebCrypto } from './webcrypto'

// The fixture times are before the build floor, so these tests turn it off. Each test starts with no high-water mark.
beforeAll(() => setBuildFloorForTests(0))
afterAll(() => setBuildFloorForTests(BUILD_FLOOR))
beforeEach(() => forgetHighWaterMarks())

useNodeWebCrypto()

function signingRequest(url = 'https://assignments.example.test/precompute-assignments?dd_env=fixture-env') {
  return fixtureRequest({ url })
}
/** A signed 200 response from the independent test signer, for the nonce of `request`. */
function signedResponse(
  request: SigningRequest,
  signer: Signer,
  now = FIXTURE_NOW,
  body?: Uint8Array,
  minimumNotBefore?: number
) {
  const nonce = /nonce="([0-9a-f]{32})"/.exec(request.headers.get('accept-signature') ?? '')?.[1]
  const extra: Array<[string, string]> =
    minimumNotBefore === undefined
      ? []
      : [['x-datadog-feature-flags-minimum-leaf-not-before', String(minimumNotBefore)]]
  const signed = signResponse(request, signer, {
    now,
    nonce,
    body: body && Buffer.from(body).toString('utf8'),
    extra,
  })
  return { ...signed, issuedAt: now, expiresAt: now + 300 }
}

const FFE_EKU = '1.3.6.1.4.1.99999.1.1'
const ANY_EKU = '2.5.29.37.0'
const CODE_SIGNING = '1.3.6.1.5.5.7.3.3'

test('fixture roots differ, and the test EKU OIDs have the expected DER', () => {
  expect(Buffer.from(AsnConvert.serialize(new ExtendedKeyUsage([FFE_EKU]))).toString('hex')).toBe(
    '300c060a2b0601040186' + '8d1f0101'
  )
  expect(Buffer.from(AsnConvert.serialize(new ExtendedKeyUsage([ANY_EKU]))).toString('hex')).toBe(
    '3006060455' + '1d2500'
  )
  expect(ROOT_A).not.toBe(ROOT_B)
})

describe('chain fixture table (test-CA-issued credentials)', () => {
  const pinned = { A: ROOT_A, B: ROOT_B }
  const table: Array<[CredentialName, Array<keyof typeof pinned>, boolean, string | undefined]> = [
    ['backup-root', ['A', 'B'], true, undefined],
    ['unrelated-root', ['A', 'B'], false, 'invalid-certificate'],
  ]
  test.each(table)('%s with pinned roots %j: accept=%s', async (name, roots, accept, reason) => {
    const request = signingRequest()
    const response = signedResponse(request, loadCredential(name))
    const result = verifyResponse(
      request,
      response,
      roots.map((root) => pinned[root]),
      'ff-cdn.datad0g.com',
      FIXTURE_NOW
    )
    if (accept) await expect(result).resolves.toMatchObject({ expiresAt: response.expiresAt, verifiedAt: FIXTURE_NOW })
    else await expect(result).rejects.toThrow(reason)
  })
})

describe('wire format', () => {
  test('an empty signing-chain header is missing-proof', async () => {
    const request = signingRequest()
    const response = signedResponse(request, loadCredential('two-intermediates'))
    response.headers.set('x-datadog-feature-flags-signing-chain', '')
    await expect(verifyResponse(request, response, [ROOT_A], 'ff-cdn.datad0g.com', FIXTURE_NOW)).rejects.toThrow(
      'missing-proof'
    )
  })
})

/** Synthetic certificate helpers: re-sign real fixture certificates with fresh keys. */
interface Node {
  certificate: Certificate
  der: Uint8Array
  privateKey: KeyObject
  /** The SHA-1 of the public key point: the SKI that forge() gives the certificate. */
  ski: Uint8Array
}
const template = loadCredential('two-intermediates')
const templates = {
  root: ROOT_A,
  upper: template.intermediatesBase64[1],
  lower: template.intermediatesBase64[0],
  leaf: template.leafBase64,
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
/** forge() starts a leaf 1 h before FIXTURE_NOW, so this lifetime gives a 72 h leaf, inside the 72 h + 5 min limit. */
const LEAF_LIFETIME = 71 * 3600
function forge(
  templateBase64: string,
  issuer: Node | 'self',
  replace: Extension[],
  remove: string[] = [],
  lifetime = 10 * 24 * 3600,
  notBefore?: number
): Node {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const certificate = AsnConvert.parse(Buffer.from(templateBase64, 'base64'), Certificate)
  const tbs = certificate.tbsCertificate
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  tbs.subjectPublicKeyInfo.subjectPublicKey = new Uint8Array(spki.subarray(spki.length - 65)).buffer
  tbs.issuer = issuer === 'self' ? tbs.subject : issuer.certificate.tbsCertificate.subject
  tbs.validity = new Validity({
    notBefore: new Date((notBefore ?? FIXTURE_NOW - 3600 - (issuer === 'self' ? 1000 : 0)) * 1000),
    notAfter: new Date((FIXTURE_NOW + lifetime) * 1000),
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

/**
 * Synthetic chains re-sign real fixture certificates with fresh keys and changed extensions.
 * They isolate one profile rule at a time; the verifier still parses every certificate from DER.
 */
describe('certificate profile (synthetic re-signed chains)', () => {
  interface Shape {
    root?: Extension[]
    rootRemove?: string[]
    intermediates?: Extension[][]
    leaf?: Extension[]
    leafRemove?: string[]
    intermediateRemove?: string[][]
  }
  /** Root -> intermediate[n-1] -> ... -> intermediate[0] -> leaf. Defaults mirror the chain fixtures. */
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
  async function verify(shape: Shape, mutate?: (nodes: ReturnType<typeof chain>) => void) {
    const nodes = chain(shape)
    mutate?.(nodes)
    const request = signingRequest()
    const response = signedResponse(request, {
      privateKey: nodes.leaf.privateKey,
      leafBase64: b64(nodes.leaf),
      intermediatesBase64: nodes.intermediates.map(b64),
    })
    return verifyResponse(request, response, [b64(nodes.root)], 'ff-cdn.datad0g.com', FIXTURE_NOW)
  }
  const accepts = (shape: Shape) => expect(verify(shape)).resolves.toHaveProperty('expiresAt')
  const rejects = (shape: Shape) => expect(verify(shape)).rejects.toThrow('invalid-certificate')

  test('leaf EKU criticality is not checked', () =>
    accepts({ leaf: [ext('2.5.29.37', true, new ExtendedKeyUsage([CODE_SIGNING]))] }))
  // X.690 11.2.2: DER omits every trailing zero bit of a named-bit list. This replaces the former
  // single-intermediate key-usage-supplement.json regression with the same two encodings.
  const keyUsage = (hex: string) =>
    new Extension({ extnID: '2.5.29.15', critical: true, extnValue: new OctetString(Buffer.from(hex, 'hex')) })
  test('canonical leaf KeyUsage digitalSignature (03 02 07 80) is accepted', () =>
    accepts({ leaf: [eku(CODE_SIGNING), keyUsage('03020780')] }))
  test('nonminimal leaf KeyUsage digitalSignature (03 03 00 80 00) is rejected', () =>
    rejects({ leaf: [eku(CODE_SIGNING), keyUsage('0303008000')] }))
  const basicDer = (hex: string) =>
    new Extension({ extnID: '2.5.29.19', critical: true, extnValue: new OctetString(Buffer.from(hex, 'hex')) })
  test('leaf basicConstraints with an explicit default cA FALSE (30 03 01 01 00) is rejected', () =>
    rejects({ leaf: [eku(CODE_SIGNING), basicDer('3003010100')] }))
  test('nonminimal pinned root KeyUsage (03 03 01 06 00) is rejected', () =>
    rejects({
      root: [
        caBasic(2),
        new Extension({
          extnID: '2.5.29.15',
          critical: true,
          extnValue: new OctetString(Buffer.from('0303010600', 'hex')),
        }),
      ],
    }))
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
  test.each([
    ['codeSigning and FFE', [CODE_SIGNING, FFE_EKU]],
    ['codeSigning and serverAuth', [CODE_SIGNING, '1.3.6.1.5.5.7.3.1']],
    ['codeSigning and anyExtendedKeyUsage', [CODE_SIGNING, ANY_EKU]],
  ])('leaf EKU %s is accepted: the leaf EKU contains codeSigning', (_name, purposes) =>
    accepts({ leaf: [eku(...purposes)] })
  )
  // webpki does not check the EKU of a trust anchor. The profile keeps a rule for it: codeSigning or
  // anyExtendedKeyUsage. The profile has no FFE EKU.
  test.each([
    ['codeSigning', [CODE_SIGNING]],
    ['anyExtendedKeyUsage', [ANY_EKU]],
  ])('pinned root EKU %s is accepted', (_name, purposes) => accepts({ root: [caBasic(2), eku(...purposes)] }))
  test('pinned root EKU with the sample FFE OID only is rejected', () => rejects({ root: [caBasic(2), eku(FFE_EKU)] }))
  // libdd-rc `required_if_present(codeSigning)`: a leaf without an EKU is accepted.
  test('leaf without an EKU is accepted', () => accepts({ leaf: [], leafRemove: ['2.5.29.37'] }))
  test('root without pathLen is accepted', () => accepts({ root: [caBasic()] }))
  // webpki reads a pathLenConstraint as one octet.
  test('intermediate pathLen 255 is accepted', () => accepts({ intermediates: [[caBasic(255)], [caBasic(255)]] }))
  test('intermediate pathLen 256 is rejected', () => rejects({ intermediates: [[caBasic(0)], [caBasic(256)]] }))
  test('root pathLen 256 is rejected', () => rejects({ root: [caBasic(256)] }))
  // libdd-rc: the leaf and each intermediate have an SKI and an AKI of 16 to 64 bytes; the root has an SKI.
  test('pinned root without AKI is accepted', () => accepts({}))
  test('pinned root without SKI is rejected', () => rejects({ rootRemove: ['2.5.29.14'] }))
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
  test('a leaf SKI that is the intermediate SKI is rejected', async () => {
    await expect(
      verify({}, (nodes) => {
        nodes.leaf = forge(
          templates.leaf,
          nodes.intermediates[0],
          [eku(CODE_SIGNING), skiExtension(nodes.intermediates[0].ski)],
          [],
          LEAF_LIFETIME
        )
      })
    ).rejects.toThrow('invalid-certificate')
  })
  test('a leaf SKI that is the pinned root SKI is rejected', async () => {
    await expect(
      verify({}, (nodes) => {
        nodes.leaf = forge(
          templates.leaf,
          nodes.intermediates[0],
          [eku(CODE_SIGNING), skiExtension(nodes.root.ski)],
          [],
          LEAF_LIFETIME
        )
      })
    ).rejects.toThrow('invalid-certificate')
  })
  test('pinned root EKU of another product only is rejected', () =>
    rejects({ root: [caBasic(2), eku('1.3.6.1.4.1.99999.1.2')] }))
  test('every link is checked: intermediate[0] not issued by intermediate[1] is rejected', async () => {
    await expect(
      verify({}, (nodes) => {
        // Re-issue intermediate[0] from the root, keeping intermediate[1] in the header.
        const other = chain()
        nodes.intermediates[0] = other.intermediates[0]
        nodes.leaf = forge(templates.leaf, other.intermediates[0], [eku(CODE_SIGNING)], [], LEAF_LIFETIME)
      })
    ).rejects.toThrow('invalid-certificate')
  })
})

/**
 * The server rotates leaves (previous, current, next) and renews intermediates. Each response carries its own
 * leaf and chain, and the client pins only the root. No leaf or intermediate identity is pinned or cached.
 */
describe('rotation under one pinned root', () => {
  test('one controller accepts a new leaf after an earlier leaf, then the earlier leaf again', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(FIXTURE_NOW * 1000)
    try {
      const signing = createResponseSigningController(
        { mode: 'required', trustedRootCertificates: [ROOT_A] },
        { site: 'datad0g.com' }
      )!
      for (const name of ['two-intermediates', 'rotated-lower-intermediate', 'two-intermediates'] as const) {
        const request = (await signing.prepare(
          'https://preview.ff-cdn.datad0g.com/precompute-assignments?dd_env=staging',
          { 'content-type': 'application/vnd.api+json', 'dd-client-token': 'fixture-token' },
          '{"data":{}}'
        ))!
        const signed = signedResponse(request, loadCredential(name))
        const result = await signing.read(
          new Response(Buffer.from(signed.body), { status: 200, headers: signed.headers }),
          request
        )
        expect(result.proof).toMatchObject({ expiresAt: signed.expiresAt, verifiedAt: FIXTURE_NOW })
      }
    } finally {
      jest.restoreAllMocks()
    }
  })
})

describe('bundled trust anchor', () => {
  const STAGING_ROOT_SHA256 = '0e469f3cecc9cd51fd64373879636540512d56e99eecd70361c78b98c47ea934'
  test('the staging root is the verified Datadog Customer Signing Root CA - staging', () => {
    const der = Buffer.from(stagingRoot.certificateDerBase64, 'base64')
    expect(createHash('sha256').update(der).digest('hex')).toBe(STAGING_ROOT_SHA256)
    expect(stagingRoot.sha256).toBe(STAGING_ROOT_SHA256)
    const certificate = new X509Certificate(der)
    expect(certificate.subject).toBe('CN=Datadog Customer Signing Root CA - staging')
    expect(certificate.issuer).toBe(certificate.subject)
    expect(certificate.ca).toBe(true)
    expect(certificate.checkIssued(certificate)).toBe(true)
    expect(certificate.verify(certificate.publicKey)).toBe(true)
  })
  test('the staging endpoint bundles exactly the staging root; other endpoints bundle no root', () => {
    expect(bundledRootsForEndpoint(new URL('https://preview.ff-cdn.datad0g.com/precompute-assignments'))).toEqual([
      stagingRoot.certificateDerBase64,
    ])
    for (const url of [
      'https://preview.ff-cdn.datadoghq.com/precompute-assignments',
      'https://preview.ff-cdn.datadoghq.eu/precompute-assignments',
      'https://proxy.test/assign',
    ])
      expect(bundledRootsForEndpoint(new URL(url))).toEqual([])
  })
  test('the real us1.staging DC intermediate links to the bundled root under the client profile', async () => {
    const pem = readFileSync(
      join(__dirname, '../../ffe-response-signing-data/response-signing/chain/staging-us1-dc-intermediate.pem'),
      'utf8'
    )
    const dcDer = new Uint8Array(Buffer.from(pem.replace(/-----(BEGIN|END) CERTIFICATE-----|\s+/g, ''), 'base64'))
    const root = parseCertificate(decodeBase64(stagingRoot.certificateDerBase64, 4096), 'anchor')
    // The DC intermediate is the upper intermediate (index 1): cluster intermediate (0) <- DC (1) <- root.
    const dc = parseCertificate(dcDer, 'intermediate', 1)
    expect(root.pathLength).toBe(2)
    expect(dc.pathLength).toBe(1)
    await expect(verifyChild(dc, root)).resolves.toBeUndefined()
    // Another anchor does not issue it.
    await expect(verifyChild(dc, parseCertificate(decodeBase64(ROOT_A, 4096), 'anchor'))).rejects.toThrow(
      'invalid-certificate'
    )
  })
  test('test roots are not bundled', () => {
    expect(stagingRoot.certificateDerBase64).not.toBe(ROOT_A)
    expect(stagingRoot.certificateDerBase64).not.toBe(ROOT_B)
  })
  test('a test-CA chain does not verify against the staging root', async () => {
    const request = signingRequest()
    const response = signedResponse(request, loadCredential('two-intermediates'))
    await expect(
      verifyResponse(request, response, [stagingRoot.certificateDerBase64], 'ff-cdn.datad0g.com', FIXTURE_NOW)
    ).rejects.toThrow('invalid-certificate')
  })
})

// Buffer.slice is a view, unlike Uint8Array.slice. Crypto must receive exactly the logical bytes.
test('hashes exactly the supplied view, including a Buffer subclass', async () => {
  const input = Buffer.from('prefix-exact-suffix').subarray(7, 12)
  expect(Buffer.from(await sha256(input)).toString('hex')).toBe(createHash('sha256').update('exact').digest('hex'))
})

describe('minimum leaf not-before revocation (draft wire)', () => {
  // Synthetic chain under one root: the intermediates start long before both leaves, as in production.
  const intermediateStart = FIXTURE_NOW - 15_000
  const root = forge(templates.root, 'self', [caBasic(2)], [], 40 * 24 * 3600, intermediateStart - 5_000)
  const upper = forge(templates.upper, root, [caBasic(1)], [], 30 * 24 * 3600, intermediateStart)
  const lower = forge(templates.lower, upper, [caBasic(0)], [], 20 * 24 * 3600, intermediateStart + 5_000)
  const oldLeaf = forge(templates.leaf, lower, [eku(CODE_SIGNING)], [], LEAF_LIFETIME, FIXTURE_NOW - 3_600)
  const newLeaf = forge(templates.leaf, lower, [eku(CODE_SIGNING)], [], LEAF_LIFETIME, FIXTURE_NOW - 1_800)
  const signer = (leaf: Node) => ({
    privateKey: leaf.privateKey,
    leafBase64: b64(leaf),
    intermediatesBase64: [b64(lower), b64(upper)],
  })
  // The floor is the new leaf's notBefore. It is later than the notBefore of both intermediates.
  const FLOOR = FIXTURE_NOW - 1_800
  const HEADER = 'x-datadog-feature-flags-minimum-leaf-not-before'
  const anchorKey = createHash('sha256').update(Buffer.from(root.der)).digest('hex')
  const url = 'https://preview.ff-cdn.datad0g.com/precompute-assignments?dd_env=staging'
  type Mode = 'observe' | 'required'
  function capture() {
    const events: Array<{ name: string; fields: any }> = []
    const logger = {
      enabled: true,
      event: (name: string, fields?: () => unknown) => events.push({ name, fields: fields?.() }),
      child: () => logger,
    }
    return { events, logger }
  }
  const outcome = (events: Array<{ name: string; fields: any }>) =>
    events.find((event) => event.name === 'signing.minimum_not_before')?.fields.outcome
  function controller(mode: Mode, anchor = root) {
    return createResponseSigningController({ mode, trustedRootCertificates: [b64(anchor)] }, { site: 'datad0g.com' })!
  }
  async function read(
    signing: ReturnType<typeof controller>,
    credential: ReturnType<typeof signer>,
    minimumNotBefore?: number,
    change?: (headers: Headers) => void,
    logger = capture().logger
  ) {
    const request = (await signing.prepare(
      url,
      { 'content-type': 'application/json', 'dd-client-token': 'fixture-token' },
      '{"data":{}}'
    ))!
    const signed = signedResponse(request, credential, FIXTURE_NOW, undefined, minimumNotBefore)
    change?.(signed.headers)
    return signing.read(
      new Response(Buffer.from(signed.body), { status: 200, headers: signed.headers }),
      request,
      logger
    )
  }
  // This suite runs in the node environment: install a minimal Storage, as a browser page has.
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  let storage: Map<string, string>
  let blocked = false
  const localStorage = {
    getItem: (key: string) => {
      if (blocked) throw new Error('blocked')
      return storage.get(key) ?? null
    },
    setItem: (key: string, value: string) => {
      if (blocked) throw new Error('blocked')
      storage.set(key, value)
    },
  }
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(FIXTURE_NOW * 1000)
    storage = new Map()
    blocked = false
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage })
    forgetMinimumNotBeforeInMemory()
  })
  afterEach(() => {
    jest.restoreAllMocks()
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  })

  test('the synthetic chain: both intermediates start before the floor, the old leaf before it, the new leaf at it', () => {
    for (const node of [upper, lower]) expect(new X509Certificate(Buffer.from(node.der)).validFrom).toBeDefined()
    expect(intermediateStart + 5_000).toBeLessThan(FLOOR)
    expect(FIXTURE_NOW - 3_600).toBeLessThan(FLOOR)
  })
  test.each(['garbage', '1e3', '99999999999999999', '9999999999999999', ' 5'])(
    'a malformed stored value %s is ignored',
    async (raw) => {
      storage.set(`dd-ffe-response-signing-minimum-leaf-not-before-v1:${anchorKey}`, raw)
      expect(storedMinimumNotBefore(anchorKey)).toBe(0)
      expect((await read(controller('required'), signer(oldLeaf))).proof).toBeDefined()
    }
  )
  test('after the floor is stored, an old leaf under the same intermediates is rejected', async () => {
    const signing = controller('required')
    expect((await read(signing, signer(oldLeaf))).proof).toBeDefined()
    await read(signing, signer(newLeaf), FLOOR)
    expect(storedMinimumNotBefore(anchorKey)).toBe(FLOOR)
    await expect(read(signing, signer(oldLeaf))).rejects.toThrow('Response signing: revoked-certificate')
  })
  test('a new leaf with older intermediates is ACCEPTED, and its floor is stored', async () => {
    const signing = controller('required')
    const { events, logger } = capture()
    // The floor is later than both intermediates. The earlier any-certificate rule ignored it.
    expect((await read(signing, signer(newLeaf), FLOOR, undefined, logger)).proof).toMatchObject({
      minimumNotBefore: FLOOR,
      leafNotBefore: FLOOR,
    })
    expect(outcome(events)).toBe('stored')
    expect(storedMinimumNotBefore(anchorKey)).toBe(FLOOR)
    expect(localStorage.getItem(`dd-ffe-response-signing-minimum-leaf-not-before-v1:${anchorKey}`)).toBe(String(FLOOR))
    // Later responses from the new leaf still verify: the floor is never compared with intermediates.
    expect((await read(signing, signer(newLeaf))).proof).toBeDefined()
  })
  test('a value greater than the leaf notBefore is ignored', async () => {
    const signing = controller('required')
    const { events, logger } = capture()
    expect((await read(signing, signer(newLeaf), FLOOR + 1, undefined, logger)).proof).toBeDefined()
    expect(outcome(events)).toBe('minimum-not-before-ignored')
    expect(storedMinimumNotBefore(anchorKey)).toBe(0)
    expect((await read(signing, signer(oldLeaf))).proof).toBeDefined()
  })
  test('a value lower than the stored value is ignored', async () => {
    const signing = controller('required')
    await read(signing, signer(newLeaf), FLOOR)
    const { events, logger } = capture()
    await read(signing, signer(newLeaf), FLOOR - 1, undefined, logger)
    expect(outcome(events)).toBe('not-higher-than-stored')
    expect(storedMinimumNotBefore(anchorKey)).toBe(FLOOR)
  })
  test.each([
    ['changed', (headers: Headers) => headers.set(HEADER, String(FLOOR - 1)), FLOOR, 'invalid-signature'],
    ['removed', (headers: Headers) => headers.delete(HEADER), FLOOR, 'invalid-proof'],
    ['duplicated', (headers: Headers) => headers.append(HEADER, String(FLOOR - 1)), FLOOR, 'invalid-proof'],
    ['leading zero', (headers: Headers) => headers.set(HEADER, `0${FLOOR}`), FLOOR, 'invalid-proof'],
    ['above 2^53-1', (headers: Headers) => headers.set(HEADER, '9007199254740992'), FLOOR, 'invalid-proof'],
  ] as const)('a %s header fails verification and stores nothing', async (_label, change, signedValue, reason) => {
    await expect(read(controller('required'), signer(newLeaf), signedValue, change)).rejects.toThrow(
      `Flag response signing failed (${reason})`
    )
    expect(storedMinimumNotBefore(anchorKey)).toBe(0)
  })
  test('an added header that the signature does not cover is not read', async () => {
    const result = await read(controller('required'), signer(newLeaf), undefined, (headers) =>
      headers.set(HEADER, String(FLOOR))
    )
    expect(result.proof?.minimumNotBefore).toBeUndefined()
    expect(storedMinimumNotBefore(anchorKey)).toBe(0)
  })
  test('the earlier header name is not read', async () => {
    const result = await read(controller('required'), signer(newLeaf), undefined, (headers) =>
      headers.set('x-datadog-feature-flags-minimum-not-before', String(FLOOR))
    )
    expect(result.proof).toBeDefined()
    expect(result.proof?.minimumNotBefore).toBeUndefined()
    expect(storedMinimumNotBefore(anchorKey)).toBe(0)
  })
  test('the stored value survives a restart', async () => {
    await read(controller('required'), signer(newLeaf), FLOOR)
    forgetMinimumNotBeforeInMemory()
    await expect(read(controller('required'), signer(oldLeaf))).rejects.toThrow('Response signing: revoked-certificate')
    expect((await read(controller('required'), signer(newLeaf))).proof).toBeDefined()
  })
  test('observe: applies the floor, reports revoked-certificate, accepts the response, and stores values', async () => {
    const signing = controller('observe')
    expect((await read(signing, signer(newLeaf), FLOOR)).proof).toBeDefined()
    expect(storedMinimumNotBefore(anchorKey)).toBe(FLOOR)
    const { events, logger } = capture()
    const result = await read(signing, signer(oldLeaf), undefined, undefined, logger)
    expect(result.proof).toBeUndefined()
    expect(result.json).toBeDefined()
    expect(events.find((event) => event.name === 'signing.failed')?.fields).toMatchObject({
      reason: 'revoked-certificate',
      action: 'continue_unverified',
    })
  })
  test('without localStorage the value is kept in memory for the page only', async () => {
    blocked = true
    const signing = controller('required')
    await read(signing, signer(newLeaf), FLOOR)
    await expect(read(signing, signer(oldLeaf))).rejects.toThrow('Response signing: revoked-certificate')
    forgetMinimumNotBeforeInMemory()
    expect((await read(controller('required'), signer(oldLeaf))).proof).toBeDefined()
  })
  test('values are kept per trust anchor', async () => {
    await read(controller('required'), signer(newLeaf), FLOOR)
    // The fixture chain under root A has its own anchor key and no stored floor.
    const other = createHash('sha256').update(Buffer.from(ROOT_A, 'base64')).digest('hex')
    expect(other).not.toBe(anchorKey)
    expect(storedMinimumNotBefore(other)).toBe(0)
    const fixture = createResponseSigningController(
      { mode: 'required', trustedRootCertificates: [ROOT_A] },
      { site: 'datad0g.com' }
    )!
    expect((await read(fixture, loadCredential('two-intermediates'))).proof).toBeDefined()
  })
})

describe('clock floor: build floor and high-water mark', () => {
  const credential = loadCredential('two-intermediates')
  const anchorKey = createHash('sha256').update(Buffer.from(ROOT_A, 'base64')).digest('hex')
  const HOUR = 3_600
  const controller = () =>
    createResponseSigningController({ mode: 'required', trustedRootCertificates: [ROOT_A] }, { site: 'datad0g.com' })!
  /** The device clock is at `now`; the edge signs the response at `issuedAt`. */
  async function read(signing: ReturnType<typeof controller>, now: number, issuedAt = now) {
    jest.spyOn(Date, 'now').mockReturnValue(now * 1000)
    const request = (await signing.prepare(
      'https://preview.ff-cdn.datad0g.com/precompute-assignments?dd_env=staging',
      { 'content-type': 'application/vnd.api+json', 'dd-client-token': 'fixture-token' },
      '{"data":{}}'
    ))!
    const signed = signedResponse(request, credential, issuedAt)
    return signing.read(new Response(Buffer.from(signed.body), { status: 200, headers: signed.headers }), request)
  }
  // This suite runs in the node environment: install a minimal Storage, as a browser page has.
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  let storage: Map<string, string>
  let blocked = false
  /** Keys that another tab wrote, but that this tab does not see yet. */
  let hidden: Set<string>
  const visibleKeys = () => {
    if (blocked) throw new Error('blocked')
    return [...storage.keys()].filter((key) => !hidden.has(key))
  }
  const localStorage = {
    getItem: (key: string) => {
      if (blocked) throw new Error('blocked')
      return hidden.has(key) ? null : (storage.get(key) ?? null)
    },
    setItem: (key: string, value: string) => {
      if (blocked) throw new Error('blocked')
      storage.set(key, value)
    },
    removeItem: (key: string) => {
      if (blocked) throw new Error('blocked')
      storage.delete(key)
    },
    key: (index: number) => visibleKeys()[index] ?? null,
    get length() {
      return visibleKeys().length
    },
  }
  const markKey = (value: number) => `dd-ffe-response-signing-high-water-mark-v1:${anchorKey}:${value}`
  beforeEach(() => {
    storage = new Map()
    hidden = new Set()
    blocked = false
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage })
    forgetMinimumNotBeforeInMemory()
  })
  afterEach(() => {
    jest.restoreAllMocks()
    setBuildFloorForTests(0)
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  })

  test('BUILD_FLOOR is not later than the test run time', () => {
    jest.restoreAllMocks()
    expect(BUILD_FLOOR).toBeLessThanOrEqual(Date.now() / 1000)
  })
  test('a device clock before BUILD_FLOOR cannot make a leaf valid that expired before the release', async () => {
    const leafNotAfter = Date.parse(new X509Certificate(Buffer.from(credential.leafBase64, 'base64')).validTo) / 1000
    expect(leafNotAfter).toBeLessThan(BUILD_FLOOR)
    // Without the floor, the leaf is valid at the fixture time.
    expect((await read(controller(), FIXTURE_NOW)).proof).toBeDefined()
    setBuildFloorForTests(BUILD_FLOOR)
    await expect(read(controller(), FIXTURE_NOW)).rejects.toThrow('(expired-proof)')
    const request = signingRequest()
    await expect(
      verifyResponse(
        request,
        signedResponse(request, credential),
        [ROOT_A],
        'ff-cdn.datad0g.com',
        FIXTURE_NOW,
        undefined,
        {
          build: BUILD_FLOOR,
          highWaterMark: () => 0,
        }
      )
    ).rejects.toThrow('(expired-proof)')
  })
  test('after a response verifies at T, a proof valid at T - 1 h is rejected', async () => {
    const signing = controller()
    expect((await read(signing, FIXTURE_NOW + HOUR)).proof).toMatchObject({ effectiveVerifiedAt: FIXTURE_NOW + HOUR })
    expect(storedHighWaterMark(anchorKey)).toBe(FIXTURE_NOW + HOUR)
    await expect(read(signing, FIXTURE_NOW)).rejects.toThrow('(expired-proof)')
    // A device clock that is behind real time but above the mark behaves as before.
    expect((await read(signing, FIXTURE_NOW + HOUR + 60)).proof).toBeDefined()
  })
  test('one response moves the mark at most 30 s past the device clock', async () => {
    const signing = controller()
    await read(signing, FIXTURE_NOW, FIXTURE_NOW + 30)
    expect(storedHighWaterMark(anchorKey)).toBe(FIXTURE_NOW + 30)
    // Accepted against the mark, but the mark stays bounded by the device clock.
    expect((await read(signing, FIXTURE_NOW, FIXTURE_NOW + 60)).proof).toBeDefined()
    expect(storedHighWaterMark(anchorKey)).toBe(FIXTURE_NOW + 30)
    await expect(read(signing, FIXTURE_NOW, FIXTURE_NOW + 90)).rejects.toThrow('(expired-proof)')
    expect(storedHighWaterMark(anchorKey)).toBe(FIXTURE_NOW + 30)
  })
  test('the mark survives a page reload', async () => {
    await read(controller(), FIXTURE_NOW + HOUR)
    expect([...storage.keys()]).toEqual([markKey(FIXTURE_NOW + HOUR)])
    forgetMinimumNotBeforeInMemory()
    await expect(read(controller(), FIXTURE_NOW)).rejects.toThrow('(expired-proof)')
  })
  test('when storage fails, the response is accepted and the in-memory mark applies', async () => {
    blocked = true
    const signing = controller()
    expect((await read(signing, FIXTURE_NOW + HOUR)).proof).toBeDefined()
    expect(storage.size).toBe(0)
    expect(storedHighWaterMark(anchorKey)).toBe(FIXTURE_NOW + HOUR)
    await expect(read(signing, FIXTURE_NOW)).rejects.toThrow('(expired-proof)')
  })
  test('a higher mark replaces the lower keys of this anchor', async () => {
    const signing = controller()
    await read(signing, FIXTURE_NOW)
    await read(signing, FIXTURE_NOW + HOUR)
    expect([...storage.keys()]).toEqual([markKey(FIXTURE_NOW + HOUR)])
  })
  test('a write from an older view of storage never lowers the mark of another tab', async () => {
    // Another tab stored a higher mark. This tab does not see it yet, and stores its own lower mark.
    storage.set(markKey(FIXTURE_NOW + 2 * HOUR), '1')
    hidden.add(markKey(FIXTURE_NOW + 2 * HOUR))
    await read(controller(), FIXTURE_NOW + HOUR)
    hidden.clear()
    expect(storage.has(markKey(FIXTURE_NOW + 2 * HOUR))).toBe(true)
    forgetMinimumNotBeforeInMemory()
    expect(storedHighWaterMark(anchorKey)).toBe(FIXTURE_NOW + 2 * HOUR)
    // The other tab's lower view also leaves the higher key in place.
    await expect(read(controller(), FIXTURE_NOW + HOUR)).rejects.toThrow('(expired-proof)')
    expect(storage.has(markKey(FIXTURE_NOW + 2 * HOUR))).toBe(true)
  })
  test('a stored mark that is not a safe non-negative integer is ignored', async () => {
    storage.set(`dd-ffe-response-signing-high-water-mark-v1:${anchorKey}:-1`, '1')
    storage.set(`dd-ffe-response-signing-high-water-mark-v1:${anchorKey}:1e3`, '1')
    expect(storedHighWaterMark(anchorKey)).toBe(0)
    expect((await read(controller(), FIXTURE_NOW)).proof).toBeDefined()
  })
})

/**
 * ffe-v1 algorithm rules: every certificate signature is ecdsa-with-SHA256 (no parameters) in both the TBS and the
 * outer algorithm, and every certificate key is id-ecPublicKey on prime256v1, uncompressed. Each case re-signs one
 * certificate of a valid synthetic chain with one change, so the rule is the only failure.
 */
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
      expect(() => parseCertificate(vary(role, change), role)).toThrow('(invalid-certificate)')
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
      expect(() => parseCertificate(vary(role, { spki: spki() }), role)).toThrow('(invalid-certificate)')
    })
  })

  /** A P-256 SPKI whose point is not on the curve: the DER is valid, and WebCrypto rejects the key. */
  function offCurveSpki(): Uint8Array {
    const spki = spkiOf(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey)
    spki[spki.length - 1] ^= 1
    return spki
  }
  test.each([
    [
      'leaf',
      (): [string, string[]] => [
        Buffer.from(vary('leaf', { spki: offCurveSpki() })).toString('base64'),
        [b64(lower), b64(upper)],
      ],
    ],
    [
      'intermediate',
      (): [string, string[]] => [
        b64(leaf),
        [Buffer.from(vary('intermediate', { spki: offCurveSpki() })).toString('base64'), b64(upper)],
      ],
    ],
  ])(
    'a validly signed %s with an off-curve P-256 point is invalid-certificate, not a WebCrypto error',
    async (_role, parts) => {
      const [leafBase64, intermediatesBase64] = parts()
      expect(() => parseCertificate(Buffer.from(leafBase64, 'base64'), 'leaf')).not.toThrow()
      const request = signingRequest()
      const signer = { privateKey: leaf.privateKey, leafBase64, intermediatesBase64 }
      await expect(
        verifyResponse(request, signedResponse(request, signer), [b64(root)], 'ff-cdn.datad0g.com', FIXTURE_NOW)
      ).rejects.toMatchObject({
        name: 'ResponseVerificationError',
        reason: 'invalid-certificate',
        rule: 'chain',
      })
    }
  )
  test('a chain with a P-384 leaf key fails verification with invalid-certificate', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-384' })
    const leafDer = vary('leaf', { spki: spkiOf(publicKey) })
    const request = signingRequest()
    const signer = {
      privateKey,
      leafBase64: Buffer.from(leafDer).toString('base64'),
      intermediatesBase64: [b64(lower), b64(upper)],
    }
    await expect(
      verifyResponse(request, signedResponse(request, signer), [b64(root)], 'ff-cdn.datad0g.com', FIXTURE_NOW)
    ).rejects.toMatchObject({
      reason: 'invalid-certificate',
      rule: 'chain',
    })
  })
})
