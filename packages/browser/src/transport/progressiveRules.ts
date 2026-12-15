import { display } from '@datadog/browser-core'
import type { FlagsConfiguration, ProviderReadyWhen } from '@datadog/flagging-core'
import {
  type AllFlagsLoadedOutcome,
  bodyChunks,
  configurationFromRulesFrame,
  createAllFlagsLoadedTracker,
  markPartialRulesResponse,
  ProgressiveProtocolError,
  readRulesFrames,
} from '@datadog/flagging-core/rules-based'
import type { TimeStamp } from '@datadog/js-core/time'
import type { DebugLogger } from '../debug'

export const RULES_STREAM_CONTENT_TYPE = 'application/vnd.datadog.ufc-stream+protobuf'
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 10000

/** The configurations of one progressive `/client` request. */
export interface ProgressiveRulesFetch {
  /**
   * The configuration to be ready with: the initial flags for `initialFlagsLoaded`, otherwise the full configuration.
   * A stream cut after the initial flags still resolves, with the initial flags. Rejects when no flags arrived.
   */
  ready: Promise<FlagsConfiguration>
  /** The full configuration, or undefined when the stream did not complete. Never rejects. */
  full: Promise<FlagsConfiguration | undefined>
  /** How the load ended; `cached` and `superseded` are decided by the provider. Never rejects. */
  outcome: Promise<AllFlagsLoadedOutcome>
  /** Aborts the request and the body read. The provider calls it when a newer load replaces this one. */
  cancel(): void
}

interface ReadOptions {
  providerReadyWhen: ProviderReadyWhen
  fetchedAt: TimeStamp
  streamIdleTimeoutMs: number
  signal?: AbortSignal
  debug: DebugLogger
}

export function plainRulesFetch(configuration: FlagsConfiguration): ProgressiveRulesFetch {
  return {
    ready: Promise.resolve(configuration),
    full: Promise.resolve(configuration),
    outcome: Promise.resolve('complete'),
    cancel: () => undefined,
  }
}

export function readProgressiveRules(body: ReadableStream<Uint8Array>, options: ReadOptions): ProgressiveRulesFetch {
  const tracker = createAllFlagsLoadedTracker()
  let resolveReady!: (configuration: FlagsConfiguration) => void
  let rejectReady!: (error: unknown) => void
  const ready = new Promise<FlagsConfiguration>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const full = new Promise<FlagsConfiguration | undefined>((resolve) => {
    void run(body, options, tracker, resolveReady, rejectReady).then(resolve)
  })
  // The caller may await only `full`; a rejection of `ready` is then still reported through `outcome`.
  ready.catch(() => undefined)
  return { ready, full, outcome: tracker.promise, cancel: () => undefined }
}

async function run(
  body: ReadableStream<Uint8Array>,
  options: ReadOptions,
  tracker: ReturnType<typeof createAllFlagsLoadedTracker>,
  resolveReady: (configuration: FlagsConfiguration) => void,
  rejectReady: (error: unknown) => void
): Promise<FlagsConfiguration | undefined> {
  const idle = new AbortController()
  const abortOnCallerSignal = () => idle.abort(options.signal?.reason)
  if (options.signal?.aborted) abortOnCallerSignal()
  options.signal?.addEventListener('abort', abortOnCallerSignal, { once: true })

  let frame: Parameters<typeof configurationFromRulesFrame>[0] | undefined
  let initial: FlagsConfiguration | undefined
  let full: FlagsConfiguration | undefined
  let streamError: unknown
  try {
    for await (const event of readRulesFrames(withIdleTimeout(bodyChunks(body, idle.signal), options, idle))) {
      if (event.type === 'flags') {
        frame = event.flags
      } else if (event.type === 'initial_flags_complete' && frame) {
        initial = stamped(configurationFromRulesFrame(frame, 'pending'), options.fetchedAt)
        if (options.providerReadyWhen === 'initialFlagsLoaded') resolveReady(initial)
      } else if (event.type === 'all_flags_complete' && frame) {
        full = stamped(configurationFromRulesFrame(frame), options.fetchedAt)
      }
    }
  } catch (error) {
    streamError = error
    if (error instanceof ProgressiveProtocolError) warnProtocolErrorOnce(error)
  } finally {
    options.signal?.removeEventListener('abort', abortOnCallerSignal)
  }

  if (full) {
    tracker.settle('complete')
    resolveReady(full)
    return full
  }
  if (initial?.rules) {
    markPartialRulesResponse(initial.rules.response, 'cut')
    options.debug.event('configuration.stream_cut', () => ({
      error: streamError,
      idleAborted: idle.signal.aborted && !options.signal?.aborted,
      action: 'keep_initial_flags',
    }))
    tracker.settle('partial')
    resolveReady(initial)
    return undefined
  }
  options.debug.event('configuration.stream_failed', () => ({ error: streamError, action: 'reject_response' }))
  tracker.settle('failed')
  rejectReady(streamError ?? options.signal?.reason ?? new Error('Configuration stream ended before the initial flags'))
  return undefined
}

let warnedProtocolError = false
function warnProtocolErrorOnce(error: Error) {
  if (warnedProtocolError) return
  warnedProtocolError = true
  display.warn(`The flag configuration stream broke the protocol and was treated as cut (${error.message}).`)
}

function stamped(configuration: FlagsConfiguration, fetchedAt: TimeStamp): FlagsConfiguration {
  if (configuration.rules) configuration.rules.fetchedAt = fetchedAt
  return configuration
}

/** Aborting the body read ends the stream early, which the reader reports as a cut stream. */
async function* withIdleTimeout(
  chunks: AsyncGenerator<Uint8Array>,
  options: ReadOptions,
  controller: AbortController
): AsyncGenerator<Uint8Array> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(new Error('Configuration stream was idle')), options.streamIdleTimeoutMs)
  }
  arm()
  try {
    for await (const chunk of chunks) {
      arm()
      yield chunk
    }
  } finally {
    clearTimeout(timer)
  }
}
