import { TextEncoder } from 'node:util'
import { createHttpRequest, Observable, type PageMayExitEvent } from '@datadog/browser-core'
import { validateAndBuildFlaggingConfiguration } from '../../src/domain/configuration'
import { createInitializationDeadline } from '../../src/openfeature/initializationDeadline'
import { createLifecycleTelemetry } from '../../src/openfeature/lifecycleTelemetry'
import { createConfigurationLoad } from '../../src/transport/configurationLoad'
import { diagnosticRecords } from './diagnostic-contract'

const mockSend = jest.fn()
const mockSendOnExit = jest.fn()
const mockExit = new Observable<PageMayExitEvent>()
jest.mock('@datadog/browser-core', () => ({
  ...jest.requireActual('@datadog/browser-core'),
  createHttpRequest: jest.fn(() => ({ send: mockSend, sendOnExit: mockSendOnExit })),
  createPageMayExitObservable: () => mockExit,
}))

function configuration() {
  const config = validateAndBuildFlaggingConfiguration({
    clientToken: 'secret-client-token',
    applicationId: 'app-1',
    env: 'staging',
  })
  if (!config) throw new Error('Invalid test configuration')
  return config
}
const records = () => mockSend.mock.calls.flatMap(([request]) => diagnosticRecords(request.data))

