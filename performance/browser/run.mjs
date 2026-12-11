// Benchmark runner for the browser Flags SDK in desktop Chrome (stable channel, headed).
//
//   node run.mjs --mode precompute|rules --profile small|large --workflows <workflows.yaml> [options]
//
// Options:
//   --measure cold,warm,eval,types   measurements to run (default: all for the mode)
//   --runs 50                        runs for cold and warm startup
//   --iterations 100000              evaluations per workflow flag
//   --batch 1000                     evaluations per timing sample
//   --config bench.config.json       staging profiles; client tokens come from environment variables
//   --out out                        folder for the raw results
//   --no-lock                        skip the Mac lock and host checks (smoke tests only, never for timed runs)
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'
import { acquireLock, hostSnapshot, tcpRttMs } from './lib/host.mjs'
import { loadProfile, loadWorkflows } from './lib/inputs.mjs'
import { summarize } from './lib/stats.mjs'
import { startServer } from './server.mjs'

const { values: args } = parseArgs({
  options: {
    mode: { type: 'string' },
    profile: { type: 'string' },
    workflows: { type: 'string' },
    measure: { type: 'string' },
    runs: { type: 'string', default: '50' },
    iterations: { type: 'string', default: '100000' },
    batch: { type: 'string', default: '1000' },
    config: { type: 'string', default: 'bench.config.json' },
    out: { type: 'string', default: 'out' },
    'no-lock': { type: 'boolean', default: false },
    'type-flags': { type: 'string', default: '50' },
  },
})

const mode = args.mode
if (mode !== 'precompute' && mode !== 'rules') throw new Error('--mode must be precompute or rules')
const profileName = args.profile
const profile = loadProfile(args.config, profileName)
const workflows = args.workflows ? loadWorkflows(args.workflows) : []
const runs = Number(args.runs)
const iterations = Number(args.iterations)
const batchSize = Number(args.batch)
const defaultMeasures = mode === 'precompute' ? 'cold,warm,eval,types' : 'cold,warm,eval'
const measures = new Set((args.measure ?? defaultMeasures).split(','))
const configurationPath = mode === 'precompute' ? '/precompute-assignments' : '/config/rules-based/client'
const log = (message) => console.error(`[${new Date().toISOString()}] ${message}`)

const build = JSON.parse(readFileSync(new URL('./dist/build.json', import.meta.url), 'utf8'))
const CHROME_ARGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
]

async function launch(userDataDir) {
  return chromium.launchPersistentContext(userDataDir, {
    channel: 'chrome',
    headless: false,
    args: CHROME_ARGS,
    viewport: { width: 1280, height: 800 },
  })
}

/** Records SDK intake requests that carry the sdk_initialization diagnostic. */
function watchDiagnostics(context) {
  const diagnostics = []
  context.on('request', (request) => {
    if (!request.url().includes('/api/v2/flagevaluation')) return
    const body = request.postData()
    if (!body || !body.includes('sdk_initialization')) return
    for (const line of body.split('\n')) {
      try {
        const event = JSON.parse(line)
        const payload = event.payload ?? event
        if (payload.event_type === 'sdk_initialization') diagnostics.push(payload)
      } catch {}
    }
  })
  return diagnostics
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return predicate()
}

function startupOptions(context, trackExposures = true) {
  return {
    clientToken: profile.clientToken,
    site: profile.site,
    env: profile.env,
    service: profile.service,
    applicationId: profile.applicationId,
    flaggingProxy: profile.flaggingProxy?.[mode],
    trackExposures,
    context,
  }
}

function diagnosticSummary(diagnostic) {
  if (!diagnostic) return null
  return {
    outcome: diagnostic.initialization?.outcome ?? null,
    durationMs: diagnostic.initialization?.duration_ms ?? null,
    configurationReceivedMs: diagnostic.initialization?.milestones?.configuration_received?.elapsed_ms ?? null,
    providerReadyMs: diagnostic.initialization?.milestones?.provider_ready?.elapsed_ms ?? null,
    errorCode: diagnostic.error_code ?? null,
  }
}

/** One initialization in an open page, with the SDK diagnostic when the mode emits it. */
async function initializeOnce(page, diagnostics, options) {
  const before = diagnostics.length
  const timings = await page.evaluate((opts) => window.ffeBench.initialize(opts), options)
  // Closing the provider flushes the queued sdk_initialization diagnostic. The timers have stopped by then.
  await page.evaluate(() => window.ffeBench.shutdown())
  let diagnostic = null
  if (mode === 'precompute') {
    await waitFor(() => diagnostics.length > before, 5000)
    diagnostic = diagnostics.length > before ? diagnosticSummary(diagnostics.at(-1)) : null
  }
  return { ...timings, sdkDiagnostic: diagnostic }
}

