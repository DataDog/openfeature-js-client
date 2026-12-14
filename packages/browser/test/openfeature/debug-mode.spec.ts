import { configurationFromString } from '@datadog/flagging-core/rules-based'
import { OpenFeature, ProviderEvents, ProviderStatus } from '@openfeature/web-sdk'
import { IndexedDBFlagsCache } from '../../src/cache/indexeddb-flags-cache'
import { withStore } from '../../src/cache/indexeddb-store'
import { createDebugLogger } from '../../src/debug'
import { validateAndBuildFlaggingTrackingConfiguration } from '../../src/domain/configuration'
import { DatadogCoreProvider } from '../../src/openfeature/core-provider'
import { DatadogDevtools } from '../../src/openfeature/devtools-provider'
import { createDatadogEvaluationLoggingHook } from '../../src/openfeature/flagEvaluations'
import { DatadogProvider } from '../../src/openfeature/provider'
import { withRetry, withTimeout } from '../../src/transport/fetch'
import { fetchPrecomputedConfiguration } from '../../src/transport/fetchConfiguration'
import { fetchRulesConfiguration } from '../../src/transport/fetchRulesConfiguration'
import precomputed from '../data/precomputed-v1.json'
import rulesWire from '../data/rules-v1-wire.json'

const fullPrecomputed = structuredClone(precomputed)
Object.assign(fullPrecomputed.data.attributes, { observeFullEvaluationData: true })

const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
const options = {
  clientToken: 'transport-secret',
  applicationId: 'app',
  env: 'test',
  debugMode: true,
  trackExposures: false,
  enableFlagEvaluationTracking: false,
  enableRumFeatureFlagTracking: false,
}
const context = { targetingKey: 'customer@example.com', plan: 'pro', visits: 7, enabled: false }
function response(body: unknown = precomputed, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    type: 'basic',
    statusText: 'Test response',
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify(await body),
    json: async () => body,
    clone: () => ({ text: async () => JSON.stringify(body) }),
  } as Response
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((a, b) => {
    resolve = a
    reject = b
  })
  return { promise, resolve, reject }
}

