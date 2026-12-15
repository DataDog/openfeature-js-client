import '../../../core/src/configuration/protobuf-text-encoding'
import { ReadableStream } from 'node:stream/web'
import { clone, fromBinary, toBinary } from '@bufbuild/protobuf'
import { addTelemetryDebug, display } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import { configurationFromRulesBinary } from '@datadog/flagging-core/rules-based'
import type { Logger } from '@openfeature/core'
import { ProviderEvents } from '@openfeature/web-sdk'
import { FlagsConfigurationSchema } from '../../../core/src/configuration/generated/ufc_pb'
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

    it('keeps the initial flags and warns at most once when a frame repeats', async () => {
      const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      const options = { ...baseOptions, startupOptions: { initialFlags: { keyPatterns: ['a*'] } } }
      const first = await fetchRulesConfigurationProgressively({
        ...options,
        fetch: respond(STREAM, streamOf([initialFrame(false), initialFrame(false)])),
      })
      const second = await fetchRulesConfigurationProgressively({
        ...options,
        fetch: respond(STREAM, streamOf([initialFrame(false), initialFrame(false)])),
      })

      await expect(first.outcome).resolves.toBe('partial')
      await expect(second.outcome).resolves.toBe('partial')
      expect(warn.mock.calls.length).toBeLessThanOrEqual(1)
    })

    it('names initialFlags when a list over the URL budget is dropped', async () => {
      const fetch = respond('application/protobuf', config('plain', true))
      await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: {
          initialFlags: { keyPatterns: Array.from({ length: 20 }, (_, i) => `${i}-${'x'.repeat(500)}`) },
        },
      })
      expect(display.error).toHaveBeenCalledWith(expect.stringContaining('initialFlags was not sent'))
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

  it('aborts the request of a load that a newer load replaces', async () => {
    const provider = new DatadogCoreProvider()
    const first = respond(STREAM, streamOf([initialFrame(false)], true))
    await provider.setProgressiveConfiguration(
      await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch: first,
        startupOptions: { providerReadyWhen: 'initialFlagsLoaded', initialFlags: { keyPatterns: ['a*'] } },
      })
    )
    const firstSignal: AbortSignal = first.mock.calls[0][1].signal
    expect(firstSignal.aborted).toBe(false)

    await provider.setProgressiveConfiguration(await load([initialFrame(false), fullFrame()]))

    expect(firstSignal.aborted).toBe(true)
  })

  it('aborts the request on close', async () => {
    const provider = new DatadogCoreProvider()
    const fetch = respond(STREAM, streamOf([initialFrame(false)], true))
    await provider.setProgressiveConfiguration(
      await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch,
        startupOptions: { providerReadyWhen: 'initialFlagsLoaded', initialFlags: { keyPatterns: ['a*'] } },
      })
    )
    await provider.onClose()
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
  })

  it('still honors a signal passed by the caller', async () => {
    const caller = new AbortController()
    const fetch = respond(STREAM, streamOf([initialFrame(false)], true))
    const loaded = await fetchRulesConfigurationProgressively({
      ...baseOptions,
      fetch,
      signal: caller.signal,
      startupOptions: { providerReadyWhen: 'initialFlagsLoaded', initialFlags: { keyPatterns: ['a*'] } },
    })
    await loaded.ready
    caller.abort()

    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
    await expect(loaded.outcome).resolves.toBe('partial')
  })

  it('does not reject a replaced load that was still waiting for its initial flags', async () => {
    const provider = new DatadogCoreProvider()
    const pending = fetchRulesConfigurationProgressively({
      ...baseOptions,
      fetch: respond(STREAM, streamOf([], true)),
      startupOptions: { providerReadyWhen: 'initialFlagsLoaded', initialFlags: { keyPatterns: ['a*'] } },
    }).then((loaded) => provider.setProgressiveConfiguration(loaded))
    await new Promise((resolve) => setTimeout(resolve, 20))
    await provider.setProgressiveConfiguration(await load([initialFrame(false), fullFrame()]))

    await expect(pending).resolves.toBeUndefined()
    await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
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

describe('configuration id of a progressive load', () => {
  const idContext = { targetingKey: 'user-1', country: 'CA' }
  const base = () =>
    fromBinary(FlagsConfigurationSchema, Uint8Array.from(Buffer.from(rulesWire.rules.response, 'base64')))
  // The extra flag is outside the initial frame; `variation` lets two full configurations differ only in it.
  const full = (variation: 'v1' | 'v2') => {
    const message = base()
    const extra = clone(FlagsConfigurationSchema, message).flags['test-flag']
    extra.variations[0].keyStringIndex = variation === 'v1' ? 0 : 1
    message.flags['extra-flag'] = extra
    return message
  }
  const initial = () => {
    const message = base()
    delete message.flags['extra-flag']
    return message
  }
  const frameOf = (field: number, message: ReturnType<typeof base>) =>
    frame(field, toBinary(FlagsConfigurationSchema, message))

  const idAfter = async (chunks: Uint8Array[]) => {
    const provider = new DatadogCoreProvider()
    await provider.setProgressiveConfiguration(
      await fetchRulesConfigurationProgressively({
        ...baseOptions,
        fetch: respond(STREAM, streamOf(chunks)),
        startupOptions: { initialFlags: { keyPatterns: ['a*'] }, providerReadyWhen: 'initialFlagsLoaded' },
      })
    )
    return { provider, atReady: configurationId(provider) }
  }
  const configurationId = (provider: DatadogCoreProvider) =>
    provider.resolveBooleanEvaluation('test-flag', false, idContext, logger).flagMetadata?.__dd_core_configuration_id

  it('is, after the full load, the id the plain path gives the same configuration', async () => {
    const { provider } = await idAfter([frameOf(1, initial()), frameOf(2, full('v1'))])
    await provider.allFlagsLoaded()

    const plain = new DatadogCoreProvider()
    plain.setConfiguration(configurationFromRulesBinary(toBinary(FlagsConfigurationSchema, full('v1'))))
    expect(configurationId(provider)).toBeDefined()
    expect(configurationId(provider)).toBe(configurationId(plain))
  })

  it('differs between two full configurations that differ only in a flag outside the initial frame', async () => {
    const first = await idAfter([frameOf(1, initial()), frameOf(2, full('v1'))])
    const second = await idAfter([frameOf(1, initial()), frameOf(2, full('v2'))])
    await Promise.all([first.provider.allFlagsLoaded(), second.provider.allFlagsLoaded()])

    expect(first.atReady).toBe(second.atReady)
    expect(configurationId(first.provider)).not.toBe(configurationId(second.provider))
  })

  it('is, at ready, the id of the initial configuration and changes when the full one lands', async () => {
    const { provider, atReady } = await idAfter([frameOf(1, initial()), frameOf(2, full('v1'))])
    await provider.allFlagsLoaded()

    const initialOnly = new DatadogCoreProvider()
    initialOnly.setConfiguration(configurationFromRulesBinary(toBinary(FlagsConfigurationSchema, initial())))
    expect(atReady).toBe(configurationId(initialOnly))
    expect(configurationId(provider)).not.toBe(atReady)
  })
})

describe('provider behaviour pinned for the design discussion', () => {
  const ioptions = (providerReadyWhen: 'initialFlagsLoaded' | 'allFlagsLoaded', streamIdleTimeoutMs?: number) => ({
    ...baseOptions,
    startupOptions: { providerReadyWhen, streamIdleTimeoutMs, initialFlags: { keyPatterns: ['a*'] } },
  })
  const controlled = () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
    })
    return { stream, push: (chunk: Uint8Array) => controller.enqueue(chunk), end: () => controller.close() }
  }
  const eventsOf = (provider: DatadogCoreProvider) => {
    const seen: string[] = []
    for (const event of [ProviderEvents.Ready, ProviderEvents.ConfigurationChanged, ProviderEvents.Error]) {
      provider.events.addHandler(event, () => seen.push(event))
    }
    return seen
  }
  const reasonOf = (provider: DatadogCoreProvider) =>
    provider.resolveBooleanEvaluation('test-flag', false, context, logger)
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  describe('flags missing from the initial frame after the stream ends early', () => {
    const endings: [string, (c: ReturnType<typeof controlled>) => void, number | undefined][] = [
      ['a cut stream', (c) => c.end(), undefined],
      ['an idle stall', () => undefined, 20],
      ['a protocol error', (c) => c.push(initialFrame(false)), undefined],
    ]
    it.each(endings)(
      'flip in place from PENDING to ERROR/GENERAL after %s, with no provider event',
      async (_name, end, idle) => {
        const c = controlled()
        const provider = new DatadogCoreProvider()
        const loaded = fetchRulesConfigurationProgressively({
          ...ioptions('initialFlagsLoaded', idle),
          fetch: respond(STREAM, c.stream),
        })
        c.push(initialFrame(false))
        await provider.setProgressiveConfiguration(await loaded)
        await provider.initialize(context)
        const installed = provider.getConfiguration()
        expect(reasonOf(provider)).toMatchObject({ reason: 'PENDING' })
        const seen = eventsOf(provider)

        end(c)
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
        await settle()

        expect(provider.getConfiguration()).toBe(installed)
        expect(reasonOf(provider)).toMatchObject({ reason: 'ERROR', errorCode: 'GENERAL' })
        expect(seen).toEqual([])
      }
    )
  })

  it('rejects ready and reports failed on an idle stall before the initial frame', async () => {
    const c = controlled()
    const loaded = await fetchRulesConfigurationProgressively({
      ...ioptions('initialFlagsLoaded', 20),
      fetch: respond(STREAM, c.stream),
    })
    const provider = new DatadogCoreProvider()

    await expect(provider.setProgressiveConfiguration(loaded)).rejects.toThrow()
    await expect(loaded.ready).rejects.toThrow()
    await expect(loaded.outcome).resolves.toBe('failed')
    await expect(provider.allFlagsLoaded()).resolves.toBe('failed')
    expect(provider.getConfiguration()).toBeUndefined()
  })

  describe('provider events across setProgressiveConfiguration', () => {
    const load = (mode: 'initialFlagsLoaded' | 'allFlagsLoaded') =>
      fetchRulesConfigurationProgressively({
        ...ioptions(mode),
        fetch: respond(STREAM, streamOf([initialFrame(false), fullFrame()])),
      })

    it('with the context set and no earlier configuration: Ready then ConfigurationChanged at the initial flags, ConfigurationChanged at the full set', async () => {
      const provider = new DatadogCoreProvider()
      await provider.initialize(context).catch(() => undefined)
      const seen = eventsOf(provider)

      await provider.setProgressiveConfiguration(await load('initialFlagsLoaded'))
      await provider.allFlagsLoaded()

      expect(seen).toEqual([
        ProviderEvents.Ready,
        ProviderEvents.ConfigurationChanged,
        ProviderEvents.ConfigurationChanged,
      ])
    })

    it('with the context set and no earlier configuration, in allFlagsLoaded mode: one Ready and one ConfigurationChanged', async () => {
      const provider = new DatadogCoreProvider()
      await provider.initialize(context).catch(() => undefined)
      const seen = eventsOf(provider)

      await provider.setProgressiveConfiguration(await load('allFlagsLoaded'))
      await provider.allFlagsLoaded()

      expect(seen).toEqual([ProviderEvents.Ready, ProviderEvents.ConfigurationChanged])
    })

    it('with the context set and an earlier configuration: ConfigurationChanged only, no Ready', async () => {
      const provider = new DatadogCoreProvider()
      provider.setConfiguration(configurationFromRulesBinary(config('earlier', true)))
      await provider.initialize(context)
      const seen = eventsOf(provider)

      await provider.setProgressiveConfiguration(await load('initialFlagsLoaded'))
      await provider.allFlagsLoaded()

      expect(seen).toEqual([ProviderEvents.ConfigurationChanged, ProviderEvents.ConfigurationChanged])
    })

    it('before the context is set: no event at either install, and initialize then succeeds', async () => {
      const provider = new DatadogCoreProvider()
      const seen = eventsOf(provider)

      await provider.setProgressiveConfiguration(await load('initialFlagsLoaded'))
      await provider.allFlagsLoaded()

      expect(seen).toEqual([])
      await expect(provider.initialize(context)).resolves.toBeUndefined()
    })
  })
})
