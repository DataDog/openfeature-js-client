/**
 * Response signing v2 through the provider and the fetcher: the default protocol of this prototype.
 * The v1 provider tests in `provider.spec.ts` pin protocolVersion 1.
 */
import { webcrypto } from 'node:crypto'
import { TextDecoder, TextEncoder } from 'node:util'
import { display } from '@datadog/browser-core'
import type { DebugLogger } from '../../../src/debug'
import type { FlaggingInitConfiguration } from '../../../src/domain/configuration'
import { DatadogProvider } from '../../../src/openfeature/provider'
import { fetchPrecomputedConfiguration } from '../../../src/transport/fetchConfiguration'
import { createResponseSigningController } from '../../../src/transport/responseSigning/controller'
import { setBuildFloorForTests } from '../../../src/transport/responseSigning/exchange'
import { forgetHighWaterMarks } from '../../../src/transport/responseSigning/minimumNotBefore'
import { BUILD_FLOOR, type SigningRequest } from '../../../src/transport/responseSigning/protocol'
import { FIXTURE_NOW, loadCredential, ROOT_A } from './chainFixtures'
import { type SignOptions, signV2 } from './rfc9421Fixtures'

beforeAll(() => setBuildFloorForTests(0))
afterAll(() => setBuildFloorForTests(BUILD_FLOOR))

const credential = loadCredential('two-intermediates')
const context = { targetingKey: 'user-123' }
const payload = JSON.stringify({
  data: {
    attributes: {
      createdAt: '2026-10-27T09:00:00Z',
      flags: {
        critical: {
          allocationKey: 'allocation',
          variationKey: 'on',
          variationType: 'boolean',
          variationValue: true,
          reason: 'TARGETING_MATCH',
          doLog: false,
        },
      },
    },
  },
})
const defaultOptions: FlaggingInitConfiguration = {
  site: 'datad0g.com',
  clientToken: 'token-a',
  env: 'production',
  applicationId: 'app-a',
  enableExposureLogging: false,
  enableFlagEvaluationTracking: false,
  enableRumFeatureFlagTracking: false,
}
const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
const previousCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
const previousFetch = global.fetch
const providers: DatadogProvider[] = []
function bytes(value: ArrayBuffer | ArrayBufferView): Buffer<ArrayBuffer> {
  return ArrayBuffer.isView(value)
    ? Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
    : Buffer.from(new Uint8Array(value))
}
// jsdom realms: copy the bytes into Node buffers before WebCrypto reads them.
const cryptoBridge = {
  getRandomValues: (array: Uint8Array) => {
    array.set(webcrypto.getRandomValues(Buffer.alloc(array.length)))
    return array
  },
  subtle: {
    digest: (algorithm: AlgorithmIdentifier, data: ArrayBuffer) => webcrypto.subtle.digest(algorithm, bytes(data)),
    importKey: (
      format: 'raw',
      data: ArrayBuffer,
      algorithm: EcKeyImportParams,
      extractable: boolean,
      usages: KeyUsage[]
    ) => webcrypto.subtle.importKey(format, bytes(data), algorithm, extractable, usages),
    verify: (algorithm: EcdsaParams, key: CryptoKey, signature: ArrayBuffer, data: ArrayBuffer) =>
      webcrypto.subtle.verify(algorithm, key, bytes(signature), bytes(data)),
  },
}
beforeEach(() => {
  forgetHighWaterMarks()
  Object.assign(globalThis, { TextEncoder, TextDecoder })
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: cryptoBridge })
  jest.spyOn(Date, 'now').mockReturnValue(FIXTURE_NOW * 1000)
})
afterEach(async () => {
  for (const provider of providers.splice(0)) await provider.onClose()
  Object.defineProperty(globalThis, 'crypto', previousCrypto)
  global.fetch = previousFetch
  jest.restoreAllMocks()
})

