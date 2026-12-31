import type { EvaluationContext } from '@openfeature/core'

const ASSIGNMENT_TOKEN_KEY = 'dd_assignment_token'

/** @internal Removes the assignment token, a credential, before telemetry reads the context. */
export function withoutAssignmentToken(context: EvaluationContext): EvaluationContext {
  if (!(ASSIGNMENT_TOKEN_KEY in context)) return context
  // Copy by key, so that the token is never read, also when it is an accessor.
  const copy: EvaluationContext = {}
  for (const key of Object.keys(context)) {
    if (key !== ASSIGNMENT_TOKEN_KEY) copy[key] = context[key]
  }
  return copy
}

/**
 * @internal An owned JSON copy of the context without the assignment token. Later changes by the caller do not
 * reach the copy. Throws when the context is not an object or does not serialize.
 */
export function snapshotContext(context: EvaluationContext): EvaluationContext {
  if (typeof context !== 'object' || context === null || Array.isArray(context)) {
    throw new TypeError('The evaluation context must be an object')
  }
  // structuredClone is not available on every edge runtime.
  return JSON.parse(JSON.stringify(withoutAssignmentToken(context))) as EvaluationContext
}
