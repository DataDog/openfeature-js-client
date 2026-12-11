// Local mock of the flag CDN for smoke tests of the harness. It serves repository fixtures, not staging data.
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const fixtures = new URL('../../../packages/', import.meta.url)
const precomputed = readFileSync(new URL('browser/test/data/precomputed-v1.json', fixtures))
const rules = readFileSync(new URL('core/test/ffe-system-test-data/rules-resources/generated/canonical-evaluator/ufc.pb', fixtures))
const port = Number(process.argv[2] ?? 8787)

createServer((request, response) => {
  const cors = {
    'Access-Control-Allow-Origin': request.headers.origin ?? '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  }
  if (request.method === 'OPTIONS') return response.writeHead(204, cors).end()
  if (request.url.startsWith('/precompute-assignments')) {
    return response.writeHead(200, { ...cors, 'Content-Type': 'application/vnd.api+json' }).end(precomputed)
  }
  if (request.url.startsWith('/rules')) {
    return response.writeHead(200, { ...cors, 'Content-Type': 'application/protobuf' }).end(rules)
  }
  response.writeHead(404, cors).end()
}).listen(port, '127.0.0.1', () => console.error(`mock on http://127.0.0.1:${port}`))
