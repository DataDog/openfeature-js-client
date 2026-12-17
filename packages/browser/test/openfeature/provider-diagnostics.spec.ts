import { createHttpRequest } from '@datadog/browser-core'
import type { Logger } from '@openfeature/web-sdk'
import { OpenFeature, ProviderStatus } from '@openfeature/web-sdk'
import * as cacheHelpers from '../../src/cache/helpers'
import { IndexedDBAssignmentCache } from '../../src/cache/indexeddb-assignment-cache'
import { IndexedDBFlagsCache } from '../../src/cache/indexeddb-flags-cache'
import type { FlaggingInitConfiguration } from '../../src/domain/configuration'
import { DatadogProvider } from '../../src/openfeature/provider'
import { withRetry, withTimeout } from '../../src/transport/fetch'
import precomputedResponse from '../data/precomputed-v1.json'
import { createDeferred } from '../transport/fetchTestUtils'
import { expectLoadArithmetic, observeConfigurationLoads } from './configuration-load-helpers'
import { diagnosticRecords } from './diagnostic-contract'

const mockSend = jest.fn()
jest.mock('@datadog/browser-core', () => ({
  ...jest.requireActual('@datadog/browser-core'),
  createHttpRequest: jest.fn(() => ({ send: mockSend, sendOnExit: mockSend })),
}))

const logger: Logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
const success = () => Promise.resolve(new Response(JSON.stringify(precomputedResponse), { status: 200 }))
const failure = () => Promise.reject(new TypeError('private network failure details'))
const baseOptions: FlaggingInitConfiguration = {
  clientToken: 'test-token',
  applicationId: 'app-1',
  env: 'test',
  trackExposures: false,
  enableFlagEvaluationTracking: false,
  enableRumFeatureFlagTracking: false,
}

// These assertions cover lifecycle limits; configuration-load emission is covered separately.
const lifecycleRecords = (data: string) =>
  diagnosticRecords(data).filter((record) => record.payload.event_type !== 'configuration_load')

async function eventTypes(provider: DatadogProvider): Promise<string[]> {
  await provider.onClose()
  return mockSend.mock.calls.flatMap(([request]) =>
    lifecycleRecords(request.data).map((record) => record.payload.initialization?.outcome ?? record.payload.event_type)
  )
}

