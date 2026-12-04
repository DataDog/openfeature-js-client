import type { Context, RawError } from '@datadog/browser-core'
import { addTelemetryDebug, createPageMayExitObservable } from '@datadog/browser-core'
import {
  type AssignmentCache,
  completeExposureDecision,
  createExposureEvent,
  createExposureEventFromEvaluationDetails,
  type DatadogFlagEvaluationDetails,
  type ExposureEvent,
  type ExposureEventWithTimestamp,
  prepareExposureDecision,
  rehydrateEvaluationDetails,
  updateParentExposureCacheVerdicts,
} from '@datadog/flagging-core'
import { timeStampNow } from '@datadog/js-core/time'
import type {
  EvaluationContext,
  EvaluationDetails,
  FlagValue,
  HookContext,
  ResolutionDetails,
} from '@openfeature/web-sdk'
import { createExposureCache } from '../cache/exposure-cache'
import { bindEventCorrelation, evaluationDebug, NO_DEBUG } from '../debug'
import {
  type FlaggingTrackingConfiguration,
  type FlaggingTrackingInitConfiguration,
  resolveTrackExposures,
  validateAndBuildFlaggingTrackingConfiguration,
} from '../domain/configuration'
import { startExposuresBatch } from '../transport/startExposuresBatch'
import { getCoreConfigurationId } from './core-provider-metadata'
import { getEvaluationTrackingContext } from './evaluation-telemetry-policy'
import { recordsExposures, supportsExposureAdmission } from './exposure-scope'
import type { DatadogTrackingHook, ManagedTrackingHook } from './tracking'
import { createTrackingHookController, runTrackingLifecycleOperation } from './tracking'

/**
 * The standalone exposure controller: owns the one exposure cache used by the
 * Datadog send path, the customer exposure hook and any provider wired to it.
 */
export interface DatadogExposureLoggingHook extends DatadogTrackingHook {
  initialize(): Promise<void>
  shutdown(): Promise<void>
  /** Pass to a provider constructor (for example `DatadogCoreProvider`) to share the cache. */
  readonly exposureCache?: AssignmentCache
}

type ExposureCacheEntry = ExposureEvent & {
  __dd_core_configuration_id?: string
}

export interface ExposureLoggingHookOptions {
  /** When false, no exposure event is sent to Datadog; the cache still records. */
  sendToDatadog: boolean
}

/**
 * Create hook for exposure logging.
 */
export function createExposureLoggingHook(
  configuration: FlaggingTrackingConfiguration,
  exposureCache: AssignmentCache,
  getEvaluationContext: (context: EvaluationContext) => EvaluationContext = (context) => context,
  { sendToDatadog }: ExposureLoggingHookOptions = { sendToDatadog: true }
): ManagedTrackingHook {
  const debug = configuration.debug?.child({ channel: 'exposure' }) ?? NO_DEBUG
  debug.event('exposure.configured', () => ({ sendToDatadog, deduplication: true }))
  let eventSequence = 0
  const pageMayExitObservable = createPageMayExitObservable(configuration)
  const exposuresBatch = sendToDatadog
    ? startExposuresBatch(
        configuration,
        (error: RawError) => {
          addTelemetryDebug('Error reported to customer', { 'error.message': error.message })
        },
        pageMayExitObservable
      )
    : undefined

  return {
    shutdown: () => exposuresBatch?.stop(),
    finally: (hookContext: HookContext, details: EvaluationDetails<FlagValue>) => {
      const evaluationLog = evaluationDebug(hookContext.context, debug)
      if (details.errorCode || details.reason === 'ERROR' || details.variant == null) {
        evaluationLog.event('exposure.decision', () => ({
          details,
          outcome: 'skipped',
          reason: 'evaluation_error_or_no_variant',
        }))
        return
      }
      if (!supportsExposureAdmission(hookContext)) {
        evaluationLog.event('exposure.decision', () => ({
          details,
          outcome: 'skipped',
          reason: 'unrecognized_provider',
        }))
        return
      }
      if (!recordsExposures(hookContext)) {
        evaluationLog.event('exposure.decision', () => ({
          details,
          outcome: 'skipped',
          reason: 'provider_records_no_exposures',
        }))
        return
      }
      const context = getEvaluationTrackingContext(details, () => getEvaluationContext(hookContext.context))
      const sharedRootDecision = completeExposureDecision(details)
      const extended = rehydrateEvaluationDetails(details)
      const { parentEvaluations, ...root } = extended
      const evaluations = [...parentEvaluations, root] as DatadogFlagEvaluationDetails[]
      const timestamp = timeStampNow()
      const url = window?.location?.href
      for (const evaluationDetails of evaluations) {
        try {
          if (evaluationDetails.telemetryPolicy.exposures !== 'FULL') continue
          const exposureEvent = createExposureEventFromEvaluationDetails(context, evaluationDetails)
          if (!exposureEvent) {
            evaluationLog.event('exposure.decision', () => ({
              details: evaluationDetails,
              outcome: 'skipped',
              reason: !evaluationDetails.isPresentInAssignment
                ? 'not_present_in_assignment'
                : !evaluationDetails.doLog
                  ? 'do_log_false'
                  : !evaluationDetails.allocationKey
                    ? 'missing_allocation'
                    : 'missing_variant',
            }))
            continue
          }
          // Dependency exposures belong to the same immutable configuration
          // snapshot as the root result.
          const exposureCacheEntry = getExposureCacheEntry(exposureEvent, details)
          const stampedVerdict = evaluationDetails.exposureCacheHit
          const hasLoggedAssignment = stampedVerdict !== false
          evaluationLog.event('exposure.decision', () => ({
            details: evaluationDetails,
            exposureCacheEntry,
            stampedVerdict,
            outcome: hasLoggedAssignment ? 'duplicate' : sendToDatadog ? 'eligible' : 'record_only',
            sendToDatadog,
          }))
          if (hasLoggedAssignment) continue

          if (exposuresBatch) {
            // Features stay off the cache entry: a features change must not turn a
            // repeat exposure into a new one.
            const features = evaluationDetails.features?.exposureEvent
            const exposureEventWithTimestamp: ExposureEventWithTimestamp = {
              ...exposureEvent,
              ...(features && { features }),
              ...(configuration.service ? { service: configuration.service } : {}),
              rum: {
                ...(configuration.applicationId && { application: { id: configuration.applicationId } }),
                ...(url && { view: { url } }),
              },
              timestamp,
            }
            if (debug.enabled) {
              const eventId = `exposure-${++eventSequence}`
              evaluationLog.event('exposure.created', () => ({ eventId, payload: exposureEventWithTimestamp }))
              bindEventCorrelation(exposureEventWithTimestamp, { eventId })
            }
            exposuresBatch.add(exposureEventWithTimestamp as unknown as Context)
          }
          // A shared root decision already recorded the root assignment. Other
          // entries are recorded only after batch.add() succeeds, or immediately
          // in record-only mode where there is no batch.
          if (evaluationDetails !== root || !sharedRootDecision) exposureCache.set(exposureCacheEntry)
        } catch (error) {
          evaluationLog.event('exposure.record_failed', () => ({ error, details: evaluationDetails }))
          addTelemetryDebug('Error adding exposure to batch', {
            'error.message': error instanceof Error ? error.message : String(error),
          })
        }
      }
    },
  }
}

