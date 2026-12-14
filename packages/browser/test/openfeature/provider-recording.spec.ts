import { getGlobalObject, INTAKE_SITE_STAGING } from '@datadog/browser-core'
import { type EvaluationDetails, type FlagValue, OpenFeature } from '@openfeature/web-sdk'
import SimpleAssignmentCache from '../../src/cache/simple-assignment-cache'
import type { DDRum } from '../../src/openfeature/rumIntegration'
import {
  configurationFromString,
  createDatadogEvaluationLoggingHook,
  createDatadogExposureLoggingHook,
  createDatadogRumTrackingHook,
  DatadogCoreProvider,
  type DatadogCoreProviderConfiguration,
  DatadogDevtools,
  DatadogProvider,
  type ExposureEvaluation,
  ExposureHook,
  type FlaggingInitConfiguration,
} from '../../src/rules-based'
import precomputedResponseFixture from '../data/precomputed-v1.json'
import rulesWire from '../data/rules-v1-wire.json'

const precomputedResponse = structuredClone(precomputedResponseFixture)
Object.assign(precomputedResponse.data.attributes, { observeFullEvaluationData: true })

function fullRulesConfiguration() {
  const configuration = configurationFromString(JSON.stringify(rulesWire))
  if (configuration.rules) configuration.rules.response.observeFullEvaluationData = true
  return configuration
}

const tracking = {
  clientToken: 'recording-token',
  applicationId: 'recording-app',
  env: 'test',
  site: INTAKE_SITE_STAGING,
  flagEvaluationTrackingInterval: 1000,
}
const context = { targetingKey: 'user', country: 'US' }

