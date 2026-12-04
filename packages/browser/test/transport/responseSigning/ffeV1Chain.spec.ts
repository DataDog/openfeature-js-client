/** @jest-environment node */
/**
 * The chain-only feature-flags-v1 cases (`response-signing/rc-detached/feature-flags-v1/` of the ffe-v1-chain-data submodule,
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

const directory = join(__dirname, '../../ffe-v1-chain-data/response-signing/rc-detached/feature-flags-v1')
/** SHA-256 of each case file at the pinned commit. Update with the submodule, after a review of the changes. */
const FILES: Record<string, { sha256: string; cases: number }> = {
  'v1-alg-mixed.json': { sha256: '295c6425484a2c857096c1d91add09ac8abe97410c62b14c3e2b3e4a87b7b48e', cases: 81 },
  'v1-cert-ecdsa.json': { sha256: '969f011dd13a22102f67223dec24d8f2315512b22de00874ebda607b80f8485b', cases: 11 },
  'v1-der.json': { sha256: '5346fad154a96df36a9f06f87beb37b32c709ba2ec5be622fc07a7f665fcd197', cases: 97 },
  'v1-fuzz-regressions.json': { sha256: '2770352ca7f7ed9cffdefb4023fc290c69869709398594f12b3b8912b45331fb', cases: 83 },
  'v1-integers.json': { sha256: '4c4165aab1539e2f22f1916e0b741a72fddc2bcc6932d92d5b26eeebb2c003fc', cases: 58 },
  'v1-limbo.json': { sha256: '88426134267af31abd28fff71a1834a3a7d4b26d5b18ff846de7f759ab606fc8', cases: 297 },
  'v1-rc-profile.json': { sha256: '78e03ad3cea48d15555b63979e9764119368ac1a64bf469749e4829667a40263', cases: 131 },
  'v1-rules.json': { sha256: '28bcf6c927cc3e976a2164f1c668886a5f732d8b10c502070e3739fdb0c477fe', cases: 83 },
  'v1-validity.json': { sha256: '61e495ffba9e6c32dfe875b44391222804187b6226530d7161a8a12f2ea28083', cases: 32 },
  'v1-wycheproof-p1363.json': {
    sha256: 'db437ab9399e92e1d70e3199dc1c80d92e219f3823d0e23fd05c59cd8ebf1871',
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
  expected: { 'feature-flags-v1': { verdict: 'accept' | 'reject'; rule_code: string | null } }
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
    const expected = vector.expected['feature-flags-v1']
    const actual = await run(vector)
    expect(actual.verdict).toBe(expected.verdict)
    if (actual.verdict === 'reject') expect(actual.reason).toBe(sdkReason(expected.rule_code!))
    if (actual.verdict === 'reject' && !(actual.rule === 'chain' && CHAIN_RULES.has(expected.rule_code!)))
      expect(actual.rule).toBe(expected.rule_code)
  })
})
