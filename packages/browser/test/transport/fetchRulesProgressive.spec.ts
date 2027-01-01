import '../../../core/src/configuration/protobuf-text-encoding'
import { ReadableStream, TransformStream } from 'node:stream/web'
import { clone, fromBinary, toBinary } from '@bufbuild/protobuf'
import { addTelemetryDebug, display } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import { configurationFromRulesBinary } from '@datadog/flagging-core/rules-based'
import type { Logger } from '@openfeature/core'
import { OpenFeature, ProviderEvents } from '@openfeature/web-sdk'
import { FlagsConfigurationSchema } from '../../../core/src/configuration/generated/ufc_pb'
import { DatadogCoreProvider } from '../../src/openfeature/core-provider'
import { withRetry } from '../../src/transport/fetch'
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

type Splitter = (chunk: Uint8Array) => Uint8Array[]
const whole: Splitter = (chunk) => [chunk]
const every =
  (size: number): Splitter =>
  (chunk) => {
    const parts: Uint8Array[] = []
    for (let at = 0; at < chunk.length; at += size) parts.push(chunk.subarray(at, at + size))
    return parts
  }
const seeded = (seed: number): Splitter => {
  let state = seed
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return (chunk) => {
    const parts: Uint8Array[] = []
    for (let at = 0; at < chunk.length;) {
      const size = 1 + Math.floor(next() * 40)
      parts.push(chunk.subarray(at, at + size))
      at += size
    }
    return parts
  }
}
const CHUNKINGS: Array<[string, () => Splitter]> = [
  ['as one chunk', () => whole],
  ['3 bytes per chunk', () => every(3)],
  ['in seeded random splits (1)', () => seeded(1)],
  ['in seeded random splits (2)', () => seeded(2)],
  ['in seeded random splits (3)', () => seeded(3)],
]
let splitBody: Splitter = whole

function rechunked(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  if (splitBody === whole) return body
  const split = splitBody
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        for (const part of split(chunk)) controller.enqueue(part)
      },
    })
  )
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
    body: body instanceof Uint8Array ? null : rechunked(body),
    arrayBuffer: async () => (body instanceof Uint8Array ? body.buffer : new ArrayBuffer(0)),
  })
}

const calledUrl = (fetch: jest.Mock) => new URL(fetch.mock.calls[0][0])
const calledHeaders = (fetch: jest.Mock) => fetch.mock.calls[0][1].headers as Record<string, string>
const context = { targetingKey: 'user-1', country: 'CA' }

