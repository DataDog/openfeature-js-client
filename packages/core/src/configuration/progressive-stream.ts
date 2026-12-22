/**
 * One step of a progressive configuration stream. `all_flags_complete` is emitted only when the stream's end record
 * arrived, so a stream that stops early is recognisable as one that never yields it.
 * @internal
 */
export type ProgressiveEvent<Header, Flags> =
  | { type: 'header'; header: Header }
  | { type: 'flags'; flags: Flags }
  | { type: 'initial_flags_complete' }
  | { type: 'all_flags_complete' }

/**
 * A stream that broke the wire protocol's order (a repeated header or marker, an end record before the initial
 * flags, a repeated or out-of-order frame). Flags applied before it stay; the consumer treats it as a cut.
 * @internal
 */
export class ProgressiveProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProgressiveProtocolError'
  }
}

/**
 * Yields the body as chunks. The stream is cancelled when the consumer stops reading and when `signal` aborts, which
 * also ends a read that is waiting on a stalled connection.
 * @internal
 */
export async function* bodyChunks(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  const cancel = () => reader.cancel().catch(() => undefined)
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      // A cancelled read resolves as done; report the abort so it is not mistaken for the end of the body.
      if (signal?.aborted) throw signal.reason
      if (done) return
      if (value && value.length > 0) yield value
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
  }
}
