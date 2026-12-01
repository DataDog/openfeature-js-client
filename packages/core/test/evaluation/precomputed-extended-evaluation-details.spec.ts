import type { FlagsConfiguration, PrecomputedFlag } from '../../src/configuration'
import { encryptDependencyFlagKey } from '../../src/configuration/dependency-key-encryption'
import {
  DEPENDENCY_KEY_ENCRYPTION_SCHEME,
  encodePrecomputedFlagKey,
  type FlagKeyObfuscation,
} from '../../src/configuration/flag-key-obfuscation'
import { rehydrateEvaluationDetails } from '../../src/evaluation/extended-evaluation-details'
import { evaluatePrecomputedConfiguration } from '../../src/evaluation/precomputed-evaluation'

describe('precomputed extended evaluation details', () => {
  const parent = precomputedFlag('parent-allocation', 'parent-on', true)
  const rejected = precomputedFlag('rejected-allocation', 'rejected-on', true)
  const root = precomputedFlag('root-allocation', 'root-on', true, [
    { flagKey: 'parent', isPresentInAssignment: true },
    { flagKey: 'rejected', isPresentInAssignment: false },
  ])

  it('sets the same parent envelope on a precomputed result', () => {
    const result = evaluatePrecomputedConfiguration(
      configuration({ root, parent, rejected }),
      'boolean',
      'root',
      false,
      { targetingKey: 'subject' }
    )

    const details = rehydrateEvaluationDetails({
      ...result,
      flagKey: 'root',
      flagMetadata: result.flagMetadata ?? {},
    })
    expect(details.parentEvaluations).toMatchObject([
      {
        flagKey: 'parent',
        value: true,
        valueType: 'boolean',
        variant: 'parent-on',
        allocationKey: 'parent-allocation',
        doLog: true,
        isPresentInAssignment: true,
      },
      {
        flagKey: 'rejected',
        value: true,
        variant: 'rejected-on',
        isPresentInAssignment: false,
      },
    ])
  })

  it('decrypts parent keys before putting them in evaluation metadata', () => {
    const encoding: FlagKeyObfuscation = {
      scheme: 'flag-key-sha256-v1',
      salt: '0123456789abcdef0123456789abcdef',
      dependencyKeyEncryption: { scheme: DEPENDENCY_KEY_ENCRYPTION_SCHEME },
    }
    const encodedRoot = encodePrecomputedFlagKey('root', encoding)
    const encodedParent = encodePrecomputedFlagKey('parent', encoding)
    if ('error' in encodedRoot || 'error' in encodedParent) throw new Error('test encoding failed')
    const encodedRootFlag = {
      ...root,
      dependencyEvaluations: [
        {
          flagKey: encryptDependencyFlagKey('parent', 'root', encoding),
          isPresentInAssignment: true,
        },
      ],
    }
    const config = configuration({ [encodedRoot.key]: encodedRootFlag, [encodedParent.key]: parent })
    Object.assign(config.precomputed!.response.data.attributes, { obfuscated: true, obfuscation: encoding })

    const result = evaluatePrecomputedConfiguration(config, 'boolean', 'root', false, { targetingKey: 'subject' })
    const details = rehydrateEvaluationDetails({
      ...result,
      flagKey: 'root',
      flagMetadata: result.flagMetadata ?? {},
    })

    expect(details.parentEvaluations).toMatchObject([{ flagKey: 'parent', value: true }])
    expect(JSON.stringify(result.flagMetadata)).not.toContain(encodedRoot.key)
    expect(JSON.stringify(result.flagMetadata)).not.toContain(encodedParent.key)
  })

  it('maps native-only precomputed dependency errors to the OpenFeature GENERAL code', () => {
    const result = evaluatePrecomputedConfiguration(
      configuration({
        root: {
          ...root,
          dependencyEvaluations: [
            {
              flagKey: 'parent',
              reason: 'ERROR',
              errorCode: 'NATIVE_DEPENDENCY_ERROR',
            },
          ],
        },
      }),
      'boolean',
      'root',
      false,
      { targetingKey: 'subject' }
    )

    const [dependency] = rehydrateEvaluationDetails({
      ...result,
      flagKey: 'root',
      flagMetadata: result.flagMetadata ?? {},
    }).parentEvaluations
    expect(dependency).toMatchObject({ flagKey: 'parent', reason: 'ERROR', errorCode: 'GENERAL' })
  })
})

function precomputedFlag(
  allocationKey: string,
  variationKey: string,
  variationValue: boolean,
  dependencyEvaluations?: PrecomputedFlag<'boolean'>['dependencyEvaluations']
): PrecomputedFlag<'boolean'> {
  return {
    allocationKey,
    variationKey,
    variationType: 'boolean',
    variationValue,
    reason: 'STATIC',
    doLog: true,
    serialId: 1,
    ...(dependencyEvaluations === undefined ? {} : { dependencyEvaluations }),
  }
}

function configuration(flags: Record<string, PrecomputedFlag>): FlagsConfiguration {
  return {
    precomputed: {
      context: { targetingKey: 'subject' },
      response: {
        data: {
          attributes: {
            createdAt: '2026-11-30T00:00:00Z',
            format: 'PRECOMPUTED',
            observeFullEvaluationData: true,
            flags,
          },
        },
      },
    },
  }
}
