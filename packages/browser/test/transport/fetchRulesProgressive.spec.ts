import { ReadableStream } from 'node:stream/web'
import { addTelemetryDebug, display } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import type { Logger } from '@openfeature/core'
import { DatadogCoreProvider } from '../../src/openfeature/core-provider'
import { fetchRulesConfigurationProgressively } from '../../src/transport/fetchRulesConfiguration'
import rulesWire from '../data/rules-v1-wire.json'

jest.mock('@datadog/browser-core', () => ({
  ...jest.requireActual('@datadog/browser-core'),
  addTelemetryDebug: jest.fn(),
}))

const STREAM = 'application/vnd.datadog.ufc-stream+protobuf'
const baseOptions = { clientToken: 'test-token', env: 'test' }
const logger: Logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }

const varint = (value: number): number[] => {
  const out: number[] = []
  let rest = value
  while (rest >= 0x80) {
    out.push((rest % 0x80) | 0x80)
    rest = Math.floor(rest / 0x80)
  }
  out.push(rest)
  return out
}
const bytes = (text: string) => [...Buffer.from(text)]
// An environment_name field after the flags of `base` overrides the name and keeps the flags.
const config = (environmentName: string, withFlags: boolean) =>
  Uint8Array.from([
    ...(withFlags ? Buffer.from(rulesWire.rules.response, 'base64') : []),
    0x12,
    ...varint(environmentName.length),
    ...bytes(environmentName),
  ])
const frame = (field: number, payload: Uint8Array) => {
  const body = [(field << 3) | 2, ...varint(payload.length), ...payload]
  return Uint8Array.from([...varint(body.length), ...body])
}
const initialFrame = (withFlags: boolean) => frame(1, config('initial', withFlags))
const fullFrame = () => frame(2, config('full', true))

function streamOf(chunks: Uint8Array[], keepOpen = false): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      if (!keepOpen) controller.close()
    },
  })
}

function respond(
  contentType: string,
  body: ReadableStream<Uint8Array> | Uint8Array,
  headers: Record<string, string> = {}
) {
  return jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': contentType, ...headers }),
    body: body instanceof Uint8Array ? null : body,
    arrayBuffer: async () => (body instanceof Uint8Array ? body.buffer : new ArrayBuffer(0)),
  })
}

const calledUrl = (fetch: jest.Mock) => new URL(fetch.mock.calls[0][0])
const calledHeaders = (fetch: jest.Mock) => fetch.mock.calls[0][1].headers as Record<string, string>
const context = { targetingKey: 'user-1', country: 'CA' }

