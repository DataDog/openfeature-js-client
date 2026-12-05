/**
 * Test script for validating @datadog/openfeature-node-server installation scenarios.
 *
 * This tests three scenarios from the PR:
 * 1. Basic dd-trace init (most users) - should always work
 * 2. OpenFeature SDK usage - works only if user installed @openfeature/server-sdk
 * 3. Datadog OpenFeature provider - works only if user installed OF dependencies
 */

const diagnostics_channel = require('node:diagnostics_channel')
const { loadOpenFeature } = require('./openfeature.cjs')

const OpenFeature = loadOpenFeature(require)

const results = []

function test(name, fn) {
  try {
    fn()
    results.push({ name, status: 'pass' })
    console.log(`PASS: ${name}`)
  } catch (e) {
    results.push({ name, status: 'fail', error: e.message })
    console.log(`FAIL: ${name}: ${e.message}`)
  }
}

async function testAsync(name, fn) {
  try {
    await fn()
    results.push({ name, status: 'pass' })
    console.log(`PASS: ${name}`)
    return true
  } catch (e) {
    results.push({ name, status: 'fail', error: e.message })
    console.log(`FAIL: ${name}: ${e.message}`)
    return false
  }
}

async function runTests() {
  console.log('=== Node.js OpenFeature Integration Tests ===\n')

  // Scenario 1: Basic dd-trace init (simulated - we don't actually have dd-trace here)
  // In the real scenario with dd-trace, this would be: require('dd-trace').init()
  // For this test, we just verify our packages can be required without OF deps
  console.log('--- Scenario 1: Package requires without OpenFeature SDK ---')

  test('Require @datadog/flagging-core', () => {
    require('@datadog/flagging-core')
  })

  // Scenario 2: Try to use OpenFeature SDK
  console.log('\n--- Scenario 2: OpenFeature SDK availability ---')

  if (OpenFeature) {
    test('Require @openfeature/server-sdk', () => {
      require('@openfeature/server-sdk')
    })

    test('Require @openfeature/core', () => {
      require('@openfeature/core')
    })
  } else {
    console.log('Verified OpenFeature dependencies are absent')
  }

  // Scenario 3: Datadog OpenFeature provider
  console.log('\n--- Scenario 3: Datadog OpenFeature Provider ---')

  test('Require @datadog/openfeature-node-server', () => {
    require('@datadog/openfeature-node-server')
  })

  test('Create DatadogNodeServerProvider instance', () => {
    const { DatadogNodeServerProvider } = require('@datadog/openfeature-node-server')
    const exposureChannel = diagnostics_channel.channel('dd-trace:openfeature:exposure')
    new DatadogNodeServerProvider({ exposureChannel })
  })

  if (OpenFeature) {
    await testAsync('Register provider with OpenFeature', async () => {
      const { DatadogNodeServerProvider } = require('@datadog/openfeature-node-server')
      const { OpenFeature } = require('@openfeature/server-sdk')
      const exposureChannel = diagnostics_channel.channel('dd-trace:openfeature:exposure')
      const provider = new DatadogNodeServerProvider({ exposureChannel })
      // Set a dummy configuration so initialization completes immediately
      provider.setConfiguration({ createdAt: Date.now(), flags: {} })
      await OpenFeature.setProviderAndWait(provider)
    })

    await testAsync('Evaluate a flag', async () => {
      const { OpenFeature } = require('@openfeature/server-sdk')
      const client = OpenFeature.getClient()
      const details = await client.getBooleanDetails('test-flag', false)
      if (details.flagKey !== 'test-flag') {
        throw new Error(`Expected flagKey 'test-flag', got '${details.flagKey}'`)
      }
    })
  }

  const consentTestPassed = await testAsync('Preserve evaluation consent in the installed provider', async () => {
    const assert = require('node:assert/strict')
    const { DatadogNodeServerProvider } = require('@datadog/openfeature-node-server')
    const provider = new DatadogNodeServerProvider({
      exposureChannel: diagnostics_channel.channel('dd-trace:openfeature:privacy-test'),
    })
    const logger = { debug() {}, info() {}, warn() {}, error() {} }
    for (const consent of [undefined, false, true, 'true']) {
      provider.setConfiguration({
        createdAt: '',
        format: 'SERVER',
        environment: { name: 'test' },
        observeFullEvaluationData: consent,
        flags: {},
      })
      const result = await provider.resolveBooleanEvaluation('missing', false, {}, logger)
      assert.equal(result.errorCode, 'FLAG_NOT_FOUND')
      assert.equal(result.flagMetadata.__dd_observe_full_evaluation_data, consent === true)
    }
  })

  if (!OpenFeature) {
    console.log('SKIP: Exposure lifecycle requires an installed OpenFeature SDK')
  }
  const exposureTestPassed =
    !OpenFeature ||
    (await testAsync('Finalize exposures with the installed OpenFeature SDK', async () => {
      const assert = require('node:assert/strict')
      const { DatadogNodeServerProvider } = require('@datadog/openfeature-node-server')
      const { OpenFeature } = require('@openfeature/server-sdk')
      const channel = diagnostics_channel.channel('dd-trace:openfeature:exposure-compatibility')
      const events = []
      const record = (event) => events.push(event)
      channel.subscribe(record)
      try {
        const provider = new DatadogNodeServerProvider({ exposureChannel: channel })
        provider.setConfiguration({
          createdAt: '2026-10-23T00:00:00.000Z',
          format: 'ufc-v1',
          environment: { name: 'test' },
          flags: {
            flag: {
              key: 'flag',
              enabled: true,
              variationType: 'BOOLEAN',
              variations: { control: { key: 'control', value: false } },
              allocations: [
                {
                  key: 'allocation',
                  doLog: true,
                  splits: [
                    {
                      variationKey: 'control',
                      serialId: 1,
                      shards: [{ salt: 's', ranges: [{ start: 0, end: 10000 }], totalShards: 10000 }],
                    },
                  ],
                },
              ],
            },
          },
        })
        await OpenFeature.setProviderAndWait('exposure-compatibility', provider)
        const client = OpenFeature.getClient('exposure-compatibility')
        const results = await Promise.all([
          client.getBooleanDetails('flag', true, { targetingKey: 'user' }),
          client.getBooleanDetails('flag', true, { targetingKey: 'user' }, { hookHints: { example: true } }),
        ])
        assert.deepEqual(
          results.map((result) => result.value),
          [false, false]
        )
        // Both concurrent evaluations captured an immutable miss before either
        // final hook inserted the assignment. Duplicate delivery is acceptable.
        assert.equal(events.length, 2)
        assert.deepEqual(
          results.map((result) => result.flagMetadata.__dd_exposure_cache_hit),
          [false, false]
        )
        const failed = await client.getBooleanDetails(
          'flag',
          true,
          { targetingKey: 'retry-user' },
          {
            hooks: [
              {
                after() {
                  throw new Error('application rejects evaluation')
                },
              },
            ],
          }
        )
        assert.equal(failed.errorCode, 'GENERAL')
        assert.equal(events.length, 2)
        const retried = await client.getBooleanDetails('flag', true, { targetingKey: 'retry-user' })
        assert.equal(retried.flagMetadata.__dd_exposure_cache_hit, false)
        assert.equal(events.length, 3)
      } finally {
        channel.unsubscribe(record)
        await OpenFeature.clearProviders()
      }
    }))

  // Summary
  console.log('\n=== Summary ===')
  const passed = results.filter((r) => r.status === 'pass').length
  const failed = results.filter((r) => r.status === 'fail').length
  console.log(`Passed: ${passed}/${results.length}`)
  console.log(`Failed: ${failed}/${results.length}`)
  if (failed > 0 || !consentTestPassed || !exposureTestPassed) process.exitCode = 1
}

runTests().catch((e) => {
  console.error('Test runner error:', e)
  process.exit(1)
})
