/** @jest-environment node */
/**
 * The chain step for the response cases of `response-signing/v1/corpus.json`. `rfc9421Conformance.spec.ts` runs these
 * cases through the RFC 9421 verifier only. This spec runs the chain verifier over each case that has a leaf
 * certificate, a chain header and an anchor, and that expects accept or a chain rule. Each case must get its corpus
 * verdict.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyChainWithTrust } from '../../../../src/transport/responseSigning/chain/verifyChain'
import { bytes, useNodeWebCrypto } from './corpus'

/** The rule codes that the chain verifier reports. */
const CHAIN_RULES = new Set([
  'certificate-encoding',
  'certificate-serial',
  'certificate-size',
  'certificate-time',
  'chain-count',
  'chain-link',
  'chain-name',
  'chain-root',
  'critical-extension',
  'intermediate-basic-constraints',
  'intermediate-eku',
  'intermediate-path-length',
  'key-identifier',
  'leaf-basic-constraints',
  'leaf-eku',
  'leaf-lifetime',
  'leaf-san',
  'leaf-site-host',
  'name-constraints',
  'name-constraints-permitted',
  'root-eku',
  'unsupported-constraint',
])
/** The number of cases that the filter below selects from the pinned corpus. */
const CHAIN_CASES = 120

interface Case {
  id: string
  now?: number
  site: string
  anchor_der_base64?: string
  response: { headers: Array<[string, string]> }
  expected_accept: boolean
  rejection_reason: string | null
}
const corpus = JSON.parse(
  readFileSync(join(__dirname, '../../../ffe-response-signing-v1-data/response-signing/v1/corpus.json'), 'utf8')
) as { now: number; anchor_der_base64: string; cases: Case[] }

function header(vector: Case, name: string): string | undefined {
  return vector.response.headers.find(([key]) => key.toLowerCase() === name)?.[1]
}
/** The `created` and `expires` parameters of the `feature-flags` member of Signature-Input. */
function proofWindow(signatureInput: string) {
  const member = signatureInput.slice(signatureInput.indexOf('feature-flags='))
  return { created: Number(/created=(\d+)/.exec(member)?.[1]), expires: Number(/expires=(\d+)/.exec(member)?.[1]) }
}

const cases = corpus.cases.filter(
  (vector) =>
    (vector.expected_accept || CHAIN_RULES.has(vector.rejection_reason ?? '')) &&
    header(vector, 'x-datadog-feature-flags-signing-certificate') !== undefined &&
    header(vector, 'x-datadog-feature-flags-signing-chain') !== undefined &&
    header(vector, 'signature-input') !== undefined
)

useNodeWebCrypto()

test('the filter selects the expected cases', () => {
  expect(cases).toHaveLength(CHAIN_CASES)
  expect(cases.map(({ id }) => id)).toEqual(
    expect.arrayContaining(['valid-current', 'nonminimal-nested-integer', 'nonminimal-subject-integer'])
  )
})

test.each(cases.map((vector) => [vector.id, vector] as const))('%s', async (_, vector) => {
  const chain = header(vector, 'x-datadog-feature-flags-signing-chain')!
  const result = await verifyChainWithTrust(
    bytes(header(vector, 'x-datadog-feature-flags-signing-certificate')!),
    chain === '' ? [] : chain.split(',').map((entry) => bytes(entry.trim())),
    { roots: [vector.anchor_der_base64 ?? corpus.anchor_der_base64], host: `ff-cdn.${vector.site}` },
    vector.now ?? corpus.now,
    proofWindow(header(vector, 'signature-input')!)
  )
  expect(result.ok ? 'accept' : result.rule).toBe(vector.expected_accept ? 'accept' : vector.rejection_reason)
})
