// Loads benchmark inputs: the staging profile settings and the workflow flags.
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

const pick = (object, ...keys) => {
  for (const key of keys) if (object?.[key] !== undefined) return object[key]
  return undefined
}

/** Builds an OpenFeature evaluation context from a workflow context in any of the usual spellings. */
export function toEvaluationContext(raw) {
  if (!raw) return {}
  const targetingKey = pick(raw, 'targetingKey', 'targeting_key', 'subject_key', 'subjectKey')
  const attributes = pick(raw, 'attributes', 'subject_attributes', 'subjectAttributes') ?? {}
  const rest = Object.fromEntries(
    Object.entries(raw).filter(
      ([key]) =>
        ![
          'targetingKey',
          'targeting_key',
          'subject_key',
          'subjectKey',
          'attributes',
          'subject_attributes',
          'subjectAttributes',
        ].includes(key)
    )
  )
  return { ...rest, ...attributes, ...(targetingKey !== undefined ? { targetingKey: String(targetingKey) } : {}) }
}

function normalizeValueType(type) {
  const value = String(type ?? '').toLowerCase()
  if (value === 'numeric' || value === 'float' || value === 'number') return 'number'
  if (value === 'integer' || value === 'int') return 'integer'
  if (value === 'json' || value === 'object') return 'object'
  return value
}

/**
 * Returns the workflows in the shape that the page expects. Each workflow has checks for its matching and
 * non-matching contexts. The evaluation timing uses the matching context.
 */
export function loadWorkflows(path) {
  const document = parse(readFileSync(path, 'utf8'))
  return (document.flags ?? []).map((flag) => {
    const contexts = flag.contexts ?? {}
    return {
      id: flag.key,
      flagKey: flag.key,
      valueType: normalizeValueType(flag.value_type),
      context: toEvaluationContext(contexts.matching),
      expected: { variant: contexts.matching_variant },
      checks: [
        { kind: 'matching', context: toEvaluationContext(contexts.matching), expected: { variant: contexts.matching_variant } },
        {
          kind: 'non_matching',
          context: toEvaluationContext(contexts.non_matching),
          expected: { variant: contexts.non_matching_variant },
        },
      ],
    }
  })
}

/** Reads the first context line of a contexts JSONL file. */
export function firstContext(path) {
  return toEvaluationContext(JSON.parse(readFileSync(path, 'utf8').split('\n')[0]))
}

/** Reads the profile settings. Client tokens come only from environment variables and are never written. */
export function loadProfile(configPath, profile) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const settings = config.profiles?.[profile]
  if (!settings) throw new Error(`Profile ${profile} is not in ${configPath}`)
  const clientToken = process.env[settings.clientTokenEnv]
  if (!clientToken) throw new Error(`Set ${settings.clientTokenEnv} to the client token for ${profile}.`)
  return {
    site: config.site ?? 'datad0g.com',
    service: config.service ?? 'ffe-perf-bench',
    applicationId: config.applicationId,
    flaggingProxy: config.flaggingProxy,
    env: settings.env,
    clientToken,
    startupContext: settings.startupContextFile
      ? firstContext(settings.startupContextFile)
      : toEvaluationContext(settings.startupContext ?? config.startupContext ?? {}),
  }
}
