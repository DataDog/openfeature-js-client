/**
 * One step of a progressive configuration stream. `complete` is emitted only when the stream's end record arrived,
 * so a stream that stops early is recognisable as one that never yields it.
 */
export type ProgressiveEvent<Header, Flags> =
  | { type: 'header'; header: Header }
  | { type: 'flags'; flags: Flags }
  | { type: 'initial_flags_complete' }
  | { type: 'complete' }

/** Yields the body as chunks and cancels the underlying stream when the consumer stops reading early. */
export async function* bodyChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      if (value && value.length > 0) yield value
    }
  } finally {
    reader.cancel().catch(() => undefined)
  }
}
