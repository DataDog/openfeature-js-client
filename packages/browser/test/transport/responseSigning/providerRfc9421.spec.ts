/**
 * Response signing (the RFC 9421 profile, public name v1) through the provider and the fetcher: the request headers,
 * debug logs and the edge's signing-skipped header. `provider.spec.ts` covers the provider states.
 */
import { TextDecoder, TextEncoder } from 'node:util'
import * as browserCore from '@datadog/browser-core'
import { display } from '@datadog/browser-core'
import { ProviderStatus } from '@openfeature/web-sdk'
import { IndexedDBFlagsCache } from '../../../src/cache/indexeddb-flags-cache'
import type { DebugLogger } from '../../../src/debug'
import type { FlaggingInitConfiguration } from '../../../src/domain/configuration'
import { DatadogProvider } from '../../../src/openfeature/provider'
import { setBuildFloorForTests } from '../../../src/transport/responseSigning/exchange'
import { forgetHighWaterMarks } from '../../../src/transport/responseSigning/minimumNotBefore'
import { BUILD_FLOOR } from '../../../src/transport/responseSigning/protocol'
import type { SigningRequest } from '../../../src/transport/responseSigning/rfc9421'
import { createResponseSigningController } from '../../../src/transport/responseSigning/signingController'
import { deferred } from '../../cache/indexeddb-test-helpers'
import { FIXTURE_NOW, loadCredential, ROOT_A } from './chainFixtures'
import { type SignOptions, signResponse } from './rfc9421Fixtures'
import { cryptoBridge } from './webcrypto'

beforeAll(() => setBuildFloorForTests(0))
afterAll(() => setBuildFloorForTests(BUILD_FLOOR))

const credential = loadCredential('two-intermediates')
const TRUST = { roots: [ROOT_A], host: 'ff-cdn.datad0g.com' }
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

function provider(mode: 'observe' | 'required', extra: Partial<FlaggingInitConfiguration> = {}) {
  const result = new DatadogProvider({
    ...defaultOptions,
    ...extra,
    internalResponseSigning: { mode, trust: TRUST },
  } as FlaggingInitConfiguration)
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
      body: new TextEncoder().encode(init.body as string),
      fieldLines: lines,
    }
    const nonce = /nonce="([0-9a-f]{32})"/.exec(new Headers(init.headers).get('accept-signature') ?? '')?.[1]
    const signed = signResponse(request, credential, { body: payload, nonce, ...options })
    change?.(signed)
    return response(signed)
  })
}

function holdFirstAssignment() {
  const started = deferred<AbortSignal | null | undefined>()
  const release = deferred<void>()
  const send = edge()
  global.fetch = edge().mockImplementationOnce(async (url, init) => {
    started.resolve(init?.signal)
    await release.promise
    return send(url, init)
  })
  return { started: started.promise, release: () => release.resolve() }
}

test('the request has Accept-Signature and Content-Digest, and no transcript headers', async () => {
  global.fetch = edge()
  const subject = provider('required')
  await subject.initialize(context)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
  const [[, init]] = assignmentCalls()
  const headers = new Headers(init.headers)
  expect(headers.get('accept-signature')).toMatch(
    /^feature-flags=\("@status" .*;nonce="[0-9a-f]{32}";tag="datadog\.feature-flags\.precomputed-assignments\.v1";alg="ecdsa-p256-sha256"$/
  )
  expect(headers.get('content-digest')).toMatch(/^sha-256=:[A-Za-z0-9+/]{43}=:$/)
})

test('required refreshes an equal context once the current proof expires', async () => {
  const proofExpiresAt = FIXTURE_NOW + 60
  const refreshedAt = proofExpiresAt + 1
  global.fetch = edge({ now: refreshedAt }).mockImplementationOnce(edge({ expires: proofExpiresAt }))
  const subject = provider('required')

  await subject.initialize(context)
  expect(subject.status).toBe(ProviderStatus.READY)

  jest.mocked(Date.now).mockReturnValue(refreshedAt * 1000)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger)).toMatchObject({
    value: false,
    errorMessage: 'The verified flag configuration proof has expired',
  })
  await subject.onContextChange(context, { ...context })

  expect(assignmentCalls()).toHaveLength(2)
  expect(subject.status).toBe(ProviderStatus.READY)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
})

test('required applies each refresh with NEXT_LAUNCH, so a new proof extends the flags in use', async () => {
  const warn = jest.spyOn(display, 'warn').mockImplementation(() => {})
  const refreshedAt = FIXTURE_NOW + 200
  global.fetch = edge({ now: refreshedAt }).mockImplementationOnce(edge())
  const subject = provider('required', {
    configurationLoadingPolicy: { clientReadyOn: 'FETCH', backgroundUpdates: 'NEXT_LAUNCH' },
  })
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('backgroundUpdates'))
  await subject.initialize(context)
  jest.mocked(Date.now).mockReturnValue(refreshedAt * 1000)
  await subject.onContextChange(context, { ...context })
  // The first proof has expired here.
  jest.mocked(Date.now).mockReturnValue((FIXTURE_NOW + 301) * 1000)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
})

