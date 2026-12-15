import { type FlagsConfiguration, getMD5Hash } from '@datadog/flagging-core'
import { configurationToString } from '@datadog/flagging-core/rules-based'
import SparkMD5 from 'spark-md5'
import { configurationFromString } from '../../src/rules-based'
import rulesWire from '../data/rules-v1-wire.json'

function largeRulesConfiguration(copies: number): FlagsConfiguration {
  const base = configurationFromString(JSON.stringify(rulesWire))
  const rules = base.rules
  if (!rules) throw new Error('fixture has no rules')
  const flags: typeof rules.response.flags = {}
  for (let i = 0; i < copies; i++) {
    for (const [key, flag] of Object.entries(rules.response.flags)) flags[`${key}-${i}`] = flag
  }
  return { rules: { ...rules, response: { ...rules.response, flags } } }
}

describe('configuration wire hashing', () => {
  it.each([1, 10, 300])(
    'hashes the wire of a rules configuration with %d copies of the fixture like SparkMD5',
    (copies) => {
      const wire = configurationToString(largeRulesConfiguration(copies))
      expect(getMD5Hash(wire)).toBe(new SparkMD5().append(wire).end())
    }
  )
})
