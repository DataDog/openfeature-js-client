/** @jest-environment node */
/**
 * The chain-only ffe-v1 cases (`response-signing/rc-detached/ffe-v1/` of the ffe-v1-chain-data submodule,
 * DataDog/ffe-system-test-data#95). Each case runs through the production step 6 parser (`proofCertificates`), the
 * chain verifier (`verifyChain`, without the proof window) and, when the case has one, the step 11 leaf signature check
 * (`verifyLeafSignature`). The verdict is normative. The browser reports one rule code, `chain`, for the rule 8
 * certificate codes, so a `chain` result matches any of them. Other rule codes must be equal.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NO_CLOCK_FLOORS, ResponseVerificationError } from '../../../src/transport/responseSigning/protocol'
import { proofCertificates, verifyLeafSignature } from '../../../src/transport/responseSigning/rfc9421'
import { verifyChain } from '../../../src/transport/responseSigning/verification'
import { useNodeWebCrypto } from './webcrypto'

const directory = join(__dirname, '../../ffe-v1-chain-data/response-signing/rc-detached/ffe-v1')
/** SHA-256 of each case file at the pinned commit. Update with the submodule, after a review of the changes. */
const FILES: Record<string, { sha256: string; cases: number }> = {
  'v1-alg-mixed.json': { sha256: '2058362b4ca58feaf5f9c062865cb28e07f79bb2d4b9bd53c691bd1af09c6e26', cases: 81 },
  'v1-cert-ecdsa.json': { sha256: '4743f85dae294d92c28cc6c9cf0c8fabd18500d1c23995e823c7dfdb9bdf8808', cases: 11 },
  'v1-der.json': { sha256: 'cdcdce665986ba63b8155dc2352d02e6bf51d010e9036f56abd3398697359b73', cases: 97 },
  'v1-fuzz-regressions.json': { sha256: '1e5a111c6f6d35fe0340eef215f1cfddfb92dcdbf54b49dcad0ce56b5380961d', cases: 83 },
  'v1-integers.json': { sha256: 'aadf3c1feaf302197c0cd8ec3334f62b8d351f20993e18f20e66cb2ae22425e6', cases: 58 },
  'v1-limbo.json': { sha256: '84ff884ebad128aa0b3bdf0fbba22321b790ed6628f29c0f5cff9cc302fc4893', cases: 297 },
  'v1-rc-profile.json': { sha256: '396a9741e8fbd48caf315ef91ac00053f150a7ade07275ad0bb31d4e375b7031', cases: 131 },
  'v1-rules.json': { sha256: '79d58071412822f241fe42d17c3105f0a21463b0e094d184bf5065783941415c', cases: 83 },
  'v1-validity.json': { sha256: '9c91a13c7efca3ae5a3b6959cf210e99b1ca19f1ed829ecb66dfd9b8c39c1589', cases: 32 },
  'v1-wycheproof-p1363.json': {
    sha256: 'f5cbcee0997aeb504e1b8a23e4f4b13efbc3ebbd0240ff7c3bdbb52898b33ba4',
    cases: 262,
  },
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
  'name-constraints',
  'name-constraints-permitted',
  'leaf-san',
  'leaf-site-host',
  'intermediate-san',
])

/** The SDK reason of each rule code (v1/README.md "Rejection reasons"). Every other rule code is a chain rule. */
const SDK_REASONS: Record<string, string> = {
  'certificate-size': 'invalid-proof',
  'chain-count': 'invalid-proof',
  'certificate-time': 'expired-proof',
  'signature-length': 'invalid-proof',
  'signature-encoding': 'invalid-proof',
  'signature-high-s': 'invalid-proof',
  'signature-mismatch': 'invalid-signature',
}
const sdkReason = (rule: string) => SDK_REASONS[rule] ?? (CHAIN_RULES.has(rule) ? 'invalid-certificate' : undefined)

interface Case {
  name: string
  leaf_b64: string
  intermediates_b64: string[]
  root_b64: string
  now: number
  site: string
  created: number
  expires: number
  leaf_signature?: { message_b64: string; signature_b64: string }
  expected: { 'ffe-v1': { verdict: 'accept' | 'reject'; rule_code: string | null } }
}

useNodeWebCrypto()

const bytes = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'))

async function run(vector: Case): Promise<{ verdict: 'accept' | 'reject'; rule: string | null; reason?: string }> {
  try {
    const { leafDer, intermediateDers } = proofCertificates(vector.leaf_b64, vector.intermediates_b64.join(','))
    let chain: Awaited<ReturnType<typeof verifyChain>>
    try {
      chain = await verifyChain(
        leafDer,
        intermediateDers,
        [vector.root_b64],
        `ff-cdn.${vector.site}`,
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
    return { verdict: 'reject', rule: error.rule ?? error.reason, reason: error.reason }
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
    if (actual.verdict === 'reject') expect(actual.reason).toBe(sdkReason(expected.rule_code!))
    if (actual.verdict === 'reject' && !(actual.rule === 'chain' && CHAIN_RULES.has(expected.rule_code!)))
      expect(actual.rule).toBe(expected.rule_code)
  })
})
