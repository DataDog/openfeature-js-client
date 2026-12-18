import { ReadableStream } from 'node:stream/web'
import { setImmediate as realSetImmediate } from 'node:timers'
import { TextDecoder, TextEncoder } from 'node:util'
import { display, INTAKE_SITE_STAGING } from '@datadog/browser-core'
import { ConfigurationLoadingPolicy, type FlagsConfiguration } from '@datadog/flagging-core'
import { OpenFeature, ProviderEvents, ProviderStatus } from '@openfeature/web-sdk'
import { IDBFactory } from 'fake-indexeddb'
import { IndexedDBFlagsCache } from '../../src/cache/indexeddb-flags-cache'
import type { FlaggingInitConfiguration } from '../../src/domain/configuration'
import { type ProgressiveLoadingOptions, resetProgressiveLoadingWarnings } from '../../src/domain/progressive-options'
import { DatadogProvider } from '../../src/openfeature/provider'
import { withRetry } from '../../src/transport/fetch'
import { resetProgressiveStreamWarnings } from '../../src/transport/progressivePrecomputed'
import precomputedResponse from '../data/precomputed-v1.json'

const mockChunk = { fail: false }
jest.mock('../../src/transport/progressiveStreamLoader', () => ({
  loadProgressiveStream: () =>
    mockChunk.fail
      ? Promise.reject(new Error('ChunkLoadError: progressive'))
      : Promise.resolve(jest.requireActual('../../src/transport/progressiveStream')),
}))

// jsdom provides neither; browsers and Node do.
Object.assign(globalThis, { TextDecoder, TextEncoder, ReadableStream })

const context = { targetingKey: 'user-1' }
const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
const encoder = new TextEncoder()
const line = (record: unknown) => `${JSON.stringify(record)}\n`
const header = line({ type: 'header', attributes: { createdAt: 1731939805123, obfuscated: false } })
const flag = (key: string, value: string) =>
  line({
    type: 'flag',
    key,
    flag: {
      allocationKey: 'a',
      variationKey: 'v',
      variationType: 'STRING',
      variationValue: value,
      doLog: true,
      reason: 'TARGETING_MATCH',
    },
  })
const marker = line({ type: 'initial_flags_complete' })
const end = line({ type: 'all_flags_complete' })
const NDJSON = 'application/x-ndjson'
const edge500 = () => ({
  ok: false,
  status: 500,
  statusText: 'Internal Server Error',
  headers: new Headers({ 'content-type': 'application/json' }),
  json: async () => ({ errors: [{ title: 'Internal Server Error', detail: 'Internal Server Error' }] }),
})

type Chunking = 'single' | 'bytewise' | number
// Deterministic split offsets, so a failing split can be replayed from its seed.
function seededSizes(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return 1 + (state % 23)
  }
}
let chunking: Chunking = 'single'
function chunksOf(bytes: Uint8Array): Uint8Array[] {
  const next =
    chunking === 'single' ? () => bytes.length || 1 : chunking === 'bytewise' ? () => 1 : seededSizes(chunking)
  const out: Uint8Array[] = []
  for (let at = 0; at < bytes.length;) {
    const step = next()
    out.push(bytes.subarray(at, at + step))
    at += step
  }
  return out
}
const CHUNKINGS: Array<[string, Chunking]> = [
  ['one chunk', 'single'],
  ['one byte per chunk', 'bytewise'],
  ['seeded split', 1],
]

/** A response whose body is written by the test, one chunk at a time. */
function streamedResponse(contentType = NDJSON) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
    cancel() {
      cancelled = true
    },
  })
  return {
    response: { ok: true, status: 200, headers: new Headers({ 'content-type': contentType }), body },
    write: (text: string) => {
      for (const chunk of chunksOf(encoder.encode(text))) controller.enqueue(chunk)
    },
    close: () => controller.close(),
    get cancelled() {
      return cancelled
    },
  }
}
const jsonResponse = () => ({
  ok: true,
  status: 200,
  headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
  text: async () => JSON.stringify(precomputedResponse),
})
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))
const PENDING = Symbol('pending')
const settledWithin = (promise: Promise<unknown>, ms = 30) =>
  Promise.race([promise, tick(ms).then(() => PENDING)]).then((value) => value !== PENDING)

async function waitFor(condition: () => boolean, ms = 1000) {
  const deadline = Date.now() + ms
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition')
    await tick(5)
  }
}

const startup = (startupOptions: ProgressiveLoadingOptions['startupOptions'] = {}): ProgressiveLoadingOptions => ({
  startupOptions: { initialFlags: { keyPatterns: ['early-*'] }, ...startupOptions },
})
const initialFlagsLoaded = startup({ providerReadyWhen: 'initialFlagsLoaded' })

