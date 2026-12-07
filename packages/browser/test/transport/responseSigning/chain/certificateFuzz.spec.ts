/** @jest-environment node */
/**
 * A seeded fuzz test of the certificate parser and the chain verifier. Each input is a corpus certificate with random
 * mutations, or random bytes. The property: the parser accepts or throws ChainError, and the verifier returns a result.
 * They never throw another error type. The seed is fixed, so a failure repeats. Set FUZZ_SEED and FUZZ_RUNS to explore.
 */
import { ChainError, parseCertificate } from '../../../../src/transport/responseSigning/chain/certificate'
import { verifyChainWithTrust } from '../../../../src/transport/responseSigning/chain/verifyChain'
import { bytes, loadCases, useNodeWebCrypto } from './corpus'

const SEED = Number(process.env.FUZZ_SEED ?? 0x5eed)
const RUNS = Number(process.env.FUZZ_RUNS ?? 4000)

/** mulberry32: a small seeded PRNG. */
function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const base = loadCases('v1-rc-profile.json').find(({ name }) => name === 'rc_valid')!
const corpus = [base.leaf_b64, ...base.intermediates_b64, base.root_b64].map(bytes)

/** One to four mutations of a corpus certificate, or random bytes. */
function mutate(next: () => number): Uint8Array {
  const pick = (n: number) => Math.floor(next() * n)
  if (next() < 0.05) return Uint8Array.from({ length: pick(64) }, () => pick(256))
  let mutated = Array.from(corpus[pick(corpus.length)])
  // The EC point after `03 42 00 04`: a change keeps the DER valid but moves the point off the curve.
  const point = Buffer.from(mutated).indexOf(Buffer.from([0x03, 0x42, 0x00, 0x04])) + 4
  for (let count = 1 + pick(4); count > 0; count--) {
    const at = pick(mutated.length)
    switch (pick(8)) {
      case 7:
        mutated[point + pick(64)] ^= 1 << pick(8)
        break
      case 0:
        mutated[at] ^= 1 << pick(8)
        break
      case 1:
        mutated[at] = pick(256)
        break
      case 2:
        mutated.splice(at, 0, pick(256))
        break
      case 3:
        mutated.splice(at, 1 + pick(4))
        break
      case 4:
        mutated = mutated.slice(0, at)
        break
      // A length byte: long forms, indefinite length and large values.
      case 5:
        mutated[at] = [0x80, 0x81, 0x82, 0x83, 0x84, 0xff, 0x7f, 0x00][pick(8)]
        break
      default:
        // Duplicate a slice, so that structures nest or repeat.
        mutated.splice(at, 0, ...mutated.slice(at, at + pick(64)))
    }
  }
  return Uint8Array.from(mutated)
}

useNodeWebCrypto()

test(`parseCertificate throws only ChainError on ${RUNS} malformed inputs (seed ${SEED})`, () => {
  const next = random(SEED)
  const roles = ['leaf', 'intermediate', 'anchor'] as const
  let accepted = 0
  for (let run = 0; run < RUNS; run++) {
    try {
      parseCertificate(mutate(next), roles[run % roles.length])
      accepted++
    } catch (error) {
      if (!(error instanceof ChainError)) throw error
    }
  }
  // Most mutations break the DER. A few, for example in a signature value, keep it valid.
  expect(accepted).toBeLessThan(RUNS / 2)
})

test('verifyChainWithTrust returns a result, and never throws, when one chain certificate is malformed', async () => {
  const next = random(SEED + 1)
  const runs = Math.min(RUNS, 600)
  let accepted = 0
  for (let run = 0; run < runs; run++) {
    const position = run % corpus.length
    const parts = corpus.map((der, index) => (index === position ? mutate(next) : der))
    const root = Buffer.from(parts[3]).toString('base64')
    const result = await verifyChainWithTrust(
      parts[0],
      parts.slice(1, 3),
      { roots: [root], host: `ff-cdn.${base.site}` },
      base.now,
      { created: base.created, expires: base.expires }
    )
    if (result.ok) accepted++
    else expect(['invalid-certificate', 'expired-proof']).toContain(result.reason)
  }
  expect(accepted).toBeLessThan(runs / 2)
  // Hundreds of WebCrypto verifications: the default 5 s is too short on a loaded CI runner.
}, 60_000)
