import type { Context, RawError } from '@datadog/browser-core'
import { addTelemetryDebug, createPageMayExitObservable } from '@datadog/browser-core'
import {
  type AssignmentCache,
  completeExposureDecision,
  createExposureEvent,
  createExposureEventFromEvaluationDetails,
  type DatadogEvaluationDetails,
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
import { supportsExposureAdmission } from './exposure-scope'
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
      const evaluation = evaluationDebug(hookContext.context, debug)
      if (details.errorCode || details.reason === 'ERROR' || details.variant == null) {
        evaluation.event('exposure.decision', () => ({
          details,
          outcome: 'skipped',
          reason: 'root_evaluation_error_or_no_variant',
        }))
        return
      }
      if (!supportsExposureAdmission(hookContext)) {
        evaluation.event('exposure.decision', () => ({ details, outcome: 'skipped', reason: 'unrecognized_provider' }))
        return
      }

      // Complete the root's provider decision before rehydrating so the root
      // record contains its final verdict. Dependency records carry their own
      // immutable verdict when one was stamped, or fall back to this cache.
      const sharedRootDecision = completeExposureDecision(details)
      const context = getEvaluationTrackingContext(details, () => getEvaluationContext(hookContext.context))
      const coreConfigurationId = getCoreConfigurationId(details)
      const extended = rehydrateEvaluationDetails(details)
      const { parentEvaluations, ...root } = extended

      for (const record of [...parentEvaluations, root] as DatadogEvaluationDetails[]) {
        if (record.errorCode || record.reason === 'ERROR' || record.variant == null) {
          evaluation.event('exposure.decision', () => ({
            details: record,
            outcome: 'skipped',
            reason: 'evaluation_error_or_no_variant',
          }))
          continue
        }
        const exposureEvent = createExposureEventFromEvaluationDetails(context, record)
        if (!exposureEvent) {
          evaluation.event('exposure.decision', () => ({
            details: record,
            outcome: 'skipped',
            reason: !record.isPresentInAssignment
              ? 'not_present_in_assignment'
              : !record.doLog
                ? 'do_log_false'
                : !record.allocationKey
                  ? 'missing_allocation'
                  : 'missing_variant',
          }))
          continue
        }
        const exposureCacheEntry = getExposureCacheEntry(exposureEvent, coreConfigurationId)
        const stampedVerdict = record.exposureCacheHit
        const hasLoggedAssignment =
          stampedVerdict === undefined ? exposureCache.has(exposureCacheEntry) : stampedVerdict
        evaluation.event('exposure.decision', () => ({
          details: record,
          exposureCacheEntry,
          stampedVerdict,
          outcome: hasLoggedAssignment ? 'duplicate' : sendToDatadog ? 'eligible' : 'record_only',
          sendToDatadog,
        }))
        if (hasLoggedAssignment) continue

        try {
          if (exposuresBatch) {
            const url = window?.location?.href
            const exposureEventWithTimestamp: ExposureEventWithTimestamp = {
              ...exposureEvent,
              ...(record.features?.exposureEvent && { features: record.features.exposureEvent }),
              ...(configuration.service ? { service: configuration.service } : {}),
              rum: {
                ...(configuration.applicationId && { application: { id: configuration.applicationId } }),
                ...(url && { view: { url } }),
              },
              timestamp: timeStampNow(),
            }
            if (debug.enabled) {
              const eventId = `exposure-${++eventSequence}`
              evaluation.event('exposure.created', () => ({ eventId, payload: exposureEventWithTimestamp }))
              bindEventCorrelation(exposureEventWithTimestamp, { eventId })
            }
            exposuresBatch.add(exposureEventWithTimestamp as unknown as Context)
          }
          if (record !== root || !sharedRootDecision) exposureCache.set(exposureCacheEntry)
        } catch (error) {
          evaluation.event('exposure.record_failed', () => ({ error, exposureEvent }))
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
  detailsOrConfigurationId: EvaluationDetails<FlagValue> | string | undefined
): ExposureCacheEntry {
  const coreConfigurationId =
    typeof detailsOrConfigurationId === 'string'
      ? detailsOrConfigurationId
      : detailsOrConfigurationId === undefined
        ? undefined
        : getCoreConfigurationId(detailsOrConfigurationId)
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
  if (!metadata || details.errorCode || details.reason === 'ERROR' || details.variant == null) return
  const detailsWithMetadata: EvaluationDetails<FlagValue> = { ...details, flagMetadata: metadata }
  const evaluationContext = getEvaluationTrackingContext(detailsWithMetadata, () => fallbackContext)
  if (exposureCache) {
    updateParentExposureCacheVerdicts(metadata, (parent) => {
      const event = createExposureEventFromEvaluationDetails(evaluationContext, parent)
      if (event === undefined) return undefined
      return exposureCache.has(getExposureCacheEntry(event, detailsWithMetadata))
    })
  }
  if (metadata.__dd_do_log !== true) return
  const exposureEvent = createExposureEvent(evaluationContext, detailsWithMetadata)
  if (!exposureEvent) {
    return
  }
  if (exposureCache) {
    prepareExposureDecision(metadata, exposureCache, getExposureCacheEntry(exposureEvent, detailsWithMetadata))
  }
}