describe('lifecycle diagnostic transport', () => {
  beforeAll(() => {
    // jsdom omits this browser API, used by browser-core to count non-ASCII bytes.
    Object.defineProperty(globalThis, 'TextEncoder', { value: TextEncoder, configurable: true })
  })
  beforeEach(() => {
    jest.useFakeTimers()
    jest.clearAllMocks()
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it.each(['ready', 'failed', 'cached_fallback'] as const)('sends one canonical %s report', (outcome) => {
    const telemetry = createLifecycleTelemetry(configuration())
    expect(mockSend).not.toHaveBeenCalled()
    jest.advanceTimersByTime(100)
    if (outcome === 'ready') telemetry.configurationReceived()
    jest.advanceTimersByTime(10)
    telemetry.settle(outcome)
    telemetry.settle(outcome)
    telemetry.stop()
    expect(records()).toHaveLength(1)
    expect(records()[0]).toEqual({
      type: 'sdk_diagnostic',
      schema_version: 1,
      payload: {
        event_type: 'sdk_initialization',
        timestamp: Date.now(),
        sdk_name: 'browser',
        sdk_version: '1.0.0-test',
        application_id: 'app-1',
        environment: 'staging',
        ...(outcome === 'ready' ? {} : { error_code: outcome === 'failed' ? 'INIT_FAILED' : 'CONFIG_FETCH_FAILED' }),
        initialization: {
          outcome,
          started_at_ms: Date.now() - 110,
          duration_ms: 110,
          final: true,
          timeout_budget: { limit_ms: 30_000, exhausted: false },
          milestones:
            outcome === 'ready'
              ? {
                  configuration_received: { elapsed_ms: 100 },
                  provider_ready: { elapsed_ms: 110 },
                }
              : {},
        },
      },
    })
    expect(JSON.stringify(records())).not.toContain('secret-client-token')
    telemetry.providerError()
    telemetry.stop()
    expect(mockSend).toHaveBeenCalledTimes(1)
  })

  it.each(['ready', 'failed', 'cached_fallback'] as const)('waits for slow %s without a timed snapshot', (outcome) => {
    const telemetry = createLifecycleTelemetry(configuration())
    jest.advanceTimersByTime(100)
    telemetry.configurationReceived()
    jest.advanceTimersByTime(60_000)
    expect(mockSend).not.toHaveBeenCalled()
    expect(mockSendOnExit).not.toHaveBeenCalled()
    telemetry.settle(outcome)
    telemetry.stop()
    const payloads = records().map((record) => record.payload)
    expect(payloads).toHaveLength(1)
    expect(payloads[0].initialization).toMatchObject({ outcome, final: true, duration_ms: 60_100 })
    expect(payloads[0].initialization).not.toHaveProperty('sequence')
  })

  it('queues a pending page-exit snapshot before the existing exit transport flushes', () => {
    const config = configuration()
    const telemetry = createLifecycleTelemetry(config)
    expect(createHttpRequest).toHaveBeenCalledWith([config.flagEvaluationEndpointBuilder], expect.any(Function))
    mockExit.notify({ reason: 'page_hide' })
    expect(mockSendOnExit).toHaveBeenCalledTimes(1)
    const snapshot = diagnosticRecords(mockSendOnExit.mock.calls[0][0].data)[0].payload
    expect(snapshot.initialization).toMatchObject({
      outcome: 'incomplete',
      reason: 'page_exit',
      final: false,
      duration_ms: 0,
    })
    mockExit.notify({ reason: 'page_hide' })
    expect(mockSendOnExit).toHaveBeenCalledTimes(1)
    telemetry.configurationReceived()
    telemetry.settle('ready')
    telemetry.stop()
    expect(records()[0].payload.initialization).toMatchObject({ outcome: 'ready', final: true })
    expect(records()[0].payload.initialization.started_at_ms).toBe(snapshot.initialization.started_at_ms)
  })

  it('reports provider close while pending once', () => {
    const telemetry = createLifecycleTelemetry(configuration())
    telemetry.stop()
    jest.advanceTimersByTime(60_000)
    mockExit.notify({ reason: 'page_hide' })
    expect(records()).toHaveLength(1)
    expect(records()[0].payload.initialization).toMatchObject({
      outcome: 'incomplete',
      reason: 'provider_closed',
      final: false,
    })
    expect(mockSendOnExit).not.toHaveBeenCalled()
  })

  it('reports only provider close after a long pending initialization', () => {
    const telemetry = createLifecycleTelemetry(configuration())
    jest.advanceTimersByTime(30_000)
    telemetry.stop()
    expect(records()).toHaveLength(1)
    expect(records()[0].payload.initialization.reason).toBe('provider_closed')
  })

  it('bounds provider errors to one after initialization settles', () => {
    const telemetry = createLifecycleTelemetry(configuration())
    telemetry.providerError()
    telemetry.settle('cached_fallback')
    telemetry.providerError()
    telemetry.providerError()
    telemetry.stop()
    expect(records().map((record) => record.payload.event_type)).toEqual(['sdk_initialization', 'provider_error'])
    expect(records()[1].payload.error_code).toBe('CONFIG_FETCH_FAILED')
    expect(records()[1].payload.initialization).toBeUndefined()
  })

  it('keeps monotonic durations when the wall clock moves forward', () => {
    const telemetry = createLifecycleTelemetry(configuration())
    jest.advanceTimersByTime(10)
    telemetry.configurationReceived()
    jest.setSystemTime(Date.now() + 60_000)
    jest.advanceTimersByTime(10)
    telemetry.settle('ready')
    telemetry.stop()
    expect(records()[0].payload.initialization.duration_ms).toBe(20)
  })

  it('does not send an invalid report after the wall clock moves before initialization', () => {
    const telemetry = createLifecycleTelemetry(configuration())
    jest.setSystemTime(Date.now() - 60_000)
    telemetry.settle('failed')
    telemetry.stop()
    expect(mockSend).not.toHaveBeenCalled()
  })

  it('keeps reports independent for each provider instance', () => {
    const first = createLifecycleTelemetry(configuration())
    const second = createLifecycleTelemetry(configuration())
    first.settle('failed')
    second.settle('failed')
    first.stop()
    second.stop()
    expect(records()).toHaveLength(2)
    for (const record of records()) expect(record.payload).not.toHaveProperty('runtime_id')
  })

  it.each([
    { applicationId: undefined, service: 'x'.repeat(201) },
    { env: undefined },
    { env: '\u0000bad' },
    { env: ' whitespace ' },
  ])('does not upload with invalid identity/environment: %j', (override) => {
    const telemetry = createLifecycleTelemetry({ ...configuration(), ...override })
    telemetry.settle('failed')
    telemetry.stop()
    expect(mockSend).not.toHaveBeenCalled()
    expect(console.log).not.toHaveBeenCalled()
  })

  it('sends exactly one identity, preferring applicationId over service', () => {
    for (const applicationId of ['app-1', undefined]) {
      mockSend.mockClear()
      const telemetry = createLifecycleTelemetry({ ...configuration(), applicationId, service: 'checkout' })
      telemetry.settle('failed')
      telemetry.stop()
      const payload = records()[0].payload
      expect(payload.application_id).toBe(applicationId)
      expect(payload.service_id).toBe(applicationId ? undefined : 'checkout')
    }
  })

  it('preserves multibyte metadata using the normal transport', () => {
    const telemetry = createLifecycleTelemetry({
      ...configuration(),
      service: '漢'.repeat(200),
      applicationId: undefined,
      env: '漢'.repeat(200),
    })
    telemetry.configurationReceived()
    telemetry.settle('ready')
    telemetry.stop()
    expect(records()).toHaveLength(1)
  })

  it('handles upload failures without console output', () => {
    const telemetry = createLifecycleTelemetry(configuration())
    telemetry.settle('failed')
    const onError = jest.mocked(createHttpRequest).mock.calls[0][1]
    expect(() => onError?.({} as never)).not.toThrow()
    telemetry.stop()
    expect(records()).toHaveLength(1)
    expect(console.log).not.toHaveBeenCalled()
  })
  it.each(['ready', 'cached_fallback', 'failed'] as const)(
    'exposes initialization and other loads at finalization: %s',
    (outcome) => {
      const observer = jest.fn()
      const telemetry = createLifecycleTelemetry(configuration(), undefined, observer)
      const failed = createConfigurationLoad('initialization', 'fetch').finish('failed')
      const installed = createConfigurationLoad('initialization', 'cache').finish('installed')
      const completed = outcome === 'failed' ? [failed] : [failed, installed]
      telemetry.configurationLoadsCompleted(completed, outcome === 'failed' ? undefined : installed)
      expect(observer).not.toHaveBeenCalled()
      if (outcome === 'ready') telemetry.configurationReceived()
      telemetry.settle(outcome)
      expect(observer).toHaveBeenCalledWith({
        records: completed,
        ...(outcome !== 'failed' && { initializationLoad: installed }),
      })
      const later = createConfigurationLoad('context_change', 'fetch').finish('installed')
      telemetry.configurationLoadsCompleted([later], later)
      expect(observer).toHaveBeenLastCalledWith({ records: [later] })
      telemetry.stop()
      expect(records().map((record) => record.payload.event_type)).toEqual([
        'configuration_load',
        'sdk_initialization',
        'configuration_load',
      ])
      expect(records()[1].payload.initialization.configuration?.source).toBe(outcome === 'failed' ? undefined : 'cache')
      if (outcome !== 'failed') expect(records()[1].payload.initialization).not.toHaveProperty('fetch')
    }
  )

  it('drops unpublished load records on stop and isolates observer failures', () => {
    const observer = jest.fn(() => {
      throw new Error('observer')
    })
    const telemetry = createLifecycleTelemetry(configuration(), undefined, observer)
    const load = createConfigurationLoad('initialization', 'fetch').finish('installed')
    telemetry.configurationLoadsCompleted([load], load)
    telemetry.configurationReceived()
    expect(() => telemetry.settle('ready')).not.toThrow()
    telemetry.configurationLoadsCompleted([load], load)
    expect(observer).toHaveBeenCalledTimes(2)
    telemetry.stop()
    telemetry.configurationLoadsCompleted([load], load)
    expect(observer).toHaveBeenCalledTimes(2)
    expect(records().map((event) => event.payload.initialization?.outcome ?? event.payload.event_type)).toEqual([
      'ready',
      'configuration_load',
    ])
  })
  describe.each(['page_exit', 'provider_closed'] as const)('%s snapshot phase', (reason) => {
    it.each([undefined, 'load', 'parse', 'install'] as const)('reports %s only if entered', (phase) => {
      const deadline = createInitializationDeadline(10, () => telemetry.timeoutExhausted())
      const telemetry = createLifecycleTelemetry(configuration(), undefined, undefined, deadline)
      deadline.start()
      if (phase) deadline.enterPhase(phase)
      if (reason === 'page_exit') mockExit.notify({ reason: 'page_hide' })
      else telemetry.stop()
      const sent = reason === 'page_exit' ? diagnosticRecords(mockSendOnExit.mock.calls[0][0].data) : records()
      expect(sent[0].payload.initialization.timeout_budget).toEqual({ limit_ms: 10, exhausted: false })
      if (phase) expect(sent[0].payload.initialization.phase_reached).toBe(phase)
      else expect(sent[0].payload.initialization).not.toHaveProperty('phase_reached')
      deadline.stop()
      telemetry.stop()
      expect(records().length + mockSendOnExit.mock.calls.length).toBe(1)
    })
  })

  it('keeps timeout and exit observations separate, deduplicates page exit/close, and still finalizes', () => {
    const deadline = createInitializationDeadline(10, () => telemetry.timeoutExhausted())
    const telemetry = createLifecycleTelemetry(configuration(), undefined, undefined, deadline)
    deadline.start()
    deadline.enterPhase('parse')
    jest.advanceTimersByTime(10)
    mockExit.notify({ reason: 'page_hide' })
    const sent = diagnosticRecords(mockSendOnExit.mock.calls[0][0].data)
    expect(sent.map((event) => event.payload.initialization.reason)).toEqual(['timeout_budget_exhausted', 'page_exit'])
    for (const event of sent)
      expect(event.payload.initialization).toMatchObject({
        phase_reached: 'parse',
        timeout_budget: { limit_ms: 10, exhausted: true },
      })
    const installed = createConfigurationLoad('initialization', 'cache').finish('installed')
    telemetry.configurationLoadsCompleted([installed], installed)
    deadline.finish()
    telemetry.settle('ready')
    telemetry.stop()
    expect(records()).toHaveLength(1)
    expect(records()[0].payload.initialization).toMatchObject({
      outcome: 'ready',
      configuration: { source: 'cache' },
      timeout_budget: { limit_ms: 10, exhausted: true },
      milestones: { provider_ready: { elapsed_ms: 10 } },
    })
  })
})
