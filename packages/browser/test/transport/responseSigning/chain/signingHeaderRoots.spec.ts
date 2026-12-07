/** @jest-environment node */
/** The header value with several roots, an undecodable root and no WebCrypto (PROFILE.md: one anchor per pinned root, in pin order). */
import { createHash, X509Certificate } from 'node:crypto'
import { signingHeaderValue } from '../../../../src/transport/responseSigning/chain/signingHeader'
import stagingRoot from '../../../../src/transport/responseSigning/chain/staging-root.json'
import { loadCases, useNodeWebCrypto } from './corpus'

const corpusRoot = loadCases('v1-rc-profile.json').find(({ name }) => name === 'rc_valid')!.root_b64
const mockRoots: string[] = []
jest.mock('../../../../src/transport/responseSigning/chain/endpoints', () => ({
  chainTrustForEndpoint: () => ({ roots: mockRoots, host: 'ff-cdn.datad0g.com' }),
}))
const pin = (base64: string) =>
  createHash('sha256')
    .update(new X509Certificate(Buffer.from(base64, 'base64')).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64')
const ENDPOINT = new URL('https://preview.ff-cdn.datad0g.com/precompute-assignments')

useNodeWebCrypto()

test('one anchor per decodable root, in pin order, separated by one space; an undecodable root is skipped', async () => {
  mockRoots.splice(0, mockRoots.length, stagingRoot.certificateDerBase64, 'not base64', corpusRoot)
  expect(await signingHeaderValue(ENDPOINT)).toBe(
    `profiles=("feature-flags-v1"), anchors=(:${pin(stagingRoot.certificateDerBase64)}: :${pin(corpusRoot)}:)`
  )
})

test('no value when no root decodes', async () => {
  mockRoots.splice(0, mockRoots.length, 'not base64')
  expect(await signingHeaderValue(ENDPOINT)).toBeUndefined()
})

test('no value without WebCrypto', async () => {
  mockRoots.splice(0, mockRoots.length, stagingRoot.certificateDerBase64)
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined })
  try {
    expect(await signingHeaderValue(ENDPOINT)).toBeUndefined()
  } finally {
    Object.defineProperty(globalThis, 'crypto', descriptor)
  }
})
