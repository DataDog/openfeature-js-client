import { expect, test } from '@playwright/test'
import Ajv from 'ajv'
import precomputedResponse from '../../packages/browser/test/data/precomputed-v1.json' with { type: 'json' }
import diagnosticSchema from '../../packages/browser/test/data/sdkdiagnostic-v1.json' with { type: 'json' }

const validateDiagnostic = new Ajv({ strict: false, allErrors: true }).compile(diagnosticSchema)
function assertDiagnostic(record: any) {
  expect(validateDiagnostic(record) ? [] : validateDiagnostic.errors).toEqual([])
  const report = record.payload.initialization ?? record.payload.configuration_load
  if (!report) return
  const { load_ms, parse_ms = 0, install_ms = 0 } = report.configuration?.timings ?? {}
  const { time_to_headers_ms = 0, body_read_ms = 0, retry_wait_ms = 0 } = report.fetch ?? {}
  const fetchDuration = time_to_headers_ms + body_read_ms + retry_wait_ms
  const loadDuration = load_ms ?? fetchDuration
  const tolerance = Number.EPSILON * Math.max(1, report.duration_ms) * 4
  expect(loadDuration + parse_ms + install_ms).toBeLessThanOrEqual(report.duration_ms + tolerance)
  expect(fetchDuration).toBeLessThanOrEqual(loadDuration + tolerance)
  if (report.timeout_budget?.exhausted && report.timeout_budget.limit_ms !== undefined) {
    expect(report.duration_ms).toBeGreaterThanOrEqual(report.timeout_budget.limit_ms)
    if (report.milestones.provider_ready)
      expect(report.milestones.provider_ready.elapsed_ms).toBeGreaterThanOrEqual(report.timeout_budget.limit_ms)
  }
}

for (const scenario of ['success', 'failure'] as const) {
  test(`real provider sends diagnostic-only ${scenario} records without RUM`, async ({ page }) => {
    const diagnosticLogs: string[] = []
    page.on('console', (message) => {
      if (message.text().includes('[Datadog Feature Flags]')) diagnosticLogs.push(message.text())
    })
    const records: {
      type: string
      schema_version: number
      payload: {
        event_type: string
        initialization?: {
          outcome: string
          final: boolean
          configuration?: { source: string }
          timeout_budget?: { limit_ms?: number; exhausted: boolean }
        }
        configuration_load?: { trigger: string; outcome: string; failure?: { code: string; phase: string } }
        error_code?: string
      }
    }[] = []
    await page.route('**/precompute-assignments**', (route) => route.fulfill({ json: precomputedResponse }))
    await page.route('https://browser-intake-datad0g.com/**', async (route) => {
      expect(new URL(route.request().url()).pathname).toBe('/api/v2/flagevaluation')
      expect(route.request().headers()['content-type']).toMatch(/^text\/plain(?:;|$)/)
      for (const line of (route.request().postData() ?? '').split('\n').filter(Boolean)) records.push(JSON.parse(line))
      await route.fulfill({ status: 202, body: '' })
    })
    await page.goto('/diagnostics.html')
    await page.getByLabel('Staging client token').fill('test-client-token')
    await page.getByLabel('Application ID').fill('test-app')
    await page.getByLabel('Configuration request').selectOption(scenario)
    await page.getByRole('button', { name: 'Initialize provider' }).click()
    await expect(page.locator('#status')).toContainText(
      scenario === 'success' ? 'Initialization completed' : 'Initialization failed'
    )
    await page.getByRole('button', { name: 'Flush diagnostics and close provider' }).click()
    await expect.poll(() => records.length).toBe(scenario === 'success' ? 1 : 3)
    records.forEach(assertDiagnostic)
    const final = records[records.length - 1]
    if (scenario === 'failure') {
      expect(records.slice(0, 2).map((record) => record.payload.configuration_load?.failure?.code)).toEqual([
        'NETWORK_ERROR',
        'CACHE_MISS',
      ])
      expect(
        records.slice(0, 2).every((record) => record.payload.configuration_load?.trigger === 'initialization')
      ).toBe(true)
    }
    expect(final.payload).toMatchObject({
      event_type: 'sdk_initialization',
      initialization: { outcome: scenario === 'success' ? 'ready' : 'failed', final: true },
    })
    expect(final.payload.initialization?.timeout_budget).toEqual({ limit_ms: 30_000, exhausted: false })
    if (scenario === 'success') expect(final.payload.initialization?.configuration?.source).toBe('fetch')
    expect(final.payload.error_code).toBe(scenario === 'success' ? undefined : 'INIT_FAILED')
    expect(records[0].payload).not.toHaveProperty('runtime_id')
    expect(records.every((record) => record.type === 'sdk_diagnostic' && record.schema_version === 1)).toBe(true)
    expect(JSON.stringify(records)).not.toContain('test-client-token')
    expect(JSON.stringify(records)).not.toContain('evaluation_count')
    expect(diagnosticLogs).toEqual([])
  })
}

