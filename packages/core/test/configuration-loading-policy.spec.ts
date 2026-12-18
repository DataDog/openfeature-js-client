import { ConfigurationLoadingPolicy } from '../src/configuration-loading-policy'

describe('ConfigurationLoadingPolicy', () => {
  it('uses FETCH when the policy is built without an argument', () => {
    expect(ConfigurationLoadingPolicy.create()).toBe(ConfigurationLoadingPolicy.DEFAULT)
    expect(ConfigurationLoadingPolicy.create(undefined)).toBe(ConfigurationLoadingPolicy.DEFAULT)
    expect(ConfigurationLoadingPolicy.DEFAULT).toEqual({ clientReadyOn: 'FETCH' })
  })

  it('builds CONFIGURATION without cache eligibility or scheduling options', () => {
    expect(ConfigurationLoadingPolicy.create('CONFIGURATION')).toEqual({ clientReadyOn: 'CONFIGURATION' })
  })

  it('protects shared defaults and factory results from mutation', () => {
    expect(Reflect.set(ConfigurationLoadingPolicy, 'DEFAULT', {})).toBe(false)
    expect(Reflect.set(ConfigurationLoadingPolicy.DEFAULT, 'clientReadyOn', 'CONFIGURATION')).toBe(false)
    const policy = ConfigurationLoadingPolicy.create('CONFIGURATION')
    expect(Reflect.set(policy, 'clientReadyOn', 'FETCH')).toBe(false)
    expect(ConfigurationLoadingPolicy.create().clientReadyOn).toBe('FETCH')
  })
})
