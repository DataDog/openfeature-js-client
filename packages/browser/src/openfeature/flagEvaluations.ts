import { addTelemetryDebug, type Context } from '@datadog/browser-core'
import {
  type DatadogFlagEvaluationDetails,
  FlagEvaluationAggregator,
  type FlagEvaluationEvent,
  rehydrateEvaluationDetails,
} from '@datadog/flagging-core'
import {
  ErrorCode,
  type EvaluationContext,
  type EvaluationDetails,
  type FlagValue,
  type HookContext,
} from '@openfeature/web-sdk'
import { bindEventCorrelation, evaluationDebug, eventCorrelation, NO_DEBUG } from '../debug'
import type { FlaggingTrackingConfiguration } from '../domain/configuration'
import { validateAndBuildFlaggingTrackingConfiguration } from '../domain/configuration'
import {
  type EvaluationTelemetryPolicy,
  getEvaluationTrackingContext,
  withEvaluationTelemetryPolicy,
} from './evaluation-telemetry-policy'
import { createFlagEvaluationTransport, type FlagEvaluationTransport } from './flagEvaluationTransport'
import type { DatadogTrackingHooks, DatadogTrackingHooksOptions, ManagedTrackingHook } from './tracking'
import { composeDatadogTrackingHooks, createTrackingHookController } from './tracking'

let aggregationInstances = 0
const RETAINED_PARENT_EVALUATIONS = '__dd_retained_parent_evaluations'

type RetainedParentEvaluations = {
  context: EvaluationContext
  evaluatedAtMs: number
  parents: readonly DatadogFlagEvaluationDetails[]
  telemetryPolicy: DatadogFlagEvaluationDetails['telemetryPolicy']
}

