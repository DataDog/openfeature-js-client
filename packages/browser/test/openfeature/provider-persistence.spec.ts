import { INTAKE_SITE_STAGING } from '@datadog/browser-core'
import type { FlagsConfiguration } from '@datadog/flagging-core'
import type { TimeStamp } from '@datadog/js-core/time'
import { ProviderStatus } from '@openfeature/web-sdk'
import { IDBFactory } from 'fake-indexeddb'
import { IndexedDBFlagsCache } from '../../src/cache/indexeddb-flags-cache'
import type { FlaggingInitConfiguration } from '../../src/domain/configuration'
import { DatadogProvider } from '../../src/openfeature/provider'
import precomputedResponse from '../data/precomputed-v1.json'

describe('DatadogProvider IndexedDB persistence', () => {
  let fetchMock: jest.Mock
  let originalFetch: typeof global.fetch

  const options: FlaggingInitConfiguration = {
    clientToken: 'xxx',
    applicationId: 'xxx',
    env: 'test',
    site: INTAKE_SITE_STAGING,
    enableExposureLogging: false,
    enableFlagEvaluationTracking: false,
    enableRumFeatureFlagTracking: false,
  }

  const successfulFetchMock = () =>
    jest.fn().mockImplementation(async () => ({
      ok: true,
      headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
      text: async () => JSON.stringify(await precomputedResponse),
    }))

  const failingFetchMock = () =>
    jest.fn().mockImplementation(async () => {
      throw new Error('Network error')
    })

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  beforeEach(() => {
    // Reset IndexedDB between tests
    globalThis.indexedDB = new IDBFactory()
    fetchMock = successfulFetchMock()
    global.fetch = fetchMock
  })

  describe('persists flags on successful fetch', () => {
    it('restores the obfuscation descriptor and map together after a restart', async () => {
      const context = { targetingKey: 'obfuscated-user' }
      const digest = 'a60479237ef2f69175bbe0bd581966d1583766941815dc1d414c883767795190'
      const payload = {
        data: {
          attributes: {
            createdAt: '2026-09-30T00:00:00Z',
            obfuscated: true,
            obfuscation: { scheme: 'flag-key-sha256-v1', salt: '000102030405060708090a0b0c0d0e0f' },
            flags: { [digest]: precomputedResponse.data.attributes.flags['boolean-flag'] },
          },
        },
      }
      fetchMock.mockResolvedValue({ ok: true, text: async () => JSON.stringify(await payload) })
      const provider = new DatadogProvider(options)
      await provider.initialize(context)
      await flushAsync()
      await provider.onClose()

      const stored = await new IndexedDBFlagsCache(options.clientToken).get(context)
      expect(stored?.precomputed?.response).toEqual(payload)
      global.fetch = failingFetchMock()
      const restarted = new DatadogProvider(options)
      await restarted.initialize(context)
      expect(restarted.status).toBe(ProviderStatus.STALE)
      const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
      expect(restarted.resolveBooleanEvaluation('new-route-planner', false, context, logger).value).toBe(true)
      await restarted.onClose()
    })

    it('should persist flags to IndexedDB after initialize', async () => {
      const provider = new DatadogProvider(options)
      const context = { targetingKey: 'user-1' }
      await provider.initialize(context)

      // Allow fire-and-forget persist to complete
      await flushAsync()

      // Verify flags were persisted
      const cache = new IndexedDBFlagsCache(options.clientToken)
      const stored = await cache.get(context)
      expect(stored).toBeDefined()
      expect(stored!.precomputed!.response.data.attributes.flags['string-flag'].variationValue).toBe('red')
    })

    it('should persist flags to IndexedDB after onContextChange', async () => {
      const provider = new DatadogProvider(options)
      await provider.initialize({ targetingKey: 'user-1' })

      const newContext = { targetingKey: 'user-2' }
      await provider.onContextChange({ targetingKey: 'user-1' }, newContext)

      // Allow fire-and-forget persist to complete
      await flushAsync()

      const cache = new IndexedDBFlagsCache(options.clientToken)
      const stored = await cache.get(newContext)
      expect(stored).toBeDefined()
      expect(stored!.precomputed).toBeDefined()
    })
  })

  describe('falls back to cached flags on network failure', () => {
    it('should preserve initialFlagsConfiguration as an in-memory fallback', async () => {
      const context = { targetingKey: 'initial-user' }
      const initialFlagsConfiguration: FlagsConfiguration = {
        precomputed: {
          response: precomputedResponse as any,
          context,
          fetchedAt: 1731939819456 as TimeStamp,
        },
      }
      global.fetch = failingFetchMock()
      const provider = new DatadogProvider({ ...options, initialFlagsConfiguration })

      await provider.initialize(context)

      expect(provider.status).toBe(ProviderStatus.STALE)
      const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
      expect(provider.resolveStringEvaluation('string-flag', 'default', {}, mockLogger).value).toBe('red')
    })

    it('should use IndexedDB cache and enter STALE state when network fails', async () => {
      // First: seed IndexedDB with a known config
      const context = { targetingKey: 'cached-user' }
      const seedConfig: FlagsConfiguration = {
        precomputed: {
          response: precomputedResponse as any,
          context,
          fetchedAt: 1731939819456 as TimeStamp,
        },
      }
      const cache = new IndexedDBFlagsCache(options.clientToken)
      cache.set(seedConfig, context)
      await flushAsync()

      // Now create a provider with a failing fetch
      global.fetch = failingFetchMock()
      const provider = new DatadogProvider(options)
      await provider.initialize(context)

      // Provider should be STALE (not READY) — serving cached data
      expect(provider.status).toBe(ProviderStatus.STALE)

      // Evaluations should work using cached flags
      const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
      const result = provider.resolveStringEvaluation('string-flag', 'default', {}, mockLogger)
      expect(result.value).toBe('red')
    })

    it.each([
      ['installs cached flags that are younger than maxStaleAge', 59 * 60 * 1000, ProviderStatus.STALE],
      ['does not install cached flags that are older than maxStaleAge', 60 * 60 * 1000, ProviderStatus.ERROR],
    ])('%s', async (_, age, status) => {
      const context = { targetingKey: 'cached-user' }
      const fetchedAt = (Date.now() - age) as TimeStamp
      new IndexedDBFlagsCache(options.clientToken).set(
        { precomputed: { response: precomputedResponse as any, context, fetchedAt } },
        context
      )
      await flushAsync()
      global.fetch = failingFetchMock()
      const provider = new DatadogProvider({ ...options, maxStaleAge: 60 * 60 * 1000 })
      const initialized = provider.initialize(context)
      if (status === ProviderStatus.ERROR) await expect(initialized).rejects.toThrow('older than maxStaleAge')
      else await initialized
      expect(provider.status).toBe(status)
      await provider.onClose()
    })

    it('should throw when network fails and no cache exists', async () => {
      global.fetch = failingFetchMock()
      const provider = new DatadogProvider(options)

      await expect(provider.initialize({ targetingKey: 'new-user' })).rejects.toThrow('Network error')
    })
  })

  describe('network-first strategy', () => {
    it('should prefer fresh network data over stale IndexedDB cache', async () => {
      // Seed IndexedDB with stale data
      const context = { targetingKey: 'user-1' }
      const staleConfig: FlagsConfiguration = {
        precomputed: {
          response: {
            data: {
              attributes: {
                createdAt: '0',
                flags: {
                  'string-flag': {
                    allocationKey: 'stale',
                    variationKey: 'stale',
                    variationType: 'string',
                    variationValue: 'stale-value',
                    reason: 'DEFAULT',
                    doLog: false,
                  },
                },
              },
            },
          },
          fetchedAt: 0 as TimeStamp,
        },
      }
      const cache = new IndexedDBFlagsCache(options.clientToken)
      cache.set(staleConfig, context)
      await flushAsync()

      // Create provider with working network
      const provider = new DatadogProvider(options)
      await provider.initialize(context)

      // Should use fresh network data, not stale cache
      const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
      const result = provider.resolveStringEvaluation('string-flag', 'default', {}, mockLogger)
      expect(result.value).toBe('red') // from network, not 'stale-value'
    })
  })

  describe('cache guards', () => {
    it('should NOT use cached flags for a different context', async () => {
      // Seed IndexedDB with cached data for user-1
      const contextA = { targetingKey: 'user-1' }
      const seedConfig: FlagsConfiguration = {
        precomputed: {
          response: precomputedResponse as any,
          context: contextA,
          fetchedAt: 1731939819456 as TimeStamp,
        },
      }
      const cache = new IndexedDBFlagsCache(options.clientToken)
      cache.set(seedConfig, contextA)
      await flushAsync()

      // Initialize with a DIFFERENT context — cache should miss
      global.fetch = failingFetchMock()
      const provider = new DatadogProvider(options)

      // Should throw because cache misses for user-2 and network fails
      await expect(provider.initialize({ targetingKey: 'user-2' })).rejects.toThrow('Network error')
    })

    it('should use cached flags when context matches', async () => {
      // Seed IndexedDB with cached data for user-1
      const context = { targetingKey: 'user-1' }
      const seedConfig: FlagsConfiguration = {
        precomputed: {
          response: precomputedResponse as any,
          context,
          fetchedAt: 1731939819456 as TimeStamp,
        },
      }
      const cache = new IndexedDBFlagsCache(options.clientToken)
      cache.set(seedConfig, context)
      await flushAsync()

      // Initialize with matching context — cache should hit
      global.fetch = failingFetchMock()
      const provider = new DatadogProvider(options)
      await provider.initialize(context)

      expect(provider.status).toBe(ProviderStatus.STALE)
      const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
      const result = provider.resolveStringEvaluation('string-flag', 'default', {}, mockLogger)
      expect(result.value).toBe('red')
    })
  })

  describe('current configuration fallback', () => {
    it('should reuse current configuration on context change when context still matches', async () => {
      const context = { targetingKey: 'user-1' }

      // Initialize successfully for user-1
      fetchMock = successfulFetchMock()
      global.fetch = fetchMock

      const provider = new DatadogProvider(options)
      await provider.initialize(context)
      expect(provider.status).toBe(ProviderStatus.READY)

      // Context change to same context, but fetch fails
      // Should reuse current config and go STALE
      global.fetch = failingFetchMock()
      await provider.onContextChange(context, context)

      expect(provider.status).toBe(ProviderStatus.STALE)
      const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
      const result = provider.resolveStringEvaluation('string-flag', 'default', {}, mockLogger)
      expect(result.value).toBe('red')
    })
  })

  describe('graceful degradation without IndexedDB', () => {
    it('should work normally when IndexedDB is unavailable', async () => {
      const originalIndexedDB = globalThis.indexedDB
      // @ts-expect-error — simulating unavailable IndexedDB
      delete globalThis.indexedDB

      try {
        const provider = new DatadogProvider(options)
        await provider.initialize({ targetingKey: 'user-1' })

        expect(provider.status).toBe(ProviderStatus.READY)
        const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        const result = provider.resolveStringEvaluation('string-flag', 'default', {}, mockLogger)
        expect(result.value).toBe('red')
      } finally {
        globalThis.indexedDB = originalIndexedDB
      }
    })

    it('should still throw on network error when IndexedDB is unavailable', async () => {
      const originalIndexedDB = globalThis.indexedDB
      // @ts-expect-error — simulating unavailable IndexedDB
      delete globalThis.indexedDB

      try {
        global.fetch = failingFetchMock()
        const provider = new DatadogProvider(options)
        await expect(provider.initialize({ targetingKey: 'user-1' })).rejects.toThrow('Network error')
      } finally {
        globalThis.indexedDB = originalIndexedDB
      }
    })
  })

  describe('with flagSelection', () => {
    const context = { targetingKey: 'user-1' }
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }

    it('does not recover a snapshot fetched under another selection', async () => {
      const checkout = new DatadogProvider({ ...options, flagSelection: { tags: ['checkout'] } })
      await checkout.initialize(context)
      await flushAsync()
      await checkout.onClose()

      global.fetch = failingFetchMock()
      const search = new DatadogProvider({ ...options, flagSelection: { tags: ['search'] } })
      await search.initialize(context).catch(() => undefined)

      expect(search.resolveStringEvaluation('string-flag', 'default', context, logger).value).toBe('default')
      await search.onClose()
    })

    it('recovers a snapshot fetched under the same canonical selection', async () => {
      const first = new DatadogProvider({ ...options, flagSelection: { tags: [' checkout', 'checkout'] } })
      await first.initialize(context)
      await flushAsync()
      await first.onClose()

      global.fetch = failingFetchMock()
      const restarted = new DatadogProvider({ ...options, flagSelection: { tags: ['checkout'] } })
      await restarted.initialize(context)

      expect(restarted.resolveStringEvaluation('string-flag', 'default', context, logger).value).toBe('red')
      await restarted.onClose()
    })
  })
})

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 50))
}