function contextFor(keyKind) {
  const targetingKey = keyKind === 'repeated' ? 'ffe-perf-bench-repeated-subject' : `ffe-perf-bench-${randomUUID()}`
  return { ...profile.startupContext, targetingKey }
}

/** Cold start: a new Chrome profile per run, so no HTTP cache, IndexedDB or connections are reused. */
async function coldStart(origin, keyKind, count) {
  const samples = []
  // One discarded run warms the OS DNS cache and, for repeated keys, the CDN entry.
  for (let i = -1; i < count; i++) {
    const userDataDir = mkdtempSync(join(tmpdir(), 'ffe-perf-browser-'))
    const context = await launch(userDataDir)
    try {
      const diagnostics = watchDiagnostics(context)
      const page = context.pages()[0] ?? (await context.newPage())
      await page.goto(`${origin}/?mode=${mode}`, { waitUntil: 'load' })
      const sample = await initializeOnce(page, diagnostics, startupOptions(contextFor(keyKind)))
      if (i >= 0) samples.push({ run: i, ...sample })
      log(`cold ${keyKind} run ${i}: ready ${sample.timeToReadyMs?.toFixed(1)} ms`)
    } finally {
      await context.close()
      rmSync(userDataDir, { recursive: true, force: true })
    }
  }
  return samples
}

/** Warm start: one Chrome profile; each run reloads the page and keeps HTTP cache and IndexedDB. */
async function warmStart(origin, count) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'ffe-perf-browser-'))
  const context = await launch(userDataDir)
  const samples = []
  try {
    const diagnostics = watchDiagnostics(context)
    const page = context.pages()[0] ?? (await context.newPage())
    const options = startupOptions(contextFor('repeated'))
    await page.goto(`${origin}/?mode=${mode}`, { waitUntil: 'load' })
    await initializeOnce(page, diagnostics, options)
    for (let i = 0; i < count; i++) {
      await page.reload({ waitUntil: 'load' })
      const sample = await initializeOnce(page, diagnostics, options)
      samples.push({ run: i, ...sample })
      log(`warm run ${i}: ready ${sample.timeToReadyMs?.toFixed(1)} ms`)
    }
  } finally {
    await context.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
  return samples
}

async function withPage(origin, fn) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'ffe-perf-browser-'))
  const context = await launch(userDataDir)
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    await page.goto(`${origin}/?mode=${mode}`, { waitUntil: 'load' })
    return await fn(page, context)
  } finally {
    await context.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
}

async function evaluation(origin, trackExposures) {
  if (!workflows.length) throw new Error('--workflows is necessary for the evaluation measurement')
  return withPage(origin, async (page) => {
    await page.evaluate((opts) => window.ffeBench.initialize(opts), startupOptions(workflows[0].context, trackExposures))
    const results = await page.evaluate((input) => window.ffeBench.evaluateWorkflows(input), {
      workflows,
      iterations,
      batchSize,
    })
    return results.map((result) => ({
      id: result.id,
      flagKey: workflows.find((workflow) => workflow.id === result.id)?.flagKey,
      contextChangeMs: result.contextChangeMs,
      check: result.check,
      timing: result.timing && {
        iterations: result.timing.iterations,
        batchSize: result.timing.batchSize,
        totalMs: result.timing.totalMs,
        meanNs: (result.timing.totalMs * 1e6) / result.timing.iterations,
        perEvaluationNs: summarize(result.timing.samplesNs),
        samplesNs: result.timing.samplesNs,
      },
    }))
  })
}

// Wire names of variationType, in upper case. Staging sends them in lower case, for example "object".
const VALUE_TYPES = { BOOLEAN: 'boolean', STRING: 'string', INTEGER: 'integer', NUMERIC: 'number', NUMBER: 'number', JSON: 'object', OBJECT: 'object' }

/** Precompute only: lookup time per value type, over up to --type-flags flags of each type. */
async function valueTypes(origin) {
  return withPage(origin, async (page) => {
    const bodyPromise = page
      .waitForResponse((response) => response.url().includes(configurationPath), { timeout: 30_000 })
      .then((response) => response.json())
    const context = contextFor('repeated')
    await page.evaluate((opts) => window.ffeBench.initialize(opts), startupOptions(context, true))
    const body = await bodyPromise
    const flags = Object.entries(body?.data?.attributes?.flags ?? {})
    const limit = Number(args['type-flags'])
    const groups = [...new Set(Object.values(VALUE_TYPES))]
      .map((valueType) => ({
        valueType,
        flags: flags
          .filter(([, flag]) => VALUE_TYPES[String(flag.variationType).toUpperCase()] === valueType)
          .slice(0, limit)
          .map(([flagKey]) => ({ flagKey, valueType })),
      }))
      .filter((group) => group.flags.length > 0)
    const results = await page.evaluate((input) => window.ffeBench.evaluateByValueType(input), {
      context,
      groups,
      iterations,
      batchSize,
    })
    return results.map((result) => ({
      valueType: result.valueType,
      flagCount: result.flagCount,
      iterations: result.iterations,
      batchSize: result.batchSize,
      totalMs: result.totalMs,
      meanNs: (result.totalMs * 1e6) / result.iterations,
      perEvaluationNs: summarize(result.samplesNs),
      samplesNs: result.samplesNs,
    }))
  })
}

