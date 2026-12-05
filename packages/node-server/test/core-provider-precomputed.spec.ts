import { createHash } from 'node:crypto'
import type { Channel } from 'node:diagnostics_channel'
import {
  type ExposureEvent,
  evaluatePrecomputedConfiguration,
  FlagEvaluationAggregator,
  type FlagsConfiguration,
  parsePrecomputedConfigurationResponse,
} from '@datadog/flagging-core'
import { type EvaluationContext, OpenFeature, ProviderEvents, ServerProviderStatus } from '@openfeature/server-sdk'
import rulesWire from '../../browser/test/data/rules-v1-wire.json'
import {
  configurationFromString,
  configurationToString,
  DatadogCoreProvider,
  ExperimentationOptOutMode,
  fetchRulesConfiguration,
  precomputeConfiguration,
} from '../src/rules-based'

const context = { targetingKey: 'user-1', country: 'US' }

function rules(): FlagsConfiguration {
  return configurationFromString(JSON.stringify(rulesWire))
}

function precomputed(): FlagsConfiguration {
  return precomputeConfiguration(rules(), context)
}

function numericPrecomputed(source: string): FlagsConfiguration {
  const configuration = precomputed()
  const flags = configuration.precomputed!.response.data.attributes.flags
  flags.numeric = { ...flags['test-flag'], variationType: 'number', variationValue: 0 }
  const wire = JSON.parse(configurationToString(configuration))
  // Preserve the JSON number token instead of rounding or overflowing it in JavaScript first.
  wire.precomputed.response = wire.precomputed.response.replace('"variationValue":0', `"variationValue":${source}`)
  return configurationFromString(JSON.stringify(wire))
}

function clientFor(provider: DatadogCoreProvider) {
  OpenFeature.setProvider(provider)
  return OpenFeature.getClient()
}

function encodeFlagKeys(configuration: FlagsConfiguration): FlagsConfiguration {
  const attributes = configuration.precomputed!.response.data.attributes
  const salt = '00112233445566778899aabbccddeeff'
  attributes.obfuscated = true
  attributes.obfuscation = { scheme: 'flag-key-sha256-v1', salt }
  const encode = (key: string) =>
    createHash('sha256')
      .update('datadog.feature-flags.flag-key.v1\0')
      .update(Buffer.from(salt, 'hex'))
      .update(key)
      .digest('hex')
  attributes.flags = Object.fromEntries(
    Object.entries(attributes.flags).map(([key, assignment]) => [encode(key), assignment])
  )
  if (attributes.flagEvaluationErrors) {
    attributes.flagEvaluationErrors = Object.fromEntries(
      Object.entries(attributes.flagEvaluationErrors).map(([key, error]) => [encode(key), error])
    )
  }
  return configuration
}

