// Builds the production bundles of the benchmark page.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { build } from 'esbuild'

await mkdir('dist', { recursive: true })
const sizes = {}
for (const mode of ['precompute', 'rules']) {
  await build({
    entryPoints: [`src/${mode}.js`],
    outfile: `dist/${mode}.js`,
    bundle: true,
    minify: true,
    format: 'iife',
    target: 'es2020',
    sourcemap: false,
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'warning',
  })
  sizes[mode] = (await stat(`dist/${mode}.js`)).size
}
const sdkVersion = JSON.parse(await readFile('node_modules/@datadog/openfeature-browser/package.json', 'utf8')).version
const webSdkVersion = JSON.parse(await readFile('node_modules/@openfeature/web-sdk/package.json', 'utf8')).version
await writeFile('dist/build.json', JSON.stringify({ sdkVersion, webSdkVersion, bundleBytes: sizes }, null, 2))
await writeFile(
  'dist/index.html',
  `<!doctype html><html><head><meta charset="utf-8"><title>FFE browser bench</title></head>
<body><script>
const mode = new URLSearchParams(location.search).get('mode')
const script = document.createElement('script')
script.src = mode === 'rules' ? 'rules.js' : 'precompute.js'
document.head.appendChild(script)
</script></body></html>
`
)
console.log(JSON.stringify({ sdkVersion, webSdkVersion, bundleBytes: sizes }))
