import { addTelemetryDebug, display } from '@datadog/browser-core'
import {
  bodyChunks,
  type FlagsConfiguration,
  type PrecomputedFlagsBatch,
  type ProgressiveLoadResult,
  ProgressiveProtocolError,
  readPrecomputedNdjson,
} from '@datadog/flagging-core'

let warnedProtocolViolation = false

const streamActivity = new WeakMap<AbortSignal, () => void>()

/** @internal Calls `onChunk` for each chunk read from the stream of the request that uses `signal`. */
export function onStreamActivity(signal: AbortSignal, onChunk: () => void): void {
  streamActivity.set(signal, onChunk)
}

/** @internal Resets the once-per-page warning, for tests. */
export function resetProgressiveStreamWarnings(): void {
  warnedProtocolViolation = false
}

function warnProtocolViolation(error: unknown): void {
  if (!(error instanceof ProgressiveProtocolError) || warnedProtocolViolation) return
  warnedProtocolViolation = true
  display.warn(`The flag configuration stream broke the protocol (${error.message}). Flags already loaded stay in use.`)
}

const INITIAL_FLAGS_IGNORED_REASONS: ReadonlySet<string> = new Set([
  'invalid_initial_flags',
  'malformed_selection',
  'too_many_values',
  'invalid_key_pattern',
  'invalid_tag',
  'tag_load_failed',
])

// The server sends the flag selection header when it ignores the initial list, and then answers with one plain response.
// A proxy can set or reflect this header, so only a known reason is reported as received.
export function initialIgnored(response: Response): void {
  const value = response.headers?.get('DD-Flag-Selection-Ignored')
  if (!value) return
  const reason = value.length <= 32 && INITIAL_FLAGS_IGNORED_REASONS.has(value) ? value : 'unknown'
  display.error(
    `initialFlags was ignored by the server (${reason}). Loaded the full flag configuration in one response.`
  )
  addTelemetryDebug('Initial flags ignored', { reason })
}

async function* textChunks(text: string): AsyncGenerator<Uint8Array> {
  yield new TextEncoder().encode(text)
}

/**
 * Aborts `signal` of the returned handle when the caller aborts, or when no chunk passes through `watch` for
 * `idleTimeoutMs` after `start()`, which counts from the call and restarts on every chunk. `cleanup()` ends the watch.
 */
export function createIdleTimeout(callerSignal: AbortSignal | undefined, idleTimeoutMs: number) {
  const stop = new AbortController()
  const abortOnCaller = () => stop.abort(callerSignal?.reason)
  if (callerSignal?.aborted) abortOnCaller()
  else callerSignal?.addEventListener('abort', abortOnCaller, { once: true })

  let timer: ReturnType<typeof setTimeout> | undefined
  let watching = false
  const disarm = () => {
    clearTimeout(timer)
    timer = undefined
  }
  const arm = () => {
    disarm()
    timer = setTimeout(() => {
      stop.abort(new Error('Configuration stream was idle'))
    }, idleTimeoutMs)
  }
  stop.signal.addEventListener('abort', disarm, { once: true })
  return {
    signal: stop.signal,
    start() {
      watching = true
      arm()
    },
    cleanup() {
      disarm()
      callerSignal?.removeEventListener('abort', abortOnCaller)
    },
    async *watch(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
      for await (const chunk of chunks) {
        if (watching) arm()
        yield chunk
      }
    },
  }
}

/**
 * Reads a progressive precomputed response up to its initial flags and returns them. The rest of the stream keeps
 * being read; `progressiveLoad.done` settles with the full configuration, or `partial` if the stream ends without
 * its end record, breaks the protocol or stays silent for `idleTimeoutMs`. Throws when the stream ends or breaks
 * before the initial flags, so the caller can fall back to its cache. There is no idle timer before the initial flags:
 * it starts when they arrive.
 */
export async function readProgressivePrecomputed(
  source: ReadableStream<Uint8Array> | string,
  signal: AbortSignal | undefined,
  build: (envelope: unknown, reportSelection?: boolean) => FlagsConfiguration,
  idleTimeoutMs: number
): Promise<FlagsConfiguration> {
  const idle = createIdleTimeout(signal, idleTimeoutMs)
  const { cleanup } = idle
  const chunks = typeof source === 'string' ? textChunks(source) : bodyChunks(source, idle.signal)
  const reportChunk = signal && streamActivity.get(signal)
  const events = readPrecomputedNdjson(
    reportChunk
      ? (async function* () {
          for await (const chunk of idle.watch(chunks)) {
            reportChunk()
            yield chunk
          }
        })()
      : idle.watch(chunks)
  )

  let header: Record<string, unknown> = {}
  let initial: PrecomputedFlagsBatch | undefined
  let config: FlagsConfiguration
  const envelope = (batch: PrecomputedFlagsBatch) => ({ data: { attributes: { ...header, ...batch } } })
  try {
    for (;;) {
      const next = await events.next()
      if (next.done) throw new Error('Flag configuration stream ended before the initial flags')
      const event = next.value
      if (event.type === 'header') header = event.header
      else if (event.type === 'flags') initial = event.flags
      else if (event.type === 'initial_flags_complete') break
    }
    if (typeof source !== 'string') idle.start()
    config = build(envelope(initial ?? { flags: {}, flagEvaluationErrors: {} }))
  } catch (error) {
    cleanup()
    warnProtocolViolation(error)
    await events.return(undefined).catch(() => undefined)
    throw error
  }
  if (!config.precomputed) {
    cleanup()
    await events.return(undefined).catch(() => undefined)
    return config
  }

  let start!: () => void
  const started = new Promise<void>((resolve) => (start = resolve))
  if (idle.signal.aborted) start()
  else idle.signal.addEventListener('abort', start, { once: true })

  const done = (async (): Promise<ProgressiveLoadResult> => {
    try {
      // Parsing the buffered rest of the body is synchronous, so it waits until the consumer has installed the initial
      // flags (`start()`), and then one more macrotask so READY handlers and the initialize() caller run first.
      await started
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      if (typeof source !== 'string') idle.start()
      let full: PrecomputedFlagsBatch | undefined
      for (;;) {
        const next = await events.next()
        if (next.done) return { outcome: 'partial' }
        if (next.value.type === 'flags') full = next.value.flags
        else if (next.value.type === 'all_flags_complete') {
          const complete = build(envelope(full ?? { flags: {}, flagEvaluationErrors: {} }), false)
          return complete.precomputed ? { outcome: 'complete', config: complete } : { outcome: 'partial' }
        }
      }
    } catch (error) {
      warnProtocolViolation(error)
      return { outcome: 'partial' }
    } finally {
      cleanup()
      await events.return(undefined).catch(() => undefined)
    }
  })()
  return {
    ...config,
    precomputed: { ...config.precomputed, progressive: { state: 'pending' } },
    progressiveLoad: { done, start },
  }
}
