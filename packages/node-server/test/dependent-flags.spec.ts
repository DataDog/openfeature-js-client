import type { Channel } from 'node:diagnostics_channel'
import { type ExposureEvent, type Flag, OperatorType, type UniversalFlagConfigurationV1 } from '@datadog/flagging-core'
import type { EvaluationContext, EvaluationDetails, FlagValue } from '@openfeature/core'
import { type JsonValue, OpenFeature } from '@openfeature/server-sdk'
import { DatadogNodeServerProvider, DependencyTelemetrySidecar } from '../src/provider'

type DependencyEvaluationEvent = {
  context: EvaluationContext
  details: EvaluationDetails<FlagValue>
}

describe('dependent flag exposures', () => {
  let providerName: string

  beforeEach(() => {
    providerName = `dependent-exposures-${Date.now()}-${Math.floor(Math.random() * 1e9)}`
  })

  afterEach(async () => {
    await OpenFeature.clearProviders()
  })

  async function clientFor(provider: DatadogNodeServerProvider) {
    await OpenFeature.setProviderAndWait(providerName, provider)
    return OpenFeature.getClient(providerName)
  }

  function providerWithDependencyEvaluations(
    exposureChannel: Channel<ExposureEvent>,
    dependencyEvaluationChannel: Channel<DependencyEvaluationEvent>
  ): DatadogNodeServerProvider {
    const sidecar = new DependencyTelemetrySidecar()
    const provider = new DatadogNodeServerProvider({ exposureChannel, dependencyTelemetrySidecar: sidecar })
    const publishDependencyEvaluations = (
      hookContext: { context: EvaluationContext },
      evaluationDetails: EvaluationDetails<FlagValue>
    ) => {
      for (const evaluation of sidecar.takeDependencyEvaluations(
        evaluationDetails.flagMetadata,
        hookContext,
        hookContext.context
      )) {
        try {
          dependencyEvaluationChannel.publish({
            context: structuredClone(hookContext.context),
            details: {
              ...evaluation.details,
              flagKey: evaluation.flagKey,
              flagMetadata: evaluation.details.flagMetadata ?? {},
            },
          })
        } catch {
          // Test hook mirrors the integration writer's best-effort per-record boundary.
        }
      }
    }
    provider.hooks?.push({
      after: (hookContext, evaluationDetails) => {
        sidecar.associateDependencyEvaluations(hookContext, evaluationDetails.flagMetadata)
        publishDependencyEvaluations(hookContext, evaluationDetails)
      },
      finally: publishDependencyEvaluations,
    })
    return provider
  }

  it('recovers dependency evaluations by alias exactly once after metadata is replaced', () => {
    const sidecar = new DependencyTelemetrySidecar()
    const metadata = {}
    const context = {}
    const alias = {}
    const evaluations = [{ flagKey: 'leaf', details: { value: true, reason: 'STATIC' } }]
    sidecar.stage(metadata, context, { dependencyEvaluations: evaluations, dependencyExposures: [] })
    sidecar.associateDependencyEvaluations(alias, metadata)

    expect(sidecar.takeDependencyEvaluations({}, alias)).toEqual(evaluations)
    expect(sidecar.takeDependencyEvaluations(metadata, alias, context)).toEqual([])
  })

  it('publishes successful dependency exposures depth-first before the root', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const dependencyEvaluationChannel = channel<DependencyEvaluationEvent>()
    const provider = providerWithDependencyEvaluations(exposureChannel, dependencyEvaluationChannel)
    const leaf = booleanFlag('leaf')
    leaf.allocations[0].splits[0].features = [
      { key: 'dependency.feature', value: 'enabled', destinations: ['EXPOSURE'] },
    ]
    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['middle']),
        middle: dependentFlag('middle', ['leaf']),
        leaf,
      })
    )
    const client = await clientFor(provider)

    await expect(client.getBooleanDetails('root', false, { targetingKey: 'subject' })).resolves.toMatchObject({
      value: true,
      variant: 'on',
    })
    expect(exposureChannel.publish.mock.calls.map(([event]) => (event as ExposureEvent).flag.key)).toEqual([
      'leaf',
      'middle',
      'root',
    ])
    expect((exposureChannel.publish.mock.calls[0][0] as ExposureEvent).features).toEqual({
      'dependency.feature': 'enabled',
    })
    expect(
      dependencyEvaluationChannel.publish.mock.calls.map(
        ([event]) => (event as DependencyEvaluationEvent).details.flagKey
      )
    ).toEqual(['leaf', 'middle'])

    await client.getBooleanDetails('root', false, { targetingKey: 'subject' })
    expect(exposureChannel.publish).toHaveBeenCalledTimes(3)
    expect(dependencyEvaluationChannel.publish).toHaveBeenCalledTimes(4)
  })

  it('publishes the completed dependency batch before the root OpenFeature hook', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const dependencyEvaluationChannel = channel<DependencyEvaluationEvent>()
    const provider = providerWithDependencyEvaluations(exposureChannel, dependencyEvaluationChannel)
    const root = dependentFlag('root', ['leaf'])
    let rootValueRead = false
    Object.defineProperty(root.variations.on, 'value', {
      enumerable: true,
      get: () => {
        rootValueRead = true
        return true
      },
    })
    provider.setConfiguration(configuration({ root, leaf: booleanFlag('leaf') }))
    const client = await clientFor(provider)
    const events: string[] = []
    dependencyEvaluationChannel.publish.mockImplementation((published) => {
      expect(rootValueRead).toBe(true)
      events.push(`dependency:${(published as DependencyEvaluationEvent).details.flagKey}`)
    })

    await client.getBooleanDetails(
      'root',
      false,
      { targetingKey: 'subject' },
      {
        hooks: [
          {
            after: () => {
              events.push('root-hook')
            },
          },
        ],
      }
    )

    expect(events).toEqual(['dependency:leaf', 'root-hook'])
  })

  it('delivers dependency evaluations directly before root hooks without a telemetry sidecar', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const events: string[] = []
    const provider = new DatadogNodeServerProvider({
      exposureChannel,
      onDependencyEvaluation: (evaluation) => events.push(`dependency:${evaluation.flagKey}`),
    })
    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['first', 'second']),
        first: booleanFlag('first'),
        second: booleanFlag('second'),
      })
    )
    const client = await clientFor(provider)

    await client.getBooleanDetails(
      'root',
      false,
      { targetingKey: 'subject' },
      {
        hooks: [
          {
            after: () => {
              events.push('root-hook')
            },
          },
        ],
      }
    )

    expect(events).toEqual(['dependency:first', 'dependency:second', 'root-hook'])
  })

  it('does not let a direct dependency-evaluation consumer affect evaluation', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const onDependencyEvaluation = jest.fn(() => {
      throw new Error('metrics unavailable')
    })
    const provider = new DatadogNodeServerProvider({ exposureChannel, onDependencyEvaluation })
    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['first', 'second']),
        first: booleanFlag('first'),
        second: booleanFlag('second'),
      })
    )
    const client = await clientFor(provider)

    await expect(client.getBooleanDetails('root', false, { targetingKey: 'subject' })).resolves.toMatchObject({
      value: true,
      variant: 'on',
    })
    expect(onDependencyEvaluation).toHaveBeenCalledTimes(2)
  })

  it('keeps publishing a returned dependency batch when a subscriber throws', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const dependencyEvaluationChannel = channel<DependencyEvaluationEvent>()
    const provider = providerWithDependencyEvaluations(exposureChannel, dependencyEvaluationChannel)
    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['first', 'second']),
        first: booleanFlag('first'),
        second: booleanFlag('second'),
      })
    )
    const client = await clientFor(provider)
    dependencyEvaluationChannel.publish.mockImplementationOnce(() => {
      throw new Error('telemetry unavailable')
    })

    await expect(client.getBooleanDetails('root', false, { targetingKey: 'subject' })).resolves.toMatchObject({
      value: true,
      variant: 'on',
    })
    expect(dependencyEvaluationChannel.publish).toHaveBeenCalledTimes(2)
    expect(exposureChannel.publish.mock.calls.map(([event]) => (event as ExposureEvent).flag.key)).toEqual([
      'first',
      'second',
      'root',
    ])
  })

  it('keeps concurrent root evaluation batches isolated', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const dependencyEvaluationChannel = channel<DependencyEvaluationEvent>()
    const provider = providerWithDependencyEvaluations(exposureChannel, dependencyEvaluationChannel)
    provider.setConfiguration(
      configuration({
        'root-a': dependentFlag('root-a', ['leaf-a']),
        'leaf-a': booleanFlag('leaf-a'),
        'root-b': dependentFlag('root-b', ['leaf-b']),
        'leaf-b': booleanFlag('leaf-b'),
      })
    )
    const client = await clientFor(provider)

    await Promise.all([
      client.getBooleanDetails('root-a', false, { targetingKey: 'subject-a' }),
      client.getBooleanDetails('root-b', false, { targetingKey: 'subject-b' }),
    ])

    expect(
      dependencyEvaluationChannel.publish.mock.calls.map(([published]) => {
        const event = published as DependencyEvaluationEvent
        return [event.context.targetingKey, event.details.flagKey]
      })
    ).toEqual(
      expect.arrayContaining([
        ['subject-a', 'leaf-a'],
        ['subject-b', 'leaf-b'],
      ])
    )
    expect(dependencyEvaluationChannel.publish).toHaveBeenCalledTimes(2)
  })

  it('publishes exposures when the evaluation context cannot be cloned', async () => {
    const exposureChannel = channel<ExposureEvent>()
    exposureChannel.publish.mockImplementation((published) => {
      const event = published as ExposureEvent
      if (event.flag.key === 'leaf') {
        const profile = event.subject.attributes.profile as { tier: string }
        profile.tier = 'mutated by subscriber'
        const evaluatedAt = event.subject.attributes.evaluatedAt as Date
        evaluatedAt.setUTCFullYear(2030)
      }
    })
    const provider = new DatadogNodeServerProvider({ exposureChannel })
    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['leaf']),
        leaf: booleanFlag('leaf'),
      })
    )
    const client = await clientFor(provider)
    // Untyped JavaScript callers can supply values outside EvaluationContextValue.
    const sharedProfile = { tier: 'gold' }
    const evaluatedAt = new Date('2026-10-07T12:00:00Z')
    const context = {
      targetingKey: 'subject',
      profile: sharedProfile,
      backupProfile: sharedProfile,
      repeatedProfiles: [sharedProfile, sharedProfile],
      evaluatedAt,
      backupDate: evaluatedAt,
      callback: (() => true) as unknown as string,
    }

    await client.getBooleanDetails('root', false, context)
    await client.getBooleanDetails('root', false, context)

    expect(exposureChannel.publish.mock.calls.map(([event]) => (event as ExposureEvent).flag.key)).toEqual([
      'leaf',
      'root',
    ])
    expect(context.profile).toEqual({ tier: 'gold' })
    const [leafExposure, rootExposure] = exposureChannel.publish.mock.calls.map(
      ([published]) => published as ExposureEvent
    )
    expect(leafExposure.subject.attributes).toMatchObject({
      profile: { tier: 'mutated by subscriber' },
      backupProfile: { tier: 'gold' },
      repeatedProfiles: [{ tier: 'gold' }, { tier: 'gold' }],
      evaluatedAt: new Date('2030-10-07T12:00:00Z'),
      backupDate: new Date('2026-10-07T12:00:00Z'),
    })
    expect(rootExposure.subject.attributes).toMatchObject({
      profile: { tier: 'gold' },
      backupProfile: { tier: 'gold' },
      repeatedProfiles: [{ tier: 'gold' }, { tier: 'gold' }],
      evaluatedAt: new Date('2026-10-07T12:00:00Z'),
      backupDate: new Date('2026-10-07T12:00:00Z'),
    })
    expect(evaluatedAt).toEqual(new Date('2026-10-07T12:00:00Z'))
    expect(
      exposureChannel.publish.mock.calls.every(
        ([published]) => !('callback' in (published as ExposureEvent).subject.attributes)
      )
    ).toBe(true)
  })

  it.each([
    { dependencyDoLog: false, rootDoLog: false },
    { dependencyDoLog: false, rootDoLog: true },
    { dependencyDoLog: true, rootDoLog: false },
    { dependencyDoLog: true, rootDoLog: true },
  ])(
    'keeps assignment and dependency evaluations when cyclic exposure attributes cannot be cached ($dependencyDoLog, $rootDoLog)',
    async ({ dependencyDoLog, rootDoLog }) => {
      const exposureChannel = channel<ExposureEvent>()
      const dependencyEvaluationChannel = channel<DependencyEvaluationEvent>()
      const provider = providerWithDependencyEvaluations(exposureChannel, dependencyEvaluationChannel)
      const root = dependentFlag('root', ['leaf'])
      const leaf = booleanFlag('leaf')
      root.allocations[0].doLog = rootDoLog
      leaf.allocations[0].doLog = dependencyDoLog
      provider.setConfiguration(configuration({ root, leaf }))
      const client = await clientFor(provider)
      const traits: Record<string, unknown> = {}
      traits.self = traits

      await expect(
        client.getBooleanDetails('root', false, {
          targetingKey: 'subject',
          traits: traits as never,
        })
      ).resolves.toMatchObject({ value: true, variant: 'on' })
      expect(
        dependencyEvaluationChannel.publish.mock.calls.map(
          ([event]) => (event as DependencyEvaluationEvent).details.flagKey
        )
      ).toEqual(['leaf'])
      expect(exposureChannel.publish).not.toHaveBeenCalled()

      await expect(client.getBooleanDetails('root', false, { targetingKey: 'safe-subject' })).resolves.toMatchObject({
        value: true,
        variant: 'on',
      })
      expect(exposureChannel.publish.mock.calls.map(([event]) => (event as ExposureEvent).flag.key)).toEqual([
        ...(dependencyDoLog ? ['leaf'] : []),
        ...(rootDoLog ? ['root'] : []),
      ])
    }
  )

  it('keeps re-entrant root evaluation sessions isolated', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const dependencyEvaluationChannel = channel<DependencyEvaluationEvent>()
    const provider = providerWithDependencyEvaluations(exposureChannel, dependencyEvaluationChannel)
    provider.setConfiguration(
      configuration({
        'root-a': dependentFlag('root-a', ['leaf-a']),
        'leaf-a': booleanFlag('leaf-a'),
        'root-b': dependentFlag('root-b', ['leaf-b']),
        'leaf-b': booleanFlag('leaf-b'),
      })
    )
    const client = await clientFor(provider)

    let nestedEvaluation: Promise<unknown> | undefined
    dependencyEvaluationChannel.publish.mockImplementation((published) => {
      const event = published as DependencyEvaluationEvent
      if (event.details.flagKey === 'leaf-a' && nestedEvaluation === undefined) {
        nestedEvaluation = client.getBooleanDetails('root-b', false, { targetingKey: 'subject-b' })
      }
    })

    await expect(client.getBooleanDetails('root-a', false, { targetingKey: 'subject-a' })).resolves.toMatchObject({
      value: true,
      variant: 'on',
    })
    await expect(nestedEvaluation).resolves.toMatchObject({ value: true, variant: 'on' })

    expect(
      dependencyEvaluationChannel.publish.mock.calls.map(([published]) => {
        const event = published as DependencyEvaluationEvent
        return [event.context.targetingKey, event.details.flagKey]
      })
    ).toEqual([
      ['subject-a', 'leaf-a'],
      ['subject-b', 'leaf-b'],
    ])
    expect(
      exposureChannel.publish.mock.calls.map(([published]) => {
        const event = published as ExposureEvent
        return [event.subject.id, event.flag.key]
      })
    ).toEqual([
      ['subject-a', 'leaf-a'],
      ['subject-a', 'root-a'],
      ['subject-b', 'leaf-b'],
      ['subject-b', 'root-b'],
    ])
  })

  it('rolls back provider exposures and deduplication when a nested dependency fails', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const dependencyEvaluationChannel = channel<DependencyEvaluationEvent>()
    const provider = providerWithDependencyEvaluations(exposureChannel, dependencyEvaluationChannel)
    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['successful', 'parent']),
        successful: booleanFlag('successful'),
        parent: dependentFlag('parent', ['missing']),
      })
    )
    const client = await clientFor(provider)

    await expect(client.getBooleanDetails('root', false, { targetingKey: 'subject' })).resolves.toMatchObject({
      value: false,
      reason: 'ERROR',
      errorCode: 'GENERAL',
      errorMessage: 'prerequisite flag "missing" failed: prerequisite flag is missing',
    })
    expect(
      dependencyEvaluationChannel.publish.mock.calls.map(([published]) => {
        const event = published as DependencyEvaluationEvent
        return [event.details.flagKey, event.details.reason, event.details.errorCode, event.details.errorMessage]
      })
    ).toEqual([
      ['successful', 'STATIC', undefined, undefined],
      ['missing', 'ERROR', 'FLAG_NOT_FOUND', 'prerequisite flag is missing'],
      ['parent', 'ERROR', 'GENERAL', 'prerequisite flag "missing" failed: prerequisite flag is missing'],
    ])
    expect(exposureChannel.publish).not.toHaveBeenCalled()

    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['successful', 'parent']),
        successful: booleanFlag('successful'),
        parent: dependentFlag('parent', ['missing']),
        missing: booleanFlag('missing'),
      })
    )
    await expect(client.getBooleanDetails('root', false, { targetingKey: 'subject' })).resolves.toMatchObject({
      value: true,
      variant: 'on',
    })
    expect(exposureChannel.publish.mock.calls.map(([event]) => (event as ExposureEvent).flag.key)).toEqual([
      'successful',
      'missing',
      'parent',
      'root',
    ])
  })

  it('fails closed without reaching a fallback when a prerequisite has no assignment', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const dependencyEvaluationChannel = channel<DependencyEvaluationEvent>()
    const provider = providerWithDependencyEvaluations(exposureChannel, dependencyEvaluationChannel)
    const prerequisite = booleanFlag('prerequisite')
    prerequisite.allocations = []
    provider.setConfiguration(configuration({ root: dependentFlag('root', ['prerequisite']), prerequisite }))
    const client = await clientFor(provider)

    await expect(client.getBooleanDetails('root', true, { targetingKey: 'subject' })).resolves.toMatchObject({
      value: true,
      reason: 'ERROR',
      errorCode: 'GENERAL',
      errorMessage: 'prerequisite flag "prerequisite" failed: prerequisite flag evaluation returned no variant',
    })
    expect(
      dependencyEvaluationChannel.publish.mock.calls.map(([published]) => {
        const event = published as DependencyEvaluationEvent
        return [event.details.flagKey, event.details.reason, event.details.errorCode]
      })
    ).toEqual([['prerequisite', 'ERROR', 'GENERAL']])
    expect(exposureChannel.publish).not.toHaveBeenCalled()
  })

  it('does not snapshot dependency values without evaluation subscribers', async () => {
    let valueReads = 0
    const value: Record<string, JsonValue> = {}
    Object.defineProperty(value, 'nested', {
      enumerable: true,
      get: () => {
        valueReads += 1
        return true
      },
    })
    const exposureChannel = channel<ExposureEvent>()
    const provider = new DatadogNodeServerProvider({ exposureChannel })
    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['json-prerequisite']),
        'json-prerequisite': jsonFlag('json-prerequisite', value),
      })
    )
    const client = await clientFor(provider)

    await expect(client.getBooleanDetails('root', false, { targetingKey: 'subject' })).resolves.toMatchObject({
      value: true,
      variant: 'on',
    })
    expect(valueReads).toBe(0)
  })

  it('isolates caller and later exposure contexts from telemetry subscriber mutation', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const dependencyEvaluationChannel = channel<DependencyEvaluationEvent>()
    const provider = providerWithDependencyEvaluations(exposureChannel, dependencyEvaluationChannel)
    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['leaf']),
        leaf: booleanFlag('leaf'),
      })
    )
    const client = await clientFor(provider)
    const context = { targetingKey: 'subject', traits: { tier: 'original' } }
    dependencyEvaluationChannel.publish.mockImplementation((published) => {
      const event = published as DependencyEvaluationEvent
      event.context.targetingKey = 'mutated-by-evaluation-subscriber'
      ;(event.context.traits as Record<string, unknown>).tier = 'mutated-by-evaluation-subscriber'
    })
    const seenSubjects: Array<{ id: string; tier: unknown }> = []
    exposureChannel.publish.mockImplementation((published) => {
      const event = published as ExposureEvent
      const traits = event.subject.attributes.traits as Record<string, unknown>
      seenSubjects.push({ id: event.subject.id, tier: traits.tier })
      traits.tier = 'mutated-by-exposure-subscriber'
    })

    await expect(client.getBooleanDetails('root', false, context)).resolves.toMatchObject({
      value: true,
      variant: 'on',
    })
    await expect(client.getBooleanDetails('root', false, context)).resolves.toMatchObject({
      value: true,
      variant: 'on',
    })

    expect(context).toEqual({ targetingKey: 'subject', traits: { tier: 'original' } })
    expect(seenSubjects).toEqual([
      { id: 'subject', tier: 'original' },
      { id: 'subject', tier: 'original' },
    ])
  })

  it('publishes and records no graph exposures when a later application hook fails', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const dependencyEvaluationChannel = channel<DependencyEvaluationEvent>()
    const provider = providerWithDependencyEvaluations(exposureChannel, dependencyEvaluationChannel)
    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['leaf']),
        leaf: booleanFlag('leaf'),
      })
    )
    const client = await clientFor(provider)

    const failed = await client.getBooleanDetails(
      'root',
      false,
      { targetingKey: 'subject' },
      {
        hooks: [
          {
            after: () => {
              throw new Error('application hook failed')
            },
          },
        ],
      }
    )
    expect(failed).toMatchObject({ value: false, reason: 'ERROR', errorCode: 'GENERAL' })
    expect(exposureChannel.publish).not.toHaveBeenCalled()
    expect(dependencyEvaluationChannel.publish).toHaveBeenCalledTimes(1)

    await expect(client.getBooleanDetails('root', false, { targetingKey: 'subject' })).resolves.toMatchObject({
      value: true,
      variant: 'on',
      flagMetadata: { __dd_exposure_cache_hit: false },
    })
    expect(exposureChannel.publish.mock.calls.map(([event]) => (event as ExposureEvent).flag.key)).toEqual([
      'leaf',
      'root',
    ])
  })

  it('preserves dependency evaluations when a hook fails before a later telemetry hook', async () => {
    const exposureChannel = channel<ExposureEvent>()
    const dependencyEvaluationChannel = channel<DependencyEvaluationEvent>()
    const sidecar = new DependencyTelemetrySidecar()
    const provider = new DatadogNodeServerProvider({ exposureChannel, dependencyTelemetrySidecar: sidecar })
    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['leaf']),
        leaf: booleanFlag('leaf'),
      })
    )
    const client = await clientFor(provider)
    const publishDependencyEvaluations = (
      hookContext: { context: EvaluationContext },
      evaluationDetails: EvaluationDetails<FlagValue>
    ) => {
      for (const evaluation of sidecar.takeDependencyEvaluations(
        evaluationDetails.flagMetadata,
        hookContext,
        hookContext.context
      )) {
        dependencyEvaluationChannel.publish({
          context: hookContext.context,
          details: {
            ...evaluation.details,
            flagKey: evaluation.flagKey,
            flagMetadata: evaluation.details.flagMetadata ?? {},
          },
        })
      }
    }
    client.addHooks({
      after: (hookContext, evaluationDetails) => {
        sidecar.associateDependencyEvaluations(hookContext, evaluationDetails.flagMetadata)
        publishDependencyEvaluations(hookContext, evaluationDetails)
      },
      finally: publishDependencyEvaluations,
    })

    const failed = await client.getBooleanDetails(
      'root',
      false,
      { targetingKey: 'subject' },
      {
        hooks: [
          {
            after: () => {
              throw new Error('application hook failed before telemetry')
            },
          },
        ],
      }
    )

    expect(failed).toMatchObject({ value: false, reason: 'ERROR', errorCode: 'GENERAL' })
    expect(
      dependencyEvaluationChannel.publish.mock.calls.map(
        ([event]) => (event as DependencyEvaluationEvent).details.flagKey
      )
    ).toEqual(['leaf'])
    expect(exposureChannel.publish).not.toHaveBeenCalled()
  })

  it('records dependency exposure decisions when the exposure channel has no subscribers', async () => {
    const exposureChannel = channel<ExposureEvent>(false)
    const provider = new DatadogNodeServerProvider({ exposureChannel })
    provider.setConfiguration(
      configuration({
        root: dependentFlag('root', ['leaf']),
        leaf: booleanFlag('leaf'),
      })
    )
    const client = await clientFor(provider)

    await expect(client.getBooleanDetails('root', false, { targetingKey: 'subject' })).resolves.toMatchObject({
      value: true,
      flagMetadata: { __dd_exposure_cache_hit: false },
    })
    expect(exposureChannel.publish).not.toHaveBeenCalled()

    Object.defineProperty(exposureChannel, 'hasSubscribers', { value: true })
    await expect(client.getBooleanDetails('root', false, { targetingKey: 'subject' })).resolves.toMatchObject({
      value: true,
      flagMetadata: { __dd_exposure_cache_hit: true },
    })
    expect(exposureChannel.publish).not.toHaveBeenCalled()
  })
})

