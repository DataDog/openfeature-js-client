import { ReadableStream } from 'node:stream/web'
import { TextDecoder, TextEncoder } from 'node:util'
import { display, INTAKE_SITE_STAGING } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import { ProviderEvents, ProviderStatus } from '@openfeature/web-sdk'
import { IDBFactory } from 'fake-indexeddb'
import type { FlaggingInitConfiguration } from '../../src/domain/configuration'
import { DatadogProvider } from '../../src/openfeature/provider'
import precomputedResponse from '../data/precomputed-v1.json'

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

/** A response whose body is written by the test, one chunk at a time. */
function streamedResponse(contentType = 'application/x-ndjson') {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
  })
  return {
    response: { ok: true, status: 200, headers: new Headers({ 'content-type': contentType }), body },
    write: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
  }
}
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

describe('DatadogProvider progressive precomputed loading', () => {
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
    initialFlags: { keyPatterns: ['early-*'] },
  }
  const create = (extra: Partial<FlaggingInitConfiguration> = {}) => {
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch, ...extra })
    providers.push(provider)
    return provider
  }
  const evaluate = (provider: DatadogProvider, key: string) =>
    provider.resolveStringEvaluation(key, 'default', {}, logger)

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  beforeEach(() => {
    // Lifecycle telemetry goes through the global fetch; keep it off the network.
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 202, headers: new Headers(), text: async () => '' })
    globalThis.indexedDB = new IDBFactory()
    providers = []
    flagConfigurationFetch = jest.fn()
  })

  afterEach(async () => {
    await Promise.all(providers.map((provider) => provider.onClose()))
  })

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

  it('sends neither without initialFlags', async () => {
    flagConfigurationFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
      text: async () => JSON.stringify(precomputedResponse),
    })
    const provider = create({ initialFlags: undefined })
    await provider.initialize(context)

    const [, init] = flagConfigurationFetch.mock.calls[0]
    expect(init.headers.Accept).toBeUndefined()
    expect(JSON.parse(init.body).data.attributes.initial_flags).toBeUndefined()
    await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
  })

  it('warns once that tags are ignored, and still sends the key patterns', async () => {
    const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    flagConfigurationFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
      text: async () => JSON.stringify(precomputedResponse),
    })
    const tagged = { initialFlags: { keyPatterns: ['early-*'], tags: ['checkout'] } }
    await create(tagged).initialize(context)
    await create(tagged).initialize(context)

    expect(warn.mock.calls.filter(([message]) => String(message).includes('initialFlags.tags'))).toHaveLength(1)
    expect(JSON.parse(flagConfigurationFetch.mock.calls[0][1].body).data.attributes.initial_flags).toEqual({
      key_patterns: ['early-*'],
    })
    warn.mockRestore()
  })

  it('serves an ordinary response when the server does not stream', async () => {
    flagConfigurationFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
      text: async () => JSON.stringify(precomputedResponse),
    })
    const provider = create()
    await provider.initialize(context)

    expect(provider.status).toBe(ProviderStatus.READY)
    expect(evaluate(provider, 'string-flag').value).toBe('red')
    await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
  })

  describe('providerReadyWhen: initialFlagsLoaded', () => {
    it('is ready at the initial flags, then loads the rest with one configuration change', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create({ providerReadyWhen: 'initialFlagsLoaded' })
      const changed = jest.fn()
      provider.events.addHandler(ProviderEvents.ConfigurationChanged, changed)
      stream.write(header + flag('early-a', 'red') + marker)

      await provider.initialize(context)
      expect(provider.status).toBe(ProviderStatus.READY)
      expect(evaluate(provider, 'early-a').value).toBe('red')
      expect(evaluate(provider, 'later-b')).toEqual(expect.objectContaining({ value: 'default', reason: 'PENDING' }))
      const afterReady = changed.mock.calls.length

      stream.write(flag('early-a', 'red') + flag('later-b', 'blue') + end)
      stream.close()
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      expect(evaluate(provider, 'later-b').value).toBe('blue')
      expect(changed.mock.calls.length).toBe(afterReady + 1)
    })

    it('reports partial and fails the missing flags when the stream is cut', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create({ providerReadyWhen: 'initialFlagsLoaded' })
      stream.write(header + flag('early-a', 'red') + marker + flag('early-a', 'red'))
      await provider.initialize(context)

      stream.close()
      await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
      expect(evaluate(provider, 'early-a').value).toBe('red')
      expect(evaluate(provider, 'later-b')).toEqual(
        expect.objectContaining({ value: 'default', reason: 'ERROR', errorCode: 'GENERAL' })
      )
      expect(provider.status).toBe(ProviderStatus.READY)
    })

    it('settles superseded when the context changes before the stream ends', async () => {
      const first = streamedResponse()
      flagConfigurationFetch.mockResolvedValueOnce(first.response)
      const provider = create({ providerReadyWhen: 'initialFlagsLoaded' })
      first.write(header + flag('early-a', 'red') + marker)
      await provider.initialize(context)
      const initialLoad = provider.allFlagsLoaded()

      flagConfigurationFetch.mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
        text: async () => JSON.stringify(precomputedResponse),
      })
      await provider.onContextChange(context, { targetingKey: 'user-2' })

      await expect(initialLoad).resolves.toBe('superseded')
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
    })
  })

  describe('providerReadyWhen: allFlagsLoaded (default)', () => {
    it('waits for the whole stream before it is ready', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create()
      stream.write(header + flag('early-a', 'red') + marker)
      let ready = false
      const initializing = provider.initialize(context).then(() => {
        ready = true
      })
      await tick()
      expect(ready).toBe(false)

      stream.write(flag('early-a', 'red') + flag('later-b', 'blue') + end)
      stream.close()
      await initializing
      expect(evaluate(provider, 'later-b').value).toBe('blue')
      await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
    })

    it('is ready with the initial flags, marked incomplete, when the stream is cut', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create()
      stream.write(header + flag('early-a', 'red') + marker)
      stream.close()
      await provider.initialize(context)

      expect(provider.status).toBe(ProviderStatus.READY)
      expect(evaluate(provider, 'early-a').value).toBe('red')
      expect(evaluate(provider, 'later-b').errorCode).toBe('GENERAL')
      await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
    })
  })

  describe('first fetch timeout', () => {
    const cachedFlags = (): FlagsConfiguration => ({
      precomputed: { response: precomputedResponse as never, context },
    })

    it('serves the cached flags, then installs the late stream', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create({
        providerReadyWhen: 'initialFlagsLoaded',
        initialFetchTimeoutMs: 30,
        initialFlagsConfiguration: cachedFlags(),
      })
      const changed = jest.fn()
      provider.events.addHandler(ProviderEvents.ConfigurationChanged, changed)

      await provider.initialize(context)
      expect(evaluate(provider, 'string-flag').value).toBe('red')
      await expect(provider.allFlagsLoaded()).resolves.toBe('cached')
      const afterCache = changed.mock.calls.length

      stream.write(header + flag('early-a', 'green') + marker + flag('early-a', 'green') + end)
      stream.close()
      await tick(50)
      expect(evaluate(provider, 'early-a').value).toBe('green')
      expect(changed.mock.calls.length).toBe(afterCache + 1)
    })

    it('does not time out without cached flags', async () => {
      const stream = streamedResponse()
      flagConfigurationFetch.mockResolvedValue(stream.response)
      const provider = create({ providerReadyWhen: 'initialFlagsLoaded', initialFetchTimeoutMs: 20 })
      let ready = false
      const initializing = provider.initialize(context).then(() => {
        ready = true
      })
      await tick(60)
      expect(ready).toBe(false)

      stream.write(header + flag('early-a', 'red') + marker)
      await initializing
      expect(evaluate(provider, 'early-a').value).toBe('red')
    })
  })

  it('fails the update and settles failed when the stream ends before the initial flags', async () => {
    const stream = streamedResponse()
    flagConfigurationFetch.mockResolvedValue(stream.response)
    const provider = create()
    stream.write(header + flag('early-a', 'red'))
    stream.close()

    await expect(provider.initialize(context)).rejects.toThrow()
    await expect(provider.allFlagsLoaded()).resolves.toBe('failed')
  })
})
