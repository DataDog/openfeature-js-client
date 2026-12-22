/** @jest-environment node */
/**
 * The response-signing build floor: its value, and the clamp that checks a response at max(now, build floor).
 * Release builds set the floor from the release commit; `scripts/lib/buildEnv.test.js` checks that value.
 */
import { setBuildFloorForTests, verifySignedResponse } from '../../../src/transport/responseSigning/exchange'
import { forgetHighWaterMarks } from '../../../src/transport/responseSigning/minimumNotBefore'
import { BUILD_FLOOR } from '../../../src/transport/responseSigning/protocol'
import { FIXTURE_NOW, loadCredential, ROOT_A } from './chainFixtures'
import { signingRequest, signResponse } from './rfc9421Fixtures'

const credential = loadCredential('two-intermediates')
const TRUST = { roots: [ROOT_A], host: 'ff-cdn.datad0g.com' }
const URL = 'https://compute.ff-cdn.datad0g.com/precompute-assignments'

beforeEach(() => forgetHighWaterMarks())
afterEach(() => setBuildFloorForTests(BUILD_FLOOR))

test('BUILD_FLOOR is whole Unix seconds, not later than now', () => {
  expect(Number.isInteger(BUILD_FLOOR)).toBe(true)
  expect(BUILD_FLOOR).toBeGreaterThanOrEqual(0)
  expect(BUILD_FLOOR).toBeLessThanOrEqual(Math.floor(Date.now() / 1000))
})

describe('the build floor clamp', () => {
  const seam = signingRequest({ url: URL })
  const request = { ...seam, headers: new Headers(seam.fieldLines.map(([name, value]) => [name, value])) }
  // The proof is valid from FIXTURE_NOW for 300 seconds.
  const response = signResponse(seam, credential)

  test('accepts a valid response when the floor is before the device clock', async () => {
    setBuildFloorForTests(0)
    await expect(verifySignedResponse(request, response, TRUST, FIXTURE_NOW)).resolves.toMatchObject({
      issuedAt: FIXTURE_NOW,
      effectiveVerifiedAt: FIXTURE_NOW,
    })
  })

  test('checks the response at the floor when the device clock is earlier', async () => {
    setBuildFloorForTests(FIXTURE_NOW + 3600)
    await expect(verifySignedResponse(request, response, TRUST, FIXTURE_NOW)).rejects.toThrow('expired-proof')
  })
})