function channel<T>(hasSubscribers = true): jest.Mocked<Channel<T, T>> {
  return {
    hasSubscribers,
    publish: jest.fn(),
    subscribe: jest.fn(),
    unsubscribe: jest.fn(),
    bindStore: jest.fn(),
    unbindStore: jest.fn(),
    runStores: jest.fn(),
    name: 'test-channel',
  } as jest.Mocked<Channel<T, T>>
}

function configuration(flags: Record<string, Flag>): UniversalFlagConfigurationV1 {
  return {
    createdAt: '2026-10-07T12:00:00Z',
    format: 'SERVER',
    environment: { name: 'test' },
    flags,
  }
}

function booleanFlag(key: string): Flag {
  return {
    key,
    enabled: true,
    variationType: 'BOOLEAN',
    variations: { on: { key: 'on', value: true }, off: { key: 'off', value: false } },
    allocations: [{ key: `${key}-allocation`, doLog: true, rules: [], splits: [{ variationKey: 'on', shards: [] }] }],
  }
}

function jsonFlag(key: string, value: Record<string, JsonValue>): Flag {
  return {
    key,
    enabled: true,
    variationType: 'JSON',
    variations: { on: { key: 'on', value } },
    allocations: [{ key: `${key}-allocation`, doLog: true, rules: [], splits: [{ variationKey: 'on', shards: [] }] }],
  }
}

function dependentFlag(key: string, dependencies: string[]): Flag {
  return {
    key,
    enabled: true,
    variationType: 'BOOLEAN',
    variations: { on: { key: 'on', value: true }, off: { key: 'off', value: false } },
    allocations: [
      {
        key: `${key}-targeted`,
        doLog: true,
        rules: [
          {
            conditions: dependencies.map((dependency) => ({
              flagEvaluation: { key: dependency },
              operator: OperatorType.ONE_OF,
              value: ['on'],
            })),
          },
        ],
        splits: [{ variationKey: 'on', shards: [] }],
      },
      { key: `${key}-default`, doLog: true, rules: [], splits: [{ variationKey: 'off', shards: [] }] },
    ],
  }
}
