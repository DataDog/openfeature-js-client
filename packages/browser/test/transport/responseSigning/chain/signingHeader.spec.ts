/** @jest-environment node */
import { SIGNING_HEADER, signingHeaderValue } from '../../../../src/transport/responseSigning/chain/signingHeader'
import { useNodeWebCrypto } from './corpus'

useNodeWebCrypto()

test('the dd-ffe-signing value for the staging endpoint has the ffe-v1 profile and the staging root pin', async () => {
  expect(SIGNING_HEADER).toBe('dd-ffe-signing')
  // openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64
  expect(await signingHeaderValue(new URL('https://preview.ff-cdn.datad0g.com/precompute-assignments'))).toBe(
    'profiles=("ffe-v1"), anchors=(:3ujO5rUEw4vgI4KKr00NYc9q4ZJJszrtzCNUt9HQzQc=:)'
  )
})

test('an endpoint without trust has no dd-ffe-signing value', async () => {
  expect(await signingHeaderValue(new URL('https://proxy.example.com/precompute-assignments'))).toBeUndefined()
})
