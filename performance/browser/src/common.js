// Shared page code for the precompute and rules benchmark bundles.
// The runner drives the page through window.ffeBench; the page never starts on its own.
import { OpenFeature, ProviderEvents } from '@openfeature/web-sdk'

export const MARK = {
  start: 'ffe:initialize-start',
  configurationReceived: 'ffe:configuration-received',
  parseDone: 'ffe:parse-done',
  ready: 'ffe:ready',
}

const DETAILS_METHOD = {
  boolean: 'getBooleanDetails',
  string: 'getStringDetails',
  integer: 'getNumberDetails',
  number: 'getNumberDetails',
  numeric: 'getNumberDetails',
  float: 'getNumberDetails',
  json: 'getObjectDetails',
  object: 'getObjectDetails',
}

const VALUE_METHOD = {
  boolean: 'getBooleanValue',
  string: 'getStringValue',
  integer: 'getNumberValue',
  number: 'getNumberValue',
  numeric: 'getNumberValue',
  float: 'getNumberValue',
  json: 'getObjectValue',
  object: 'getObjectValue',
}

const DEFAULT_VALUE = { boolean: false, string: '', integer: 0, number: 0, numeric: 0, float: 0, json: {}, object: {} }

export function clearMarks() {
  performance.clearMarks()
  performance.clearMeasures()
  performance.clearResourceTimings()
}

/** Returns the last resource-timing entry for a URL fragment. Cross-origin entries without TAO have no sizes. */
export function resourceEntry(urlFragment) {
  const entries = performance.getEntriesByType('resource').filter((entry) => entry.name.includes(urlFragment))
  const entry = entries[entries.length - 1]
  if (!entry) return undefined
  return {
    startTime: entry.startTime,
    responseStart: entry.responseStart,
    responseEnd: entry.responseEnd,
    transferSize: entry.transferSize,
    encodedBodySize: entry.encodedBodySize,
    decodedBodySize: entry.decodedBodySize,
    deliveryType: entry.deliveryType,
  }
}

/** Collects the marks of one initialization as milliseconds relative to the start mark. */
export function collectTimings(configurationUrlFragment) {
  const mark = (name) => performance.getEntriesByName(name, 'mark').at(-1)?.startTime
  const start = mark(MARK.start)
  const resource = resourceEntry(configurationUrlFragment)
  if (resource && mark(MARK.configurationReceived) === undefined) {
    // The configuration body has arrived when the resource entry ends.
    performance.mark(MARK.configurationReceived, { startTime: resource.responseEnd })
  }
  const relative = (name) => {
    const value = mark(name)
    return value === undefined || start === undefined ? null : value - start
  }
  performance.measure('ffe:time-to-ready', MARK.start, MARK.ready)
  return {
    startMs: start ?? null,
    timeToReadyMs: relative(MARK.ready),
    configurationReceivedMs: relative(MARK.configurationReceived),
    parseDoneMs: relative(MARK.parseDone),
    configurationRequestStartMs: resource && start !== undefined ? resource.startTime - start : null,
    resource: resource ?? null,
  }
}

export function onConfigurationChangedMark() {
  const handler = () => {
    if (performance.getEntriesByName(MARK.parseDone, 'mark').length === 0) performance.mark(MARK.parseDone)
  }
  OpenFeature.addHandler(ProviderEvents.ConfigurationChanged, handler)
  return () => OpenFeature.removeHandler(ProviderEvents.ConfigurationChanged, handler)
}

function sameValue(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected)
}

/** Checks one flag against its expected result. A field that the workflow does not give is not checked. */
export function checkFlag(client, flag) {
  const method = DETAILS_METHOD[flag.valueType]
  if (!method) return { ok: false, error: `unsupported value type ${flag.valueType}` }
  const details = client[method](flag.flagKey, flag.defaultValue ?? DEFAULT_VALUE[flag.valueType])
  const problems = []
  if (flag.expected?.variant !== undefined && details.variant !== flag.expected.variant) {
    problems.push(`variant ${JSON.stringify(details.variant)} != expected ${JSON.stringify(flag.expected.variant)}`)
  }
  if (flag.expected?.value !== undefined && !sameValue(details.value, flag.expected.value)) {
    problems.push(`value ${JSON.stringify(details.value)} != expected ${JSON.stringify(flag.expected.value)}`)
  }
  if (details.errorCode) problems.push(`errorCode ${details.errorCode}`)
  return {
    ok: problems.length === 0,
    problems,
    actual: { variant: details.variant ?? null, value: details.value, reason: details.reason ?? null },
  }
}

/** Combines the context checks and the final check. The workflow passes only when all of them pass. */
export function mergeChecks(checks, final) {
  const failed = checks.filter((check) => !check.ok)
  return {
    ok: final.ok && failed.length === 0,
    problems: [...failed.flatMap((check) => check.problems.map((problem) => `${check.kind}: ${problem}`)), ...final.problems],
    actual: final.actual,
    checks,
  }
}

/**
 * Times `iterations` evaluations of one flag in batches. Each sample is the mean time of one evaluation in one
 * batch, in nanoseconds. A warm-up of one batch runs first and is not recorded.
 */
export function timeEvaluations(client, flag, iterations, batchSize) {
  const method = VALUE_METHOD[flag.valueType]
  const key = flag.flagKey
  const fallback = flag.defaultValue ?? DEFAULT_VALUE[flag.valueType]
  let sink
  for (let i = 0; i < batchSize; i++) sink = client[method](key, fallback)
  const batches = Math.max(1, Math.floor(iterations / batchSize))
  const samplesNs = new Array(batches)
  const totalStart = performance.now()
  for (let b = 0; b < batches; b++) {
    const t0 = performance.now()
    for (let i = 0; i < batchSize; i++) sink = client[method](key, fallback)
    samplesNs[b] = ((performance.now() - t0) / batchSize) * 1e6
  }
  const totalMs = performance.now() - totalStart
  globalThis.__ffeSink = sink
  return { iterations: batches * batchSize, batchSize, totalMs, samplesNs }
}

/** Times evaluations that cycle over several flags of one value type. */
export function timeEvaluationsAcrossFlags(client, flags, iterations, batchSize) {
  const calls = flags.map((flag) => ({
    method: VALUE_METHOD[flag.valueType],
    key: flag.flagKey,
    fallback: DEFAULT_VALUE[flag.valueType],
  }))
  let sink
  let n = 0
  const one = () => {
    const call = calls[n++ % calls.length]
    sink = client[call.method](call.key, call.fallback)
  }
  for (let i = 0; i < batchSize; i++) one()
  const batches = Math.max(1, Math.floor(iterations / batchSize))
  const samplesNs = new Array(batches)
  const totalStart = performance.now()
  for (let b = 0; b < batches; b++) {
    const t0 = performance.now()
    for (let i = 0; i < batchSize; i++) one()
    samplesNs[b] = ((performance.now() - t0) / batchSize) * 1e6
  }
  const totalMs = performance.now() - totalStart
  globalThis.__ffeSink = sink
  return { iterations: batches * batchSize, batchSize, flagCount: flags.length, totalMs, samplesNs }
}

export function environment() {
  return {
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory ?? null,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
  }
}

export { OpenFeature }
