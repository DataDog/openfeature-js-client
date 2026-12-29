import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { DatadogNodeServerProvider } from '@datadog/openfeature-node-server'
import {
  ConfigurationFetchError,
  ConfigurationPrecomputeError,
  configurationFromRulesBinary,
  configurationFromString,
  configurationToString,
  createExposureTracking,
  DatadogCoreProvider,
  fetchPrecomputedConfiguration,
  fetchRulesConfiguration,
  precomputeConfiguration,
} from '@datadog/openfeature-node-server/rules-based'

const require = createRequire(import.meta.url)
const cjs = require('@datadog/openfeature-node-server/rules-based')
const { loadOpenFeature } = require('./openfeature.cjs')
const OpenFeature = loadOpenFeature(require)

const fixtureRoot = pathToFileURL(
  path.join(process.env.NODE_INSTALL_REPOSITORY, 'packages/core/test/ffe-system-test-data/')
)
const configuration = JSON.parse(readFileSync(new URL('ufc-config.json', fixtureRoot), 'utf8'))
const doLogCases = JSON.parse(
  readFileSync(new URL('evaluation-cases/test-case-dolog-required.json', fixtureRoot), 'utf8')
)
const provider = new DatadogNodeServerProvider({ exposureChannel: channel('test:required-dolog') })
provider.setConfiguration(configuration)
const logger = { error() {}, warn() {}, info() {}, debug() {} }

for (const [index, testCase] of doLogCases.entries()) {
  test(`packed provider: required doLog case ${index} (${testCase.flag})`, async () => {
    const details = await provider.resolveStringEvaluation(
      testCase.flag,
      testCase.defaultValue,
      { targetingKey: testCase.targetingKey, ...testCase.attributes },
      logger
    )
    assert.equal(details.value, testCase.result.value)
    assert.equal(details.reason, testCase.result.reason)
    assert.equal(details.errorCode, testCase.result.errorCode)
  })
}