describe('per-provider recording options', () => {
  const rumEvaluation = jest.fn()
  let fetchMock: jest.Mock
  let originalFetch: typeof globalThis.fetch
  // Both cache backends, memory and IndexedDB, read and write through these.
  let cacheSet: jest.SpyInstance
  let cacheHas: jest.SpyInstance
  let evaluations: ExposureEvaluation[]

  const requests = (endpoint: string) => fetchMock.mock.calls.filter(([url]) => url.toString().includes(endpoint))
  const exposureRequests = () => requests('exposures')
  const evaluationIntakeEvents = () =>
    requests('flagevaluation')
      .flatMap(([, init]) => String(init.body).trim().split('\n'))
      .map((line) => JSON.parse(line))
  // The same intake also receives SDK lifecycle diagnostics, which are not evaluation telemetry.
  const evaluationRequests = () => evaluationIntakeEvents().filter((event) => event.type !== 'sdk_diagnostic')
  const diagnosticRequests = () => evaluationIntakeEvents().filter((event) => event.type === 'sdk_diagnostic')
  const flush = async () => {
    jest.advanceTimersByTime(31_000)
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }

  beforeEach(async () => {
    jest.useFakeTimers()
    localStorage.clear()
    originalFetch = globalThis.fetch
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 })
    globalThis.fetch = fetchMock
    rumEvaluation.mockReset()
    getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM = { addFeatureFlagEvaluation: rumEvaluation }
    cacheSet = jest.spyOn(SimpleAssignmentCache.prototype, 'set')
    cacheHas = jest.spyOn(SimpleAssignmentCache.prototype, 'has')
    evaluations = []
    await OpenFeature.clearProviders()
    OpenFeature.clearHooks()
    OpenFeature.addHooks(new ExposureHook((evaluation) => evaluations.push(evaluation)))
  })

  afterEach(async () => {
    OpenFeature.clearHooks()
    await OpenFeature.clearProviders()
    jest.restoreAllMocks()
    delete getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM
    globalThis.fetch = originalFetch
    jest.useRealTimers()
  })

  describe('DatadogProvider', () => {
    function createProvider(options: Partial<FlaggingInitConfiguration> = {}) {
      return new DatadogProvider({
        ...tracking,
        flagConfigurationFetch: jest
          .fn()
          .mockResolvedValue({ ok: true, text: async () => JSON.stringify(precomputedResponse) }),
        ...options,
      })
    }

    async function evaluate(domain: string, provider: DatadogProvider) {
      await OpenFeature.setProviderAndWait(domain, provider, context)
      const details = OpenFeature.getClient(domain).getStringDetails('string-flag', 'default')
      await flush()
      return details
    }

    function expectAssignedValue(details: EvaluationDetails<FlagValue>) {
      expect(details).toMatchObject({ value: 'red', variant: 'variation-123', reason: 'TARGETING_MATCH' })
      expect(details.errorCode).toBeUndefined()
    }

    it('records exposures and evaluation telemetry by default', async () => {
      const details = await evaluate('defaults', createProvider())

      expectAssignedValue(details)
      expect(exposureRequests()).toHaveLength(1)
      expect(evaluationRequests()).toHaveLength(1)
      expect(rumEvaluation).toHaveBeenCalledWith('string-flag', 'variation-123')
      expect(cacheSet).toHaveBeenCalled()
      expect(evaluations).toHaveLength(1)
      expect(evaluations[0].isExposure()).toBe(true)
      expect(evaluations[0].shouldSend()).toBe(true)
    })

    it('evaluates without an exposure when recordExposures is false', async () => {
      const details = await evaluate('no-exposures', createProvider({ recordExposures: false }))

      expectAssignedValue(details)
      expect(exposureRequests()).toHaveLength(0)
      expect(cacheSet).not.toHaveBeenCalled()
      expect(cacheHas).not.toHaveBeenCalled()
      expect(evaluations).toHaveLength(1)
      expect(evaluations[0].isExposure()).toBe(false)
      expect(evaluations[0].isCacheHit()).toBe(false)
      expect(evaluations[0].shouldSend()).toBe(false)
      expect(evaluations[0].allocation).toBe('allocation-123')
      expect(evaluationRequests()).toHaveLength(1)
      expect(rumEvaluation).toHaveBeenCalledWith('string-flag', 'variation-123')
    })

    it('evaluates without evaluation telemetry when trackEvaluations is false', async () => {
      const details = await evaluate('no-evaluations', createProvider({ trackEvaluations: false }))

      expectAssignedValue(details)
      expect(evaluationRequests()).toHaveLength(0)
      expect(diagnosticRequests().length).toBeGreaterThan(0)
      expect(rumEvaluation).not.toHaveBeenCalled()
      expect(exposureRequests()).toHaveLength(1)
      expect(evaluations[0].shouldSend()).toBe(true)
    })

    it('records nothing when both are false', async () => {
      const details = await evaluate('peeking', createProvider({ recordExposures: false, trackEvaluations: false }))

      expectAssignedValue(details)
      expect(exposureRequests()).toHaveLength(0)
      expect(evaluationRequests()).toHaveLength(0)
      expect(rumEvaluation).not.toHaveBeenCalled()
      expect(cacheSet).not.toHaveBeenCalled()
      expect(evaluations[0].isExposure()).toBe(false)
    })

    it('still uses the RUM user for targeting when trackEvaluations is false', async () => {
      getGlobalObject<{ DD_RUM?: DDRum }>().DD_RUM = {
        addFeatureFlagEvaluation: rumEvaluation,
        getUser: () => ({ id: 'rum-user' }),
      }
      const fetchConfiguration = jest
        .fn()
        .mockResolvedValue({ ok: true, text: async () => JSON.stringify(precomputedResponse) })
      const provider = createProvider({ trackEvaluations: false, flagConfigurationFetch: fetchConfiguration })
      await OpenFeature.setProviderAndWait('rum-user', provider, {})

      expect(JSON.parse(fetchConfiguration.mock.calls[0][1].body).data.attributes.subject.targeting_key).toBe(
        'rum-user'
      )
    })

    it('does not re-enable tracking turned off by the tracking options', async () => {
      await evaluate(
        'narrowing',
        createProvider({
          trackExposures: false,
          enableFlagEvaluationTracking: false,
          enableRumFeatureFlagTracking: false,
          recordExposures: true,
          trackEvaluations: true,
        })
      )

      expect(exposureRequests()).toHaveLength(0)
      expect(evaluationRequests()).toHaveLength(0)
      expect(rumEvaluation).not.toHaveBeenCalled()
      // Explicit `recordExposures: true` keeps record-only exposures.
      expect(cacheSet).toHaveBeenCalled()
      expect(evaluations[0].isExposure()).toBe(true)
      expect(evaluations[0].shouldSend()).toBe(true)
    })

    it('records nothing for an error evaluation when both are false', async () => {
      await OpenFeature.setProviderAndWait(
        'peek-error',
        createProvider({ recordExposures: false, trackEvaluations: false }),
        context
      )
      const details = OpenFeature.getClient('peek-error').getStringDetails('missing-flag', 'default')
      await flush()

      expect(details).toMatchObject({ value: 'default', reason: 'ERROR' })
      expect(exposureRequests()).toHaveLength(0)
      expect(evaluationRequests()).toHaveLength(0)
      expect(rumEvaluation).not.toHaveBeenCalled()
      expect(cacheHas).not.toHaveBeenCalled()
      expect(evaluations[0].isExposure()).toBe(false)
    })

    it('treats only false as off for untyped options', async () => {
      await evaluate('untyped', createProvider({ recordExposures: 0, trackEvaluations: 0 } as never))

      expect(exposureRequests()).toHaveLength(1)
      expect(evaluationRequests()).toHaveLength(1)
      expect(evaluations[0].shouldSend()).toBe(true)
    })

    it('leaves the exposure to a later evaluation through a default provider', async () => {
      await evaluate('peek', createProvider({ recordExposures: false, trackEvaluations: false }))
      expect(exposureRequests()).toHaveLength(0)
      expect(cacheSet).not.toHaveBeenCalled()

      await evaluate('record', createProvider())
      expect(exposureRequests()).toHaveLength(1)
      expect(evaluations.map((evaluation) => evaluation.shouldSend())).toEqual([false, true])
    })
  })

  describe('DatadogCoreProvider with shared tracking hooks', () => {
    let shutdownTracking: (() => Promise<void>) | undefined

    afterEach(async () => {
      await shutdownTracking?.()
      shutdownTracking = undefined
    })

    async function setup() {
      const exposureLogging = createDatadogExposureLoggingHook(tracking)
      await exposureLogging.initialize()
      const evaluationLogging = createDatadogEvaluationLoggingHook(tracking)
      await evaluationLogging.initialize()
      OpenFeature.addHooks(
        ...exposureLogging.hooks,
        ...evaluationLogging.hooks,
        ...createDatadogRumTrackingHook().hooks
      )
      const createProvider = async (domain: string, options: DatadogCoreProviderConfiguration = {}) => {
        const provider = new DatadogCoreProvider({ exposureCache: exposureLogging.exposureCache, ...options })
        provider.setConfiguration(fullRulesConfiguration())
        await OpenFeature.setProviderAndWait(domain, provider, context)
        return OpenFeature.getClient(domain)
      }
      shutdownTracking = async () => {
        await exposureLogging.shutdown()
        await evaluationLogging.shutdown()
      }
      return { createProvider, exposureCache: exposureLogging.exposureCache }
    }

    it('records through the shared hooks by default', async () => {
      const { createProvider } = await setup()
      const details = (await createProvider('core-default')).getBooleanDetails('test-flag', false)
      await flush()

      expect(details).toMatchObject({ value: true, variant: 'on' })
      expect(cacheSet).toHaveBeenCalled()
      expect(exposureRequests()).toHaveLength(1)
      expect(evaluationRequests()).toHaveLength(1)
      expect(rumEvaluation).toHaveBeenCalledWith('test-flag', 'on')
      expect(evaluations[0].shouldSend()).toBe(true)
    })

    it('does not touch the shared exposure cache when recordExposures is false', async () => {
      const { createProvider } = await setup()
      const details = (await createProvider('core-no-exposures', { recordExposures: false })).getBooleanDetails(
        'test-flag',
        false
      )
      await flush()

      expect(details).toMatchObject({ value: true, variant: 'on' })
      expect(cacheSet).not.toHaveBeenCalled()
      expect(cacheHas).not.toHaveBeenCalled()
      expect(exposureRequests()).toHaveLength(0)
      expect(evaluations[0].isExposure()).toBe(false)
      expect(evaluationRequests()).toHaveLength(1)
      expect(rumEvaluation).toHaveBeenCalledWith('test-flag', 'on')
    })

    it('suppresses the shared evaluation hooks when trackEvaluations is false', async () => {
      const { createProvider } = await setup()
      ;(await createProvider('core-no-evaluations', { trackEvaluations: false })).getBooleanDetails('test-flag', false)
      await flush()

      expect(evaluationRequests()).toHaveLength(0)
      expect(rumEvaluation).not.toHaveBeenCalled()
      expect(exposureRequests()).toHaveLength(1)
    })

    it('applies both options through DatadogDevtools', async () => {
      const { exposureCache } = await setup()
      const inner = new DatadogCoreProvider({ exposureCache, recordExposures: false, trackEvaluations: false })
      inner.setConfiguration(fullRulesConfiguration())
      await OpenFeature.setProviderAndWait('devtools-peek', new DatadogDevtools(inner), context)

      expect(OpenFeature.getClient('devtools-peek').getBooleanValue('test-flag', false)).toBe(true)
      await flush()
      expect(cacheSet).not.toHaveBeenCalled()
      expect(exposureRequests()).toHaveLength(0)
      expect(evaluationRequests()).toHaveLength(0)
      expect(rumEvaluation).not.toHaveBeenCalled()
      expect(evaluations[0].isExposure()).toBe(false)
    })

    it('records nothing before a configuration is set when both are false', async () => {
      const { exposureCache } = await setup()
      const provider = new DatadogCoreProvider({ exposureCache, recordExposures: false, trackEvaluations: false })
      // Initialization rejects without a configuration; evaluate while the provider is not ready.
      jest.spyOn(console, 'error').mockImplementation(() => undefined)
      OpenFeature.setProvider('core-not-ready', provider, context)
      const details = OpenFeature.getClient('core-not-ready').getBooleanDetails('test-flag', false)
      await flush()

      expect(details).toMatchObject({ value: false, reason: 'ERROR' })
      expect(cacheHas).not.toHaveBeenCalled()
      expect(exposureRequests()).toHaveLength(0)
      expect(evaluationRequests()).toHaveLength(0)
      expect(rumEvaluation).not.toHaveBeenCalled()
    })

    it('leaves the exposure to a later evaluation through a default provider', async () => {
      const { createProvider } = await setup()
      const peek = await createProvider('core-peek', { recordExposures: false, trackEvaluations: false })
      const record = await createProvider('core-record')

      expect(peek.getBooleanValue('test-flag', false)).toBe(true)
      await flush()
      expect(cacheSet).not.toHaveBeenCalled()
      expect(exposureRequests()).toHaveLength(0)
      expect(evaluationRequests()).toHaveLength(0)

      expect(record.getBooleanValue('test-flag', false)).toBe(true)
      await flush()
      expect(cacheSet).toHaveBeenCalledTimes(1)
      expect(exposureRequests()).toHaveLength(1)
      expect(evaluationRequests()).toHaveLength(1)
      expect(evaluations.map((evaluation) => evaluation.shouldSend())).toEqual([false, true])
    })
  })
})
