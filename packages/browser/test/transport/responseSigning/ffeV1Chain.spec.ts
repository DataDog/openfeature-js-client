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
  'v1-alg-mixed.json': { sha256: '1d4dc5ba53c80fa83314b6a9be2fad96e5f0d5245a0ce3b000277c35f5d76b1a', cases: 81 },
  'v1-cert-ecdsa.json': { sha256: '5fbe1e3301d0e755016505c1c440c3acf9701ff7cbcb1cb370251a849161b6f0', cases: 11 },
  'v1-der.json': { sha256: '067799a1bb88ceb946136566ea3422b84462da68ef14352c1248777fe17a8a35', cases: 97 },
  'v1-fuzz-regressions.json': { sha256: '7c7c8f296cccb97786c69090837ec3137d71d2389b25bf78fc60c760c92fc4a9', cases: 83 },
  'v1-integers.json': { sha256: '3325d593b0cb362945b428e05740b042cfe54c07b6bc303177a2d219519153c4', cases: 58 },
  'v1-limbo.json': { sha256: '1297d32ee09b6933c6caa31eecff46e7d14e0b18c747f741c418792b3a40d2ba', cases: 297 },
  'v1-rc-profile.json': { sha256: 'c14f0d19ba1a33491bc22554b498c20f6946d267ed8feb96639679adf0f9fce2', cases: 53 },
  'v1-rules.json': { sha256: '4081e46db999d0ae2475613ebed47117406f06aa97e5b506e577e2da1bf9c29a', cases: 67 },
  'v1-validity.json': { sha256: '9a1a605a29daf48e799d0155f624a1f0a73714cea735b00a7624b235e54ec632', cases: 32 },
  'v1-wycheproof-p1363.json': {
    sha256: '68b1948b109d1cf0ff8e1477e6bbf2e6246c787b2c1230d45e136461ac776278',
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
])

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

async function run(vector: Case): Promise<{ verdict: 'accept' | 'reject'; rule: string | null }> {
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