describe.each(CHUNKINGS)('DatadogProvider progressive precomputed loading (%s)', (_name, plan) => {
  let providers: DatadogProvider[]
  let flagConfigurationFetch: jest.Mock
  let originalFetch: typeof global.fetch
  const options: FlaggingInitConfiguration = {
    clientToken: 'xxx',
    applicationId: 'xxx',
    env: 'test',
    site: INTAKE_SITE_STAGING,
    trackExposures: false,
    enableFlagEvaluationTracking: false,
    enableRumFeatureFlagTracking: false,
  }
  const create = (extra: Partial<FlaggingInitConfiguration> = {}) => {
    const provider = new DatadogProvider({ ...options, ...startup(), flagConfigurationFetch, ...extra })
    providers.push(provider)
    return provider
  }
  const evaluate = (provider: DatadogProvider, key: string) =>
    provider.resolveStringEvaluation(key, 'default', {}, logger)
  const track = (provider: DatadogProvider) => {
    const seen = { ready: 0, stale: 0, error: 0, changed: 0, reconciling: 0 }
    provider.events.addHandler(ProviderEvents.Ready, () => seen.ready++)
    provider.events.addHandler(ProviderEvents.Stale, () => seen.stale++)
    provider.events.addHandler(ProviderEvents.Error, () => seen.error++)
    provider.events.addHandler(ProviderEvents.ConfigurationChanged, () => seen.changed++)
    provider.events.addHandler(ProviderEvents.Reconciling, () => seen.reconciling++)
    // With progressive loading, OpenFeature emits the PROVIDER_ERROR for a rejected initialize() or onContextChange().
    for (const method of ['initialize', 'onContextChange'] as const) {
      const original = provider[method].bind(provider) as (...args: unknown[]) => Promise<void>
      ;(provider as unknown as Record<string, unknown>)[method] = (...args: unknown[]) =>
        original(...args).catch((error) => {
          seen.error++
          throw error
        })
    }
    return seen
  }
  const cachedFlags = (fetchedAt = Date.now()): FlagsConfiguration => ({
    precomputed: { response: precomputedResponse as never, context, fetchedAt: fetchedAt as never },
  })

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  beforeEach(() => {
    chunking = plan
    // Lifecycle telemetry goes through the global fetch; keep it off the network.
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 202, headers: new Headers(), text: async () => '' })
    globalThis.indexedDB = new IDBFactory()
    providers = []
    flagConfigurationFetch = jest.fn()
    resetProgressiveLoadingWarnings()
    resetProgressiveStreamWarnings()
  })

  afterEach(async () => {
    jest.useRealTimers()
    jest.restoreAllMocks()
    await OpenFeature.clearProviders()
    await Promise.all(providers.map((provider) => provider.onClose()))
  })

  describe('request and response shapes', () => {
    it('asks for the stream and lists the initial key patterns', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      stream.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + end)
      stream.close()
      await create().initialize(context)

      const [, init] = flagConfigurationFetch.mock.calls[0]
      expect(init.headers.Accept).toBe('application/x-ndjson')
      expect(JSON.parse(init.body).data.attributes.initial_flags).toEqual({ key_patterns: ['early-*'] })
    })

    it('sends neither without startupOptions', async () => {
      flagConfigurationFetch.mockResolvedValue(jsonResponse())
      const provider = create({ startupOptions: undefined })
      await provider.initialize(context)

      const [, init] = flagConfigurationFetch.mock.calls[0]
      expect(init.headers.Accept).toBeUndefined()
      expect(JSON.parse(init.body).data.attributes.initial_flags).toBeUndefined()
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
    })

    it('warns once that tags are ignored, and still sends the key patterns', async () => {
      const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      try {
        flagConfigurationFetch.mockResolvedValue(jsonResponse())
        const tagged = startup({ initialFlags: { keyPatterns: ['early-*'], tags: ['checkout'] } })
        await create(tagged).initialize(context)
        await create(tagged).initialize(context)

        expect(warn.mock.calls.filter(([message]) => String(message).includes('initialFlags.tags'))).toHaveLength(1)
        expect(JSON.parse(flagConfigurationFetch.mock.calls[0][1].body).data.attributes.initial_flags).toEqual({
          key_patterns: ['early-*'],
        })
      } finally {
        warn.mockRestore()
      }
    })

    it('serves an ordinary response when the server does not stream', async () => {
      flagConfigurationFetch.mockResolvedValue(jsonResponse())
      const provider = create()
      await provider.initialize(context)

      expect(provider.status).toBe(ProviderStatus.READY)
      expect(evaluate(provider, 'string-flag').value).toBe('red')
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
    })

    it.each(['Application/X-NDJSON', 'application/x-ndjson; charset=utf-8'])(
      'reads a stream with content type %s',
      async (contentType) => {
        const stream = streamedResponse(contentType)
        flagConfigurationFetch.mockResolvedValue(stream.response)
        stream.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + end)
        stream.close()
        const provider = create()
        await provider.initialize(context)

        expect(evaluate(provider, 'early-a').value).toBe('red')
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      }
    )

    it('reads a streamed response without a body object from its text', async () => {
      flagConfigurationFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': NDJSON }),
        body: null,
        text: async () => header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('b', 'blue') + end,
      })
      const provider = create()
      await provider.initialize(context)

      expect(evaluate(provider, 'b').value).toBe('blue')
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
    })

    it('treats a plain JSON body under the stream content type as a fetch error', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      stream.write(JSON.stringify(precomputedResponse))
      stream.close()
      const provider = create()

      await expect(provider.initialize(context)).rejects.toThrow()
      await expect(provider.allFlagsLoaded()).resolves.toBe('failed')
    })

    it('serves the stored flags when the stream content type has a plain body', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      stream.write(JSON.stringify(precomputedResponse))
      stream.close()
      const provider = create({ initialFlagsConfiguration: cachedFlags(), initialFetchTimeoutMs: 0 })
      await provider.initialize(context)

      expect(provider.status).toBe(ProviderStatus.STALE)
      await expect(provider.allFlagsLoaded()).resolves.toBe('cached')
    })

    it('reports a flag evaluation error record with its ordinary reason and code', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const error = { reason: 'ERROR', errorCode: 'PARSE_ERROR', errorMessage: 'broken flag' }
      const record = line({ type: 'flag_evaluation_error', key: 'early-broken', error })
      stream.write(header + flag('early-a', 'red') + record + marker + flag('early-a', 'red') + record + end)
      stream.close()
      const provider = create()
      await provider.initialize(context)

      expect(evaluate(provider, 'early-a').value).toBe('red')
      expect(evaluate(provider, 'early-broken')).toEqual(
        expect.objectContaining({ value: 'default', reason: 'ERROR', errorCode: 'PARSE_ERROR' })
      )
    })
  })

  describe('providerReadyWhen: initialFlagsLoaded', () => {
    it('is ready at the initial flags, then loads the rest with one configuration change in total', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create(initialFlagsLoaded)
      const seen = track(provider)
      stream.write(header + flag('early-a', 'red') + marker)

      await provider.initialize(context)
      expect(provider.status).toBe(ProviderStatus.READY)
      expect(evaluate(provider, 'early-a').value).toBe('red')
      expect(evaluate(provider, 'later-b')).toEqual(expect.objectContaining({ value: 'default', reason: 'PENDING' }))
      expect(evaluate(provider, 'later-b').errorCode).toBeUndefined()
      expect(seen.changed).toBe(0)

      stream.write(flag('early-a', 'red') + flag('later-b', 'blue') + end)
      stream.close()
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      expect(evaluate(provider, 'later-b').value).toBe('blue')
      await tick()
      expect(seen).toEqual(expect.objectContaining({ changed: 1, ready: 0, stale: 0, error: 0 }))
    })

    it('keeps PENDING, not STALE, for a flag never served once the flags are past staleAfter', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create({ ...initialFlagsLoaded, staleAfter: 10 })
      stream.write(header + flag('early-a', 'red') + marker)
      await provider.initialize(context)
      await tick(30)

      expect(evaluate(provider, 'later-b').reason).toBe('PENDING')
      expect(evaluate(provider, 'early-a').reason).toBe('STALE')
    })

    it('changes to STALE when the stream is cut, and fails the missing flags', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create(initialFlagsLoaded)
      const seen = track(provider)
      stream.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red'))
      await provider.initialize(context)

      stream.close()
      await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
      expect(provider.status).toBe(ProviderStatus.STALE)
      expect(seen).toEqual(expect.objectContaining({ stale: 1, error: 0, changed: 0, ready: 0 }))
      expect(evaluate(provider, 'early-a').value).toBe('red')
      expect(evaluate(provider, 'later-b')).toEqual(
        expect.objectContaining({
          value: 'default',
          reason: 'ERROR',
          errorCode: 'GENERAL',
          errorMessage: 'configuration incomplete',
        })
      )
    })

    it('does not persist the initial flags or a cut stream', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(stream.response)
      const provider = create(initialFlagsLoaded)
      stream.write(header + flag('early-a', 'red') + marker)
      await provider.initialize(context)
      stream.close()
      await provider.allFlagsLoaded()
      await tick()

      flagConfigurationFetch.mockRejectedValue(new Error('offline'))
      const next = create(initialFlagsLoaded)
      await expect(next.initialize(context)).rejects.toThrow('offline')
    })
  })

  describe('providerReadyWhen: allFlagsLoaded (default)', () => {
    it('waits for the whole stream before it is ready', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create()
      const seen = track(provider)
      stream.write(header + flag('early-a', 'red') + marker)
      const initializing = provider.initialize(context)
      await tick()
      expect(provider.status).toBe(ProviderStatus.NOT_READY)
      expect(await settledWithin(provider.allFlagsLoaded())).toBe(false)

      stream.write(flag('early-a', 'red') + flag('later-b', 'blue') + end)
      stream.close()
      await initializing
      expect(provider.status).toBe(ProviderStatus.READY)
      expect(evaluate(provider, 'later-b').value).toBe('blue')
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      expect(seen.changed).toBe(1)
    })

    it('rejects initialize and serves the initial flags when the stream is cut', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create()
      const seen = track(provider)
      stream.write(header + flag('early-a', 'red') + marker)
      stream.close()
      await expect(provider.initialize(context)).rejects.toThrow('ended before all flags were loaded')
      await tick()

      expect(provider.status).toBe(ProviderStatus.ERROR)
      expect(seen).toEqual(expect.objectContaining({ error: 1, stale: 0, ready: 0, changed: 0 }))
      expect(evaluate(provider, 'early-a').value).toBe('red')
      expect(evaluate(provider, 'later-b')).toEqual(
        expect.objectContaining({ reason: 'ERROR', errorCode: 'GENERAL', errorMessage: 'configuration incomplete' })
      )
      await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
    })

    it('persists only the full configuration', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(stream.response)
      const provider = create()
      stream.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
      stream.close()
      await provider.initialize(context)
      await tick(50)

      flagConfigurationFetch.mockRejectedValue(new Error('offline'))
      const next = create()
      await next.initialize(context)
      expect(next.status).toBe(ProviderStatus.STALE)
      expect(evaluate(next, 'later-b').value).toBe('blue')
      await expect(next.allFlagsLoaded()).resolves.toBe('cached')
    })
  })

  it('is ready before the end record of a chunk that holds the marker is processed', async () => {
    const stream = streamedResponse()
    flagConfigurationFetch.mockResolvedValueOnce(stream.response)
    const provider = create(initialFlagsLoaded)
    const seen = track(provider)
    const many = Array.from({ length: 200 }, (_, index) => flag(`later-${index}`, 'x')).join('')
    stream.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + many + end)
    stream.close()
    await provider.initialize(context)

    expect(evaluate(provider, 'early-a').value).toBe('red')
    expect(seen.changed).toBe(0)
    await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
    await tick(20)
    expect(seen.changed).toBe(1)
  })

  describe('a refresh for the same context in initialFlagsLoaded mode', () => {
    async function loaded() {
      const first = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(first.response)
      const provider = create(initialFlagsLoaded)
      const seen = track(provider)
      first.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
      first.close()
      await provider.initialize(context)
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      return { provider, seen }
    }

    it('keeps the complete configuration until the new full configuration arrives', async () => {
      const { provider, seen } = await loaded()
      const second = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(second.response)
      second.write(header + flag('early-a', 'green') + marker)
      const refreshing = provider.onContextChange(context, context)
      await tick(50)

      expect(evaluate(provider, 'later-b')).toEqual(expect.objectContaining({ value: 'blue' }))
      expect(evaluate(provider, 'early-a').value).toBe('red')

      second.write(flag('early-a', 'green') + flag('later-b', 'yellow') + end)
      second.close()
      await refreshing
      await tick(50)
      expect(evaluate(provider, 'early-a').value).toBe('green')
      expect(evaluate(provider, 'later-b').value).toBe('yellow')
      expect(seen.ready).toBe(0)
    })

    it('keeps the complete configuration when the refresh stream is cut', async () => {
      const { provider } = await loaded()
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      const second = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(second.response)
      second.write(header + flag('early-a', 'green') + marker)
      second.close()
      await provider.onContextChange(context, context).catch(() => undefined)
      await tick(50)

      expect(evaluate(provider, 'later-b')).toEqual(expect.objectContaining({ value: 'blue' }))
      await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
    })
  })

  describe('a complete stored configuration at initialization', () => {
    it('stays in use after the stream is cut under allFlagsLoaded, with STALE and no error', async () => {
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create({ initialFlagsConfiguration: cachedFlags() })
      const seen = track(provider)
      stream.write(header + flag('early-a', 'red') + marker)
      stream.close()
      await provider.initialize(context)
      await tick(50)

      expect(evaluate(provider, 'string-flag')).toEqual(expect.objectContaining({ value: 'red' }))
      expect(evaluate(provider, 'early-a').value).not.toBe('red')
      expect(provider.status).toBe(ProviderStatus.STALE)
      expect(seen.error).toBe(0)
      await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
    })

    it.each([
      ['initialFlagsLoaded', initialFlagsLoaded],
      ['allFlagsLoaded', startup()],
    ])('is replaced by the full configuration when the stream completes (%s)', async (_name, mode) => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create({ ...mode, initialFlagsConfiguration: cachedFlags() })
      stream.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
      stream.close()
      await provider.initialize(context)
      await tick(50)

      expect(evaluate(provider, 'early-a').value).toBe('red')
      expect(evaluate(provider, 'later-b').value).toBe('blue')
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
    })
  })

  describe.each([
    ['initialFlagsLoaded', initialFlagsLoaded],
    ['allFlagsLoaded', startup()],
  ])('a context change before the stream ends (%s)', (_name, mode) => {
    it('settles superseded, and does not emit READY', async () => {
      const first = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(first.response)
      const provider = create(mode)
      const seen = track(provider)
      first.write(header + flag('early-a', 'red') + marker)
      const initializing = provider.initialize(context)
      const initialized = initializing.catch(() => undefined)
      if (mode === initialFlagsLoaded) await initializing
      const initialLoad = provider.allFlagsLoaded()

      flagConfigurationFetch.mockResolvedValueOnce(jsonResponse())
      await provider.onContextChange(context, { targetingKey: 'user-2' })
      await initialized

      await expect(initialLoad).resolves.toBe('superseded')
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      expect(seen.ready).toBe(0)
    })
  })

  it('settles superseded when the cached data is cleared mid-stream', async () => {
    const stream = streamedResponse()
    flagConfigurationFetch.mockResolvedValue(stream.response)
    const provider = create(initialFlagsLoaded)
    stream.write(header + flag('early-a', 'red') + marker)
    await provider.initialize(context)

    await provider.clearCachedData()
    await expect(provider.allFlagsLoaded()).resolves.toBe('superseded')
    expect(evaluate(provider, 'early-a').errorCode).toBe('PROVIDER_NOT_READY')
  })

  describe('events an app sees through the OpenFeature API', () => {
    const sequence = async (mode: ReturnType<typeof startup>) => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const seen: string[] = []
      const events = [
        [ProviderEvents.Ready, 'READY'],
        [ProviderEvents.ConfigurationChanged, 'CONFIGURATION_CHANGED'],
        [ProviderEvents.Error, 'ERROR'],
        [ProviderEvents.Stale, 'STALE'],
      ] as const
      await OpenFeature.setContext(context)
      await tick()
      for (const [event, name] of events) OpenFeature.addHandler(event, () => seen.push(name))
      seen.length = 0
      const provider = create(mode)
      stream.write(header + flag('early-a', 'red') + marker)
      const settled = OpenFeature.setProviderAndWait(provider)
      await tick()
      stream.write(flag('early-a', 'red') + flag('later-b', 'blue') + end)
      stream.close()
      await settled
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      await tick(50)
      return seen
    }

    it('allFlagsLoaded complete: CONFIGURATION_CHANGED at install, then READY', async () => {
      expect(await sequence(startup())).toEqual(['CONFIGURATION_CHANGED', 'READY'])
    })

    it('initialFlagsLoaded complete: READY at the initial flags, then one CONFIGURATION_CHANGED', async () => {
      expect(await sequence(initialFlagsLoaded)).toEqual(['READY', 'CONFIGURATION_CHANGED'])
    })
  })

  describe('READY events', () => {
    const setUp = async (provider: DatadogProvider, expectFailure = false) => {
      const ready = jest.fn()
      await OpenFeature.setContext(context)
      OpenFeature.addHandler(ProviderEvents.Ready, ready)
      // The handler also runs for the provider that is current when it is added.
      await tick()
      const baseline = ready.mock.calls.length
      const settled = OpenFeature.setProviderAndWait(provider)
      await (expectFailure ? settled.catch(() => undefined) : settled)
      return () => ready.mock.calls.length - baseline
    }

    it('fires once per initialization, and not on a context change', async () => {
      flagConfigurationFetch.mockResolvedValue(jsonResponse())
      const ready = await setUp(create())
      expect(ready()).toBe(1)

      await OpenFeature.setContext({ targetingKey: 'user-2' })
      expect(ready()).toBe(1)
    })

    it('fires again when a context change recovers from ERROR after a cut stream', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(stream.response)
      stream.write(header + flag('early-a', 'red') + marker)
      stream.close()
      const provider = create()
      const ready = await setUp(provider, true)
      await tick()
      expect(provider.status).toBe(ProviderStatus.ERROR)

      flagConfigurationFetch.mockResolvedValueOnce(jsonResponse())
      await OpenFeature.setContext({ targetingKey: 'user-2' })
      await tick()
      expect(provider.status).toBe(ProviderStatus.READY)
      expect(ready()).toBe(1)
    })

    it('fires again when a context change recovers from STALE after a cut stream', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(stream.response)
      stream.write(header + flag('early-a', 'red') + marker)
      const provider = create(initialFlagsLoaded)
      const ready = await setUp(provider)
      stream.close()
      await provider.allFlagsLoaded()
      expect(provider.status).toBe(ProviderStatus.STALE)

      flagConfigurationFetch.mockResolvedValueOnce(jsonResponse())
      await OpenFeature.setContext({ targetingKey: 'user-2' })
      await tick()
      expect(ready()).toBe(2)
    })
  })

  describe('protocol violations', () => {
    it('keeps the initial flags, settles partial and warns once per page load', async () => {
      const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      try {
        for (let i = 0; i < 2; i++) {
          const stream = streamedResponse()
          flagConfigurationFetch.mockResolvedValueOnce(stream.response)
          const provider = create(initialFlagsLoaded)
          stream.write(header + flag('early-a', 'red') + marker + header)
          await provider.initialize(context)

          await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
          expect(evaluate(provider, 'early-a').value).toBe('red')
        }
        expect(warn.mock.calls.filter(([message]) => String(message).includes('broke the protocol'))).toHaveLength(1)
      } finally {
        warn.mockRestore()
      }
    })

    it('fails before the initial flags without stored flags', async () => {
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      stream.write(header + end)
      const provider = create()

      await expect(provider.initialize(context)).rejects.toThrow()
      await expect(provider.allFlagsLoaded()).resolves.toBe('failed')
    })

    it('serves the stored flags as STALE before the initial flags', async () => {
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      stream.write(header + end)
      const provider = create({ initialFlagsConfiguration: cachedFlags(), initialFetchTimeoutMs: 0 })
      await provider.initialize(context)

      expect(provider.status).toBe(ProviderStatus.STALE)
      await expect(provider.allFlagsLoaded()).resolves.toBe('cached')
    })
  })

  describe('stream ended before the initial flags', () => {
    it('fails the update and settles failed', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create()
      stream.write(header + flag('early-a', 'red'))
      stream.close()

      await expect(provider.initialize(context)).rejects.toThrow('ended before the initial flags')
      await expect(provider.allFlagsLoaded()).resolves.toBe('failed')
    })
  })

  describe('idle timeout', () => {
    const fakeTimers = () => jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
    const idleOptions = (providerReadyWhen: 'allFlagsLoaded' | 'initialFlagsLoaded') =>
      startup({ providerReadyWhen, streamIdleTimeoutMs: 1000 })

    it('cuts a stalled stream after the initial flags with initialFlagsLoaded', async () => {
      fakeTimers()
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create(idleOptions('initialFlagsLoaded'))
      const seen = track(provider)
      stream.write(header + flag('early-a', 'red') + marker)
      const initializing = provider.initialize(context)
      await jest.advanceTimersByTimeAsync(10)
      await initializing

      await jest.advanceTimersByTimeAsync(900)
      expect(provider.status).toBe(ProviderStatus.READY)
      await jest.advanceTimersByTimeAsync(200)
      await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
      expect(provider.status).toBe(ProviderStatus.STALE)
      expect(seen).toEqual(expect.objectContaining({ stale: 1, changed: 0 }))
    })

    it('cuts a stalled stream after the initial flags with allFlagsLoaded, so initialize does not hang', async () => {
      fakeTimers()
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create(idleOptions('allFlagsLoaded'))
      stream.write(header + flag('early-a', 'red') + marker)
      const initializing = provider.initialize(context)
      const rejected = expect(initializing).rejects.toThrow('ended before all flags were loaded')
      await jest.advanceTimersByTimeAsync(900)
      expect(provider.status).toBe(ProviderStatus.NOT_READY)

      await jest.advanceTimersByTimeAsync(200)
      await rejected
      await jest.advanceTimersByTimeAsync(10)
      expect(provider.status).toBe(ProviderStatus.ERROR)
      await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
      expect(evaluate(provider, 'early-a').value).toBe('red')
    })

    it('restarts the timer on every chunk', async () => {
      fakeTimers()
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create(idleOptions('initialFlagsLoaded'))
      stream.write(header + flag('early-a', 'red') + marker)
      const initializing = provider.initialize(context)
      await jest.advanceTimersByTimeAsync(10)
      await initializing

      await jest.advanceTimersByTimeAsync(600)
      stream.write(flag('early-a', 'red'))
      await jest.advanceTimersByTimeAsync(600)
      stream.write(flag('later-b', 'blue'))
      await jest.advanceTimersByTimeAsync(600)
      expect(provider.status).toBe(ProviderStatus.READY)
      stream.write(end)
      stream.close()
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
    })

    describe.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)('before the initial flags (%s)', (mode) => {
      it('arms no idle timer and never aborts the stream', async () => {
        fakeTimers()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create(idleOptions(mode))
        const initializing = provider.initialize(context)
        const rejected = expect(initializing).rejects.toThrow('did not load')
        stream.write(header + flag('early-a', 'red'))
        await jest.advanceTimersByTimeAsync(4999)
        expect(provider.status).toBe(ProviderStatus.NOT_READY)

        await jest.advanceTimersByTimeAsync(1)
        await rejected
        await jest.advanceTimersByTimeAsync(60_000)
        expect(stream.cancelled).toBe(false)
        expect(flagConfigurationFetch.mock.calls[0][1].signal.aborted).toBe(false)
        expect(provider.status).toBe(ProviderStatus.ERROR)
      })

      it('starts the idle timer when the initial flags arrive', async () => {
        fakeTimers()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create(idleOptions(mode))
        const seen = track(provider)
        const initializing = provider.initialize(context)
        const initialized = initializing.catch(() => undefined)
        stream.write(header)
        await jest.advanceTimersByTimeAsync(3000)
        expect(stream.cancelled).toBe(false)

        stream.write(flag('early-a', 'red') + marker)
        await jest.advanceTimersByTimeAsync(900)
        expect(stream.cancelled).toBe(false)
        await jest.advanceTimersByTimeAsync(200)
        await initialized
        await jest.advanceTimersByTimeAsync(10)
        expect(stream.cancelled).toBe(true)
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
        expect(evaluate(provider, 'early-a').value).toBe('red')
        if (mode === 'initialFlagsLoaded') {
          expect(provider.status).toBe(ProviderStatus.STALE)
          expect(seen).toEqual(expect.objectContaining({ stale: 1, error: 0 }))
        } else {
          expect(provider.status).toBe(ProviderStatus.ERROR)
          expect(seen).toEqual(expect.objectContaining({ stale: 0, error: 1 }))
        }
      })

      it('restarts the idle timer on every chunk after the initial flags', async () => {
        fakeTimers()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create(idleOptions(mode))
        const initializing = provider.initialize(context)
        stream.write(header + flag('early-a', 'red') + marker)
        // The stored flags are read from IndexedDB on real macrotasks before the rest of the stream is read.
        for (let step = 0; step < 10; step++) await new Promise((resolve) => realSetImmediate(resolve))
        await jest.advanceTimersByTimeAsync(600)
        stream.write(flag('later-b', 'blue'))
        await jest.advanceTimersByTimeAsync(600)
        stream.write(flag('later-c', 'blue'))
        await jest.advanceTimersByTimeAsync(600)
        expect(stream.cancelled).toBe(false)

        stream.write(end)
        stream.close()
        await initializing
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
        expect(provider.status).toBe(ProviderStatus.READY)
      })
    })

    it('clears the timer after a complete stream', async () => {
      fakeTimers()
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create(idleOptions('allFlagsLoaded'))
      stream.write(header + flag('early-a', 'red') + marker + end)
      stream.close()
      const initializing = provider.initialize(context)
      await jest.advanceTimersByTimeAsync(10)
      await initializing
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      await jest.advanceTimersByTimeAsync(20_000)
      expect(provider.status).toBe(ProviderStatus.READY)
    })

    it('stops with the provider and with a context change', async () => {
      fakeTimers()
      const first = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(first.response)
      const provider = create(idleOptions('initialFlagsLoaded'))
      const seen = track(provider)
      first.write(header + flag('early-a', 'red') + marker)
      const initializing = provider.initialize(context)
      await jest.advanceTimersByTimeAsync(10)
      await initializing

      flagConfigurationFetch.mockResolvedValueOnce(jsonResponse())
      const changing = provider.onContextChange(context, { targetingKey: 'user-2' })
      await jest.advanceTimersByTimeAsync(10)
      await changing
      await jest.advanceTimersByTimeAsync(5000)
      expect(seen.stale).toBe(0)
      expect(provider.status).toBe(ProviderStatus.READY)

      await provider.onClose()
      await jest.advanceTimersByTimeAsync(5000)
      expect(seen.stale).toBe(0)
    })
  })

  describe('init timeout', () => {
    const fakeTimers = () => jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
    const outcomeOf = (provider: DatadogProvider) => {
      const state: { outcome?: string } = {}
      void provider.allFlagsLoaded().then((outcome) => {
        state.outcome = outcome
      })
      return state
    }
    /** Number of 5000 ms timers started and not cleared yet. */
    const initTimersLeft = () => {
      const started = setTimeoutSpy.mock.calls.flatMap(([, ms], i) =>
        ms === 5000 ? [setTimeoutSpy.mock.results[i].value] : []
      )
      return started.filter((id) => !clearTimeoutSpy.mock.calls.some(([cleared]) => cleared === id)).length
    }
    let setTimeoutSpy: jest.SpyInstance
    let clearTimeoutSpy: jest.SpyInstance
    const unhandled = jest.fn()
    beforeEach(() => {
      setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout')
      clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout')
      unhandled.mockClear()
      process.on('unhandledRejection', unhandled)
    })
    afterEach(() => {
      process.off('unhandledRejection', unhandled)
      expect(unhandled).not.toHaveBeenCalled()
    })

    describe.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)('a stall before READY (%s)', (mode) => {
      const stalled = async () => {
        fakeTimers()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create(startup({ providerReadyWhen: mode }))
        const seen = track(provider)
        const state = outcomeOf(provider)
        const initializing = provider.initialize(context).then(
          () => undefined,
          (error: Error) => error
        )
        const rejected = async () =>
          expect((await initializing)?.message).toBe('The flag configuration did not load within 5000 ms')
        return { stream, provider, seen, state, rejected }
      }

      it('does nothing at 4999 ms and moves to ERROR with PROVIDER_ERROR at 5000 ms', async () => {
        const { provider, seen, state, rejected } = await stalled()
        await jest.advanceTimersByTimeAsync(4999)
        expect(provider.status).toBe(ProviderStatus.NOT_READY)
        expect(seen.error).toBe(0)

        await jest.advanceTimersByTimeAsync(1)
        await rejected()
        expect(provider.status).toBe(ProviderStatus.ERROR)
        expect(seen.error).toBe(1)
        expect(evaluate(provider, 'early-a').errorCode).toBe('PROVIDER_NOT_READY')
        expect(state.outcome).toBeUndefined()
      })

      it('keeps reading and never aborts a stream that stays silent', async () => {
        const { stream, provider, seen, state, rejected } = await stalled()
        await jest.advanceTimersByTimeAsync(5000)
        await rejected()
        await jest.advanceTimersByTimeAsync(120_000)
        expect(stream.cancelled).toBe(false)
        expect(flagConfigurationFetch.mock.calls[0][1].signal.aborted).toBe(false)
        expect(provider.status).toBe(ProviderStatus.ERROR)
        expect(seen.error).toBe(1)
        expect(state.outcome).toBeUndefined()
      })

      it('moves to READY when the ready frame arrives later, then completes', async () => {
        const { stream, provider, seen, state, rejected } = await stalled()
        await jest.advanceTimersByTimeAsync(5000)
        await rejected()

        stream.write(header + flag('early-a', 'red') + marker)
        await jest.advanceTimersByTimeAsync(10)
        if (mode === 'initialFlagsLoaded') {
          expect(provider.status).toBe(ProviderStatus.READY)
          expect(seen).toEqual(expect.objectContaining({ ready: 1, changed: 0 }))
          expect(evaluate(provider, 'early-a').value).toBe('red')
          expect(evaluate(provider, 'later-b').reason).toBe('PENDING')
        } else {
          expect(provider.status).toBe(ProviderStatus.ERROR)
          expect(seen.ready).toBe(0)
        }
        expect(state.outcome).toBeUndefined()

        stream.write(flag('early-a', 'red') + flag('later-b', 'blue') + end)
        stream.close()
        await jest.advanceTimersByTimeAsync(10)
        expect(state.outcome).toBe('complete')
        expect(provider.status).toBe(ProviderStatus.READY)
        expect(seen).toEqual(expect.objectContaining({ ready: 1, changed: 1, error: 1, stale: 0 }))
        expect(evaluate(provider, 'later-b').value).toBe('blue')
      })

      it('settles partial when the stream is cut after it moved on', async () => {
        const { stream, provider, seen, state, rejected } = await stalled()
        await jest.advanceTimersByTimeAsync(5000)
        await rejected()

        stream.write(header + flag('early-a', 'red') + marker)
        stream.close()
        await jest.advanceTimersByTimeAsync(10)
        expect(state.outcome).toBe('partial')
        expect(evaluate(provider, 'early-a').value).toBe('red')
        expect(evaluate(provider, 'later-b').errorMessage).toBe('configuration incomplete')
        if (mode === 'initialFlagsLoaded') {
          expect(provider.status).toBe(ProviderStatus.STALE)
          expect(seen).toEqual(expect.objectContaining({ ready: 1, stale: 1, error: 1 }))
        } else {
          expect(provider.status).toBe(ProviderStatus.ERROR)
          expect(seen).toEqual(expect.objectContaining({ ready: 0, stale: 0, error: 2 }))
        }
      })

      it('settles failed when the stream ends before the initial flags after the timeout', async () => {
        jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        const { stream, provider, seen, state, rejected } = await stalled()
        await jest.advanceTimersByTimeAsync(5000)
        await rejected()

        stream.write(header)
        stream.close()
        await jest.advanceTimersByTimeAsync(10)
        expect(state.outcome).toBe('failed')
        expect(provider.status).toBe(ProviderStatus.ERROR)
        expect(seen).toEqual(expect.objectContaining({ ready: 0, error: 2 }))
      })

      it('stops when the provider closes before it fires', async () => {
        const { stream, provider, seen, state } = await stalled()
        await jest.advanceTimersByTimeAsync(2000)
        await provider.onClose()
        await jest.advanceTimersByTimeAsync(60_000)
        expect(seen.error).toBe(0)
        expect(provider.status).toBe(ProviderStatus.NOT_READY)
        expect(stream.cancelled).toBe(true)
        expect(state.outcome).toBe('superseded')
      })

      it('stops when the context changes before it fires', async () => {
        const { stream, provider, seen, state } = await stalled()
        await jest.advanceTimersByTimeAsync(2000)
        flagConfigurationFetch.mockResolvedValueOnce(jsonResponse())
        await provider.onContextChange(context, { targetingKey: 'user-2' })
        await jest.advanceTimersByTimeAsync(60_000)
        expect(seen.error).toBe(0)
        expect(provider.status).toBe(ProviderStatus.READY)
        expect(stream.cancelled).toBe(true)
        expect(state.outcome).toBe('superseded')
      })

      it('stops when the provider closes after it fired', async () => {
        const { stream, provider, seen, rejected } = await stalled()
        await jest.advanceTimersByTimeAsync(5000)
        await rejected()
        await provider.onClose()
        await jest.advanceTimersByTimeAsync(60_000)
        expect(stream.cancelled).toBe(true)
        expect(provider.status).toBe(ProviderStatus.NOT_READY)
        expect(seen).toEqual(expect.objectContaining({ ready: 0, error: 1 }))
      })
    })

    describe('once READY has happened', () => {
      it('does not fire with initialFlagsLoaded while the rest of the stream is still coming', async () => {
        fakeTimers()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create(startup({ providerReadyWhen: 'initialFlagsLoaded', streamIdleTimeoutMs: 600_000 }))
        const seen = track(provider)
        stream.write(header + flag('early-a', 'red') + marker)
        const initializing = provider.initialize(context)
        await jest.advanceTimersByTimeAsync(10)
        await initializing

        await jest.advanceTimersByTimeAsync(30_000)
        expect(provider.status).toBe(ProviderStatus.READY)
        expect(seen.error).toBe(0)
      })

      it('does not fire after a complete stream with allFlagsLoaded', async () => {
        fakeTimers()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create()
        const seen = track(provider)
        stream.write(header + flag('early-a', 'red') + marker + end)
        stream.close()
        const initializing = provider.initialize(context)
        await jest.advanceTimersByTimeAsync(10)
        await initializing
        expect(initTimersLeft()).toBe(0)

        await jest.advanceTimersByTimeAsync(30_000)
        expect(provider.status).toBe(ProviderStatus.READY)
        expect(seen.error).toBe(0)
      })

      it('does not fire after a response that is not a stream', async () => {
        fakeTimers()
        flagConfigurationFetch.mockResolvedValue(jsonResponse())
        const provider = create()
        const seen = track(provider)
        await provider.initialize(context)
        await jest.advanceTimersByTimeAsync(30_000)
        expect(provider.status).toBe(ProviderStatus.READY)
        expect(seen.error).toBe(0)
      })

      it('does not fire after the first fetch timeout served the stored flags as READY', async () => {
        fakeTimers()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({ ...initialFlagsLoaded, initialFlagsConfiguration: cachedFlags() })
        const seen = track(provider)
        const initializing = provider.initialize(context)
        await jest.advanceTimersByTimeAsync(999)
        expect(provider.status).toBe(ProviderStatus.NOT_READY)
        await jest.advanceTimersByTimeAsync(1)
        await initializing
        expect(provider.status).toBe(ProviderStatus.READY)
        expect(evaluate(provider, 'string-flag').reason).toBe('CACHED')

        await jest.advanceTimersByTimeAsync(60_000)
        expect(provider.status).toBe(ProviderStatus.READY)
        const afterCache = seen.changed
        expect(seen).toEqual(expect.objectContaining({ error: 0, stale: 0 }))
        expect(stream.cancelled).toBe(false)

        stream.write(header + flag('early-a', 'red') + marker + flag('later-b', 'blue') + end)
        stream.close()
        await jest.advanceTimersByTimeAsync(10)
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
        expect(evaluate(provider, 'later-b').value).toBe('blue')
        expect(seen).toEqual(expect.objectContaining({ changed: afterCache + 1, error: 0 }))
      })

      it.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)(
        'keeps the stored flags when the stream ends before the initial flags and before it fires (%s)',
        async (mode) => {
          fakeTimers()
          jest.spyOn(display, 'warn').mockImplementation(() => undefined)
          const stream = streamedResponse()
          flagConfigurationFetch.mockResolvedValue(stream.response)
          const provider = create({
            ...startup({ providerReadyWhen: mode }),
            initialFlagsConfiguration: cachedFlags(),
            initialFetchTimeoutMs: 0,
          })
          const seen = track(provider)
          const initializing = provider.initialize(context)
          await jest.advanceTimersByTimeAsync(2000)
          stream.write(header)
          stream.close()
          await initializing
          expect(provider.status).toBe(ProviderStatus.STALE)
          await expect(provider.allFlagsLoaded()).resolves.toBe('cached')

          await jest.advanceTimersByTimeAsync(60_000)
          expect(provider.status).toBe(ProviderStatus.STALE)
          expect(seen.error).toBe(0)
        }
      )

      it('serves usable stored flags as STALE at the timeout when the first fetch timeout is 0, then reads on', async () => {
        fakeTimers()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({
          ...initialFlagsLoaded,
          initialFlagsConfiguration: cachedFlags(),
          initialFetchTimeoutMs: 0,
        })
        const seen = track(provider)
        const initializing = provider.initialize(context)
        await jest.advanceTimersByTimeAsync(4999)
        expect(provider.status).toBe(ProviderStatus.NOT_READY)
        await jest.advanceTimersByTimeAsync(1)
        await initializing
        await jest.advanceTimersByTimeAsync(10)
        expect(provider.status).toBe(ProviderStatus.STALE)
        expect(seen).toEqual(expect.objectContaining({ ready: 0, stale: 1, error: 0 }))
        let outcome: string | undefined
        void provider.allFlagsLoaded().then((value) => (outcome = value))
        await jest.advanceTimersByTimeAsync(10)
        expect(outcome).toBeUndefined()

        stream.write(header + flag('early-a', 'red') + marker)
        await jest.advanceTimersByTimeAsync(10)
        expect(provider.status).toBe(ProviderStatus.READY)
        expect(evaluate(provider, 'early-a').value).toBe('red')
        expect(seen).toEqual(expect.objectContaining({ ready: 1, stale: 1, error: 0 }))
        expect(outcome).toBeUndefined()

        stream.write(flag('early-a', 'red') + end)
        stream.close()
        await jest.advanceTimersByTimeAsync(10)
        expect(outcome).toBe('complete')
      })

      it('settles partial when the stream read on after the init timeout with stored flags is cut', async () => {
        fakeTimers()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({
          ...initialFlagsLoaded,
          initialFlagsConfiguration: cachedFlags(),
          initialFetchTimeoutMs: 0,
        })
        const initializing = provider.initialize(context)
        await jest.advanceTimersByTimeAsync(5000)
        await initializing
        let outcome: string | undefined
        void provider.allFlagsLoaded().then((value) => (outcome = value))

        stream.write(header + flag('early-a', 'red') + marker)
        stream.close()
        await jest.advanceTimersByTimeAsync(10)
        expect(outcome).toBe('partial')
      })

      it('settles cached when the stream read on after the init timeout with stored flags fails', async () => {
        fakeTimers()
        jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({
          ...initialFlagsLoaded,
          initialFlagsConfiguration: cachedFlags(),
          initialFetchTimeoutMs: 0,
        })
        const initializing = provider.initialize(context)
        await jest.advanceTimersByTimeAsync(5000)
        await initializing
        let outcome: string | undefined
        void provider.allFlagsLoaded().then((value) => (outcome = value))

        stream.write(header)
        stream.close()
        await jest.advanceTimersByTimeAsync(10)
        expect(outcome).toBe('cached')
      })

      it('fails without stored flags when the stream breaks before the initial flags and before it fires', async () => {
        fakeTimers()
        jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create()
        const seen = track(provider)
        const initializing = provider.initialize(context)
        const rejected = expect(initializing).rejects.toThrow('ended before the initial flags')
        await jest.advanceTimersByTimeAsync(2000)
        stream.write(header)
        stream.close()
        await rejected
        await expect(provider.allFlagsLoaded()).resolves.toBe('failed')

        await jest.advanceTimersByTimeAsync(60_000)
        expect(seen.error).toBe(1)
      })
    })
  })

  describe('first fetch timeout', () => {
    const withCache = (extra: Partial<FlaggingInitConfiguration> = {}) =>
      create({ ...initialFlagsLoaded, initialFetchTimeoutMs: 30, initialFlagsConfiguration: cachedFlags(), ...extra })

    it('serves the stored flags as READY with reason CACHED, then installs the late stream once', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = withCache()
      const seen = track(provider)

      await provider.initialize(context)
      expect(provider.status).toBe(ProviderStatus.READY)
      const cached = evaluate(provider, 'string-flag')
      expect(cached).toEqual(expect.objectContaining({ value: 'red', reason: 'CACHED' }))
      expect(await settledWithin(provider.allFlagsLoaded())).toBe(false)
      await tick()
      expect(seen.stale).toBe(0)
      const afterCache = seen.changed

      stream.write(header + flag('early-a', 'green') + marker + flag('early-a', 'green') + end)
      stream.close()
      await waitFor(() => seen.changed === afterCache + 1)
      expect(evaluate(provider, 'early-a')).toEqual(
        expect.objectContaining({ value: 'green', reason: 'TARGETING_MATCH' })
      )
      expect(provider.status).toBe(ProviderStatus.READY)
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      await tick()
      expect(seen).toEqual(expect.objectContaining({ changed: afterCache + 1, ready: 0, stale: 0, error: 0 }))
    })

    it('installs a late plain JSON response', async () => {
      flagConfigurationFetch.mockImplementation(async () => {
        await tick(60)
        return jsonResponse()
      })
      const cached = withCache({ initialFetchTimeoutMs: 20 })
      const seen = track(cached)
      await cached.initialize(context)
      expect(evaluate(cached, 'string-flag').reason).toBe('CACHED')

      await waitFor(() => seen.changed === 2)
      expect(evaluate(cached, 'string-flag').reason).not.toBe('CACHED')
      expect(seen.ready).toBe(0)
      await expect(cached.allFlagsLoaded()).resolves.toBe('complete')
    })

    it('changes to STALE when the late fetch fails, and keeps the stored flags', async () => {
      flagConfigurationFetch.mockImplementation(async () => {
        await tick(60)
        throw new Error('offline')
      })
      const provider = withCache()
      const seen = track(provider)
      await provider.initialize(context)
      expect(provider.status).toBe(ProviderStatus.READY)

      await waitFor(() => seen.stale === 1)
      expect(provider.status).toBe(ProviderStatus.STALE)
      expect(evaluate(provider, 'string-flag').value).toBe('red')
      expect(evaluate(provider, 'string-flag').reason).not.toBe('CACHED')
      await expect(provider.allFlagsLoaded()).resolves.toBe('cached')
    })

    it.each([
      ['initialFlagsLoaded', initialFlagsLoaded],
      ['allFlagsLoaded', startup()],
    ])('keeps the stored flags and emits only STALE when the late stream is cut (%s)', async (name, mode) => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = withCache(mode)
      const seen = track(provider)
      await provider.initialize(context)
      expect(provider.status).toBe(ProviderStatus.READY)
      const afterCache = seen.changed

      stream.write(header + flag('early-a', 'green') + marker)
      stream.close()
      await waitFor(() => seen.stale === 1)
      // Under allFlagsLoaded nothing complete replaced the stored flags: they stay, 'cached', with reason CACHED.
      await expect(provider.allFlagsLoaded()).resolves.toBe(name === 'allFlagsLoaded' ? 'cached' : 'partial')
      await tick()
      expect(provider.status).toBe(ProviderStatus.STALE)
      expect(evaluate(provider, 'string-flag').value).toBe('red')
      expect(evaluate(provider, 'early-a').value).not.toBe('green')
      expect(seen).toEqual(expect.objectContaining({ ready: 0, stale: 1, error: 0, changed: afterCache }))
    })

    it('does not serve stored flags that are past expireAfter', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = withCache({ expireAfter: 1000, initialFlagsConfiguration: cachedFlags(Date.now() - 5000) })
      const initializing = provider.initialize(context)
      await tick(80)
      expect(provider.status).toBe(ProviderStatus.NOT_READY)

      stream.write(header + flag('early-a', 'red') + marker)
      await initializing
      expect(evaluate(provider, 'early-a').value).toBe('red')
    })

    it('does not serve stored flags with initialFetchTimeoutMs 0', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = withCache({ initialFetchTimeoutMs: 0 })
      const initializing = provider.initialize(context)
      await tick(80)
      expect(provider.status).toBe(ProviderStatus.NOT_READY)

      stream.write(header + flag('early-a', 'red') + marker)
      await initializing
      expect(provider.status).toBe(ProviderStatus.READY)
    })

    it('keeps waiting when there are no stored flags', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
      let awaited = false
      jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockReturnValue({
        // biome-ignore lint/suspicious/noThenProperty: observes when the stored flags are first awaited
        then(resolve: (value: undefined) => void) {
          awaited = true
          resolve(undefined)
        },
      } as never)
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create({ ...initialFlagsLoaded, initialFetchTimeoutMs: 20 })
      const initializing = provider.initialize(context)
      await jest.advanceTimersByTimeAsync(10)
      expect(awaited).toBe(false)

      await jest.advanceTimersByTimeAsync(40)
      expect(awaited).toBe(true)
      expect(provider.status).toBe(ProviderStatus.NOT_READY)
      stream.write(header + flag('early-a', 'red') + marker)
      await jest.advanceTimersByTimeAsync(5)
      await initializing
      expect(provider.status).toBe(ProviderStatus.READY)
      expect(evaluate(provider, 'early-a').value).toBe('red')
    })

    it('applies only to the first fetch of an initialization', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
      let awaited = false
      jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockReturnValue({
        // biome-ignore lint/suspicious/noThenProperty: observes when the stored flags are first awaited
        then(resolve: (value: undefined) => void) {
          awaited = true
          resolve(undefined)
        },
      } as never)
      flagConfigurationFetch.mockResolvedValueOnce(jsonResponse())
      const provider = create({ ...initialFlagsLoaded, initialFetchTimeoutMs: 20 })
      const initializing = provider.initialize(context)
      await jest.advanceTimersByTimeAsync(5)
      await initializing

      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(stream.response)
      const changing = provider.onContextChange(context, { targetingKey: 'user-2' })
      await jest.advanceTimersByTimeAsync(200)
      expect(awaited).toBe(false)
      stream.write(header + flag('early-a', 'red') + marker)
      await jest.advanceTimersByTimeAsync(5)
      await changing
    })
  })
  describe('a stored configuration in IndexedDB', () => {
    const other = { targetingKey: 'user-2' }
    const stored = async (forContext = context) => {
      const config = cachedFlags()
      const entry: FlagsConfiguration = {
        precomputed: { ...(config.precomputed as NonNullable<FlagsConfiguration['precomputed']>), context: forContext },
      }
      new IndexedDBFlagsCache(options.clientToken).set(entry, forContext)
      await tick(30)
    }

    describe('initialFlagsLoaded', () => {
      it('keeps the stored values of the flags outside the initial set until the full set replaces them', async () => {
        await stored()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({ ...initialFlagsLoaded, initialFetchTimeoutMs: 0 })
        const seen = track(provider)
        stream.write(header + flag('early-a', 'green') + marker)
        await provider.initialize(context)

        expect(provider.status).toBe(ProviderStatus.READY)
        expect(evaluate(provider, 'early-a')).toEqual(
          expect.objectContaining({ value: 'green', reason: 'TARGETING_MATCH' })
        )
        expect(evaluate(provider, 'string-flag')).toEqual(expect.objectContaining({ value: 'red', reason: 'CACHED' }))
        expect(evaluate(provider, 'unknown-flag').reason).toBe('PENDING')
        expect(seen.changed).toBe(0)

        stream.write(flag('early-a', 'green') + flag('later-b', 'blue') + end)
        stream.close()
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
        await tick(20)
        expect(seen.changed).toBe(1)
        expect(evaluate(provider, 'later-b').value).toBe('blue')
        expect(evaluate(provider, 'string-flag').errorCode).toBe('FLAG_NOT_FOUND')
      })

      it('lets a network flag in the initial set override its stored value', async () => {
        await stored()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({ ...initialFlagsLoaded, initialFetchTimeoutMs: 0 })
        stream.write(header + flag('string-flag', 'network') + marker)
        await provider.initialize(context)

        expect(evaluate(provider, 'string-flag')).toEqual(
          expect.objectContaining({ value: 'network', reason: 'TARGETING_MATCH' })
        )
      })

      it('keeps the stored values and turns the missing flags into errors when the stream is cut', async () => {
        jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        await stored()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({ ...initialFlagsLoaded, initialFetchTimeoutMs: 0 })
        const seen = track(provider)
        stream.write(header + flag('early-a', 'green') + marker)
        await provider.initialize(context)
        stream.close()
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
        await tick(20)

        expect(provider.status).toBe(ProviderStatus.STALE)
        expect(seen.error).toBe(0)
        expect(seen.changed).toBe(0)
        expect(evaluate(provider, 'string-flag').value).toBe('red')
        expect(evaluate(provider, 'unknown-flag').errorCode).toBe('GENERAL')
      })

      it('answers PENDING for every flag outside the initial set when there is no stored configuration', async () => {
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({ ...initialFlagsLoaded, initialFetchTimeoutMs: 0 })
        stream.write(header + flag('early-a', 'green') + marker)
        await provider.initialize(context)

        expect(evaluate(provider, 'early-a').value).toBe('green')
        expect(evaluate(provider, 'string-flag').reason).toBe('PENDING')
      })

      it('does not use a stored configuration of another context', async () => {
        await stored(other)
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({ ...initialFlagsLoaded, initialFetchTimeoutMs: 0 })
        stream.write(header + flag('early-a', 'green') + marker)
        await provider.initialize(context)

        expect(evaluate(provider, 'string-flag').reason).toBe('PENDING')
      })
    })

    describe('allFlagsLoaded', () => {
      it('serves the stored flags as STALE and settles cached when the first stream is cut', async () => {
        jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        await stored()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({ initialFetchTimeoutMs: 0 })
        const seen = track(provider)
        stream.write(header + flag('early-a', 'green') + marker)
        stream.close()
        await provider.initialize(context)
        await tick(30)

        expect(provider.status).toBe(ProviderStatus.STALE)
        expect(seen.error).toBe(0)
        expect(evaluate(provider, 'string-flag')).toEqual(expect.objectContaining({ value: 'red' }))
        expect(evaluate(provider, 'early-a').value).not.toBe('green')
        await expect(provider.allFlagsLoaded()).resolves.toBe('cached')
      })

      it('still fails initialize when there is no stored configuration', async () => {
        jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({ initialFetchTimeoutMs: 0 })
        stream.write(header + flag('early-a', 'green') + marker)
        stream.close()
        await expect(provider.initialize(context)).rejects.toThrow()
        expect(provider.status).toBe(ProviderStatus.ERROR)
      })

      it('serves the stored flags as READY with reason CACHED at the first fetch timeout, although the initial flags arrived', async () => {
        await stored()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({ initialFetchTimeoutMs: 40 })
        const seen = track(provider)
        stream.write(header + flag('early-a', 'green') + marker)
        await provider.initialize(context)

        expect(provider.status).toBe(ProviderStatus.READY)
        expect(evaluate(provider, 'string-flag')).toEqual(expect.objectContaining({ value: 'red', reason: 'CACHED' }))
        expect(await settledWithin(provider.allFlagsLoaded())).toBe(false)

        stream.write(flag('early-a', 'green') + flag('later-b', 'blue') + end)
        stream.close()
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
        await tick(20)
        expect(provider.status).toBe(ProviderStatus.READY)
        expect(evaluate(provider, 'later-b').value).toBe('blue')
        expect(seen).toEqual(expect.objectContaining({ ready: 0, stale: 0, error: 0 }))
      })

      it('does not serve the stored flags when the full set arrives before the first fetch timeout', async () => {
        await stored()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({ initialFetchTimeoutMs: 500 })
        stream.write(header + flag('early-a', 'green') + marker + flag('early-a', 'green') + end)
        stream.close()
        await provider.initialize(context)

        expect(evaluate(provider, 'early-a').reason).toBe('TARGETING_MATCH')
        expect(evaluate(provider, 'string-flag').errorCode).toBe('FLAG_NOT_FOUND')
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      })
    })

    it('never serves a stored configuration of another context at the first fetch timeout', async () => {
      await stored(other)
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create({ ...initialFlagsLoaded, initialFetchTimeoutMs: 20 })
      const initializing = provider.initialize(context)
      await tick(80)

      expect(provider.status).toBe(ProviderStatus.NOT_READY)
      stream.write(header + flag('early-a', 'green') + marker)
      await initializing
      expect(evaluate(provider, 'string-flag').reason).toBe('PENDING')
    })

    // RFC, Failure modes: "If the network attempt definitively fails (an error or a protocol violation), the cache is
    // served with PROVIDER_STALE, and allFlagsLoaded() resolves 'cached'."
    describe.each([
      ['initialFlagsLoaded', initialFlagsLoaded],
      ['allFlagsLoaded', startup()],
    ])('an HTTP 500 on the request without a retrying fetch (%s)', (_name, mode) => {
      it('serves the stored flags as STALE, once, and resolves allFlagsLoaded with cached', async () => {
        await stored()
        flagConfigurationFetch.mockResolvedValue(edge500())
        const provider = create(mode)
        const seen = track(provider)
        await provider.initialize(context)
        await tick(30)

        expect(flagConfigurationFetch).toHaveBeenCalledTimes(1)
        expect(provider.status).toBe(ProviderStatus.STALE)
        expect(seen.error).toBe(0)
        expect(evaluate(provider, 'string-flag')).toEqual(expect.objectContaining({ value: 'red' }))
        await expect(provider.allFlagsLoaded()).resolves.toBe('cached')
      })
    })

    describe('a context change that stalls', () => {
      const fakeTimers = () => jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
      const changeContext = async (mode: ProgressiveLoadingOptions) => {
        flagConfigurationFetch.mockResolvedValueOnce(jsonResponse())
        const provider = create(mode)
        await provider.initialize(context)
        const seen = track(provider)
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(stream.response)
        const changing = provider.onContextChange(context, other).then(
          () => undefined,
          (error: Error) => error
        )
        return { provider, seen, stream, changing }
      }

      it.each([
        ['initialFlagsLoaded', initialFlagsLoaded],
        ['allFlagsLoaded', startup()],
      ])('goes to ERROR after 5 s without a stored configuration for the new context (%s)', async (_name, mode) => {
        fakeTimers()
        const { provider, seen, stream, changing } = await changeContext(mode)
        let allLoaded = false
        void provider.allFlagsLoaded().then(() => (allLoaded = true))
        await jest.advanceTimersByTimeAsync(4999)
        expect(provider.status).toBe(ProviderStatus.RECONCILING)
        await jest.advanceTimersByTimeAsync(1)

        expect((await changing)?.message).toBe('The flag configuration did not load within 5000 ms')
        expect(provider.status).toBe(ProviderStatus.ERROR)
        expect(seen.error).toBe(1)
        expect(allLoaded).toBe(false)

        stream.write(header + flag('early-a', 'green') + marker + flag('early-a', 'green') + end)
        stream.close()
        await jest.advanceTimersByTimeAsync(20)
        expect(provider.status).toBe(ProviderStatus.READY)
      })

      it.each([
        ['initialFlagsLoaded', initialFlagsLoaded],
        ['allFlagsLoaded', startup()],
      ])('serves a stored configuration for the new context as STALE after 5 s (%s)', async (_name, mode) => {
        await stored(other)
        fakeTimers()
        const { provider, seen, stream, changing } = await changeContext(mode)
        await jest.advanceTimersByTimeAsync(5000)

        expect(await changing).toBeUndefined()
        expect(provider.status).toBe(ProviderStatus.STALE)
        expect(seen.error).toBe(0)
        expect(evaluate(provider, 'string-flag').value).toBe('red')

        stream.write(header + flag('early-a', 'green') + marker + flag('early-a', 'green') + end)
        stream.close()
        await jest.advanceTimersByTimeAsync(20)
        expect(provider.status).toBe(ProviderStatus.READY)
      })

      it('does not serve a stored configuration of a third context', async () => {
        await stored({ targetingKey: 'user-3' })
        fakeTimers()
        const { provider, changing } = await changeContext(startup())
        await jest.advanceTimersByTimeAsync(5000)

        expect((await changing)?.message).toBe('The flag configuration did not load within 5000 ms')
        expect(provider.status).toBe(ProviderStatus.ERROR)
      })
    })
  })

  describe.each([
    ['initialFlagsLoaded', initialFlagsLoaded],
    ['allFlagsLoaded', startup()],
  ])('a refresh for the same context (%s)', (_name, mode) => {
    async function loaded() {
      const first = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(first.response)
      const provider = create(mode)
      first.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
      first.close()
      await provider.initialize(context)
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      return { provider, seen: track(provider) }
    }

    it('completes with one CONFIGURATION_CHANGED and no READY', async () => {
      const { provider, seen } = await loaded()
      const second = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(second.response)
      second.write(
        header + flag('early-a', 'green') + marker + flag('early-a', 'green') + flag('later-b', 'yellow') + end
      )
      second.close()
      await provider.onContextChange(context, context)
      await tick(30)

      expect(seen).toEqual(expect.objectContaining({ changed: 1, ready: 0, error: 0 }))
      expect(evaluate(provider, 'later-b').value).toBe('yellow')
    })

    it('keeps the complete configuration as STALE, with one CONFIGURATION_CHANGED from the fallback, when its stream is cut', async () => {
      const { provider, seen } = await loaded()
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      const second = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(second.response)
      second.write(header + flag('early-a', 'green') + marker)
      second.close()
      await provider.onContextChange(context, context).catch(() => undefined)
      await tick(30)

      expect(provider.status).toBe(ProviderStatus.STALE)
      expect(seen.stale).toBe(1)
      expect(seen.changed).toBe(1)
      expect(seen.error).toBe(0)
      expect(evaluate(provider, 'later-b').value).toBe('blue')
      await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
    })

    it.each([
      ['fails', () => Promise.reject(new Error('network down'))],
      [
        'ends before the initial flags',
        () => {
          const stream = streamedResponse()
          stream.write(header)
          stream.close()
          return Promise.resolve(stream.response)
        },
      ],
    ])('leaves the provider STALE with the same values when it %s', async (_case, respond) => {
      const { provider, seen } = await loaded()
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      flagConfigurationFetch.mockImplementationOnce(respond)
      await provider.onContextChange(context, context).catch(() => undefined)
      await tick(30)

      expect(provider.status).toBe(ProviderStatus.STALE)
      expect(seen.stale).toBeGreaterThanOrEqual(1)
      expect(seen.error).toBe(0)
      expect(evaluate(provider, 'later-b').value).toBe('blue')
    })
  })

  describe('READY and the rest of the stream', () => {
    /** A body whose chunks are all buffered, and whose reads are logged. */
    function bufferedBody(chunks: string[], log: string[]) {
      let reads = 0
      return {
        getReader: () => ({
          read: async () => {
            const text = chunks[reads]
            log.push(`read:${++reads}`)
            return text === undefined ? { done: true, value: undefined } : { done: false, value: encoder.encode(text) }
          },
          cancel: async () => undefined,
        }),
      }
    }

    it.each([
      ['an immediate install', undefined],
      ['an install that waits a macrotask', 10],
    ])('does not read a second, buffered chunk before READY (%s)', async (_name, installDelay) => {
      const log: string[] = []
      const rest = Array.from({ length: 50 }, (_, index) => flag(`later-${index}`, 'x')).join('')
      flagConfigurationFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': NDJSON }),
        body: bufferedBody([header + flag('early-a', 'red') + marker + rest, rest + end], log),
      })
      if (installDelay !== undefined)
        jest
          .spyOn(
            DatadogProvider.prototype as never as { maybeClearExposureCache(): Promise<void> },
            'maybeClearExposureCache'
          )
          .mockImplementation(() => tick(installDelay).then(() => undefined))
      await OpenFeature.setContext(context)
      OpenFeature.addHandler(ProviderEvents.Ready, () => log.push('ready'))
      // The SDK runs a new handler at once when its current provider is already ready.
      log.length = 0
      const provider = create(initialFlagsLoaded)
      await OpenFeature.setProviderAndWait(provider)
      log.push('awaited')
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')

      expect(log.indexOf('ready')).toBeGreaterThan(-1)
      expect(log.indexOf('read:2')).toBeGreaterThan(log.indexOf('ready'))
    })
  })
  describe('an HTTP 5xx on the progressive request', () => {
    it.each([
      ['initialFlagsLoaded', initialFlagsLoaded],
      ['allFlagsLoaded', startup()],
    ])('is retried by a withRetry fetch before the first byte, then streams to READY (%s)', async (_name, mode) => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      const stream = streamedResponse()
      const inner = jest
        .fn()
        .mockResolvedValueOnce({ ...edge500(), status: 503 })
        .mockResolvedValueOnce(stream.response)
      const provider = create({ ...mode, flagConfigurationFetch: withRetry(inner, 1) })
      const seen = track(provider)
      stream.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
      stream.close()
      await provider.initialize(context)
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')

      expect(inner).toHaveBeenCalledTimes(2)
      expect(provider.status).toBe(ProviderStatus.READY)
      expect(seen.error).toBe(0)
      expect(evaluate(provider, 'early-a').value).toBe('red')
      expect(evaluate(provider, 'later-b').value).toBe('blue')
    })

    // RFC, Failure modes: with no cache and no configuration the network failure is an error, and allFlagsLoaded()
    // resolves 'failed'.
    it.each([
      ['initialFlagsLoaded', initialFlagsLoaded],
      ['allFlagsLoaded', startup()],
    ])('fails initialization once when the fetch does not retry and there is no cache (%s)', async (_name, mode) => {
      flagConfigurationFetch.mockResolvedValue(edge500())
      const provider = create(mode)
      await expect(provider.initialize(context)).rejects.toThrow('Failed to fetch flag configuration')

      expect(flagConfigurationFetch).toHaveBeenCalledTimes(1)
      expect(provider.status).toBe(ProviderStatus.ERROR)
      await expect(provider.allFlagsLoaded()).resolves.toBe('failed')
    })
  })
  describe('stalls the demo fault matrix found', () => {
    const fakeTimers = (now?: number) =>
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'], ...(now ? { now } : {}) })
    const flush = async () => {
      for (let step = 0; step < 10; step++) await new Promise((resolve) => realSetImmediate(resolve))
    }

    // RFC, Failure modes: "At the 5 s init timeout, initialize() rejects with one PROVIDER_ERROR".
    describe.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)('the init timeout (%s)', (mode) => {
      it.each([
        ['before the initial flags', ''],
        ['in the middle of the initial flags', header + flag('early-a', 'red')],
      ])('emits one PROVIDER_ERROR when the stream stalls %s', async (_name, written) => {
        fakeTimers()
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const errors: Array<string | undefined> = []
        OpenFeature.addHandler(ProviderEvents.Error, (details) => errors.push(details?.message))
        await OpenFeature.setContext(context)
        const provider = create(startup({ providerReadyWhen: mode }))
        const waiting = OpenFeature.setProviderAndWait(provider).then(
          () => undefined,
          (error: Error) => error
        )
        if (written) stream.write(written)
        await jest.advanceTimersByTimeAsync(5100)
        expect((await waiting)?.message).toBe('The flag configuration did not load within 5000 ms')
        await jest.advanceTimersByTimeAsync(1000)

        expect(errors).toEqual(['The flag configuration did not load within 5000 ms'])
      })
    })

    // RFC, Failure modes: "On a refresh, a cut keeps the complete configuration and emits PROVIDER_STALE in both
    // modes. allFlagsLoaded() resolves 'partial'." The two installs that follow the 5 s init timeout both wait for the
    // exposure cache, so either can land first.
    describe.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)(
      'a same-context refresh that stalls after its initial flags (%s)',
      (mode) => {
        it.each([
          ['at the marker, the fallback installs first', '', [0, 20]],
          ['at the marker, the late flags install first', '', [20, 0]],
          ['inside the rest, the fallback installs first', flag('early-a', 'green') + flag('later-b', 'yel'), [0, 20]],
          ['inside the rest, the late flags install first', flag('early-a', 'green') + flag('later-b', 'yel'), [20, 0]],
        ])('keeps the complete configuration and ends STALE %s', async (_name, rest, delays) => {
          const first = streamedResponse()
          flagConfigurationFetch.mockResolvedValueOnce(first.response)
          const provider = create(startup({ providerReadyWhen: mode }))
          const seen = track(provider)
          first.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
          first.close()
          await OpenFeature.setContext(context)
          await OpenFeature.setProviderAndWait(provider)
          await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
          await flush()

          fakeTimers(Date.now())
          jest.spyOn(display, 'warn').mockImplementation(() => undefined)
          const clear = DatadogProvider.prototype as never as {
            maybeClearExposureCache(...args: unknown[]): Promise<void>
          }
          const real = clear.maybeClearExposureCache
          let calls = 0
          jest.spyOn(clear, 'maybeClearExposureCache').mockImplementation(async function (this: unknown, ...args) {
            const steps = delays[calls++] ?? 0
            for (let step = 0; step < steps; step++) await new Promise((resolve) => realSetImmediate(resolve))
            return real.apply(this, args)
          })
          const second = streamedResponse()
          flagConfigurationFetch.mockResolvedValueOnce(second.response)
          second.write(header + flag('early-a', 'green') + marker + rest)
          const refreshing = OpenFeature.setContext({ ...context }).then(
            () => undefined,
            () => undefined
          )
          const seenLater: string[] = []
          for (let elapsed = 0; elapsed < 12_000; elapsed += 500) {
            await jest.advanceTimersByTimeAsync(500)
            await flush()
            const later = evaluate(provider, 'later-b')
            seenLater.push(`${later.value}/${later.reason}`)
          }
          await refreshing

          expect([...new Set(seenLater)]).toEqual(['blue/TARGETING_MATCH'])
          expect(evaluate(provider, 'early-a').value).toBe('red')
          expect(provider.status).toBe(ProviderStatus.STALE)
          expect(seen.error).toBe(0)
          await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
        })
      }
    )

    // RFC, Readiness events: "A context change emits RECONCILING then CONTEXT_CHANGED, or ERROR on failure, and never
    // READY." State table: allFlagsLoaded, initial_flags, event fired: none.
    it('installs nothing and fires one PROVIDER_ERROR when a context change is cut after its initial flags (allFlagsLoaded)', async () => {
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      const first = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(first.response)
      const provider = create(startup())
      first.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
      first.close()
      await OpenFeature.setContext(context)
      await OpenFeature.setProviderAndWait(provider)
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')

      const events: string[] = []
      for (const event of [
        ProviderEvents.ConfigurationChanged,
        ProviderEvents.ContextChanged,
        ProviderEvents.Error,
        ProviderEvents.Ready,
        ProviderEvents.Stale,
      ])
        OpenFeature.addHandler(event, () => events.push(event))
      events.length = 0
      const second = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(second.response)
      second.write(header + flag('early-a', 'green') + marker)
      second.close()
      await OpenFeature.setContext({ targetingKey: 'user-2' })
      await tick(50)

      expect(events).toEqual([ProviderEvents.Error])
      expect(evaluate(provider, 'early-a').value).not.toBe('green')
      await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
    })

    // RFC, Readiness events: "or ERROR on failure"; one PROVIDER_ERROR for each failed initialization or context change.
    describe.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)('a definitive failure (%s)', (mode) => {
      it('emits one PROVIDER_ERROR when initialization fails', async () => {
        flagConfigurationFetch.mockRejectedValue(new Error('Failed to fetch'))
        const errors: Array<string | undefined> = []
        OpenFeature.addHandler(ProviderEvents.Error, (details) => errors.push(details?.message))
        await OpenFeature.setContext(context)
        await OpenFeature.setProviderAndWait(create(startup({ providerReadyWhen: mode }))).catch(() => undefined)
        await tick(30)
        expect(errors).toEqual(['Failed to fetch'])
      })

      it('emits one PROVIDER_ERROR when a context change fails', async () => {
        const first = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(first.response)
        const provider = create(startup({ providerReadyWhen: mode }))
        first.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
        first.close()
        await OpenFeature.setContext(context)
        await OpenFeature.setProviderAndWait(provider)
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
        const errors: Array<string | undefined> = []
        OpenFeature.addHandler(ProviderEvents.Error, (details) => errors.push(details?.message))
        flagConfigurationFetch.mockRejectedValue(new Error('Failed to fetch'))
        await OpenFeature.setContext({ targetingKey: 'user-2' })
        await tick(30)
        expect(errors).toHaveLength(1)
      })
    })
  })
  // Mark, Dec 17, fault-matrix decisions.
  describe('fault-matrix decisions', () => {
    const fakeTimers = (now?: number) =>
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'], ...(now ? { now } : {}) })
    const flush = async () => {
      for (let step = 0; step < 10; step++) await new Promise((resolve) => realSetImmediate(resolve))
    }
    const full = header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end
    const loadedProvider = async (mode: 'initialFlagsLoaded' | 'allFlagsLoaded') => {
      const first = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(first.response)
      const provider = create(startup({ providerReadyWhen: mode }))
      const seen = track(provider)
      first.write(full)
      first.close()
      await OpenFeature.setContext(context)
      await OpenFeature.setProviderAndWait(provider)
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      await flush()
      return { provider, seen }
    }

    describe('1. a protocol break after the initial flags is a cut', () => {
      it('on a first load under initialFlagsLoaded: STALE and partial', async () => {
        jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(stream.response)
        const provider = create(startup({ providerReadyWhen: 'initialFlagsLoaded' }))
        const seen = track(provider)
        stream.write(header + flag('early-a', 'red') + marker + header)
        await provider.initialize(context)
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')

        expect(provider.status).toBe(ProviderStatus.STALE)
        expect(seen).toEqual(expect.objectContaining({ stale: 1, error: 0, ready: 0 }))
        expect(evaluate(provider, 'early-a').value).toBe('red')
        expect(evaluate(provider, 'later-b').errorMessage).toBe('configuration incomplete')
      })

      it.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)(
        'on a refresh (%s): keeps the complete configuration with STALE',
        async (mode) => {
          const { provider, seen } = await loadedProvider(mode)
          jest.spyOn(display, 'warn').mockImplementation(() => undefined)
          const second = streamedResponse()
          flagConfigurationFetch.mockResolvedValueOnce(second.response)
          second.write(header + flag('early-a', 'green') + marker + header)
          await OpenFeature.setContext({ ...context }).catch(() => undefined)
          await tick(50)

          expect(provider.status).toBe(ProviderStatus.STALE)
          expect(seen.stale).toBeGreaterThan(0)
          expect(seen.error).toBe(0)
          expect(evaluate(provider, 'later-b')).toEqual(expect.objectContaining({ value: 'blue' }))
          expect(evaluate(provider, 'early-a').value).toBe('red')
          await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
        }
      )
    })

    describe('2. a context change under initialFlagsLoaded completes at its initial flags', () => {
      it('fires CONTEXT_CHANGED once they are installed, and a later cut gives STALE and partial', async () => {
        const { provider } = await loadedProvider('initialFlagsLoaded')
        const events: string[] = []
        for (const event of [
          ProviderEvents.ConfigurationChanged,
          ProviderEvents.ContextChanged,
          ProviderEvents.Error,
          ProviderEvents.Ready,
          ProviderEvents.Reconciling,
          ProviderEvents.Stale,
        ])
          OpenFeature.addHandler(event, () => events.push(event))
        events.length = 0
        const second = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(second.response)
        second.write(header + flag('early-a', 'green') + marker)
        await OpenFeature.setContext({ targetingKey: 'user-2' })
        await tick(30)

        // The SDK and the provider each emit RECONCILING.
        expect([...new Set(events)]).toEqual([ProviderEvents.Reconciling, ProviderEvents.ContextChanged])
        expect(provider.status).toBe(ProviderStatus.READY)
        expect(evaluate(provider, 'early-a').value).toBe('green')
        expect(evaluate(provider, 'later-b').value).not.toBe('blue')

        second.close()
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
        await tick(30)
        expect(provider.status).toBe(ProviderStatus.STALE)
        expect(evaluate(provider, 'early-a').value).toBe('green')
        expect(evaluate(provider, 'later-b')).toEqual(
          expect.objectContaining({ reason: 'ERROR', errorCode: 'GENERAL', errorMessage: 'configuration incomplete' })
        )
        expect(events).not.toContain(ProviderEvents.Ready)
        expect(events).not.toContain(ProviderEvents.Error)
      })
    })

    describe('3. allFlagsLoaded with an exact-context stored configuration, cut after the initial flags', () => {
      it.each([
        ['before the first fetch timeout', 0],
        ['after the first fetch timeout', 40],
      ])('the cache rule wins: STALE, cached, reason CACHED (%s)', async (_name, initialFetchTimeoutMs) => {
        jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        const config = cachedFlags()
        new IndexedDBFlagsCache(options.clientToken).set(config, context)
        await tick(30)
        const stream = streamedResponse()
        flagConfigurationFetch.mockResolvedValue(stream.response)
        const provider = create({ initialFetchTimeoutMs })
        const seen = track(provider)
        stream.write(header + flag('early-a', 'green') + marker)
        const initializing = provider.initialize(context)
        if (initialFetchTimeoutMs) await tick(80)
        stream.close()
        await initializing
        await tick(30)

        expect(provider.status).toBe(ProviderStatus.STALE)
        expect(seen.error).toBe(0)
        expect(evaluate(provider, 'string-flag')).toEqual(expect.objectContaining({ value: 'red', reason: 'CACHED' }))
        expect(evaluate(provider, 'early-a').value).not.toBe('green')
        await expect(provider.allFlagsLoaded()).resolves.toBe('cached')
      })
    })

    // Mark, Dec 17, fault-matrix decisions, 4: "keeps the complete configuration and is still read until the idle timeout".
    describe.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)(
      '4b. a same-context refresh with no bytes after a stall before the initial flags (%s)',
      (mode) => {
        it.each([
          ['at the start', ''],
          ['inside the initial flags', header + flag('early-a', 'green')],
        ])('is aborted at the idle timeout, %s, and keeps the complete configuration', async (_name, written) => {
          const { provider, seen } = await loadedProvider(mode)
          fakeTimers(Date.now())
          const second = streamedResponse()
          flagConfigurationFetch.mockResolvedValueOnce(second.response)
          if (written) second.write(written)
          const staleBefore = seen.stale
          const refreshing = OpenFeature.setContext({ ...context }).then(
            () => undefined,
            () => undefined
          )
          let settled: string | undefined
          void provider.allFlagsLoaded().then((outcome) => (settled = outcome))
          await jest.advanceTimersByTimeAsync(5100)
          await flush()
          expect(provider.status).toBe(ProviderStatus.STALE)
          await jest.advanceTimersByTimeAsync(4500)
          await flush()
          expect(settled).toBeUndefined()
          await jest.advanceTimersByTimeAsync(1000)
          await flush()
          await refreshing

          expect(settled).toBe('partial')
          expect(second.cancelled).toBe(true)
          expect(provider.status).toBe(ProviderStatus.STALE)
          expect(seen.stale - staleBefore).toBe(1)
          expect(seen.error).toBe(0)
          expect(evaluate(provider, 'later-b')).toEqual(expect.objectContaining({ value: 'blue' }))
          expect(evaluate(provider, 'early-a').value).toBe('red')
        })
      }
    )

    // An idle timeout is the absence of bytes for the idle period, not the time since the request started.
    describe.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)(
      '4c. the idle timeout of a same-context refresh counts from the last byte (%s)',
      (mode) => {
        it('does not abort a refresh that keeps receiving bytes before its initial flags complete', async () => {
          const { provider, seen } = await loadedProvider(mode)
          fakeTimers(Date.now())
          const second = streamedResponse()
          flagConfigurationFetch.mockResolvedValueOnce(second.response)
          second.write(header)
          const refreshing = OpenFeature.setContext({ ...context }).then(
            () => undefined,
            () => undefined
          )
          let settled: string | undefined
          void provider.allFlagsLoaded().then((outcome) => (settled = outcome))
          for (const at of [3000, 6000, 9000, 12000]) {
            await jest.advanceTimersByTimeAsync(3000)
            await flush()
            if (at === 6000) expect(provider.status).toBe(ProviderStatus.STALE)
            second.write(flag('early-a', 'green'))
          }
          await jest.advanceTimersByTimeAsync(1000)
          second.write(marker)
          await jest.advanceTimersByTimeAsync(500)
          await flush()
          expect(settled).toBeUndefined()
          expect(second.cancelled).toBe(false)
          expect(evaluate(provider, 'later-b').value).toBe('blue')

          second.write(flag('early-a', 'green') + flag('later-b', 'yellow') + end)
          second.close()
          await jest.advanceTimersByTimeAsync(1000)
          await flush()
          await refreshing
          expect(settled).toBe('complete')
          expect(evaluate(provider, 'later-b').value).toBe('yellow')
          expect(provider.status).toBe(ProviderStatus.READY)
          expect(seen.error).toBe(0)
        })

        it('aborts one idle period after the last byte', async () => {
          const { provider, seen } = await loadedProvider(mode)
          fakeTimers(Date.now())
          const second = streamedResponse()
          flagConfigurationFetch.mockResolvedValueOnce(second.response)
          second.write(header)
          const refreshing = OpenFeature.setContext({ ...context }).then(
            () => undefined,
            () => undefined
          )
          let settled: string | undefined
          void provider.allFlagsLoaded().then((outcome) => (settled = outcome))
          await jest.advanceTimersByTimeAsync(2000)
          second.write(flag('early-a', 'green'))
          await jest.advanceTimersByTimeAsync(9500)
          await flush()
          expect(settled).toBeUndefined()
          await jest.advanceTimersByTimeAsync(1000)
          await flush()
          await refreshing

          expect(settled).toBe('partial')
          expect(second.cancelled).toBe(true)
          expect(provider.status).toBe(ProviderStatus.STALE)
          expect(seen.error).toBe(0)
          expect(evaluate(provider, 'later-b').value).toBe('blue')
        })
      }
    )

    describe('4. a same-context refresh that stalls gives STALE at the 5 s timeout', () => {
      it.each([
        ['before the initial flags', ''],
        ['after the initial flags', header + flag('early-a', 'green') + marker],
      ])('%s: keeps the complete configuration and keeps reading the stream', async (_name, written) => {
        const { provider, seen } = await loadedProvider('initialFlagsLoaded')
        fakeTimers(Date.now())
        const second = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(second.response)
        if (written) second.write(written)
        const refreshing = OpenFeature.setContext({ ...context }).then(
          () => undefined,
          () => undefined
        )
        await jest.advanceTimersByTimeAsync(5100)
        await flush()
        await refreshing

        expect(provider.status).toBe(ProviderStatus.STALE)
        expect(seen.error).toBe(0)
        expect(evaluate(provider, 'later-b')).toEqual(expect.objectContaining({ value: 'blue' }))
        expect(evaluate(provider, 'early-a').value).toBe('red')

        // Still read: the initial flags arrive after the timeout, and still do not replace the complete configuration.
        if (!written) {
          second.write(header + flag('early-a', 'green') + marker)
          await jest.advanceTimersByTimeAsync(500)
          await flush()
          expect(evaluate(provider, 'later-b').value).toBe('blue')
          expect(evaluate(provider, 'early-a').value).toBe('red')
        }
        // The stream finishes before its idle timeout and replaces the configuration.
        second.write(flag('early-a', 'green') + flag('later-b', 'yellow') + end)
        second.close()
        await jest.advanceTimersByTimeAsync(1000)
        await flush()
        expect(evaluate(provider, 'later-b').value).toBe('yellow')
        expect(evaluate(provider, 'early-a').value).toBe('green')
        expect(provider.status).toBe(ProviderStatus.READY)
      })
    })
  })

  // Mark, Dec 17, fault-matrix decisions: after a failed precompute context change the provider serves code defaults
  // with reason ERROR until a load succeeds, or the stored configuration of the new context with STALE. It never
  // serves the previous context's values or logs exposures for them.
  describe('after a failed context change', () => {
    const fakeTimers = (now?: number) =>
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'], ...(now ? { now } : {}) })
    const other = { targetingKey: 'user-2' }
    const exposureCalls = () =>
      (global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).includes('exposures'))
    const failures: Array<[string, 'initialFlagsLoaded' | 'allFlagsLoaded', () => void]> = []
    const cut = (written: string) => () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      stream.write(written)
      stream.close()
    }
    for (const mode of ['initialFlagsLoaded', 'allFlagsLoaded'] as const) {
      failures.push([`a cut before the initial flags (${mode})`, mode, cut(header + flag('early-a', 'green'))])
      failures.push([
        `a connection reset (${mode})`,
        mode,
        () => flagConfigurationFetch.mockRejectedValue(new Error('Failed to fetch')),
      ])
      failures.push([`an HTTP 500 (${mode})`, mode, () => flagConfigurationFetch.mockResolvedValue(edge500())])
    }
    failures.push([
      'a cut after the initial flags (allFlagsLoaded)',
      'allFlagsLoaded',
      cut(header + flag('early-a', 'green') + marker),
    ])

    describe.each([
      ['no stored configuration for the new context', false],
      ['a stored configuration for the new context', true],
    ])('with %s', (_cache, withCache) => {
      it.each(failures)('%s', async (_name, mode, fail) => {
        jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        const first = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(first.response)
        const provider = create({
          ...startup({ providerReadyWhen: mode }),
          trackExposures: true,
          initialFetchTimeoutMs: 0,
        })
        first.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
        first.close()
        await OpenFeature.setContext(context)
        await OpenFeature.setProviderAndWait(provider)
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
        if (withCache) {
          const stored = cachedFlags()
          new IndexedDBFlagsCache(options.clientToken).set(
            {
              precomputed: {
                ...(stored.precomputed as NonNullable<FlagsConfiguration['precomputed']>),
                context: other,
              },
            },
            other
          )
          await tick(30)
        }
        const errors: Array<string | undefined> = []
        OpenFeature.addHandler(ProviderEvents.Error, (details) => errors.push(details?.message))
        fakeTimers(Date.now())
        fail()
        const changing = OpenFeature.setContext(other).catch(() => undefined)
        await jest.advanceTimersByTimeAsync(100)
        await changing

        const client = OpenFeature.getClient()
        const old = ['later-b', 'early-a'].map((key) => client.getStringDetails(key, 'default'))
        for (const details of old) expect(details.value).toBe('default')
        if (withCache) {
          expect(provider.status).toBe(ProviderStatus.STALE)
          expect(client.getStringDetails('string-flag', 'default').value).toBe('red')
          expect(errors).toEqual([])
          for (const details of old) expect(details.errorCode).toBe('FLAG_NOT_FOUND')
        } else {
          expect(provider.status).toBe(ProviderStatus.ERROR)
          for (const details of old)
            expect(details).toEqual(expect.objectContaining({ reason: 'ERROR', errorCode: 'GENERAL' }))
          expect(errors).toHaveLength(1)
        }
        await jest.advanceTimersByTimeAsync(31_000)
        const bodies = exposureCalls().map(([, init]) => String(init.body))
        expect(bodies.filter((body) => body.includes('later-b') || body.includes('early-a'))).toEqual([])
      })
    })
  })

  // #548: with clientReadyOn CONFIGURATION, an eligible stored configuration makes the provider ready at once. The
  // stream that follows keeps the RFC's rules for a stored configuration under progressive loading.
  describe('configurationLoadingPolicy CONFIGURATION with a stored configuration', () => {
    const fakeTimers = () =>
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'], now: Date.now() })
    const flush = async () => {
      for (let step = 0; step < 10; step++) await new Promise((resolve) => realSetImmediate(resolve))
    }
    const full = header + flag('early-a', 'net-a') + marker + flag('early-a', 'net-a') + flag('later-b', 'net-b') + end
    const other = { targetingKey: 'user-2' }
    const policy = ConfigurationLoadingPolicy.create('CONFIGURATION')

    describe.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)('%s', (mode) => {
      describe.each(['first load', 'context change'] as const)('%s', (phase) => {
        const start = async () => {
          const provider = create({ ...startup({ providerReadyWhen: mode }), configurationLoadingPolicy: policy })
          const target = phase === 'first load' ? context : other
          if (phase === 'context change') {
            const first = streamedResponse()
            flagConfigurationFetch.mockResolvedValueOnce(first.response)
            first.write(full)
            first.close()
            await OpenFeature.setContext(context)
            await OpenFeature.setProviderAndWait(provider)
            await provider.allFlagsLoaded()
            await flush()
          } else await OpenFeature.setContext(context)
          const stored = cachedFlags()
          new IndexedDBFlagsCache(options.clientToken).set(
            {
              precomputed: {
                ...(stored.precomputed as NonNullable<FlagsConfiguration['precomputed']>),
                context: target,
              },
              assignmentAuthorized: false,
            } as FlagsConfiguration,
            target
          )
          await tick(30)
          fakeTimers()
          const second = streamedResponse()
          flagConfigurationFetch.mockResolvedValueOnce(second.response)
          const changes: number[] = []
          OpenFeature.addHandler(ProviderEvents.ConfigurationChanged, () => changes.push(1))
          const waiting = (
            phase === 'first load' ? OpenFeature.setProviderAndWait(provider) : OpenFeature.setContext(target)
          ).then(
            () => undefined,
            () => undefined
          )
          let settled: string | undefined
          void provider.allFlagsLoaded().then((outcome) => (settled = outcome))
          const advance = async (ms: number) => {
            await jest.advanceTimersByTimeAsync(ms)
            await flush()
          }
          await advance(100)
          return { provider, second, changes, advance, waiting, settled: () => settled }
        }
        const details = (key: string) => OpenFeature.getClient().getStringDetails(key, 'default')

        it('serves the stored flags as READY with reason CACHED, and allFlagsLoaded() stays pending', async () => {
          const { provider, second, advance, settled } = await start()
          expect(provider.status).toBe(ProviderStatus.READY)
          expect(details('string-flag')).toEqual(expect.objectContaining({ value: 'red', reason: 'CACHED' }))
          second.write(header + flag('early-a', 'net-a'))
          await advance(500)
          expect(settled()).toBeUndefined()
        })

        it('settles complete with the stream, and serves its flags', async () => {
          const { second, advance, settled } = await start()
          second.write(full)
          second.close()
          await advance(500)
          expect(settled()).toBe('complete')
          expect(details('later-b')).toEqual(expect.objectContaining({ value: 'net-b', reason: 'TARGETING_MATCH' }))
        })

        it('keeps the cache rule when the stream is cut after the initial flags', async () => {
          jest.spyOn(display, 'warn').mockImplementation(() => undefined)
          const { provider, second, advance, settled } = await start()
          second.write(header + flag('early-a', 'net-a') + marker)
          second.close()
          await advance(2000)
          expect(provider.status).toBe(ProviderStatus.STALE)
          expect(details('string-flag')).toEqual(expect.objectContaining({ value: 'red', reason: 'CACHED' }))
          if (mode === 'initialFlagsLoaded') {
            expect(settled()).toBe('partial')
            expect(details('early-a').value).toBe('net-a')
          } else {
            expect(settled()).toBe('cached')
            expect(details('early-a').errorCode).toBe('FLAG_NOT_FOUND')
          }
        })

        it('emits one CONFIGURATION_CHANGED for the stored flags when the stream stalls before its initial flags', async () => {
          const { provider, second, changes, advance, settled } = await start()
          second.write(header)
          await advance(14_000)
          expect(settled()).toBeUndefined()
          expect(changes).toHaveLength(1)
          expect(details('string-flag').value).toBe('red')
          expect(provider.status).toBe(phase === 'first load' ? ProviderStatus.READY : ProviderStatus.STALE)
        })
      })
    })
  })

  // Mark, Dec 18 decision: a stored configuration served after a cut or a first-fetch timeout stays the complete
  // configuration of a later same-context refresh, so its initial flags wait for the full set.
  describe('a same-context refresh after the stored flags were served and the stream was cut', () => {
    it.each([
      ['a first-fetch timeout', 40],
      ['a definitive failure', 0],
    ])(
      'under initialFlagsLoaded holds the initial flags until the full set (%s)',
      async (_name, initialFetchTimeoutMs) => {
        jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        const stored = cachedFlags()
        new IndexedDBFlagsCache(options.clientToken).set(
          {
            precomputed: { ...(stored.precomputed as NonNullable<FlagsConfiguration['precomputed']>), context },
            assignmentAuthorized: false,
          } as FlagsConfiguration,
          context
        )
        await tick(30)
        const first = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(first.response)
        const provider = create({ ...initialFlagsLoaded, initialFetchTimeoutMs })
        const initializing = OpenFeature.setProviderAndWait(provider)
        first.write(header + flag('early-a', 'net-a'))
        if (initialFetchTimeoutMs) await tick(80)
        first.close()
        await OpenFeature.setContext(context)
        await initializing.catch(() => undefined)
        await tick(50)
        expect(provider.status).toBe(ProviderStatus.STALE)

        const second = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(second.response)
        second.write(header + flag('early-a', 'net-b') + marker)
        const refreshing = OpenFeature.setContext({ ...context })
        await tick(80)
        const client = OpenFeature.getClient()

        expect(client.getStringDetails('early-a', 'default').value).not.toBe('net-b')
        expect(client.getStringDetails('string-flag', 'default')).toEqual(
          expect.objectContaining({ value: 'red', reason: 'TARGETING_MATCH' })
        )
        second.write(flag('early-a', 'net-b') + flag('later-b', 'net-c') + end)
        second.close()
        await refreshing
        await tick(50)
        expect(client.getStringDetails('early-a', 'default').value).toBe('net-b')
        expect(client.getStringDetails('later-b', 'default').value).toBe('net-c')
      }
    )
  })

  describe('review findings from Leo, Dec 18', () => {
    it('installs the initial flags of a cut refresh when the kept flags expire after the init timeout', async () => {
      const now = Date.now()
      const fresh = line({ type: 'header', attributes: { createdAt: now, obfuscated: false } })
      const first = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(first.response)
      const provider = create({ ...initialFlagsLoaded, expireAfter: 7000 })
      first.write(fresh + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
      first.close()
      await provider.initialize(context)
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'], now: Date.now() })
      await jest.advanceTimersByTimeAsync(3000)
      const second = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(second.response)
      second.write(fresh + flag('early-a', 'green') + marker)
      const refreshing = provider.onContextChange(context, context).catch(() => undefined)
      // Past the 5 s init timeout, and past the expiry of the kept flags.
      await jest.advanceTimersByTimeAsync(5500)
      second.close()
      await refreshing
      await jest.advanceTimersByTimeAsync(50)

      expect(evaluate(provider, 'early-a').value).toBe('green')
    })

    it('installs the initial flags of a cut context change after a failed initialization', async () => {
      flagConfigurationFetch.mockRejectedValueOnce(new Error('offline'))
      const provider = create()
      await expect(provider.initialize(context)).rejects.toThrow('offline')
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(stream.response)
      stream.write(header + flag('early-a', 'green') + marker)
      stream.close()
      await provider.onContextChange(context, { ...context }).catch(() => undefined)
      await tick(50)

      expect(evaluate(provider, 'early-a').value).toBe('green')
      await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
    })

    it('does not raise an unhandled rejection when the stream chunk fails to load during a refresh', async () => {
      const first = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(first.response)
      const provider = create()
      first.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
      first.close()
      await provider.initialize(context)
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      const unhandled = jest.fn()
      process.on('unhandledRejection', unhandled)
      mockChunk.fail = true
      try {
        const second = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(second.response)
        second.write(
          header + flag('early-a', 'green') + marker + flag('early-a', 'green') + flag('later-b', 'purple') + end
        )
        second.close()
        await provider.onContextChange(context, { ...context }).catch(() => undefined)
        await tick(50)
        await new Promise((resolve) => realSetImmediate(resolve))
      } finally {
        mockChunk.fail = false
        process.off('unhandledRejection', unhandled)
      }

      expect(unhandled).not.toHaveBeenCalled()
    })
  })

  describe('review findings', () => {
    it('loads the rest of the stream after a same-context update is coalesced', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create(initialFlagsLoaded)
      const init = provider.initialize(context)
      await tick()
      const again = provider.onContextChange(context, { ...context })
      stream.write(header + flag('early-a', 'red') + marker)
      await init
      await again
      stream.write(flag('early-a', 'red') + flag('later-b', 'blue') + end)
      stream.close()
      await tick(50)

      expect(flagConfigurationFetch).toHaveBeenCalledTimes(1)
      expect(await settledWithin(provider.allFlagsLoaded(), 100)).toBe(true)
      expect(evaluate(provider, 'later-b').value).toBe('blue')
    })

    describe('a cut refresh when the flags in use have expired', () => {
      const now = Date.now()
      const fresh = line({ type: 'header', attributes: { createdAt: now, obfuscated: false } })
      const loadedWithExpiry = async () => {
        const first = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(first.response)
        const provider = create({ ...initialFlagsLoaded, expireAfter: 1000 })
        first.write(fresh + flag('early-a', 'red') + marker + flag('early-a', 'red') + flag('later-b', 'blue') + end)
        first.close()
        await provider.initialize(context)
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
        jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'], now: Date.now() })
        return provider
      }

      it('installs the initial flags when they expired before the refresh', async () => {
        const provider = await loadedWithExpiry()
        jest.setSystemTime(Date.now() + 2000)
        const second = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(second.response)
        second.write(fresh + flag('early-a', 'green') + marker)
        second.close()
        await provider.onContextChange(context, context)
        await jest.advanceTimersByTimeAsync(50)

        expect(evaluate(provider, 'early-a').value).toBe('green')
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
      })

      it('installs the initial flags when they expired while the stream was open', async () => {
        const provider = await loadedWithExpiry()
        await jest.advanceTimersByTimeAsync(800)
        const second = streamedResponse()
        flagConfigurationFetch.mockResolvedValueOnce(second.response)
        second.write(fresh + flag('early-a', 'green') + marker)
        const refreshing = provider.onContextChange(context, context).catch(() => undefined)
        await jest.advanceTimersByTimeAsync(300)
        second.close()
        await refreshing
        await jest.advanceTimersByTimeAsync(50)

        expect(evaluate(provider, 'early-a').value).toBe('green')
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
      })
    })
  })
})
