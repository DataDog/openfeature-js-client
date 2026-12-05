import type {
  EvaluationContext,
  FlagValue,
  Hook,
  HookContext,
  ProviderMetadata,
  ResolutionDetails,
} from '@openfeature/web-sdk'
import { type DebugLogger, evaluationDebug, NO_DEBUG } from '../debug'
import { extractAssignmentToken } from '../domain/assignment-token'
import type { EvaluationTelemetryOptOutConfiguration, ProviderRecordingConfiguration } from '../domain/configuration'

const attribute = 'dd_evaluation_telemetry_opt_out'

// Metadata identity connects separately composed Datadog hooks to their provider.
// No policy markers enter public evaluation results or customer metadata.
const policies = new WeakMap<ProviderMetadata, EvaluationTelemetryPolicy>()
// OpenFeature preserves flagMetadata identity through MultiProvider resolution.
// Keep this association private instead of adding policy fields to customer results.
const resultPolicies = new WeakMap<object, EvaluationTelemetryPolicy>()
const resultContexts = new WeakMap<object, EvaluationContext>()

export interface EvaluationTelemetryPolicy {
  /** False when the provider was created with `trackEvaluations: false`. */
  readonly tracksEvaluations: boolean
  setContext(context: EvaluationContext): void
  allowsTelemetry(context: EvaluationContext): boolean
  evaluationDetailLevel(context: EvaluationContext): 'NONE' | 'ANONYMOUS' | undefined
  exposureDetailLevel(): 'NONE' | 'FULL'
}

export function createEvaluationTelemetryPolicy(
  metadata: ProviderMetadata,
  configuration: EvaluationTelemetryOptOutConfiguration &
    Pick<ProviderRecordingConfiguration, 'trackEvaluations' | 'recordExposures'>,
  getTrackingContext?: () => EvaluationContext
): EvaluationTelemetryPolicy {
  const enabled = configuration.enableEvaluationTelemetryOptOutParameter === true
  // Shared tracking hooks find this policy through the provider metadata.
  const trackEvaluations = configuration.trackEvaluations !== false
  let currentContextOptedOut = false
  const subjects = new Map<string | undefined, boolean>()
  const policy = {
    tracksEvaluations: trackEvaluations,
    setContext(context: EvaluationContext) {
      currentContextOptedOut =
        enabled && Object.prototype.propertyIsEnumerable.call(context, attribute) && isOptedOut(context)
      if (enabled) {
        subjects.set(context.targetingKey, isOptedOut(context))
        // Superseded fetches cannot install assignments. Retain only the
        // requested subject and the subject whose assignments remain active.
        const activeSubject = getTrackingContext?.().targetingKey
        for (const subject of subjects.keys()) {
          if (subject !== context.targetingKey && subject !== activeSubject) subjects.delete(subject)
        }
      }
    },
    allowsTelemetry(context: EvaluationContext) {
      if (!trackEvaluations) return false
      const tracking = getTrackingContext?.()
      const activeOptedOut = tracking && (subjects.get(tracking.targetingKey) ?? isOptedOut(tracking))
      return !enabled || !(isOptedOut(context) || currentContextOptedOut || activeOptedOut)
    },
    evaluationDetailLevel(context: EvaluationContext) {
      if (!trackEvaluations) return 'NONE' as const
      const tracking = getTrackingContext?.()
      const activeOptedOut = tracking && (subjects.get(tracking.targetingKey) ?? isOptedOut(tracking))
      return enabled && (isOptedOut(context) || currentContextOptedOut || activeOptedOut)
        ? ('ANONYMOUS' as const)
        : undefined
    },
    exposureDetailLevel() {
      return configuration.recordExposures === false ? ('NONE' as const) : ('FULL' as const)
    },
  }
  policies.set(metadata, policy)
  return policy
}

export function inheritEvaluationTelemetryPolicy(metadata: ProviderMetadata, innerMetadata: ProviderMetadata): void {
  const policy = policies.get(innerMetadata)
  if (policy) policies.set(metadata, policy)
}

