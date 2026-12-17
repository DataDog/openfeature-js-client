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
const MAX_TIMEOUT_MS = 2_147_483_647

/** The abort reason of a load that a newer load replaced; its stream is not a cut stream. */
export const REPLACED_LOAD = new DOMException('Flag configuration load superseded', 'AbortError')

/** An integer from 1 to 2147483647, as for #539; anything else warns and uses the default. */
export function resolveStreamIdleTimeoutMs(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_STREAM_IDLE_TIMEOUT_MS
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_TIMEOUT_MS) return value
  display.warn(
    `startupOptions.streamIdleTimeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}. Using ${DEFAULT_STREAM_IDLE_TIMEOUT_MS}.`
  )
  return DEFAULT_STREAM_IDLE_TIMEOUT_MS
}

/** The configurations of one progressive `/client` request. */
export interface ProgressiveRulesFetch {
  /**
   * The configuration to be ready with: the initial flags for `initialFlagsLoaded`, otherwise the full configuration.
   * A stream cut after the initial flags still resolves, with the initial flags. Rejects when no flags arrived.
   */
  ready: Promise<FlagsConfiguration>
  /** The `providerReadyWhen` the load was made with. */
  providerReadyWhen: ProviderReadyWhen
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
    providerReadyWhen: 'allFlagsLoaded',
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
  return {
    ready,
    providerReadyWhen: options.providerReadyWhen,
    full,
    outcome: tracker.promise,
    cancel: () => undefined,
  }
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
    const idleGuard = createIdleGuard(options.streamIdleTimeoutMs, idle)
    for await (const event of readRulesFrames(idleGuard.watch(bodyChunks(body, idle.signal)))) {
      if (event.type === 'flags') {
        frame = event.flags
      } else if (event.type === 'initial_flags_complete' && frame) {
        initial = stamped(configurationFromRulesFrame(frame, 'pending'), options.fetchedAt)
        idleGuard.arm()
        if (options.providerReadyWhen === 'initialFlagsLoaded') {
          resolveReady(initial)
          // Frames that arrived in the same chunk would otherwise decode before the app sees READY.
          await nextMacrotask()
        }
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
  if (initial?.rules && options.signal?.reason === REPLACED_LOAD) {
    tracker.settle('superseded')
    resolveReady(initial)
    return undefined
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

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof setImmediate === 'function') {
      setImmediate(resolve)
    } else if (typeof MessageChannel === 'function') {
      const { port1, port2 } = new MessageChannel()
      port1.onmessage = () => {
        port1.close()
        resolve()
      }
      port2.postMessage(undefined)
    } else {
      setTimeout(resolve, 0)
    }
  })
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

/**
 * The idle timeout applies only after the initial flags. Before them a stall is the provider's init timeout to handle,
 * and reading continues. Aborting the body read ends the stream early, which the reader reports as a cut stream.
 */
function createIdleGuard(timeoutMs: number, controller: AbortController) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let armed = false
  const restart = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(new Error('Configuration stream was idle')), timeoutMs)
  }
  return {
    arm() {
      armed = true
      restart()
    },
    async *watch(chunks: AsyncGenerator<Uint8Array>): AsyncGenerator<Uint8Array> {
      try {
        for await (const chunk of chunks) {
          if (armed) restart()
          yield chunk
        }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
