import { display } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import { configurationFromString } from '@datadog/flagging-core/rules-based'
import type { EvaluationContext, Logger } from '@openfeature/core'
import {
  InvalidContextError,
  OpenFeature,
  ProviderEvents,
  ProviderNotReadyError,
  ProviderStatus,
} from '@openfeature/web-sdk'
import { DatadogCoreProvider } from '../../src/openfeature/core-provider'
import { ExperimentationOptOutMode } from '../../src/openfeature/experimentation-opt-out'
import precomputedWire from '../data/precomputed-v1-wire.json'
import rulesWire from '../data/rules-v1-wire.json'

const logger: Logger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}

const rulesConfiguration = configurationFromString(JSON.stringify(rulesWire))
const decodedPrecomputedConfiguration = configurationFromString(JSON.stringify(precomputedWire))

const precomputedConfiguration: FlagsConfiguration = {
  precomputed: {
    context: { targetingKey: 'static-user', plan: 'free' },
    response: {
      data: {
        attributes: {
          createdAt: '2026-07-06T23:01:56.822Z',
          flags: {
            'static-flag': {
              allocationKey: 'static-allocation',
              variationKey: 'static-variation',
              variationType: 'string',
              variationValue: 'static-value',
              reason: 'TARGETING_MATCH',
              doLog: true,
            },
          },
        },
      },
    },
  },
}

function providerWithConfiguration(configuration: FlagsConfiguration): DatadogCoreProvider {
  const provider = new DatadogCoreProvider()
  provider.setConfiguration(configuration)
  return provider
}

