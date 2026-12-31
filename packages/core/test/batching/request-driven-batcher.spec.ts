import { ExposureBatcher } from '../../src/batching/exposure-batcher'
import {
  type BatchChannel,
  type BatcherOptions,
  type EventBatcher,
  flushAll,
  RequestDrivenBatcher,
} from '../../src/batching/request-driven-batcher'

const DEFAULTS = { maxPending: 5, maxBatchSize: 2, flushAtSize: 3, flushAtAgeMs: 1000 }

function createBatcher(
  options: Partial<BatcherOptions<string>> = {},
  channel: BatchChannel<string, string> = { toEvent: (entry) => entry }
) {
  let time = 0
  const sent: string[][] = []
  const send = jest.fn((events: string[]) => {
    sent.push(events)
  })
  const batcher = new RequestDrivenBatcher(channel, { send, now: () => time, ...options }, DEFAULTS)
  return {
    batcher,
    sent,
    send,
    advance: (ms: number) => {
      time += ms
    },
    add: (...keys: string[]) => keys.map((key) => batcher.upsert(key, () => key)),
  }
}

describe('RequestDrivenBatcher', () => {
  it('drops the newest entry when the buffer is full and counts it', () => {
    const { batcher, add } = createBatcher()

    expect(add('a', 'b', 'c', 'd', 'e', 'f')).toEqual(['queued', 'queued', 'queued', 'queued', 'queued', 'dropped'])
    expect(batcher.stats()).toMatchObject({ pending: 5, queued: 5, dropped: 1 })
  })

  it('merges into a pending entry, also when the buffer is full', () => {
    const { batcher, add } = createBatcher()
    add('a', 'b', 'c', 'd', 'e')
    const merge = jest.fn()

    expect(batcher.upsert('a', () => 'unused', merge)).toBe('merged')
    expect(merge).toHaveBeenCalledWith('a')
    expect(batcher.stats()).toMatchObject({ pending: 5, merged: 1, dropped: 0 })
  })

  it('is due at flushAtSize entries', () => {
    const { batcher, add } = createBatcher()
    add('a', 'b')
    expect(batcher.isDue()).toBe(false)
    add('c')
    expect(batcher.isDue()).toBe(true)
  })

  it('is due when the oldest entry reaches flushAtAgeMs', () => {
    const { batcher, add, advance } = createBatcher()
    expect(batcher.isDue()).toBe(false)
    add('a')
    advance(999)
    expect(batcher.isDue()).toBe(false)
    advance(1)
    expect(batcher.isDue()).toBe(true)
  })

  it('sends one batch of at most maxBatchSize, oldest first, by default', async () => {
    const { batcher, sent, add } = createBatcher()
    add('a', 'b', 'c')

    const report = await batcher.flush()

    expect(sent).toEqual([['a', 'b']])
    expect(report).toEqual({ sends: 1, events: 2, remaining: 1, failedSends: 0, failedEvents: 0 })
    expect(batcher.pending).toBe(1)
  })

  it('starts up to maxSends sends and keeps the rest in order', async () => {
    const { batcher, sent, add } = createBatcher()
    add('a', 'b', 'c', 'd', 'e')

    await batcher.flush({ maxSends: 2 })
    await batcher.flush({ maxSends: 2 })

    expect(sent).toEqual([['a', 'b'], ['c', 'd'], ['e']])
  })

  it('starts no send for maxSends 0 or a negative value', async () => {
    const { batcher, send, add } = createBatcher()
    add('a')

    expect(await batcher.flush({ maxSends: 0 })).toMatchObject({ sends: 0, remaining: 1 })
    expect(await batcher.flush({ maxSends: -1 })).toMatchObject({ sends: 0, remaining: 1 })
    expect(send).not.toHaveBeenCalled()
  })

  it('starts the sends before flush returns and never sends an entry twice', () => {
    const { batcher, sent, add } = createBatcher()
    add('a', 'b')

    void batcher.flush()
    void batcher.flush()

    expect(sent).toEqual([['a', 'b']])
  })

  it('sends nothing with onlyIfDue when no threshold is passed', async () => {
    const { batcher, send, add, advance } = createBatcher()
    add('a')

    expect((await batcher.flush({ onlyIfDue: true })).sends).toBe(0)
    advance(1000)
    expect((await batcher.flush({ onlyIfDue: true })).sends).toBe(1)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each([
    [
      'throws',
      () => {
        throw new Error('down')
      },
    ],
    ['rejects', () => Promise.reject(new Error('down'))],
  ])('counts a send that %s, calls onSendError and the channel, and resolves', async (_name, send) => {
    const onSendError = jest.fn()
    const onSendFailed = jest.fn()
    const { batcher, add } = createBatcher({ send, onSendError }, { toEvent: (entry) => entry, onSendFailed })
    add('a', 'b')

    const report = await batcher.flush()

    expect(report).toMatchObject({ sends: 1, events: 2, failedSends: 1, failedEvents: 2 })
    expect(onSendError).toHaveBeenCalledWith(expect.any(Error), ['a', 'b'])
    expect(onSendFailed).toHaveBeenCalledWith(['a', 'b'])
    expect(batcher.stats()).toMatchObject({ sends: 1, sentEvents: 2, failedSends: 1, failedEvents: 2 })
  })

  it('accepts a send that resolves or returns nothing', async () => {
    const resolving = createBatcher({ send: () => Promise.resolve('ok') })
    const voidSend = createBatcher({ send: () => undefined })
    resolving.add('a')
    voidSend.add('a')

    expect((await resolving.batcher.flush()).failedSends).toBe(0)
    expect((await voidSend.batcher.flush()).failedSends).toBe(0)
  })

  it('contains an onSendError and a channel that throw', async () => {
    const { batcher, add } = createBatcher(
      {
        send: () => Promise.reject(new Error('down')),
        onSendError: () => {
          throw new Error('handler')
        },
      },
      {
        toEvent: (entry) => entry,
        onSendFailed: () => {
          throw new Error('channel')
        },
      }
    )
    add('a')

    await expect(batcher.flush()).resolves.toMatchObject({ failedSends: 1 })
  })

  it('counts an entry whose event cannot be built as invalid and sends the others', async () => {
    const { batcher, sent, add } = createBatcher(
      {},
      {
        toEvent: (entry) => {
          if (entry === 'bad') throw new Error('bad')
          return entry
        },
      }
    )
    add('bad', 'good')

    await batcher.flush()

    expect(sent).toEqual([['good']])
    expect(batcher.stats().invalid).toBe(1)
  })

  it.each([
    ['send', { send: undefined }],
    ['maxPending', { maxPending: 0 }],
    ['maxBatchSize', { maxBatchSize: 1.5 }],
    ['flushAtAgeMs', { flushAtAgeMs: -1 }],
    ['onSendError', { onSendError: 'no' }],
  ])('throws TypeError for an invalid %s option', (_name, options) => {
    expect(() => createBatcher(options as never)).toThrow(TypeError)
  })

  it('schedules no timer', () => {
    jest.useFakeTimers()
    try {
      const { batcher, add, advance } = createBatcher()
      add('a', 'b', 'c')
      advance(5000)
      batcher.isDue()
      void batcher.flush({ maxSends: 5 })
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe('flushAll', () => {
  function exposureBatcher(count: number) {
    const sent: unknown[][] = []
    const batcher = new ExposureBatcher({
      send: (events) => {
        sent.push(events)
      },
      maxBatchSize: 1,
      deduplicationSize: 0,
    })
    for (let index = 0; index < count; index++) {
      batcher.add({ targetingKey: `subject-${index}` }, [
        { exposures: [{ flagKey: 'flag', variant: 'on', flagMetadata: { doLog: true, allocationKey: 'a' } }] },
      ])
    }
    return { batcher, sent }
  }

  it('spends the budget in array order and passes the unused budget to the next batcher', async () => {
    const first = exposureBatcher(1)
    const second = exposureBatcher(5)

    const report = await flushAll([first.batcher, second.batcher], { maxSends: 4 })

    expect(first.sent).toHaveLength(1)
    expect(second.sent).toHaveLength(3)
    expect(report).toMatchObject({ sends: 4, events: 4, remaining: 2 })
  })

  it('starts one send by default', async () => {
    const first = exposureBatcher(2)
    const second = exposureBatcher(2)

    expect((await flushAll([first.batcher, second.batcher])).sends).toBe(1)
    expect(second.sent).toHaveLength(0)
  })

  it('ignores objects that are not batchers of this package', async () => {
    const foreign = { pending: 1 } as unknown as EventBatcher

    await expect(flushAll([foreign], { maxSends: 2 })).resolves.toMatchObject({ sends: 0 })
  })
})
