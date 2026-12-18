import type { FlagsConfiguration, PrecomputedConfigurationResponse } from '../../src/configuration'
import { evaluatePrecomputedConfiguration } from '../../src/evaluation/precomputed-evaluation'

const context = { targetingKey: 'subject' }

function configuration(progressive?: 'pending' | 'incomplete'): FlagsConfiguration {
  return {
    precomputed: {
      context,
      ...(progressive && { progressive: { state: progressive } }),
      response: {
        data: {
          attributes: {
            createdAt: '2026-10-21T00:00:00Z',
            flags: {
              early: {
                allocationKey: 'a',
                variationKey: 'v',
                variationType: 'STRING',
                variationValue: 'red',
                reason: 'TARGETING_MATCH',
                doLog: true,
              },
            },
          },
        },
      } as unknown as PrecomputedConfigurationResponse,
    },
  }
}

const evaluate = (config: FlagsConfiguration, key: string) =>
  evaluatePrecomputedConfiguration(config, 'string', key, 'default', context)

describe('precomputed evaluation of a progressive configuration', () => {
  it('returns the default with reason PENDING for a flag that has not arrived', () => {
    const result = evaluate(configuration('pending'), 'late')
    expect(result).toEqual(expect.objectContaining({ value: 'default', reason: 'PENDING' }))
    expect(result.errorCode).toBeUndefined()
  })

  it('returns an ERROR with GENERAL and "configuration incomplete" after a cut stream', () => {
    expect(evaluate(configuration('incomplete'), 'late')).toEqual(
      expect.objectContaining({
        value: 'default',
        reason: 'ERROR',
        errorCode: 'GENERAL',
        errorMessage: 'configuration incomplete',
      })
    )
  })

  it('returns FLAG_NOT_FOUND for a missing flag of a complete configuration', () => {
    expect(evaluate(configuration(), 'late')).toEqual(
      expect.objectContaining({ reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' })
    )
  })

  it.each(['pending', 'incomplete'] as const)('still serves a flag that arrived while %s', (state) => {
    expect(evaluate(configuration(state), 'early')).toEqual(expect.objectContaining({ value: 'red' }))
  })
})