describe('fetchRulesConfigurationProgressively', () => {
  beforeEach(() => {
    jest.spyOn(display, 'error').mockImplementation(() => undefined)
    jest.mocked(addTelemetryDebug).mockClear()
  })
  afterEach(() => jest.restoreAllMocks())

  describe('option off', () => {
    it('sends neither the stream Accept nor initial_flag_* parameters', async () => {
      const fetch = respond('application/protobuf', config('plain', true))
      const load = await fetchRulesConfigurationProgressively({ ...baseOptions, fetch })

      expect(calledHeaders(fetch).Accept).toBe('application/protobuf')
      expect(calledUrl(fetch).search).not.toContain('initial_flag')
      expect((await load.ready).rules?.response.environmentName).toBe('plain')
      await expect(load.outcome).resolves.toBe('complete')
    })

    it('ignores providerReadyWhen without initialFlags', async () => {
      const fetch = respond('application/protobuf', config('plain', true))
      const load = await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { providerReadyWhen: 'initialFlagsLoaded' },
      })
      expect(calledHeaders(fetch).Accept).toBe('application/protobuf')
      expect((await load.ready).rules?.response.environmentName).toBe('plain')
    })
  })

  describe('option on', () => {
    it('sends the stream Accept and the initial list next to flagSelection', async () => {
      const fetch = respond(STREAM, streamOf([initialFrame(true), fullFrame()]))
      await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        flagSelection: { tags: ['web'] },
        startupOptions: { initialFlags: { keyPatterns: ['checkout-*'], tags: ['critical'] } },
      })

      expect(calledHeaders(fetch).Accept).toBe(`${STREAM}, application/protobuf;q=0.5`)
      const params = calledUrl(fetch).searchParams
      expect(params.getAll('initial_flag_key_patterns')).toEqual(['checkout-*'])
      expect(params.getAll('initial_flag_tags')).toEqual(['critical'])
      expect(params.getAll('selected_flag_tags')).toEqual(['web'])
    })

    it('does not opt in with an empty list', async () => {
      const fetch = respond('application/protobuf', config('plain', true))
      await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { initialFlags: { keyPatterns: [] } },
      })
      expect(calledHeaders(fetch).Accept).toBe('application/protobuf')
    })

    it('drops a list over the URL budget and loads in one response', async () => {
      const fetch = respond('application/protobuf', config('plain', true))
      const load = await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: {
          initialFlags: { keyPatterns: Array.from({ length: 20 }, (_, i) => `${i}-${'x'.repeat(500)}`) },
        },
      })
      expect(calledHeaders(fetch).Accept).toBe('application/protobuf')
      expect(calledUrl(fetch).search).not.toContain('initial_flag')
      await expect(load.outcome).resolves.toBe('complete')
    })

    it('resolves ready with the initial flags, then full, for initialFlagsLoaded', async () => {
      const fetch = respond(STREAM, streamOf([initialFrame(false), fullFrame()]))
      const load = await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { providerReadyWhen: 'initialFlagsLoaded', initialFlags: { keyPatterns: ['a*'] } },
      })

      const ready = await load.ready
      expect(ready.rules?.response.environmentName).toBe('initial')
      expect(ready.rules?.fetchedAt).toBeDefined()
      const full = await load.full
      expect(full?.rules?.response.environmentName).toBe('full')
      expect(full?.rules?.fetchedAt).toBeDefined()
      await expect(load.outcome).resolves.toBe('complete')
    })

    it('resolves ready with the full configuration by default', async () => {
      const fetch = respond(STREAM, streamOf([initialFrame(false), fullFrame()]))
      const load = await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { initialFlags: { keyPatterns: ['a*'] } },
      })
      expect((await load.ready).rules?.response.environmentName).toBe('full')
    })

    it('answers flags missing from the initial frame as PENDING until the full frame replaces it', async () => {
      const fetch = respond(STREAM, streamOf([initialFrame(false), fullFrame()]))
      const load = await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { providerReadyWhen: 'initialFlagsLoaded', initialFlags: { keyPatterns: ['a*'] } },
      })
      const provider = new DatadogCoreProvider()
      provider.setConfiguration(await load.ready)
      await provider.initialize(context)

      expect(provider.resolveBooleanEvaluation('test-flag', false, context, logger)).toMatchObject({
        value: false,
        reason: 'PENDING',
      })
      provider.setConfiguration((await load.full) as FlagsConfiguration)
      expect(provider.resolveBooleanEvaluation('test-flag', false, { ...context }, logger).reason).not.toBe('PENDING')
    })

    it('reports a stream cut after the initial frame as partial and keeps the initial flags', async () => {
      const fetch = respond(STREAM, streamOf([initialFrame(false)]))
      const load = await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { initialFlags: { keyPatterns: ['a*'] } },
      })

      expect((await load.ready).rules?.response.environmentName).toBe('initial')
      await expect(load.full).resolves.toBeUndefined()
      await expect(load.outcome).resolves.toBe('partial')

      const provider = new DatadogCoreProvider()
      provider.setConfiguration(await load.ready)
      await provider.initialize(context)
      expect(provider.resolveBooleanEvaluation('test-flag', false, context, logger)).toMatchObject({
        reason: 'ERROR',
        errorCode: 'GENERAL',
      })
    })

    it('treats a stream that goes quiet after the initial frame as cut', async () => {
      const fetch = respond(STREAM, streamOf([initialFrame(false)], true))
      const load = await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,

        startupOptions: {
          streamIdleTimeoutMs: 20,
          providerReadyWhen: 'initialFlagsLoaded',
          initialFlags: { keyPatterns: ['a*'] },
        },
      })
      await expect(load.outcome).resolves.toBe('partial')
    })

    it('fails when the stream ends before the initial frame', async () => {
      const fetch = respond(STREAM, streamOf([]))
      const load = await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { initialFlags: { keyPatterns: ['a*'] } },
      })
      await expect(load.ready).rejects.toThrow('before the initial flags')
      await expect(load.outcome).resolves.toBe('failed')
    })

    it('fails on a malformed frame before the initial flags', async () => {
      const fetch = respond(STREAM, streamOf([fullFrame()]))
      const load = await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { initialFlags: { keyPatterns: ['a*'] } },
      })
      await expect(load.ready).rejects.toThrow('before initial_flags')
      await expect(load.outcome).resolves.toBe('failed')
    })
  })

  describe('plain protobuf fallback', () => {
    it('uses the single response when the server does not stream', async () => {
      const fetch = respond('application/protobuf', config('plain', true))
      const load = await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { providerReadyWhen: 'initialFlagsLoaded', initialFlags: { keyPatterns: ['a*'] } },
      })

      expect(calledHeaders(fetch).Accept).toContain(STREAM)
      expect((await load.ready).rules?.response.environmentName).toBe('plain')
      expect(await load.full).toBe(await load.ready)
      await expect(load.outcome).resolves.toBe('complete')
    })

    it('logs DD-Flag-Selection-Ignored for an ignored initial list', async () => {
      const fetch = respond('application/protobuf', config('plain', true), {
        'DD-Flag-Selection-Ignored': 'invalid_key_pattern',
      })
      await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { initialFlags: { keyPatterns: ['a*'] } },
      })

      expect(display.error).toHaveBeenCalledWith(expect.stringContaining('initialFlags was ignored'))
      expect(addTelemetryDebug).toHaveBeenCalledWith('Initial flags ignored', { reason: 'invalid_key_pattern' })
    })

    it('logs the header as a flagSelection problem when a selection was sent', async () => {
      const fetch = respond('application/protobuf', config('plain', true), {
        'DD-Flag-Selection-Ignored': 'too_many_values',
      })
      await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        flagSelection: { tags: ['web'] },
        startupOptions: { initialFlags: { keyPatterns: ['a*'] } },
      })
      expect(display.error).toHaveBeenCalledWith(expect.stringContaining('flagSelection was ignored'))
    })

    it('does not log without the header', async () => {
      const fetch = respond('application/protobuf', config('plain', true))
      await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { initialFlags: { keyPatterns: ['a*'] } },
      })
      expect(display.error).not.toHaveBeenCalled()
    })

    it('rejects a stream response to a request that did not ask for one', async () => {
      const fetch = respond(STREAM, streamOf([initialFrame(true), fullFrame()]))
      await expect(fetchRulesConfigurationProgressively({ ...baseOptions, fetch })).rejects.toThrow(
        'did not ask for one'
      )
    })
  })
})