describe.each(CHUNKINGS)('body delivered %s', (_name, makeSplitter) => {
  beforeEach(() => {
    splitBody = makeSplitter()
  })
  afterEach(() => {
    splitBody = whole
  })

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
            initialFlags: { keyPatterns: Array.from({ length: 31 }, (_, i) => `${i}-${'?'.repeat(190)}`) },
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
            initialFlags: { keyPatterns: Array.from({ length: 31 }, (_, i) => `${i}-${'?'.repeat(190)}`) },
          },
        })
        expect(display.error).toHaveBeenCalledWith(expect.stringContaining('initialFlags was not sent'))
        expect(display.error).toHaveBeenCalledWith(expect.stringContaining('the request URL is at most 8192 bytes'))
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
          expect(reasonOf(provider)).toMatchObject({
            reason: 'ERROR',
            errorCode: 'GENERAL',
            errorMessage: 'configuration incomplete',
          })
          expect(seen).toEqual([])
        }
      )
    })

    describe('RFC provider status and events', () => {
      const named = (provider: DatadogCoreProvider) => {
        const seen: string[] = []
        for (const event of [
          ProviderEvents.Ready,
          ProviderEvents.ConfigurationChanged,
          ProviderEvents.Stale,
          ProviderEvents.Error,
        ]) {
          provider.events.addHandler(event, () => seen.push(event))
        }
        return seen
      }
      const start = (mode: 'initialFlagsLoaded' | 'allFlagsLoaded', c: ReturnType<typeof controlled>) => {
        const provider = new DatadogCoreProvider()
        const seen = named(provider)
        const done = provider.loadProgressively({
          ...ioptions(mode, 20),
          fetch: respond(STREAM, c.stream),
        })
        return { provider, seen, done }
      }

      it('initialFlagsLoaded: Ready goes out before the later frames of the same chunk are decoded', async () => {
        const c = controlled()
        const { provider, done } = start('initialFlagsLoaded', c)
        const order: string[] = []
        provider.events.addHandler(ProviderEvents.ConfigurationChanged, () => order.push('full set'))
        const initialized = provider.initialize(context).then(() => order.push('ready'))
        setTimeout(() => order.push('macrotask'), 0)
        const chunk = new Uint8Array([...initialFrame(false), ...fullFrame()])
        c.push(chunk)
        c.end()
        await initialized
        await done
        await provider.allFlagsLoaded()
        expect(order).toEqual(['ready', 'macrotask', 'full set'])
      })

      it('initialFlagsLoaded: initialize resolves at the initial flags, then one ConfigurationChanged at the full set', async () => {
        const c = controlled()
        const { provider, seen, done } = start('initialFlagsLoaded', c)
        const initialized = provider.initialize(context)
        c.push(initialFrame(false))
        await initialized
        expect(seen).toEqual([])
        expect(reasonOf(provider)).toMatchObject({ reason: 'PENDING' })

        c.push(fullFrame())
        c.end()
        await done
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
        expect(seen).toEqual([ProviderEvents.ConfigurationChanged])
        expect(reasonOf(provider)).toMatchObject({ reason: 'SPLIT' })
      })

      it('allFlagsLoaded: initialize waits for the full set, and one ConfigurationChanged is emitted at install, before initialize resolves', async () => {
        const c = controlled()
        const { provider, seen } = start('allFlagsLoaded', c)
        let resolved = false
        const initialized = provider.initialize(context).then(() => {
          resolved = true
        })
        c.push(initialFrame(false))
        await settle()
        expect(resolved).toBe(false)

        c.push(fullFrame())
        c.end()
        await initialized
        expect(seen).toEqual([ProviderEvents.ConfigurationChanged])
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      })

      it('initialFlagsLoaded: a cut after the initial flags emits Stale and keeps the provider usable', async () => {
        const c = controlled()
        const { provider, seen } = start('initialFlagsLoaded', c)
        const initialized = provider.initialize(context)
        c.push(initialFrame(true))
        await initialized
        c.end()
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
        await settle()
        expect(seen).toEqual([ProviderEvents.Stale])
      })

      it('allFlagsLoaded: a cut after the initial flags rejects initialize and evaluates as an error', async () => {
        const c = controlled()
        const { provider } = start('allFlagsLoaded', c)
        const initialized = provider.initialize(context)
        c.push(initialFrame(false))
        c.end()
        await expect(initialized).rejects.toThrow()
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
        expect(reasonOf(provider)).toMatchObject({
          reason: 'ERROR',
          errorCode: 'GENERAL',
          errorMessage: 'configuration incomplete',
        })
      })

      it('allFlagsLoaded: a cut refresh keeps the earlier complete configuration and emits Stale', async () => {
        const c = controlled()
        const provider = new DatadogCoreProvider()
        provider.setConfiguration(configurationFromRulesBinary(config('earlier', true)))
        await provider.initialize(context)
        const seen = named(provider)
        const done = provider.loadProgressively({ ...ioptions('allFlagsLoaded', 20), fetch: respond(STREAM, c.stream) })
        c.push(initialFrame(false))
        c.end()
        await expect(done).rejects.toThrow()
        expect(seen).toEqual([ProviderEvents.Stale])
      })

      it.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)(
        '%s: a context change leaves the open load running and allFlagsLoaded still resolves complete',
        async (mode) => {
          const c = controlled()
          const provider = new DatadogCoreProvider()
          provider.setConfiguration(configurationFromRulesBinary(config('earlier', true)))
          await provider.initialize(context)
          const seen = named(provider)
          const fetch = respond(STREAM, c.stream)
          const loading = provider.loadProgressively({ ...ioptions(mode, 20), fetch })
          c.push(initialFrame(false))
          await settle()
          provider.onContextChange(context, { targetingKey: 'user-2' })
          await settle()
          expect(fetch).toHaveBeenCalledTimes(1)
          expect(fetch.mock.calls[0][1].signal.aborted).toBe(false)
          expect(reasonOf(provider)).toMatchObject({ reason: 'SPLIT' })

          c.push(fullFrame())
          c.end()
          await loading
          await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
          expect(fetch).toHaveBeenCalledTimes(1)
          expect(seen).toEqual([ProviderEvents.ConfigurationChanged])
          expect(provider.getConfiguration()?.rules?.response.environmentName).toBe('full')
          expect(
            provider.resolveBooleanEvaluation('test-flag', false, { targetingKey: 'user-2' }, logger)
          ).toMatchObject({ reason: 'SPLIT' })
        }
      )

      describe.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)(
        '%s: a refresh that fails before the initial flags while a complete configuration serves',
        (mode) => {
          const failures: Array<[string, () => jest.Mock]> = [
            ['the stream ends before the initial frame', () => respond(STREAM, streamOf([]))],
            ['the request fails', () => jest.fn().mockRejectedValue(new Error('network down'))],
          ]
          it.each(failures)('%s: STALE on the last good values, no Error, no Ready', async (_name, makeFetch) => {
            const provider = new DatadogCoreProvider()
            const earlier = configurationFromRulesBinary(config('earlier', true))
            provider.setConfiguration(earlier)
            await provider.initialize(context)
            const seen = named(provider)
            await expect(provider.loadProgressively({ ...ioptions(mode, 20), fetch: makeFetch() })).rejects.toThrow()
            expect(seen).toEqual([ProviderEvents.Stale])
            expect(provider.getConfiguration()).toBe(earlier)
            expect(reasonOf(provider)).toMatchObject({ reason: 'SPLIT' })
          })
        }
      )

      // Mark, Dec 17, fault-matrix decisions: a protocol break after the initial flags behaves exactly like a cut.
      describe('a protocol break after the initial flags behaves like a cut', () => {
        const breaks: Array<[string, () => Uint8Array]> = [
          ['a repeated initial_flags record', () => initialFrame(false)],
          ['an undecodable record', () => frame(1, new Uint8Array([0x0a, 0x05, 0x01]))],
          ['an oversized record length', () => new Uint8Array(varint(2 ** 30))],
        ]
        const sent = (broken: () => Uint8Array) => new Uint8Array([...initialFrame(false), ...broken()])

        it.each(breaks)(
          'initialFlagsLoaded, first load, %s: STALE, partial, flags outside the initial set report configuration incomplete',
          async (_name, broken) => {
            const c = controlled()
            const provider = new DatadogCoreProvider()
            const seen = named(provider)
            const done = provider.loadProgressively({
              ...ioptions('initialFlagsLoaded', 20),
              fetch: respond(STREAM, c.stream),
            })
            done.catch(() => undefined)
            const initialized = provider.initialize(context)
            c.push(sent(broken))
            await initialized
            await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
            expect(seen).toEqual([ProviderEvents.Stale])
            expect(reasonOf(provider)).toMatchObject({
              reason: 'ERROR',
              errorCode: 'GENERAL',
              errorMessage: 'configuration incomplete',
            })
          }
        )

        it.each(breaks)(
          'allFlagsLoaded, first load, %s: initialize rejects, partial, flags outside the initial set report configuration incomplete',
          async (_name, broken) => {
            const c = controlled()
            const provider = new DatadogCoreProvider()
            const done = provider.loadProgressively({
              ...ioptions('allFlagsLoaded', 20),
              fetch: respond(STREAM, c.stream),
            })
            done.catch(() => undefined)
            const initialized = provider.initialize(context)
            initialized.catch(() => undefined)
            c.push(sent(broken))
            await expect(initialized).rejects.toThrow()
            await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
            expect(reasonOf(provider)).toMatchObject({
              reason: 'ERROR',
              errorCode: 'GENERAL',
              errorMessage: 'configuration incomplete',
            })
          }
        )

        describe.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)('%s, refresh', (mode) => {
          it.each(breaks)('%s: keeps the complete configuration and emits STALE', async (_name, broken) => {
            const c = controlled()
            const provider = new DatadogCoreProvider()
            const earlier = configurationFromRulesBinary(config('earlier', true))
            provider.setConfiguration(earlier)
            await provider.initialize(context)
            const seen = named(provider)
            const done = provider.loadProgressively({ ...ioptions(mode, 20), fetch: respond(STREAM, c.stream) })
            done.catch(() => undefined)
            c.push(sent(broken))
            await settle()
            await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
            expect(seen).toEqual([ProviderEvents.Stale])
            expect(provider.getConfiguration()).toBe(earlier)
          })
        })
      })

      describe('a 5xx on the progressive request', () => {
        it.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)(
          '%s: a withRetry-wrapped fetch retries a 503 before the first byte, then streams and initialize resolves',
          async (mode) => {
            const random = jest.spyOn(Math, 'random').mockReturnValue(0)
            try {
              const c = controlled()
              const streaming = await respond(STREAM, c.stream)()
              const inner = jest
                .fn()
                .mockResolvedValueOnce(new Response(null, { status: 503 }))
                .mockResolvedValueOnce(streaming)
              const provider = new DatadogCoreProvider()
              const seen = named(provider)
              const done = provider.loadProgressively({ ...ioptions(mode, 20), fetch: withRetry(inner, 1) })
              const initialized = provider.initialize(context)
              await settle()
              await new Promise((resolve) => setTimeout(resolve, 20))
              c.push(initialFrame(false))
              if (mode === 'initialFlagsLoaded') await initialized
              c.push(fullFrame())
              c.end()
              await initialized
              await done
              await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
              expect(inner).toHaveBeenCalledTimes(2)
              expect(seen).toEqual([ProviderEvents.ConfigurationChanged])
              expect(reasonOf(provider)).toMatchObject({ reason: 'SPLIT' })
            } finally {
              random.mockRestore()
            }
          }
        )

        // RFC failure modes, decision D15: with nothing usable a failed first load is PROVIDER_ERROR; the rules
        // provider has no cache, so a complete configuration already serving is the case that goes PROVIDER_STALE.
        const unwrapped500 = () => jest.fn().mockResolvedValue(new Response('origin error', { status: 500 }))

        it.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)(
          '%s: an unwrapped 500 on a first load with nothing usable fails initialize (Error) and is not retried',
          async (mode) => {
            const provider = new DatadogCoreProvider()
            const seen = named(provider)
            const fetch = unwrapped500()
            const done = provider.loadProgressively({ ...ioptions(mode, 20), fetch })
            done.catch(() => undefined)
            await expect(provider.initialize(context)).rejects.toThrow('Failed to fetch flag configuration')
            await expect(done).rejects.toThrow('Failed to fetch flag configuration')
            expect(fetch).toHaveBeenCalledTimes(1)
            await expect(provider.allFlagsLoaded()).resolves.toBe('failed')
            expect(seen).not.toContain(ProviderEvents.Error)
          }
        )

        it.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)(
          '%s: an unwrapped 500 on a first load after initialize emits Error',
          async (mode) => {
            const provider = new DatadogCoreProvider()
            await provider.initialize(context).catch(() => undefined)
            const seen = named(provider)
            await expect(provider.loadProgressively({ ...ioptions(mode, 20), fetch: unwrapped500() })).rejects.toThrow()
            expect(seen).toEqual([ProviderEvents.Error])
          }
        )

        it.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)(
          '%s: an unwrapped 500 while a complete configuration serves emits Stale, keeps the values, no Error or Ready',
          async (mode) => {
            const provider = new DatadogCoreProvider()
            const earlier = configurationFromRulesBinary(config('earlier', true))
            provider.setConfiguration(earlier)
            await provider.initialize(context)
            const seen = named(provider)
            await expect(provider.loadProgressively({ ...ioptions(mode, 20), fetch: unwrapped500() })).rejects.toThrow()
            expect(seen).toEqual([ProviderEvents.Stale])
            expect(provider.getConfiguration()).toBe(earlier)
            await expect(provider.allFlagsLoaded()).resolves.toBe('failed')
          }
        )
      })

      it('an initial frame replaces a complete configuration that cannot evaluate the context', async () => {
        const provider = new DatadogCoreProvider()
        const precomputedForAnotherUser = {
          precomputed: {
            context: { targetingKey: 'another-user' },
            response: { data: { attributes: { createdAt: '2026-07-06T23:01:56.822Z', flags: {} } } },
          },
        } as unknown as FlagsConfiguration
        provider.setConfiguration(precomputedForAnotherUser)
        const c = controlled()
        const done = provider.loadProgressively({ ...ioptions('initialFlagsLoaded'), fetch: respond(STREAM, c.stream) })
        const initialized = provider.initialize(context)
        c.push(initialFrame(true))
        await done
        await expect(initialized).resolves.toBeUndefined()
        expect(provider.getConfiguration()).not.toBe(precomputedForAnotherUser)
        expect(reasonOf(provider)).toMatchObject({ reason: 'SPLIT' })
      })

      it('a failed load does not emit Stale for a complete configuration that cannot evaluate the context', async () => {
        const provider = new DatadogCoreProvider()
        provider.setConfiguration({
          precomputed: {
            context: { targetingKey: 'another-user' },
            response: { data: { attributes: { createdAt: '2026-07-06T23:01:56.822Z', flags: {} } } },
          },
        } as unknown as FlagsConfiguration)
        provider.initialize(context).catch(() => undefined)
        const seen = named(provider)
        await expect(
          provider.loadProgressively({
            ...ioptions('initialFlagsLoaded'),
            fetch: jest.fn().mockRejectedValue(new Error('down')),
          })
        ).rejects.toThrow()
        expect(seen).not.toContain(ProviderEvents.Stale)
      })

      it('a bootstrap installed before initialize survives a failed load, which does not fail initialize', async () => {
        const provider = new DatadogCoreProvider()
        const earlier = configurationFromRulesBinary(config('earlier', true))
        provider.setConfiguration(earlier)
        const failing = provider.loadProgressively({
          ...ioptions('allFlagsLoaded'),
          fetch: jest.fn().mockRejectedValue(new Error('network down')),
        })
        await expect(failing).rejects.toThrow()
        await expect(provider.initialize(context)).resolves.toBeUndefined()
        expect(provider.getConfiguration()).toBe(earlier)
        const seen = named(provider)
        const c = controlled()
        const again = provider.loadProgressively({
          ...ioptions('allFlagsLoaded', 20),
          fetch: respond(STREAM, c.stream),
        })
        c.push(initialFrame(false))
        c.end()
        await expect(again).rejects.toThrow()
        expect(seen).toEqual([ProviderEvents.Stale])
        expect(provider.getConfiguration()).toBe(earlier)
      })

      it('setConfiguration after Stale emits Ready then ConfigurationChanged', async () => {
        const c = controlled()
        const provider = new DatadogCoreProvider()
        provider.setConfiguration(configurationFromRulesBinary(config('earlier', true)))
        await provider.initialize(context)
        const done = provider.loadProgressively({ ...ioptions('allFlagsLoaded', 20), fetch: respond(STREAM, c.stream) })
        c.push(initialFrame(false))
        c.end()
        await expect(done).rejects.toThrow()
        const seen = named(provider)
        provider.setConfiguration(configurationFromRulesBinary(config('app', true)))
        expect(seen).toEqual([ProviderEvents.Ready, ProviderEvents.ConfigurationChanged])
      })

      it('aborts a plain body that never ends when the caller signal aborts', async () => {
        const caller = new AbortController()
        let requestSignal: AbortSignal | undefined
        const fetch = jest.fn().mockImplementation(async (_url: string, init: { signal: AbortSignal }) => {
          requestSignal = init.signal
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/x-protobuf' }),
            body: null,
            arrayBuffer: () =>
              new Promise<ArrayBuffer>((_, reject) => {
                init.signal.addEventListener('abort', () => reject(init.signal.reason))
              }),
          }
        })
        const loading = fetchRulesConfigurationProgressively({
          ...ioptions('allFlagsLoaded'),
          signal: caller.signal,
          fetch,
        })
        loading.catch(() => undefined)
        await settle()
        caller.abort(new Error('stop'))
        await expect(loading).rejects.toThrow('stop')
        expect(requestSignal?.aborted).toBe(true)
      })

      it('removes the caller abort listener once the load ends', async () => {
        const provider = new DatadogCoreProvider()
        await provider.initialize(context).catch(() => undefined)
        const caller = new AbortController()
        const add = jest.spyOn(caller.signal, 'addEventListener')
        const remove = jest.spyOn(caller.signal, 'removeEventListener')
        for (let n = 0; n < 5; n++) {
          const c = controlled()
          const done = provider.loadProgressively({
            ...ioptions('allFlagsLoaded'),
            signal: caller.signal,
            fetch: respond(STREAM, c.stream),
          })
          c.push(initialFrame(false))
          c.push(fullFrame())
          c.end()
          await done
          await settle()
        }
        expect(add).toHaveBeenCalledTimes(5)
        expect(remove).toHaveBeenCalledTimes(5)
      })

      const withFakeTimers = (body: () => Promise<void>) => async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
        try {
          await body()
        } finally {
          jest.useRealTimers()
        }
      }

      it(
        'init timeout: initialize rejects at 5000 ms, reading continues, Ready when the initial flags arrive later',
        withFakeTimers(async () => {
          const c = controlled()
          const { provider, seen } = start('initialFlagsLoaded', c)
          let outcome = 'pending'
          const initialized = provider.initialize(context).then(
            () => {
              outcome = 'resolved'
            },
            () => {
              outcome = 'rejected'
            }
          )
          let allFlags = 'pending'
          provider.allFlagsLoaded().then((o) => {
            allFlags = o
          })
          await jest.advanceTimersByTimeAsync(4999)
          expect(outcome).toBe('pending')
          await jest.advanceTimersByTimeAsync(1)
          await initialized
          expect(outcome).toBe('rejected')
          expect(seen).toEqual([])

          await jest.advanceTimersByTimeAsync(60_000)
          c.push(initialFrame(true))
          await jest.advanceTimersByTimeAsync(0)
          expect(seen).toEqual([ProviderEvents.Ready])
          expect(allFlags).toBe('pending')
          c.push(fullFrame())
          c.end()
          await jest.advanceTimersByTimeAsync(0)
          expect(allFlags).toBe('complete')
          expect(seen).toEqual([ProviderEvents.Ready, ProviderEvents.ConfigurationChanged])
        })
      )

      it(
        'init timeout: a cut after the timeout rejected initialize emits one Error',
        withFakeTimers(async () => {
          const c = controlled()
          const { provider, seen } = start('allFlagsLoaded', c)
          const initialized = provider.initialize(context).catch(() => 'rejected')
          await jest.advanceTimersByTimeAsync(5000)
          await expect(initialized).resolves.toBe('rejected')
          expect(seen).toEqual([])

          c.push(initialFrame(false))
          c.end()
          await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
          await jest.advanceTimersByTimeAsync(0)
          expect(seen).toEqual([ProviderEvents.Error])
        })
      )

      it(
        'init timeout: with no initialize waiting, Error is emitted at 5000 ms',
        withFakeTimers(async () => {
          const c = controlled()
          const provider = new DatadogCoreProvider()
          await provider.initialize(context).catch(() => undefined)
          const seen = named(provider)
          provider
            .loadProgressively({ ...ioptions('initialFlagsLoaded', 20), fetch: respond(STREAM, c.stream) })
            .catch(() => undefined)
          await jest.advanceTimersByTimeAsync(4999)
          expect(seen).toEqual([])
          await jest.advanceTimersByTimeAsync(1)
          expect(seen).toEqual([ProviderEvents.Error])
        })
      )

      it(
        'init timeout: a slow refresh is not an error while a configuration is installed',
        withFakeTimers(async () => {
          const c = controlled()
          const provider = new DatadogCoreProvider()
          provider.setConfiguration(configurationFromRulesBinary(config('earlier', true)))
          await provider.initialize(context)
          const seen = named(provider)
          provider
            .loadProgressively({ ...ioptions('initialFlagsLoaded', 20), fetch: respond(STREAM, c.stream) })
            .catch(() => undefined)
          await jest.advanceTimersByTimeAsync(6000)
          expect(seen).toEqual([])
        })
      )

      it('a new load that recovers from Stale emits Ready', async () => {
        const first = controlled()
        const { provider, seen, done } = start('initialFlagsLoaded', first)
        const initialized = provider.initialize(context)
        first.push(initialFrame(true))
        await initialized
        await done
        first.end()
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
        await settle()
        expect(seen).toEqual([ProviderEvents.Stale])
        seen.length = 0

        const second = controlled()
        const recovered = provider.loadProgressively({
          ...ioptions('initialFlagsLoaded'),
          fetch: respond(STREAM, second.stream),
        })
        second.push(initialFrame(true))
        await recovered
        expect(seen).toEqual([ProviderEvents.Ready])
        second.push(fullFrame())
        second.end()
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
      })

      it('an allFlagsLoaded load that recovers from an Error emits ConfigurationChanged then Ready', async () => {
        const provider = new DatadogCoreProvider()
        await provider.initialize(context).catch(() => undefined)
        const seen = named(provider)
        const first = controlled()
        const failed = provider.loadProgressively({
          ...ioptions('allFlagsLoaded', 20),
          fetch: respond(STREAM, first.stream),
        })
        first.push(initialFrame(false))
        first.end()
        await expect(failed).rejects.toThrow()
        expect(seen).toEqual([ProviderEvents.Error])
        seen.length = 0

        await provider.loadProgressively({
          ...ioptions('allFlagsLoaded'),
          fetch: respond(STREAM, streamOf([initialFrame(false), fullFrame()])),
        })
        expect(seen).toEqual([ProviderEvents.ConfigurationChanged, ProviderEvents.Ready])
      })

      it('a refresh keeps the complete configuration until its own full set arrives', async () => {
        const provider = new DatadogCoreProvider()
        provider.setConfiguration(configurationFromRulesBinary(config('earlier', true)))
        await provider.initialize(context)
        expect(reasonOf(provider)).toMatchObject({ reason: 'SPLIT' })
        const seen = named(provider)

        const c = controlled()
        const refreshed = provider.loadProgressively({
          ...ioptions('initialFlagsLoaded'),
          fetch: respond(STREAM, c.stream),
        })
        c.push(initialFrame(false))
        await refreshed
        expect(reasonOf(provider)).toMatchObject({ reason: 'SPLIT' })

        c.end()
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
        await settle()
        expect(reasonOf(provider)).toMatchObject({ reason: 'SPLIT' })
        expect(seen).toEqual([ProviderEvents.Stale])
      })

      describe('setConfiguration while a stream is open: the last write wins', () => {
        it.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)('%s', async (mode) => {
          const c = controlled()
          const provider = new DatadogCoreProvider()
          await provider.initialize(context).catch(() => undefined)
          const fetch = respond(STREAM, c.stream)
          const loading = provider.loadProgressively({ ...ioptions(mode), fetch })
          loading.catch(() => undefined)
          c.push(initialFrame(false))
          await settle()

          const app = configurationFromRulesBinary(config('app', true))
          provider.setConfiguration(app)
          const seen = named(provider)
          await expect(provider.allFlagsLoaded()).resolves.toBe('superseded')
          expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)

          try {
            c.push(fullFrame())
            c.end()
          } catch {
            // The superseded request was aborted, which already closed the stream.
          }
          await settle()
          await settle()
          expect(provider.getConfiguration()).toBe(app)
          expect(seen).toEqual([])
        })
      })

      it('a replaced load does not mark the installed initial flags as cut', async () => {
        const first = controlled()
        const provider = new DatadogCoreProvider()
        await provider.initialize(context).catch(() => undefined)
        const firstDone = provider.loadProgressively({
          ...ioptions('initialFlagsLoaded'),
          fetch: respond(STREAM, first.stream),
        })
        first.push(initialFrame(false))
        await firstDone
        expect(reasonOf(provider)).toMatchObject({ reason: 'PENDING' })

        const second = controlled()
        provider
          .loadProgressively({ ...ioptions('initialFlagsLoaded'), fetch: respond(STREAM, second.stream) })
          .catch(() => undefined)
        await settle()
        await settle()
        expect(reasonOf(provider)).toMatchObject({ reason: 'PENDING' })
      })

      it('a cut before initialize is called still fails initialize under allFlagsLoaded', async () => {
        const c = controlled()
        const provider = new DatadogCoreProvider()
        const done = provider.loadProgressively({ ...ioptions('allFlagsLoaded', 20), fetch: respond(STREAM, c.stream) })
        c.push(initialFrame(false))
        c.end()
        await expect(done).rejects.toThrow()
        await expect(provider.initialize(context)).rejects.toThrow('before all flags were loaded')
      })

      describe('initialize follows a load that replaced the one it waited for', () => {
        it.each(['initialFlagsLoaded', 'allFlagsLoaded'] as const)('%s', async (mode) => {
          const first = controlled()
          const provider = new DatadogCoreProvider()
          const firstDone = provider.loadProgressively({ ...ioptions(mode), fetch: respond(STREAM, first.stream) })
          firstDone.catch(() => undefined)
          const waited = OpenFeature.setProviderAndWait(provider, context)
          first.push(initialFrame(false))
          await settle()
          await provider.loadProgressively({
            ...ioptions(mode),
            fetch: respond(STREAM, streamOf([initialFrame(false), fullFrame()])),
          })
          await expect(waited).resolves.toBeUndefined()
          expect(OpenFeature.getClient().providerStatus).toBe('READY')
          await OpenFeature.clearProviders()
        })

        it(
          'when the replaced request never gets headers',
          withFakeTimers(async () => {
            const provider = new DatadogCoreProvider()
            const neverAnswers = jest.fn().mockReturnValue(new Promise(() => undefined))
            provider.loadProgressively({ ...ioptions('allFlagsLoaded'), fetch: neverAnswers }).catch(() => undefined)
            let initialized = false
            const waiting = provider.initialize(context).then(() => {
              initialized = true
            })
            await jest.advanceTimersByTimeAsync(1000)
            await provider.loadProgressively({
              ...ioptions('allFlagsLoaded'),
              fetch: respond(STREAM, streamOf([initialFrame(false), fullFrame()])),
            })
            await waiting
            expect(initialized).toBe(true)
            expect(neverAnswers.mock.calls[0][1].signal.aborted).toBe(true)
          })
        )
      })

      it('streamIdleTimeoutMs outside 1 to 2147483647 warns and uses the default', async () => {
        const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
        const c = controlled()
        const load = await fetchRulesConfigurationProgressively({
          ...baseOptions,
          startupOptions: {
            initialFlags: { keyPatterns: ['a*'] },
            providerReadyWhen: 'initialFlagsLoaded',
            streamIdleTimeoutMs: 0,
          },
          fetch: respond(STREAM, c.stream),
        })
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('streamIdleTimeoutMs must be an integer'))
        c.push(initialFrame(true))
        await load.ready
        await new Promise((resolve) => setTimeout(resolve, 30))
        c.push(fullFrame())
        c.end()
        await expect(load.outcome).resolves.toBe('complete')
        warn.mockRestore()
      })

      it('chunks that keep arriving reset the idle timer, and a complete load reports a missing key as not found', async () => {
        const c = controlled()
        const provider = new DatadogCoreProvider()
        const done = provider.loadProgressively({
          ...baseOptions,
          startupOptions: {
            initialFlags: { keyPatterns: ['a*'] },
            providerReadyWhen: 'initialFlagsLoaded',
            streamIdleTimeoutMs: 80,
          },
          fetch: respond(STREAM, c.stream),
        })
        const initialized = provider.initialize(context)
        c.push(initialFrame(true))
        await initialized
        await done
        const full = fullFrame()
        const size = Math.ceil(full.length / 6)
        for (let i = 0; i < 6; i++) {
          c.push(full.slice(i * size, (i + 1) * size))
          await new Promise((resolve) => setTimeout(resolve, 40))
        }
        await expect(provider.allFlagsLoaded()).resolves.toBe('complete')
        expect(provider.resolveBooleanEvaluation('absent-flag', false, context, logger)).toMatchObject({
          errorCode: 'FLAG_NOT_FOUND',
        })
      })

      it('idle timeout after the initial flags emits Stale and reports partial', async () => {
        const c = controlled()
        const { provider, seen } = start('initialFlagsLoaded', c)
        const initialized = provider.initialize(context)
        c.push(initialFrame(true))
        await initialized
        await expect(provider.allFlagsLoaded()).resolves.toBe('partial')
        await settle()
        expect(seen).toEqual([ProviderEvents.Stale])
      })

      it('a stream that fails before any flags rejects initialize and reports failed', async () => {
        const c = controlled()
        const { provider } = start('initialFlagsLoaded', c)
        const initialized = provider.initialize(context)
        c.end()
        await expect(initialized).rejects.toThrow()
        await expect(provider.allFlagsLoaded()).resolves.toBe('failed')
      })
    })

    describe('events the app sees through OpenFeature.setProviderAndWait', () => {
      afterEach(async () => {
        await OpenFeature.clearProviders()
      })

      const run = async (mode: 'initialFlagsLoaded' | 'allFlagsLoaded') => {
        const seen: string[] = []
        const events = [
          ProviderEvents.Ready,
          ProviderEvents.ConfigurationChanged,
          ProviderEvents.Error,
          ProviderEvents.Stale,
        ]
        const handlers = events.map((event) => [event, () => seen.push(event)] as const)
        for (const [event, handler] of handlers) OpenFeature.addHandler(event, handler)
        const provider = new DatadogCoreProvider()
        const loading = provider.loadProgressively({
          ...ioptions(mode),
          fetch: respond(STREAM, streamOf([initialFrame(false), fullFrame()])),
        })
        await OpenFeature.setProviderAndWait(provider, context)
        await loading
        await provider.allFlagsLoaded()
        await settle()
        for (const [event, handler] of handlers) OpenFeature.removeHandler(event, handler)
        return seen
      }

      it('allFlagsLoaded recovery after the init timeout rejected setProviderAndWait', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
        try {
          const seen: string[] = []
          const handlers = [
            ProviderEvents.Ready,
            ProviderEvents.ConfigurationChanged,
            ProviderEvents.Error,
            ProviderEvents.Stale,
          ].map((event) => [event, () => seen.push(event)] as const)
          for (const [event, handler] of handlers) OpenFeature.addHandler(event, handler)
          const c = controlled()
          const provider = new DatadogCoreProvider()
          provider
            .loadProgressively({ ...ioptions('allFlagsLoaded'), fetch: respond(STREAM, c.stream) })
            .catch(() => undefined)
          const waited = OpenFeature.setProviderAndWait(provider, context).catch(() => 'rejected')
          await jest.advanceTimersByTimeAsync(5000)
          await expect(waited).resolves.toBe('rejected')
          expect(seen).toEqual([ProviderEvents.Error])

          c.push(initialFrame(false))
          c.push(fullFrame())
          c.end()
          await jest.advanceTimersByTimeAsync(0)
          await provider.allFlagsLoaded()
          expect(seen).toEqual([ProviderEvents.Error, ProviderEvents.ConfigurationChanged, ProviderEvents.Ready])
          for (const [event, handler] of handlers) OpenFeature.removeHandler(event, handler)
        } finally {
          jest.useRealTimers()
        }
      })

      it('allFlagsLoaded complete', async () => {
        expect(await run('allFlagsLoaded')).toEqual([ProviderEvents.ConfigurationChanged, ProviderEvents.Ready])
      })

      it('initialFlagsLoaded complete', async () => {
        expect(await run('initialFlagsLoaded')).toEqual([ProviderEvents.Ready, ProviderEvents.ConfigurationChanged])
      })
    })

    describe('provider events across setProgressiveConfiguration', () => {
      const load = (mode: 'initialFlagsLoaded' | 'allFlagsLoaded') =>
        fetchRulesConfigurationProgressively({
          ...ioptions(mode),
          fetch: respond(STREAM, streamOf([initialFrame(false), fullFrame()])),
        })

      it('context set, no earlier configuration, initialFlagsLoaded: Ready at the initial flags, ConfigurationChanged at the full set', async () => {
        const provider = new DatadogCoreProvider()
        await provider.initialize(context).catch(() => undefined)
        const seen = eventsOf(provider)

        await provider.setProgressiveConfiguration(load('initialFlagsLoaded'))
        await provider.allFlagsLoaded()

        expect(seen).toEqual([ProviderEvents.Ready, ProviderEvents.ConfigurationChanged])
      })

      it('context set, no earlier configuration, allFlagsLoaded: one ConfigurationChanged then Ready at the full set', async () => {
        const provider = new DatadogCoreProvider()
        await provider.initialize(context).catch(() => undefined)
        const seen = eventsOf(provider)

        await provider.setProgressiveConfiguration(load('allFlagsLoaded'))
        await provider.allFlagsLoaded()

        expect(seen).toEqual([ProviderEvents.ConfigurationChanged, ProviderEvents.Ready])
      })

      it('context set and an earlier configuration, allFlagsLoaded: one ConfigurationChanged, no Ready', async () => {
        const provider = new DatadogCoreProvider()
        provider.setConfiguration(configurationFromRulesBinary(config('earlier', true)))
        await provider.initialize(context)
        const seen = eventsOf(provider)

        await provider.setProgressiveConfiguration(load('allFlagsLoaded'))
        await provider.allFlagsLoaded()

        expect(seen).toEqual([ProviderEvents.ConfigurationChanged])
      })

      it('context set and an earlier configuration: one ConfigurationChanged at the full set, no Ready', async () => {
        const provider = new DatadogCoreProvider()
        provider.setConfiguration(configurationFromRulesBinary(config('earlier', true)))
        await provider.initialize(context)
        const seen = eventsOf(provider)

        await provider.setProgressiveConfiguration(load('initialFlagsLoaded'))
        await provider.allFlagsLoaded()

        expect(seen).toEqual([ProviderEvents.ConfigurationChanged])
      })

      it('before the context is set: no event at either install, and initialize then succeeds', async () => {
        const provider = new DatadogCoreProvider()
        const seen = eventsOf(provider)

        await provider.setProgressiveConfiguration(load('initialFlagsLoaded'))
        await provider.allFlagsLoaded()

        expect(seen).toEqual([])
        await expect(provider.initialize(context)).resolves.toBeUndefined()
      })
    })
  })
})