export function bindEvaluationTelemetryResult<T extends FlagValue>(
  result: ResolutionDetails<T>,
  policy: EvaluationTelemetryPolicy,
  context?: EvaluationContext
): ResolutionDetails<T> {
  // Preserve the resolver's identity when a customer hook changes context before tracking runs.
  // Error results also need a private association; no marker enters public metadata.
  if (context) {
    result.flagMetadata ??= {}
    resultContexts.set(result.flagMetadata, context)
    const evaluations = policy.evaluationDetailLevel(context)
    if (evaluations !== undefined) result.flagMetadata['__dd_telemetry_policy.evaluations'] = evaluations
  }
  if (result.flagMetadata) {
    const exposures = policy.exposureDetailLevel()
    if (exposures !== 'FULL') result.flagMetadata['__dd_telemetry_policy.exposures'] = exposures
    resultPolicies.set(result.flagMetadata, policy)
  }
  return result
}

export function getEvaluationTrackingContext(
  result: ResolutionDetails<FlagValue>,
  fallback: () => EvaluationContext
): EvaluationContext {
  // Standalone Datadog hooks may receive the original OpenFeature context,
  // including on error paths where no provider-bound result exists.
  return extractAssignmentToken((result.flagMetadata && resultContexts.get(result.flagMetadata)) ?? fallback()).context
}

function getPolicies(metadata: ProviderMetadata | undefined, visited = new Set<object>()): EvaluationTelemetryPolicy[] {
  if (!metadata || visited.has(metadata)) return []
  visited.add(metadata)
  const policy = policies.get(metadata)
  if (policy) return [policy]
  // Composite providers expose child metadata under registered names. Do not
  // depend on their constructor name, which can change during bundling.
  const children: EvaluationTelemetryPolicy[] = []
  for (const child of Object.values(metadata)) {
    if (child && typeof child === 'object' && 'name' in child) {
      children.push(...getPolicies(child as ProviderMetadata, visited))
    }
  }
  return children
}

export function withEvaluationTelemetryPolicy<T extends Hook>(
  hook: T,
  boundPolicy?: EvaluationTelemetryPolicy,
  debug: DebugLogger = NO_DEBUG
): T {
  const admissions = new WeakMap<HookContext, Map<EvaluationTelemetryPolicy, boolean>>()
  return {
    ...hook,
    before: (context, hints) => {
      const candidates = boundPolicy ? [boundPolicy] : getPolicies(context.providerMetadata)
      admissions.set(context, new Map(candidates.map((policy) => [policy, policy.allowsTelemetry(context.context)])))
      return hook.before?.(context, hints)
    },
    finally: (context, details, hints) => {
      const atStart = admissions.get(context)
      admissions.delete(context)
      const selected = boundPolicy ?? resultPolicies.get(details.flagMetadata)
      // Successful Datadog results carry their policy association. Do not apply
      // another child's policy to an unrelated provider result. For aggregate
      // failures without a producer, retain each Datadog child's suppression.
      if (!selected && !policies.has(context.providerMetadata) && !details.errorCode && details.reason !== 'ERROR') {
        return hook.finally?.(context, details, hints)
      }
      const candidates = selected ? [selected] : getPolicies(context.providerMetadata)
      const allowed = candidates.every(
        (policy) => atStart?.get(policy) !== false && policy.allowsTelemetry(context.context)
      )
      const detailLevel = allowed
        ? undefined
        : candidates.some((policy) => !policy.tracksEvaluations)
          ? 'NONE'
          : 'ANONYMOUS'
      // A customer hook can change consent during evaluation. Retain the most
      // restrictive detail level observed during the invocation.
      evaluationDebug(context.context, debug).event('tracking.policy', () => ({
        allowed: detailLevel === undefined,
        detailLevel: detailLevel ?? 'FULL',
        context: context.context,
        details,
        reason:
          detailLevel === undefined
            ? 'admitted'
            : detailLevel === 'NONE'
              ? 'track_evaluations_disabled'
              : 'evaluation_telemetry_opt_out',
      }))
      if (detailLevel === 'NONE') return
      if (detailLevel === 'ANONYMOUS') {
        return hook.finally?.(
          context,
          {
            ...details,
            flagMetadata: {
              ...details.flagMetadata,
              '__dd_telemetry_policy.evaluations': 'ANONYMOUS',
            },
          },
          hints
        )
      }
      return hook.finally?.(context, details, hints)
    },
  }
}

function isOptedOut(context: EvaluationContext): boolean {
  // biome-ignore lint/suspicious/noPrototypeBuiltins: Object.hasOwn requires ES2022; this package supports ES2018.
  return Object.prototype.hasOwnProperty.call(context, attribute) && context[attribute] === true
}