test('required uses IMMEDIATE without a warning when CONFIGURATION selects the default', () => {
  const warn = jest.spyOn(display, 'warn').mockImplementation(() => {})
  const subject = provider('required', { configurationLoadingPolicy: { clientReadyOn: 'CONFIGURATION' } })
  expect(subject['configuration']?.backgroundUpdates).toBe('IMMEDIATE')
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('backgroundUpdates'))
})

test('observe returns to the newest stored flags of a context, not to the older ones with a proof', async () => {
  const saved = new Map<string, string>()
  jest
    .spyOn(IndexedDBFlagsCache.prototype, 'get')
    .mockImplementation(async (ctx) => JSON.parse(saved.get(JSON.stringify(ctx)) ?? 'null') ?? undefined)
  jest
    .spyOn(IndexedDBFlagsCache.prototype, 'set')
    .mockImplementation((flags, ctx) => void saved.set(JSON.stringify(ctx), JSON.stringify(flags)))
  const off = payload.replace('"variationValue":true', '"variationValue":false')
  const other = { targetingKey: 'user-456' }
  const unsigned = (signed: ReturnType<typeof signResponse>) => {
    signed.headers.delete('signature')
    signed.headers.delete('signature-input')
  }
  global.fetch = edge({ now: FIXTURE_NOW + 70 }, unsigned)
    .mockImplementationOnce(edge())
    .mockImplementationOnce(edge({ now: FIXTURE_NOW + 60, body: off }))
  const subject = provider('observe', {
    configurationLoadingPolicy: { clientReadyOn: 'FETCH', backgroundUpdates: 'NEXT_LAUNCH' },
  })
  await subject.initialize(context)
  jest.mocked(Date.now).mockReturnValue((FIXTURE_NOW + 60) * 1000)
  await subject.onContextChange(context, { ...context })
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
  jest.mocked(Date.now).mockReturnValue((FIXTURE_NOW + 70) * 1000)
  await subject.onContextChange(context, other)
  global.fetch = jest.fn(async () => {
    throw new TypeError('Failed to fetch')
  })
  await subject.onContextChange(other, { ...context })
  expect(subject.resolveBooleanEvaluation('critical', true, {}, logger)).toMatchObject({
    value: false,
    variant: 'on',
  })
})

test('observe falls back to the stored flags that replaced expired ones, not to the expired proof', async () => {
  global.fetch = edge({ now: FIXTURE_NOW + 60 }).mockImplementationOnce(edge())
  const subject = provider('observe', {
    configurationLoadingPolicy: { clientReadyOn: 'FETCH', backgroundUpdates: 'NEXT_LAUNCH' },
    expireAfter: 100_000,
  })
  await subject.initialize(context)
  jest.mocked(Date.now).mockReturnValue((FIXTURE_NOW + 60) * 1000)
  await subject.onContextChange(context, { ...context })
  jest.mocked(Date.now).mockReturnValue((FIXTURE_NOW + 101) * 1000)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
  global.fetch = jest.fn(async () => {
    throw new TypeError('Failed to fetch')
  })
  await subject.onContextChange(context, { ...context })
  expect(subject.status).toBe(ProviderStatus.STALE)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
})

test('required serves the verified flags for at most the 300 s proof window, with no timer', async () => {
  global.fetch = edge()
  const subject = provider('required')
  await subject.initialize(context)

  jest.mocked(Date.now).mockReturnValue((FIXTURE_NOW + 299) * 1000)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
  expect(subject.status).toBe(ProviderStatus.READY)

  // No refresh happens on its own: the change to ERROR comes with the next evaluation.
  jest.mocked(Date.now).mockReturnValue((FIXTURE_NOW + 301) * 1000)
  expect(subject.status).toBe(ProviderStatus.READY)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger)).toMatchObject({
    value: false,
    reason: 'ERROR',
    errorMessage: 'The verified flag configuration proof has expired',
  })
  expect(subject.status).toBe(ProviderStatus.ERROR)
  expect(assignmentCalls()).toHaveLength(1)
})

test('required keeps the current verified flags of the same context, as STALE, when a refresh fails', async () => {
  global.fetch = edge({}, (signed) => {
    signed.body[0] ^= 1
  }).mockImplementationOnce(edge())
  const subject = provider('required')
  await subject.initialize(context)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)

  await subject.onContextChange(context, { ...context }).catch(() => undefined)
  expect(assignmentCalls()).toHaveLength(2)
  expect(subject.status).toBe(ProviderStatus.STALE)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
})

test('required does not keep the verified flags of another context when its refresh fails', async () => {
  global.fetch = edge({}, (signed) => {
    signed.body[0] ^= 1
  }).mockImplementationOnce(edge())
  const subject = provider('required')
  await subject.initialize(context)

  await subject.onContextChange(context, { targetingKey: 'user-456' }).catch(() => undefined)
  expect(subject.status).toBe(ProviderStatus.ERROR)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(false)
})

