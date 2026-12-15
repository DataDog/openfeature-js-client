import { parsePrecomputedRecordJson } from './precomputed-json'
import { type ProgressiveEvent, ProgressiveProtocolError } from './progressive-stream'

type FlagMap = Record<string, unknown>

/** @internal */
export type PrecomputedFlagsBatch = { flags: FlagMap; flagEvaluationErrors: FlagMap }
export type PrecomputedNdjsonEvent = ProgressiveEvent<Record<string, unknown>, PrecomputedFlagsBatch>

/** A single record longer than this is treated as a broken stream rather than buffered further. */
export const MAX_NDJSON_LINE_CHARS = 16 * 1024 * 1024

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Each phase arrives as one `flags` event once it is complete; a stream cut inside a phase delivers nothing from it.
 * Throws on a missing header (an empty body included), a repeated header or marker, `all_flags_complete` before the
 * marker (these three are {@link ProgressiveProtocolError}), invalid JSON, a record over {@link MAX_NDJSON_LINE_CHARS},
 * or a stream that ends inside a record. A stream that ends between lines without `all_flags_complete` just stops.
 * @internal
 */
export async function* readPrecomputedNdjson(
  chunks: AsyncIterable<Uint8Array>
): AsyncGenerator<PrecomputedNdjsonEvent> {
  const decoder = new TextDecoder()
  let pending: string[] = []
  let pendingLength = 0
  let sawHeader = false
  let sawInitialComplete = false
  let phase = newPhase()

  const handle = (line: string): PrecomputedNdjsonEvent[] => {
    const record = parsePrecomputedRecordJson(line)
    if (!sawHeader) {
      if (!isRecord(record) || record.type !== 'header' || !isRecord(record.attributes)) {
        throw new ProgressiveProtocolError('Progressive precomputed response must start with a header record')
      }
      sawHeader = true
      return [{ type: 'header', header: record.attributes }]
    }
    if (!isRecord(record)) return []

    switch (record.type) {
      case 'flag':
        if (typeof record.key === 'string' && record.flag !== undefined) {
          delete phase.flagEvaluationErrors[record.key]
          phase.flags[record.key] = record.flag
        }
        return []
      case 'flag_evaluation_error':
        if (typeof record.key === 'string' && record.error !== undefined) {
          delete phase.flags[record.key]
          phase.flagEvaluationErrors[record.key] = record.error
        }
        return []
      case 'header':
        throw new ProgressiveProtocolError('Progressive precomputed response repeated the header record')
      case 'initial_flags_complete': {
        if (sawInitialComplete) {
          throw new ProgressiveProtocolError('Progressive precomputed response repeated initial_flags_complete')
        }
        sawInitialComplete = true
        const flags = phase
        phase = newPhase()
        return [{ type: 'flags', flags }, { type: 'initial_flags_complete' }]
      }
      case 'all_flags_complete': {
        if (!sawInitialComplete) {
          throw new ProgressiveProtocolError('Progressive precomputed response sent all_flags_complete early')
        }
        return [{ type: 'flags', flags: phase }, { type: 'all_flags_complete' }]
      }
      default:
        return []
    }
  }

  const lineEvents = function* (line: string): Generator<PrecomputedNdjsonEvent | 'end'> {
    if (!line.trim()) return
    const events = handle(line)
    for (const event of events) yield event
    if (events.some((event) => event.type === 'all_flags_complete')) yield 'end'
  }

  for await (const chunk of chunks) {
    const text = decoder.decode(chunk, { stream: true })
    let from = 0
    for (let newline = text.indexOf('\n', from); newline !== -1; newline = text.indexOf('\n', from)) {
      if (pendingLength + newline - from > MAX_NDJSON_LINE_CHARS)
        throw new Error('Progressive precomputed record is too long')
      pending.push(text.slice(from, newline))
      const line = pending.join('')
      pending = []
      pendingLength = 0
      from = newline + 1
      for (const event of lineEvents(line)) {
        if (event === 'end') return
        yield event
      }
    }
    if (from < text.length) {
      pending.push(text.slice(from))
      pendingLength += text.length - from
      if (pendingLength > MAX_NDJSON_LINE_CHARS) throw new Error('Progressive precomputed record is too long')
    }
  }
  pending.push(decoder.decode())
  const rest = pending.join('')
  if (!sawHeader && !rest.trim()) {
    throw new ProgressiveProtocolError('Progressive precomputed response must start with a header record')
  }
  if (rest.trim()) {
    try {
      for (const event of lineEvents(rest)) {
        if (event === 'end') return
        yield event
      }
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error('Progressive precomputed response ended inside a record')
      throw error
    }
  }
}

// Null-prototype maps keep a flag key such as "__proto__" an ordinary entry.
function newPhase(): PrecomputedFlagsBatch {
  return { flags: Object.create(null), flagEvaluationErrors: Object.create(null) }
}
