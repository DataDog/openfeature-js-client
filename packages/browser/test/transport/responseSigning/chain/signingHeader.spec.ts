/** @jest-environment node */
import {
  SIGNING_HEADER,
  signingHeaderValue,
  signingHeaderValueForTrust,
} from '../../../../src/transport/responseSigning/chain/signingHeader'
import stagingRoot from '../../../../src/transport/responseSigning/chain/staging-root.json'
import { useNodeWebCrypto } from './corpus'

useNodeWebCrypto()

test('the x-dd-feature-flags-signing value for staging has the feature-flags-v1 profile and the staging root pin', async () => {
  expect(SIGNING_HEADER).toBe('x-dd-feature-flags-signing')
  // openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64
  expect(await signingHeaderValue(new URL('https://preview.ff-cdn.datad0g.com/precompute-assignments'))).toBe(
    'profiles=("feature-flags-v1"), anchors=(:EoLx84y3B5Ke2u6ov97oxdDe6gmG4tf9xlNDhPfOghY=:)'
  )
})

test('an endpoint without trust has no x-dd-feature-flags-signing value', async () => {
  expect(await signingHeaderValue(new URL('https://proxy.example.com/precompute-assignments'))).toBeUndefined()
})

test('a bundled root that is not base64 or has bad DER gets no pin', async () => {
  const host = 'preview.ff-cdn.datad0g.com'
  expect(
    await signingHeaderValueForTrust({ roots: ['not base64', 'AAAA', stagingRoot.certificateDerBase64], host })
  ).toBe('profiles=("feature-flags-v1"), anchors=(:EoLx84y3B5Ke2u6ov97oxdDe6gmG4tf9xlNDhPfOghY=:)')
  expect(await signingHeaderValueForTrust({ roots: ['not base64', 'AAAA'], host })).toBeUndefined()
})