describe('browser debug-mode scenarios', () => {
  let log: jest.SpyInstance
  let fetch: jest.SpyInstance
  const providers: DatadogProvider[] = []
  const events = (event: string) =>
    log.mock.calls
      .map(([line]) => JSON.parse(String(line).slice('[Datadog Feature Flags] '.length)))
      .filter((record) => record.event === event)
  const provider = (extra = {}) => {
    const value = new DatadogProvider({ ...options, ...extra })
    providers.push(value)
    return value
  }
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => {})
    fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(response())
  })
  afterEach(async () => {
    await OpenFeature.clearProviders()
    await Promise.all(providers.splice(0).map((value) => value.onClose()))
    await withStore('readwrite', (store) => store.count())
    localStorage.clear()
    jest.restoreAllMocks()
  })

  it('preserves operational configuration getters and old core context accessors', async () => {
    const outcomes = []
    for (const debugMode of [false, true]) {
      const reads = { interval: 0, applicationId: 0, site: 0, proxy: 0, oldContext: 0 }
      const configuration = validateAndBuildFlaggingTrackingConfiguration({
        clientToken: 'secret',
        debugMode,
        get flagEvaluationTrackingInterval() {
          return ++reads.interval * 1000
        },
        get applicationId() {
          reads.applicationId++
          return 'app'
        },
        get site() {
          reads.site++
          return 'datadoghq.com'
        },
        get proxy() {
          reads.proxy++
          return '/proxy'
        },
      })
      const core = new DatadogCoreProvider({ debugMode })
      core.setConfiguration(configurationFromString(JSON.stringify(rulesWire)))
      await core.initialize({ targetingKey: 'user-1', country: 'US' })
      core.onContextChange(
        {
          get targetingKey() {
            reads.oldContext++
            return 'old'
          },
        },
        { targetingKey: 'user-1', country: 'US' }
      )
      outcomes.push({ reads, interval: configuration?.flagEvaluationTrackingInterval })
      await core.onClose()
    }
    expect(outcomes[1]).toEqual(outcomes[0])
    expect(outcomes[0].reads.oldContext).toBe(0)
  })

  it.each(['core', 'override', 'wrapper_debug_only'] as const)(
    'correlates %s and separately configured tracking, including nested evaluations',
    async (mode) => {
      const core = new DatadogCoreProvider({ debugMode: mode !== 'wrapper_debug_only' })
      core.setConfiguration(configurationFromString(JSON.stringify(rulesWire)))
      if (mode !== 'core')
        localStorage.setItem('dd.dd_flag.overrides', JSON.stringify({ 'test-flag': { type: 'BOOLEAN', value: false } }))
      const selected = mode === 'core' ? core : new DatadogDevtools(core, { debugMode: true })
      const tracking = createDatadogEvaluationLoggingHook({ clientToken: 'tracking-secret', debugMode: true })
      const client = OpenFeature.getClient('core-debug-audit')
      await tracking.initialize()
      try {
        await OpenFeature.setProviderAndWait('core-debug-audit', selected, {
          targetingKey: 'user-1',
          country: 'US',
          dd_assignment_token: 'assignment-secret',
        })
        let nested = false
        client.addHooks(...tracking.hooks, {
          after: () => {
            if (!nested) {
              nested = true
              client.getBooleanValue('test-flag', false)
            }
          },
        })
        expect(client.getBooleanValue('test-flag', false)).toBe(mode === 'core')
        const requested = events('evaluation.requested')
        const completed = events('evaluation.completed')
        const returned = events('evaluation.returned')
        expect(requested).toHaveLength(2)
        expect(new Set(requested.map((r) => r.evaluationId)).size).toBe(2)
        for (const request of requested) {
          expect(completed.some((r) => r.evaluationId === request.evaluationId)).toBe(true)
          expect(returned.some((r) => r.evaluationId === request.evaluationId)).toBe(true)
          expect(events('evaluation.aggregated').some((r) => r.evaluationId === request.evaluationId)).toBe(true)
        }
        expect(JSON.stringify(log.mock.calls)).not.toContain('assignment-secret')
      } finally {
        client.clearHooks()
        await tracking.shutdown()
      }
    }
  )

  it.each(['provider', 'standalone'] as const)('logs malformed JSON at the %s decode boundary', async (entry) => {
    const failure = new SyntaxError('Unexpected token in JSON')
    fetch.mockResolvedValue({
      ...response(),
      text: async () => {
        throw failure
      },
    })
    const operation =
      entry === 'provider' ? provider().initialize(context) : fetchPrecomputedConfiguration({ ...options, context })
    await expect(operation).rejects.toThrow(failure)
    expect(events('configuration.decode_failed')[0].details).toMatchObject({
      httpStatus: 200,
      stage: 'body_read_or_json_decode',
      action: 'reject_response',
    })
  })

  it('logs a rules body-read failure without changing the thrown error', async () => {
    const failure = new Error('body stream failed')
    fetch.mockResolvedValue({
      ...response(),
      arrayBuffer: async () => {
        throw failure
      },
    })
    await expect(fetchRulesConfiguration(options)).rejects.toBe(failure)
    expect(events('configuration.decode_failed')[0].details.stage).toBe('body_read_or_protobuf_decode')
  })

  it('identifies the field of a rejected flag while retaining valid flags', async () => {
    const body = JSON.parse(JSON.stringify(precomputed))
    body.data.attributes.flags['boolean-flag'].variationValue = 'not a boolean'
    fetch.mockResolvedValue(response(body))
    const subject = provider()
    await subject.initialize(context)
    expect(subject.resolveStringEvaluation('string-flag', 'default', context, logger).value).toBe('red')
    expect(events('configuration.flag_rejected')[0].details).toMatchObject({
      flagKey: 'boolean-flag',
      field: 'variationValue',
      actual: 'not a boolean',
      expected: 'boolean',
    })
  })

  it('explains setup field errors without echoing credentials', () => {
    provider({ env: 42 })
    expect(events('init.failed')[0].details.validationIssues).toContainEqual({
      field: 'env',
      reason: 'expected_string',
      value: 42,
    })
    expect(JSON.stringify(log.mock.calls)).not.toContain('transport-secret')
  })

  it('closes unavailable signing-cache reads and cancelled writes with distinct operation IDs', async () => {
    const cache = new IndexedDBFlagsCache('secret', undefined, async () => undefined, createDebugLogger(true))
    await expect(cache.get(context)).resolves.toBeUndefined()
    const controller = new AbortController()
    controller.abort()
    const unsignedCache = new IndexedDBFlagsCache('secret', undefined, undefined, createDebugLogger(true))
    unsignedCache.set({}, context, false, controller.signal)
    expect(events('cache.read_completed')[0].details).toMatchObject({
      outcome: 'skipped',
      reason: 'signing_namespace_unavailable',
    })
    expect(events('cache.write_skipped')[0].details.reason).toBe('request_cancelled')
    expect(events('cache.read_started')[0].cacheOperationId).toBeDefined()
    expect(events('cache.read_completed')[0].cacheOperationId).toBe(events('cache.read_started')[0].cacheOperationId)
  })

  it('correlates named-client evaluations through aggregation and upload without changing payloads', async () => {
    const subject = provider({ trackExposures: true, enableFlagEvaluationTracking: true })
    await OpenFeature.setProviderAndWait('matrix-domain', subject, context)
    const client = OpenFeature.getClient('matrix-domain')
    expect(client.getBooleanValue('boolean-flag', false)).toBe(true)
    expect(client.getBooleanValue('boolean-flag', false)).toBe(true)
    const requested = events('evaluation.requested')
    const completed = events('evaluation.completed')
    const aggregated = events('evaluation.aggregate_updated')
    expect(requested).toHaveLength(2)
    expect(requested[0].details.context.clientMetadata.domain).toBe('matrix-domain')
    expect(completed.map((r) => r.evaluationId)).toEqual(requested.map((r) => r.evaluationId))
    expect(new Set(completed.map((r) => r.evaluationId)).size).toBe(2)
    expect(aggregated.map((r) => r.evaluationId)).toEqual(completed.map((r) => r.evaluationId))
    expect(aggregated.map((r) => r.details.data.count)).toEqual([1, 2])
    await subject.onClose()
    const flushed = events('evaluation.aggregate_flushed')[0]
    expect(flushed.details.trigger).toBe('shutdown')
    const enqueued = events('batch.enqueued').find((r) => r.details.aggregationId === flushed.details.aggregationId)
    expect(enqueued).toBeDefined()
    const upload = events('upload.started').find(
      (r) => r.transportInstanceId === enqueued.transportInstanceId && r.details.batchId === enqueued.details.batchId
    )
    expect(upload).toBeDefined()
    const payload = upload.details.payload
      .split('\n')
      .map((line: string) => JSON.parse(line))
      .find((row: { flag?: { key: string } }) => row.flag?.key === 'boolean-flag')
    expect(payload.evaluation_count).toBe(2)
    expect(payload).not.toHaveProperty('aggregationId')
    expect(payload).not.toHaveProperty('evaluationId')
    expect(events('exposure.created')[0].evaluationId).toBe(completed[0].evaluationId)
  })

  it.each(['provider', 'standalone'] as const)(
    'preserves targeting getter reads through %s with debug on or off',
    async (mode) => {
      const outcomes = []
      for (const debugMode of [false, true]) {
        let reads = 0
        const input = {
          get targetingKey() {
            return 'subject-' + ++reads
          },
        }
        if (mode === 'provider') {
          await provider({ debugMode }).initialize(input)
        } else {
          await fetchPrecomputedConfiguration({ ...options, debugMode, context: input })
        }
        const request = JSON.parse(fetch.mock.calls.slice(-1)[0][1].body)
        outcomes.push({ reads, subject: request.data.attributes.subject })
      }
      expect(outcomes[1]).toEqual(outcomes[0])
      expect(outcomes[0].reads).toBe(1)
      expect(outcomes[0].subject.targeting_key).toBe('subject-1')
    }
  )

  it.each([false, true])('does not exhaust a single-read targeting getter with debugMode=%s', async (debugMode) => {
    let reads = 0
    const input = {
      get targetingKey() {
        if (++reads > 1) throw new Error('targeting key read twice')
        return 'subject'
      },
    }
    await expect(provider({ debugMode }).initialize(input)).resolves.toBeUndefined()
    expect(reads).toBe(1)
  })

  it.each([false, true])(
    'preserves listener isolation and removal while reporting failures with debugMode=%s',
    async (debugMode) => {
      const value = new DatadogCoreProvider({ debugMode })
      const sync = jest.fn(() => {
        throw Object.assign(new Error('sync-listener-secret'), {
          cause: new Error('cause-secret'),
          headers: { authorization: 'authorization-secret' },
        })
      })
      const asyncHandler = jest.fn(async () => {
        throw Object.assign(new Error('async-listener-secret'), { request: { clientToken: 'client-secret' } })
      })
      const healthy = jest.fn()
      value.events.addHandler(ProviderEvents.ConfigurationChanged, sync)
      value.events.addHandler(ProviderEvents.ConfigurationChanged, asyncHandler)
      value.events.addHandler(ProviderEvents.ConfigurationChanged, healthy)
      value.events.addHandler(ProviderEvents.ConfigurationChanged, healthy)
      value.events.removeHandler(ProviderEvents.ConfigurationChanged, healthy)
      expect(() => value.events.emit(ProviderEvents.ConfigurationChanged)).not.toThrow()
      await Promise.resolve()
      await Promise.resolve()
      expect(sync).toHaveBeenCalledTimes(1)
      expect(asyncHandler).toHaveBeenCalledTimes(1)
      expect(healthy).toHaveBeenCalledTimes(1)
      const failures = events('provider.listener_failed')
      expect(failures).toHaveLength(debugMode ? 2 : 0)
      if (debugMode) {
        expect(failures.every((failure) => failure.details.classification === 'listener_exception')).toBe(true)
        for (const secret of [
          'sync-listener-secret',
          'async-listener-secret',
          'cause-secret',
          'authorization-secret',
          'client-secret',
        ]) {
          expect(JSON.stringify(log.mock.calls)).not.toContain(secret)
        }
      }
      value.events.removeAllHandlers()
      value.events.emit(ProviderEvents.ConfigurationChanged)
      await Promise.resolve()
      expect(healthy).toHaveBeenCalledTimes(1)
      expect(events('provider.listener_failed')).toHaveLength(debugMode ? 2 : 0)
    }
  )

  it.each(['provider', 'core'] as const)(
    'logs full %s configurations on install without repeating unrelated flags per evaluation',
    async (mode) => {
      const payload = JSON.parse(JSON.stringify(precomputed))
      for (let index = 0; index < 100; index++) {
        payload.data.attributes.flags['unrelated-' + index] = {
          ...payload.data.attributes.flags['string-flag'],
          variationValue: 'unrelated-payload-' + index,
        }
      }
      fetch.mockResolvedValue(response(payload))
      let value: DatadogProvider | DatadogCoreProvider
      if (mode === 'provider') {
        value = provider()
        await value.initialize(context)
      } else {
        value = new DatadogCoreProvider({ debugMode: true })
        value.setConfiguration(await fetchPrecomputedConfiguration({ ...options, debugMode: false, context }))
        await value.initialize(context)
      }
      expect(JSON.stringify(log.mock.calls)).toContain('unrelated-payload-99')
      log.mockClear()
      for (let index = 0; index < 10; index++) {
        expect(value.resolveStringEvaluation('string-flag', 'fallback', context, logger).value).toBe('red')
      }
      expect(JSON.stringify(log.mock.calls)).not.toContain('unrelated-payload')
      expect(events('evaluation.completed')).toHaveLength(10)
      for (const record of events('evaluation.completed')) {
        expect(record.details).not.toHaveProperty('configuration')
        expect(record.details).not.toHaveProperty('flagKeys')
        expect(record.details).not.toHaveProperty('flagErrors')
        expect(record.details).toMatchObject({
          defaultValue: 'fallback',
          requestedContext: context,
          result: { value: 'red', variant: 'variation-123' },
        })
        expect(record.details[mode === 'provider' ? 'configurationRevision' : 'configurationId']).toBeDefined()
      }
      expect(
        events('evaluation.trace').some(
          (record) =>
            record.details.message === 'precomputed flag lookup' &&
            record.details.args[0].rawFlag.variationValue === 'red'
        )
      ).toBe(true)
    }
  )

  it('logs startup, normalization, install and exact returned values without credentials', async () => {
    const value = provider()
    await value.initialize(context)
    const result = value.resolveStringEvaluation('string-flag', 'red', context, logger)
    expect(result.value).toBe('red')
    expect(events('context.normalized').slice(-1)[0].details).toMatchObject({
      rawContext: context,
      normalizedContext: { visits: '7', enabled: 'false', plan: 'pro' },
    })
    expect(events('configuration.installed').slice(-1)[0].details.source).toBe('network')
    expect(events('evaluation.completed').slice(-1)[0].details).toMatchObject({
      defaultValue: 'red',
      result: { value: 'red', variant: 'variation-123' },
      runtimeDefaultUsed: false,
      valueOrigin: 'assigned_variant',
      effectiveContext: context,
    })
    expect(JSON.stringify(log.mock.calls)).not.toContain('transport-secret')
  })

  it('prints invalid setup before initialization can run', () => {
    expect(() => provider({ site: 'ddog-gov.com' })).toThrow()
    expect(events('debug.enabled')).toHaveLength(1)
    expect(events('init.failed').slice(-1)[0].details.stage).toBe('endpoint')
  })

  it.each([401, 403, 429, 500])('preserves HTTP %s and the public error outcome', async (status) => {
    fetch.mockResolvedValue(response({ errors: [{ detail: 'backend explanation' }] }, status))
    const value = provider()
    await expect(value.initialize(context)).rejects.toThrow('backend explanation')
    expect(events('fetch.completed').slice(-1)[0].details.httpStatus).toBe(status)
    expect(events('fetch.response_body')).toHaveLength(0)
    expect(JSON.stringify(log.mock.calls)).not.toContain('backend explanation')
    expect(value.status).toBe(ProviderStatus.ERROR)
  })

  it('does not invent a cause for ambiguous browser network failures', async () => {
    fetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(provider().initialize(context)).rejects.toThrow()
    expect(events('fetch.failed').slice(-1)[0].details).toMatchObject({ cause: 'unknown_transport_failure' })
  })

  it('distinguishes pre-ready, missing flags and type mismatches from assignments', async () => {
    const value = provider()
    value.resolveBooleanEvaluation('boolean-flag', false, context, logger)
    expect(events('evaluation.completed').slice(-1)[0].details.result.errorCode).toBe('PROVIDER_NOT_READY')
    await value.initialize(context)
    value.resolveStringEvaluation('missing', 'default', context, logger)
    expect(events('evaluation.completed').slice(-1)[0].details.result.errorCode).toBe('FLAG_NOT_FOUND')
    value.resolveStringEvaluation('boolean-flag', 'default', context, logger)
    expect(events('evaluation.completed').slice(-1)[0].details.result.errorCode).toBe('TYPE_MISMATCH')
  })

  it('shows a same-context cache recovery and refuses a different-context fallback', async () => {
    const value = provider()
    await value.initialize(context)
    fetch.mockRejectedValue(new TypeError('offline'))
    await value.onContextChange(context, context)
    expect(value.status).toBe(ProviderStatus.STALE)
    expect(events('cache.fallback').slice(-1)[0].details).toMatchObject({ source: 'memory', requestedContext: context })
    await expect(value.onContextChange(context, { targetingKey: 'another-user' })).rejects.toThrow('offline')
    expect(events('cache.eligibility').slice(-1)[0].details.eligible).toBe(false)
  })

  it('logs malformed and partially rejected responses separately', async () => {
    const value = provider()
    fetch.mockResolvedValue(response({ unexpected: true }))
    await expect(value.initialize(context)).rejects.toThrow()
    expect(events('configuration.decoded').slice(-1)[0].details.outcome).toBe('rejected')
    const partial = JSON.parse(JSON.stringify(precomputed))
    partial.data.attributes.flags.broken = { variationType: 'UNKNOWN' }
    fetch.mockResolvedValue(response(partial))
    await value.onContextChange(context, context)
    expect(events('configuration.decoded').slice(-1)[0].details).toMatchObject({
      receivedCount: Object.keys(partial.data.attributes.flags).length,
      acceptedCount: Object.keys(partial.data.attributes.flags).length - 1,
      rejectedCount: 1,
      rejectedKeys: ['broken'],
      rejectionScope: 'individual_flags',
    })
    expect(events('configuration.decoded').slice(-1)[0].details.flagErrors.broken).toBeTruthy()
    expect(value.resolveStringEvaluation('string-flag', 'default', context, logger).value).toBe('red')
  })

  it('records equal updates that join a pending request', async () => {
    const value = provider()
    await Promise.all([value.initialize(context), value.onContextChange(context, { ...context })])
    await value.onContextChange(context, { ...context })

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(events('context.coalesced').map((record) => record.contextRevision)).toEqual([2])
  })

  it('keeps the selected update when a coalescing log synchronously starts another update', async () => {
    const value = provider()
    await value.initialize(context)
    const download = deferred<Response>()
    fetch.mockReturnValueOnce(download.promise)
    let newerUpdate: Promise<void> | undefined
    log.mockImplementation((line) => {
      if (String(line).includes('"event":"context.coalesced"')) {
        newerUpdate = value.onContextChange(context, { ...context, plan: 'enterprise' })
      }
    })

    const originalUpdate = value.onContextChange(context, { ...context })
    const equivalentUpdate = value.onContextChange(context, { ...context })
    download.resolve(response())
    await Promise.all([equivalentUpdate, newerUpdate])

    expect(newerUpdate).toBeDefined()
    expect(equivalentUpdate).toBe(originalUpdate)
    expect(equivalentUpdate).not.toBe(newerUpdate)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('reports rejected numeric sources and excludes them from the accepted count', async () => {
    const partial = JSON.parse(JSON.stringify(precomputed))
    partial.data.attributes.flags['numeric-flag'].variationValue = '__NUMBER__'
    const raw = JSON.stringify(partial).replace('"__NUMBER__"', '1e999')
    fetch.mockResolvedValue({ ...response(), text: async () => raw })
    const value = provider()
    await value.initialize(context)
    const invalidNumericSources = { 'numeric-flag': '1e999' }
    expect(events('configuration.decoded').slice(-1)[0].details).toMatchObject({
      acceptedCount: Object.keys(partial.data.attributes.flags).length - 1,
      rejectedCount: 1,
      rejectedKeys: ['numeric-flag'],
      invalidNumericSources,
    })
    expect(events('configuration.installed').slice(-1)[0].details.invalidNumericSources).toEqual(invalidNumericSources)
    expect(value.resolveNumberEvaluation('numeric-flag', -99.5, context, logger)).toMatchObject({
      value: -99.5,
      reason: 'ERROR',
      errorCode: 'TYPE_MISMATCH',
      errorMessage: 'Precomputed numeric assignment cannot be represented exactly as a JavaScript number',
    })
  })

  it('correlates superseded responses and preserves the newest context', async () => {
    const first = deferred<Response>()
    const second = deferred<Response>()
    fetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const value = provider()
    const init = value.initialize(context)
    const nextContext = { targetingKey: 'new-user' }
    const change = value.onContextChange(context, nextContext)
    second.resolve(response())
    await change
    first.resolve(response())
    await init
    expect(events('fetch.cancelled').length).toBeGreaterThan(0)
    expect(events('configuration.discarded').slice(-1)[0].details.reason).toBe('superseded')
    value.resolveStringEvaluation('string-flag', 'default', nextContext, logger)
    expect(events('evaluation.completed').slice(-1)[0].details.effectiveContext).toEqual(nextContext)
  })

  it('logs shutdown cancellation and rejects installation after close', async () => {
    const pending = deferred<Response>()
    fetch.mockReturnValue(pending.promise)
    const value = provider()
    const init = value.initialize(context)
    await value.onClose()
    pending.resolve(response())
    await init
    expect(value.status).toBe(ProviderStatus.NOT_READY)
    expect(events('configuration.discarded').slice(-1)[0].details.reason).toBe('closed')
  })

  it('logs retry policy/attempts and keeps the configured retry outcome', async () => {
    fetch.mockResolvedValueOnce(response({}, 500)).mockResolvedValueOnce(response())
    const value = provider({ flagConfigurationFetch: withRetry(globalThis.fetch, 1) })
    await value.initialize(context)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(events('fetch.retry_scheduled')).toHaveLength(1)
    expect(events('fetch.attempt').map((record) => record.details.attempt)).toEqual([1, 2])
  })

  it('logs a real request timeout without treating it as a provider wait deadline', async () => {
    const transport: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    await expect(
      provider({ flagConfigurationFetch: withTimeout(transport, 5) }).initialize(context)
    ).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(events('fetch.timeout').slice(-1)[0].details.timeoutMs).toBe(5)
  })

  it('keeps evaluation and initialization identical with a throwing console', async () => {
    const value = provider()
    log.mockImplementation(() => {
      throw new Error('console failed')
    })
    await value.initialize(context)
    expect(value.resolveStringEvaluation('string-flag', 'default', context, logger).value).toBe('red')
  })

  it('leaves debug disabled silent through success, default and shutdown', async () => {
    const value = provider({ debugMode: false })
    await value.initialize(context)
    value.resolveStringEvaluation('missing', 'default', context, logger)
    await value.onClose()
    expect(log).not.toHaveBeenCalled()
  })

  it('explains RUM enrichment and exposure deduplication at the OpenFeature boundary', async () => {
    fetch.mockResolvedValue(response(fullPrecomputed))
    const rum = {
      getUser: () => ({
        id: 'rum-user',
        plan: 'rum-plan',
        dd_assignment_token: 'rum-assignment-secret',
        nested: { ignored: true, dd_assignment_token: 'ordinary-nested-value' },
      }),
      addFeatureFlagEvaluation: jest.fn(),
    }
    const scope = globalThis as typeof globalThis & { DD_RUM?: typeof rum }
    scope.DD_RUM = rum
    try {
      const value = provider({ enableRumFeatureFlagTracking: true, enableFlagEvaluationTracking: true })
      await OpenFeature.setProviderAndWait('debug-tracking', value, context)
      const client = OpenFeature.getClient('debug-tracking')
      client.getStringValue('string-flag', 'default')
      client.getStringValue('string-flag', 'default')
      expect(events('context.rum_enrichment').slice(-1)[0].details).toMatchObject({
        precedence: 'application',
        user: { id: 'rum-user', nested: { dd_assignment_token: 'ordinary-nested-value' } },
      })
      expect(events('context.rum_enrichment').slice(-1)[0].details.accepted).not.toHaveProperty('dd_assignment_token')
      expect(JSON.stringify(log.mock.calls)).not.toContain('rum-assignment-secret')
      expect(JSON.stringify(fetch.mock.calls)).not.toContain('rum-assignment-secret')
      expect(events('exposure.decision').map((record) => record.details.outcome)).toEqual(['record_only', 'duplicate'])
      expect(events('evaluation.aggregated')).toHaveLength(2)
      expect(events('evaluation.returned')).toHaveLength(2)
      expect(rum.addFeatureFlagEvaluation).toHaveBeenCalledWith('string-flag', 'variation-123')
      expect(events('rum.annotation').slice(-1)[0].details.outcome).toBe('handed_to_rum')
    } finally {
      delete scope.DD_RUM
    }
  })

  it.each([false, true])('reads the RUM method once per handoff with debugMode=%s', async (debugMode) => {
    fetch.mockResolvedValue(response(fullPrecomputed))
    let reads = 0
    const annotate = jest.fn(function (this: unknown) {
      expect(this).toBe(rum)
    })
    const rum = {
      get addFeatureFlagEvaluation() {
        return ++reads === 1 ? annotate : undefined
      },
    }
    const scope = globalThis as typeof globalThis & { DD_RUM?: unknown }
    scope.DD_RUM = rum
    try {
      const value = provider({ debugMode, enableRumFeatureFlagTracking: true })
      await OpenFeature.setProviderAndWait('rum-getter-parity', value, context)
      const client = OpenFeature.getClient('rum-getter-parity')
      client.getStringValue('string-flag', 'default')
      expect(reads).toBe(1)
      expect(annotate).toHaveBeenCalledTimes(1)
      expect(annotate).toHaveBeenCalledWith('string-flag', 'variation-123')
      if (debugMode) expect(events('rum.annotation').slice(-1)[0].details.outcome).toBe('handed_to_rum')
      client.getStringValue('string-flag', 'default')
      expect(reads).toBe(2)
      expect(annotate).toHaveBeenCalledTimes(1)
      if (debugMode) expect(events('rum.annotation').slice(-1)[0].details.outcome).toBe('rum_unavailable')
      else expect(log).not.toHaveBeenCalled()
    } finally {
      delete scope.DD_RUM
    }
  })

  it('explains evaluation/RUM opt-out without suppressing exposure recording', async () => {
    const value = provider({
      enableEvaluationTelemetryOptOutParameter: true,
      enableFlagEvaluationTracking: true,
      enableRumFeatureFlagTracking: true,
    })
    await OpenFeature.setProviderAndWait('debug-opt-out', value, { ...context, dd_evaluation_telemetry_opt_out: true })
    OpenFeature.getClient('debug-opt-out').getStringValue('string-flag', 'default')
    expect(events('tracking.policy').some((record) => record.details.allowed === false)).toBe(true)
    expect(events('tracking.policy').slice(-1)[0].details.reason).toBe('evaluation_telemetry_opt_out')
    expect(events('evaluation.aggregated')).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          details: expect.objectContaining({ telemetryPolicy: { evaluations: 'ANONYMOUS', exposures: 'FULL' } }),
        }),
      }),
    ])
    expect(events('exposure.decision').slice(-1)[0].details.outcome).toBe('record_only')
  })

  it('explains per-provider recording options', async () => {
    const value = provider({
      recordExposures: false,
      trackEvaluations: false,
      trackExposures: true,
      enableFlagEvaluationTracking: true,
      enableRumFeatureFlagTracking: true,
    })
    await OpenFeature.setProviderAndWait('debug-peek', value, context)
    OpenFeature.getClient('debug-peek').getStringValue('string-flag', 'default')
    expect(events('tracking.configured').slice(-1)[0].details).toMatchObject({
      exposure: false,
      recordExposures: false,
      trackEvaluations: false,
    })
    expect(events('tracking.policy').slice(-1)[0].details).toMatchObject({
      allowed: false,
      reason: 'track_evaluations_disabled',
    })
  })

  it('keeps fresh assignments usable when IndexedDB fails', async () => {
    const open = jest.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new DOMException('storage denied', 'SecurityError')
    })
    try {
      const value = provider()
      await value.initialize(context)
      expect(value.resolveStringEvaluation('string-flag', 'default', context, logger).value).toBe('red')
      expect(events('cache.read_failed').length).toBeGreaterThan(0)
      expect(events('exposure.persistence_failed').length).toBeGreaterThan(0)
      expect(events('cache.write_failed').length).toBeGreaterThan(0)
    } finally {
      open.mockRestore()
    }
  })

  it('records failed persistence without treating it as a failed fetch', async () => {
    const put = jest.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    try {
      const value = provider()
      await value.initialize(context)
      await withStore('readwrite', (store) => store.count())
      expect(value.status).toBe(ProviderStatus.READY)
      expect(events('cache.write_failed').slice(-1)[0].details.action).toBe('retain_memory')
    } finally {
      put.mockRestore()
    }
  })

  it('logs dropped selection and unsupported response capabilities', async () => {
    const value = provider({ flagSelection: { tags: Array.from({ length: 40 }, (_, index) => 'tag-' + index) } })
    expect(events('configuration.selection')[0].details.error).toBe('too_many_values')
    const encoded = JSON.parse(JSON.stringify(precomputed))
    encoded.data.attributes.obfuscated = true
    encoded.data.attributes.obfuscation = { scheme: 'future-scheme', salt: 'salt' }
    fetch.mockResolvedValue(response(encoded))
    await expect(value.initialize(context)).rejects.toThrow()
    expect(events('configuration.decoded').slice(-1)[0].details.outcome).toBe('rejected')
  })

  it.each([false, true])('isolates raw rule traces from the application logger with debug=%s', async (debugMode) => {
    const value = new DatadogCoreProvider({ debugMode })
    value.setConfiguration(configurationFromString(JSON.stringify(rulesWire)))
    await value.initialize({ targetingKey: 'user-1', country: 'US' })
    const applicationLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    log.mockClear()
    const result = value.resolveBooleanEvaluation(
      'test-flag',
      false,
      { targetingKey: 'user-1', country: 'US' },
      applicationLogger
    )
    expect(result.value).toBe(true)
    const rawMessages = ['condition operand', 'condition evaluated', 'bucket evaluated', 'split evaluated']
    expect(applicationLogger.debug.mock.calls.every(([message]) => !rawMessages.includes(message))).toBe(true)
    // Existing operational logs remain on the application logger.
    expect(applicationLogger.debug).toHaveBeenCalledWith('evaluated a flag', expect.any(Object))
    if (debugMode)
      expect(events('evaluation.trace').some((record) => rawMessages.includes(record.details.message))).toBe(true)
    else expect(log).not.toHaveBeenCalled()
  })

  it.each(['provider', 'precomputed', 'rules'] as const)(
    'omits credential-bearing errors in %s fetch paths',
    async (mode) => {
      const failure = Object.assign(new TypeError('transport-secret'), { headers: { authorization: 'header-secret' } })
      fetch.mockRejectedValue(failure)
      const custom = withRetry(globalThis.fetch, 0)
      const operation =
        mode === 'provider'
          ? provider({ fetch: custom }).initialize(context)
          : mode === 'precomputed'
            ? fetchPrecomputedConfiguration({ ...options, context, fetch: custom })
            : fetchRulesConfiguration({ ...options, fetch: custom })
      await expect(operation).rejects.toBe(failure)
      expect(events('fetch.failed')).toHaveLength(1)
      for (const secret of ['transport-secret', 'header-secret'])
        expect(JSON.stringify(log.mock.calls)).not.toContain(secret)
    }
  )

  it('sanitizes accepted response envelopes while retaining complete flag values', async () => {
    const body = JSON.parse(JSON.stringify(precomputed))
    body.headers = { token: 'echoed-credential' }
    body.data.attributes.headers = { token: 'echoed-credential' }
    body.data.attributes.flags['string-flag'].headers = { token: 'echoed-credential' }
    const clone = jest.fn()
    fetch.mockResolvedValue({ ...response(body), clone })
    const value = provider()
    await value.initialize(context)
    expect(value.resolveStringEvaluation('string-flag', 'fallback', context, logger).value).toBe('red')
    expect(clone).not.toHaveBeenCalled()
    expect(JSON.stringify(log.mock.calls)).not.toContain('echoed-credential')
    expect(
      events('configuration.decoded')[0].details.response.data.attributes.flags['string-flag'].variationValue
    ).toBe('red')
  })

  it('omits configured proxy paths, queries and fragments from setup and fetch diagnostics', async () => {
    const value = provider({
      proxy: 'https://proxy.test/path-secret?key=query-secret#fragment-secret',
      flaggingProxy: 'https://flags.test/path-secret?key=query-secret#fragment-secret',
    })
    await value.initialize(context)
    expect(fetch.mock.calls[0][0]).toContain('path-secret')
    expect(events('fetch.started')[0].details.endpoint).toBe('https://flags.test/[proxy]')
    for (const secret of ['path-secret', 'query-secret', 'fragment-secret'])
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret)
  })

  it('explains local rules and a devtools override', async () => {
    const value = new DatadogCoreProvider({ debugMode: true })
    value.setConfiguration(configurationFromString(JSON.stringify(rulesWire)))
    await value.initialize({ targetingKey: 'user-1', country: 'US' })
    expect(
      value.resolveBooleanEvaluation('test-flag', false, { targetingKey: 'user-1', country: 'US' }, logger).value
    ).toBe(true)
    expect(events('evaluation.trace').length).toBeGreaterThan(0)
    localStorage.setItem('dd.dd_flag.overrides', JSON.stringify({ 'test-flag': { type: 'BOOLEAN', value: false } }))
    const wrapper = new DatadogDevtools(value)
    await wrapper.initialize({ targetingKey: 'user-1', country: 'US' })
    expect(wrapper.resolveBooleanEvaluation('test-flag', true, context, logger).value).toBe(false)
    expect(events('evaluation.completed').slice(-1)[0].details).toMatchObject({
      valueOrigin: 'local_override',
      value: false,
      runtimeDefaultUsed: false,
    })
    await wrapper.onClose()
  })
})
