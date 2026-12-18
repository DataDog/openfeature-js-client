import { MAX_NDJSON_LINE_CHARS, type PrecomputedNdjsonEvent, readPrecomputedNdjson } from './progressive-ndjson'
import { bodyChunks, ProgressiveProtocolError } from './progressive-stream'
import { parsePrecomputedConfigurationResponse } from './wire-validation'

const encoder = new TextEncoder()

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
const line = (record: unknown) => `${JSON.stringify(record)}\n`
const header = line({ type: 'header', attributes: { createdAt: '2026-01-01T00:00:00.000Z', obfuscated: false } })
const flag = (key: string) =>
  line({
    type: 'flag',
    key,
    flag: {
      allocationKey: 'a',
      variationKey: 'v',
      variationType: 'STRING',
      variationValue: key,
      reason: 'STATIC',
      doLog: true,
    },
  })
const marker = line({ type: 'initial_flags_complete' })
const end = line({ type: 'all_flags_complete' })

async function* split(text: string, size?: number): AsyncGenerator<Uint8Array> {
  for (const chunk of chunksOf(encoder.encode(text), size)) yield chunk
}

const read = async (text: string, size?: number) => {
  const events: PrecomputedNdjsonEvent[] = []
  for await (const event of readPrecomputedNdjson(split(text, size))) events.push(event)
  return events
}
const last = <T>(items: T[]): T | undefined => items[items.length - 1]
const types = (events: PrecomputedNdjsonEvent[]) => events.map((event) => event.type)
const flagKeys = (events: PrecomputedNdjsonEvent[]) =>
  events.flatMap((event) => (event.type === 'flags' ? [Object.keys(event.flags.flags)] : []))