describe('DatadogCoreProvider', () => {
  it('has core provider metadata', () => {
    const provider = providerWithConfiguration(rulesConfiguration)

    expect(provider.metadata).toEqual({ name: 'datadog-core' })
    expect(provider.runsOn).toBe('client')
  })

  it('evaluates rules locally with the supplied context', async () => {
    const provider = providerWithConfiguration(rulesConfiguration)

    await provider.initialize({ targetingKey: 'user-1', country: 'CA' })

    expect(
      provider.resolveBooleanEvaluation('test-flag', false, { targetingKey: 'user-1', country: 'CA' }, logger)
    ).toMatchObject({
      value: true,
      variant: 'on',
      reason: 'SPLIT',
      flagMetadata: {
        allocationKey: 'fallback',
        doLog: false,
      },
    })

    await provider.onContextChange({ targetingKey: 'user-1', country: 'CA' }, { targetingKey: 'user-1', country: 'US' })

    expect(
      provider.resolveBooleanEvaluation('test-flag', false, { targetingKey: 'user-1', country: 'US' }, logger)
    ).toMatchObject({
      value: true,
      variant: 'on',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        allocationKey: 'allocation',
        doLog: true,
      },
    })
  })

  it('excludes the reserved assignment token from local targeting rules', async () => {
    const configuration = configurationFromString(JSON.stringify(rulesWire))
    const response = configuration.rules!.response
    response.strings[response.strings.indexOf('country')] = 'dd_assignment_token'
    const provider = providerWithConfiguration(configuration)
    const context = Object.freeze({ targetingKey: 'user-1', dd_assignment_token: 'US' })
    await provider.initialize(context)
    expect(provider.resolveBooleanEvaluation('test-flag', false, context, logger)).toMatchObject({
      reason: 'SPLIT',
      flagMetadata: { allocationKey: 'fallback' },
    })
    expect(context.dd_assignment_token).toBe('US')
  })

  it('stays ready and evaluates valid rules when the precomputed branch is invalid', async () => {
    const provider = providerWithConfiguration({
      precomputedError: 'Malformed precomputed data',
      rules: rulesConfiguration.rules,
    })
    const context = { targetingKey: 'user-1', country: 'US' }

    await expect(provider.initialize(context)).resolves.toBeUndefined()
    expect(provider.resolveBooleanEvaluation('test-flag', false, context, logger)).toMatchObject({
      value: true,
      variant: 'on',
      reason: 'TARGETING_MATCH',
    })
  })

  it('stays ready with matching precomputed data when the rules branch is invalid', async () => {
    const provider = providerWithConfiguration({
      ...precomputedConfiguration,
      rulesError: 'Malformed rules data',
    })
    const context = { targetingKey: 'static-user', plan: 'free' }

    await expect(provider.initialize(context)).resolves.toBeUndefined()
    expect(provider.resolveStringEvaluation('static-flag', 'default', context, logger)).toMatchObject({
      value: 'static-value',
      variant: 'static-variation',
    })
  })

  it('uses a rules parse error when mismatched precomputed data cannot fall back to rules', async () => {
    const provider = providerWithConfiguration({
      ...precomputedConfiguration,
      rulesError: 'Malformed rules data',
    })
    const context = { targetingKey: 'other-user' }

    await expect(provider.initialize(context)).rejects.toMatchObject({ code: 'PARSE_ERROR' })
    expect(provider.resolveStringEvaluation('static-flag', 'default', context, logger)).toEqual({
      flagMetadata: { __dd_eval_timestamp_ms: expect.any(Number), __dd_observe_full_evaluation_data: false },
      value: 'default',
      reason: 'ERROR',
      errorCode: 'PARSE_ERROR',
      errorMessage: 'Malformed rules data',
    })
  })

  it('uses precomputed configuration only when the context matches', async () => {
    const provider = providerWithConfiguration(precomputedConfiguration)

    await provider.initialize({ targetingKey: 'static-user', plan: 'free' })

    expect(
      provider.resolveStringEvaluation('static-flag', 'default', { targetingKey: 'static-user', plan: 'free' }, logger)
    ).toMatchObject({
      value: 'static-value',
      variant: 'static-variation',
      reason: 'TARGETING_MATCH',
    })
  })

  it('treats an empty initialization context literally', async () => {
    const provider = providerWithConfiguration(decodedPrecomputedConfiguration)

    await expect(provider.initialize({})).rejects.toBeInstanceOf(InvalidContextError)

    expect(provider.resolveStringEvaluation('string-flag', 'default', {}, logger)).toEqual({
      flagMetadata: { __dd_eval_timestamp_ms: expect.any(Number), __dd_observe_full_evaluation_data: false },
      value: 'default',
      reason: 'ERROR',
      errorCode: 'INVALID_CONTEXT',
      errorMessage: 'Precomputed flags configuration does not match the current context',
    })
  })

  it('does not replace a context containing only undefined values with the embedded context', async () => {
    const provider = providerWithConfiguration(precomputedConfiguration)
    const emptyContext = { targetingKey: undefined } as unknown as EvaluationContext

    await expect(provider.initialize(emptyContext)).rejects.toBeInstanceOf(InvalidContextError)

    expect(provider.resolveStringEvaluation('static-flag', 'default', emptyContext, logger)).toEqual({
      flagMetadata: { __dd_eval_timestamp_ms: expect.any(Number), __dd_observe_full_evaluation_data: false },
      value: 'default',
      reason: 'ERROR',
      errorCode: 'INVALID_CONTEXT',
      errorMessage: 'Precomputed flags configuration does not match the current context',
    })
  })

  it('throws for precomputed-only context changes that do not match the configuration', async () => {
    const provider = providerWithConfiguration(precomputedConfiguration)

    await provider.initialize({ targetingKey: 'static-user', plan: 'free' })

    expect(() => {
      provider.onContextChange(
        { targetingKey: 'static-user', plan: 'free' },
        { targetingKey: 'other-user', plan: 'free' }
      )
    }).toThrow(InvalidContextError)

    expect(
      provider.resolveStringEvaluation('static-flag', 'default', { targetingKey: 'other-user', plan: 'free' }, logger)
    ).toEqual({
      flagMetadata: { __dd_eval_timestamp_ms: expect.any(Number), __dd_observe_full_evaluation_data: false },
      value: 'default',
      reason: 'ERROR',
      errorCode: 'INVALID_CONTEXT',
      errorMessage: 'Precomputed flags configuration does not match the current context',
    })
  })

  it('uses rules-based configuration when precomputed context does not match', async () => {
    const provider = providerWithConfiguration({
      ...rulesConfiguration,
      precomputed: precomputedConfiguration.precomputed,
    })

    await provider.initialize({ targetingKey: 'other-user', country: 'US' })

    expect(
      provider.resolveBooleanEvaluation('test-flag', false, { targetingKey: 'other-user', country: 'US' }, logger)
    ).toMatchObject({
      value: true,
      variant: 'on',
      reason: 'TARGETING_MATCH',
    })
  })

  it('accepts configuration before registration and validates it against the initialization context', async () => {
    const provider = new DatadogCoreProvider()
    const errorHandler = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, errorHandler)
    provider.events.addHandler(ProviderEvents.Ready, errorHandler)
    provider.events.addHandler(ProviderEvents.ConfigurationChanged, errorHandler)

    expect(provider.setConfiguration(precomputedConfiguration)).toBe(true)
    expect(provider.setConfiguration({ precomputedError: 'Malformed precomputed data' })).toBe(false)
    expect(provider.getConfiguration()).toBe(precomputedConfiguration)

    expect(errorHandler).not.toHaveBeenCalled()
    try {
      await expect(
        OpenFeature.setProviderAndWait('core-provider-ordering', provider, {
          targetingKey: 'static-user',
          plan: 'free',
        })
      ).resolves.toBeUndefined()
      expect(errorHandler).not.toHaveBeenCalled()
    } finally {
      await OpenFeature.clearProviders()
    }
  })

  it('emits Ready when setConfiguration recovers from an invalid configuration', async () => {
    const provider = new DatadogCoreProvider()
    const readyHandler = jest.fn()
    const changedHandler = jest.fn()
    provider.events.addHandler(ProviderEvents.Ready, readyHandler)
    provider.events.addHandler(ProviderEvents.ConfigurationChanged, changedHandler)
    await expect(provider.initialize({})).rejects.toMatchObject({ code: 'PROVIDER_NOT_READY' })

    provider.setConfiguration(rulesConfiguration)

    expect(readyHandler).toHaveBeenCalledTimes(1)
    expect(changedHandler).toHaveBeenCalledTimes(1)
  })

  it('emits ConfigurationChanged for replacement configuration', async () => {
    const provider = providerWithConfiguration(rulesConfiguration)
    const changedHandler = jest.fn()
    await provider.initialize({})
    provider.events.addHandler(ProviderEvents.ConfigurationChanged, changedHandler)

    provider.setConfiguration({
      rules: {
        ...rulesConfiguration.rules!,
        etag: 'new-rules-etag',
      },
    })

    expect(changedHandler).toHaveBeenCalledTimes(1)
  })

  it.each([
    {},
    configurationFromString('not-json'),
    configurationFromString('{"version":999}'),
    configurationFromString('{"version":1,"rules":{"response":"not-base64!"}}'),
    configurationFromString('{"version":1,"precomputed":{"response":"not-json"}}'),
    null,
    undefined,
  ])('retains the active configuration and lifecycle state after rejecting %p', async (invalid) => {
    const provider = providerWithConfiguration(rulesConfiguration)
    const context = { targetingKey: 'user-1', country: 'US' }
    const events = jest.fn()
    await OpenFeature.setProviderAndWait('core-replacement', provider, context)
    const client = OpenFeature.getClient('core-replacement')
    const initial = client.getBooleanDetails('test-flag', false)
    const warning = jest.spyOn(display, 'warn')
    for (const type of [ProviderEvents.Error, ProviderEvents.Ready, ProviderEvents.ConfigurationChanged]) {
      provider.events.addHandler(type, events)
    }
    try {
      expect(provider.setConfiguration(invalid as FlagsConfiguration)).toBe(false)
      expect(warning).toHaveBeenLastCalledWith(
        'DatadogCoreProvider rejected a configuration with no decoded capability; active configuration unchanged'
      )
      expect(provider.getConfiguration()).toBe(rulesConfiguration)
      expect(client.providerStatus).toBe(ProviderStatus.READY)
      expect(events).not.toHaveBeenCalled()
      expect(client.getBooleanDetails('test-flag', false)).toMatchObject({
        value: true,
        variant: initial.variant,
        flagMetadata: { __dd_core_configuration_id: initial.flagMetadata?.__dd_core_configuration_id },
      })
      const replacement = { rules: { ...rulesConfiguration.rules!, etag: 'replacement' } }
      expect(provider.setConfiguration(replacement)).toBe(true)
      expect(provider.getConfiguration()).toBe(replacement)
    } finally {
      warning.mockRestore()
      await OpenFeature.clearProviders()
      await OpenFeature.clearContext('core-replacement')
    }
  })

  it('rejects malformed initial configuration without installing it or emitting lifecycle events', async () => {
    const provider = new DatadogCoreProvider()
    const errorHandler = jest.fn()
    provider.events.addHandler(ProviderEvents.Error, errorHandler)
    expect(provider.setConfiguration({ rulesError: 'Malformed rules data' })).toBe(false)

    expect(provider.getConfiguration()).toBeUndefined()
    expect(errorHandler).not.toHaveBeenCalled()
    await expect(provider.initialize({})).rejects.toMatchObject({ code: 'PROVIDER_NOT_READY' })
    expect(provider.resolveBooleanEvaluation('missing-flag', true, {}, logger)).toEqual({
      flagMetadata: { __dd_eval_timestamp_ms: expect.any(Number), __dd_observe_full_evaluation_data: false },
      value: true,
      reason: 'ERROR',
      errorCode: 'PROVIDER_NOT_READY',
      errorMessage: 'No flags configuration has been set',
    })
  })

  it('includes the decode reasons and retention action in rejection diagnostics', () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const provider = new DatadogCoreProvider({ debugMode: true })
      const configuration = {
        configurationError: 'Malformed configuration wire',
        rulesError: 'Malformed rules data',
        precomputedError: 'Malformed precomputed data',
      }
      expect(provider.setConfiguration(configuration)).toBe(false)
      const records = log.mock.calls.map(([line]) => JSON.parse(String(line).slice('[Datadog Feature Flags] '.length)))
      expect(records.find((record) => record.event === 'configuration.rejected')).toMatchObject({
        details: {
          reason: 'no_decoded_capability',
          stage: 'installation',
          action: 'retain_previous_configuration',
          ...configuration,
        },
      })
    } finally {
      log.mockRestore()
    }
  })

  it('retains a ready configuration when validating a hand-built replacement throws', async () => {
    const provider = providerWithConfiguration(rulesConfiguration)
    const context = { targetingKey: 'user-1', country: 'US' }
    const events = jest.fn()
    await OpenFeature.setProviderAndWait('core-throwing-replacement', provider, context)
    const client = OpenFeature.getClient('core-throwing-replacement')
    const initial = client.getBooleanDetails('test-flag', false)
    for (const type of [ProviderEvents.Error, ProviderEvents.Ready, ProviderEvents.ConfigurationChanged]) {
      provider.events.addHandler(type, events)
    }
    try {
      expect(() => provider.setConfiguration({ precomputed: { response: {} } } as FlagsConfiguration)).toThrow()
      expect(provider.getConfiguration()).toBe(rulesConfiguration)
      expect(events).not.toHaveBeenCalled()
      expect(client.providerStatus).toBe(ProviderStatus.READY)
      expect(client.getBooleanDetails('test-flag', false)).toMatchObject({
        value: true,
        flagMetadata: { __dd_core_configuration_id: initial.flagMetadata?.__dd_core_configuration_id },
      })
    } finally {
      await OpenFeature.clearProviders()
      await OpenFeature.clearContext('core-throwing-replacement')
    }
  })

  it('returns provider not ready when no evaluatable configuration is available', () => {
    const provider = new DatadogCoreProvider()

    expect(provider.resolveBooleanEvaluation('missing-flag', true, {}, logger)).toEqual({
      flagMetadata: { __dd_eval_timestamp_ms: expect.any(Number), __dd_observe_full_evaluation_data: false },
      value: true,
      reason: 'ERROR',
      errorCode: 'PROVIDER_NOT_READY',
      errorMessage: 'No flags configuration has been set',
    })
  })

  it('throws ProviderNotReadyError when initialized without evaluatable configuration', async () => {
    const provider = new DatadogCoreProvider()

    await expect(provider.initialize({})).rejects.toBeInstanceOf(ProviderNotReadyError)
  })
})

