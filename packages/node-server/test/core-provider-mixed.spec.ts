import { evaluate, type FlagsConfiguration } from '@datadog/flagging-core'
import { OpenFeature, ProviderEvents, ServerProviderStatus } from '@openfeature/server-sdk'
import rulesWire from '../../browser/test/data/rules-v1-wire.json'
import {
  configurationFromString,
  DatadogCoreProvider,
  ExperimentationOptOutMode,
  precomputeConfiguration,
} from '../src/rules-based'

const context = { targetingKey: 'subject', country: 'US' }
const otherContext = { ...context, targetingKey: 'other-subject' }
const optedOutContext = { ...context, dd_experimentation_opt_out_at: '2026-01-01T00:00:00Z' }

function rules(value = true): FlagsConfiguration {
  const configuration = configurationFromString(JSON.stringify(rulesWire))
  configuration.rules!.response.flags['test-flag'].variations[0].value = { case: 'booleanValue', value }
  return configuration
}

function mixed(): FlagsConfiguration {
  return { ...rules(), ...precomputeConfiguration(rules(false), context) }
}

function clientFor(provider: DatadogCoreProvider) {
  OpenFeature.setProvider(provider)
  return OpenFeature.getClient()
}

describe('DatadogCoreProvider mixed configuration', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    OpenFeature.setLogger({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() })
  })

  afterEach(async () => {
    await OpenFeature.clearProviders()
    OpenFeature.clearHooks()
    OpenFeature.clearHandlers()
    expect(jest.getTimerCount()).toBe(0)
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('retains both capabilities and selects matching assignments independently for each invocation', async () => {
    const configuration = mixed()
    const provider = new DatadogCoreProvider({ configuration })
    const client = clientFor(provider)
    expect(client.providerStatus).toBe(ServerProviderStatus.READY)
    const copy = provider.getConfiguration()
    expect(copy.rules).toBeDefined()
    expect(copy.precomputed).toBeDefined()
    configuration.rules!.response.flags = {}
    configuration.precomputed!.response.data.attributes.flags = {}
    copy.rules!.response.flags = {}
    copy.precomputed!.context!.country = 'CA'

    await expect(
      Promise.all([context, otherContext, context].map((ctx) => client.getBooleanValue('test-flag', true, ctx)))
    ).resolves.toEqual([false, true, false])

    const next = { ...rules(false), ...precomputeConfiguration(rules(), context) }
    provider.setConfiguration(next)
    next.rules!.response.flags = {}
    next.precomputed!.response.data.attributes.flags = {}
    await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
    await expect(client.getBooleanValue('test-flag', true, otherContext)).resolves.toBe(false)
    expect(provider.getConfiguration().precomputed).toBeDefined()
  })

  it.each([
    [ExperimentationOptOutMode.Disabled, ExperimentationOptOutMode.Disabled, context, context],
    [ExperimentationOptOutMode.Disabled, ExperimentationOptOutMode.Disabled, context, otherContext],
    [ExperimentationOptOutMode.Immediate, ExperimentationOptOutMode.Immediate, optedOutContext, optedOutContext],
    [ExperimentationOptOutMode.Disabled, ExperimentationOptOutMode.Immediate, optedOutContext, optedOutContext],
    [ExperimentationOptOutMode.Immediate, ExperimentationOptOutMode.Disabled, optedOutContext, optedOutContext],
    [
      ExperimentationOptOutMode.Disabled,
      ExperimentationOptOutMode.Immediate,
      context,
      { ...context, dd_experimentation_opt_out_at: 'invalid' },
    ],
  ] as const)(
    'matches shared selection with snapshot policy %s, provider policy %s, snapshot context %j and invocation %j',
    async (snapshotMode, providerMode, snapshotContext, invocationContext) => {
      const configuration = {
        ...rules(),
        ...precomputeConfiguration(rules(false), snapshotContext, { experimentationOptOutMode: snapshotMode }),
      }
      const expected = evaluate(configuration, 'boolean', 'test-flag', false, invocationContext, console, providerMode)
      const client = clientFor(new DatadogCoreProvider({ configuration, experimentationOptOutMode: providerMode }))
      const actual = await client.getBooleanDetails('test-flag', false, invocationContext)
      expect(actual.value).toBe(expected.value)
      expect(actual.variant).toBe(expected.variant)
      expect(actual.reason).toBe(expected.reason)
      expect(actual.errorCode).toBe(expected.errorCode)
      expect(actual.flagMetadata.__dd_do_log).toBe(expected.flagMetadata?.__dd_do_log)
    }
  )

  it.each(['rules', 'precomputed'] as const)(
    'keeps a usable sibling when the %s capability is malformed or throws during access',
    async (capability) => {
      for (const failure of ['malformed', 'accessor']) {
        const configuration = mixed()
        Object.defineProperty(configuration, capability, {
          configurable: true,
          enumerable: true,
          ...(failure === 'malformed'
            ? { value: {} }
            : {
                get() {
                  throw new Error('private configuration data')
                },
              }),
        })
        const provider = new DatadogCoreProvider({ configuration })
        const client = clientFor(provider)
        expect(provider.getConfiguration()[capability]).toBeUndefined()
        await expect(client.getBooleanValue('test-flag', capability === 'rules', context)).resolves.toBe(
          capability !== 'rules'
        )
        provider.setConfiguration(configuration)
        await expect(client.getBooleanValue('test-flag', capability === 'rules', context)).resolves.toBe(
          capability !== 'rules'
        )
      }
    }
  )

  it('uses rules when a precomputed stored context is invalid, without sharing its assignments', async () => {
    const configuration = mixed()
    configuration.precomputed!.context = { ...context, score: Number.NaN }
    const provider = new DatadogCoreProvider({ configuration })
    const client = clientFor(provider)
    expect(provider.getConfiguration().precomputed).toBeUndefined()
    await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
  })

  it('does not fall through to rules for a missing flag in the selected precomputed capability', async () => {
    const configuration = mixed()
    configuration.precomputed!.response.data.attributes.flags = {}
    const client = clientFor(new DatadogCoreProvider({ configuration }))
    await expect(client.getBooleanDetails('test-flag', false, context)).resolves.toMatchObject({
      value: false,
      errorCode: 'FLAG_NOT_FOUND',
    })
    await expect(client.getBooleanValue('test-flag', false, otherContext)).resolves.toBe(true)
  })

  it('preserves the shared semantics of context-agnostic assignments when rules are also present', async () => {
    const configuration = mixed()
    delete configuration.precomputed!.context
    const client = clientFor(new DatadogCoreProvider({ configuration }))
    for (const invocation of [context, otherContext, {}]) {
      await expect(client.getBooleanValue('test-flag', true, invocation)).resolves.toBe(false)
    }
  })

  it('keeps both active capabilities after rejecting an unusable replacement', async () => {
    const provider = new DatadogCoreProvider({ configuration: mixed() })
    const client = clientFor(provider)
    const changed = jest.fn()
    const error = jest.fn()
    provider.events.addHandler(ProviderEvents.ConfigurationChanged, changed)
    provider.events.addHandler(ProviderEvents.Error, error)
    expect(() => provider.setConfiguration({ rulesError: 'bad rules', precomputedError: 'bad assignments' })).toThrow(
      TypeError
    )
    expect(client.providerStatus).toBe(ServerProviderStatus.READY)
    expect(changed).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
    await expect(client.getBooleanValue('test-flag', true, context)).resolves.toBe(false)
    await expect(client.getBooleanValue('test-flag', false, otherContext)).resolves.toBe(true)
  })
})
