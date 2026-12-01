// Scale-suite benchmark for UFC v1 (JSON) rules evaluation.
//
// Build first (`yarn build`), then:
//   node --expose-gc packages/core/bench/scale-suite.js packages/core/cjs \
//     packages/core/test/ffe-system-test-data/evaluation-suites/scale one-of.json one-of-many.json [--ms=2000] [--rounds=5]
//
// Every case is checked against its expected value and reason before it is timed.
const fs = require('node:fs')
const path = require('node:path')

const args = process.argv.slice(2)
const options = Object.fromEntries(args.filter((arg) => arg.startsWith('--')).map((arg) => arg.slice(2).split('=')))
const [coreDirectory, suiteDirectory, ...caseFiles] = args.filter((arg) => !arg.startsWith('--'))
const core = require(path.resolve(coreDirectory, 'index.js'))
const measureMs = Number(options.ms ?? 2000)
const rounds = Number(options.rounds ?? 5)
const logger = { debug() {}, info() {}, warn() {}, error() {} }
const flagValueType = { BOOLEAN: 'boolean', STRING: 'string', INTEGER: 'number', NUMERIC: 'number', JSON: 'object' }

function collectGarbage() {
  if (!global.gc) throw new Error('Run with --expose-gc')
  for (let i = 0; i < 4; i++) global.gc()
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[sorted.length >> 1]
}

// Load cost: JSON.parse plus the preparation that the Node provider runs in setConfiguration.
const configurationText = fs.readFileSync(path.join(suiteDirectory, 'ufc-config.json'), 'utf8')
function load() {
  const configuration = JSON.parse(configurationText)
  core.prepareUniversalFlagConfiguration(configuration)
  return configuration
}
const loadMs = []
for (let i = 0; i < 9; i++) {
  collectGarbage()
  const start = process.hrtime.bigint()
  load()
  loadMs.push(Number(process.hrtime.bigint() - start) / 1e6)
}
collectGarbage()
const heapBefore = process.memoryUsage().heapUsed
const configuration = load()
collectGarbage()
const retainedBytes = process.memoryUsage().heapUsed - heapBefore
console.log(
  JSON.stringify({ loadMsMedian: median(loadMs), loadMsMin: Math.min(...loadMs), retainedMB: retainedBytes / 1e6 })
)

for (const caseFile of caseFiles) {
  const cases = JSON.parse(fs.readFileSync(path.join(suiteDirectory, 'cases', caseFile), 'utf8')).map((testCase) => ({
    ...testCase,
    type: flagValueType[testCase.variationType],
    context: { targetingKey: testCase.targetingKey, ...testCase.attributes },
  }))
  const evaluate = (testCase) =>
    core.evaluateRulesBasedConfiguration(
      configuration,
      testCase.type,
      testCase.flag,
      testCase.defaultValue,
      testCase.context,
      logger
    )
  for (const testCase of cases) {
    const result = evaluate(testCase)
    if (
      JSON.stringify(result.value) !== JSON.stringify(testCase.result.value) ||
      result.reason !== testCase.result.reason
    ) {
      throw new Error(`${caseFile} ${testCase.flag}: got ${JSON.stringify([result.value, result.reason])}`)
    }
  }
  const nsPerEvaluation = []
  for (let round = 0; round <= rounds; round++) {
    let evaluations = 0
    const start = process.hrtime.bigint()
    const deadline = start + BigInt(measureMs) * 1000000n
    let now = start
    while (now < deadline) {
      for (const testCase of cases) evaluate(testCase)
      evaluations += cases.length
      now = process.hrtime.bigint()
    }
    // Round 0 warms up the JIT.
    if (round > 0) nsPerEvaluation.push(Number(now - start) / evaluations)
  }
  console.log(
    JSON.stringify({
      caseFile,
      cases: cases.length,
      nsMedian: median(nsPerEvaluation),
      nsMin: Math.min(...nsPerEvaluation),
      nsMax: Math.max(...nsPerEvaluation),
    })
  )
}
