const assert = require('node:assert/strict')
const { test } = require('node:test')
const path = require('node:path')
const {
  configurationFromString: nodeConfigurationFromString,
  configurationToString,
  DatadogCoreProvider: NodeDatadogCoreProvider,
  fetchRulesConfiguration,
  precomputeConfiguration,
} = require('@datadog/openfeature-node-server/rules-based')
const browserDirectory = path.join(process.env.NODE_INSTALL_REPOSITORY, 'packages/browser/cjs')
const { configurationFromString, DatadogCoreProvider } = require(path.join(browserDirectory, 'rules-based'))
const { getClientFingerprint } = require(browserDirectory)
const { fetchPrecomputedConfiguration } = require('@datadog/openfeature-node-server')
const fixture = require('./fixtures/rules-v1-wire.json')

test('Node and browser select the same capability from a mixed portable configuration', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('Locally supplied configuration must not fetch')
  }
  try {
    const rules = nodeConfigurationFromString(JSON.stringify(fixture))
    const context = { targetingKey: 'subject', country: 'US' }
    const snapshot = precomputeConfiguration(rules, context)
    snapshot.precomputed.response.data.attributes.flags['test-flag'].variationValue = false
    const wire = configurationToString({ ...rules, ...snapshot })
    const node = new NodeDatadogCoreProvider({ configuration: nodeConfigurationFromString(wire) })
    const browser = new DatadogCoreProvider()
    browser.setConfiguration(configurationFromString(wire))
    await browser.initialize(context)
    const logger = { debug() {}, info() {}, warn() {}, error() {} }
    let previous = context
    for (const targetingKey of ['subject', 'another-subject', 'subject']) {
      const current = { ...context, targetingKey }
      browser.onContextChange(previous, current)
      const actual = await node.resolveBooleanEvaluation('test-flag', true, current, logger)
      const expected = browser.resolveBooleanEvaluation('test-flag', true, current, logger)
      for (const field of ['value', 'variant', 'reason', 'errorCode']) {
        assert.equal(actual[field], expected[field], field)
      }
      assert.equal(actual.value, targetingKey !== 'subject')
      previous = current
    }
    await node.onClose()
    await browser.onClose()
  } finally {
    globalThis.fetch = originalFetch
  }
})

for (const clientFingerprint of [undefined, getClientFingerprint()]) {
  for (const experimentationOptOutMode of [undefined, 'immediate', 'future_experiments_only']) {
    test(`the browser consumes Node-fetched assignments (compatibility=${!!clientFingerprint}, opt-out=${experimentationOptOutMode})`, async () => {
      const context = {
        targetingKey: 'user-1',
        country: 'US',
        ...(experimentationOptOutMode && { dd_experimentation_opt_out_at: '2026-11-06T12:00:00.123456789Z' }),
      }
      const prepared = precomputeConfiguration(configurationFromString(JSON.stringify(fixture)), context, {
        clientFingerprint,
        experimentationOptOutMode,
      })
      let calls = 0
      const result = await fetchPrecomputedConfiguration({
        distributionChannel: 'client',
        clientToken: 'token',
        env: 'prod',
        context,
        clientFingerprint,
        experimentationOptOutMode,
        flagSelection: { tags: [' test '], keyPatterns: [' test-* ', 'test-*'] },
        fetch: async (_url, request) => {
          calls++
          assert.deepEqual(JSON.parse(request.body).data.attributes.flag_selection, {
            tags: ['test'],
            key_patterns: ['test-*'],
          })
          assert.deepEqual(
            JSON.parse(request.body).data.attributes.evaluation_options,
            experimentationOptOutMode ? { experimentation_opt_out_mode: experimentationOptOutMode } : undefined
          )
          return new Response(JSON.stringify(prepared.precomputed.response), {
            headers: { 'Content-Type': 'application/json' },
          })
        },
      })
      const provider = new DatadogCoreProvider({ experimentationOptOutMode })
      provider.setConfiguration(configurationFromString(configurationToString(result)))
      await provider.initialize(context)
      const details = provider.resolveBooleanEvaluation('test-flag', false, context, {
        debug() {},
        info() {},
        warn() {},
        error() {},
      })
      assert.equal(details.value, true)
      assert.equal(details.variant, 'on')
      assert.equal(calls, 1)
    })
  }
}

for (const clientFingerprint of [undefined, getClientFingerprint()]) {
  test(`the browser consumes a Node precomputed snapshot (compatibility=${!!clientFingerprint}) without requests or tracking`, async () => {
    const originalFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      throw new Error('Precomputation and browser initialization must not fetch')
    }
    try {
      const rules = configurationFromString(JSON.stringify(fixture))
      const context = { targetingKey: 'user-1', country: 'US' }
      const snapshot = configurationFromString(
        configurationToString(
          precomputeConfiguration(rules, context, JSON.parse(JSON.stringify({ clientFingerprint })))
        )
      )
      assert.equal(snapshot.rules, undefined)
      const provider = new DatadogCoreProvider()
      provider.setConfiguration(snapshot)
      await provider.initialize(context)
      const logger = { debug() {}, info() {}, warn() {}, error() {} }
      const details = provider.resolveBooleanEvaluation('test-flag', false, context, logger)
      assert.equal(details.value, true)
      assert.equal(details.variant, 'on')
      assert.equal(details.reason, 'TARGETING_MATCH')
      assert.equal(calls, 0)
      assert.equal(
        provider.resolveBooleanEvaluation('test-flag', false, { ...context, country: 'CA' }, logger).errorCode,
        'INVALID_CONTEXT'
      )
    } finally {
      globalThis.fetch = originalFetch
    }
  })
}

test('the unchanged browser provider initializes from Node wire and reevaluates without requests', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('Browser initialization must not fetch')
  }
  try {
    let calls = 0
    const configuration = await fetchRulesConfiguration({
      distributionChannel: 'client',
      clientToken: 'test-token',
      env: 'prod',
      fetch: async (url, request) => {
        calls++
        assert.equal(new URL(url).pathname, '/api/v2/feature-flagging/config/rules-based/client')
        assert.equal(request.headers['dd-client-token'], 'test-token')
        assert.equal(request.headers['dd-api-key'], undefined)
        assert.equal(request.redirect, 'manual')
        assert.doesNotMatch(request.headers['DD-Client-Library-Version'], /__BUILD_ENV__|independent/)
        return new Response(Buffer.from(fixture.rules.response, 'base64'), {
          headers: { 'Content-Type': 'application/protobuf', ETag: fixture.rules.etag },
        })
      },
    })
    const restored = configurationFromString(configurationToString(configuration))
    assert.equal(restored.rules.etag, fixture.rules.etag)
    const provider = new DatadogCoreProvider()
    provider.setConfiguration(restored)
    let previous = { targetingKey: 'user-1', country: 'US' }
    await provider.initialize(previous)
    const logger = { debug() {}, info() {}, warn() {}, error() {} }
    for (const country of ['US', 'CA', 'US']) {
      const context = { targetingKey: 'user-1', country }
      await provider.onContextChange(previous, context)
      const details = provider.resolveBooleanEvaluation('test-flag', false, context, logger)
      assert.equal(details.value, true)
      assert.equal(details.variant, 'on')
      assert.equal(details.reason, country === 'US' ? 'TARGETING_MATCH' : 'SPLIT')
      previous = context
    }
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})
