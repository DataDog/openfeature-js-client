/**
 * The response signing opt-in. The default entry point has no signing code: `enableResponseSigning()` from
 * `@datadog/openfeature-browser/signing` registers the controller. These tests run without the opt-in, as an app that
 * never imports the signing entry point.
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { display } from '@datadog/browser-core'
import type { FlaggingInitConfiguration } from '../../../src/domain/configuration'
import { DatadogProvider } from '../../../src/openfeature/provider'
import { enableResponseSigning } from '../../../src/signing'
import { fetchPrecomputedConfiguration } from '../../../src/transport/fetchConfiguration'
import {
  createResponseSigningController,
  SIGNING_NOT_ENABLED_MESSAGE,
  unregisterResponseSigningForTests,
} from '../../../src/transport/responseSigning/registry'

const options: FlaggingInitConfiguration = {
  site: 'datad0g.com',
  clientToken: 'token-a',
  env: 'production',
  applicationId: 'app-a',
  enableExposureLogging: false,
  enableFlagEvaluationTracking: false,
  enableRumFeatureFlagTracking: false,
}
const payload = JSON.stringify({
  data: {
    attributes: {
      createdAt: '2026-10-27T09:00:00Z',
      flags: {
        critical: {
          allocationKey: 'allocation',
          variationKey: 'on',
          variationType: 'boolean',
          variationValue: true,
          reason: 'TARGETING_MATCH',
          doLog: false,
        },
      },
    },
  },
})
const previousFetch = global.fetch
const providers: DatadogProvider[] = []
function fetchResponse() {
  return jest.fn(
    async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        redirected: false,
        body: null,
        text: async () => payload,
        json: async () => JSON.parse(payload),
      }) as Response
  )
}
function assignmentHeaders(): Headers {
  const [[, init]] = (global.fetch as jest.Mock).mock.calls.filter(
    ([url]) => !new URL(String(url)).pathname.startsWith('/api/v2/')
  )
  return new Headers(init.headers)
}
beforeEach(() => unregisterResponseSigningForTests())
afterEach(async () => {
  for (const provider of providers.splice(0)) await provider.onClose()
  global.fetch = previousFetch
  unregisterResponseSigningForTests()
  jest.restoreAllMocks()
})

test('without the opt-in, mode off works as before and sends no signing headers', async () => {
  global.fetch = fetchResponse()
  for (const signing of [undefined, { mode: 'off' as const }]) {
    const subject = new DatadogProvider({ ...options, experimentalResponseSigning: signing })
    providers.push(subject)
    await subject.initialize({ targetingKey: 'user-1' })
    expect(subject.resolveBooleanEvaluation('critical', false, {}, console).value).toBe(true)
    expect(assignmentHeaders().get('accept-signature')).toBeNull()
    ;(global.fetch as jest.Mock).mockClear()
  }
})

test('without the opt-in, observe mode warns once and sends unsigned requests', async () => {
  const warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
  global.fetch = fetchResponse()
  const subject = new DatadogProvider({ ...options, experimentalResponseSigning: { mode: 'observe' } })
  providers.push(subject)
  await subject.initialize({ targetingKey: 'user-1' })
  expect(subject.resolveBooleanEvaluation('critical', false, {}, console).value).toBe(true)
  expect(assignmentHeaders().get('accept-signature')).toBeNull()
  expect(warn).toHaveBeenCalledWith(`${SIGNING_NOT_ENABLED_MESSAGE} Flags are not verified.`)
})

test('without the opt-in, required mode fails at construction and sends no request', async () => {
  global.fetch = fetchResponse()
  expect(() => new DatadogProvider({ ...options, experimentalResponseSigning: { mode: 'required' } })).toThrow(
    SIGNING_NOT_ENABLED_MESSAGE
  )
  await expect(
    fetchPrecomputedConfiguration({
      ...options,
      env: 'production',
      context: { targetingKey: 'user-1' },
      experimentalResponseSigning: { mode: 'required' },
    })
  ).rejects.toThrow(SIGNING_NOT_ENABLED_MESSAGE)
  expect(global.fetch).not.toHaveBeenCalled()
})

test('without the opt-in, an unknown mode fails at construction', () => {
  expect(() => createResponseSigningController({ mode: 'strict' as 'required' })).toThrow(SIGNING_NOT_ENABLED_MESSAGE)
})

test('after the opt-in, the registered controller handles required mode', () => {
  enableResponseSigning()
  const signing = createResponseSigningController({ mode: 'required' }, { site: 'datad0g.com' })
  expect(signing?.mode).toBe('required')
})

/** Relative value imports of a module. Type-only imports and exports are erased at build time. */
function valueImports(file: string): string[] {
  const source = readFileSync(file, 'utf8')
  const specifiers: string[] = []
  for (const match of source.matchAll(
    /^(?:import|export)\s+(?!type\b)[^'"]*?from\s+'(\.[^']+)'|^import\s+'(\.[^']+)'/gm
  ))
    specifiers.push(match[1] ?? match[2])
  for (const match of source.matchAll(/\bimport\(\s*'(\.[^']+)'\s*\)/g)) specifiers.push(match[1])
  return specifiers.map((specifier) => {
    const base = resolve(dirname(file), specifier)
    for (const candidate of [`${base}.ts`, join(base, 'index.ts'), base])
      try {
        readFileSync(candidate)
        return candidate
      } catch {}
    throw new Error(`cannot resolve ${specifier} from ${file}`)
  })
}
function moduleGraph(entry: string): Set<string> {
  const seen = new Set<string>()
  const queue = [entry]
  while (queue.length) {
    const file = queue.pop()!
    if (seen.has(file) || !file.endsWith('.ts')) continue
    seen.add(file)
    queue.push(...valueImports(file))
  }
  return seen
}

test('the default entry point imports no signing module; the signing entry point does', () => {
  const src = join(__dirname, '../../../src')
  const signingModules = ['controller', 'protocol', 'trustRoots', 'proofExpiry', 'exchange', 'rfc9421', 'verification']
  const named = (graph: Set<string>) =>
    signingModules.filter((name) => graph.has(join(src, 'transport/responseSigning', `${name}.ts`)))
  for (const entry of ['index.ts', 'rules-based.ts'])
    expect([entry, named(moduleGraph(join(src, entry)))]).toEqual([entry, []])
  expect(named(moduleGraph(join(src, 'signing.ts')))).toEqual(signingModules)
})