describe('DatadogCoreProvider precomputed lifecycle', () => {
  beforeEach(async () => {
    await OpenFeature.clearProviders()
    await OpenFeature.clearContext()
    OpenFeature.clearHandlers()
  })

  afterEach(async () => {
    await OpenFeature.clearProviders()
    await OpenFeature.clearContext()
    OpenFeature.clearHandlers()
  })

  it('rejects another-context snapshots and still accepts a usable rules sibling', async () => {
    const provider = providerWithConfiguration(rulesConfiguration)
    const context = { targetingKey: 'user-1', country: 'US' }
    await OpenFeature.setProviderAndWait(provider, context)
    const client = OpenFeature.getClient()
    const initial = client.getBooleanDetails('test-flag', false)
    const events: ProviderEvents[] = []
    for (const type of [ProviderEvents.Error, ProviderEvents.Ready, ProviderEvents.ConfigurationChanged]) {
      provider.events.addHandler(type, () => events.push(type))
    }

    expect(provider.setConfiguration(precomputedConfiguration)).toBe(false)
    expect(provider.getConfiguration()).toBe(rulesConfiguration)
    expect(client.providerStatus).toBe(ProviderStatus.READY)
    expect(events).toEqual([])
    expect(OpenFeature.getContext()).toEqual(context)
    expect(client.getBooleanDetails('test-flag', false)).toMatchObject({
      value: true,
      variant: initial.variant,
      flagMetadata: { __dd_core_configuration_id: initial.flagMetadata?.__dd_core_configuration_id },
    })

    const mixed = { ...precomputedConfiguration, rules: rulesConfiguration.rules }
    expect(provider.setConfiguration(mixed)).toBe(true)
    expect(provider.getConfiguration()).toBe(mixed)
    expect(events).toEqual([ProviderEvents.ConfigurationChanged])
    expect(client.providerStatus).toBe(ProviderStatus.READY)
    expect(client.getBooleanValue('test-flag', false)).toBe(true)

    await OpenFeature.setContext(precomputedConfiguration.precomputed!.context!)
    expect(client.getStringValue('static-flag', 'default')).toBe('static-value')
  })

  it('preserves a context error on rejection and recovers with a matching replacement', async () => {
    const provider = providerWithConfiguration(precomputedConfiguration)
    await OpenFeature.setProviderAndWait(provider, precomputedConfiguration.precomputed!.context!)
    const client = OpenFeature.getClient()
    const context = { targetingKey: 'other-user', plan: 'free' }
    await OpenFeature.setContext(context)
    expect(client.providerStatus).toBe(ProviderStatus.ERROR)
    const events: ProviderEvents[] = []
    for (const type of [ProviderEvents.Error, ProviderEvents.Ready, ProviderEvents.ConfigurationChanged]) {
      provider.events.addHandler(type, () => events.push(type))
    }

    expect(provider.setConfiguration(precomputedConfiguration)).toBe(false)
    expect(provider.setConfiguration({})).toBe(false)
    expect(provider.getConfiguration()).toBe(precomputedConfiguration)
    expect(OpenFeature.getContext()).toEqual(context)
    expect(client.providerStatus).toBe(ProviderStatus.ERROR)
    expect(events).toEqual([])

    const replacement = {
      precomputed: { ...precomputedConfiguration.precomputed!, context },
    }
    expect(provider.setConfiguration(replacement)).toBe(true)
    expect(provider.getConfiguration()).toBe(replacement)
    expect(events).toEqual([ProviderEvents.Ready, ProviderEvents.ConfigurationChanged])
    expect(client.providerStatus).toBe(ProviderStatus.READY)
    expect(client.getStringDetails('static-flag', 'default')).toMatchObject({ value: 'static-value' })
  })

  it('retains usable rules when an opt-out snapshot lacks acknowledgement', async () => {
    const context = {
      ...precomputedConfiguration.precomputed!.context,
      dd_experimentation_opt_out_at: '2026-10-01T00:00:00Z',
    }
    const provider = new DatadogCoreProvider({ experimentationOptOutMode: ExperimentationOptOutMode.Immediate })
    provider.setConfiguration(rulesConfiguration)
    await OpenFeature.setProviderAndWait(provider, context)
    const client = OpenFeature.getClient()
    const initial = client.getBooleanDetails('test-flag', false)
    const events = jest.fn()
    for (const type of [ProviderEvents.Error, ProviderEvents.Ready, ProviderEvents.ConfigurationChanged]) {
      provider.events.addHandler(type, events)
    }
    const unacknowledged = {
      precomputed: { ...precomputedConfiguration.precomputed!, context },
    }

    expect(provider.setConfiguration(unacknowledged)).toBe(false)
    expect(provider.getConfiguration()).toBe(rulesConfiguration)
    expect(OpenFeature.getContext()).toEqual(context)
    expect(events).not.toHaveBeenCalled()
    expect(client.providerStatus).toBe(ProviderStatus.READY)
    expect(client.getBooleanDetails('test-flag', false)).toMatchObject({
      value: initial.value,
      variant: initial.variant,
      flagMetadata: { __dd_core_configuration_id: initial.flagMetadata?.__dd_core_configuration_id },
    })
  })

  it('treats a cleared OpenFeature context as an empty context', async () => {
    const provider = providerWithConfiguration(precomputedConfiguration)
    const matchingContext = { targetingKey: 'static-user', plan: 'free' }
    await OpenFeature.setProviderAndWait(provider, matchingContext)
    const client = OpenFeature.getClient()

    expect(client.getStringValue('static-flag', 'default')).toBe('static-value')

    await OpenFeature.clearContext()

    const errorHandler = jest.fn()
    OpenFeature.addHandler(ProviderEvents.Error, errorHandler)
    expect(errorHandler).toHaveBeenCalledTimes(1)
    expect(client.getStringDetails('static-flag', 'default')).toMatchObject({
      value: 'default',
      reason: 'ERROR',
      errorCode: 'INVALID_CONTEXT',
    })

    await OpenFeature.setContext(matchingContext)

    const readyHandler = jest.fn()
    OpenFeature.addHandler(ProviderEvents.Ready, readyHandler)

    expect(readyHandler).toHaveBeenCalledTimes(1)
    expect(client.getStringValue('static-flag', 'default')).toBe('static-value')
  })
})
