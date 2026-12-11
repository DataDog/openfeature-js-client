import type { FlagMetadata } from '@openfeature/web-sdk'
import { getPrecomputedDependencyEvaluations } from './precomputed-dependencies'

// The key that @datadog/flagging-core stamps on every evaluation, and that its
// FlagEvaluationAggregator reads.
const EVALUATION_TIMESTAMP_METADATA_KEY = '__dd_eval_timestamp_ms'

/**
 * Remove the per-call evaluation timestamp from a browser result before it reaches OpenFeature.
 *
 * Core stamps each evaluation with the current time, which server SDKs report downstream.
 * In the browser, that makes two evaluations of an unchanged assignment look different.
 * `@openfeature/react-sdk` re-evaluates after every render and deep-compares the full details,
 * metadata included, so the hooks would set state and re-render without end.
 *
 * The browser evaluation aggregator falls back to the current time in its `finally` hook,
 * which runs synchronously after resolution, so first and last evaluation times keep their meaning.
 * Mutates the result's own metadata, which core creates fresh for each evaluation, so the
 * private associations keyed on that object stay intact.
 */
export function omitEvaluationTimestamp<T extends { flagMetadata?: FlagMetadata }>(result: T): T {
  removeEvaluationTimestamp(result.flagMetadata)
  for (const dependency of getPrecomputedDependencyEvaluations(result)) {
    removeEvaluationTimestamp(dependency.flagMetadata)
  }
  return result
}

function removeEvaluationTimestamp(metadata: FlagMetadata | undefined): void {
  if (metadata) Reflect.deleteProperty(metadata, EVALUATION_TIMESTAMP_METADATA_KEY)
}
