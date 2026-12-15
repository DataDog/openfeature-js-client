import {
  bodyChunks,
  type FlagsConfiguration,
  type PrecomputedFlagsBatch,
  type ProgressiveLoadResult,
  readPrecomputedNdjson,
} from '@datadog/flagging-core'

export const NDJSON_CONTENT_TYPE = 'application/x-ndjson'

/**
 * Reads a progressive precomputed response up to its initial flags and returns them. The rest of the stream keeps
 * being read; `progressiveLoad.done` settles with the full configuration, or `partial` if the stream ends without
 * its end record. Throws when the stream ends before the initial flags, so the caller can fall back to its cache.
 */
export async function readProgressivePrecomputed(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  build: (envelope: unknown) => FlagsConfiguration
): Promise<FlagsConfiguration> {
  const events = readPrecomputedNdjson(bodyChunks(body, signal))
  let header: Record<string, unknown> = {}
  let initial: PrecomputedFlagsBatch | undefined
  for (;;) {
    const next = await events.next()
    if (next.done) throw new Error('Flag configuration stream ended before the initial flags')
    const event = next.value
    if (event.type === 'header') header = event.header
    else if (event.type === 'flags') initial = event.flags
    else if (event.type === 'initial_flags_complete') break
  }
  const envelope = (batch: PrecomputedFlagsBatch) => ({ data: { attributes: { ...header, ...batch } } })
  const config = build(envelope(initial ?? { flags: {}, flagEvaluationErrors: {} }))
  if (!config.precomputed) {
    await events.return(undefined)
    return config
  }

  const done = (async (): Promise<ProgressiveLoadResult> => {
    try {
      let full: PrecomputedFlagsBatch | undefined
      for (;;) {
        const next = await events.next()
        if (next.done) return { outcome: 'partial' }
        if (next.value.type === 'flags') full = next.value.flags
        else if (next.value.type === 'all_flags_complete') {
          const complete = build(envelope(full ?? { flags: {}, flagEvaluationErrors: {} }))
          return complete.precomputed ? { outcome: 'complete', config: complete } : { outcome: 'partial' }
        }
      }
    } catch {
      return { outcome: 'partial' }
    }
  })()
  return {
    ...config,
    precomputed: { ...config.precomputed, progressive: { state: 'pending' } },
    progressiveLoad: { done },
  }
}
