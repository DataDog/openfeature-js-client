/**
 * The public option `experimentalResponseSigning`: it builds the signing controller from the endpoint table, so the
 * request to the staging endpoint carries the signing headers and the pin of the bundled staging root.
 */

import { createHash } from 'node:crypto'
import { TextDecoder, TextEncoder } from 'node:util'
import { display } from '@datadog/browser-core'
import { DatadogProvider } from '../../../src/openfeature/provider'
import root from '../../../src/transport/responseSigning/chain/root.json'
import { cryptoBridge } from './webcrypto'

const previousCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
const previousFetch = global.fetch
const payload = JSON.stringify({ data: { attributes: { createdAt: '2026-12-04T00:00:00Z', flags: {} } } })
beforeEach(() => {
  Object.assign(globalThis, { TextEncoder, TextDecoder })
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: cryptoBridge })
  jest.spyOn(display, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  Object.defineProperty(globalThis, 'crypto', previousCrypto)
  global.fetch = previousFetch
  jest.restoreAllMocks()
})

function unsignedFetch() {
  return jest.fn(async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-type': 'application/json' }),
    redirected: false,
    body: null,
    arrayBuffer: async () => new TextEncoder().encode(payload).buffer,
    text: async () => payload,
    json: async () => JSON.parse(payload),
  }))
}
test('observe on the staging site signs the request with the pin of the bundled staging root', async () => {
  global.fetch = unsignedFetch() as unknown as typeof fetch
  const subject = new DatadogProvider({
    site: 'datad0g.com',
    clientToken: 'pub0123456789abcdef0123456789abcdef',
    env: 'staging',
    enableExposureLogging: false,
    enableFlagEvaluationTracking: false,
    enableRumFeatureFlagTracking: false,
    experimentalResponseSigning: { mode: 'observe' },
  })
  await subject.initialize({ targetingKey: 'user-1' })
  const calls = (global.fetch as jest.Mock).mock.calls.filter(
    ([url]) => !new URL(String(url)).pathname.startsWith('/api/v2/')
  )
  expect(calls).toHaveLength(1)
  const [url, init] = calls[0]
  const sent = new URL(String(url))
  expect(sent.origin + sent.pathname).toBe('https://preview.ff-cdn.datad0g.com/precompute-assignments')
  const headers = new Headers(init.headers)
  expect(headers.get('accept-signature')).toMatch(/^feature-flags=\(/)
  expect(headers.get('content-digest')).toMatch(/^sha-256=:/)
  const der = Buffer.from(root.certificateDerBase64, 'base64')
  const pin = createHash('sha256')
    .update(new (require('node:crypto').X509Certificate)(der).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64')
  expect(headers.get('x-dd-feature-flags-signing')).toBe(`profiles=("feature-flags-v1"), anchors=(:${pin}:)`)
  await subject.onClose()
})

test('mode off sends an ordinary request', async () => {
  global.fetch = unsignedFetch() as unknown as typeof fetch
  const subject = new DatadogProvider({
    site: 'datad0g.com',
    clientToken: 'pub0123456789abcdef0123456789abcdef',
    enableExposureLogging: false,
    enableFlagEvaluationTracking: false,
    enableRumFeatureFlagTracking: false,
    experimentalResponseSigning: { mode: 'off' },
  })
  await subject.initialize({ targetingKey: 'user-1' })
  const calls = (global.fetch as jest.Mock).mock.calls.filter(
    ([url]) => !new URL(String(url)).pathname.startsWith('/api/v2/')
  )
  const headers = new Headers(calls[0][1].headers)
  expect(headers.has('accept-signature')).toBe(false)
  expect(headers.has('x-dd-feature-flags-signing')).toBe(false)
  await subject.onClose()
})

test('required on a proxy endpoint fails closed without an assignment request', async () => {
  jest.spyOn(display, 'error').mockImplementation(() => undefined)
  global.fetch = unsignedFetch() as unknown as typeof fetch
  const subject = new DatadogProvider({
    site: 'datad0g.com',
    flaggingProxy: 'https://flags-proxy.example',
    clientToken: 'pub0123456789abcdef0123456789abcdef',
    enableExposureLogging: false,
    enableFlagEvaluationTracking: false,
    enableRumFeatureFlagTracking: false,
    experimentalResponseSigning: { mode: 'required' },
  })
  await expect(subject.initialize({ targetingKey: 'user-1' })).rejects.toThrow('unsupported-site')
  const calls = (global.fetch as jest.Mock).mock.calls.filter(
    ([url]) => !new URL(String(url)).pathname.startsWith('/api/v2/')
  )
  expect(calls).toHaveLength(0)
  await subject.onClose()
})

test.each([[{ mode: 'Observe' }], [{}], [true]])(
  'an invalid experimentalResponseSigning %j names the option',
  (value) => {
    expect(
      () =>
        new DatadogProvider({
          site: 'datad0g.com',
          clientToken: 'pub0123456789abcdef0123456789abcdef',
          enableExposureLogging: false,
          enableFlagEvaluationTracking: false,
          enableRumFeatureFlagTracking: false,
          experimentalResponseSigning: value as never,
        })
    ).toThrow('experimentalResponseSigning.mode must be off, observe, or required')
  }
)
