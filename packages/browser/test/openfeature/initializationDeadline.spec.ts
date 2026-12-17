import { createInitializationDeadline } from '../../src/openfeature/initializationDeadline'

describe('monotonic initialization deadline', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('reschedules an early timer and expires at the monotonic boundary exactly once', async () => {
    let now = 0
    jest.spyOn(performance, 'now').mockImplementation(() => now)
    const expire = jest.fn()
    const deadline = createInitializationDeadline(10, expire)
    deadline.start()
    deadline.enterPhase('load')
    const rejected = expect(deadline.wait(new Promise(() => {}))).rejects.toMatchObject({ name: 'TimeoutError' })
    now = 5
    await jest.advanceTimersByTimeAsync(10)
    expect(expire).not.toHaveBeenCalled()
    now = 9.999
    await jest.advanceTimersByTimeAsync(5)
    expect(expire).not.toHaveBeenCalled()
    now = 10
    await jest.advanceTimersByTimeAsync(1)
    await rejected
    deadline.check()
    deadline.finish()
    expect(expire).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('attributes synchronous deadline crossings to the furthest phase already entered', () => {
    let now = 0
    jest.spyOn(performance, 'now').mockImplementation(() => now)
    const observed: Array<string | undefined> = []
    const deadline = createInitializationDeadline(10, () => observed.push(deadline.phaseReached))
    deadline.start()
    deadline.enterPhase('load')
    deadline.enterPhase('parse')
    now = 12.5
    deadline.enterPhase('install')
    expect(observed).toEqual(['parse'])
    expect(deadline.phaseReached).toBe('install')
    deadline.enterPhase('load')
    expect(deadline.phaseReached).toBe('install')
    deadline.finish()
    expect(deadline.exhausted).toBe(true)
  })

  it('checks synchronous installation at terminal completion without waiting for the timer', () => {
    let now = 0
    jest.spyOn(performance, 'now').mockImplementation(() => now)
    const expired = jest.fn()
    const deadline = createInitializationDeadline(10, expired)
    deadline.start()
    deadline.enterPhase('install')
    now = 10
    deadline.finish()
    expect(expired).toHaveBeenCalledTimes(1)
    expect(deadline.exhausted).toBe(true)
  })

  it.each([0, 10])('cleans up timers on cancellation with budget %s', (limit) => {
    const expired = jest.fn()
    const deadline = createInitializationDeadline(limit, expired)
    deadline.start()
    deadline.enterPhase('load')
    deadline.stop()
    jest.advanceTimersByTime(100_000)
    deadline.check()
    expect(expired).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
  })

  it('chunks budgets beyond the browser timer range without expiring immediately', () => {
    const expired = jest.fn()
    const deadline = createInitializationDeadline(2_147_483_648, expired)
    deadline.start()
    jest.advanceTimersByTime(2_147_483_647)
    expect(expired).not.toHaveBeenCalled()
    deadline.stop()
  })
})
