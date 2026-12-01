import {
  completeExposureDecision,
  type DatadogEvaluationDetails,
  type FeatureValue,
  rehydrateEvaluationDetails,
} from '@datadog/flagging-core'
import type {
  EvaluationContext,
  EvaluationContextValue,
  EvaluationDetails,
  FlagValue,
  Hook,
  HookContext,
} from '@openfeature/web-sdk'
import { getEvaluationTrackingContext } from './evaluation-telemetry-policy'
import { supportsExposureAdmission } from './exposure-scope'

/**
 * A completed flag evaluation and its Datadog exposure decision.
 */
export interface ExposureEvaluation {
  /** The flag key. */
  readonly flagKey: string
  /** Rehydrated Datadog details for the root or one reached dependency. */
  readonly details: DatadogEvaluationDetails
  /** The selected variant key, or undefined when the default value was returned. */
  readonly variant: string | undefined
  /** The key of the selected allocation, or undefined when none was selected. */
  readonly allocation: string | undefined
  /** The evaluation context, including the targeting key. */
  readonly context: EvaluationContext | undefined
  /** The targeting key of the evaluation context, if readable. */
  readonly targetingKey: string | undefined
  /**
   * True when the evaluation succeeded and selected an allocation that logs
   * exposures, whether or not this subject was already exposed.
   */
  isExposure(): boolean
  /**
   * True when this exposure repeats one already recorded for this subject:
   * same allocation, variant and serial id. False for a new or changed
   * exposure, and for an evaluation that is not an exposure.
   */
  isCacheHit(): boolean
  /** True for a new or changed exposure: the decision the provider uses for Datadog. */
  shouldSend(): boolean
  /**
   * The HOOK features of the selected split, keyed without prefix (for example
   * `holdout.key`). Values are a string, number or boolean. Read-only; empty
   * when the split has none.
   */
  getFeatures(): Readonly<Record<string, FeatureValue>>
}

class ExposureEvaluationImpl implements ExposureEvaluation {
  readonly flagKey: string
  readonly details: DatadogEvaluationDetails
  private readonly evaluationContext: EvaluationContext | undefined

  constructor(
    details: DatadogEvaluationDetails,
    evaluationContext: EvaluationContext | undefined,
    private readonly rootSucceeded: boolean
  ) {
    this.flagKey = details.flagKey
    this.details = details
    try {
      this.evaluationContext = cloneExposureContext(evaluationContext)
    } catch {
      this.evaluationContext = undefined
    }
  }

  get variant(): string | undefined {
    return this.details.variant
  }

  get allocation(): string | undefined {
    return this.details.allocationKey
  }

  get context(): EvaluationContext | undefined {
    return this.evaluationContext
  }

  get targetingKey(): string | undefined {
    const targetingKey = this.evaluationContext?.targetingKey
    return typeof targetingKey === 'string' ? targetingKey : undefined
  }

  isExposure(): boolean {
    return (
      this.rootSucceeded &&
      this.details.errorCode === undefined &&
      this.details.reason !== 'ERROR' &&
      this.details.isPresentInAssignment &&
      this.details.variant != null &&
      typeof this.allocation === 'string' &&
      this.details.doLog
    )
  }

  isCacheHit(): boolean {
    return this.isExposure() && this.details.exposureCacheHit === true
  }

  shouldSend(): boolean {
    return this.isExposure() && this.details.exposureCacheHit === false
  }

  getFeatures(): Readonly<Record<string, FeatureValue>> {
    return Object.freeze({ ...(this.details.features?.publicHook ?? {}) })
  }
}

// Keep customer edits separate from the context retained for evaluation and telemetry.
function cloneExposureContext(context: EvaluationContext | undefined): EvaluationContext | undefined {
  if (context === undefined) return undefined
  const clone = (value: EvaluationContextValue): EvaluationContextValue => {
    if (value !== null && typeof value === 'object') {
      try {
        return new Date(Date.prototype.getTime.call(value))
      } catch {
        // Non-Date objects are copied below, including cross-realm objects.
      }
      if (Array.isArray(value)) return value.map(clone)
      const copy: Record<string, EvaluationContextValue> = {}
      for (const [key, nested] of Object.entries(value)) {
        Object.defineProperty(copy, key, {
          value: clone(nested),
          enumerable: true,
          configurable: true,
          writable: true,
        })
      }
      return copy
    }
    return value
  }
  return clone(context) as EvaluationContext
}

/**
 * An OpenFeature hook that hands each completed flag evaluation to a callback,
 * with the Datadog exposure decision, so an application can record exposures in
 * its own data store.
 *
 * This hook is optional. The provider puts the same data in the flag metadata,
 * so any OpenFeature hook can read it. This class reads it for you.
 *
 * Register it with `OpenFeature.addHooks(new ExposureHook(callback))` or on a
 * client. The callback runs for every reached dependency, then the root
 * evaluation, including errors and repeats. Use `shouldSend()` to keep the new
 * or changed exposures.
 *
 * When exposure logging to Datadog is on, these are exactly the exposures
 * Datadog sends. With `trackExposures: false`, Datadog receives no exposures,
 * and `shouldSend()` gives the same results.
 *
 * The callback is not called under composed providers such as `MultiProvider`;
 * register the Datadog provider directly or wrapped in `DatadogDevtools`.
 *
 * The callback runs on the evaluation thread: hand the data to a background
 * queue instead of doing I/O in the callback. An exception from the callback
 * does not affect the evaluation. The first one is logged at warn level, later
 * ones at debug level.
 */
export class ExposureHook implements Hook {
  private readonly callback: (evaluation: ExposureEvaluation) => void
  private warned = false

  constructor(callback: (evaluation: ExposureEvaluation) => void) {
    if (typeof callback !== 'function') {
      throw new TypeError('ExposureHook requires a callback function')
    }
    this.callback = callback
  }

  /** Runs in the final hook stage, so a later hook's error is seen. */
  finally(hookContext: HookContext, evaluationDetails: EvaluationDetails<FlagValue>): void {
    if (evaluationDetails == null || !supportsExposureAdmission(hookContext)) return
    try {
      // The callback must read the final verdict, whether or not a provider or
      // tracking hook finalized the decision first.
      completeExposureDecision(evaluationDetails)
      const context = getEvaluationTrackingContext(evaluationDetails, () => hookContext?.context)
      const extended = rehydrateEvaluationDetails(evaluationDetails)
      const { parentEvaluations, ...root } = extended
      const rootSucceeded = root.errorCode === undefined && root.reason !== 'ERROR' && root.variant != null
      for (const details of [...parentEvaluations, root] as DatadogEvaluationDetails[]) {
        try {
          this.callback(new ExposureEvaluationImpl(details, context, rootSucceeded))
        } catch (error) {
          this.reportCallbackFailure(error)
        }
      }
    } catch (error) {
      this.reportCallbackFailure(error)
    }
  }

  private reportCallbackFailure(error: unknown): void {
    if (this.warned) {
      console.debug('Exposure callback failed', error)
    } else {
      this.warned = true
      console.warn('Exposure callback failed; later failures are logged at debug level', error)
    }
  }
}
