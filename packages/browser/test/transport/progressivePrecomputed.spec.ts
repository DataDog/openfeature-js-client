import { ReadableStream } from 'node:stream/web'
import { TextDecoder, TextEncoder } from 'node:util'
import { display } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import { readProgressivePrecomputed } from '../../src/transport/progressivePrecomputed'

Object.assign(globalThis, { TextDecoder, TextEncoder, ReadableStream })

const line = (record: unknown) => `${JSON.stringify(record)}\n`
const header = line({ type: 'header', attributes: { createdAt: 1731939805123 } })
const marker = line({ type: 'initial_flags_complete' })
const end = line({ type: 'all_flags_complete' })
const config = (): FlagsConfiguration => ({ precomputed: { response: {} as never, context: {} } })

function body(text: string, cancel = jest.fn()) {
  let sent = false
  return {
    cancel,
    stream: new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return
        sent = true
        controller.enqueue(new TextEncoder().encode(text))
      },
      cancel,
    }) as unknown as globalThis.ReadableStream<Uint8Array>,
  }
}

function closedBody() {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close()
    },
  }) as unknown as globalThis.ReadableStream<Uint8Array>
}

describe('readProgressivePrecomputed', () => {
  it('cancels the body when building the initial flags throws', async () => {
    const { stream, cancel } = body(header + marker + end)
    await expect(
      readProgressivePrecomputed(
        stream,
        undefined,
        () => {
          throw new Error('rejected')
        },
        1000
      )
    ).rejects.toThrow('rejected')
    expect(cancel).toHaveBeenCalled()
  })

  it('rejects with the abort reason, not a protocol error, when the signal is aborted before the first chunk', async () => {
    const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    const controller = new AbortController()
    controller.abort(new DOMException('aborted', 'AbortError'))
    await expect(
      readProgressivePrecomputed(closedBody(), controller.signal, () => config(), 1000)
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('returns the initial flags before the rest of the chunk that held the marker is parsed', async () => {
    const flags = Array.from({ length: 30_000 }, (_, index) => line({ type: 'flag', key: `f${index}`, flag: {} })).join(
      ''
    )
    const started = performance.now()
    const loaded = await readProgressivePrecomputed(
      body(header + marker + flags + end).stream,
      undefined,
      () => config(),
      1000
    )
    const returned = performance.now() - started
    loaded.progressiveLoad?.start()
    await loaded.progressiveLoad?.done
    const finished = performance.now() - started
    expect(returned).toBeLessThan(finished / 2)
  })

  it('leaves a second, already buffered chunk unread until the consumer starts the rest', async () => {
    const chunks = [
      header + marker + line({ type: 'flag', key: 'a', flag: {} }),
      line({ type: 'flag', key: 'b', flag: {} }) + end,
    ]
    let reads = 0
    const source = {
      getReader: () => ({
        read: async () => {
          const text = chunks[reads++]
          return text === undefined
            ? { done: true, value: undefined }
            : { done: false, value: new TextEncoder().encode(text) }
        },
        cancel: async () => undefined,
      }),
    } as unknown as globalThis.ReadableStream<Uint8Array>
    const loaded = await readProgressivePrecomputed(source, undefined, () => config(), 1000)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(reads).toBe(1)
    loaded.progressiveLoad?.start()
    await expect(loaded.progressiveLoad?.done).resolves.toEqual(expect.objectContaining({ outcome: 'complete' }))
    expect(reads).toBeGreaterThanOrEqual(2)
  })

  it('settles partial without start() when the caller aborts', async () => {
    jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    const controller = new AbortController()
    const loaded = await readProgressivePrecomputed(
      body(header + marker).stream,
      controller.signal,
      () => config(),
      1000
    )
    controller.abort(new Error('caller'))
    await expect(loaded.progressiveLoad?.done).resolves.toEqual({ outcome: 'partial' })
  })

  it('builds the full configuration without reporting the flag selection again', async () => {
    const build = jest.fn((_envelope: unknown, _report?: boolean) => config())
    const loaded = await readProgressivePrecomputed(body(header + marker + end).stream, undefined, build, 1000)
    loaded.progressiveLoad?.start()
    await loaded.progressiveLoad?.done

    expect(build.mock.calls.map(([, report]) => report)).toEqual([undefined, false])
  })

  it('reads a whole text body', async () => {
    const loaded = await readProgressivePrecomputed(header + marker + end, undefined, () => config(), 1000)
    loaded.progressiveLoad?.start()
    await expect(loaded.progressiveLoad?.done).resolves.toEqual(expect.objectContaining({ outcome: 'complete' }))
  })

  describe('idle timeout', () => {
    beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] }))
    afterEach(() => jest.useRealTimers())

    function openStream() {
      const cancel = jest.fn()
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
        },
        cancel,
      }) as unknown as globalThis.ReadableStream<Uint8Array>
      return { stream, cancel, write: (text: string) => controller.enqueue(new TextEncoder().encode(text)) }
    }

    it('arms no timer before the initial flags, however long no byte arrives', async () => {
      const { stream, cancel, write } = openStream()
      const loading = readProgressivePrecomputed(stream, undefined, () => config(), 1000)
      expect(jest.getTimerCount()).toBe(0)
      await jest.advanceTimersByTimeAsync(60_000)
      expect(cancel).not.toHaveBeenCalled()
      write(header)
      await jest.advanceTimersByTimeAsync(60_000)
      expect(cancel).not.toHaveBeenCalled()
      expect(jest.getTimerCount()).toBe(0)

      write(marker)
      const loaded = await loading
      loaded.progressiveLoad?.start()
      expect(loaded.precomputed).toBeDefined()
      await jest.advanceTimersByTimeAsync(0)
      expect(jest.getTimerCount()).toBe(1)
      write(end)
      await loaded.progressiveLoad?.done
    })

    it('restarts the timer on every chunk after the initial flags', async () => {
      const { stream, cancel, write } = openStream()
      const loading = readProgressivePrecomputed(stream, undefined, () => config(), 1000)
      write(header + marker)
      const loaded = await loading
      loaded.progressiveLoad?.start()
      await jest.advanceTimersByTimeAsync(800)
      write(line({ type: 'flag', key: 'a', flag: {} }))
      await jest.advanceTimersByTimeAsync(800)
      write(line({ type: 'flag', key: 'b', flag: {} }))
      await jest.advanceTimersByTimeAsync(800)
      expect(cancel).not.toHaveBeenCalled()
      write(end)
      await expect(loaded.progressiveLoad?.done).resolves.toEqual(expect.objectContaining({ outcome: 'complete' }))
      expect(jest.getTimerCount()).toBe(0)
    })

    it('settles partial when the stream stalls after the initial flags', async () => {
      const { stream, cancel, write } = openStream()
      const loading = readProgressivePrecomputed(stream, undefined, () => config(), 1000)
      write(header + marker)
      const loaded = await loading
      loaded.progressiveLoad?.start()
      await jest.advanceTimersByTimeAsync(1001)
      await expect(loaded.progressiveLoad?.done).resolves.toEqual({ outcome: 'partial' })
      expect(cancel).toHaveBeenCalled()
      expect(jest.getTimerCount()).toBe(0)
    })

    it('clears the timer when the caller aborts', async () => {
      jest.spyOn(display, 'warn').mockImplementation(() => undefined)
      const { stream, cancel } = openStream()
      const controller = new AbortController()
      const loading = readProgressivePrecomputed(stream, controller.signal, () => config(), 1000)
      const rejected = expect(loading).rejects.toThrow()
      controller.abort(new Error('caller'))
      await rejected
      expect(cancel).toHaveBeenCalled()
      expect(jest.getTimerCount()).toBe(0)
    })

    it('does not arm a timer for a whole text body', async () => {
      const loaded = await readProgressivePrecomputed(header + marker + end, undefined, () => config(), 1000)
      loaded.progressiveLoad?.start()
      const done = loaded.progressiveLoad?.done
      await jest.advanceTimersByTimeAsync(0)
      await done
      expect(jest.getTimerCount()).toBe(0)
    })
  })
})