for (const mode of ['require', 'import']) {
  test(`${mode}: root entrypoint does not load protobuf; rules-based entrypoint opts in`, () => {
    // A fresh process prevents the imports above from hiding eager protobuf loading.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
          import assert from 'node:assert/strict'
          import { createRequire } from 'node:module'
          const require = createRequire(import.meta.url)
          const load = ${mode === 'require' ? '(name) => require(name)' : '(name) => import(name)'}
          const root = await load('@datadog/openfeature-node-server')
          assert.equal(typeof root.DatadogNodeServerProvider, 'function')
          assert.equal('fetchRulesConfiguration' in root, false)
          assert.equal(typeof root.configurationFromString, 'function')
          assert.equal(typeof root.fetchPrecomputedConfiguration, 'function')
          assert.equal('precomputeConfiguration' in root, false)
          // The Node package consumes core through CommonJS in both loading modes.
          const core = require('@datadog/flagging-core')
          assert.equal('encodePrecomputedFlagKey' in core, false)
          assert.equal('DatadogCoreProvider' in root, false)
          assert.equal('createExposureTracking' in root, false)
          const protobufModules = () => Object.keys(require.cache).filter((file) =>
            /@bufbuild[/\\\\]protobuf|configuration[/\\\\](generated|protobuf-text-encoding|rules-wire|ufc-protobuf)/.test(file)
          )
          assert.deepEqual(protobufModules(), [])
          const fetched = await root.fetchPrecomputedConfiguration({
            distributionChannel: 'client', clientToken: 'token', env: 'prod', context: {},
            fetch: async () => new Response(JSON.stringify({ data: { attributes: { createdAt: 'now', flags: {} } } }), {
              headers: { 'Content-Type': 'application/json' },
            }),
          })
          assert.deepEqual(root.getPrecomputedContext(root.configurationFromString(root.configurationToString(fetched))), {})
          assert.deepEqual(protobufModules(), [])
          const helpers = await load('@datadog/openfeature-node-server/rules-based')
          assert.equal(typeof helpers.fetchRulesConfiguration, 'function')
          assert.equal(typeof helpers.configurationFromString, 'function')
          assert.equal(helpers.fetchPrecomputedConfiguration, root.fetchPrecomputedConfiguration)
          assert.equal(helpers.ConfigurationFetchError, root.ConfigurationFetchError)
          assert.equal(typeof helpers.DatadogCoreProvider, 'function')
          assert.equal(typeof helpers.createExposureTracking, 'function')
          const emptyRules = helpers.configurationFromRulesBinary(new Uint8Array())
          const snapshot = helpers.precomputeConfiguration(emptyRules, { targetingKey: 'subject' })
          const restored = helpers.configurationFromString(helpers.configurationToString(snapshot))
          assert.deepEqual(Object.keys(restored), ['precomputed'])
          assert.deepEqual(restored.precomputed.response.data.attributes.flags, {})
          assert.deepEqual(restored.precomputed.context, { targetingKey: 'subject' })
          assert.ok(protobufModules().length > 0)
          const coreHelpers = require('@datadog/flagging-core/rules-based')
          assert.equal(typeof coreHelpers.encodePrecomputedFlagKey, 'function')
        `,
      ],
      { cwd: new URL('.', import.meta.url), stdio: 'pipe' }
    )
  })
}

test('native ESM and CommonJS expose identical standalone helpers without OpenFeature initialization', () => {
  assert.equal('DatadogNodeServerProvider' in cjs, false)
  for (const [name, value] of Object.entries({
    ConfigurationFetchError,
    configurationFromRulesBinary,
    configurationFromString,
    ConfigurationPrecomputeError,
    configurationToString,
    createExposureTracking,
    DatadogCoreProvider,
    fetchRulesConfiguration,
    fetchPrecomputedConfiguration,
    precomputeConfiguration,
  })) {
    assert.equal(typeof value, 'function')
    assert.equal(value, cjs[name])
  }
  assert.equal(globalThis.window, undefined)
  assert.equal(globalThis.document, undefined)
})

test('packed core provider evaluates and replaces local rules without OpenFeature or configuration fetching', async () => {
  const rules = configurationFromRulesBinary(new Uint8Array())
  const provider = new DatadogCoreProvider({ configuration: rules })
  assert.equal('initialize' in provider, false)
  assert.deepEqual(provider.hooks, [])
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  const result = await provider.resolveBooleanEvaluation('missing', false, { targetingKey: 'subject' }, logger)
  assert.equal(result.errorCode, 'FLAG_NOT_FOUND')
  assert.equal(result.value, false)
  provider.setConfiguration(configurationFromString(configurationToString(rules)))
  assert.throws(() => provider.setConfiguration({}), TypeError)
  assert.ok(provider.getConfiguration().rules)
  await provider.onClose()
})

for (const [mode, CoreProvider] of [
  ['import', DatadogCoreProvider],
  ['require', cjs.DatadogCoreProvider],
]) {
  test(`${mode}: packed core provider uses the existing diagnostic callback and refresh interface`, async () => {
    const observations = []
    const onDiagnostic = (observation) => {
      observations.push(observation)
    }
    const configuration = configurationFromRulesBinary(new Uint8Array())
    const provider = new CoreProvider({ configuration, onDiagnostic })
    assert.equal('initialize' in provider, false)
    assert.equal(observations.length, 1)
    assert.equal(observations[0].event_type, 'sdk_initialization')
    assert.equal(observations[0].initialization.outcome, 'ready')
    assert.ok(observations[0].initialization.milestones.configuration_received)
    assert.ok(observations[0].initialization.milestones.provider_ready)
    if (OpenFeature) {
      OpenFeature.setProvider(`diagnostics-${mode}`, provider)
      const client = OpenFeature.getClient(`diagnostics-${mode}`)
      assert.equal(client.providerStatus, 'READY')
      const details = await client.getBooleanDetails('missing', false, {})
      assert.equal(details.errorCode, 'FLAG_NOT_FOUND')
    }
    provider.reportConfigurationFetchStart()
    provider.reportConfigurationFetchResult(false)
    provider.reportConfigurationFetchStart()
    provider.reportConfigurationFetchResult(false)
    assert.deepEqual(observations.slice(1), [
      {
        timestamp: observations[1].timestamp,
        event_type: 'provider_error',
        error_code: 'CONFIG_FETCH_FAILED',
      },
    ])
    await provider.onClose()
    provider.reportConfigurationFetchResult(true)
    provider.reportConfigurationFetchStart()
    provider.reportConfigurationFetchResult(false)
    assert.equal(observations.length, 2)
    assert.throws(() => new CoreProvider({ configuration: {}, onDiagnostic }), TypeError)
    assert.equal(observations[2].error_code, 'INIT_FAILED')
    assert.equal(observations[2].initialization.outcome, 'failed')
    if (OpenFeature) await OpenFeature.clearProviders()
  })
}

for (const [format, registration] of [
  ['rules', 'implicit'],
  ['precomputed', 'implicit'],
  ['rules', 'explicit'],
  ['precomputed', 'explicit'],
]) {
  test(
    `installed OpenFeature supports synchronous core registration and ${registration} exposures with ${format}`,
    { skip: !OpenFeature },
    async () => {
      const fixture = require('./fixtures/rules-v1-wire.json')
      const rules = configurationFromString(JSON.stringify(fixture))
      const context = { targetingKey: 'subject', country: 'US' }
      const sink = channel('test:offline-core:exposures')
      const exposures = []
      const record = (event) => exposures.push(event)
      sink.subscribe(record)
      const tracking = registration === 'explicit' ? createExposureTracking() : undefined
      try {
        const provider = new DatadogCoreProvider({
          configuration: format === 'rules' ? rules : precomputeConfiguration(rules, context),
          ...(tracking?.providerOptions ?? { exposureChannel: sink }),
        })
        OpenFeature.setProvider('offline-core', provider)
        const client = OpenFeature.getClient('offline-core')
        assert.equal(client.providerStatus, 'READY')
        if (tracking) {
          assert.deepEqual(provider.hooks, [])
          assert.equal(await client.getBooleanValue('test-flag', false, context), true)
          assert.equal(exposures.length, 0)
          provider.hooks.push(tracking.createHook(sink))
        }
        const results = await Promise.all([
          client.getBooleanDetails('test-flag', false, context),
          client.getBooleanDetails('test-flag', false, context),
        ])
        assert.deepEqual(
          results.map((result) => result.value),
          [true, true]
        )
        assert.deepEqual(results.map((result) => result.flagMetadata.__dd_exposure_cache_hit).sort(), [false, true])
        assert.equal(exposures.length, 1)
        const retryContext = { ...context, targetingKey: 'retry-subject' }
        if (format === 'precomputed') provider.setConfiguration(precomputeConfiguration(rules, retryContext))
        const failed = await client.getBooleanDetails('test-flag', false, retryContext, {
          hooks: [
            {
              after() {
                throw new Error('application hook failed')
              },
            },
          ],
        })
        assert.equal(failed.errorCode, 'GENERAL')
        assert.equal(exposures.length, 1)
        await client.getBooleanValue('test-flag', false, retryContext)
        assert.equal(exposures.length, 2)
        const changed = []
        client.addHandler('PROVIDER_CONFIGURATION_CHANGED', () => changed.push(true))
        provider.setConfiguration(configurationFromRulesBinary(new Uint8Array()))
        assert.deepEqual(changed, [true])
        assert.equal((await client.getBooleanDetails('test-flag', false, context)).errorCode, 'FLAG_NOT_FOUND')
      } finally {
        tracking?.clear()
        sink.unsubscribe(record)
        await OpenFeature.clearProviders()
      }
    }
  )
}

test('packed helpers fetch server rules and precompute a snapshot for the Node provider', async () => {
  const fixture = require('./fixtures/rules-v1-wire.json')
  let requests = 0
  const rules = await fetchRulesConfiguration({
    distributionChannel: 'server',
    apiKey: 'test-key',
    env: 'test',
    fetch: async (url, options) => {
      requests++
      assert.equal(new URL(url).pathname, '/api/v2/feature-flagging/config/rules-based/server')
      assert.equal(options.headers['dd-api-key'], 'test-key')
      return new Response(Buffer.from(fixture.rules.response, 'base64'), {
        headers: { 'Content-Type': 'application/protobuf' },
      })
    },
  })
  const context = { targetingKey: 'subject', country: 'US' }
  const snapshot = precomputeConfiguration(rules, context)
  const provider = new DatadogCoreProvider({ configuration: configurationFromString(configurationToString(snapshot)) })
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  assert.equal(provider.getConfiguration().rules, undefined)
  assert.equal((await provider.resolveBooleanEvaluation('test-flag', false, context, logger)).value, true)
  assert.equal(
    (await provider.resolveBooleanEvaluation('test-flag', false, { ...context, country: 'CA' }, logger)).errorCode,
    'INVALID_CONTEXT'
  )
  assert.equal(requests, 1)
  await provider.onClose()
})

test('packed core provider retains mixed capabilities and prefers matching precomputed assignments', async () => {
  const fixture = require('./fixtures/rules-v1-wire.json')
  const rules = configurationFromString(JSON.stringify(fixture))
  const context = { targetingKey: 'subject', country: 'US' }
  const snapshot = precomputeConfiguration(rules, context)
  snapshot.precomputed.response.data.attributes.flags['test-flag'].variationValue = false
  const provider = new DatadogCoreProvider({ configuration: { ...rules, ...snapshot } })
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  assert.ok(provider.getConfiguration().rules)
  assert.ok(provider.getConfiguration().precomputed)
  assert.equal((await provider.resolveBooleanEvaluation('test-flag', true, context, logger)).value, false)
  assert.equal(
    (await provider.resolveBooleanEvaluation('test-flag', false, { ...context, targetingKey: 'other' }, logger)).value,
    true
  )
  await provider.onClose()
})