function provider(mode: 'observe' | 'required') {
  const result = new DatadogProvider({
    ...defaultOptions,
    experimentalResponseSigning: { mode, trustedRootCertificates: [ROOT_A] },
  })
  providers.push(result)
  return result
}
function assignmentCalls() {
  return (global.fetch as jest.Mock).mock.calls.filter(([url]) => !new URL(String(url)).pathname.startsWith('/api/v2/'))
}
function response(signed: { status: number; headers: Headers; body: Uint8Array }): Response {
  const text = new TextDecoder().decode(signed.body)
  return {
    ok: true,
    status: signed.status,
    statusText: 'OK',
    headers: signed.headers,
    redirected: false,
    body: null,
    arrayBuffer: async () => new Uint8Array(signed.body).buffer,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as Response
}
/** A fake edge: it reads the SDK's request as sent and signs it with the independent v2 signer. */
function edge(options: SignOptions = {}, change?: (signed: ReturnType<typeof signV2>) => void) {
  return jest.fn(async (url: RequestInfo | URL, init: RequestInit = {}) => {
    const lines: Array<[string, string]> = []
    new Headers(init.headers).forEach((value, name) => {
      lines.push([name, value])
    })
    const request: SigningRequest = {
      url: String(url),
      method: 'POST',
      headers: new Headers(init.headers),
      body: new TextEncoder().encode(init.body as string),
      fieldLines: lines,
    }
    const nonce = /nonce="([0-9a-f]{32})"/.exec(request.headers.get('accept-signature') ?? '')?.[1]
    const signed = signV2(request, credential, { body: payload, nonce, ...options })
    change?.(signed)
    return response(signed)
  })
}

test('the default protocol is v2: the request has Accept-Signature and Content-Digest, and no v1 headers', async () => {
  global.fetch = edge()
  const subject = provider('required')
  await subject.initialize(context)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
  const [[, init]] = assignmentCalls()
  const headers = new Headers(init.headers)
  expect(headers.get('accept-signature')).toMatch(
    /^ffe=\("@status" .*;nonce="[0-9a-f]{32}";tag="datadog\.feature-flags\.precomputed-assignments\.v2";alg="ecdsa-p256-sha256"$/
  )
  expect(headers.get('content-digest')).toMatch(/^sha-256=:[A-Za-z0-9+/]{43}=:$/)
  for (const name of [
    'x-datadog-feature-flags-signature-version',
    'x-datadog-feature-flags-request-nonce',
    'x-datadog-feature-flags-signed-headers',
  ])
    expect(headers.get(name)).toBeNull()
  expect(headers.get('x-dd-feature-flags-capabilities') ?? '').not.toContain('response-signing-v1')
})

test('required v2 rejects a changed body', async () => {
  global.fetch = edge({}, (signed) => {
    signed.body = new TextEncoder().encode(payload.replace('true', 'false'))
  })
  await expect(provider('required').initialize(context)).rejects.toThrow('invalid-signature')
})

test('required v2 rejects a response for another nonce', async () => {
  global.fetch = edge({ nonce: 'ffeeddccbbaa99887766554433221100' })
  await expect(provider('required').initialize(context)).rejects.toThrow('invalid-proof')
})

test('observe v2 accepts an unsigned response with one missing-proof warning', async () => {
  const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
  global.fetch = edge({}, (signed) => {
    signed.headers.delete('signature-input')
    signed.headers.delete('signature')
  })
  const subject = provider('observe')
  await subject.initialize(context)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
  expect(warn.mock.calls.filter(([message]) => String(message).includes('(missing-proof)'))).toHaveLength(1)
})

test('protocolVersion 1 still sends the v1 opt-in headers', async () => {
  global.fetch = jest.fn().mockRejectedValue(new Error('stop'))
  await expect(
    fetchPrecomputedConfiguration({
      ...defaultOptions,
      env: 'production',
      context,
      experimentalResponseSigning: { mode: 'observe', trustedRootCertificates: [ROOT_A], protocolVersion: 1 },
    })
  ).rejects.toThrow('stop')
  const headers = new Headers(assignmentCalls()[0][1].headers)
  expect(headers.get('x-datadog-feature-flags-signature-version')).toBe('1')
  expect(headers.get('accept-signature')).toBeNull()
})

test('an invalid protocolVersion fails at construction', () => {
  expect(() =>
    createResponseSigningController({ mode: 'observe', protocolVersion: 3 as 2 }, { site: 'datad0g.com' })
  ).toThrow('Invalid response signing protocol version')
})

test('debug logs report the v2 rule code, and errors report only the shared reason code', async () => {
  const events: Array<[string, unknown]> = []
  const debug: DebugLogger = {
    enabled: true,
    event: (name, fields) => events.push([name, fields?.()]),
    child: () => debug,
  }
  const signing = createResponseSigningController(
    { mode: 'observe', trustedRootCertificates: [ROOT_A] },
    { site: 'datad0g.com' },
    debug
  )!
  jest.spyOn(display, 'warn').mockImplementation(() => undefined)
  const request = await signing.prepare(
    'https://preview.ff-cdn.datad0g.com/precompute-assignments',
    { 'content-type': 'application/json', 'dd-client-token': 'pub' },
    '{}',
    debug
  )
  global.fetch = edge({ nonce: 'ffeeddccbbaa99887766554433221100' })
  const fetched = await global.fetch(request!.url, { headers: request!.headers, body: '{}' })
  await signing.read(fetched, request, debug)
  expect(events).toContainEqual(['signing.prepared', { mode: 'observe', noncePresent: true, version: 2 }])
  expect(events).toContainEqual([
    'signing.failed',
    expect.objectContaining({ reason: 'invalid-proof', rule: 'parameter-nonce', action: 'continue_unverified' }),
  ])
})