export function createFlagEvalEVPHook(
  configuration: FlaggingTrackingConfiguration,
  getEvaluationContext: (context: EvaluationContext) => EvaluationContext = (context) => context,
  policy?: EvaluationTelemetryPolicy,
  sharedTransport?: FlagEvaluationTransport
): ManagedTrackingHook {
  const transport = sharedTransport ?? createFlagEvaluationTransport(configuration)
  const flagEvaluationBatch = transport.batch
  const aggregationInstanceId = ++aggregationInstances
  const debug = configuration.debug?.child({ channel: 'evaluation', aggregationInstanceId }) ?? NO_DEBUG
  let activeEvaluation = debug
  debug.event('evaluation.aggregation_started', () => ({ intervalMs: configuration.flagEvaluationTrackingInterval }))
  const aggregator = new FlagEvaluationAggregator(
    configuration.flagEvaluationTrackingInterval,
    (events: FlagEvaluationEvent[]) => {
      debug.event('evaluation.aggregation_flushed', () => ({ events, count: events.length }))
      events.forEach((event) => {
        try {
          const url = window?.location?.href
          const eventWithMetadata: FlagEvaluationEvent = {
            ...event,
            context: {
              ...event.context,
              dd: {
                ...(configuration.service && { service: configuration.service }),
                rum: {
                  ...(configuration.applicationId && { application: { id: configuration.applicationId } }),
                  ...(url && { view: { url } }),
                },
              },
            },
          }
          if (debug.enabled) bindEventCorrelation(eventWithMetadata, eventCorrelation(event) ?? {})
          flagEvaluationBatch.add(eventWithMetadata as unknown as Context)
        } catch (error) {
          debug.event('batch.enqueue_failed', () => ({ error, event }))
          addTelemetryDebug('Error adding flag evaluation to batch', {
            'error.message': error instanceof Error ? error.message : String(error),
          })
        }
      })
    },
    debug.enabled
      ? (diagnostic) => {
          if (diagnostic.event)
            bindEventCorrelation(diagnostic.event, { aggregationId: diagnostic.aggregationId, aggregationInstanceId })
          const logger = diagnostic.type === 'add' ? activeEvaluation : debug
          logger.event(
            diagnostic.type === 'add' ? 'evaluation.aggregate_updated' : 'evaluation.aggregate_flushed',
            () => diagnostic
          )
        }
      : undefined
  )

  aggregator.start()

  // Drain aggregation before the transport uploads its page-exit batch.
  // A hidden tab or canceled navigation may return, so keep the periodic timer active.
  const pageExitSubscription = flagEvaluationBatch.flushController.preparePageExitFlushObservable.subscribe(() => {
    aggregator.flush('page_exit')
  })

  return withEvaluationTelemetryPolicy(
    {
      shutdown: () => {
        try {
          aggregator.stop()
        } finally {
          pageExitSubscription.unsubscribe()
          if (!sharedTransport) transport.stop()
        }
      },
      // An application `after` hook can replace an otherwise successful result
      // with fresh error details that do not retain provider flag metadata. Keep
      // only the immutable reached-parent records and provider-bound context in
      // this hook invocation's OpenFeature-owned storage. The final root is
      // always reconstructed from the actual result returned to the caller.
      after: (hookContext: HookContext, details: EvaluationDetails<FlagValue>) => {
        try {
          const context = getEvaluationTrackingContext(details, () => getEvaluationContext(hookContext.context))
          const extended = rehydrateEvaluationDetails(details)
          const parents = extended.parentEvaluations.map((parent) =>
            Object.freeze({ ...parent, telemetryPolicy: Object.freeze({ ...parent.telemetryPolicy }) })
          )
          hookContext.hookData?.set(
            RETAINED_PARENT_EVALUATIONS,
            {
              context: Object.freeze({ ...context }),
              evaluatedAtMs: extended.evaluatedAtMs,
              parents: Object.freeze(parents),
              telemetryPolicy: Object.freeze({ ...extended.telemetryPolicy }),
            } satisfies RetainedParentEvaluations
          )
        } catch {
          // Retention must not turn a successful evaluation into an error.
        }
      },
      // Failed evaluations skip `after`; `finally` receives the result returned to the application.
      finally: (hookContext: HookContext, details: EvaluationDetails<FlagValue>) => {
        const evaluation = evaluationDebug(hookContext.context, debug)
        try {
          const retained = hookContext.hookData?.get(RETAINED_PARENT_EVALUATIONS) as
            | RetainedParentEvaluations
            | undefined
          hookContext.hookData?.delete(RETAINED_PARENT_EVALUATIONS)
          const context =
            retained?.context ?? getEvaluationTrackingContext(details, () => getEvaluationContext(hookContext.context))
          const extended = rehydrateEvaluationDetails(details)
          const { parentEvaluations: finalParents, ...finalRoot } = extended
          const retainedEvaluationPolicy =
            finalRoot.telemetryPolicy.evaluations === 'ANONYMOUS'
              ? 'ANONYMOUS'
              : retained?.telemetryPolicy.evaluations
          const parentEvaluations = retained
            ? retained.parents.map((parent) => ({
                ...parent,
                telemetryPolicy: {
                  ...parent.telemetryPolicy,
                  ...(retainedEvaluationPolicy && { evaluations: retainedEvaluationPolicy }),
                },
              }))
            : finalParents
          const root = retained
            ? {
                ...finalRoot,
                evaluatedAtMs: retained.evaluatedAtMs,
                telemetryPolicy: {
                  ...retained.telemetryPolicy,
                  ...(retainedEvaluationPolicy && { evaluations: retainedEvaluationPolicy }),
                },
              }
            : finalRoot
          const records = [...parentEvaluations, root] as DatadogFlagEvaluationDetails[]
          activeEvaluation = evaluation
          try {
            for (const record of records) {
              const errorCode =
                record.errorCode === undefined || Object.values(ErrorCode).includes(record.errorCode)
                  ? record.errorCode
                  : ErrorCode.GENERAL
              aggregator.addDatadogEvaluation(context, record, errorCode)
            }
          } finally {
            activeEvaluation = debug
          }
          evaluation.event('evaluation.aggregated', () => ({
            context,
            details: root,
            countDelta: records.length,
          }))
        } catch (error) {
          evaluation.event('evaluation.aggregation_failed', () => ({ error, details }))
          addTelemetryDebug('Error adding evaluation to aggregator', {
            'error.message': error instanceof Error ? error.message : String(error),
          })
        }
      },
    },
    policy,
    debug
  )
}

export function createDatadogEvaluationLoggingHook(options: DatadogTrackingHooksOptions): DatadogTrackingHooks {
  const configuration = validateAndBuildFlaggingTrackingConfiguration(options)
  return configuration
    ? createTrackingHookController(() => createFlagEvalEVPHook(configuration), configuration.debug)
    : composeDatadogTrackingHooks()
}
