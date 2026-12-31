import type { EvaluationContext, EvaluationDetails, FlagMetadata, FlagValue } from '@openfeature/core'
import { captureEvaluationContext } from '../configuration/evaluation-privacy'
import {
  type AggregatedEvaluation,
  type CapturedEvaluationContext,
  evaluationBucketIdentity,
  evaluationBucketKey,
  type FlagEvaluationBucket,
  mergeEvaluation,
  newEvaluationBucket,
  observesFullEvaluationData,
} from '../configuration/flag-evaluation-aggregation'
import { createFlagEvaluationEvent } from '../configuration/flagEvaluationEvent'
import type { FlagEvaluationEvent } from '../configuration/flagEvaluationEvent.types'
import type { DependencyEvaluation } from '../evaluation/evaluation'
import { withoutAssignmentToken } from './context'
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

/** The fields of a result that the evaluation count reads. */
export type CountedEvaluation = Pick<EvaluationDetails<FlagValue>, 'flagKey' | 'variant' | 'reason' | 'errorCode'> & {
  flagMetadata?: Readonly<FlagMetadata>
}

export type FlagEvaluationBatcherOptions = BatcherOptions<FlagEvaluationEvent>

const EVALUATION_DEFAULTS: Required<BatchLimits> = {
  maxPending: 200,
  maxBatchSize: 200,
  flushAtSize: 100,
  flushAtAgeMs: 10_000,
}

/**
 * Counts flag evaluations for runtimes that requests drive, such as edge workers. It has no timers.
 * Buckets have the same identity as in FlagEvaluationAggregator, so the events are the same.
 */
export class FlagEvaluationBatcher implements EventBatcher {
  private readonly batcher: RequestDrivenBatcher<FlagEvaluationBucket, FlagEvaluationEvent>

  constructor(options: FlagEvaluationBatcherOptions) {
    this.batcher = new RequestDrivenBatcher(
      { toEvent: (bucket, flushTimestamp) => createFlagEvaluationEvent(bucket, flushTimestamp) },
      options,
      EVALUATION_DEFAULTS
    )
    batcherOf.set(this, this.batcher as RequestDrivenBatcher<unknown, unknown>)
  }

  get pending(): number {
    return this.batcher.pending
  }

  /** Counts each result, after its prerequisites. Never throws. */
  add(
    context: EvaluationContext,
    results: Iterable<CountedEvaluation & { readonly dependencyEvaluations?: readonly DependencyEvaluation[] }>
  ): void {
    if (typeof context !== 'object' || context === null || Array.isArray(context)) {
      this.batcher.count('invalid')
      return
    }
    let capture: (observeFullData: boolean) => CapturedEvaluationContext
    try {
      capture = contextCapture(withoutAssignmentToken(context))
    } catch {
      this.batcher.count('invalid')
      return
    }
    try {
      for (const result of results) {
        for (const { flagKey, details } of result.dependencyEvaluations ?? []) {
          this.count({ ...details, flagKey }, capture)
        }
        this.count(result, capture)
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

  private count(details: AggregatedEvaluation, capture: (observeFullData: boolean) => CapturedEvaluationContext) {
    try {
      const observeFullData = observesFullEvaluationData(details)
      const identity = evaluationBucketIdentity(details, capture(observeFullData))
      this.batcher.upsert(
        evaluationBucketKey(identity, observeFullData),
        () => newEvaluationBucket(identity, details),
        (bucket) => mergeEvaluation(bucket, details)
      )
    } catch {
      this.batcher.count('invalid')
    }
  }
}

// Captures the context once per consent mode, so a call hashes the targeting key once, not once per flag.
function contextCapture(context: EvaluationContext): (observeFullData: boolean) => CapturedEvaluationContext {
  const captured = new Map<boolean, CapturedEvaluationContext>()
  return (observeFullData) => {
    let result = captured.get(observeFullData)
    if (result === undefined) {
      result = captureEvaluationContext(context, observeFullData)
      captured.set(observeFullData, result)
    }
    return result
  }
}
