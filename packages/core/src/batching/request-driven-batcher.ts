import type { TimeStamp } from '../time'

/** Starts one delivery. Resolve when the intake accepts the batch. Reject or throw when it fails. */
export type SendBatch<TEvent> = (events: TEvent[]) => PromiseLike<unknown> | void

export interface BatchLimits {
  /** Most entries held. When the buffer is full, a new entry is dropped and counted. */
  maxPending?: number
  /** Most events in one send. */
  maxBatchSize?: number
  /** The batcher is due when this many entries are pending. */
  flushAtSize?: number
  /** The batcher is due when its oldest pending entry is this old. Checked only when a request calls in. */
  flushAtAgeMs?: number
}

export interface BatcherOptions<TEvent> extends BatchLimits {
  /** Delivers one batch. The batcher does no HTTP itself. */
  send: SendBatch<TEvent>
  /** Called once per failed send. An error that it throws is ignored. */
  onSendError?: (error: unknown, events: readonly TEvent[]) => void
  /** Epoch milliseconds. Default: Date.now. */
  now?: () => number
}

export interface FlushOptions {
  /** Most sends that this call can start. Default 1. 0 starts none. */
  maxSends?: number
  /** Start sends only when a threshold is passed. Default false. */
  onlyIfDue?: boolean
}

/** The result of the sends that one flush started. */
export interface FlushReport {
  /** Sends started by this call. */
  sends: number
  /** Events given to those sends. */
  events: number
  /** Entries still pending when the sends started, because of the send limit. */
  remaining: number
  failedSends: number
  failedEvents: number
}

/** Counters since construction. They are lost when the runtime ends the isolate. */
export interface BatcherStats {
  pending: number
  /** Entries added to the buffer. */
  queued: number
  /** Evaluations added to a pending bucket. */
  merged: number
  /** Exposures skipped as repeats. */
  deduplicated: number
  /** Entries refused because the buffer was full. */
  dropped: number
  /** Inputs that could not be captured, for example a context that does not serialize. */
  invalid: number
  sends: number
  sentEvents: number
  failedSends: number
  failedEvents: number
}

/** The public surface of the exposure and evaluation batchers. */
export interface EventBatcher {
  readonly pending: number
  isDue(): boolean
  /** Starts the sends before it returns. The promise resolves when they settle, and never rejects. */
  flush(options?: FlushOptions): Promise<FlushReport>
  stats(): BatcherStats
}

/** @internal The part of a batcher that is specific to one kind of event. */
export interface BatchChannel<TEntry, TEvent> {
  toEvent(entry: TEntry, flushTimestamp: TimeStamp): TEvent
  /** Called with the entries of a failed send. */
  onSendFailed?(entries: readonly TEntry[]): void
}

/** @internal */
export type UpsertOutcome = 'queued' | 'merged' | 'dropped'

type PendingEntry<TEntry> = { entry: TEntry; queuedAt: number }

const EMPTY_REPORT: FlushReport = { sends: 0, events: 0, remaining: 0, failedSends: 0, failedEvents: 0 }

/**
 * @internal A buffer that requests drive. It has no timers: thresholds are checked only when a request calls
 * isDue() or flush(). Every method is synchronous, except the deliveries that flush starts.
 */
export class RequestDrivenBatcher<TEntry, TEvent> {
  private readonly buffer = new Map<string, PendingEntry<TEntry>>()
  private readonly limits: Required<BatchLimits>
  private readonly send: SendBatch<TEvent>
  private readonly onSendError?: (error: unknown, events: readonly TEvent[]) => void
  private readonly counters: Omit<BatcherStats, 'pending'> = {
    queued: 0,
    merged: 0,
    deduplicated: 0,
    dropped: 0,
    invalid: 0,
    sends: 0,
    sentEvents: 0,
    failedSends: 0,
    failedEvents: 0,
  }
  readonly now: () => number

  constructor(
    private readonly channel: BatchChannel<TEntry, TEvent>,
    options: BatcherOptions<TEvent>,
    defaults: Required<BatchLimits>
  ) {
    if (typeof options?.send !== 'function') throw new TypeError('Batcher option send must be a function')
    if (options.onSendError !== undefined && typeof options.onSendError !== 'function') {
      throw new TypeError('Batcher option onSendError must be a function')
    }
    if (options.now !== undefined && typeof options.now !== 'function') {
      throw new TypeError('Batcher option now must be a function')
    }
    this.limits = {
      maxPending: integerOption(options, 'maxPending', defaults.maxPending, 1),
      maxBatchSize: integerOption(options, 'maxBatchSize', defaults.maxBatchSize, 1),
      flushAtSize: integerOption(options, 'flushAtSize', defaults.flushAtSize, 1),
      flushAtAgeMs: integerOption(options, 'flushAtAgeMs', defaults.flushAtAgeMs, 0),
    }
    this.send = options.send
    this.onSendError = options.onSendError
    this.now = options.now ?? Date.now
  }

  get pending(): number {
    return this.buffer.size
  }

  /** Adds a new entry under key, or merges into the pending entry with that key. */
  upsert(key: string, create: () => TEntry, merge?: (pending: TEntry) => void): UpsertOutcome {
    const pending = this.buffer.get(key)
    if (pending !== undefined) {
      merge?.(pending.entry)
      this.counters.merged++
      return 'merged'
    }
    if (this.buffer.size >= this.limits.maxPending) {
      this.counters.dropped++
      return 'dropped'
    }
    this.buffer.set(key, { entry: create(), queuedAt: this.now() })
    this.counters.queued++
    return 'queued'
  }

