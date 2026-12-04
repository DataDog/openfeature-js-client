const { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } = require('node:fs')
const path = require('node:path')

function prepareTestApp(repositoryRoot, destination) {
  const repository = realpathSync(repositoryRoot)
  const consumer = realpathSync(destination)
  const relative = path.relative(repository, consumer)
  if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error('The Node installation consumer must be outside the repository')
  }

  const template = path.join(repository, 'test-app-node')
  for (const name of [
    'package.json',
    '.yarnrc.yml',
    'tsconfig.json',
    'typecheck.ts',
    'typecheck.mts',
    'test.js',
    'openfeature.cjs',
    'configuration.test.mjs',
    'browser-bootstrap.test.cjs',
    'bundle.test.cjs',
    'bundles',
  ]) {
    cpSync(path.join(template, name), path.join(consumer, name), { recursive: true })
  }

  const manifestPath = path.join(consumer, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.resolutions = { ...manifest.resolutions, '@datadog/flagging-core': 'file:./core.tgz' }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(path.join(consumer, 'yarn.lock'), '')

  const fixtures = path.join(consumer, 'fixtures')
  mkdirSync(fixtures)
  cpSync(
    path.join(repository, 'packages/browser/test/data/rules-v1-wire.json'),
    path.join(fixtures, 'rules-v1-wire.json')
  )
  cpSync(
    path.join(repository, 'packages/core/test/ffe-system-test-data/ufc-config.json'),
    path.join(fixtures, 'ufc-config.json')
  )
}

if (require.main === module) prepareTestApp(process.argv[2], process.argv[3])

module.exports = { prepareTestApp }