test('required does not use initialFlagsConfiguration; observe does', async () => {
  // A real configuration for this context, from a verified fetch.
  global.fetch = edge()
  const source = provider('observe')
  await source.initialize(context)
  const initialFlagsConfiguration = (source as unknown as { flagsConfiguration: unknown }).flagsConfiguration
  expect(initialFlagsConfiguration).toBeDefined()

  // The edge is unreachable now: only a bootstrap can serve the flag.
  global.fetch = jest.fn(async () => {
    throw new TypeError('Failed to fetch')
  })
  const bootstrapped = (mode: 'observe' | 'required') => {
    const result = new DatadogProvider({
      ...defaultOptions,
      initialFlagsConfiguration,
      internalResponseSigning: { mode, trust: TRUST },
    } as FlaggingInitConfiguration)
    providers.push(result)
    return result
  }
  const evaluate = async (mode: 'observe' | 'required') => {
    const subject = bootstrapped(mode)
    await subject.initialize(context).catch(() => undefined)
    return subject.resolveBooleanEvaluation('critical', false, {}, logger).value
  }
  expect(await evaluate('observe')).toBe(true)
  expect(await evaluate('required')).toBe(false)
})

test('required shares an equivalent pending request and refreshes after it settles', async () => {
  const { started, release } = holdFirstAssignment()
  const subject = provider('required')
  const first = { ...context, profile: { plan: 'team', region: 'us' } }
  const equal = { ...context, profile: { region: 'us', plan: 'team' } }

  const initializing = subject.initialize(first)
  const signal = await started
  const duplicate = subject.onContextChange(first, equal)
  release()
  await Promise.all([initializing, duplicate])

  expect(signal?.aborted).toBe(false)
  expect(assignmentCalls()).toHaveLength(1)
  await subject.onContextChange(equal, first)
  expect(assignmentCalls()).toHaveLength(2)
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
})

test.each([
  ['function', () => 'team'],
  ['symbol', Symbol('team')],
])('required keeps null and a %s value in separate requests', async (_name, value) => {
  const { started, release } = holdFirstAssignment()
  const subject = provider('required')
  const first = { ...context, plan: null }
  const next = { ...context, plan: value as unknown as null }

  const initializing = subject.initialize(first)
  const signal = await started
  const superseding = subject.onContextChange(first, next)
  release()
  await Promise.all([initializing, superseding])

  expect(signal?.aborted).toBe(true)
  expect(
    assignmentCalls().map(([, request]) => JSON.parse(request.body).data.attributes.subject.targeting_attributes)
  ).toEqual([{ ...context, plan: 'null' }, context])
  expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
})

describe('refetchAfter', () => {
  // The fetcher stamps fetch times with `new Date()`, which the `Date.now` spy does not cover: fake only `Date`.
  beforeEach(() =>
    jest.useFakeTimers({
      now: FIXTURE_NOW * 1000,
      doNotFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'setImmediate',
        'clearImmediate',
        'queueMicrotask',
        'nextTick',
        'performance',
        'hrtime',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
      ],
    })
  )
  afterEach(() => jest.useRealTimers())

  test('required uses verified flags in memory without a request', async () => {
    global.fetch = edge()
    const subject = provider('required', { refetchAfter: 60_000 })
    await subject.initialize(context)
    await subject.onContextChange(context, context)

    expect(assignmentCalls()).toHaveLength(1)
    expect(subject.resolveBooleanEvaluation('critical', false, {}, logger).value).toBe(true)
  })

  test('required fetches when the proof of the flags in memory expired before refetchAfter', async () => {
    global.fetch = edge({ expires: FIXTURE_NOW + 30 })
    const subject = provider('required', { refetchAfter: 60_000 })
    await subject.initialize(context)
    jest.spyOn(Date, 'now').mockReturnValue((FIXTURE_NOW + 40) * 1000)

    await expect(subject.onContextChange(context, context)).rejects.toThrow('expired-proof')
    expect(assignmentCalls()).toHaveLength(2)
    expect(subject.status).toBe(ProviderStatus.ERROR)
  })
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
  const signing = createResponseSigningController({ mode: 'observe', trust: TRUST }, { site: 'datad0g.com' }, debug)!
  jest.spyOn(display, 'warn').mockImplementation(() => undefined)
  const request = await signing.prepare(
    'https://compute.ff-cdn.datad0g.com/precompute-assignments',
    { 'content-type': 'application/json', 'dd-client-token': 'pub' },
    '{}',
    debug
  )
  global.fetch = edge({ nonce: 'ffeeddccbbaa99887766554433221100' })
  const fetched = await global.fetch(request!.url, { headers: request!.headers, body: '{}' })
  await signing.read(fetched, request, debug)
  expect(events).toContainEqual([
    'signing.prepared',
    { mode: 'observe', noncePresent: true, protocol: 'v1', anchors: [expect.any(String)] },
  ])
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
    const signing = createResponseSigningController({ mode, trust: TRUST }, { site: 'datad0g.com' }, debug)!
    const request = await signing.prepare(
      'https://compute.ff-cdn.datad0g.com/precompute-assignments',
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