describe.each(CHUNKINGS)('readPrecomputedNdjson (%s)', (_name, plan) => {
  beforeEach(() => {
    chunking = plan
  })

  it('reads header, initial flags, the marker, the full set and the end record in order', async () => {
    const events = await read(header + flag('a') + marker + flag('a') + flag('b') + end)
    expect(types(events)).toEqual(['header', 'flags', 'initial_flags_complete', 'flags', 'all_flags_complete'])
    expect(flagKeys(events)).toEqual([['a'], ['a', 'b']])
  })

  it('gives the same events however the body is chunked', async () => {
    const body = header + flag('a') + marker + flag('a') + flag('b') + end
    const whole = await read(body)
    for (const size of [1, 3, 17, 64]) expect(await read(body, size)).toEqual(whole)
  })

  it('emits events before the rest of the body arrives', async () => {
    const release: Array<() => void> = []
    const gate = () => new Promise<void>((resolve) => release.push(resolve))
    const body = async function* () {
      yield encoder.encode(header + flag('a') + marker)
      await gate()
      yield encoder.encode(flag('a') + end)
    }
    const seen: string[] = []
    const reading = (async () => {
      for await (const event of readPrecomputedNdjson(body())) seen.push(event.type)
    })()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seen).toEqual(['header', 'flags', 'initial_flags_complete'])
    release[0]()
    await reading
    expect(seen[seen.length - 1]).toBe('all_flags_complete')
  })

  it('delivers each phase as one event, only once the phase is complete', async () => {
    const events = await read(header + flag('a') + flag('b') + marker + flag('a') + flag('b') + flag('c'), 7)
    expect(flagKeys(events)).toEqual([['a', 'b']])
    expect(types(events)).toEqual(['header', 'flags', 'initial_flags_complete'])
  })

  it('splits a multi-byte character across chunks', async () => {
    const events = await read(header + flag('héllo-🚩') + marker + flag('héllo-🚩') + end, 1)
    expect(flagKeys(events).flat()).toEqual(['héllo-🚩', 'héllo-🚩'])
  })

  it('requires the header to come first', async () => {
    await expect(read(flag('a') + marker + end)).rejects.toThrow('must start with a header record')
    await expect(read(line({ type: 'header' }) + flag('a'))).rejects.toThrow('must start with a header record')
    await expect(read(line(['not', 'an', 'object']))).rejects.toThrow('must start with a header record')
  })

  it('ignores blank lines and a null record', async () => {
    const events = await read(`${header}\n  \n${flag('a')}null\n${marker}${end}`)
    expect(types(events)).toEqual(['header', 'flags', 'initial_flags_complete', 'flags', 'all_flags_complete'])
  })

  it('skips unknown record types', async () => {
    const events = await read(
      header + line({ type: 'future-thing', x: 1 }) + flag('a') + line(42) + marker + flag('a') + end
    )
    expect(types(events)).toEqual(['header', 'flags', 'initial_flags_complete', 'flags', 'all_flags_complete'])
  })

  it('skips a flag line without a string key or a flag', async () => {
    const events = await read(
      header + line({ type: 'flag', key: 7, flag: {} }) + line({ type: 'flag', key: 'b' }) + marker + end
    )
    expect(flagKeys(events)).toEqual([[], []])
  })

  it('passes a malformed flag value on for the validator to reject', async () => {
    const events = await read(header + line({ type: 'flag', key: 'bad', flag: 'oops' }) + marker + end)
    expect(flagKeys(events)[0]).toEqual(['bad'])
  })

  it('lets a later record for a key replace an earlier one, across the two maps', async () => {
    const error = { reason: 'ERROR', errorCode: 'GENERAL' }
    const events = await read(
      header + flag('k') + line({ type: 'flag_evaluation_error', key: 'k', error }) + marker + end
    )
    const first = events.flatMap((event) => (event.type === 'flags' ? [event.flags] : []))[0]
    expect(Object.keys(first.flags)).toEqual([])
    expect(first.flagEvaluationErrors.k).toEqual(error)
    const events2 = await read(
      header + line({ type: 'flag_evaluation_error', key: 'k', error }) + flag('k') + marker + end
    )
    const second = events2.flatMap((event) => (event.type === 'flags' ? [event.flags] : []))[0]
    expect(Object.keys(second.flagEvaluationErrors)).toEqual([])
    expect(Object.keys(second.flags)).toEqual(['k'])
  })

  it('keeps an integer beyond 2^53 detectable, like an ordinary response', async () => {
    const big = `{"type":"flag","key":"big","flag":{"variationType":"INTEGER","variationValue":9007199254740993,"reason":"STATIC","doLog":true}}\n`
    const events = await read(header + big + marker + end)
    const flags = events.flatMap((event) => (event.type === 'flags' ? [event.flags.flags] : []))[0]
    const parsed = parsePrecomputedConfigurationResponse({
      data: {
        attributes: { createdAt: '2026-01-01T00:00:00.000Z', obfuscated: false, flags, flagEvaluationErrors: {} },
      },
    })
    expect('error' in parsed).toBe(false)
    if ('error' in parsed) return
    expect(parsed.invalidNumericSources).toEqual({ big: '9007199254740993' })
  })

  it('keeps a flag keyed "__proto__" as an ordinary entry', async () => {
    const events = await read(
      header + line({ type: 'flag', key: '__proto__', flag: { variationValue: 'x' } }) + marker + end
    )
    const flags = events.flatMap((event) => (event.type === 'flags' ? [event.flags.flags] : []))[0]
    expect(Object.keys(flags)).toEqual(['__proto__'])
    expect(Object.getPrototypeOf(flags)).toBeNull()
  })

  describe('protocol-order violations', () => {
    const violation = async (text: string) => {
      const seen: string[] = []
      let error: unknown
      try {
        for await (const event of readPrecomputedNdjson(split(text, 1 << 20))) seen.push(event.type)
      } catch (caught) {
        error = caught
      }
      return { seen, error }
    }

    it('throws on all_flags_complete before initial_flags_complete, keeping what was yielded', async () => {
      const { seen, error } = await violation(header + flag('a') + end + marker + flag('a'))
      expect(error).toBeInstanceOf(ProgressiveProtocolError)
      expect(seen).toEqual(['header'])
    })

    it('throws on a second initial_flags_complete, keeping the initial flags', async () => {
      const { seen, error } = await violation(header + flag('a') + marker + flag('a') + marker + flag('b') + end)
      expect(error).toBeInstanceOf(ProgressiveProtocolError)
      expect(seen).toEqual(['header', 'flags', 'initial_flags_complete'])
    })

    it('throws on a second header', async () => {
      const { error } = await violation(header + flag('a') + header + marker)
      expect(error).toBeInstanceOf(ProgressiveProtocolError)
    })

    it('throws a protocol error for a missing header', async () => {
      const { error } = await violation(flag('a') + marker + end)
      expect(error).toBeInstanceOf(ProgressiveProtocolError)
    })
  })

  it('stops at all_flags_complete and ignores what follows, even a broken tail', async () => {
    const events = await read(header + flag('a') + marker + flag('a') + end + '{"type":"flag","key":"late","fl')
    expect(last(types(events))).toBe('all_flags_complete')
    expect(flagKeys(events).flat()).not.toContain('late')
  })

  describe('stream that stops early', () => {
    it('yields no complete when the end record is missing', async () => {
      const events = await read(header + flag('a') + marker + flag('a'))
      expect(types(events)).toEqual(['header', 'flags', 'initial_flags_complete'])
    })

    it('yields no complete when it stops before the marker', async () => {
      expect(types(await read(header + flag('a')))).toEqual(['header'])
    })

    it('reads a last record that has no trailing newline', async () => {
      const events = await read((header + flag('a') + marker + flag('a') + end).trimEnd())
      expect(last(types(events))).toBe('all_flags_complete')
    })

    it('throws on an empty body, which has no header', async () => {
      await expect(read('')).rejects.toThrow('must start with a header record')
      await expect(read('\n  \n')).rejects.toThrow('must start with a header record')
    })

    it('throws when a single record never ends', async () => {
      const endless = async function* () {
        yield encoder.encode(header)
        for (;;) yield encoder.encode('x'.repeat(1 << 20))
      }
      await expect(
        (async () => {
          for await (const _ of readPrecomputedNdjson(endless())) {
            // drain
          }
        })()
      ).rejects.toThrow('too long')
    })

    it('throws on a record over the limit whose last chunk holds the newline', async () => {
      const body = async function* () {
        yield encoder.encode(header)
        yield encoder.encode('x'.repeat(MAX_NDJSON_LINE_CHARS))
        yield encoder.encode('x\n')
      }
      await expect(
        (async () => {
          for await (const _ of readPrecomputedNdjson(body())) {
            // drain
          }
        })()
      ).rejects.toThrow('too long')
    })

    it('rejects with the abort reason when the signal aborts before the first byte', async () => {
      const stream = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined) })
      const controller = new AbortController()
      const reading = (async () => {
        for await (const _ of readPrecomputedNdjson(bodyChunks(stream, controller.signal))) {
          // nothing arrives
        }
      })()
      controller.abort(new Error('stop'))
      await expect(reading).rejects.toBe(controller.signal.reason)
    })

    it('throws when it ends inside a line', async () => {
      await expect(read(header + flag('a') + marker + flag('a').slice(0, 20))).rejects.toThrow('ended inside a record')
    })

    it('throws on a line that is not JSON', async () => {
      await expect(read(header + 'not json\n')).rejects.toThrow()
    })
  })

  describe('flag_evaluation_error', () => {
    const error = {
      reason: 'ERROR',
      errorCode: 'GENERAL',
      dependencyEvaluations: [{ flagKey: 'broken', reason: 'ERROR', errorCode: 'PARSE_ERROR' }],
    }
    const errorLine = line({ type: 'flag_evaluation_error', key: 'root', error })

    it('puts the error under its key, apart from the flags', async () => {
      const events = await read(header + flag('a') + errorLine + marker + flag('a') + errorLine + end)
      const chunks = events.flatMap((event) => (event.type === 'flags' ? [event.flags] : []))
      expect(chunks).toHaveLength(2)
      for (const chunk of chunks) {
        expect(chunk.flagEvaluationErrors).toEqual({ root: error })
        expect(Object.keys(chunk.flags)).toEqual(['a'])
      }
    })

    it('hands the error to the ordinary-response validator unchanged', async () => {
      const events = await read(header + flag('a') + errorLine + marker + end)
      const chunk = events.flatMap((event) => (event.type === 'flags' ? [event.flags] : []))[0]
      const parsed = parsePrecomputedConfigurationResponse({
        data: { attributes: { createdAt: '2026-01-01T00:00:00.000Z', obfuscated: false, ...chunk } },
      })
      expect('error' in parsed).toBe(false)
      if ('error' in parsed) return
      expect(parsed.response.data.attributes.flagEvaluationErrors).toEqual({ root: error })
      expect(parsed.flagErrors ?? {}).not.toHaveProperty('root')
      expect(parsed.flagErrors ?? {}).not.toHaveProperty('a')
    })

    it('skips an error record without a string key or an error value', async () => {
      const events = await read(
        header +
          line({ type: 'flag_evaluation_error', key: 'x' }) +
          line({ type: 'flag_evaluation_error', error }) +
          marker +
          end
      )
      expect(flagKeys(events)).toEqual([[], []])
      for (const event of events) {
        if (event.type === 'flags') expect(Object.keys(event.flags.flagEvaluationErrors)).toEqual([])
      }
    })

    it('passes a non-object error on for the validator to turn into a flag error', async () => {
      const events = await read(
        header + line({ type: 'flag_evaluation_error', key: 'y', error: 'oops' }) + marker + end
      )
      const chunk = events.flatMap((event) => (event.type === 'flags' ? [event.flags] : []))[0]
      const parsed = parsePrecomputedConfigurationResponse({
        data: { attributes: { createdAt: '2026-01-01T00:00:00.000Z', obfuscated: false, ...chunk } },
      })
      expect('error' in parsed).toBe(false)
      if ('error' in parsed) return
      expect(parsed.flagErrors).toHaveProperty('y')
    })
  })
})
