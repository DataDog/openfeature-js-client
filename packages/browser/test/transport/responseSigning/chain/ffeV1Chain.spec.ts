/** @jest-environment node */
/**
 * The ffe-v1 chain-only conformance cases. Each case runs through the chain verifier (`verifyChainWithTrust`) with the
 * case root, the host `ff-cdn.` + the case site, the case time and proof window. The verdict is normative. The browser reports one
 * rule code, `chain`, for the rule 8 certificate codes, so a `chain` result matches any of them. Other rule codes must
 * be equal. The SDK reason of every rejected case must equal the reason of its rule code.
 *
 * The 262 Wycheproof cases test the leaf payload signature (rule 11), which is not part of the chain verifier. For
 * them, the chain must verify; an accepted signature must verify with the leaf key, and a `signature-mismatch` must not.
 * The payload signature encoding rules (length, range, low-s) are tested with the RFC 9421 verifier.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyChainWithTrust } from '../../../../src/transport/responseSigning/chain/verifyChain'
import { bytes, type Case, CORPUS_DIRECTORY, loadCases, useNodeWebCrypto } from './corpus'

/** SHA-256 of each case file at the pinned commit. Update with the files, after a review of the changes. */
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
/** The SDK reason of a chain rule code (the table in `response-signing/v1/README.md`). The reason is normative. */
function sdkReason(ruleCode: string): string {
  if (ruleCode === 'chain-count' || ruleCode === 'certificate-size') return 'invalid-proof'
  return ruleCode === 'certificate-time' ? 'expired-proof' : 'invalid-certificate'
}
/** Rule 11 codes: the leaf payload signature, after a verified chain. */
const SIGNATURE_RULES = new Set(['signature-length', 'signature-encoding', 'signature-high-s', 'signature-mismatch'])

useNodeWebCrypto()

async function run(vector: Case) {
  return verifyChainWithTrust(
    bytes(vector.leaf_b64),
    vector.intermediates_b64.map(bytes),
    { roots: [vector.root_b64], host: `ff-cdn.${vector.site}` },
    vector.now,
    { created: vector.created, expires: vector.expires }
  )
}

test('the case files match the pinned hashes and counts: 1,135 cases', () => {
  expect(
    readdirSync(CORPUS_DIRECTORY)
      .filter((name) => name.endsWith('.json'))
      .sort()
  ).toEqual(Object.keys(FILES).sort())
  for (const [name, { sha256, cases }] of Object.entries(FILES)) {
    const raw = readFileSync(join(CORPUS_DIRECTORY, name))
    expect([name, createHash('sha256').update(raw).digest('hex')]).toEqual([name, sha256])
    expect([name, JSON.parse(raw.toString()).cases.length]).toEqual([name, cases])
  }
  expect(Object.values(FILES).reduce((total, { cases }) => total + cases, 0)).toBe(1135)
})

describe.each(Object.keys(FILES))('%s', (name) => {
  test.each(loadCases(name).map((vector) => [vector.name, vector] as const))('%s', async (_, vector) => {
    const expected = vector.expected['ffe-v1']
    const result = await run(vector)
    if (vector.leaf_signature) {
      expect(expected.verdict === 'accept' || SIGNATURE_RULES.has(expected.rule_code!)).toBe(true)
      expect(result).toMatchObject({ ok: true })
      if (!result.ok || (expected.verdict === 'reject' && expected.rule_code !== 'signature-mismatch')) return
      const verified = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        result.leafKey,
        bytes(vector.leaf_signature.signature_b64),
        bytes(vector.leaf_signature.message_b64)
      )
      expect(verified).toBe(expected.verdict === 'accept')
      return
    }
    expect(result.ok ? 'accept' : 'reject').toBe(expected.verdict)
    if (!result.ok) expect(result.reason).toBe(sdkReason(expected.rule_code!))
    if (!result.ok && !(result.rule === 'chain' && CHAIN_RULES.has(expected.rule_code!)))
      expect(result.rule).toBe(expected.rule_code)
  })
})
