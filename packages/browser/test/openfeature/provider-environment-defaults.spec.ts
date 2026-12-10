import type { FlagEvaluationEvent } from '@datadog/flagging-core'
import { ErrorCode, OpenFeature, StandardResolutionReasons } from '@openfeature/web-sdk'
import type { FlaggingInitConfiguration } from '../../src/domain/configuration'
import { DatadogProvider } from '../../src/openfeature/provider'
import type { ResponseSigningController } from '../../src/transport/responseSigning/controller'
import { createResponseSigningController } from '../../src/transport/responseSigning/signingController'
import precomputedResponse from '../data/precomputed-v1.json'
import { fakeSigningController } from '../transport/responseSigning/fakeController'

jest.mock('../../src/transport/responseSigning/signingController', () => ({
  ...jest.requireActual('../../src/transport/responseSigning/signingController'),
  createResponseSigningController: jest.fn(),
}))

const START = 1_800_000_000_000
const LIMIT = 60_000
const environment = { id: 'ce1c5206-0000-4000-8000-000000000000', name: 'Staging' }
const environmentMetadata = { __dd_environment_id: environment.id, __dd_environment_name: environment.name }
const context = { targetingKey: 'user-1' }
const domain = 'environment-defaults'

describe('DatadogProvider defaults it builds itself', () => {
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const body = JSON.stringify({
    ...precomputedResponse,
    data: { ...precomputedResponse.data, attributes: { ...precomputedResponse.data.attributes, environment } },
  })
  let originalFetch: typeof globalThis.fetch
  let intake: jest.Mock
  let flags: jest.Mock
  let providers: DatadogProvider[]

  const create = (extra: Partial<FlaggingInitConfiguration> & Record<string, unknown> = {}) => {
    const provider = new DatadogProvider({
      clientToken: 'xxx',
      env: 'test',
      trackExposures: true,
      enableFlagEvaluationTracking: true,
      flagEvaluationTrackingInterval: 1000,
      enableRumFeatureFlagTracking: false,
      flagConfigurationFetch: flags,
      ...extra,
    })
    providers.push(provider)
    return provider
  }
  const resolve = (provider: DatadogProvider) => provider.resolveStringEvaluation('string-flag', 'default', {}, logger)
  const evaluationEvents = (): FlagEvaluationEvent[] =>
    intake.mock.calls
      .filter(([url]) => String(url).includes('/flagevaluation'))
      .flatMap(([, request]) =>
        request.body
          .trim()
          .split('\n')
          .map((line: string) => JSON.parse(line))
      )
  const exposureRequests = () => intake.mock.calls.filter(([url]) => String(url).includes('/exposures'))

  beforeEach(() => {
    jest.useFakeTimers({ now: START })
    originalFetch = globalThis.fetch
    intake = jest.fn().mockResolvedValue({ ok: true, status: 202 })
    globalThis.fetch = intake
    flags = jest.fn().mockImplementation(async () => ({
      ok: true,
      status: 200,
      redirected: false,
      headers: new Headers({ 'content-type': 'application/vnd.api+json' }),
      text: async () => body,
      json: async () => JSON.parse(body),
    }))
    providers = []
  })

  afterEach(async () => {
    await OpenFeature.clearProviders()
    await OpenFeature.clearContext()
    await Promise.all(providers.map((provider) => provider.onClose()))
    globalThis.fetch = originalFetch
    jest.mocked(createResponseSigningController).mockReset()
    jest.useRealTimers()
  })

  describe('past expireAfter', () => {
    it('carries the environment of the retired flags into the evaluation event', async () => {
      await OpenFeature.setProviderAndWait(domain, create({ expireAfter: LIMIT }), context)
      jest.advanceTimersByTime(LIMIT)

      const details = OpenFeature.getClient(domain).getStringDetails('string-flag', 'default')
      expect(details).toMatchObject({
        value: 'default',
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.GENERAL,
        errorMessage: 'The flags are older than expireAfter',
        flagMetadata: environmentMetadata,
      })
      jest.advanceTimersByTime(31_000)

      expect(evaluationEvents()).toEqual([
        expect.objectContaining({ flag: { key: 'string-flag' }, runtime_default_used: true, environment }),
      ])
      expect(exposureRequests()).toHaveLength(0)
    })

    it('does not name the environment of flags retired for another context', async () => {
      const provider = create({ expireAfter: LIMIT })
      await provider.initialize(context)
      jest.advanceTimersByTime(LIMIT)
      flags.mockRejectedValue(new Error('Network error'))

      await expect(provider.onContextChange(context, { targetingKey: 'user-2' })).rejects.toThrow('Network error')

      const details = resolve(provider)
      expect(details).toMatchObject({ value: 'default', errorCode: ErrorCode.GENERAL })
      expect(details.flagMetadata ?? {}).not.toHaveProperty('__dd_environment_id')
    })
  })

  describe('with required response signing', () => {
    let signing: ResponseSigningController
    const now = () => Date.now() / 1000

    beforeEach(() => {
      signing = fakeSigningController('required')
      jest.mocked(createResponseSigningController).mockReturnValue(signing)
      jest.spyOn(signing, 'read').mockImplementation(async (response) => ({
        json: await response.json(),
        proof: { verifiedAt: now(), expiresAt: now() + 60 },
      }))
    })

    it('carries the verified environment on the proof-expiry default and its evaluation event', async () => {
      await OpenFeature.setProviderAndWait(domain, create({ internalResponseSigning: { mode: 'required' } }), context)
      const client = OpenFeature.getClient(domain)
      expect(client.getStringDetails('string-flag', 'default').value).toBe('red')

      jest.setSystemTime(START + 61_000)
      const details = client.getStringDetails('string-flag', 'default')
      expect(details).toMatchObject({
        value: 'default',
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.GENERAL,
        errorMessage: 'The verified flag configuration proof has expired',
        flagMetadata: environmentMetadata,
      })
      jest.advanceTimersByTime(31_000)

      const expiryEvents = evaluationEvents().filter((event) => event.runtime_default_used)
      expect(expiryEvents).toEqual([expect.objectContaining({ flag: { key: 'string-flag' }, environment })])
      expect(exposureRequests()).toHaveLength(1)
    })

    it('does not name the environment past expireAfter when the flags have no proof for the context', async () => {
      const provider = create({ internalResponseSigning: { mode: 'required' }, expireAfter: LIMIT })
      await provider.initialize(context)
      jest.spyOn(signing, 'isVerified').mockReturnValue(false)
      jest.spyOn(signing, 'isExpired').mockReturnValue(false)
      jest.advanceTimersByTime(LIMIT)

      const details = resolve(provider)
      expect(details).toMatchObject({ value: 'default', errorMessage: 'The flags are older than expireAfter' })
      expect(details.flagMetadata ?? {}).not.toHaveProperty('__dd_environment_id')
    })

    it('does not name the environment of flags verified for another context', async () => {
      const provider = create({ internalResponseSigning: { mode: 'required' } })
      await provider.initialize(context)
      flags.mockRejectedValue(new Error('Network error'))

      await expect(provider.onContextChange(context, { targetingKey: 'user-2' })).rejects.toThrow('Network error')
      jest.setSystemTime(START + 61_000)

      const details = resolve(provider)
      expect(details).toMatchObject({ value: 'default', reason: StandardResolutionReasons.ERROR })
      expect(details.flagMetadata ?? {}).not.toHaveProperty('__dd_environment_id')
    })
  })
})
