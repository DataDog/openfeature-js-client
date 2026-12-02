const path = require('node:path')

const webpackBase = require('../../webpack.base')

module.exports = (_env, argv) => {
  const config = webpackBase({
    mode: argv.mode,
    // cdn/public-path.ts runs first and sets the chunk base URL from the SDK script URL.
    // cdn/index.ts is the global registration of src/index.ts, with response signing enabled.
    entry: [path.resolve(__dirname, 'cdn/public-path.ts'), path.resolve(__dirname, 'cdn/index.ts')],
    filename: 'datadog-openfeature-browser.js',
    types: ['chrome'],
  })
  // A fixed public path removes the webpack automatic public path, which throws when the page gives no script URL.
  config.output.publicPath = ''
  // The verifier wait in the SDK is shorter. This limit stops a stalled chunk request that webpack would hold for 120 s.
  config.output.chunkLoadTimeout = 10_000
  return config
}