describe('DatadogCoreProvider precomputed configuration', () => {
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

  it('fetches server rules, precomputes locally, and evaluates the serialized snapshot without another request', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      expect(new URL(String(url)).pathname).toBe('/api/v2/feature-flagging/config/rules-based/server')
      expect(options?.headers).toMatchObject({ 'dd-api-key': 'test-key' })
      return new Response(Buffer.from(rulesWire.rules.response, 'base64'), {
        headers: { 'Content-Type': 'application/protobuf' },
      })
    })
    const configuration = await fetchRulesConfiguration({
      distributionChannel: 'server',
      apiKey: 'test-key',
      env: 'prod',
    })
    const wire = configurationToString(precomputeConfiguration(configuration, context))
    fetch.mockRejectedValue(new Error('No further network access'))
    const provider = new DatadogCoreProvider({ configuration: configurationFromString(wire) })
    const client = clientFor(provider)

    expect(provider.getConfiguration().rules).toBeUndefined()
    expect(client.providerStatus).toBe(ServerProviderStatus.READY)
    await expect(client.getBooleanDetails('test-flag', false, context)).resolves.toMatchObject({
      value: true,
      variant: 'on',
      reason: 'TARGETING_MATCH',
      flagMetadata: { __dd_allocation_key: 'allocation', __dd_split_serial_id: 7, __dd_do_log: true },
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each<EvaluationContext>([
    { ...context, targetingKey: 'another-user' },
    { ...context, country: 'CA' },
    { ...context, extra: true },
    { country: 'US' },
    {},
  ])('does not reuse a context-bound assignment for %j', async (otherContext) => {
    const client = clientFor(new DatadogCoreProvider({ configuration: precomputed() }))
    await expect(client.getBooleanDetails('test-flag', false, otherContext)).resolves.toMatchObject({
      value: false,
      errorCode: 'INVALID_CONTEXT',
    })
    expect(client.providerStatus).toBe(ServerProviderStatus.READY)
    await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
  })

  it('matches a helper-generated snapshot after an assignment token is added or rotated', async () => {
    const configuration = precomputeConfiguration(rules(), { ...context, dd_assignment_token: 'first-token' })
    const client = clientFor(new DatadogCoreProvider({ configuration }))

    for (const token of [undefined, 'first-token', 'rotated-token']) {
      await expect(
        client.getBooleanDetails('test-flag', false, {
          ...context,
          ...(token === undefined ? {} : { dd_assignment_token: token }),
        })
      ).resolves.toMatchObject({ value: true, reason: 'TARGETING_MATCH' })
    }
  })

  it.each(['value', 'getter', 'cycle'])(
    'discards a stored assignment token before copying snapshots: %s',
    async (kind) => {
      const configuration = precomputed()
      const readToken = jest.fn(() => {
        throw new Error('Discarded credentials must not be read')
      })
      const cycle: Record<string, unknown> = {}
      cycle.self = cycle
      Object.defineProperty(configuration.precomputed!.context!, 'dd_assignment_token', {
        enumerable: true,
        ...(kind === 'getter' ? { get: readToken } : { value: kind === 'cycle' ? cycle : 'secret-token' }),
      })

      const provider = new DatadogCoreProvider({ configuration })
      const client = clientFor(provider)
      expect(provider.getConfiguration().precomputed!.context).toEqual(context)
      provider.setConfiguration(configuration)
      expect(provider.getConfiguration().precomputed!.context).toEqual(context)
      await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
      expect(readToken).not.toHaveBeenCalled()
      expect(Object.prototype.hasOwnProperty.call(configuration.precomputed!.context!, 'dd_assignment_token')).toBe(
        true
      )
    }
  )

  it('retains the shared format semantics for explicitly context-agnostic snapshots', async () => {
    const configuration = precomputed()
    delete configuration.precomputed!.context
    const client = clientFor(new DatadogCoreProvider({ configuration }))
    await expect(client.getBooleanValue('test-flag', false, {})).resolves.toBe(true)
    await expect(client.getBooleanValue('test-flag', false, { targetingKey: 'another-user' })).resolves.toBe(true)
  })

  it.each(['top-level', 'nested'])(
    'preserves detached %s Dates through construction, replacement, and getters',
    async (location) => {
      const date = new Date('2026-01-01T00:00:00Z')
      const datedContext = (value: Date): EvaluationContext => ({
        ...context,
        ...(location === 'top-level' ? { joinedAt: value } : { profile: { dates: [value] } }),
      })
      const configuration = precomputed()
      configuration.precomputed!.context = datedContext(date)
      const originalContext = structuredClone(configuration.precomputed!.context)
      const provider = new DatadogCoreProvider({ configuration })
      const client = clientFor(provider)

      expect(provider.getConfiguration().precomputed!.context).toEqual(originalContext)
      date.setUTCFullYear(2000)
      const copy = provider.getConfiguration().precomputed!.context!
      const copiedDate =
        location === 'top-level' ? (copy.joinedAt as Date) : (copy.profile as { dates: Date[] }).dates[0]
      expect(copiedDate).toBeInstanceOf(Date)
      copiedDate.setUTCFullYear(2001)
      expect(provider.getConfiguration().precomputed!.context).toEqual(originalContext)
      await expect(client.getBooleanDetails('test-flag', false, originalContext)).resolves.toMatchObject({
        value: true,
        reason: 'TARGETING_MATCH',
      })
      const mismatchedContext = {
        ...context,
        ...(location === 'top-level' ? { joinedAt: {} } : { profile: { dates: [{}] } }),
      }
      await expect(client.getBooleanDetails('test-flag', false, mismatchedContext)).resolves.toMatchObject({
        value: false,
        errorCode: 'INVALID_CONTEXT',
        flagMetadata: { __dd_observe_full_evaluation_data: false },
      })

      date.setUTCFullYear(2026)
      configuration.precomputed!.response.data.attributes.flags['test-flag'].variationValue = false
      provider.setConfiguration(configuration)
      date.setUTCFullYear(2000)
      expect(provider.getConfiguration().precomputed!.context).toEqual(originalContext)
      await expect(client.getBooleanDetails('test-flag', true, originalContext)).resolves.toMatchObject({
        value: false,
        reason: 'TARGETING_MATCH',
      })
    }
  )

  it.each(['top-level', 'nested'])(
    'rejects invalid %s Dates without replacing the active snapshot',
    async (location) => {
      const invalid = precomputed()
      const date = new Date(Number.NaN)
      invalid.precomputed!.context = {
        ...context,
        ...(location === 'top-level' ? { joinedAt: date } : { profile: { dates: [date] } }),
      }
      expect(() => new DatadogCoreProvider({ configuration: invalid })).toThrow(TypeError)
      const provider = new DatadogCoreProvider({ configuration: precomputed() })
      const client = clientFor(provider)
      const changed = jest.fn()
      client.addHandler(ProviderEvents.ConfigurationChanged, changed)

      expect(() => provider.setConfiguration(invalid)).toThrow(TypeError)
      expect(changed).not.toHaveBeenCalled()
      expect(provider.getConfiguration().precomputed!.context).toEqual(context)
      await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
    }
  )

  it.each([
    ['a Date targeting key', { ...context, targetingKey: new Date(0) }],
    ['an infinite number', { ...context, score: Number.POSITIVE_INFINITY }],
    ['a nested NaN', { ...context, profile: { scores: [Number.NaN] } }],
  ])('rejects a stored context with %s without replacing the active snapshot', async (_name, storedContext) => {
    const invalid = precomputed()
    invalid.precomputed!.context = storedContext as unknown as EvaluationContext
    expect(() => new DatadogCoreProvider({ configuration: invalid })).toThrow(TypeError)
    const provider = new DatadogCoreProvider({ configuration: precomputed() })
    const client = clientFor(provider)
    const changed = jest.fn()
    client.addHandler(ProviderEvents.ConfigurationChanged, changed)

    expect(() => provider.setConfiguration(invalid)).toThrow(TypeError)
    expect(changed).not.toHaveBeenCalled()
    expect(provider.getConfiguration().precomputed!.context).toEqual(context)
    await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
  })

  it.each([false, true])('reads all value types with encoded keys=%s and detaches object values', async (encoded) => {
    const configuration = precomputed()
    const flags = configuration.precomputed!.response.data.attributes.flags
    const assignment = flags['test-flag']
    flags.string = { ...assignment, variationType: 'string', variationValue: 'hello' }
    flags.number = { ...assignment, variationType: 'number', variationValue: 12.5 }
    flags.object = { ...assignment, variationType: 'object', variationValue: { nested: { enabled: true } } }
    const parsed = configurationFromString(
      configurationToString(encoded ? encodeFlagKeys(configuration) : configuration)
    )
    const client = clientFor(new DatadogCoreProvider({ configuration: parsed }))

    await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
    await expect(client.getStringValue('string', 'default', context)).resolves.toBe('hello')
    await expect(client.getNumberValue('number', 0, context)).resolves.toBe(12.5)
    const value = await client.getObjectValue<{ nested: { enabled: boolean } }>(
      'object',
      { nested: { enabled: false } },
      context
    )
    value.nested.enabled = false
    await expect(client.getObjectValue('object', {}, context)).resolves.toEqual({ nested: { enabled: true } })
    await expect(client.getStringDetails('test-flag', 'fallback', context)).resolves.toMatchObject({
      errorCode: 'TYPE_MISMATCH',
    })
    await expect(client.getBooleanDetails('missing', false, context)).resolves.toMatchObject({
      errorCode: 'FLAG_NOT_FOUND',
    })
  })

  it('replaces rules with precomputed assignments and back, without exposing mutable snapshots', async () => {
    const provider = new DatadogCoreProvider({ configuration: rules() })
    const client = clientFor(provider)
    const changed = jest.fn()
    client.addHandler(ProviderEvents.ConfigurationChanged, changed)
    const input = precomputed()
    input.precomputed!.response.data.attributes.flags['test-flag'].variationValue = false
    provider.setConfiguration(input)
    input.precomputed!.response.data.attributes.flags = {}
    const copy = provider.getConfiguration()
    copy.precomputed!.context!.targetingKey = 'another-user'
    copy.precomputed!.response.data.attributes.flags = {}
    await expect(client.getBooleanValue('test-flag', true, context)).resolves.toBe(false)

    provider.setConfiguration(precomputeConfiguration(rules(), { ...context, country: 'CA' }))
    await expect(client.getBooleanDetails('test-flag', false, context)).resolves.toMatchObject({
      errorCode: 'INVALID_CONTEXT',
    })
    await expect(client.getBooleanValue('test-flag', false, { ...context, country: 'CA' })).resolves.toBe(true)
    provider.setConfiguration(rules())
    await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it.each([
    { precomputed: { response: {} } },
    { precomputed: { response: { data: { attributes: { createdAt: 'now', flags: [] } } } } },
    { precomputed: { response: { data: { attributes: { createdAt: 'now', flags: {}, obfuscated: true } } } } },
  ])('rejects malformed precomputed input and retains the active snapshot: %j', async (invalid) => {
    expect(() => new DatadogCoreProvider({ configuration: invalid as FlagsConfiguration })).toThrow(TypeError)
    const provider = new DatadogCoreProvider({ configuration: precomputed() })
    const client = clientFor(provider)
    const changed = jest.fn()
    client.addHandler(ProviderEvents.ConfigurationChanged, changed)
    expect(() => provider.setConfiguration(invalid as FlagsConfiguration)).toThrow(TypeError)
    expect(changed).not.toHaveBeenCalled()
    await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
  })

  it('accepts an empty snapshot and isolates malformed flags from valid assignments', async () => {
    const configuration = precomputed()
    configuration.precomputed!.response.data.attributes.flags.bad = {} as never
    const provider = new DatadogCoreProvider({ configuration })
    const client = clientFor(provider)
    await expect(client.getBooleanDetails('bad', false, context)).resolves.toMatchObject({ errorCode: 'PARSE_ERROR' })
    await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
    configuration.precomputed!.response.data.attributes.flags = {}
    provider.setConfiguration(configuration)
    await expect(client.getBooleanDetails('test-flag', false, context)).resolves.toMatchObject({
      errorCode: 'FLAG_NOT_FOUND',
    })
  })

  it.each(
    [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY].flatMap((value) =>
      [false, true].map((parsed) => ({ value, parsed }))
    )
  )('retains non-finite JSON quarantine for $value, parsed=$parsed', async ({ value, parsed }) => {
    const configuration = precomputed()
    const flags = configuration.precomputed!.response.data.attributes.flags
    flags.bad = { ...flags['test-flag'], variationType: 'object', variationValue: { nested: { amount: value } } }
    const validated = parsePrecomputedConfigurationResponse(configuration.precomputed!.response)
    expect(validated).toHaveProperty('flagErrors.bad')
    if (parsed && !('error' in validated)) Object.assign(configuration.precomputed!, validated)

    const provider = new DatadogCoreProvider({ configuration })
    const client = clientFor(provider)
    for (const snapshot of [undefined, configuration, provider.getConfiguration()]) {
      if (snapshot) provider.setConfiguration(snapshot)
      await expect(client.getObjectDetails('bad', { fallback: true }, context)).resolves.toMatchObject({
        value: { fallback: true },
        errorCode: 'PARSE_ERROR',
      })
      await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
      expect(provider.getConfiguration()).toHaveProperty('precomputed.flagErrors.bad')
    }
  })

  it('retains overflow-number quarantine from a parsed portable wire', async () => {
    const configuration = precomputed()
    const flags = configuration.precomputed!.response.data.attributes.flags
    flags.bad = { ...flags['test-flag'], variationType: 'object', variationValue: { amount: 0 } }
    const wire = JSON.parse(configurationToString(configuration))
    wire.precomputed.response = wire.precomputed.response.replace('"amount":0', '"amount":1e999')
    const parsed = configurationFromString(JSON.stringify(wire))
    expect(parsed).toHaveProperty('precomputed.flagErrors.bad')

    const client = clientFor(new DatadogCoreProvider({ configuration: parsed }))
    await expect(client.getObjectDetails('bad', { fallback: true }, context)).resolves.toMatchObject({
      value: { fallback: true },
      errorCode: 'PARSE_ERROR',
    })
    await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
  })

  it.each([
    ['1e999', 'TYPE_MISMATCH', -99.5],
    ['-1e999', 'TYPE_MISMATCH', -99.5],
    ['1e-999', 'TYPE_MISMATCH', -99.5],
    ['9007199254740993', 'TYPE_MISMATCH', -99.5],
    ['12.5', undefined, 12.5],
  ] as const)('preserves numeric source %s through construction and replacement', async (source, errorCode, value) => {
    const configuration = numericPrecomputed(source)
    const expected = { value, reason: errorCode ? 'ERROR' : 'TARGETING_MATCH' }
    const direct = evaluatePrecomputedConfiguration(configuration, 'number', 'numeric', -99.5, context)
    expect(direct).toMatchObject(expected)
    expect(direct.errorCode).toBe(errorCode)
    const provider = new DatadogCoreProvider({ configuration })
    const client = clientFor(provider)

    for (const snapshot of [undefined, configuration, provider.getConfiguration()]) {
      if (snapshot) provider.setConfiguration(snapshot)
      const result = await client.getNumberDetails('numeric', -99.5, context)
      expect(result).toMatchObject(expected)
      expect(result.errorCode).toBe(errorCode)
      expect(result.errorMessage).toBe(direct.errorMessage)
      await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
      const copy = provider.getConfiguration()
      expect(copy).not.toHaveProperty('precomputed.flagErrors.numeric')
      expect(JSON.parse(configurationToString(copy)).precomputed.response).toContain(`"variationValue":${source}`)
    }
  })

  it.each([
    ['allocationKey', 42],
    ['doLog', 'true'],
    ['dependencyEvaluations', [{ flagKey: 'prerequisite' }]],
    ['explicit quarantine', undefined],
  ] as const)('retains %s errors alongside rejected numeric sources', async (field, value) => {
    const configuration = numericPrecomputed('1e999')
    if (field === 'explicit quarantine') {
      configuration.precomputed!.flagErrors = { numeric: 'Caller-controlled error' }
    } else {
      Object.assign(configuration.precomputed!.response.data.attributes.flags.numeric, { [field]: value })
    }
    const provider = new DatadogCoreProvider({ configuration })
    const client = clientFor(provider)

    for (const snapshot of [undefined, configuration, provider.getConfiguration()]) {
      if (snapshot) provider.setConfiguration(snapshot)
      await expect(client.getNumberDetails('numeric', -99.5, context)).resolves.toMatchObject({
        value: -99.5,
        errorCode: 'PARSE_ERROR',
        errorMessage: 'Invalid precomputed flag configuration',
      })
      await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
      expect(provider.getConfiguration()).toHaveProperty('precomputed.flagErrors.numeric')
    }
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'does not reinterpret an application-created non-finite value %s as a retained numeric token',
    async (value) => {
      const configuration = precomputed()
      const flags = configuration.precomputed!.response.data.attributes.flags
      flags.numeric = { ...flags['test-flag'], variationType: 'number', variationValue: value }
      const provider = new DatadogCoreProvider({ configuration })
      const client = clientFor(provider)

      await expect(client.getNumberDetails('numeric', -99.5, context)).resolves.toMatchObject({
        value: -99.5,
        errorCode: 'PARSE_ERROR',
      })
      expect(provider.getConfiguration()).toHaveProperty('precomputed.flagErrors.numeric')
    }
  )

  it.each([
    [ExperimentationOptOutMode.Disabled, ExperimentationOptOutMode.Disabled, false],
    [ExperimentationOptOutMode.Immediate, ExperimentationOptOutMode.Immediate, false],
    [ExperimentationOptOutMode.Disabled, ExperimentationOptOutMode.Immediate, true],
    [ExperimentationOptOutMode.Immediate, ExperimentationOptOutMode.Disabled, true],
    ['future_experiments_only', ExperimentationOptOutMode.Disabled, true],
    ['future_experiments_only', ExperimentationOptOutMode.Immediate, true],
  ] as const)(
    'requires the precomputed policy %s to match the provider policy %s',
    async (precomputeMode, providerMode, error) => {
      const optedOutContext = { ...context, dd_experimentation_opt_out_at: '2026-01-01T00:00:00Z' }
      const configuration = precomputeConfiguration(rules(), optedOutContext, {
        experimentationOptOutMode: precomputeMode,
      })
      const client = clientFor(new DatadogCoreProvider({ configuration, experimentationOptOutMode: providerMode }))
      const details = await client.getBooleanDetails('test-flag', false, optedOutContext)
      expect(details.errorCode).toBe(error ? 'INVALID_CONTEXT' : undefined)
      if (!error) expect(details.flagMetadata.__dd_do_log).toBe(providerMode === ExperimentationOptOutMode.Disabled)
    }
  )

  it.each([false, true])(
    'preserves consent=%s and exposes only successful matching evaluations to the tracking hook',
    async (consent) => {
      const configuration = precomputed()
      configuration.precomputed!.response.data.attributes.observeFullEvaluationData = consent
      const sink = { hasSubscribers: true, publish: jest.fn() } as unknown as jest.Mocked<Channel<ExposureEvent>>
      const provider = new DatadogCoreProvider({ configuration, exposureChannel: sink })
      const client = clientFor(provider)
      for (const evaluation of [
        client.getBooleanDetails('missing', false, context),
        client.getStringDetails('test-flag', 'default', context),
      ]) {
        expect((await evaluation).flagMetadata).toMatchObject({
          __dd_eval_timestamp_ms: Date.now(),
          __dd_observe_full_evaluation_data: consent,
        })
      }
      expect(sink.publish).not.toHaveBeenCalled()
      const results = await Promise.all([
        client.getBooleanDetails('test-flag', false, context),
        client.getBooleanDetails('test-flag', false, context),
      ])
      expect(results.map((result) => result.flagMetadata.__dd_exposure_cache_hit).sort()).toEqual([false, false])
      expect(sink.publish).toHaveBeenCalledTimes(2)
      expect(results[0].flagMetadata).toMatchObject({ __dd_observe_full_evaluation_data: consent })
      provider.setConfiguration(configuration)
      await client.getBooleanValue('test-flag', false, context)
      expect(sink.publish).toHaveBeenCalledTimes(2)
      configuration.precomputed!.response.data.attributes.createdAt = new Date(Date.now() + 1).toISOString()
      provider.setConfiguration(configuration)
      await client.getBooleanValue('test-flag', false, context)
      expect(sink.publish).toHaveBeenCalledTimes(3)
    }
  )

  it.each(
    [undefined, false, true].flatMap((consent) =>
      ['context mismatch', 'invalid cutoff', 'policy mismatch'].map((rejection) => ({ consent, rejection }))
    )
  )('protects rejected snapshots for $rejection with consent=$consent', async ({ consent, rejection }) => {
    const requestContext = {
      ...context,
      targetingKey: 'rejected-subject',
      privateAttribute: 'private-value',
      ...(rejection === 'context mismatch'
        ? {}
        : { dd_experimentation_opt_out_at: rejection === 'invalid cutoff' ? 'invalid' : '2026-01-01T00:00:00Z' }),
    }
    const configuration = precomputed()
    if (rejection !== 'context mismatch') configuration.precomputed!.context = requestContext
    const attributes = configuration.precomputed!.response.data.attributes
    if (consent === undefined) delete attributes.observeFullEvaluationData
    else attributes.observeFullEvaluationData = consent
    const sink = { hasSubscribers: true, publish: jest.fn() } as unknown as jest.Mocked<Channel<ExposureEvent>>
    const client = clientFor(
      new DatadogCoreProvider({
        configuration,
        experimentationOptOutMode:
          rejection === 'context mismatch' ? ExperimentationOptOutMode.Disabled : ExperimentationOptOutMode.Immediate,
        exposureChannel: sink,
      })
    )

    const details = await client.getBooleanDetails('test-flag', false, requestContext)
    expect(details).toMatchObject({
      value: false,
      errorCode: 'INVALID_CONTEXT',
      flagMetadata: { __dd_eval_timestamp_ms: Date.now(), __dd_observe_full_evaluation_data: false },
    })
    expect(sink.publish).not.toHaveBeenCalled()
    const flush = jest.fn()
    const aggregator = new FlagEvaluationAggregator(1000, flush)
    aggregator.addEvaluation(requestContext, details)
    aggregator.flush()
    expect(flush).toHaveBeenCalledTimes(1)
    const [event] = flush.mock.calls[0][0]
    expect(event.targeting_key).toBe(`sha256_${createHash('sha256').update(requestContext.targetingKey).digest('hex')}`)
    expect(event).not.toHaveProperty('context')
    expect(event.error).toEqual({ message: 'INVALID_CONTEXT' })
  })

  it.each([
    ['boxed true', Object(true), false],
    ['serialized true', { toJSON: () => true }, false],
    ['attributes serializer', false, false],
    ['true', true, true],
    ['false', false, false],
    ['absent', undefined, false],
    ['string true', 'true', false],
  ] as const)('preserves strict consent normalization for %s', async (name, consent, fullData) => {
    const requestContext = { ...context, privateAttribute: 'private-value' }
    const configuration = precomputeConfiguration(rules(), requestContext)
    const attributes = configuration.precomputed!.response.data.attributes
    if (consent === undefined) delete attributes.observeFullEvaluationData
    else attributes.observeFullEvaluationData = consent as boolean
    if (name === 'attributes serializer') {
      Object.assign(attributes, {
        toJSON: () => ({ ...attributes, toJSON: undefined, observeFullEvaluationData: true }),
      })
    }
    const provider = new DatadogCoreProvider({ configuration })
    const client = clientFor(provider)
    for (const replacement of [undefined, configuration, provider.getConfiguration()]) {
      if (replacement) provider.setConfiguration(replacement)
      const details = await client.getBooleanDetails('test-flag', false, requestContext)
      expect(details.value).toBe(true)
      expect(details.errorCode).toBeUndefined()
      const flush = jest.fn()
      const aggregator = new FlagEvaluationAggregator(1000, flush)
      aggregator.addEvaluation(requestContext, details)
      aggregator.flush()
      expect(flush).toHaveBeenCalledTimes(1)
      const [event] = flush.mock.calls[0][0]
      expect({
        consent: details.flagMetadata.__dd_observe_full_evaluation_data,
        identity: event.targeting_key,
        attributes: event.context?.evaluation,
      }).toEqual({
        consent: fullData,
        identity: fullData
          ? requestContext.targetingKey
          : `sha256_${createHash('sha256').update(requestContext.targetingKey).digest('hex')}`,
        attributes: fullData
          ? { country: context.country, privateAttribute: requestContext.privateAttribute }
          : undefined,
      })
    }
  })

  it.each([false, true])('returns terminal root errors with encoded keys=%s', async (encoded) => {
    const configuration = precomputed()
    const attributes = configuration.precomputed!.response.data.attributes
    attributes.observeFullEvaluationData = true
    attributes.flags.healthy = attributes.flags['test-flag']
    delete attributes.flags['test-flag']
    attributes.flagEvaluationErrors = {
      'test-flag': { reason: 'ERROR', errorCode: 'GENERAL', errorMessage: 'Prerequisite unavailable' },
    }
    if (encoded) encodeFlagKeys(configuration)
    const client = clientFor(
      new DatadogCoreProvider({ configuration: configurationFromString(configurationToString(configuration)) })
    )
    await expect(client.getBooleanDetails('test-flag', false, context)).resolves.toMatchObject({
      value: false,
      reason: 'ERROR',
      errorCode: 'GENERAL',
      errorMessage: 'Prerequisite unavailable',
      flagMetadata: { __dd_observe_full_evaluation_data: true },
    })
    await expect(client.getBooleanValue('healthy', false, context)).resolves.toBe(true)
    await expect(client.getBooleanDetails('absent', false, context)).resolves.toMatchObject({
      errorCode: 'FLAG_NOT_FOUND',
    })
    await expect(
      client.getBooleanDetails('test-flag', false, { ...context, targetingKey: 'other' })
    ).resolves.toMatchObject({
      errorCode: 'INVALID_CONTEXT',
      flagMetadata: { __dd_observe_full_evaluation_data: false },
    })
  })

  it.each([
    ['bigint field', BigInt(1), undefined],
    [
      'bigint entry',
      [
        { key: 'bad', value: BigInt(1), destinations: ['HOOK'] },
        { key: 'ok', value: 7, destinations: ['HOOK', 'EXPOSURE'] },
      ],
      7,
    ],
    [
      'invalid then valid duplicate',
      [
        { key: 'ok', value: new Date(0), destinations: ['HOOK', 'EXPOSURE'] },
        { key: 'ok', value: 7, destinations: ['HOOK', 'EXPOSURE'] },
      ],
      7,
    ],
    ['valid primitives', [{ key: 'ok', value: 7, destinations: ['HOOK', 'EXPOSURE'] }], 7],
  ] as const)('ignores unsupported optional features: %s', async (_name, features, expected) => {
    const configuration = precomputed()
    configuration.precomputed!.response.data.attributes.flags['test-flag'].features = features
    const sink = { hasSubscribers: true, publish: jest.fn() } as unknown as jest.Mocked<Channel<ExposureEvent>>
    const provider = new DatadogCoreProvider({ configuration, exposureChannel: sink })
    const client = clientFor(provider)
    for (const replacement of [undefined, configuration, provider.getConfiguration()]) {
      if (replacement) provider.setConfiguration(replacement)
      const details = await client.getBooleanDetails('test-flag', false, context)
      expect(details).toMatchObject({ value: true, reason: 'TARGETING_MATCH', variant: 'on' })
      expect(details.flagMetadata['__dd_feature.ok']).toBe(expected)
    }
    expect((sink.publish.mock.calls[0][0] as ExposureEvent).features?.ok).toBe(expected)
  })

  it('keeps malformed serialized flags from rejecting healthy siblings', async () => {
    const configuration = precomputed()
    const flags = configuration.precomputed!.response.data.attributes.flags
    flags.bad = {
      ...flags['test-flag'],
      features: [{ key: 'ok', value: 7, destinations: ['HOOK'] }],
      toJSON: () => 1,
    } as (typeof flags)[string]
    const client = clientFor(new DatadogCoreProvider({ configuration }))
    await expect(client.getBooleanDetails('bad', false, context)).resolves.toMatchObject({ errorCode: 'PARSE_ERROR' })
    await expect(client.getBooleanValue('test-flag', false, context)).resolves.toBe(true)
  })

  it.each([undefined, false, true])(
    'retains consent=%s for usable snapshots including per-flag errors',
    async (consent) => {
      const configuration = precomputed()
      const attributes = configuration.precomputed!.response.data.attributes
      if (consent === undefined) delete attributes.observeFullEvaluationData
      else attributes.observeFullEvaluationData = consent
      attributes.flags.bad = {} as never
      const client = clientFor(new DatadogCoreProvider({ configuration }))

      const evaluations = [
        { result: await client.getBooleanDetails('test-flag', false, context), error: undefined },
        { result: await client.getBooleanDetails('missing', false, context), error: 'FLAG_NOT_FOUND' },
        { result: await client.getStringDetails('test-flag', 'default', context), error: 'TYPE_MISMATCH' },
        { result: await client.getBooleanDetails('bad', false, context), error: 'PARSE_ERROR' },
      ]
      for (const { result, error } of evaluations) {
        expect(result.errorCode).toBe(error)
        expect(result.flagMetadata).toMatchObject({
          __dd_eval_timestamp_ms: Date.now(),
          __dd_observe_full_evaluation_data: consent === true,
        })
      }
    }
  )
})
