/** @jest-environment node */
/**
 * The chain-only ffe-v1 cases (`response-signing/rc-detached/ffe-v1/` of the ffe-v1-chain-data submodule,
 * DataDog/ffe-system-test-data#93). Each case runs through the production step 6 parser (`proofCertificates`), the
 * chain verifier (`verifyChain`, without the proof window) and, when the case has one, the step 11 leaf signature check
 * (`verifyLeafSignature`). The verdict is normative. The browser reports one rule code, `chain`, for the rule 8
 * certificate codes, so a `chain` result matches any of them. Other rule codes must be equal.
 */
import { createHash, webcrypto } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NO_CLOCK_FLOORS, ResponseVerificationError } from '../../../src/transport/responseSigning/protocol'
import { proofCertificates, verifyLeafSignature } from '../../../src/transport/responseSigning/rfc9421'
import { verifyChain } from '../../../src/transport/responseSigning/verification'

const directory = join(__dirname, '../../ffe-v1-chain-data/response-signing/rc-detached/ffe-v1')
/** SHA-256 of each case file at the pinned commit. Update with the submodule, after a review of the changes. */
const FILES: Record<string, { sha256: string; cases: number }> = {
  'v1-rules.json': { sha256: 'd099723c9af9bdaf715f67ede9a7579027274917398d914b770b5b7ef5abe12b', cases: 67 },
  'v1-der.json': { sha256: '829948e9535b8af72823d77d518e408d2dc2ad910d75f4a56880dcc4ff1385fe', cases: 97 },
  'v1-integers.json': { sha256: '00096ff98f4405e417517f6846240e315f009836dd7b8180c5970b0f39965777', cases: 58 },
  'v1-validity.json': { sha256: 'fbc188778e1a1a0932e9ee29514ece1adcf539434cedc43b7fde19b236b24129', cases: 32 },
  'v1-cert-ecdsa.json': { sha256: '45179fb6f825ad18aabd5aae1f2165d39b08a77a004755a0e92e9859fae5d539', cases: 11 },
  'v1-alg-mixed.json': { sha256: '9b6399783b762c82900f5760f0b1f73e090f6ffd563168e6a9fb876243b953e4', cases: 81 },
  'v1-wycheproof-p1363.json': {
    sha256: '56522147c182ae5ec1208674ebdc421784f5904abb80053b0fcaef6670c2d5b4',
    cases: 262,
  },
  'v1-limbo.json': { sha256: 'caee00285834e14e83b5008f98abfbe330350b8a74c1b5d2b7ee8154dd3c8c1b', cases: 297 },
  'v1-fuzz-regressions.json': { sha256: '41bb31b8a55ed6bd2b4f32395311a3731a64dd86e276b6f2106281f32353d4b2', cases: 83 },
}
/** PROFILE.md rule 8 codes. The browser reports each of them as `chain`. */
const CHAIN_RULES = new Set([
  'chain-root',
  'chain-link',
  'chain-name',
  'key-identifier',
  'validity-containment',
  'certificate-encoding',
  'certificate-serial',
  'critical-extension',
  'unsupported-constraint',
  'leaf-basic-constraints',
  'leaf-key-usage',
  'leaf-eku',
  'leaf-lifetime',
  'intermediate-basic-constraints',
  'intermediate-path-length',
  'intermediate-key-usage',
  'intermediate-eku',
  'root-eku',
  'root-path-length',
])

interface Case {
  name: string
  leaf_b64: string
  intermediates_b64: string[]
  root_b64: string
  now: number
  created: number
  expires: number
  leaf_signature?: { message_b64: string; signature_b64: string }
  expected: { 'ffe-v1': { verdict: 'accept' | 'reject'; rule_code: string | null } }
}

const previousCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
beforeAll(() => Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto }))
afterAll(() => Object.defineProperty(globalThis, 'crypto', previousCrypto))

const bytes = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'))

async function run(vector: Case): Promise<{ verdict: 'accept' | 'reject'; rule: string | null }> {
  try {
    const { leafDer, intermediateDers } = proofCertificates(vector.leaf_b64, vector.intermediates_b64.join(','))
    let chain: Awaited<ReturnType<typeof verifyChain>>
    try {
      chain = await verifyChain(
        leafDer,
        intermediateDers,
        [vector.root_b64],
        vector.created,
        vector.expires,
        vector.now,
        () => 0,
        NO_CLOCK_FLOORS,
        false
      )
    } catch (error) {
      // As verifyResponse: a chain error without a rule code is `chain`.
      if (error instanceof ResponseVerificationError && !error.rule)
        throw new ResponseVerificationError(error.reason, undefined, 'chain')
      throw error
    }
    if (vector.leaf_signature)
      await verifyLeafSignature(
        chain.leaf,
        bytes(vector.leaf_signature.signature_b64),
        bytes(vector.leaf_signature.message_b64)
      )
    return { verdict: 'accept', rule: null }
  } catch (error) {
    if (!(error instanceof ResponseVerificationError)) throw error
    return { verdict: 'reject', rule: error.rule ?? error.reason }
  }
}

test('the case files match the pinned hashes and counts', () => {
  expect(
    readdirSync(directory)
      .filter((name) => name.endsWith('.json'))
      .sort()
  ).toEqual(Object.keys(FILES).sort())
  for (const [name, { sha256, cases }] of Object.entries(FILES)) {
    const raw = readFileSync(join(directory, name))
    expect([name, createHash('sha256').update(raw).digest('hex')]).toEqual([name, sha256])
    expect([name, JSON.parse(raw.toString()).cases.length]).toEqual([name, cases])
  }
})

describe.each(Object.keys(FILES))('%s', (name) => {
  const { cases } = JSON.parse(readFileSync(join(directory, name), 'utf8')) as { cases: Case[] }
  test.each(cases.map((vector) => [vector.name, vector] as const))('%s', async (_, vector) => {
    const expected = vector.expected['ffe-v1']
    const actual = await run(vector)
    expect(actual.verdict).toBe(expected.verdict)
    if (actual.verdict === 'reject' && !(actual.rule === 'chain' && CHAIN_RULES.has(expected.rule_code!)))
      expect(actual.rule).toBe(expected.rule_code)
  })
})