describe('provider diagnostics', () => {
  const options = baseOptions
  beforeEach(() => {
    jest.useFakeTimers()
    jest.clearAllMocks()
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(IndexedDBFlagsCache.prototype, 'get').mockResolvedValue(undefined)
    jest.spyOn(IndexedDBFlagsCache.prototype, 'set').mockImplementation(() => {})
  })
  afterEach(() => {
    expect(console.log).not.toHaveBeenCalled()
    jest.clearAllTimers()
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('emits telemetry even when evaluation, exposure and RUM reporting are disabled', async () => {
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: success })
    await provider.initialize()
    expect(createHttpRequest).toHaveBeenCalledTimes(1)
    expect(await eventTypes(provider)).toEqual(['ready'])
  })

  it('finishes provider shutdown when the final diagnostic upload throws', async () => {
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: success })
    await provider.initialize()
    mockSend.mockImplementationOnce(() => {
      throw new Error('transport unavailable')
    })
    await expect(provider.onClose()).resolves.toBeUndefined()
    expect(provider.status).toBe(ProviderStatus.NOT_READY)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('continues evaluation tracking when a closed provider is initialized again', async () => {
    const provider = new DatadogProvider({
      ...options,
      flagConfigurationFetch: success,
      enableFlagEvaluationTracking: true,
    })
    try {
      for (let run = 1; run <= 2; run++) {
        await OpenFeature.setProviderAndWait('telemetry-restart', provider)
        expect(OpenFeature.getClient('telemetry-restart').getBooleanValue('boolean-flag', false)).toBe(true)
        await OpenFeature.clearProviders()
        const evaluations = mockSend.mock.calls.flatMap(([request]) =>
          request.data
            .split('\n')
            .map((line: string) => JSON.parse(line))
            .filter((event: { flag?: unknown }) => event.flag)
        )
        expect(evaluations).toHaveLength(run)
        const diagnostics = mockSend.mock.calls.flatMap(([request]) =>
          request.data
            .split('\n')
            .flatMap((line: string) => (JSON.parse(line).type === 'sdk_diagnostic' ? lifecycleRecords(line) : []))
        )
        expect(diagnostics.map((record) => record.payload.initialization?.outcome)).toEqual(Array(run).fill('ready'))
        expect(jest.getTimerCount()).toBe(0)
      }
    } finally {
      await OpenFeature.clearProviders()
    }
  })

  it.each(['failed', 'cached_fallback'])('reports %s when a closed provider is initialized again', async (outcome) => {
    const fetch = jest.fn().mockImplementationOnce(success).mockImplementation(failure)
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: fetch })
    await provider.initialize()
    await provider.onClose()
    await jest.advanceTimersByTimeAsync(10)
    const restartedAt = Date.now()

    if (outcome === 'failed') {
      await expect(provider.initialize({ targetingKey: 'new' })).rejects.toThrow()
    } else {
      await provider.initialize()
    }
    expect(await eventTypes(provider)).toEqual(['ready', outcome])
    const diagnostics = mockSend.mock.calls.flatMap(([request]) => lifecycleRecords(request.data))
    expect(diagnostics[1].payload.initialization.started_at_ms).toBe(restartedAt)
  })

  it('allows one fetch-error report in each initialize-to-close lifecycle', async () => {
    const fetch = jest.fn()
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: fetch })
    for (let run = 1; run <= 2; run++) {
      fetch.mockImplementationOnce(success).mockImplementation(failure)
      await provider.initialize()
      await provider.onContextChange({}, {})
      await provider.onContextChange({}, {})
      expect(await eventTypes(provider)).toEqual(Array(run).fill(['ready', 'provider_error']).flat())
    }
  })

  it.each(['success', 'failure'])('ignores a late %s from an initialization closed before restart', async (result) => {
    let finishFirst!: (response: Response) => void
    let failFirst!: (error: Error) => void
    let finishSecond!: (response: Response) => void
    const fetch = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve, reject) => {
            finishFirst = resolve
            failFirst = reject
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishSecond = resolve
          })
      )
    const provider = new DatadogProvider({ ...options, initializationTimeoutMs: 0, flagConfigurationFetch: fetch })
    const first = provider.initialize()
    await provider.onClose()
    const second = provider.initialize()
    if (result === 'success') finishFirst(await success())
    else failFirst(new Error('old request failed'))
    await jest.advanceTimersByTimeAsync(30_000)
    const diagnostics = mockSend.mock.calls.flatMap(([request]) => lifecycleRecords(request.data))
    expect(diagnostics.map((record) => record.payload.initialization?.outcome)).toEqual(['incomplete'])

    finishSecond(await success())
    await Promise.all([first, second])
    expect(await eventTypes(provider)).toEqual(['incomplete', 'ready'])
    expect(jest.getTimerCount()).toBe(0)
  })

  it('emits real startup evidence without any flag evaluation or RUM', async () => {
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: success })
    await provider.initialize()
    await provider.onContextChange({}, { targetingKey: 'second-context' })
    expect(await eventTypes(provider)).toEqual(['ready'])
  })

  it('reports a fetch error and failed initialization when no configuration is available', async () => {
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: failure })
    await expect(provider.initialize()).rejects.toThrow()
    expect(await eventTypes(provider)).toEqual(['failed'])
    expect(JSON.stringify(mockSend.mock.calls)).not.toContain('private network failure details')
  })

  it('reports fetch failure with stale fallback, without claiming fresh readiness', async () => {
    const fetch = jest.fn().mockImplementationOnce(success).mockImplementation(failure)
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: fetch })
    await provider.initialize()
    await provider.onContextChange({}, {})
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(await eventTypes(provider)).toEqual(['ready', 'provider_error'])
  })

  it('does not treat superseded configuration requests as failures', async () => {
    const fetch: typeof globalThis.fetch = jest
      .fn()
      .mockImplementationOnce(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(new DOMException('Superseded', 'AbortError')))
          })
      )
      .mockImplementation(success)
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: fetch })
    const initializing = provider.initialize()
    await provider.onContextChange({}, { targetingKey: 'new' })
    await initializing
    expect(await eventTypes(provider)).toEqual(['ready'])
  })

  it('preserves the error report when a request is superseded during cache fallback', async () => {
    jest.spyOn(cacheHelpers, 'hasIndexedDB').mockReturnValue(true)
    const fetch = jest
      .fn()
      .mockImplementationOnce(success)
      .mockImplementationOnce(failure)
      .mockImplementationOnce(success)
      .mockImplementation(failure)
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: fetch })
    await provider.initialize()

    // This context has no in-memory configuration. Keep its persistent cache lookup pending.
    jest.mocked(IndexedDBFlagsCache.prototype.get).mockReturnValueOnce(new Promise(() => {}))
    const superseded = provider.onContextChange({}, { targetingKey: 'superseded' })
    await jest.advanceTimersByTimeAsync(0)
    expect(IndexedDBFlagsCache.prototype.get).toHaveBeenLastCalledWith(
      { targetingKey: 'superseded' },
      false,
      expect.any(Object),
      expect.any(Function)
    )
    await provider.onContextChange({}, { targetingKey: 'current' })
    await superseded
    await jest.advanceTimersByTimeAsync(30_000)
    expect(mockSend.mock.calls.flatMap(([request]) => lifecycleRecords(request.data))).toHaveLength(1)

    // A later genuine failure must still report, even when the current configuration is usable.
    await provider.onContextChange({}, { targetingKey: 'current' })
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(await eventTypes(provider)).toEqual(['ready', 'provider_error'])
  })

  it('preserves the error report when an update is superseded during exposure-cache cleanup', async () => {
    const observed = observeConfigurationLoads()
    jest.spyOn(cacheHelpers, 'hasIndexedDB').mockReturnValue(true)
    const fetch = jest
      .fn()
      .mockImplementationOnce(success)
      .mockImplementationOnce(failure)
      .mockImplementationOnce(success)
      .mockImplementation(failure)
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: fetch })
    await provider.initialize()
    const cached = jest.mocked(IndexedDBFlagsCache.prototype.set).mock.calls[0][0]
    const fallback = {
      ...cached,
      precomputed: {
        ...cached.precomputed!,
        context: { targetingKey: 'superseded' },
        response: {
          ...cached.precomputed!.response,
          data: {
            ...cached.precomputed!.response.data,
            attributes: {
              ...cached.precomputed!.response.data.attributes,
              createdAt: cached.precomputed!.response.data.attributes.createdAt + 1,
            },
          },
        },
      },
    }
    jest.mocked(IndexedDBFlagsCache.prototype.get).mockResolvedValueOnce(fallback)
    let finishClear!: () => void
    const clear = jest.spyOn(IndexedDBAssignmentCache.prototype, 'clear').mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishClear = resolve
        })
    )
    const superseded = provider.onContextChange({}, { targetingKey: 'superseded' })
    await jest.advanceTimersByTimeAsync(0)
    expect(clear).toHaveBeenCalledTimes(1)
    await provider.onContextChange({}, { targetingKey: 'current' })
    await superseded
    expect(provider.status).toBe(ProviderStatus.READY)
    finishClear()
    await jest.advanceTimersByTimeAsync(30_000)
    const prematureErrors = mockSend.mock.calls
      .flatMap(([request]) => lifecycleRecords(request.data))
      .filter((record) => record.payload.event_type === 'provider_error').length
    mockSend.mockClear()
    await provider.onContextChange({}, { targetingKey: 'current' })
    expect(provider.status).toBe(ProviderStatus.STALE)
    const nextErrors = (await eventTypes(provider)).filter((type) => type === 'provider_error').length
    expect({ prematureErrors, nextErrors }).toEqual({ prematureErrors: 0, nextErrors: 1 })
    expect(observed.records().map(({ source, outcome }) => [source, outcome])).toEqual([
      ['fetch', 'installed'],
      ['fetch', 'installed'],
      ['fetch', 'failed'],
      ['cache', 'installed'],
    ])
  })

  it('does not claim readiness when startup only recovers from persistent cache', async () => {
    const observed = observeConfigurationLoads()
    jest.spyOn(cacheHelpers, 'hasIndexedDB').mockReturnValue(true)
    const warmup = new DatadogProvider({ ...options, flagConfigurationFetch: success })
    await warmup.initialize()
    const cached = jest.mocked(IndexedDBFlagsCache.prototype.set).mock.calls[0][0]
    await warmup.onClose()
    mockSend.mockClear()
    jest.mocked(IndexedDBFlagsCache.prototype.get).mockResolvedValue(cached)

    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: failure })
    await provider.initialize()
    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(await eventTypes(provider)).toEqual(['cached_fallback'])
    expect(observed.observer.mock.calls[1][0].initializationLoad).toBe(observed.records()[2])
    expect(observed.records()[2]).toMatchObject({ source: 'cache', outcome: 'installed' })
  })

  it('reports malformed configuration without a successful readiness event', async () => {
    const provider = new DatadogProvider({
      ...options,
      flagConfigurationFetch: () => Promise.resolve(new Response('{}', { status: 200 })),
    })
    await expect(provider.initialize()).rejects.toThrow('Precomputed configuration response is missing data')
    expect(await eventTypes(provider)).toEqual(['failed'])
  })

  it('waits for a slow successful initialization with the initialization timeout disabled', async () => {
    let finish: ((response: Response) => void) | undefined
    const fetch: typeof globalThis.fetch = () =>
      new Promise((resolve) => {
        finish = resolve
      })
    const provider = new DatadogProvider({ ...options, initializationTimeoutMs: 0, flagConfigurationFetch: fetch })
    const initializing = provider.initialize()
    await jest.advanceTimersByTimeAsync(31_000)
    expect(mockSend).not.toHaveBeenCalled()
    finish?.(new Response(JSON.stringify(precomputedResponse), { status: 200 }))
    await initializing
    expect(await eventTypes(provider)).toEqual(['ready'])
  })

  it('does not log or upload flag data when evaluation reporting is disabled', async () => {
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: success })
    await provider.initialize()
    const details = provider.resolveBooleanEvaluation('missing-test-flag', true, {}, logger)
    expect(console.log).not.toHaveBeenCalled()
    await eventTypes(provider)
    expect(JSON.stringify(mockSend.mock.calls)).not.toContain('missing-test-flag')
    expect(details.value).toBe(true)
  })
  it('reports one completed load for coalesced updates and identifies the initialization winner', async () => {
    const observed = observeConfigurationLoads()
    const response = createDeferred<Response>()
    const fetch = jest.fn(() => response.promise)
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: fetch })
    const initialize = provider.initialize({ targetingKey: 'one' })
    const joined = provider.onContextChange({}, { targetingKey: 'one' })
    expect(observed.records()).toEqual([])
    response.resolve(await success())
    await Promise.all([initialize, joined])
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(observed.records()).toHaveLength(1)
    const [record] = observed.records()
    expect(record).toMatchObject({ trigger: 'initialization', source: 'fetch', outcome: 'installed' })
    expect(record.fetch?.request_timeout_ms).toBeUndefined()
    expect(record.fetch?.attempt_count).toBeUndefined()
    expect(observed.observer.mock.calls[0][0].initializationLoad).toBe(record)
    expectLoadArithmetic(record)
    await provider.onClose()
  })

  it.each(['supersede', 'close', 'clear'] as const)(
    'discards every pending record on %s and supports restart',
    async (action) => {
      const observed = observeConfigurationLoads()
      const response = createDeferred<Response>()
      const fetch = jest
        .fn()
        .mockImplementationOnce(() => response.promise)
        .mockImplementation(success)
      const provider = new DatadogProvider({ ...options, flagConfigurationFetch: fetch })
      const first = provider.initialize()
      if (action === 'supersede') await provider.onContextChange({}, { targetingKey: 'winner' })
      else if (action === 'close') await provider.onClose()
      else await provider.clearCachedData()
      expect(observed.records()).toHaveLength(action === 'supersede' ? 1 : 0)
      response.resolve(await success())
      await first
      if (action !== 'supersede') await provider.initialize()
      expect(observed.records()).toHaveLength(1)
      expect(observed.observer.mock.calls[0][0].initializationLoad).toBe(observed.records()[0])
      await provider.onClose()
    }
  )

  it('folds a timeout followed by success into one load with sticky timeout exhaustion', async () => {
    const observed = observeConfigurationLoads()
    jest.spyOn(Math, 'random').mockReturnValue(0.5)
    const fetch = jest
      .fn()
      .mockImplementationOnce(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason))
          })
      )
      .mockImplementation(success)
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: withRetry(withTimeout(fetch, 25), 1) })
    const initializing = provider.initialize()
    await jest.advanceTimersByTimeAsync(75)
    await initializing
    expect(observed.records()).toHaveLength(1)
    const [record] = observed.records()
    expect(record.fetch).toMatchObject({
      attempt_count: 2,
      request_timeout_ms: 25,
      request_timeout_exhausted: true,
      retry_wait_ms: 50,
    })
    expect(record).toMatchObject({ outcome: 'installed', timings: { load_ms: 75 } })
    expectLoadArithmetic(record)
    await provider.onClose()
  })

  it.each(['body', 'json', 'validation', 'http', '304', 'timeout'] as const)(
    'classifies %s failures across credential redaction',
    async (kind) => {
      const observed = observeConfigurationLoads()
      const fetch = async () => {
        if (kind === 'timeout') throw new DOMException('private credential', 'TimeoutError')
        if (kind === 'http')
          return {
            ok: false,
            status: 500,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => {
              throw new TypeError('private credential')
            },
          } as unknown as Response
        if (kind === '304') return new Response(null, { status: 304 })
        if (kind === 'body')
          return {
            ok: true,
            headers: new Headers(),
            text: async () => {
              throw new TypeError('private credential')
            },
          } as unknown as Response
        return new Response(kind === 'json' ? '{' : '{}')
      }
      const provider = new DatadogProvider({ ...options, flagConfigurationFetch: fetch })
      await expect(
        provider.initialize({ targetingKey: 'user', dd_assignment_token: 'private-credential' })
      ).rejects.toThrow()
      const [record] = observed.records()
      const parse = kind === 'json' || kind === 'validation'
      expect(record.failure).toEqual({
        code: parse
          ? 'PARSE_ERROR'
          : kind === 'body'
            ? 'NETWORK_ERROR'
            : kind === 'timeout'
              ? 'REQUEST_TIMEOUT'
              : 'HTTP_ERROR',
        phase: parse ? 'parse' : 'load',
      })
      expect(record.timings).not.toHaveProperty('install_ms')
      if (!parse) expect(record.timings).not.toHaveProperty('parse_ms')
      expect(JSON.stringify(observed.records())).not.toContain('private credential')
      expectLoadArithmetic(record)
      await provider.onClose()
    }
  )

  it('records installation rejection after reconciliation starts', async () => {
    const observed = observeConfigurationLoads()
    const provider = new DatadogProvider({ ...options, expireAfter: 0, flagConfigurationFetch: success })
    await expect(provider.initialize()).rejects.toThrow()
    expect(observed.records()).toHaveLength(1)
    expect(observed.records()[0]).toMatchObject({
      outcome: 'failed',
      failure: { code: 'INSTALL_FAILED', phase: 'install' },
      timings: { install_ms: 0 },
    })
    expect(observed.observer.mock.calls[0][0]).not.toHaveProperty('initializationLoad')
    await provider.onClose()
  })

  it.each(['sync', 'async'])(
    'isolates %s observer failures from installation, readiness, evaluation and subsequent loads',
    async (kind) => {
      const observed = observeConfigurationLoads()
      observed.observer.mockImplementation(() => {
        if (kind === 'async') return Promise.reject(new Error('observer failed'))
        throw new Error('observer failed')
      })
      const provider = new DatadogProvider({
        ...options,
        flagConfigurationFetch: success,
        experimentalResponseSigning: { mode: 'off' },
      })
      await provider.initialize()
      await provider.onContextChange({}, {})
      expect(provider.status).toBe(ProviderStatus.READY)
      expect(provider.resolveBooleanEvaluation('boolean-flag', false, {}, logger).value).toBe(true)
      expect(observed.records()).toHaveLength(2)
      expect(observed.records()[1].trigger).toBe('context_change')
      expect(await eventTypes(provider)).toEqual(['ready'])
    }
  )
  it('includes required reconciliation in installation and does not await persistent writes', async () => {
    const observed = observeConfigurationLoads()
    jest.spyOn(cacheHelpers, 'hasIndexedDB').mockReturnValue(true)
    jest.mocked(IndexedDBFlagsCache.prototype.set).mockImplementation(() => new Promise<void>(() => {}))
    const changed = {
      data: {
        ...precomputedResponse.data,
        attributes: {
          ...precomputedResponse.data.attributes,
          createdAt: precomputedResponse.data.attributes.createdAt + 1,
        },
      },
    }
    const fetch = jest
      .fn()
      .mockImplementationOnce(success)
      .mockImplementation(async () => new Response(JSON.stringify(changed)))
    const provider = new DatadogProvider({ ...options, flagConfigurationFetch: fetch })
    await provider.initialize()
    const reconciliation = createDeferred<void>()
    jest.spyOn(IndexedDBAssignmentCache.prototype, 'clear').mockImplementationOnce(() => reconciliation.promise)
    const updating = provider.onContextChange({}, {})
    await jest.advanceTimersByTimeAsync(35)
    expect(observed.records()).toHaveLength(1)
    reconciliation.resolve()
    await updating
    expect(observed.records()[1]).toMatchObject({
      duration_ms: 35,
      timings: { load_ms: 0, parse_ms: 0, install_ms: 35 },
    })
    expectLoadArithmetic(observed.records()[1])
    await provider.onClose()
  })
})
