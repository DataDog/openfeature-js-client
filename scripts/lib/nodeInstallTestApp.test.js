const assert = require('node:assert/strict')
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { loadOpenFeature } = require('../../test-app-node/openfeature.cjs')
const { prepareTestApp } = require('./nodeInstallTestApp')

function directory(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'node-install-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function write(root, name, contents) {
  const filename = path.join(root, name)
  mkdirSync(path.dirname(filename), { recursive: true })
  writeFileSync(filename, contents)
}

function sdk(root, body = 'module.exports = { OpenFeature: { installed: true } }') {
  write(root, 'node_modules/@openfeature/server-sdk/index.js', body)
  write(root, 'node_modules/@openfeature/core/index.js', 'module.exports = {}')
}

test('requires an explicit OpenFeature installation mode', (t) => {
  const require = createRequire(path.join(directory(t), 'consumer.cjs'))
  assert.throws(() => loadOpenFeature(require, 'optional'), /Set NODE_INSTALL_OPENFEATURE/)
})

test('accepts genuinely absent optional OpenFeature packages', (t) => {
  const require = createRequire(path.join(directory(t), 'consumer.cjs'))
  assert.equal(loadOpenFeature(require, 'absent'), undefined)
})

test('fails when a required OpenFeature package is missing', (t) => {
  const require = createRequire(path.join(directory(t), 'consumer.cjs'))
  assert.throws(() => loadOpenFeature(require, 'present'), { code: 'MODULE_NOT_FOUND' })
})

test('loads a required OpenFeature installation', (t) => {
  const root = directory(t)
  sdk(root)
  assert.deepEqual(loadOpenFeature(createRequire(path.join(root, 'consumer.cjs')), 'present'), { installed: true })
})

test('does not turn missing transitive dependencies into skipped tests', (t) => {
  const root = directory(t)
  sdk(root, "require('missing-openfeature-transitive-dependency')")
  assert.throws(
    () => loadOpenFeature(createRequire(path.join(root, 'consumer.cjs')), 'present'),
    (error) => {
      assert.equal(error.code, 'MODULE_NOT_FOUND')
      assert.equal(error.message.split('\n')[0], "Cannot find module 'missing-openfeature-transitive-dependency'")
      return true
    }
  )
})

test('rejects an installed SDK without its required export', (t) => {
  const root = directory(t)
  sdk(root, 'module.exports = {}')
  assert.throws(
    () => loadOpenFeature(createRequire(path.join(root, 'consumer.cjs')), 'present'),
    /must export OpenFeature/
  )
})

test('preserves other OpenFeature loading failures', (t) => {
  const root = directory(t)
  sdk(root, "throw new TypeError('broken SDK')")
  assert.throws(() => loadOpenFeature(createRequire(path.join(root, 'consumer.cjs')), 'present'), {
    name: 'TypeError',
    message: 'broken SDK',
  })
})

test('rejects an SDK resolved through an ancestor in the absent mode', (t) => {
  const root = directory(t)
  sdk(root)
  const require = createRequire(path.join(root, 'consumer', 'entry.cjs'))
  assert.throws(() => loadOpenFeature(require, 'absent'), /Expected @openfeature\/server-sdk to be absent/)
})

test('also rejects a standalone core package in the absent mode', (t) => {
  const root = directory(t)
  write(root, 'node_modules/@openfeature/core/index.js', 'module.exports = {}')
  assert.throws(
    () => loadOpenFeature(createRequire(path.join(root, 'consumer.cjs')), 'absent'),
    /Expected @openfeature\/core to be absent/
  )
})

test('does not mistake an installed package with a broken main for absence', (t) => {
  const root = directory(t)
  write(root, 'node_modules/@openfeature/server-sdk/package.json', JSON.stringify({ main: './missing-main.js' }))
  assert.throws(() => loadOpenFeature(createRequire(path.join(root, 'consumer.cjs')), 'absent'), /missing-main\.js/)
})

test('prepares detached consumer sources and fixtures without changing the template', (t) => {
  const root = directory(t)
  const repository = path.join(root, 'repository')
  const consumer = path.join(root, 'consumer')
  const manifest = { private: true, dependencies: { '@datadog/flagging-core': 'file:./core.tgz' } }
  write(repository, 'test-app-node/package.json', JSON.stringify(manifest))
  for (const name of [
    '.yarnrc.yml',
    'tsconfig.json',
    'typecheck.ts',
    'typecheck.mts',
    'test.js',
    'openfeature.cjs',
    'configuration.test.mjs',
    'browser-bootstrap.test.cjs',
    'bundle.test.cjs',
    'bundles/precompute.mjs',
  ]) {
    write(repository, `test-app-node/${name}`, `fixture: ${name}`)
  }
  write(repository, 'packages/browser/test/data/rules-v1-wire.json', '{"rules":{}}')
  write(repository, 'packages/core/test/ffe-system-test-data/ufc-config.json', '{"flags":{}}')
  mkdirSync(consumer)

  prepareTestApp(repository, consumer)

  assert.equal(readFileSync(path.join(consumer, 'fixtures/rules-v1-wire.json'), 'utf8'), '{"rules":{}}')
  assert.equal(readFileSync(path.join(consumer, 'fixtures/ufc-config.json'), 'utf8'), '{"flags":{}}')
  assert.equal(readFileSync(path.join(consumer, 'bundles/precompute.mjs'), 'utf8'), 'fixture: bundles/precompute.mjs')
  assert.equal(readFileSync(path.join(consumer, 'yarn.lock'), 'utf8'), '')
  assert.deepEqual(JSON.parse(readFileSync(path.join(consumer, 'package.json'), 'utf8')), {
    ...manifest,
    resolutions: { '@datadog/flagging-core': 'file:./core.tgz' },
  })
  assert.deepEqual(JSON.parse(readFileSync(path.join(repository, 'test-app-node/package.json'), 'utf8')), manifest)
})

test('refuses a consumer inside the repository before copying files', (t) => {
  const repository = directory(t)
  const consumer = path.join(repository, 'consumer')
  mkdirSync(consumer)
  assert.throws(() => prepareTestApp(repository, consumer), /must be outside the repository/)
  assert.deepEqual(readdirSync(consumer), [])
})