describe('DatadogCoreProvider.setProgressiveConfiguration', () => {
  const load = async (chunks: Uint8Array[], keepOpen = false) =>
    fetchRulesConfigurationProgressively({
      ...baseOptions,
      fetch: respond(STREAM, streamOf(chunks, keepOpen)),
      startupOptions: { providerReadyWhen: 'initialFlagsLoaded', initialFlags: { keyPatterns: ['a*'] } },
    })

  it('installs the initial flags, then the full configuration, and reports complete', async () => {
    const provider = new DatadogCoreProvider()
    const changes = jest.fn()
    provider.events.addHandler('PROVIDER_CONFIGURATION_CHANGED' as never, changes)
    await provider.setProgressiveConfiguration(await load([initialFrame(false), fullFrame()]))

    await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
    expect(provider.getConfiguration()?.rules?.response.environmentName).toBe('full')
  })

  it('reports partial and keeps the initial flags', async () => {
    const provider = new DatadogCoreProvider()
    await provider.setProgressiveConfiguration(await load([initialFrame(false)]))

    await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
    expect(provider.getConfiguration()?.rules?.response.environmentName).toBe('initial')
  })

  it('reports failed and rejects when no flags arrived', async () => {
    const provider = new DatadogCoreProvider()
    await expect(provider.setProgressiveConfiguration(await load([]))).rejects.toThrow()
    await expect(provider.allFlagsLoaded()).resolves.toBe('failed')
  })

  it('reports superseded for a load replaced by a newer one, and keeps the newer configuration', async () => {
    const provider = new DatadogCoreProvider()
    await provider.setProgressiveConfiguration(await load([initialFrame(false)], true))
    const first = provider.allFlagsLoaded()
    await provider.setProgressiveConfiguration(await load([initialFrame(false), fullFrame()]))

    await expect(first).resolves.toBe('superseded')
    await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
    expect(provider.getConfiguration()?.rules?.response.environmentName).toBe('full')
  })

  it('reports superseded after close and installs nothing more', async () => {
    const provider = new DatadogCoreProvider()
    await provider.setProgressiveConfiguration(await load([initialFrame(false)], true))
    await provider.onClose()

    await expect(provider.allFlagsLoaded()).resolves.toBe('superseded')
  })

  it('resolves complete when no progressive load was started', async () => {
    await expect(new DatadogCoreProvider().allFlagsLoaded()).resolves.toBe('complete')
  })
})
