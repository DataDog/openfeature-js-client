import type { ProgressiveEvent } from './progressive-stream'

type FlagMap = Record<string, unknown>

export type PrecomputedFlagsChunk = { flags: FlagMap; flagEvaluationErrors: FlagMap }
export type PrecomputedNdjsonEvent = ProgressiveEvent<Record<string, unknown>, PrecomputedFlagsChunk>

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a progressive precomputed response: a `header` record, `flag` lines, `initial_flags_complete`, every flag
 * again, then `all_flags_complete`. A `flag_evaluation_error` line carries the same value as an entry of the ordinary
 * response's `flagEvaluationErrors`, under the same (possibly obfuscated) key.
 *
 * Flag lines that arrive in one network chunk are batched into one `flags` event. `all_flags_complete` is honoured
 * only after `initial_flags_complete`, ends the read at once, and yields `complete`. Unknown record types are skipped.
 * Throws when the first record is not a header, when a line is not valid JSON, or when the stream ends inside a line.
 * A stream that ends between lines without `all_flags_complete` simply stops yielding.
 */
export async function* readPrecomputedNdjson(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<PrecomputedNdjsonEvent> {
  const decoder = new TextDecoder()
  let pending = ''
  let sawHeader = false
  let sawInitialComplete = false
  let batch: PrecomputedFlagsChunk | undefined

  const takeBatch = (): PrecomputedNdjsonEvent | undefined => {
    if (!batch) return undefined
    const event: PrecomputedNdjsonEvent = { type: 'flags', flags: batch }
    batch = undefined
    return event
  }
  // Null-prototype maps keep a flag key such as "__proto__" an ordinary entry.
  const newBatch = (): PrecomputedFlagsChunk => ({ flags: Object.create(null), flagEvaluationErrors: Object.create(null) })

  for await (const chunk of chunks) {
    pending += decoder.decode(chunk, { stream: true })
    for (let newline = pending.indexOf('\n'); newline !== -1; newline = pending.indexOf('\n')) {
      const line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      if (!line.trim()) continue

      const record: unknown = JSON.parse(line)
      if (!sawHeader) {
        if (!isObject(record) || record.type !== 'header' || !isObject(record.attributes)) {
          throw new Error('Progressive precomputed response must start with a header record')
        }
        sawHeader = true
        yield { type: 'header', header: record.attributes }
        continue
      }
      if (!isObject(record)) continue

      switch (record.type) {
        case 'flag':
          if (typeof record.key === 'string' && record.flag !== undefined) {
            batch ??= newBatch()
            batch.flags[record.key] = record.flag
          }
          break
        case 'flag_evaluation_error':
          if (typeof record.key === 'string' && isObject(record.error)) {
            batch ??= newBatch()
            batch.flagEvaluationErrors[record.key] = record.error
          }
          break
        case 'initial_flags_complete': {
          const flags = takeBatch()
          if (flags) yield flags
          if (!sawInitialComplete) {
            sawInitialComplete = true
            yield { type: 'initial_flags_complete' }
          }
          break
        }
        case 'all_flags_complete': {
          if (!sawInitialComplete) break
          const flags = takeBatch()
          if (flags) yield flags
          yield { type: 'complete' }
          return
        }
      }
    }
    const flags = takeBatch()
    if (flags) yield flags
  }
  pending += decoder.decode()
  if (pending.trim()) throw new Error('Progressive precomputed response ended inside a record')
}