function startupSummary(samples) {
  const metric = (name) => summarize(samples.map((sample) => sample[name]))
  const sdk = (name) => summarize(samples.map((sample) => sample.sdkDiagnostic?.[name]))
  return {
    timeToReadyMs: metric('timeToReadyMs'),
    configurationReceivedMs: metric('configurationReceivedMs'),
    parseDoneMs: metric('parseDoneMs'),
    sdkProviderReadyMs: sdk('providerReadyMs'),
    sdkConfigurationReceivedMs: sdk('configurationReceivedMs'),
    failures: samples.filter((sample) => sample.timeToReadyMs === null).length,
  }
}

async function main() {
  mkdirSync(args.out, { recursive: true })
  const release = args['no-lock'] ? () => {} : await acquireLock(log)
  const { server, origin } = await startServer()
  const raw = {
    runtime: 'chrome-desktop',
    mode,
    profile: profileName,
    env: profile.env,
    site: profile.site,
    sdk: { name: '@datadog/openfeature-browser', version: build.sdkVersion, webSdkVersion: build.webSdkVersion },
    bundleBytes: build.bundleBytes,
    settings: { runs, iterations, batchSize, lock: !args['no-lock'] },
    configurationHost: profile.flaggingProxy?.[mode]
      ? new URL(profile.flaggingProxy[mode]).host
      : `${mode === 'rules' ? 'ufc-client' : 'preview'}.ff-cdn.${profile.site}`,
    startedAt: new Date().toISOString(),
    hostBefore: hostSnapshot(),
    measurements: {},
  }
  try {
    raw.rttMs = await tcpRttMs(raw.configurationHost.split(':')[0])
    const chrome = await launch(mkdtempSync(join(tmpdir(), 'ffe-perf-browser-')))
    raw.chromeVersion = chrome.browser()?.version() ?? null
    raw.userAgent = await (chrome.pages()[0] ?? (await chrome.newPage())).evaluate(() => navigator.userAgent)
    await chrome.close()

    if (measures.has('cold')) {
      if (mode === 'precompute') {
        const half = Math.ceil(runs / 2)
        const fresh = await coldStart(origin, 'new', half)
        const repeated = await coldStart(origin, 'repeated', runs - half)
        raw.measurements.cold_new_key = { samples: fresh, summary: startupSummary(fresh) }
        raw.measurements.cold_repeated_key = { samples: repeated, summary: startupSummary(repeated) }
        const all = [...fresh, ...repeated]
        raw.measurements.cold = { samples: all, summary: startupSummary(all) }
      } else {
        const samples = await coldStart(origin, 'new', runs)
        raw.measurements.cold = { samples, summary: startupSummary(samples) }
      }
    }
    if (measures.has('warm')) {
      const samples = await warmStart(origin, runs)
      raw.measurements.warm = { samples, summary: startupSummary(samples) }
    }
    if (measures.has('eval')) {
      raw.measurements.eval_exposure_on = { workflows: await evaluation(origin, true) }
      raw.measurements.eval_exposure_off = { workflows: await evaluation(origin, false) }
    }
    if (measures.has('types') && mode === 'precompute') {
      raw.measurements.value_types = { groups: await valueTypes(origin) }
    }
  } finally {
    raw.hostAfter = hostSnapshot()
    server.close()
    release()
  }
  const file = join(args.out, `raw-${mode}-${profileName}-${Date.now()}.json`)
  writeFileSync(file, JSON.stringify(raw, null, 2))
  log(`Wrote ${file}`)
  for (const [name, measurement] of Object.entries(raw.measurements)) {
    if (measurement.summary) {
      const s = measurement.summary.timeToReadyMs
      log(`${name}: ready p50 ${s.p50?.toFixed(1)} p90 ${s.p90?.toFixed(1)} p99 ${s.p99?.toFixed(1)} ms (n=${s.n})`)
    }
    for (const w of measurement.workflows ?? []) {
      const s = w.timing?.perEvaluationNs
      log(`${name} ${w.id}: ${w.check.ok ? `p50 ${s.p50.toFixed(0)} p90 ${s.p90.toFixed(0)} p99 ${s.p99.toFixed(0)} ns` : `MISMATCH ${w.check.problems?.join('; ') ?? w.check.error}`}`)
    }
    for (const g of measurement.groups ?? []) {
      const s = g.perEvaluationNs
      log(`${name} ${g.valueType} (${g.flagCount} flags): p50 ${s.p50.toFixed(0)} p90 ${s.p90.toFixed(0)} p99 ${s.p99.toFixed(0)} ns`)
    }
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
