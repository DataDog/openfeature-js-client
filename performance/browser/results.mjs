// Converts raw runner output to perf-result files (performance-suites/perf-result.schema.json).
//
//   node results.mjs out/raw-*.json --out <ffe-system-test-data>/performance-suites/results/2026-12-first-pass/browser
//
// One file holds one perf-result object. The schema has no fields for the host snapshot, the
// new/repeated key split, the value type of a lookup or failed checks, so details/<run>.json keeps them.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parseArgs } from 'node:util'
import { summarize } from './lib/stats.mjs'

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    'sdk-commit': { type: 'string', default: 'e050df189b52207a3c0acc1040a8fb30659f3d30' },
    runtime: { type: 'string', default: 'chrome-desktop' },
  },
})
if (!args.out) throw new Error('--out is necessary')
mkdirSync(join(args.out, 'details'), { recursive: true })

const median = (values) => summarize(values).p50
const positive = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : undefined)

function phasesOf(samples) {
  const phases = {
    fetch: median(samples.map((s) => s.configurationReceivedMs)),
    parse: median(samples.map((s) => (s.parseDoneMs ?? NaN) - (s.configurationReceivedMs ?? NaN))),
    ready_event: median(samples.map((s) => (s.timeToReadyMs ?? NaN) - (s.parseDoneMs ?? NaN))),
    request_start: median(samples.map((s) => s.configurationRequestStartMs)),
    sdk_configuration_received: median(samples.map((s) => s.sdkDiagnostic?.configurationReceivedMs)),
    sdk_provider_ready: median(samples.map((s) => s.sdkDiagnostic?.providerReadyMs)),
  }
  return Object.fromEntries(
    Object.entries(phases)
      .map(([name, value]) => [name, positive(value)])
      .filter(([, value]) => value !== undefined)
  )
}

for (const file of positionals) {
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  const before = raw.hostBefore
  const base = {
    sdk: `browser-${raw.mode}`,
    sdk_version: raw.sdk.version,
    sdk_commit: args['sdk-commit'],
    host: {
      model: before.model ?? 'unknown',
      cpu: before.cpuBrand,
      cores: before.ncpu,
      memory_gb: Math.round((before.memsizeBytes / 2 ** 30) * 10) / 10,
      os: `macOS ${before.osVersion}`,
    },
    runtime: { kind: 'browser', name: `${args.runtime}: Chrome ${raw.chromeVersion} (stable, headed)`, cpu_limit: null, memory_limit_mb: null },
    network: { kind: 'staging-cdn', endpoint: raw.configurationHost, rtt_ms: raw.rttMs ?? null, throttle: null },
    profile: raw.profile,
    started_at: raw.startedAt,
    load_avg_before: before.loadAverage1m,
    load_avg_after: raw.hostAfter.loadAverage1m,
  }
  const prefix = `${base.sdk}-${raw.profile}`
  const written = []
  const write = (name, record) => {
    const path = join(args.out, `${prefix}-${name}.json`)
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`)
    written.push(basename(path))
  }
  const details = {
    source: basename(file),
    runtime: args.runtime,
    sdk: raw.sdk,
    bundleBytes: raw.bundleBytes,
    settings: raw.settings,
    userAgent: raw.userAgent,
    hostBefore: raw.hostBefore,
    hostAfter: raw.hostAfter,
    startup: {},
    lookups: [],
    correctness: [],
  }

  for (const [name, measurement] of [
    ['time_to_ready_cold', raw.measurements.cold],
    ['time_to_ready_warm', raw.measurements.warm],
  ]) {
    if (!measurement) continue
    const ok = measurement.samples.filter((s) => s.timeToReadyMs !== null)
    const summary = summarize(ok.map((s) => s.timeToReadyMs))
    write(name.replace('time_to_ready_', 'ttr-'), {
      ...base,
      measurement: name,
      workflow: null,
      exposure_logging: true,
      phases: phasesOf(ok),
      n: summary.n,
      p50: summary.p50,
      p90: summary.p90,
      p99: summary.p99,
      unit: 'ms',
    })
    details.startup[name] = measurement.summary
  }
  for (const split of ['cold_new_key', 'cold_repeated_key']) {
    if (raw.measurements[split]) details.startup[`time_to_ready_${split}`] = raw.measurements[split].summary
  }

  for (const [name, exposure] of [
    ['eval_exposure_on', true],
    ['eval_exposure_off', false],
  ]) {
    for (const workflow of raw.measurements[name]?.workflows ?? []) {
      details.correctness.push({ workflow: workflow.id, exposure_logging: exposure, ...workflow.check })
      if (!workflow.check.ok || !workflow.timing) continue
      const s = workflow.timing.perEvaluationNs
      write(`eval-${workflow.id.replace('bench-wf-', '')}-exposure-${exposure ? 'on' : 'off'}`, {
        ...base,
        measurement: 'evaluation',
        workflow: workflow.id,
        exposure_logging: exposure,
        phases: { context_change: positive(workflow.contextChangeMs) ?? 0 },
        n: s.n,
        p50: s.p50,
        p90: s.p90,
        p99: s.p99,
        unit: 'ns',
      })
    }
  }

  for (const group of raw.measurements.value_types?.groups ?? []) {
    const s = group.perEvaluationNs
    write(`lookup-${group.valueType}`, {
      ...base,
      measurement: 'lookup',
      workflow: null,
      exposure_logging: true,
      phases: {},
      n: s.n,
      p50: s.p50,
      p90: s.p90,
      p99: s.p99,
      unit: 'ns',
    })
    details.lookups.push({ valueType: group.valueType, flagCount: group.flagCount, meanNs: group.meanNs, ...s })
  }

  details.files = written
  writeFileSync(join(args.out, 'details', basename(file)), `${JSON.stringify(details, null, 2)}\n`)
  console.log(`${file}: ${written.length} result files`)
}
