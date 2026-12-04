import {
  type AssignmentCache,
  completeExposureDecision,
  createExposureEventFromEvaluationDetails,
  type DatadogFlagEvaluationDetails,
  type ExposureEvent,
  prepareExposureDecision,
  rehydrateEvaluationDetails,
  timeStampNow,
  updateParentExposureCacheVerdicts,
} from '@datadog/flagging-core'
import type { EvaluationContext, EvaluationDetails, FlagMetadata, FlagValue, Hook, HookContext } from '@openfeature/server-sdk'

export function stripAssignmentToken(context: EvaluationContext): EvaluationContext {
  if (!('dd_assignment_token' in context)) return context
  // Discard the credential before reading values, including accessors and cyclic tokens.
  return Object.fromEntries(
    Object.keys(context)
      .filter((key) => key !== 'dd_assignment_token')
      .map((key) => [key, context[key]])
  )
}

/** Capture immutable parent cache verdicts in the serialized evaluation result. */
export function prepareParentExposureDecisions(
  context: EvaluationContext,
  details: { flagMetadata?: FlagMetadata },
  exposureCache: AssignmentCache | undefined
): void {
  const metadata = details.flagMetadata
  if (metadata === undefined || exposureCache === undefined) return
  updateParentExposureCacheVerdicts(metadata, (parent) => {
    const event = createExposureEventFromEvaluationDetails(stripAssignmentToken(context), parent)
    return event === undefined ? undefined : exposureCache.has(event)
  })
}

export function prepareExposure(
  context: EvaluationContext,
  details: Pick<EvaluationDetails<FlagValue>, 'flagKey' | 'variant' | 'flagMetadata'>,
  exposureCache: AssignmentCache | undefined
): void {
  try {
    const extended = rehydrateEvaluationDetails({
      ...details,
      value: false,
      reason: 'UNKNOWN',
    } as EvaluationDetails<boolean>)
    const event = createExposureEventFromEvaluationDetails(stripAssignmentToken(context), extended)
    if (event === undefined) return
    if (exposureCache && details.flagMetadata) prepareExposureDecision(details.flagMetadata, exposureCache, event)
  } catch {
    // Exposure preparation is best effort and must not affect assignment or evaluation telemetry.
    return
  }
}

export interface ExposureSink {
  readonly hasSubscribers: boolean
  publish(event: ExposureEvent): void
}

/**
 * Publishes and records the exposure once the evaluation has completed without an
 * error. A cache entry is written even when nothing subscribes to the exposure
 * channel, so the verdict stays correct with Datadog exposure logging off.
 */
export class ExposureLoggingHook implements Hook {
  constructor(
    private readonly exposureCache: AssignmentCache | undefined,
    private readonly exposureChannel: ExposureSink
  ) {}

  finally(
    hookContext: Readonly<HookContext<FlagValue>>,
    evaluationDetails: EvaluationDetails<FlagValue>
  ): void {
    if (
      evaluationDetails == null ||
      evaluationDetails.errorCode !== undefined ||
      evaluationDetails.reason === 'ERROR'
    ) {
      return
    }
    const details = {
      ...evaluationDetails,
      flagKey: evaluationDetails.flagKey ?? hookContext?.flagKey ?? '',
    }
    // Complete the root's shared decision before reading its final immutable verdict.
    completeExposureDecision(details)
    const extended = rehydrateEvaluationDetails(details)
    const context = stripAssignmentToken(hookContext?.context ?? {})
    for (const record of extended.parentEvaluations) {
      const exposureEvent = createExposureEventFromEvaluationDetails(context, record)
      if (exposureEvent !== undefined) this.completeExposure(record, exposureEvent)
    }
    const rootExposureEvent = createExposureEventFromEvaluationDetails(context, extended)
    if (rootExposureEvent !== undefined) this.completeExposure(extended, rootExposureEvent)
  }

  private completeExposure(
    details: DatadogFlagEvaluationDetails,
    exposureEvent: ExposureEvent,
  ): void {
    try {
      if (details.telemetryPolicy.exposures !== 'FULL' || details.exposureCacheHit !== false) return
      if (this.exposureChannel.hasSubscribers) {
        const exposure = {
          ...exposureEvent,
          ...(details.features?.exposureEvent && { features: details.features.exposureEvent }),
          timestamp: timeStampNow(),
        }
        // Never publish caller-owned objects. If structured cloning rejects an
        // unsupported value, fall back to a detached JSON-safe snapshot.
        const telemetryExposure = cloneForTelemetry(exposure)
        if (telemetryExposure !== undefined) this.exposureChannel.publish(telemetryExposure)
      }
      this.exposureCache?.set(exposureEvent)
    } catch {
      // Exposure reporting must never break the evaluation.
    }
  }
}

function cloneForTelemetry<T>(value: T): T | undefined {
  try {
    return structuredClone(value)
  } catch {
    try {
      const fallback = cloneTelemetryValue(value, new WeakSet())
      return fallback === unsupportedTelemetryValue ? undefined : (fallback as T)
    } catch {
      // Telemetry is best effort and must not affect flag evaluation semantics.
      return undefined
    }
  }
}

const unsupportedTelemetryValue = Symbol('unsupported telemetry value')

function cloneTelemetryValue(value: unknown, seen: WeakSet<object>): unknown | typeof unsupportedTelemetryValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return value
  }
  if (value instanceof Date) return new Date(value.getTime())
  if (typeof value !== 'object' || seen.has(value)) return unsupportedTelemetryValue

  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const clone: unknown[] = []
      for (const entry of value) {
        const clonedEntry = cloneTelemetryValue(entry, seen)
        if (clonedEntry !== unsupportedTelemetryValue) clone.push(clonedEntry)
      }
      return clone
    }

    const clone: Record<string, unknown> = {}
    for (const key of Object.keys(value)) {
      let entry: unknown
      try {
        entry = (value as Record<string, unknown>)[key]
      } catch {
        continue
      }
      const clonedEntry = cloneTelemetryValue(entry, seen)
      if (clonedEntry !== unsupportedTelemetryValue) {
        Object.defineProperty(clone, key, { value: clonedEntry, enumerable: true, configurable: true, writable: true })
      }
    }
    return clone
  } finally {
    seen.delete(value)
  }
}
