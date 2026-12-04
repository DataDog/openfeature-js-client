import { getGlobalObject, INTAKE_SITE_STAGING } from '@datadog/browser-core'
import type { PrecomputedFlag } from '@datadog/flagging-core'
import { ErrorCode, type EvaluationDetails, type HookContext, OpenFeature } from '@openfeature/web-sdk'
import { IDBFactory } from 'fake-indexeddb'
import { bindPrecomputedDependencyEvaluations } from '../../../core/src/evaluation/precomputed-dependencies'
import type { FlaggingInitConfiguration } from '../../src/domain/configuration'
import { DatadogCoreProvider } from '../../src/openfeature/core-provider'
import { createDatadogExposureLoggingHook, stampExposureCacheVerdict } from '../../src/openfeature/exposures'
import { DatadogProvider } from '../../src/openfeature/provider'
import type { DDRum } from '../../src/openfeature/rumIntegration'
import { nextWrite } from '../cache/indexeddb-test-helpers'
import precomputedServerResponse from '../data/precomputed-v1.json'

describe('Exposures End-to-End', () => {
  let fetchMock: jest.Mock
  let originalFetch: typeof global.fetch

  // Test helpers
  const getExposuresCalls = () => fetchMock.mock.calls.filter(([url]) => url.toString().includes('exposures'))
  const parseExposureEvents = (body: string) =>
    body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  const triggerBatch = () => jest.advanceTimersByTime(31000)

  const baseProviderConfig = {
    clientToken: 'test-client-token',
    applicationId: 'test-app-id',
    env: 'test',
    site: INTAKE_SITE_STAGING,
  }
  const dependencyFlags = {
    parent: {
      allocationKey: 'parent-allocation',
      variationKey: 'parent-on',
      variationType: 'boolean',
      variationValue: true,
      reason: 'TARGETING_MATCH',
      doLog: true,
      serialId: 12,
      features: [{ key: 'dependency.exposure', value: 'parent', destinations: ['EXPOSURE'] }],
    },
    rejected: {
      allocationKey: 'rejected-allocation',
      variationKey: 'rejected-on',
      variationType: 'boolean',
      variationValue: true,
      reason: 'TARGETING_MATCH',
      doLog: true,
    },
    noExposure: {
      allocationKey: 'no-exposure-allocation',
      variationKey: 'no-exposure-on',
      variationType: 'boolean',
      variationValue: true,
      reason: 'TARGETING_MATCH',
      doLog: false,
    },
  } satisfies Record<string, PrecomputedFlag>

  beforeAll(() => {
    originalFetch = global.fetch
    fetchMock = jest.fn()
    global.fetch = fetchMock
    jest.useFakeTimers()
  })

  afterAll(() => {
    global.fetch = originalFetch
    jest.useRealTimers()
  })

  beforeEach(async () => {
    fetchMock.mockReset()
    await OpenFeature.clearProviders()
    await OpenFeature.clearContext()
    OpenFeature.clearHandlers()
    OpenFeature.clearHooks()
    const globalObject = getGlobalObject<{ DD_RUM?: DDRum }>()
    delete globalObject.DD_RUM

    // Reset IndexedDB to clear assignment cache between tests
    globalThis.indexedDB = new IDBFactory()

    // Mock current time to get deterministic timestamps
    jest.setSystemTime(new Date('2025-08-04T17:00:00.000Z'))
  })

  it.each([{ errorCode: ErrorCode.GENERAL }, { reason: 'ERROR' }, { variant: undefined }])(
    'does not track errors or runtime defaults in finally: %j',
    async (fallbackDetails) => {
      const tracking = createDatadogExposureLoggingHook(baseProviderConfig)
      await tracking.initialize()
      try {
        const hook = tracking.hooks[0]
        expect(hook.after).toBeDefined()
        expect(hook.finally).toBeDefined()
        const flagMetadata = { allocationKey: 'allocation-a', doLog: true }
        bindPrecomputedDependencyEvaluations(
          flagMetadata,
          [
            {
              flagKey: 'parent',
              isPresentInAssignment: true,
            },
          ],
          dependencyFlags
        )
        const hookContext = {
          context: { targetingKey: 'test-user' },
          providerMetadata: new DatadogCoreProvider().metadata,
        } as HookContext
        const details: EvaluationDetails<boolean> = {
          flagKey: 'test-flag',
          value: false,
          variant: 'variant-a',
          reason: 'TARGETING_MATCH',
          flagMetadata,
          ...fallbackDetails,
        }
        hook.after!(hookContext, details)
        hook.finally!(hookContext, details)
      } finally {
        await tracking.shutdown?.()
      }
      expect(fetchMock).not.toHaveBeenCalled()
    }
  )

  it('emits dependency exposures before the root only after the graph succeeds', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 })
    const tracking = createDatadogExposureLoggingHook(baseProviderConfig)
    await tracking.initialize()
    try {
      const flagMetadata = { allocationKey: 'root-allocation', doLog: true }
      bindPrecomputedDependencyEvaluations(
        flagMetadata,
        [
          {
            flagKey: 'parent',
            isPresentInAssignment: true,
          },
          { flagKey: 'rejected', isPresentInAssignment: false },
          { flagKey: 'noExposure', isPresentInAssignment: true },
        ],
        dependencyFlags
      )
      const rootDetails = {
        flagKey: 'root',
        value: true,
        variant: 'root-on',
        reason: 'TARGETING_MATCH' as const,
        flagMetadata,
      }
      stampExposureCacheVerdict(rootDetails, { targetingKey: 'subject' }, tracking.exposureCache)
      tracking.hooks[0].finally!(
        {
          context: { targetingKey: 'subject' },
          providerMetadata: new DatadogCoreProvider().metadata,
        } as HookContext,
        rootDetails
      )
      triggerBatch()

      const events = parseExposureEvents(getExposuresCalls()[0][1].body)
      expect(events.map((event) => event.flag.key)).toEqual(['parent', 'root'])
      expect(events[0]).toMatchObject({
        allocation: { key: 'parent-allocation' },
        variant: { key: 'parent-on' },
        serial_id: 12,
        features: { 'dependency.exposure': 'parent' },
      })
    } finally {
      await tracking.shutdown?.()
    }
  })

  it('continues later dependency and root exposure publication after one evaluation throws', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 })
    const tracking = createDatadogExposureLoggingHook(baseProviderConfig)
    await tracking.initialize()
    try {
      const cache = tracking.exposureCache!
      const hasSpy = jest
        .spyOn(cache, 'has')
        .mockImplementationOnce(() => {
          throw new Error('cache unavailable')
        })
        .mockReturnValue(false)
      const setSpy = jest.spyOn(cache, 'set')
      const flagMetadata = { allocationKey: 'root-allocation', doLog: true }
      bindPrecomputedDependencyEvaluations(
        flagMetadata,
        [
          { flagKey: 'parent', isPresentInAssignment: true },
          { flagKey: 'rejected', isPresentInAssignment: true },
        ],
        dependencyFlags
      )

      const rootDetails = {
        flagKey: 'root',
        value: true,
        variant: 'root-on',
        reason: 'TARGETING_MATCH' as const,
        flagMetadata,
      }
      stampExposureCacheVerdict(rootDetails, { targetingKey: 'subject' }, cache)

      tracking.hooks[0].finally!(
        {
          context: { targetingKey: 'subject' },
          providerMetadata: new DatadogCoreProvider().metadata,
        } as HookContext,
        rootDetails
      )

      // Two parent admissions, the provisional root check, and root finalization.
      expect(hasSpy).toHaveBeenCalledTimes(4)
      // The root is provisionally recorded before hook finalization; the valid
      // later parent is still recorded after the earlier parent throws.
      expect(setSpy.mock.calls.map(([entry]) => entry.flag.key)).toEqual(['root', 'rejected'])
    } finally {
      await tracking.shutdown?.()
    }
  })

  it('preserves an explicit root miss across repeated evaluations and configuration refreshes', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 })
    const tracking = createDatadogExposureLoggingHook(baseProviderConfig)
    await tracking.initialize()
    try {
      const evaluate = (configurationId: string) => {
        const details: EvaluationDetails<boolean> = {
          flagKey: 'root',
          value: true,
          variant: 'root-on',
          reason: 'TARGETING_MATCH',
          flagMetadata: {
            allocationKey: 'root-allocation',
            doLog: true,
            __dd_core_configuration_id: configurationId,
          },
        }
        stampExposureCacheVerdict(details, { targetingKey: 'subject' }, tracking.exposureCache)
        tracking.hooks[0].finally!(
          {
            context: { targetingKey: 'subject' },
            providerMetadata: new DatadogCoreProvider().metadata,
          } as HookContext,
          details
        )
      }

      evaluate('snapshot-1')
      evaluate('snapshot-1')
      triggerBatch()
      expect(parseExposureEvents(getExposuresCalls()[0][1].body)).toHaveLength(1)

      evaluate('snapshot-2')
      triggerBatch()
      expect(getExposuresCalls()).toHaveLength(2)
      expect(parseExposureEvents(getExposuresCalls()[1][1].body)).toHaveLength(1)
    } finally {
      await tracking.shutdown?.()
    }
  })

  it('should send exposure events to correct endpoint with proper payload', async () => {
    // Mock server responses
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('exposures')) {
        // Mock exposures batch endpoint
        return Promise.resolve({
          ok: true,
          status: 200,
        })
      }
      if (url.includes('precompute-assignments')) {
        // Mock flag configuration endpoint
        return Promise.resolve({
          ok: true,
          text: async () => JSON.stringify(await Promise.resolve(precomputedServerResponse)),
        })
      }
      // Fallback for any other requests
      return Promise.resolve({
        ok: true,
        text: async () => JSON.stringify(await Promise.resolve({})),
      })
    })

    // Initialize provider without initial config - will fetch from server
    const providerConfig: FlaggingInitConfiguration = {
      ...baseProviderConfig,
      service: 'test-service',
      version: '1.0.0',
      enableExposureLogging: true,
    }

    // Set evaluation context
    await OpenFeature.setContext({
      targetingKey: 'test-user-123',
      customAttribute: 'test-value',
      dd_assignment_token: 'private-assignment-token',
    })

    // Wait for provider to initialize and fetch configuration
    const provider = new DatadogProvider(providerConfig)
    await OpenFeature.setProviderAndWait(provider)

    // Evaluate two flags that should generate exposure events
    const client = OpenFeature.getClient()

    const stringResult = client.getStringValue('string-flag', 'default')
    const booleanResult = client.getBooleanValue('boolean-flag', false)

    // Verify flag evaluations worked
    expect(stringResult).toBe('red')
    expect(booleanResult).toBe(true)

    // Trigger exposure batching using fake timers
    triggerBatch()

    const exposuresCalls = getExposuresCalls()

    expect(exposuresCalls).toHaveLength(1)

    const [exposuresUrl, exposuresRequest] = exposuresCalls[0]

    // Verify endpoint URL pattern (request ID and version are dynamic)
    expect(exposuresUrl.toString()).toMatch(
      /^https:\/\/browser-intake-datad0g\.com\/api\/v2\/exposures\?ddsource=browser&dd-api-key=test-client-token&dd-evp-origin-version=\d+\.\d+\.\d+&dd-evp-origin=browser&dd-request-id=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    )

    // Verify exact request properties
    expect(exposuresRequest).toMatchObject({
      method: 'POST',
      mode: 'cors',
    })

    // Parse and verify payload (newline-delimited JSON)
    const exposureEvents = parseExposureEvents(exposuresRequest.body)
    expect(exposuresRequest.body).not.toContain('private-assignment-token')
    expect(exposuresRequest.body).not.toContain('dd_assignment_token')

    // Expected exposure events (order matches evaluation order)
    const expectedEvents = [
      {
        timestamp: new Date('2025-08-04T17:00:00.000Z').getTime(),
        allocation: { key: 'allocation-123' },
        flag: { key: 'string-flag' },
        variant: { key: 'variation-123' },
        subject: {
          id: 'test-user-123',
          attributes: { customAttribute: 'test-value' },
        },
        service: 'test-service',
        rum: {
          application: { id: 'test-app-id' },
          view: { url: 'http://localhost/' },
        },
      },
      {
        timestamp: new Date('2025-08-04T17:00:00.000Z').getTime(),
        allocation: { key: 'allocation-124' },
        flag: { key: 'boolean-flag' },
        variant: { key: 'variation-124' },
        subject: {
          id: 'test-user-123',
          attributes: { customAttribute: 'test-value' },
        },
        service: 'test-service',
        rum: {
          application: { id: 'test-app-id' },
          view: { url: 'http://localhost/' },
        },
      },
    ]

    expect(exposureEvents).toEqual(expectedEvents)
  })

  it('should include RUM user properties in exposure events', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('exposures')) {
        return Promise.resolve({ ok: true, status: 200 })
      }
      if (url.includes('precompute-assignments')) {
        return Promise.resolve({
          ok: true,
          text: async () => JSON.stringify(await Promise.resolve(precomputedServerResponse)),
        })
      }
      return Promise.resolve({ ok: true, text: async () => JSON.stringify(await Promise.resolve({})) })
    })

    const globalObject = getGlobalObject<{ DD_RUM?: DDRum }>()
    globalObject.DD_RUM = {
      addFeatureFlagEvaluation: jest.fn(),
      getUser: () => ({
        id: 'rum-user',
        user_email: 'rum@example.com',
        company_name: 'Example, Inc.',
      }),
    }

    await OpenFeature.setContext({ user_email: 'explicit@example.com' })
    await OpenFeature.setProviderAndWait(
      new DatadogProvider({
        ...baseProviderConfig,
        enableExposureLogging: true,
      })
    )

    OpenFeature.getClient().getStringValue('string-flag', 'default')
    triggerBatch()

    const exposureEvents = parseExposureEvents(getExposuresCalls()[0][1].body)
    expect(exposureEvents[0].subject).toEqual({
      id: 'rum-user',
      attributes: {
        user_email: 'explicit@example.com',
        company_name: 'Example, Inc.',
      },
    })
  })

  it('should keep exposure identity aligned with the active configuration until context is reconciled', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('exposures')) {
        return Promise.resolve({ ok: true, status: 200 })
      }
      if (url.includes('precompute-assignments')) {
        return Promise.resolve({
          ok: true,
          text: async () => JSON.stringify(await Promise.resolve(precomputedServerResponse)),
        })
      }
      return Promise.resolve({ ok: true, text: async () => JSON.stringify(await Promise.resolve({})) })
    })

    let rumUser = { id: 'rum-user-a', user_email: 'a@example.com' }
    const globalObject = getGlobalObject<{ DD_RUM?: DDRum }>()
    globalObject.DD_RUM = {
      addFeatureFlagEvaluation: jest.fn(),
      getUser: () => rumUser,
    }

    await OpenFeature.setProviderAndWait(
      new DatadogProvider({
        ...baseProviderConfig,
        enableExposureLogging: true,
      })
    )

    rumUser = { id: 'rum-user-b', user_email: 'b@example.com' }
    OpenFeature.getClient().getStringValue('string-flag', 'default')
    triggerBatch()

    let exposureEvents = parseExposureEvents(getExposuresCalls()[0][1].body)
    expect(exposureEvents[0].subject).toEqual({
      id: 'rum-user-a',
      attributes: { user_email: 'a@example.com' },
    })

    await OpenFeature.setContext(OpenFeature.getContext())
    OpenFeature.getClient().getStringValue('string-flag', 'default')
    triggerBatch()

    exposureEvents = getExposuresCalls().flatMap(([, request]) => parseExposureEvents(request.body))
    expect(exposureEvents[exposureEvents.length - 1]?.subject).toEqual({
      id: 'rum-user-b',
      attributes: { user_email: 'b@example.com' },
    })
  })

  it('should not include RUM user properties when RUM integration is disabled', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('exposures')) {
        return Promise.resolve({ ok: true, status: 200 })
      }
      if (url.includes('precompute-assignments')) {
        return Promise.resolve({
          ok: true,
          text: async () => JSON.stringify(await Promise.resolve(precomputedServerResponse)),
        })
      }
      return Promise.resolve({ ok: true, text: async () => JSON.stringify(await Promise.resolve({})) })
    })

    const globalObject = getGlobalObject<{ DD_RUM?: DDRum }>()
    globalObject.DD_RUM = {
      addFeatureFlagEvaluation: jest.fn(),
      getUser: () => ({ id: 'rum-user', user_email: 'rum@example.com' }),
    }

    await OpenFeature.setContext({ targetingKey: 'explicit-user' })
    await OpenFeature.setProviderAndWait(
      new DatadogProvider({
        ...baseProviderConfig,
        enableExposureLogging: true,
        enableRumFeatureFlagTracking: false,
      })
    )

    OpenFeature.getClient().getStringValue('string-flag', 'default')
    triggerBatch()

    const exposureEvents = parseExposureEvents(getExposuresCalls()[0][1].body)
    expect(exposureEvents[0].subject).toEqual({
      id: 'explicit-user',
      attributes: {},
    })
  })

  it('should send exposure events without RUM application attribution when applicationId is not provided', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('exposures')) {
        return Promise.resolve({ ok: true, status: 200 })
      }
      if (url.includes('precompute-assignments')) {
        return Promise.resolve({
          ok: true,
          text: async () => JSON.stringify(await Promise.resolve(precomputedServerResponse)),
        })
      }
      return Promise.resolve({ ok: true, text: async () => JSON.stringify(await Promise.resolve({})) })
    })

    await OpenFeature.setContext({ targetingKey: 'test-user-123' })
    const provider = new DatadogProvider({
      clientToken: 'test-client-token',
      env: 'test',
      site: INTAKE_SITE_STAGING,
      enableExposureLogging: true,
    })
    await OpenFeature.setProviderAndWait(provider)

    OpenFeature.getClient().getStringValue('string-flag', 'default')
    triggerBatch()

    const exposuresCalls = getExposuresCalls()
    expect(exposuresCalls).toHaveLength(1)

    const [event] = parseExposureEvents(exposuresCalls[0][1].body)
    expect(event.rum).toEqual({ view: { url: 'http://localhost/' } })
  })

  it('should not send exposure events when exposure logging is disabled', async () => {
    // Mock server response
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('precompute-assignments')) {
        return Promise.resolve({
          ok: true,
          text: async () => JSON.stringify(await Promise.resolve(precomputedServerResponse)),
        })
      }
      return Promise.resolve({ ok: true })
    })

    // Initialize provider without exposure logging
    const providerConfig: FlaggingInitConfiguration = {
      ...baseProviderConfig,
      enableExposureLogging: false, // Disabled
    }

    const provider = new DatadogProvider(providerConfig)
    await OpenFeature.setProviderAndWait(provider)

    // Evaluate flags
    const client = OpenFeature.getClient()
    client.getStringValue('string-flag', 'default')
    client.getBooleanValue('boolean-flag', false)

    // Trigger (potential) batch timeout
    triggerBatch()

    // Verify no exposures requests were made
    const exposuresCalls = getExposuresCalls()

    expect(exposuresCalls).toHaveLength(0)
  })

  it('should not send exposure events for flags with doLog: false', async () => {
    // Create modified mock data with doLog: false for one flag
    const modifiedServerResponse = {
      ...precomputedServerResponse,
      data: {
        ...precomputedServerResponse.data,
        attributes: {
          ...precomputedServerResponse.data.attributes,
          flags: {
            'string-flag': {
              ...precomputedServerResponse.data.attributes.flags['string-flag'],
              doLog: false, // Should not log
            },
            'boolean-flag': {
              ...precomputedServerResponse.data.attributes.flags['boolean-flag'],
              doLog: true, // Should log
            },
          },
        },
      },
    }

    // Mock server with modified response
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('exposures')) {
        return Promise.resolve({ ok: true, status: 200 })
      }
      if (url.includes('precompute-assignments')) {
        return Promise.resolve({
          ok: true,
          text: async () => JSON.stringify(await Promise.resolve(modifiedServerResponse)),
        })
      }
      return Promise.resolve({ ok: true })
    })

    const providerConfig: FlaggingInitConfiguration = {
      ...baseProviderConfig,
      enableExposureLogging: true,
    }

    const provider = new DatadogProvider(providerConfig)
    await OpenFeature.setContext({ targetingKey: 'test-user-123' })
    await OpenFeature.setProviderAndWait(provider)

    // Evaluate both flags
    const client = OpenFeature.getClient()
    client.getStringValue('string-flag', 'default')
    client.getBooleanValue('boolean-flag', false)

    // Trigger batch timeout
    triggerBatch()

    // Should only have one exposure event (for boolean-flag)
    const exposuresCalls = getExposuresCalls()

    if (exposuresCalls.length > 0) {
      const exposureEvents = parseExposureEvents(exposuresCalls[0][1].body)
      const expectedEvents = [
        {
          timestamp: new Date('2025-08-04T17:00:00.000Z').getTime(),
          allocation: { key: 'allocation-124' },
          flag: { key: 'boolean-flag' },
          variant: { key: 'variation-124' },
          subject: {
            id: 'test-user-123',
            attributes: {},
          },
          rum: {
            application: { id: 'test-app-id' },
            view: { url: 'http://localhost/' },
          },
        },
      ]

      expect(exposureEvents).toEqual(expectedEvents)
    }
  })

  it('should send serial_id only for flags whose precomputed assignment carries one', async () => {
    const responseWithSerialId = {
      ...precomputedServerResponse,
      data: {
        ...precomputedServerResponse.data,
        attributes: {
          ...precomputedServerResponse.data.attributes,
          flags: {
            'string-flag': {
              ...precomputedServerResponse.data.attributes.flags['string-flag'],
              serialId: 340132,
            },
            'boolean-flag': precomputedServerResponse.data.attributes.flags['boolean-flag'],
          },
        },
      },
    }

    fetchMock.mockImplementation((url: string) => {
      if (url.includes('exposures')) {
        return Promise.resolve({ ok: true, status: 200 })
      }
      if (url.includes('precompute-assignments')) {
        return Promise.resolve({
          ok: true,
          text: async () => JSON.stringify(await Promise.resolve(responseWithSerialId)),
        })
      }
      return Promise.resolve({ ok: true, text: async () => JSON.stringify(await Promise.resolve({})) })
    })

    await OpenFeature.setContext({ targetingKey: 'test-user-123' })
    await OpenFeature.setProviderAndWait(
      new DatadogProvider({
        ...baseProviderConfig,
        enableExposureLogging: true,
      })
    )

    const client = OpenFeature.getClient()
    client.getStringValue('string-flag', 'default')
    client.getBooleanValue('boolean-flag', false)
    triggerBatch()

    const exposureEvents = parseExposureEvents(getExposuresCalls()[0][1].body)
    expect(exposureEvents).toHaveLength(2)

    const byFlagKey = new Map(exposureEvents.map((event) => [event.flag.key, event]))
    expect(byFlagKey.get('string-flag').serial_id).toBe(340132)
    expect(byFlagKey.get('boolean-flag')).not.toHaveProperty('serial_id')
  })

  describe('exposure logging deduplication', () => {
    let providerConfig: FlaggingInitConfiguration

    beforeEach(async () => {
      providerConfig = {
        ...baseProviderConfig,
        service: 'test-service',
        version: '1.0.0',
        enableExposureLogging: true,
      }
      // Additional cleanup to ensure fresh state
      fetchMock.mockReset()
      await OpenFeature.clearProviders()
      await OpenFeature.clearContext()
      OpenFeature.clearHandlers()
      OpenFeature.clearHooks()

      fetchMock.mockImplementation((url: string) => {
        if (url.includes('exposures')) {
          // Mock exposures batch endpoint
          return Promise.resolve({
            ok: true,
            status: 200,
          })
        }
        if (url.includes('precompute-assignments')) {
          // Mock flag configuration endpoint
          return Promise.resolve({
            ok: true,
            text: async () => JSON.stringify(await Promise.resolve(precomputedServerResponse)),
          })
        }
        // Fallback for any other requests
        return Promise.resolve({
          ok: true,
          text: async () => JSON.stringify(await Promise.resolve({})),
        })
      })
    })

    it('does not log duplicate exposure events', async () => {
      // Set context before provider initialization
      await OpenFeature.setContext({
        targetingKey: 'test-user-123',
        customAttribute: 'test-value',
      })

      // Wait for provider to initialize and fetch configuration
      const provider = new DatadogProvider(providerConfig)
      await OpenFeature.setProviderAndWait(provider)
      const client = OpenFeature.getClient()

      client.getStringValue('string-flag', 'default')
      triggerBatch()

      client.getStringValue('string-flag', 'default')
      triggerBatch()

      expect(getExposuresCalls()).toHaveLength(1)
    })

    it('logs duplicate assignments on context change', async () => {
      // Set context before provider initialization
      await OpenFeature.setContext({
        targetingKey: 'test-user-123',
        customAttribute: 'test-value',
      })

      // Wait for provider to initialize and fetch configuration
      const provider = new DatadogProvider(providerConfig)
      await OpenFeature.setProviderAndWait(provider)
      const client = OpenFeature.getClient()

      // with original context
      client.getStringValue('string-flag', 'default')
      triggerBatch()

      // with new context
      await OpenFeature.setContext({
        targetingKey: 'test-user-123',
        customAttribute: 'test-value-2',
      })
      client.getStringValue('string-flag', 'default')
      triggerBatch()

      expect(getExposuresCalls()).toHaveLength(2)
    })

    it('logs for each unique flag', async () => {
      // Set context before provider initialization
      await OpenFeature.setContext({
        targetingKey: 'test-user-123',
        customAttribute: 'test-value',
      })

      const provider = new DatadogProvider(providerConfig)
      await OpenFeature.setProviderAndWait(provider)
      const client = OpenFeature.getClient()

      // Evaluate three different flags multiple times each
      client.getStringValue('string-flag', 'default')
      client.getStringValue('string-flag', 'default')
      client.getBooleanValue('boolean-flag', false)
      client.getBooleanValue('boolean-flag', false)
      client.getNumberValue('integer-flag', 0)
      client.getNumberValue('integer-flag', 0)
      client.getStringValue('string-flag', 'default')
      client.getBooleanValue('boolean-flag', false)
      client.getNumberValue('integer-flag', 0)

      // Trigger batch once after all evaluations
      triggerBatch()

      // Should only have 1 exposure call
      const exposuresCalls = getExposuresCalls()
      expect(exposuresCalls).toHaveLength(1)

      // Parse the exposure events
      const exposureEvents = parseExposureEvents(exposuresCalls[0][1].body)

      // Should only have 3 events (one per unique flag), not 9
      expect(exposureEvents).toHaveLength(3)

      // Verify we have one event for each flag
      const flagKeys = exposureEvents.map((event) => event.flag.key)
      expect(flagKeys).toContain('string-flag')
      expect(flagKeys).toContain('boolean-flag')
      expect(flagKeys).toContain('integer-flag')
    })

    it('logs twice for the same flag when variation change', async () => {
      // Create two different server responses with different variations
      const firstResponse = {
        ...precomputedServerResponse,
        data: {
          ...precomputedServerResponse.data,
          attributes: {
            ...precomputedServerResponse.data.attributes,
            flags: {
              'string-flag': {
                allocationKey: 'allocation-123',
                variationKey: 'variation-a',
                variationType: 'STRING',
                variationValue: 'red',
                doLog: true,
                reason: 'TARGETING_MATCH',
              },
            },
          },
        },
      }

      const secondResponse = {
        ...precomputedServerResponse,
        data: {
          ...precomputedServerResponse.data,
          attributes: {
            ...precomputedServerResponse.data.attributes,
            flags: {
              'string-flag': {
                allocationKey: 'allocation-123',
                variationKey: 'variation-b',
                variationType: 'STRING',
                variationValue: 'blue',
                doLog: true,
                reason: 'TARGETING_MATCH',
              },
            },
          },
        },
      }

      let configFetchCount = 0

      // Mock fetch to return different configurations on subsequent fetches
      fetchMock.mockImplementation((url: string) => {
        if (url.includes('exposures')) {
          return Promise.resolve({ ok: true, status: 200 })
        }
        if (url.includes('precompute-assignments')) {
          configFetchCount++
          return Promise.resolve({
            ok: true,
            text: async () =>
              JSON.stringify(await Promise.resolve(configFetchCount === 1 ? firstResponse : secondResponse)),
          })
        }
        return Promise.resolve({ ok: true })
      })

      // Set context before provider initialization
      await OpenFeature.setContext({
        targetingKey: 'test-user-123',
        customAttribute: 'test-value',
      })

      // Initialize provider with first configuration
      const provider = new DatadogProvider(providerConfig)
      await OpenFeature.setProviderAndWait(provider)
      const client = OpenFeature.getClient()

      // Evaluate flag with first variation
      const firstValue = client.getStringValue('string-flag', 'default')
      expect(firstValue).toBe('red')
      triggerBatch()

      // Fetch new configuration (simulating a config update)
      // This would typically happen automatically via polling, but we trigger it manually
      await provider.onContextChange({}, { targetingKey: 'test-user-123', customAttribute: 'test-value' })

      // Evaluate same flag with second variation
      const secondValue = client.getStringValue('string-flag', 'default')
      expect(secondValue).toBe('blue')
      triggerBatch()

      // Should have 2 exposure calls (one for each variation)
      const exposuresCalls = getExposuresCalls()
      expect(exposuresCalls).toHaveLength(2)

      // Parse both exposure events
      const firstExposureEvents = parseExposureEvents(exposuresCalls[0][1].body)
      const secondExposureEvents = parseExposureEvents(exposuresCalls[1][1].body)

      // First exposure should have variation-a
      expect(firstExposureEvents[0].variant.key).toBe('variation-a')

      // Second exposure should have variation-b
      expect(secondExposureEvents[0].variant.key).toBe('variation-b')
    })

    it('should clear exposure cache when configuration createdAt changes', async () => {
      // Create two responses with different createdAt timestamps
      const firstResponse = {
        ...precomputedServerResponse,
        data: {
          ...precomputedServerResponse.data,
          attributes: {
            ...precomputedServerResponse.data.attributes,
            createdAt: 1731939805123,
          },
        },
      }

      const secondResponse = {
        ...precomputedServerResponse,
        data: {
          ...precomputedServerResponse.data,
          attributes: {
            ...precomputedServerResponse.data.attributes,
            createdAt: 1731939999999, // Different createdAt
          },
        },
      }

      let configFetchCount = 0

      // Mock fetch to return different configurations with different createdAt
      fetchMock.mockImplementation((url: string) => {
        if (url.includes('exposures')) {
          return Promise.resolve({ ok: true, status: 200 })
        }
        if (url.includes('precompute-assignments')) {
          configFetchCount++
          return Promise.resolve({
            ok: true,
            text: async () =>
              JSON.stringify(await Promise.resolve(configFetchCount === 1 ? firstResponse : secondResponse)),
          })
        }
        return Promise.resolve({ ok: true })
      })

      // Set context before provider initialization
      await OpenFeature.setContext({
        targetingKey: 'test-user-123',
        customAttribute: 'test-value',
      })

      // Initialize provider with first configuration
      const provider = new DatadogProvider(providerConfig)
      await OpenFeature.setProviderAndWait(provider)
      const client = OpenFeature.getClient()

      // Evaluate flag with first configuration
      client.getStringValue('string-flag', 'default')
      triggerBatch()

      // Verify first exposure was logged
      expect(getExposuresCalls()).toHaveLength(1)

      // Fetch the same assignment with a changed configuration timestamp.
      await provider.onContextChange({}, { targetingKey: 'test-user-123', customAttribute: 'test-value' })

      // Receiving configuration does not itself emit an exposure.
      expect(getExposuresCalls()).toHaveLength(1)
      // The next evaluation can emit another exposure despite identical assignment IDs.
      client.getStringValue('string-flag', 'default')
      triggerBatch()

      expect(getExposuresCalls()).toHaveLength(2)
    })

    it('should not clear exposure cache on initial page load', async () => {
      // This test simulates a page reload where the cache already has entries from a previous session
      const response = {
        ...precomputedServerResponse,
        data: {
          ...precomputedServerResponse.data,
          attributes: {
            ...precomputedServerResponse.data.attributes,
            createdAt: 1731939805123,
          },
        },
      }

      fetchMock.mockImplementation((url: string) => {
        if (url.includes('exposures')) {
          return Promise.resolve({ ok: true, status: 200 })
        }
        if (url.includes('precompute-assignments')) {
          return Promise.resolve({
            ok: true,
            text: async () => JSON.stringify(await Promise.resolve(response)),
          })
        }
        return Promise.resolve({ ok: true })
      })

      // Set context before provider initialization
      await OpenFeature.setContext({
        targetingKey: 'test-user-123',
        customAttribute: 'test-value',
      })

      // Initialize provider and evaluate flag to populate cache
      const provider1 = new DatadogProvider(providerConfig)
      await OpenFeature.setProviderAndWait(provider1)
      const client1 = OpenFeature.getClient()

      const written = nextWrite()
      client1.getStringValue('string-flag', 'default')
      triggerBatch()
      await written

      // Verify first exposure was logged
      expect(getExposuresCalls()).toHaveLength(1)

      // Simulate page reload: clear providers but keep IndexedDB
      await OpenFeature.clearProviders()
      fetchMock.mockClear()

      // Re-initialize provider (simulating page reload)
      const provider2 = new DatadogProvider(providerConfig)
      await OpenFeature.setProviderAndWait(provider2)
      const client2 = OpenFeature.getClient()

      // Evaluate same flag - should NOT log because cache persisted from IndexedDB
      client2.getStringValue('string-flag', 'default')
      triggerBatch()

      // Should have no new exposure calls (cache was loaded from IndexedDB)
      expect(getExposuresCalls()).toHaveLength(0)
    })

    it('should not clear exposure cache when configuration createdAt stays the same', async () => {
      // Create two responses with same createdAt
      const firstResponse = {
        ...precomputedServerResponse,
        data: {
          ...precomputedServerResponse.data,
          attributes: {
            ...precomputedServerResponse.data.attributes,
            createdAt: 1731939805123,
          },
        },
      }

      const secondResponse = {
        ...precomputedServerResponse,
        data: {
          ...precomputedServerResponse.data,
          attributes: {
            ...precomputedServerResponse.data.attributes,
            createdAt: 1731939805123, // Same createdAt
          },
        },
      }

      let configFetchCount = 0

      // Mock fetch to return configurations with same createdAt
      fetchMock.mockImplementation((url: string) => {
        if (url.includes('exposures')) {
          return Promise.resolve({ ok: true, status: 200 })
        }
        if (url.includes('precompute-assignments')) {
          configFetchCount++
          return Promise.resolve({
            ok: true,
            text: async () =>
              JSON.stringify(await Promise.resolve(configFetchCount === 1 ? firstResponse : secondResponse)),
          })
        }
        return Promise.resolve({ ok: true })
      })

      // Set context before provider initialization
      await OpenFeature.setContext({
        targetingKey: 'test-user-123',
        customAttribute: 'test-value',
      })

      // Initialize provider with first configuration
      const provider = new DatadogProvider(providerConfig)
      await OpenFeature.setProviderAndWait(provider)
      const client = OpenFeature.getClient()

      // Evaluate flag with first configuration
      client.getStringValue('string-flag', 'default')
      triggerBatch()

      // Verify first exposure was logged
      expect(getExposuresCalls()).toHaveLength(1)

      // Fetch new configuration with same createdAt (cache should NOT be cleared)
      await provider.onContextChange({}, { targetingKey: 'test-user-123', customAttribute: 'test-value' })

      // Evaluate same flag - should not log again because cache was not cleared
      client.getStringValue('string-flag', 'default')
      triggerBatch()

      // Should still have only 1 exposure call (cache was not cleared)
      expect(getExposuresCalls()).toHaveLength(1)
    })
  })
})
