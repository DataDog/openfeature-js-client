import { type FlagsConfiguration, getMD5Hash } from '@datadog/flagging-core'
import { hashConfigurationWire } from '../../src/openfeature/configuration-id'
import { configurationFromString, configurationToString } from '../../src/rules-based'
import rulesWire from '../data/rules-v1-wire.json'

function largeRulesConfiguration(copies: number): FlagsConfiguration {
  const base = configurationFromString(JSON.stringify(rulesWire))
  const rules = base.rules!
  const flags: typeof rules.response.flags = {}
  for (let i = 0; i < copies; i++) {
    for (const [key, flag] of Object.entries(rules.response.flags)) flags[`${key}-${i}`] = flag
  }
  return { rules: { ...rules, response: { ...rules.response, flags } } }
}

describe('hashConfigurationWire', () => {
  const boundary = (length: number) => 'x'.repeat(length)
  it.each([
    '',
    'abc',
    'é',
    '日本語 😀',
    boundary(55),
    boundary(56),
    boundary(63),
    boundary(64),
    boundary(65),
    boundary(119),
    boundary(120),
    boundary(100_000),
  ])('equals getMD5Hash for %p', (input) => {
    expect(hashConfigurationWire(input)).toBe(getMD5Hash(input))
  })

  it('equals getMD5Hash for the wire form of rules fixtures of several sizes', () => {
    for (const copies of [1, 10, 300]) {
      const wire = configurationToString(largeRulesConfiguration(copies))
      expect(hashConfigurationWire(wire)).toBe(getMD5Hash(wire))
    }
    const fixture = configurationToString(configurationFromString(JSON.stringify(rulesWire)))
    expect(hashConfigurationWire(fixture)).toBe(getMD5Hash(fixture))
  })

  it('falls back to getMD5Hash without TextEncoder', () => {
    const original = globalThis.TextEncoder
    // biome-ignore lint/suspicious/noExplicitAny: simulate an environment without TextEncoder
    ;(globalThis as any).TextEncoder = undefined
    try {
      expect(hashConfigurationWire('fallback')).toBe(getMD5Hash('fallback'))
    } finally {
      globalThis.TextEncoder = original
    }
  })
})
