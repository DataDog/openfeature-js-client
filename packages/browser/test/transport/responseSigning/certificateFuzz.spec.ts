/** @jest-environment node */
/**
 * A seeded fuzz test of the certificate parser and the chain verifier. Each input is a fixture certificate with
 * random mutations, or random bytes. The property: the verifier either accepts or throws ResponseVerificationError.
 * It never throws another error type. The seed is fixed, so a failure repeats. Set FUZZ_SEED and FUZZ_RUNS to explore.
 */
import { webcrypto } from 'node:crypto'
import { TextDecoder, TextEncoder } from 'node:util'
import { setBuildFloorForTests } from '../../../src/transport/responseSigning/exchange'
import { BUILD_FLOOR, ResponseVerificationError } from '../../../src/transport/responseSigning/protocol'
import { verifyResponse } from '../../../src/transport/responseSigning/rfc9421'
import { parseCertificate } from '../../../src/transport/responseSigning/verification'
import { FIXTURE_NOW, loadCredential, ROOT_A } from './chainFixtures'
import { signingRequest, signResponse } from './rfc9421Fixtures'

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

const credential = loadCredential('two-intermediates')
const corpus = [credential.leafBase64, ...credential.intermediatesBase64, ROOT_A].map(
  (value) => new Uint8Array(Buffer.from(value, 'base64'))
)

/** One to four mutations of a fixture certificate, or random bytes. */
function mutate(next: () => number): Uint8Array {
  const pick = (n: number) => Math.floor(next() * n)
  if (next() < 0.05) return Uint8Array.from({ length: pick(64) }, () => pick(256))
  let bytes = Array.from(corpus[pick(corpus.length)])
  // The EC point after `03 42 00 04`: a change keeps the DER valid but moves the point off the curve.
  const point = Buffer.from(bytes).indexOf(Buffer.from([0x03, 0x42, 0x00, 0x04])) + 4
  for (let count = 1 + pick(4); count > 0; count--) {
    const at = pick(bytes.length)
    switch (pick(8)) {
      case 7:
        bytes[point + pick(64)] ^= 1 << pick(8)
        break
      case 0:
        bytes[at] ^= 1 << pick(8)
        break
      case 1:
        bytes[at] = pick(256)
        break
      case 2:
        bytes.splice(at, 0, pick(256))
        break
      case 3:
        bytes.splice(at, 1 + pick(4))
        break
      case 4:
        bytes = bytes.slice(0, at)
        break
      // A length byte: long forms, indefinite length and large values.
      case 5:
        bytes[at] = [0x80, 0x81, 0x82, 0x83, 0x84, 0xff, 0x7f, 0x00][pick(8)]
        break
      default:
        // Duplicate a slice, so that structures nest or repeat.
        bytes.splice(at, 0, ...bytes.slice(at, at + pick(64)))
    }
  }
  return Uint8Array.from(bytes)
}

function expectOnlyVerificationErrors(run: () => unknown) {
  try {
    run()
  } catch (error) {
    if (!(error instanceof ResponseVerificationError)) throw error
  }
}

beforeAll(() => {
  setBuildFloorForTests(0)
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto })
  Object.assign(globalThis, { TextEncoder, TextDecoder })
})
afterAll(() => setBuildFloorForTests(BUILD_FLOOR))

test(`parseCertificate throws only ResponseVerificationError on ${RUNS} malformed inputs (seed ${SEED})`, () => {
  const next = random(SEED)
  const roles = ['leaf', 'intermediate', 'anchor'] as const
  let accepted = 0
  for (let run = 0; run < RUNS; run++) {
    const der = mutate(next)
    const role = roles[run % roles.length]
    expectOnlyVerificationErrors(() => {
      parseCertificate(der, role)
      accepted++
    })
  }
  // Most mutations break the DER. A few, for example in a signature value, keep it valid.
  expect(accepted).toBeLessThan(RUNS / 2)
})

test(
  'verifyResponse rejects only with ResponseVerificationError when a chain certificate is malformed',
  async () => {
    const next = random(SEED + 1)
    const request = signingRequest()
    const runs = Math.max(1, Math.floor(RUNS / 10))
    for (let run = 0; run < runs; run++) {
      const position = run % 3
      const der = mutate(next)
      const base64 = Buffer.from(der).toString('base64')
      const signer = {
        ...credential,
        leafBase64: position === 0 ? base64 : credential.leafBase64,
        intermediatesBase64: credential.intermediatesBase64.map((value, index) =>
          index === position - 1 ? base64 : value
        ),
      }
      let response: ReturnType<typeof signResponse>
      try {
        response = signResponse(request, signer)
      } catch {
        continue
      }
      try {
        await verifyResponse(request, response, [ROOT_A], 'ff-cdn.datad0g.com', FIXTURE_NOW)
      } catch (error) {
        if (!(error instanceof ResponseVerificationError)) throw error
      }
    }
  },
  5_000 + RUNS * 5
)
