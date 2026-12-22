import { create, toBinary } from '@bufbuild/protobuf'
import { FlagsConfigurationSchema } from './generated/ufc_pb'
import { MAX_FRAME_BYTES, type RulesFramesEvent, readRulesFrames } from './progressive-frames'
import { bodyChunks, ProgressiveProtocolError } from './progressive-stream'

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
function chunksOf(bytes: Uint8Array, size?: number): Uint8Array[] {
  const out: Uint8Array[] = []
  const next =
    size !== undefined
      ? () => size
      : chunking === 'single'
        ? () => bytes.length || 1
        : chunking === 'bytewise'
          ? () => 1
          : seededSizes(chunking)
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
  ['seeded split 1', 1],
  ['seeded split 2', 2],
  ['seeded split 3', 3],
]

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
const config = (environmentName: string) =>
  toBinary(FlagsConfigurationSchema, create(FlagsConfigurationSchema, { environmentName }))
const field = (number: number, payload: Uint8Array) => [
  ...varint((number << 3) | 2),
  ...varint(payload.length),
  ...payload,
]
const frame = (body: number[]) => Uint8Array.from([...varint(body.length), ...body])
const initial = (name: string) => frame(field(1, config(name)))
const full = (name: string) => frame(field(2, config(name)))
const concat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((part) => [...part]))

async function* split(bytes: Uint8Array, size?: number): AsyncGenerator<Uint8Array> {
  for (const chunk of chunksOf(bytes, size)) yield chunk
}
const read = async (bytes: Uint8Array, size?: number) => {
  const events: RulesFramesEvent[] = []
  for await (const event of readRulesFrames(split(bytes, size))) events.push(event)
  return events
}
const last = <T>(items: T[]): T | undefined => items[items.length - 1]
const summary = (events: RulesFramesEvent[]) =>
  events.map((event) => (event.type === 'flags' ? `flags:${event.flags.environmentName}` : event.type))

describe.each(CHUNKINGS)('readRulesFrames (%s)', (_name, plan) => {
  beforeEach(() => {
    chunking = plan
  })

  it('reads initial_flags then full_configuration, which is the end of the stream', async () => {
    expect(summary(await read(concat(initial('first'), full('second'))))).toEqual([
      'flags:first',
      'initial_flags_complete',
      'flags:second',
      'all_flags_complete',
    ])
  })

  it('gives the same events however the body is chunked', async () => {
    const body = concat(initial('first'), full('second'))
    for (const size of [1, 2, 5, 13]) {
      expect(summary(await read(body, size))).toEqual(summary(await read(body)))
    }
  })

  it('reads a frame longer than 127 bytes, which needs a two-byte length', async () => {
    const name = 'e'.repeat(300)
    for (const size of [1, 2, 7]) {
      expect(summary(await read(concat(initial(name), full('b')), size))).toEqual([
        `flags:${name}`,
        'initial_flags_complete',
        'flags:b',
        'all_flags_complete',
      ])
    }
    expect(summary(await read(concat(initial(name), full('b')), 7))).toEqual([
      `flags:${name}`,
      'initial_flags_complete',
      'flags:b',
      'all_flags_complete',
    ])
  })

  it('stops at the second frame and ignores what follows, even a broken tail', async () => {
    const events = await read(concat(initial('a'), full('b'), Uint8Array.of(0xff, 0xff)))
    expect(last(summary(events))).toBe('all_flags_complete')
  })

  it('skips a frame that sets neither field and an unknown field inside a frame', async () => {
    const unknownOnly = frame(field(9, Uint8Array.of(1, 2, 3)))
    const withUnknown = frame([...field(9, Uint8Array.of(1)), ...field(1, config('first'))])
    expect(summary(await read(concat(unknownOnly, withUnknown, frame([]), full('second'))))).toEqual([
      'flags:first',
      'initial_flags_complete',
      'flags:second',
      'all_flags_complete',
    ])
  })

  describe('stream that stops early', () => {
    it('yields no complete when the stream ends after the first frame', async () => {
      expect(summary(await read(initial('a')))).toEqual(['flags:a', 'initial_flags_complete'])
    })

    it('yields nothing from an empty body', async () => {
      expect(await read(new Uint8Array(0))).toEqual([])
    })

    it('throws when it ends inside a frame', async () => {
      const second = full('second')
      await expect(read(concat(initial('a'), second.subarray(0, second.length - 2)))).rejects.toThrow(
        'ended inside a frame'
      )
    })

    it('throws when it ends inside a length prefix', async () => {
      await expect(read(Uint8Array.of(0x80))).rejects.toThrow('ended inside a frame')
    })
  })

  describe('protocol breaks', () => {
    it('throws when full_configuration comes first', async () => {
      await expect(read(concat(full('x'), initial('y')))).rejects.toBeInstanceOf(ProgressiveProtocolError)
      await expect(read(concat(full('x'), initial('y')))).rejects.toThrow('before initial_flags')
    })

    it('throws when initial_flags repeats', async () => {
      await expect(read(concat(initial('a'), initial('b')))).rejects.toBeInstanceOf(ProgressiveProtocolError)
    })

    it('throws on a length prefix that never ends', async () => {
      await expect(read(Uint8Array.from(new Array(10).fill(0x80)))).rejects.toThrow('Malformed length')
    })

    it('throws as soon as a length prefix announces an oversized frame', async () => {
      const huge = Uint8Array.of(...varint(MAX_FRAME_BYTES + 1))
      await expect(read(huge)).rejects.toThrow('too long')
    })

    it('throws on a payload that is not a configuration', async () => {
      await expect(read(frame(field(1, Uint8Array.of(0x0a, 0x7f))))).rejects.toThrow(/premature EOF|truncated|invalid/i)
    })
  })
})

describe('bodyChunks', () => {
  const streamOf = (parts: Uint8Array[], onCancel?: () => void) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(part)
        controller.close()
      },
      cancel: onCancel,
    })

  it('yields every non-empty chunk', async () => {
    const seen: number[] = []
    for await (const chunk of bodyChunks(streamOf([Uint8Array.of(1, 2), new Uint8Array(0), Uint8Array.of(3)])))
      seen.push(chunk.length)
    expect(seen).toEqual([2, 1])
  })

  it('cancels a stalled stream when the signal aborts, ending the pending read', async () => {
    const cancelled = jest.fn()
    const stream = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined), cancel: cancelled })
    const controller = new AbortController()
    const read = (async () => {
      for await (const _ of bodyChunks(stream, controller.signal)) {
        // nothing arrives
      }
    })()
    controller.abort()
    await expect(read).rejects.toBe(controller.signal.reason)
    expect(cancelled).toHaveBeenCalled()
  })

  it('ends a stalled read when the signal was already aborted', async () => {
    const cancelled = jest.fn()
    const stream = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined), cancel: cancelled })
    const controller = new AbortController()
    controller.abort()
    await expect(
      (async () => {
        for await (const _ of bodyChunks(stream, controller.signal)) {
          // nothing arrives
        }
      })()
    ).rejects.toBe(controller.signal.reason)
    expect(cancelled).toHaveBeenCalled()
  })

  it('cancels the stream when the reader stops early', async () => {
    const cancelled = jest.fn()
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(Uint8Array.of(1))
      },
      cancel: cancelled,
    })
    for await (const _ of bodyChunks(stream)) break
    expect(cancelled).toHaveBeenCalled()
  })
})
