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
  'v1-alg-mixed.json': { sha256: '73fe06adea12759dc79fa4577da1cd023bdeeaf3c9674550084e7f759b699589', cases: 17 },
  'v1-cert-ecdsa.json': { sha256: '1f6641ce69585817d9a9172e1dfc3fe2b9b210a7bb398afafe8d6edc91b1ac7c', cases: 11 },
  'v1-der.json': { sha256: '71752e29233907196cb3396775c163b7988153e42189f9c581a055fd4ae82cea', cases: 97 },
  'v1-fuzz-regressions.json': { sha256: 'bf8ba24f5139fd28c54538f02dca6f68a862e6549e59c4113e5fda89a0091c68', cases: 6 },
  'v1-integers.json': { sha256: '6916c1e847dee33826073eaca58263ca15dc05fb3a34ccf20140ad5cf299d112', cases: 63 },
  'v1-limbo.json': { sha256: '41b548aa59eea304c0b19a426b0a0e96d574f728cc809d98078f73c10e74563c', cases: 4 },
  'v1-rc-profile.json': { sha256: '50f51ebb7896294d40c53a8719122a97246cb30da012bc98b950ce7b9f8c3359', cases: 218 },
  'v1-rules.json': { sha256: '6d545cdba4cdb3c707ecd7c2b4fd6dd879b34eb49b58b7893aa09d0e8db9ac2d', cases: 95 },
  'v1-validity.json': { sha256: '6b60753a765f4956332167a52e28663252cc4156762c9ff787f04903bad2ff1e', cases: 32 },
  'v1-wycheproof-p1363.json': {
    sha256: '15ccddd0c099361cb0a87e58732acda9ffbd321e9bb73aef315729a14fbd3494',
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

test('the case files match the pinned hashes and counts: 805 cases', () => {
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
  expect(Object.values(FILES).reduce((total, { cases }) => total + cases, 0)).toBe(805)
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
