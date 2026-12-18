import { display } from '@datadog/browser-core'
import {
  DEFAULT_INITIAL_FETCH_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  resetProgressiveLoadingWarnings,
  resolveProgressiveLoading,
} from '../../src/domain/progressive-options'

describe('resolveProgressiveLoading', () => {
  let warn: jest.SpyInstance
  let error: jest.SpyInstance
  const resolve = (options: Parameters<typeof resolveProgressiveLoading>[0], signing = false) =>
    resolveProgressiveLoading(options, signing)
  const startup = (startupOptions = {}) => ({
    startupOptions: { initialFlags: { keyPatterns: ['early-*'] }, ...startupOptions },
  })
  const warnings = () => warn.mock.calls.map(([message]) => String(message))

  beforeEach(() => {
    resetProgressiveLoadingWarnings()
    warn = jest.spyOn(display, 'warn').mockImplementation(() => undefined)
    error = jest.spyOn(display, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('is off without startupOptions.initialFlags', () => {
    expect(resolve({})).toBeUndefined()
    expect(resolve({ startupOptions: {} })).toBeUndefined()
    expect(resolve({ startupOptions: { providerReadyWhen: 'initialFlagsLoaded' } })).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  it('does not read the flat options of the earlier shape', () => {
    expect(
      resolve({ initialFlags: { keyPatterns: ['early-*'] }, providerReadyWhen: 'initialFlagsLoaded' } as never)
    ).toBe(undefined)
  })

  it('uses the defaults', () => {
    expect(resolve(startup())).toEqual({
      keyPatterns: ['early-*'],
      readyWhen: 'allFlagsLoaded',
      initialFetchTimeoutMs: DEFAULT_INITIAL_FETCH_TIMEOUT_MS,
      streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    })
    expect([DEFAULT_INITIAL_FETCH_TIMEOUT_MS, DEFAULT_STREAM_IDLE_TIMEOUT_MS]).toEqual([1000, 10000])
  })

  it('accepts the documented values', () => {
    expect(
      resolve({
        ...startup({ providerReadyWhen: 'initialFlagsLoaded', streamIdleTimeoutMs: 1 }),
        initialFetchTimeoutMs: 0,
      })
    ).toEqual(
      expect.objectContaining({ readyWhen: 'initialFlagsLoaded', streamIdleTimeoutMs: 1, initialFetchTimeoutMs: 0 })
    )
    expect(resolve({ ...startup({ streamIdleTimeoutMs: 2147483647 }), initialFetchTimeoutMs: 2147483647 })).toEqual(
      expect.objectContaining({ streamIdleTimeoutMs: 2147483647, initialFetchTimeoutMs: 2147483647 })
    )
    expect(warn).not.toHaveBeenCalled()
  })

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, '5' as never])(
    'warns and uses the default initialFetchTimeoutMs for %p',
    (value) => {
      expect(resolve({ ...startup(), initialFetchTimeoutMs: value })?.initialFetchTimeoutMs).toBe(1000)
      expect(warnings()).toEqual([expect.stringContaining('initialFetchTimeoutMs')])
    }
  )

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, '5' as never])(
    'warns and uses the default streamIdleTimeoutMs for %p',
    (value) => {
      expect(resolve(startup({ streamIdleTimeoutMs: value }))?.streamIdleTimeoutMs).toBe(10000)
      expect(warnings()).toEqual([expect.stringContaining('streamIdleTimeoutMs')])
    }
  )

  it('warns about an unknown providerReadyWhen and uses allFlagsLoaded', () => {
    expect(resolve(startup({ providerReadyWhen: 'immediately' }))?.readyWhen).toBe('allFlagsLoaded')
    expect(warnings()).toEqual([expect.stringContaining('providerReadyWhen')])
  })

  it('logs the reason once when the key patterns are dropped, and loads everything', () => {
    const tooMany = Array.from({ length: 40 }, (_, index) => `flag-${index}-*`)
    expect(resolve({ startupOptions: { initialFlags: { keyPatterns: tooMany } } })).toBeUndefined()
    expect(error).toHaveBeenCalledTimes(1)
    expect(String(error.mock.calls[0][0])).toContain('initialFlags was not sent (too_many_values')
  })

  it('warns once per page load that tags are ignored', () => {
    const tagged = startup({ initialFlags: { keyPatterns: ['early-*'], tags: ['checkout'] } })
    resolve(tagged)
    resolve(tagged)
    expect(warnings().filter((message) => message.includes('initialFlags.tags'))).toHaveLength(1)
  })

  it('is off with a logged note when response signing is on, and does not warn about tags', () => {
    const tagged = startup({ initialFlags: { keyPatterns: ['early-*'], tags: ['checkout'] } })
    expect(resolve(tagged, true)).toBeUndefined()
    expect(warnings()).toEqual([expect.stringContaining('experimentalResponseSigning')])
    expect(resolve(startup(), true)).toBeUndefined()
  })
})
