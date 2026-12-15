import { parsePrecomputedRecordJson } from './precomputed-json'
import type { ProgressiveEvent } from './progressive-stream'

type FlagMap = Record<string, unknown>

export type PrecomputedFlagsChunk = { flags: FlagMap; flagEvaluationErrors: FlagMap }
export type PrecomputedNdjsonEvent = ProgressiveEvent<Record<string, unknown>, PrecomputedFlagsChunk>

/** A single record longer than this is treated as a broken stream rather than buffered further. */
export const MAX_NDJSON_LINE_CHARS = 16 * 1024 * 1024

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a progressive precomputed response: a `header` record, `flag` lines, `initial_flags_complete`, every flag
 * again, then `all_flags_complete`.
 *
 * Each phase is delivered as one `flags` event, only once the phase is complete, so a stream cut inside a phase
 * delivers nothing from it. `flag` and `flag_evaluation_error` values are passed on as parsed, to be checked by the
 * ordinary-response validator under the same (possibly obfuscated) key; a later record for a key replaces an earlier
 * one for that key. Numbers are parsed like an ordinary response, so an integer beyond 2^53 stays detectable.
 *
 * `all_flags_complete` is honoured only after `initial_flags_complete` and ends the read. Unknown record types are
 * skipped. Throws when the first record is not a header (an empty body included), when a line is not valid JSON or
 * is longer than {@link MAX_NDJSON_LINE_CHARS}, or when the stream ends inside a record. A stream that ends between
 * lines without `all_flags_complete` simply stops yielding.
 */
export async function* readPrecomputedNdjson(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<PrecomputedNdjsonEvent> {
  const decoder = new TextDecoder()
  let pending: string[] = []
  let pendingLength = 0
  let sawHeader = false
  let sawInitialComplete = false
  let phase = newPhase()

  const handle = (line: string): PrecomputedNdjsonEvent[] => {
    const record = parsePrecomputedRecordJson(line)
    if (!sawHeader) {
      if (!isObject(record) || record.type !== 'header' || !isObject(record.attributes)) {
        throw new Error('Progressive precomputed response must start with a header record')
      }
      sawHeader = true
      return [{ type: 'header', header: record.attributes }]
    }
    if (!isObject(record)) return []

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
      case 'initial_flags_complete': {
        if (sawInitialComplete) return []
        sawInitialComplete = true
        const flags = phase
        phase = newPhase()
        return [{ type: 'flags', flags }, { type: 'initial_flags_complete' }]
      }
      case 'all_flags_complete': {
        if (!sawInitialComplete) return []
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
    throw new Error('Progressive precomputed response must start with a header record')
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
function newPhase(): PrecomputedFlagsChunk {
  return { flags: Object.create(null), flagEvaluationErrors: Object.create(null) }
}
