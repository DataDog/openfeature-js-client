/**
 * One step of a progressive configuration stream. `all_flags_complete` is emitted only when the stream's end record
 * arrived, so a stream that stops early is recognisable as one that never yields it.
 */
export type ProgressiveEvent<Header, Flags> =
  | { type: 'header'; header: Header }
  | { type: 'flags'; flags: Flags }
  | { type: 'initial_flags_complete' }
  | { type: 'all_flags_complete' }

/**
 * Yields the body as chunks. The stream is cancelled when the consumer stops reading and when `signal` aborts, which
 * also ends a read that is waiting on a stalled connection.
 */
export async function* bodyChunks(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  const cancel = () => reader.cancel().catch(() => undefined)
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      if (value && value.length > 0) yield value
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
  }
}
