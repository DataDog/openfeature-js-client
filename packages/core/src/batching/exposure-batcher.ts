import type { EvaluationContext } from '@openfeature/core'
import { LRUCache } from '../cache/lru-cache'
import { createExposureEvent } from '../configuration/exposureEvent'
import type { ExposureEventWithTimestamp } from '../configuration/exposureEvent.types'
import type { ExposureCandidate } from '../evaluation/evaluate-flags'
import { featuresWithPrefix, METADATA_EXPOSURE_FEATURE_PREFIX } from '../evaluation/split-features'
import type { TimeStamp } from '../time'
import { snapshotContext } from './context'
import {
  type BatcherOptions,
  type BatcherStats,
  type BatchLimits,
  batcherOf,
  type EventBatcher,
  type FlushOptions,
  type FlushReport,
  RequestDrivenBatcher,
} from './request-driven-batcher'

export interface ExposureBatcherOptions extends BatcherOptions<ExposureEventWithTimestamp> {
  /** Distinct (flag, targeting key) pairs remembered. Default 1000. 0 turns deduplication off. */
  deduplicationSize?: number
}

const EXPOSURE_DEFAULTS: Required<BatchLimits> = {
  maxPending: 100,
  maxBatchSize: 100,
  flushAtSize: 50,
  flushAtAgeMs: 10_000,
}
const DEFAULT_DEDUPLICATION_SIZE = 1000

type ExposureEntry = {
  event: ExposureEventWithTimestamp
  deduplicationKey: string
  deduplicationValue: string
}

/**
 * Buffers exposure events for runtimes that requests drive, such as edge workers. It has no timers.
 * A repeat of the same assignment for the same flag and targeting key is skipped, as in the other Datadog SDKs.
 */
export class ExposureBatcher implements EventBatcher {
  private readonly batcher: RequestDrivenBatcher<ExposureEntry, ExposureEventWithTimestamp>
  private readonly deduplication: LRUCache
  private sequence = 0

  constructor(options: ExposureBatcherOptions) {
    const deduplicationSize = options?.deduplicationSize ?? DEFAULT_DEDUPLICATION_SIZE
    if (!Number.isInteger(deduplicationSize) || deduplicationSize < 0) {
      throw new TypeError('Batcher option deduplicationSize must be an integer of at least 0')
    }
    this.deduplication = new LRUCache(deduplicationSize)
    this.batcher = new RequestDrivenBatcher(
      {
        toEvent: (entry) => entry.event,
        onSendFailed: (entries) => this.forget(entries),
      },
      options,
      EXPOSURE_DEFAULTS
    )
    batcherOf.set(this, this.batcher as RequestDrivenBatcher<unknown, unknown>)
  }

  get pending(): number {
    return this.batcher.pending
  }

  /** Queues the exposures of each result. Pass the results that the caller used. Never throws. */
  add(context: EvaluationContext, results: Iterable<{ readonly exposures: readonly ExposureCandidate[] }>): void {
    let subject: EvaluationContext
    try {
      subject = snapshotContext(context)
    } catch {
      this.batcher.count('invalid')
      return
    }
    const timestamp = this.batcher.now() as TimeStamp
    try {
      for (const result of results) {
        for (const candidate of result.exposures) {
          this.addCandidate(subject, candidate, timestamp)
        }
      }
    } catch {
      // A results iterable that throws must not break the request.
      this.batcher.count('invalid')
    }
  }

  isDue(): boolean {
    return this.batcher.isDue()
  }

  flush(options?: FlushOptions): Promise<FlushReport> {
    return this.batcher.flush(options)
  }

  stats(): BatcherStats {
    return this.batcher.stats()
  }

  private addCandidate(subject: EvaluationContext, candidate: ExposureCandidate, timestamp: TimeStamp): void {
    try {
      const event = createExposureEvent(subject, candidate)
      if (event === undefined) return
      // Same key and value as the other Datadog SDKs: attributes are not part of either.
      const deduplicationKey = JSON.stringify([event.flag.key, event.subject.id])
      const deduplicationValue = JSON.stringify([event.allocation.key, event.variant.key, event.serial_id ?? null])
      if (this.deduplication.get(deduplicationKey) === deduplicationValue) {
        this.batcher.count('deduplicated')
        return
      }
      const features = featuresWithPrefix(candidate.flagMetadata, METADATA_EXPOSURE_FEATURE_PREFIX)
      const entry: ExposureEntry = {
        event: { ...event, ...(features && { features }), timestamp },
        deduplicationKey,
        deduplicationValue,
      }
      const outcome = this.batcher.upsert(String(this.sequence++), () => entry)
      // A dropped exposure is not remembered, so that a later request can queue it.
      if (outcome === 'queued') this.deduplication.set(deduplicationKey, deduplicationValue)
    } catch {
      this.batcher.count('invalid')
    }
  }

  // The next request of the subject queues the exposure again. A duplicate does less harm than a lost exposure.
  private forget(entries: readonly ExposureEntry[]): void {
    for (const { deduplicationKey, deduplicationValue } of entries) {
      if (this.deduplication.peek(deduplicationKey) === deduplicationValue) {
        this.deduplication.delete(deduplicationKey)
      }
    }
  }
}