test('blocked telemetry preserves flag evaluation', async ({ page }) => {
  const attemptedEvents: string[] = []
  await page.clock.install()
  await page.route('**/precompute-assignments**', (route) => route.fulfill({ json: precomputedResponse }))
  await page.route('https://browser-intake-datad0g.com/**', async (route) => {
    expect(new URL(route.request().url()).pathname).toBe('/api/v2/flagevaluation')
    expect(route.request().headers()['content-type']).toMatch(/^text\/plain(?:;|$)/)
    for (const line of (route.request().postData() ?? '').split('\n').filter(Boolean)) {
      attemptedEvents.push(JSON.parse(line).payload.event_type)
    }
    await route.abort()
  })
  await page.goto('/diagnostics.html')
  await page.getByLabel('Staging client token').fill('test-client-token')
  await page.getByLabel('Application ID').fill('test-app')
  await page.getByRole('button', { name: 'Initialize provider' }).click()
  await expect(page.locator('#status')).toContainText('Initialization completed')

  const failedUpload = page.waitForEvent('requestfailed', (request) =>
    request.url().startsWith('https://browser-intake-datad0g.com/')
  )
  await page.clock.runFor(30_001)
  expect((await failedUpload).failure()).not.toBeNull()
  expect(attemptedEvents).toEqual(['sdk_initialization'])

  await page.getByLabel('Flag key').fill('boolean-flag')
  await page.getByRole('button', { name: 'Evaluate boolean details' }).click()
  await expect(page.locator('#status')).toContainText('"value": true')
  const details = JSON.parse((await page.locator('#status').textContent())!)
  expect(details).toMatchObject({ value: true, reason: 'TARGETING_MATCH', variant: 'variation-124' })
  expect(details.errorCode).toBeUndefined()
  await page.getByRole('button', { name: 'Flush diagnostics and close provider' }).click()
  await expect(page.locator('#status')).toContainText('Provider closed')
})

test('initialization times out, recovers, and sends its snapshot and final report', async ({ page }) => {
  const records: {
    payload: {
      initialization: {
        outcome: string
        started_at_ms: number
        final: boolean
        reason?: string
        duration_ms: number
        timeout_budget: { limit_ms: number; exhausted: boolean }
        phase_reached?: string
      }
    }
  }[] = []
  await page.clock.install()
  await page.route('**/precompute-assignments**', (route) => route.fulfill({ json: precomputedResponse }))
  await page.route('https://browser-intake-datad0g.com/**', async (route) => {
    expect(new URL(route.request().url()).pathname).toBe('/api/v2/flagevaluation')
    expect(route.request().headers()['content-type']).toMatch(/^text\/plain(?:;|$)/)
    const lines = (route.request().postData() ?? '').split('\n').filter(Boolean)
    for (const line of lines) {
      records.push(JSON.parse(line))
    }
    await route.fulfill({ status: 202, body: '' })
  })
  await page.goto('/diagnostics.html')
  await page.getByLabel('Staging client token').fill('test-client-token')
  await page.getByLabel('Application ID').fill('test-app')
  await page.getByLabel('Configuration request').selectOption('slow')
  await page.getByRole('button', { name: 'Initialize provider' }).click()
  await page.clock.runFor(30_001)
  await expect(page.locator('#status')).toContainText('Initialization failed')
  await page.clock.runFor(5_000)
  await expect(page.locator('#status')).toContainText('Provider recovered')
  await page.getByRole('button', { name: 'Flush diagnostics and close provider' }).click()
  await expect.poll(() => records.length).toBe(2)
  records.forEach(assertDiagnostic)
  expect(records[0].payload.initialization).toMatchObject({
    outcome: 'incomplete',
    final: false,
    reason: 'timeout_budget_exhausted',
    phase_reached: 'load',
    timeout_budget: { limit_ms: 30_000, exhausted: true },
  })
  expect(records[1].payload.initialization).toMatchObject({
    outcome: 'ready',
    final: true,
    timeout_budget: { limit_ms: 30_000, exhausted: true },
  })
  expect(records[1].payload.initialization.duration_ms).toBeGreaterThanOrEqual(35_000)
  expect(records[0].payload.initialization).not.toHaveProperty('sequence')
})