  count(counter: 'deduplicated' | 'invalid'): void {
    this.counters[counter]++
  }

  isDue(): boolean {
    if (this.buffer.size === 0) return false
    if (this.buffer.size >= this.limits.flushAtSize) return true
    const oldest = this.buffer.values().next().value as PendingEntry<TEntry>
    return this.now() - oldest.queuedAt >= this.limits.flushAtAgeMs
  }

  /**
   * Takes up to maxSends batches, oldest first, and starts their sends before it returns.
   * The batches leave the buffer at once, so a concurrent flush cannot send them again.
   */
  startFlush(options: FlushOptions = {}): { sends: number; done: Promise<FlushReport> } {
    const maxSends = sendLimit(options.maxSends)
    if (maxSends === 0 || this.buffer.size === 0 || (options.onlyIfDue === true && !this.isDue())) {
      return { sends: 0, done: Promise.resolve({ ...EMPTY_REPORT, remaining: this.buffer.size }) }
    }

    const deliveries: Promise<{ failed: boolean; events: number }>[] = []
    let events = 0
    while (deliveries.length < maxSends && this.buffer.size > 0) {
      const entries = this.takeBatch()
      const batch = this.toEvents(entries)
      events += batch.length
      this.counters.sends++
      this.counters.sentEvents += batch.length
      deliveries.push(this.deliver(entries, batch))
    }
    const remaining = this.buffer.size
    const sends = deliveries.length
    const done = Promise.all(deliveries).then((outcomes) => {
      const failed = outcomes.filter((outcome) => outcome.failed)
      return {
        sends,
        events,
        remaining,
        failedSends: failed.length,
        failedEvents: failed.reduce((total, outcome) => total + outcome.events, 0),
      }
    })
    return { sends, done }
  }

  flush(options?: FlushOptions): Promise<FlushReport> {
    return this.startFlush(options).done
  }

  stats(): BatcherStats {
    return { pending: this.buffer.size, ...this.counters }
  }

  private takeBatch(): TEntry[] {
    const entries: TEntry[] = []
    for (const [key, pending] of this.buffer) {
      if (entries.length >= this.limits.maxBatchSize) break
      entries.push(pending.entry)
      this.buffer.delete(key)
    }
    return entries
  }

  private toEvents(entries: readonly TEntry[]): TEvent[] {
    const flushTimestamp = this.now() as TimeStamp
    const events: TEvent[] = []
    for (const entry of entries) {
      try {
        events.push(this.channel.toEvent(entry, flushTimestamp))
      } catch {
        this.counters.invalid++
      }
    }
    return events
  }

  private deliver(entries: readonly TEntry[], events: TEvent[]): Promise<{ failed: boolean; events: number }> {
    let started: unknown
    try {
      started = this.send(events)
    } catch (error) {
      return Promise.resolve(this.fail(error, entries, events))
    }
    return Promise.resolve(started).then(
      () => ({ failed: false, events: events.length }),
      (error: unknown) => this.fail(error, entries, events)
    )
  }

  private fail(error: unknown, entries: readonly TEntry[], events: readonly TEvent[]) {
    this.counters.failedSends++
    this.counters.failedEvents += events.length
    try {
      this.channel.onSendFailed?.(entries)
    } catch {
      // A failure in the channel must not reject the flush.
    }
    try {
      this.onSendError?.(error, events)
    } catch {
      // The caller's handler must not reject the flush.
    }
    return { failed: true, events: events.length }
  }
}

/** @internal Lets flushAll reach the batcher behind a public channel. */
export const batcherOf = new WeakMap<EventBatcher, RequestDrivenBatcher<unknown, unknown>>()

/**
 * Spends one send budget across batchers, in array order. A batcher that needs fewer sends leaves the rest
 * to the next one. Put exposures first: experiments need them more than evaluation counts.
 */
export function flushAll(batchers: readonly EventBatcher[], options: FlushOptions = {}): Promise<FlushReport> {
  let budget = sendLimit(options.maxSends)
  const reports: Promise<FlushReport>[] = []
  for (const batcher of batchers) {
    const inner = batcherOf.get(batcher)
    if (inner === undefined) continue
    const { sends, done } = inner.startFlush({ maxSends: budget, onlyIfDue: options.onlyIfDue })
    budget -= sends
    reports.push(done)
  }
  return Promise.all(reports).then((all) =>
    all.reduce(
      (total, report) => ({
        sends: total.sends + report.sends,
        events: total.events + report.events,
        remaining: total.remaining + report.remaining,
        failedSends: total.failedSends + report.failedSends,
        failedEvents: total.failedEvents + report.failedEvents,
      }),
      EMPTY_REPORT
    )
  )
}

function sendLimit(value: unknown): number {
  if (value === undefined) return 1
  return typeof value === 'number' && value > 0 ? Math.floor(value) : 0
}

function integerOption(options: BatchLimits, name: keyof BatchLimits, fallback: number, minimum: number): number {
  const value = options[name]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum) {
    throw new TypeError(`Batcher option ${name} must be an integer of at least ${minimum}`)
  }
  return value
}
