import type { EvaluationContext, EvaluationDetails, FlagValue } from '@openfeature/core'
import { timeStampNow } from '../time'
import { captureEvaluationContext } from './evaluation-privacy'
import {
  evaluationBucketIdentity,
  evaluationBucketKey,
  type FlagEvaluationBucket,
  mergeEvaluation,
  newEvaluationBucket,
  observesFullEvaluationData,
} from './flag-evaluation-aggregation'
import { createFlagEvaluationEvent } from './flagEvaluationEvent'
import type { FlagEvaluationEvent } from './flagEvaluationEvent.types'

type FlagEvaluationAggregationData = FlagEvaluationBucket

export interface AggregationDiagnostic {
  type: 'add' | 'flush'
  aggregationId: string
  aggregationSize: number
  data: Readonly<FlagEvaluationAggregationData>
  event?: FlagEvaluationEvent
  trigger?: string
}

export class FlagEvaluationAggregator {
  private aggregatedData = new Map<string, FlagEvaluationAggregationData>()
  private generation = 0
  private intervalId?: NodeJS.Timeout
  private readonly flushInterval: number
  private readonly onFlush: (events: FlagEvaluationEvent[]) => void

  constructor(
    flushInterval: number,
    onFlush: (events: FlagEvaluationEvent[]) => void,
    private readonly observe?: (diagnostic: AggregationDiagnostic) => void
  ) {
    this.flushInterval = flushInterval
    this.onFlush = onFlush
  }

  start(): void {
    this.intervalId = setInterval(() => {
      this.flush('interval')
    }, this.flushInterval)
  }

  stop(trigger = 'shutdown'): void {
    if (this.intervalId) {
      clearInterval(this.intervalId)
      this.intervalId = undefined
    }
    this.flush(trigger)
  }

  addEvaluation<T extends FlagValue>(context: EvaluationContext, details: EvaluationDetails<T>, error?: string): void {
    const observeFullData = observesFullEvaluationData(details)
    const identity = evaluationBucketIdentity(details, captureEvaluationContext(context, observeFullData), error)
    const keyString = evaluationBucketKey(identity, observeFullData)

    const existingData = this.aggregatedData.get(keyString)
    if (existingData) {
      mergeEvaluation(existingData, details)
    } else {
      this.aggregatedData.set(keyString, newEvaluationBucket(identity, details))
    }
    this.notify(() => ({
      type: 'add',
      aggregationId: `${this.generation}:${keyString}`,
      aggregationSize: this.aggregatedData.size,
      data: this.aggregatedData.get(keyString)!,
    }))
  }

  private notify(fields: () => AggregationDiagnostic): void {
    if (this.observe) {
      try {
        this.observe(fields())
      } catch {
        /* Diagnostics cannot change aggregation or delivery. */
      }
    }
  }

  flush(trigger = 'manual'): void {
    if (this.aggregatedData.size === 0) {
      return
    }

    const flushTimestamp = timeStampNow()
    const entries = Array.from(this.aggregatedData.entries())
    const events = entries.map(([key, data]) => {
      const event = createFlagEvaluationEvent(data, flushTimestamp)
      this.notify(() => ({
        type: 'flush',
        aggregationId: `${this.generation}:${key}`,
        aggregationSize: entries.length,
        data,
        event,
        trigger,
      }))
      return event
    })
    this.generation++
    this.aggregatedData.clear()
    this.onFlush(events)
  }
}