export function createDatadogExposureLoggingHook(
  options: FlaggingTrackingInitConfiguration
): DatadogExposureLoggingHook {
  const configuration = validateAndBuildFlaggingTrackingConfiguration(options)
  if (!configuration) {
    return {
      hooks: [],
      initialize: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    }
  }

  const exposureCache = createExposureCache(options, configuration)
  // `trackExposures` false is record-only mode: nothing is sent to Datadog, but
  // the cache keeps recording so verdicts stay correct.
  const sendToDatadog = resolveTrackExposures(options, true)

  return {
    ...createTrackingHookController(async () => {
      await runTrackingLifecycleOperation(() => exposureCache.init(), configuration.debug)
      return createExposureLoggingHook(configuration, exposureCache, undefined, { sendToDatadog })
    }, configuration.debug),
    exposureCache,
  }
}

function getExposureCacheEntry(
  exposureEvent: ExposureEvent,
  details: EvaluationDetails<FlagValue>
): ExposureCacheEntry {
  const coreConfigurationId = getCoreConfigurationId(details)
  return coreConfigurationId === undefined
    ? exposureEvent
    : {
        ...exposureEvent,
        __dd_core_configuration_id: coreConfigurationId,
      }
}

/**
 * Prepares the exposure-cache verdict before OpenFeature freezes metadata.
 * The private decision is finalized once the evaluation completes successfully,
 * shared by the Datadog path and the customer hook.
 */
export function stampExposureCacheVerdict(
  details: ResolutionDetails<FlagValue> & { flagKey: string },
  fallbackContext: EvaluationContext,
  exposureCache: AssignmentCache | undefined
): void {
  const metadata = details.flagMetadata
  if (!metadata || details.errorCode || details.reason === 'ERROR' || details.variant == null) {
    return
  }
  const detailsWithMetadata: EvaluationDetails<FlagValue> = { ...details, flagMetadata: metadata }
  const context = getEvaluationTrackingContext(detailsWithMetadata, () => fallbackContext)
  if (exposureCache) {
    updateParentExposureCacheVerdicts(metadata, (dependency) => {
      const event = createExposureEventFromEvaluationDetails(context, dependency)
      return event === undefined ? undefined : exposureCache.has(getExposureCacheEntry(event, detailsWithMetadata))
    })
    prepareEvaluationExposureDecision(detailsWithMetadata, context, detailsWithMetadata, exposureCache)
  }
}

function prepareEvaluationExposureDecision(
  evaluation: EvaluationDetails<FlagValue>,
  context: EvaluationContext,
  rootDetails: EvaluationDetails<FlagValue>,
  exposureCache: AssignmentCache
): void {
  const metadata = evaluation.flagMetadata
  if (
    (metadata?.__dd_do_log !== true && metadata?.doLog !== true) ||
    evaluation.errorCode ||
    evaluation.reason === 'ERROR' ||
    evaluation.variant == null
  ) {
    return
  }
  const exposureEvent = createExposureEvent(context, evaluation)
  if (exposureEvent) {
    prepareExposureDecision(metadata, exposureCache, getExposureCacheEntry(exposureEvent, rootDetails))
  }
}
