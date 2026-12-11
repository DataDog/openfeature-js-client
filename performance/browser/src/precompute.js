// Precompute mode: DatadogProvider downloads assignments for one evaluation context.
import { DatadogProvider } from '@datadog/openfeature-browser'
import {
  checkFlag,
  mergeChecks,
  clearMarks,
  collectTimings,
  environment,
  MARK,
  OpenFeature,
  onConfigurationChangedMark,
 
  timeEvaluations,
  timeEvaluationsAcrossFlags,
} from './common'

const CONFIGURATION_URL_FRAGMENT = '/precompute-assignments'
let client

function createProvider(options) {
  return new DatadogProvider({
    clientToken: options.clientToken,
    site: options.site,
    env: options.env,
    service: options.service,
    applicationId: options.applicationId,
    flaggingProxy: options.flaggingProxy,
    trackExposures: options.trackExposures,
    enableFlagEvaluationTracking: true,
  })
}

async function initialize(options) {
  clearMarks()
  const removeHandler = onConfigurationChangedMark()
  const provider = createProvider(options)
  performance.mark(MARK.start)
  await OpenFeature.setProviderAndWait(provider, options.context)
  performance.mark(MARK.ready)
  removeHandler()
  client = OpenFeature.getClient()
  return { ...collectTimings(CONFIGURATION_URL_FRAGMENT), environment: environment() }
}

async function setContext(context) {
  const start = performance.now()
  await OpenFeature.setContext(context)
  return performance.now() - start
}

/** Sets each workflow context, checks the expected result, then times the evaluations. */
async function evaluateWorkflows({ workflows, iterations, batchSize }) {
  const results = []
  for (const workflow of workflows) {
    const checks = []
    for (const item of workflow.checks ?? []) {
      await setContext(item.context)
      checks.push({ kind: item.kind, ...checkFlag(client, { ...workflow, expected: item.expected }) })
    }
    const contextChangeMs = await setContext(workflow.context)
    const check = mergeChecks(checks, checkFlag(client, workflow))
    const timing = check.ok ? timeEvaluations(client, workflow, iterations, batchSize) : null
    results.push({ id: workflow.id, contextChangeMs, check, timing })
  }
  return results
}

async function evaluateByValueType({ context, groups, iterations, batchSize }) {
  await setContext(context)
  const results = []
  for (const group of groups) {
    results.push({ valueType: group.valueType, ...timeEvaluationsAcrossFlags(client, group.flags, iterations, batchSize) })
  }
  return results
}

async function shutdown() {
  await OpenFeature.close()
}

window.ffeBench = { mode: 'precompute', initialize, evaluateWorkflows, evaluateByValueType, shutdown }
