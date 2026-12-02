/**
 * Response signing (the RFC 9421 profile, public name v1) through the provider and the fetcher: the request headers,
 * debug logs and the edge's signing-skipped header. `provider.spec.ts` covers the provider states.
 */
import { webcrypto } from 'node:crypto'
import { TextDecoder, TextEncoder } from 'node:util'
import * as browserCore from '@datadog/browser-core'
import { display } from '@datadog/browser-core'
import type { DebugLogger } from '../../../src/debug'
import type { FlaggingInitConfiguration } from '../../../src/domain/configuration'
import { DatadogProvider } from '../../../src/openfeature/provider'
import { enableResponseSigning } from '../../../src/signing'
import { createResponseSigningController } from '../../../src/transport/responseSigning/controller'
import { setBuildFloorForTests } from '../../../src/transport/responseSigning/exchange'
import { forgetHighWaterMarks } from '../../../src/transport/responseSigning/minimumNotBefore'
import { BUILD_FLOOR, type SigningRequest } from '../../../src/transport/responseSigning/protocol'
import { unregisterResponseSigningForTests } from '../../../src/transport/responseSigning/registry'
import { FIXTURE_NOW, loadCredential, ROOT_A } from './chainFixtures'
import { type SignOptions, signResponse } from './rfc9421Fixtures'

// The app opts in to response signing through the signing entry point.
beforeAll(() => enableResponseSigning())
afterAll(() => unregisterResponseSigningForTests())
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
/** A fake edge: it reads the SDK's request as sent and signs it with the independent test signer. */
function edge(options: SignOptions = {}, change?: (signed: ReturnType<typeof signResponse>) => void) {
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
    const signed = signResponse(request, credential, { body: payload, nonce, ...options })
    change?.(signed)
    return response(signed)
  })
}

test('the request has Accept-Signature and Content-Digest, and no transcript headers', async () => {
  global.fetch = edge()
  const subject = provider('required')
  await subject.initialize(context)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
  const [[, init]] = assignmentCalls()
  const headers = new Headers(init.headers)
  expect(headers.get('accept-signature')).toMatch(
    /^ffe=\("@status" .*;nonce="[0-9a-f]{32}";tag="datadog\.feature-flags\.precomputed-assignments\.v1";alg="ecdsa-p256-sha256"$/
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

test('required rejects a changed body', async () => {
  global.fetch = edge({}, (signed) => {
    signed.body = new TextEncoder().encode(payload.replace('true', 'false'))
  })
  await expect(provider('required').initialize(context)).rejects.toThrow('invalid-signature')
})

test('required rejects a response for another nonce', async () => {
  global.fetch = edge({ nonce: 'ffeeddccbbaa99887766554433221100' })
  await expect(provider('required').initialize(context)).rejects.toThrow('invalid-proof')
})

test('observe accepts an unsigned response with one missing-proof warning', async () => {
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

test('debug logs report the rule code, and errors report only the shared reason code', async () => {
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
  expect(events).toContainEqual(['signing.prepared', { mode: 'observe', noncePresent: true, protocol: 'v1' }])
  expect(events).toContainEqual([
    'signing.failed',
    expect.objectContaining({ reason: 'invalid-proof', rule: 'parameter-nonce', action: 'continue_unverified' }),
  ])
})

describe('the edge signing-skipped header', () => {
  function observed() {
    const events: Array<[string, unknown]> = []
    const debug: DebugLogger = {
      enabled: true,
      event: (name, fields) => events.push([name, fields?.()]),
      child: () => debug,
    }
    return { events, debug }
  }
  async function exchange(mode: 'observe' | 'required', skipped: string, debug: DebugLogger) {
    const signing = createResponseSigningController(
      { mode, trustedRootCertificates: [ROOT_A] },
      { site: 'datad0g.com' },
      debug
    )!
    const request = await signing.prepare(
      'https://preview.ff-cdn.datad0g.com/precompute-assignments',
      { 'content-type': 'application/json', 'dd-client-token': 'pub' },
      '{}',
      debug
    )
    global.fetch = edge({}, (signed) => {
      signed.headers.delete('signature-input')
      signed.headers.delete('signature')
      signed.headers.set('x-datadog-feature-flags-signing-skipped', skipped)
    })
    const fetched = await global.fetch(request!.url, { headers: request!.headers, body: '{}' })
    return signing.read(fetched, request, debug)
  }

  test('observe mode reports the value in debug logs and telemetry, and changes nothing else', async () => {
    jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    const telemetry = jest.spyOn(browserCore, 'addTelemetryDebug').mockImplementation(() => undefined)
    const { events, debug } = observed()
    const result = await exchange('observe', 'request_digest_missing', debug)
    expect(result.proof).toBeUndefined()
    expect(events).toContainEqual(['signing.skipped', { mode: 'observe', signingSkipped: 'request_digest_missing' }])
    expect(events).toContainEqual(['signing.failed', expect.objectContaining({ reason: 'missing-proof' })])
    expect(telemetry).toHaveBeenCalledWith('Flag response signing skipped', { reason: 'request_digest_missing' })
  })
  test('required mode reports the value in debug logs only, and still fails closed', async () => {
    const telemetry = jest.spyOn(browserCore, 'addTelemetryDebug').mockImplementation(() => undefined)
    const { events, debug } = observed()
    await expect(exchange('required', 'request_digest_missing', debug)).rejects.toThrow('missing-proof')
    expect(events).toContainEqual(['signing.skipped', { mode: 'required', signingSkipped: 'request_digest_missing' }])
    expect(telemetry).not.toHaveBeenCalled()
  })
  test('a value that is not a short token is reported as invalid-value', async () => {
    jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    jest.spyOn(browserCore, 'addTelemetryDebug').mockImplementation(() => undefined)
    const { events, debug } = observed()
    await exchange('observe', 'Bearer secret value', debug)
    expect(events).toContainEqual(['signing.skipped', { mode: 'observe', signingSkipped: 'invalid-value' }])
  })
})