for (const flush of ['close', 'page exit'] as const) {
  test(`evaluation and initialization share one JSONL request on ${flush}`, async ({ page, context }) => {
    const batches: {
      type?: string
      payload?: { initialization: { outcome: string; final: boolean } }
      flag?: { key: string }
      evaluation_count?: number
    }[][] = []
    await page.clock.install()
    await context.route('**/precompute-assignments**', (route) => route.fulfill({ json: precomputedResponse }))
    await context.route('https://browser-intake-datad0g.com/**', async (route) => {
      expect(new URL(route.request().url()).pathname).toBe('/api/v2/flagevaluation')
      expect(route.request().headers()['content-type']).toMatch(/^text\/plain(?:;|$)/)
      batches.push((route.request().postData() ?? '').split('\n').map((line) => JSON.parse(line)))
      await route.fulfill({ status: 202, body: '' })
    })
    await page.goto('/diagnostics.html')
    await page.getByLabel('Staging client token').fill('test-client-token')
    await page.getByLabel('Application ID').fill('test-app')
    await page.getByLabel('Track genuine flag evaluations').check()
    await page.getByRole('button', { name: 'Initialize provider' }).click()
    await expect(page.locator('#status')).toContainText('Initialization completed')
    await page.getByLabel('Flag key').fill('boolean-flag')
    await page.getByRole('button', { name: 'Evaluate boolean details' }).click()
    await expect(page.locator('#status')).toContainText('"value": true')
    if (flush === 'close') {
      await page.getByRole('button', { name: 'Flush diagnostics and close provider' }).click()
    } else {
      await page.evaluate(() => {
        // browser-core ignores synthetic events unless explicitly marked as trusted by tests.
        window.dispatchEvent(Object.assign(new Event('beforeunload'), { __ddIsTrusted: true }))
      })
    }
    await expect.poll(() => batches.length).toBe(1)
    expect(batches[0]).toHaveLength(2)
    const diagnostic = batches[0].find((event) => event.type === 'sdk_diagnostic')
    const evaluation = batches[0].find((event) => event.flag)
    expect(diagnostic?.payload?.initialization).toMatchObject({ outcome: 'ready', final: true })
    expect(evaluation?.flag?.key).toBe('boolean-flag')
    expect(evaluation?.evaluation_count).toBe(1)
    expect(evaluation).not.toHaveProperty('type')
  })
}

for (const mode of ['cache-ready', 'cached_fallback'] as const) {
  test(`packaged provider folds ${mode} initialization`, async ({ page }) => {
    const records: any[] = []
    let requests = 0
    await page.route('**/precompute-assignments**', async (route) => {
      requests++
      await route.fulfill({ json: precomputedResponse })
    })
    await page.route('https://browser-intake-datad0g.com/**', async (route) => {
      records.push(
        ...(route.request().postData() ?? '')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      )
      await route.fulfill({ status: 202, body: '' })
    })
    await page.goto('/diagnostics.html')
    await page.getByLabel('Staging client token').fill('test-client-token')
    await page.getByLabel('Application ID').fill('test-app')
    await page.getByRole('button', { name: 'Initialize provider' }).click()
    await expect(page.locator('#status')).toContainText('Initialization completed')
    await page.getByRole('button', { name: 'Flush diagnostics and close provider' }).click()
    await expect.poll(() => records.length).toBe(1)
    records.length = 0
    if (mode === 'cache-ready') await page.getByLabel('Reuse recent cached flags').check()
    else await page.getByLabel('Configuration request').selectOption('failure')
    await page.getByRole('button', { name: 'Initialize provider' }).click()
    await expect(page.locator('#status')).toContainText('Initialization completed')
    await page.getByRole('button', { name: 'Flush diagnostics and close provider' }).click()
    await expect.poll(() => records.length).toBe(mode === 'cache-ready' ? 1 : 2)
    records.forEach(assertDiagnostic)
    expect(requests).toBe(1)
    const final = records[records.length - 1].payload.initialization
    expect(final.outcome).toBe(mode === 'cache-ready' ? 'ready' : 'cached_fallback')
    expect(final.configuration.source).toBe('cache')
    expect(final).not.toHaveProperty('fetch')
    expect(final.milestones).not.toHaveProperty('configuration_received')
    if (mode === 'cache-ready') expect(final.milestones).toHaveProperty('provider_ready')
    else expect(records[0].payload.configuration_load.failure.code).toBe('NETWORK_ERROR')
  })
}

test('disabled initialization deadline permits a 35-second packaged load', async ({ page }) => {
  const records: any[] = []
  await page.clock.install()
  await page.route('**/precompute-assignments**', (route) => route.fulfill({ json: precomputedResponse }))
  await page.route('https://browser-intake-datad0g.com/**', async (route) => {
    records.push(
      ...(route.request().postData() ?? '')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    )
    await route.fulfill({ status: 202, body: '' })
  })
  await page.goto('/diagnostics.html')
  await page.getByLabel('Staging client token').fill('test-client-token')
  await page.getByLabel('Application ID').fill('test-app')
  await page.getByLabel('Initialization timeout (ms)').fill('0')
  await page.getByLabel('Configuration request').selectOption('slow')
  await page.getByRole('button', { name: 'Initialize provider' }).click()
  await page.clock.runFor(30_001)
  await expect(page.locator('#status')).toContainText('Initializing;')
  expect(records).toEqual([])
  await page.clock.runFor(5_000)
  await expect(page.locator('#status')).toContainText('Initialization completed')
  await page.getByRole('button', { name: 'Flush diagnostics and close provider' }).click()
  await expect.poll(() => records.length).toBe(1)
  records.forEach(assertDiagnostic)
  expect(records[0].payload.initialization.timeout_budget).toEqual({ limit_ms: 0, exhausted: false })
})
