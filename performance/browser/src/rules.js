// Rules mode: the page downloads the rules configuration and DatadogCoreProvider evaluates it locally.
// This is the documented application path for the `/rules-based` entry point.
import {
  composeDatadogTrackingHooks,
  createDatadogEvaluationLoggingHook,
  createDatadogExposureLoggingHook,
  DatadogCoreProvider,
  fetchRulesConfiguration,
} from '@datadog/openfeature-browser/rules-based'
import { checkFlag, mergeChecks, clearMarks, collectTimings, environment, MARK, OpenFeature, timeEvaluations } from './common'

const CONFIGURATION_URL_FRAGMENT = '/config/rules-based/client'
let client
let tracking

async function initialize(options) {
  clearMarks()
  const trackingOptions = {
    clientToken: options.clientToken,
    site: options.site,
    env: options.env,
    service: options.service,
    applicationId: options.applicationId,
    trackExposures: options.trackExposures,
  }
  performance.mark(MARK.start)
  const exposure = createDatadogExposureLoggingHook(trackingOptions)
  tracking = composeDatadogTrackingHooks(exposure, createDatadogEvaluationLoggingHook(trackingOptions))
  const trackingReady = tracking.initialize()
  const configuration = await fetchRulesConfiguration({
    clientToken: options.clientToken,
    site: options.site,
    env: options.env,
    service: options.service,
    applicationId: options.applicationId,
    flaggingProxy: options.flaggingProxy,
  })
  performance.mark(MARK.parseDone)
  const provider = new DatadogCoreProvider({ exposureCache: tracking.exposureCache })
  provider.setConfiguration(configuration)
  await OpenFeature.setProviderAndWait(provider, options.context)
  await trackingReady
  client = OpenFeature.getClient()
  client.addHooks(...tracking.hooks)
  performance.mark(MARK.ready)
  return { ...collectTimings(CONFIGURATION_URL_FRAGMENT), environment: environment() }
}

async function evaluateWorkflows({ workflows, iterations, batchSize }) {
  const results = []
  for (const workflow of workflows) {
    const checks = []
    for (const item of workflow.checks ?? []) {
      await OpenFeature.setContext(item.context)
      checks.push({ kind: item.kind, ...checkFlag(client, { ...workflow, expected: item.expected }) })
    }
    const start = performance.now()
    await OpenFeature.setContext(workflow.context)
    const contextChangeMs = performance.now() - start
    const check = mergeChecks(checks, checkFlag(client, workflow))
    const timing = check.ok ? timeEvaluations(client, workflow, iterations, batchSize) : null
    results.push({ id: workflow.id, contextChangeMs, check, timing })
  }
  return results
}

async function shutdown() {
  client?.clearHooks()
  await tracking?.shutdown()
  await OpenFeature.close()
}

window.ffeBench = { mode: 'rules', initialize, evaluateWorkflows, shutdown }
