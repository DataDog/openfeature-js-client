const assert = require('node:assert/strict')

function loadOpenFeature(require, expected = process.env.NODE_INSTALL_OPENFEATURE) {
  assert.ok(expected === 'present' || expected === 'absent', 'Set NODE_INSTALL_OPENFEATURE to present or absent')

  for (const name of ['@openfeature/server-sdk', '@openfeature/core']) {
    let resolved
    try {
      resolved = require.resolve(name)
    } catch (error) {
      if (
        expected !== 'absent' ||
        error.code !== 'MODULE_NOT_FOUND' ||
        error.message.split('\n')[0] !== `Cannot find module '${name}'`
      ) {
        throw error
      }
    }
    if (expected === 'absent') {
      assert.equal(resolved, undefined, `Expected ${name} to be absent, but it resolves to ${resolved}`)
    }
  }

  if (expected === 'absent') return undefined
  // A missing transitive dependency must fail rather than skip integration tests.
  const { OpenFeature } = require('@openfeature/server-sdk')
  assert.ok(OpenFeature, 'The installed SDK must export OpenFeature')
  return OpenFeature
}

module.exports = { loadOpenFeature }
