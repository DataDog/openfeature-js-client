import { display, INTAKE_SITE_STAGING } from '@datadog/browser-core'
import { ClientReadyPolicy as CoreClientReadyPolicy } from '@datadog/flagging-core'
import { ProviderStatus } from '@openfeature/web-sdk'
import { ClientReadyPolicy, configurationFromString, DatadogProvider, type FlaggingInitConfiguration } from '../../src'
import precomputedResponse from '../data/precomputed-v1.json'

/** This suite covers plumbing only; policy enforcement is a subsequent change. */
describe('DatadogProvider clientReadyPolicy plumbing', () => {
  const options: FlaggingInitConfiguration = {
    clientToken: 'test-token',
    site: INTAKE_SITE_STAGING,
    trackExposures: false,
    enableFlagEvaluationTracking: false,
    enableRumFeatureFlagTracking: false,
  }
  let providers: DatadogProvider[]

  const create = (extra: Partial<FlaggingInitConfiguration> = {}) => {
    const provider = new DatadogProvider({ ...options, ...extra })
    providers.push(provider)
    return provider
  }

  beforeEach(() => {
    providers = []
  })

  afterEach(async () => {
    await Promise.all(providers.map((provider) => provider.onClose()))
    jest.restoreAllMocks()
  })

  it('uses the shared DEFAULT when the constructor option is omitted', () => {
    const provider = create()

    expect(ClientReadyPolicy).toBe(CoreClientReadyPolicy)
    expect(provider['configuration']?.clientReadyPolicy).toBe(ClientReadyPolicy.DEFAULT)
    expect(ClientReadyPolicy.DEFAULT).toEqual({
      readiness: { type: 'ON_FETCH' },
    })
  })

  it('protects the shared default from mutation across providers', () => {
    expect(Reflect.set(ClientReadyPolicy, 'DEFAULT', {})).toBe(false)
    expect(Reflect.set(ClientReadyPolicy.DEFAULT, 'readiness', { type: 'IMMEDIATE' })).toBe(false)
    expect(Reflect.set(ClientReadyPolicy.DEFAULT.readiness, 'type', 'IMMEDIATE')).toBe(false)
    expect(create()['configuration']?.clientReadyPolicy).toBe(ClientReadyPolicy.DEFAULT)
  })

  const policies: ClientReadyPolicy[] = [
    { readiness: { type: 'IMMEDIATE' } },
    { readiness: { type: 'ON_FETCH' } },
    {
      readiness: { type: 'ON_CONFIGURATION', cacheAcceptance: 'BEFORE_CONTEXT' },
    },
    {
      readiness: { type: 'ON_CONFIGURATION', cacheAcceptance: 'FULL_MATCH' },
    },
    {
      readiness: { type: 'ON_CONFIGURATION', cacheAcceptance: 'TARGETING_KEY_MATCH' },
    },
  ]

  it.each(policies)('carries %j from the constructor to configuration management', (clientReadyPolicy) => {
    const provider = create({ clientReadyPolicy })

    expect(provider['configuration']?.clientReadyPolicy).toEqual(clientReadyPolicy)
  })

  const policyArguments: Array<[Parameters<typeof ClientReadyPolicy.create>, ClientReadyPolicy]> = [
    [[], ClientReadyPolicy.DEFAULT],
    [['IMMEDIATE'], { readiness: { type: 'IMMEDIATE' } }],
    [['ON_CONFIGURATION'], { readiness: { type: 'ON_CONFIGURATION', cacheAcceptance: 'FULL_MATCH' } }],
    [
      ['ON_CONFIGURATION', 'TARGETING_KEY_MATCH'],
      { readiness: { type: 'ON_CONFIGURATION', cacheAcceptance: 'TARGETING_KEY_MATCH' } },
    ],
    [
      ['ON_CONFIGURATION', 'BEFORE_CONTEXT'],
      {
        readiness: { type: 'ON_CONFIGURATION', cacheAcceptance: 'BEFORE_CONTEXT' },
      },
    ],
  ]

  it.each(policyArguments)('applies defaults when building a policy from %j', (args, expected) => {
    const policy = ClientReadyPolicy.create(...args)
    expect(policy).toEqual(expected)
    expect(create({ clientReadyPolicy: policy })['configuration']?.clientReadyPolicy).toBe(policy)
  })

  it('uses DEFAULT when creating a policy without arguments', () => {
    expect(ClientReadyPolicy.create()).toBe(ClientReadyPolicy.DEFAULT)
  })

  it('retains the existing startup wait and fallback behaviour while enforcement is pending', async () => {
    jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    const context = { targetingKey: 'user-1', plan: 'pro' }
    let rejectFetch!: (reason: Error) => void
    let notifyFetchStarted!: () => void
    const fetchStarted = new Promise<void>((resolve) => (notifyFetchStarted = resolve))
    const flagConfigurationFetch = jest.fn(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject
          notifyFetchStarted()
        })
    )
    const provider = create({
      clientReadyPolicy: { readiness: { type: 'IMMEDIATE' } },
      flagConfigurationFetch,
      initialFlagsConfiguration: configurationFromString(
        JSON.stringify({
          version: 1,
          precomputed: { response: JSON.stringify(precomputedResponse), context },
        })
      ),
    })
    let completed = false
    const initialization = provider.initialize(context).then(() => {
      completed = true
    })
    await fetchStarted

    expect(completed).toBe(false)
    expect(provider.status).toBe(ProviderStatus.NOT_READY)
    rejectFetch(new TypeError('Failed to fetch'))
    await initialization

    expect(provider.status).toBe(ProviderStatus.STALE)
    expect(provider['evaluationContext']).toEqual(context)
  })
})
