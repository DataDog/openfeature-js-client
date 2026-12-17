/** @jest-environment node */
import { bindConfigurationLoad, createConfigurationLoad } from '../../src/transport/configurationLoad'
import { startFetchMeasurement, withRetry, withTimeout } from '../../src/transport/fetch'

function measurement(fetch: typeof globalThis.fetch) {
  const signal = new AbortController().signal
  const load = createConfigurationLoad('initialization', 'fetch')
  bindConfigurationLoad(signal, load)
  startFetchMeasurement(fetch, signal)
  return { signal, load }
}

describe('fetch wrapper measurements', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('separates headers from the body buffered inside withTimeout', async () => {
    const fetch = withTimeout(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return new Response(
        new ReadableStream({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(new Uint8Array([1]))
              controller.close()
            }, 20)
          },
        })
      )
    }, 100)
    const { signal, load } = measurement(fetch)
    const request = fetch('/flags', { signal })
    await jest.advanceTimersByTimeAsync(30)
    await request
    expect(load.finish('installed')).toMatchObject({
      duration_ms: 30,
      timings: { load_ms: 30 },
      fetch: {
        attempt_count: 1,
        request_timeout_ms: 100,
        request_timeout_exhausted: false,
        time_to_headers_ms: 10,
        body_read_ms: 20,
      },
    })
  })

  it('measures the actual retry wait even when the scheduler wakes late', async () => {
    let now = 0
    jest.spyOn(performance, 'now').mockImplementation(() => now)
    jest.spyOn(Math, 'random').mockReturnValue(0.5)
    const send = jest.fn().mockRejectedValueOnce(new TypeError('network')).mockResolvedValue(new Response(null))
    const fetch = withRetry(withTimeout(send, 0), 1)
    const { signal, load } = measurement(fetch)
    const request = fetch('/flags', { signal })
    await jest.advanceTimersByTimeAsync(0)
    now = 80.25
    await jest.advanceTimersByTimeAsync(50)
    await request
    expect(load.finish('installed')).toMatchObject({
      duration_ms: 80.25,
      timings: { load_ms: 80.25 },
      fetch: { attempt_count: 2, retry_wait_ms: 80.25, request_timeout_ms: 0 },
    })
  })

  it('keeps only final-attempt header/body timings', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0)
    const send = jest
      .fn()
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return new Response(null, { status: 503 })
      })
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return new Response(null)
      })
    const fetch = withRetry(withTimeout(send, 100), 1)
    const { signal, load } = measurement(fetch)
    const request = fetch('/flags', { signal })
    await jest.advanceTimersByTimeAsync(15)
    await request
    const record = load.finish('installed')
    expect(record.fetch).toMatchObject({ attempt_count: 2, time_to_headers_ms: 5, body_read_ms: 0, retry_wait_ms: 0 })
    expect(record.timings.load_ms).toBe(15)
    expect(record.failure).toBeUndefined()
  })

  it.each(['reversed', 'nested_timeout', 'nested_retry'] as const)(
    'omits ambiguous %s wrapper measurements',
    async (kind) => {
      const send = async () => new Response(null)
      const fetch =
        kind === 'reversed'
          ? withTimeout(withRetry(send, 1), 100)
          : kind === 'nested_timeout'
            ? withTimeout(withTimeout(send, 50), 100)
            : withRetry(withRetry(send, 1), 1)
      const { signal, load } = measurement(fetch)
      await fetch('/flags', { signal })
      expect(load.finish('installed').fetch).toBeUndefined()
    }
  )

  it('keeps HTTP status authoritative if a non-success body fails in the timeout wrapper', async () => {
    const fetch = withTimeout(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('broken body'))
            },
          }),
          { status: 503 }
        ),
      100
    )
    const { signal, load } = measurement(fetch)
    await expect(fetch('/flags', { signal })).rejects.toThrow()
    load.fail('NETWORK_ERROR')
    expect(load.finish('failed').failure).toEqual({ code: 'HTTP_ERROR', phase: 'load' })
  })
})
