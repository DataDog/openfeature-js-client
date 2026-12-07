/** @jest-environment node */
/**
 * The feature-flags-v1 chain-only conformance cases. Each case runs through the chain verifier (`verifyChainWithTrust`) with the
 * case root, the host `ff-cdn.` + the case site, the case time and proof window. The verdict is normative. Every rejected
 * case must give the case rule code, and the SDK reason of that code, as Android does: C sends both in telemetry.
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

test.each(Object.entries(FILES))('loadCases returns every case of %s', (name, { cases }) => {
  expect(loadCases(name)).toHaveLength(cases)
})

describe.each(Object.keys(FILES))('%s', (name) => {
  test.each(loadCases(name).map((vector) => [vector.name, vector] as const))('%s', async (_, vector) => {
    const expected = vector.expected['feature-flags-v1']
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
    if (!result.ok) expect([result.rule, result.reason]).toEqual([expected.rule_code, sdkReason(expected.rule_code!)])
  })
})
