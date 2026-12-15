import { type Channel, channel } from 'node:diagnostics_channel'
import { EventEmitter } from 'node:events'
import type { ExposureEvent } from '@datadog/flagging-core'
import { ServerProviderEvents } from '@openfeature/core'
import { DatadogNodeServerProvider } from '../src/provider'
import { NodeProviderEventEmitter } from '../src/provider-event-emitter'

jest.mock('node:events', () => {
  const actual = jest.requireActual<typeof import('node:events')>('node:events')
  return {
    ...actual,
    EventEmitter: jest.fn((options?: import('node:events').EventEmitterOptions) => new actual.EventEmitter(options)),
  }
})

describe('provider event allocation', () => {
  let emitter: NodeProviderEventEmitter

  beforeEach(() => {
    jest.clearAllMocks()
    emitter = new NodeProviderEventEmitter()
  })

  afterEach(() => {
    emitter.removeAllHandlers()
  })

  it('does not allocate native event state before the first subscription', () => {
    const handler = jest.fn()
    for (const event of Object.values(ServerProviderEvents)) {
      emitter.emit(event)
      emitter.removeHandler(event, handler)
      emitter.removeAllHandlers(event)
      expect(emitter.getHandlers(event)).toEqual([])
    }
    emitter.removeAllHandlers()
    expect(EventEmitter).not.toHaveBeenCalled()
    expect((emitter as unknown as { handlers?: unknown }).handlers).toBeUndefined()

    emitter.addHandler(ServerProviderEvents.Ready, handler)
    expect(EventEmitter).toHaveBeenCalledTimes(1)
    expect(handler).not.toHaveBeenCalled()
    emitter.emit(ServerProviderEvents.Ready)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('reuses event state across event types and removal cycles', () => {
    const ready = jest.fn()
    const stale = jest.fn()
    emitter.addHandler(ServerProviderEvents.Ready, ready)
    emitter.addHandler(ServerProviderEvents.Stale, stale)
    emitter.removeAllHandlers(ServerProviderEvents.Ready)
    emitter.emit(ServerProviderEvents.Ready)
    emitter.emit(ServerProviderEvents.Stale)
    expect(ready).not.toHaveBeenCalled()
    expect(stale).toHaveBeenCalledTimes(1)

    emitter.removeAllHandlers()
    emitter.addHandler(ServerProviderEvents.Ready, ready)
    emitter.emit(ServerProviderEvents.Ready)
    expect(ready).toHaveBeenCalledTimes(1)
    expect(emitter.getHandlers(ServerProviderEvents.Stale)).toEqual([])
    expect(EventEmitter).toHaveBeenCalledTimes(1)
  })

  it('owns lazy event state independently for each provider', () => {
    const other = new NodeProviderEventEmitter()
    const first = jest.fn()
    const second = jest.fn()
    try {
      emitter.addHandler(ServerProviderEvents.Ready, first)
      other.emit(ServerProviderEvents.Ready)
      expect(first).not.toHaveBeenCalled()
      expect(other.getHandlers(ServerProviderEvents.Ready)).toEqual([])
      expect(EventEmitter).toHaveBeenCalledTimes(1)

      other.addHandler(ServerProviderEvents.Ready, second)
      emitter.emit(ServerProviderEvents.Ready)
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).not.toHaveBeenCalled()

      emitter.removeAllHandlers()
      other.emit(ServerProviderEvents.Ready)
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(1)
      expect(EventEmitter).toHaveBeenCalledTimes(2)
    } finally {
      other.removeAllHandlers()
    }
  })

  it('initializes a preloaded provider before allocating event resources', async () => {
    const provider = new DatadogNodeServerProvider({
      exposureChannel: channel('test:lazy-provider-events') as Channel<ExposureEvent>,
    })
    try {
      provider.setConfiguration({
        createdAt: '2026-12-15T00:00:00Z',
        format: 'SERVER',
        environment: { name: 'test' },
        flags: {},
      })
      await provider.initialize()
      expect(EventEmitter).not.toHaveBeenCalled()

      const handler = jest.fn()
      provider.events.addHandler(ServerProviderEvents.Ready, handler)
      provider.events.emit(ServerProviderEvents.Ready)
      expect(handler).toHaveBeenCalledTimes(1)
      expect(EventEmitter).toHaveBeenCalledTimes(1)
    } finally {
      provider.events.removeAllHandlers()
      await provider.onClose()
    }
  })
})
