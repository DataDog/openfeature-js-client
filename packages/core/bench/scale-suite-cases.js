// Case files and result check of the ffe-system-test-data scale suite, shared by
// bench/scale-suite.js and test/evaluation/scale-suite.spec.ts.
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')

// Every case file of evaluation-suites/scale. The test fails when the suite gains one
// that is not listed here.
const SCALE_CASE_FILES = [
  'flags.json',
  'numeric.json',
  'one-of-many.json',
  'one-of-small-numbers.json',
  'one-of.json',
  'regex-many.json',
  'regex.json',
  'rules-sweep.json',
  'rules.json',
  'semver.json',
  'splits.json',
  'time-windows.json',
  'variations.json',
  'wide-context.json',
]

const SCALE_SUITE_DIRECTORY = path.join(__dirname, '../test/ffe-system-test-data/evaluation-suites/scale')

const FLAG_VALUE_TYPES = { BOOLEAN: 'boolean', STRING: 'string', INTEGER: 'number', NUMERIC: 'number', JSON: 'object' }

const FEATURE_PREFIXES = {
  HOOK: '__dd_feature.',
  EXPOSURE: '__dd_exposure_feature.',
  EVALUATION: '__dd_evaluation_feature.',
}

function readScaleCases(suiteDirectory, caseFile) {
  return JSON.parse(fs.readFileSync(path.join(suiteDirectory, 'cases', caseFile), 'utf8')).map((testCase) => ({
    ...testCase,
    type: FLAG_VALUE_TYPES[testCase.variationType],
    context: { targetingKey: testCase.targetingKey, ...testCase.attributes },
  }))
}

function features(flagMetadata) {
  const byDestination = {}
  for (const [destination, prefix] of Object.entries(FEATURE_PREFIXES)) {
    byDestination[destination] = {}
    for (const [key, value] of Object.entries(flagMetadata ?? {})) {
      if (key.startsWith(prefix)) byDestination[destination][key.slice(prefix.length)] = value
    }
  }
  return byDestination
}

/**
 * The part of a resolution that a case expects: value and reason, plus serialId, doLog and
 * features when the case lists them.
 */
function scaleResultOf(testCase, resolution) {
  const actual = { value: resolution.value, reason: resolution.reason }
  const metadata = resolution.flagMetadata
  if ('serialId' in testCase.result) actual.serialId = metadata?.__dd_split_serial_id ?? null
  if ('doLog' in testCase.result) actual.doLog = metadata?.__dd_do_log ?? false
  if ('features' in testCase.result) actual.features = features(metadata)
  return actual
}

/** Throws when a resolution differs from the case's expected result. */
function checkScaleResult(caseFile, testCase, resolution) {
  const actual = scaleResultOf(testCase, resolution)
  if (!isDeepStrictEqual(actual, testCase.result)) {
    throw new Error(
      `${caseFile} ${testCase.flag} ${JSON.stringify(testCase.attributes)}: ` +
        `got ${JSON.stringify(actual)}, expected ${JSON.stringify(testCase.result)}`
    )
  }
}

module.exports = { SCALE_CASE_FILES, SCALE_SUITE_DIRECTORY, readScaleCases, scaleResultOf, checkScaleResult }
