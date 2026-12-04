import fs from 'node:fs'
import path from 'node:path'
import type { EvaluationContext, FlagValue, FlagValueType, Logger, ResolutionDetails } from '@openfeature/core'
import { prepareUniversalFlagConfiguration } from '../../src/configuration/prepared-activation'
import { evaluateRulesBasedConfiguration, type UniversalFlagConfigurationV1 } from '../../src/evaluation'

type ScaleCase = {
  flag: string
  defaultValue: FlagValue
  attributes: Record<string, unknown>
  result: Record<string, unknown>
  type: FlagValueType
  context: EvaluationContext
}

// Shared with bench/scale-suite.js, which runs on the built package and so stays JavaScript.
const { readScaleCases, SCALE_CASE_FILES, SCALE_SUITE_DIRECTORY, scaleResultOf } =
  require('../../bench/scale-suite-cases') as {
    readScaleCases(suiteDirectory: string, caseFile: string): ScaleCase[]
    SCALE_CASE_FILES: readonly string[]
    SCALE_SUITE_DIRECTORY: string
    scaleResultOf(testCase: ScaleCase, resolution: ResolutionDetails<FlagValue>): Record<string, unknown>
  }

const logger: Logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }
const configurationText = fs.readFileSync(path.join(SCALE_SUITE_DIRECTORY, 'ufc-config.json'), 'utf8')

// The Node provider prepares a configuration when it receives it; other callers evaluate it
// as parsed, and the first evaluation of a flag builds its indexes.
const configurations = {
  prepared: () => prepareUniversalFlagConfiguration(JSON.parse(configurationText) as UniversalFlagConfigurationV1),
  unprepared: () => JSON.parse(configurationText) as UniversalFlagConfigurationV1,
}

describe('ffe-system-test-data scale suite', () => {
  it('lists every case file of the suite', () => {
    expect(fs.readdirSync(path.join(SCALE_SUITE_DIRECTORY, 'cases')).sort()).toEqual([...SCALE_CASE_FILES].sort())
  })

  describe.each(Object.entries(configurations))('%s configuration', (_, load) => {
    const configuration = load()

    it.each(SCALE_CASE_FILES)('%s', (caseFile) => {
      for (const testCase of readScaleCases(SCALE_SUITE_DIRECTORY, caseFile)) {
        const resolution = evaluateRulesBasedConfiguration(
          configuration,
          testCase.type,
          testCase.flag,
          testCase.defaultValue,
          testCase.context,
          logger
        )
        expect({
          flag: testCase.flag,
          attributes: testCase.attributes,
          ...scaleResultOf(testCase, resolution),
        }).toStrictEqual({ flag: testCase.flag, attributes: testCase.attributes, ...testCase.result })
      }
    })

    it('does not scan the 10,000-entry lists', () => {
      const includes = jest.spyOn(Array.prototype, 'includes')
      try {
        for (const testCase of readScaleCases(SCALE_SUITE_DIRECTORY, 'one-of.json')) {
          evaluateRulesBasedConfiguration(
            configuration,
            testCase.type,
            testCase.flag,
            testCase.defaultValue,
            testCase.context,
            logger
          )
        }
        const scanned = includes.mock.contexts.filter((list) => (list as unknown[]).length >= 10_000)
        expect(scanned).toHaveLength(0)
      } finally {
        includes.mockRestore()
      }
    })
  })
})
