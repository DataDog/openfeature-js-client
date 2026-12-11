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

/** Returns the workflows for one profile in the shape that the page expects. */
export function loadWorkflows(path, profile) {
  const document = parse(readFileSync(path, 'utf8'))
  const list = Array.isArray(document) ? document : (pick(document, 'workflows', 'flags') ?? [])
  return list.map((entry) => {
    const override = entry.profiles?.[profile] ?? {}
    const merged = { ...entry, ...override }
    const expected = pick(merged, 'expected', 'expect') ?? {}
    return {
      id: String(pick(merged, 'id', 'name', 'workflow')),
      flagKey: pick(merged, 'flag_key', 'flagKey', 'flag'),
      valueType: normalizeValueType(pick(merged, 'value_type', 'valueType', 'variation_type', 'variationType', 'type')),
      defaultValue: pick(merged, 'default_value', 'defaultValue'),
      context: toEvaluationContext(pick(merged, 'context', 'evaluation_context', 'subject')),
      expected: {
        variant: pick(expected, 'variant', 'variant_key', 'variationKey') ?? pick(merged, 'expected_variant'),
        value: pick(expected, 'value') ?? pick(merged, 'expected_value'),
      },
    }
  })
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
    startupContext: toEvaluationContext(settings.startupContext ?? config.startupContext ?? {}),
  }
}
