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
  'v1-rules.json': { sha256: 'd26cda012f832a42b9f821165a0293f28c935686516dd8af9432ff2cdfa2d281', cases: 67 },
  'v1-der.json': { sha256: '1b8aa53db6a08a30b031057ff769b8a95e220140f67e3657045967dfe2d92d65', cases: 97 },
  'v1-integers.json': { sha256: '45f4ea629e04f9b70c4f6a508221a209bc51a47f2d964241cf99277454038626', cases: 58 },
  'v1-validity.json': { sha256: '7076ea4835dbe42cb3095500962fa3f1f18fc60efd7dd58ead6d73c61e9929fa', cases: 32 },
  'v1-cert-ecdsa.json': { sha256: '0ca69ac1437522e02481838e5c57b530e67e8339fddff62f0a02c70c880ec5d3', cases: 11 },
  'v1-alg-mixed.json': { sha256: '12167664830e9a6a24a27872d7f6c3069b8f3a144dcc388f40e91ac261e72755', cases: 81 },
  'v1-wycheproof-p1363.json': {
    sha256: 'b44aeaff3a937080e42e6b1a7e0e60cadcaf74fa94887195e648fbd7d6005f74',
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
