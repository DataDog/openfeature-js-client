import type { EvaluationContext, FlagMetadata } from '@openfeature/core'
import { ExposureBatcher, type ExposureBatcherOptions } from '../../src/batching/exposure-batcher'
import type { ExposureEventWithTimestamp } from '../../src/configuration/exposureEvent.types'
import { type ExposureCandidate, evaluateFlags, type UniversalFlagConfigurationV1 } from '../../src/evaluation'

function candidate(
  flagKey: string,
  { variant = 'on', allocationKey = 'allocation', serialId = 1, ...metadata }: Record<string, unknown> = {}
): { exposures: ExposureCandidate[] } {
  const flagMetadata: FlagMetadata = {
    doLog: true,
    allocationKey: allocationKey as string,
    __dd_split_serial_id: serialId as number,
    ...(metadata as FlagMetadata),
  }
  return { exposures: [{ flagKey, variant: variant as string, flagMetadata }] }
}

function createBatcher(options: Partial<ExposureBatcherOptions> = {}) {
  let time = 1000
  const sent: ExposureEventWithTimestamp[][] = []
  const batcher = new ExposureBatcher({
    send: (events) => {
      sent.push(events)
    },
    now: () => time,
    ...options,
  })
  const flushed = async () => {
    await batcher.flush({ maxSends: 10 })
    return sent.flat()
  }
  return { batcher, sent, flushed, advance: (ms: number) => (time += ms) }
}

describe('ExposureBatcher', () => {
  it('queues an exposure event with features and the time of add', async () => {
    const { batcher, flushed } = createBatcher()

    batcher.add({ targetingKey: 'subject', country: 'FR' }, [
      candidate('flag', { '__dd_exposure_feature.team': 'growth' }),
    ])

    expect(await flushed()).toEqual([
      {
        allocation: { key: 'allocation' },
        flag: { key: 'flag' },
        variant: { key: 'on' },
        serial_id: 1,
        subject: { id: 'subject', attributes: { country: 'FR' } },
        features: { team: 'growth' },
        timestamp: 1000,
      },
    ])
  })

  it('skips a candidate that createExposureEvent rejects', () => {
    const { batcher } = createBatcher()

    batcher.add({ targetingKey: 'subject' }, [candidate('quiet', { doLog: false }), candidate('none', { variant: '' })])

    expect(batcher.pending).toBe(0)
  })

  describe('deduplication', () => {
    it('skips the same assignment for the same flag and targeting key', () => {
      const { batcher } = createBatcher()

      batcher.add({ targetingKey: 'subject' }, [candidate('flag')])
      batcher.add({ targetingKey: 'subject' }, [candidate('flag')])

      expect(batcher.stats()).toMatchObject({ pending: 1, queued: 1, deduplicated: 1 })
    })

    it('skips a repeat whose attributes changed, as the other Datadog SDKs do', () => {
      const { batcher } = createBatcher()

      batcher.add({ targetingKey: 'subject', path: '/a' }, [candidate('flag')])
      batcher.add({ targetingKey: 'subject', path: '/b' }, [candidate('flag')])

      expect(batcher.stats()).toMatchObject({ pending: 1, deduplicated: 1 })
    })

    it.each([
      ['allocation', { allocationKey: 'other' }],
      ['variant', { variant: 'off' }],
      ['serial id', { serialId: 2 }],
    ])('queues again when the %s changes', (_name, change) => {
      const { batcher } = createBatcher()

      batcher.add({ targetingKey: 'subject' }, [candidate('flag')])
      batcher.add({ targetingKey: 'subject' }, [candidate('flag', change)])
      batcher.add({ targetingKey: 'subject' }, [candidate('flag')])

      expect(batcher.stats()).toMatchObject({ pending: 3, deduplicated: 0 })
    })

    it('queues for another targeting key or another flag', () => {
      const { batcher } = createBatcher()

      batcher.add({ targetingKey: 'one' }, [candidate('flag')])
      batcher.add({ targetingKey: 'two' }, [candidate('flag')])
      batcher.add({ targetingKey: 'one' }, [candidate('other')])

      expect(batcher.pending).toBe(3)
    })

    it('forgets the least recently used pair at deduplicationSize', () => {
      const { batcher } = createBatcher({ deduplicationSize: 2 })

      batcher.add({ targetingKey: 'a' }, [candidate('flag')])
      batcher.add({ targetingKey: 'b' }, [candidate('flag')])
      batcher.add({ targetingKey: 'a' }, [candidate('flag')]) // hit: a is now the most recent
      batcher.add({ targetingKey: 'c' }, [candidate('flag')]) // evicts b
      batcher.add({ targetingKey: 'a' }, [candidate('flag')])
      batcher.add({ targetingKey: 'b' }, [candidate('flag')])

      expect(batcher.stats()).toMatchObject({ queued: 4, deduplicated: 2 })
    })

    it('turns off with deduplicationSize 0', () => {
      const { batcher } = createBatcher({ deduplicationSize: 0 })

      batcher.add({ targetingKey: 'subject' }, [candidate('flag'), candidate('flag')])

      expect(batcher.pending).toBe(2)
    })

    it('does not remember an exposure that a full buffer dropped', async () => {
      const { batcher } = createBatcher({ maxPending: 1 })

      batcher.add({ targetingKey: 'subject' }, [candidate('first'), candidate('second')])
      await batcher.flush()
      batcher.add({ targetingKey: 'subject' }, [candidate('second')])

      expect(batcher.stats()).toMatchObject({ dropped: 1, queued: 2, deduplicated: 0 })
    })

    it('forgets the exposures of a failed send, so that the next request queues them again', async () => {
      const { batcher } = createBatcher({ send: () => Promise.reject(new Error('down')) })

      batcher.add({ targetingKey: 'subject' }, [candidate('flag')])
      await batcher.flush()
      batcher.add({ targetingKey: 'subject' }, [candidate('flag')])

      expect(batcher.stats()).toMatchObject({ queued: 2, deduplicated: 0, failedSends: 1 })
    })

    it('keeps a newer assignment that a failed send did not carry', async () => {
      let reject: (error: Error) => void = () => {}
      const { batcher } = createBatcher({ send: () => new Promise((_resolve, fail) => (reject = fail)) })

      batcher.add({ targetingKey: 'subject' }, [candidate('flag')])
      const flushing = batcher.flush()
      batcher.add({ targetingKey: 'subject' }, [candidate('flag', { variant: 'off' })])
      reject(new Error('down'))
      await flushing
      batcher.add({ targetingKey: 'subject' }, [candidate('flag', { variant: 'off' })])

      expect(batcher.stats()).toMatchObject({ queued: 2, deduplicated: 1 })
    })
  })

  describe('context capture', () => {
    it('removes the assignment token without reading it', async () => {
      const { batcher, flushed } = createBatcher()
      const context: EvaluationContext = { targetingKey: 'subject', plan: 'pro' }
      Object.defineProperty(context, 'dd_assignment_token', {
        enumerable: true,
        get: () => {
          throw new Error('read')
        },
      })

      batcher.add(context, [candidate('flag')])

      expect((await flushed())[0].subject).toEqual({ id: 'subject', attributes: { plan: 'pro' } })
    })

    it('is not affected by changes to the context after add', async () => {
      const { batcher, flushed } = createBatcher()
      const context: EvaluationContext = { targetingKey: 'subject', nested: { plan: 'pro' } }

      batcher.add(context, [candidate('flag')])
      ;(context.nested as { plan: string }).plan = 'free'

      expect((await flushed())[0].subject.attributes).toEqual({ nested: { plan: 'pro' } })
    })

    it('counts a context that does not serialize as invalid and does not throw', () => {
      const { batcher } = createBatcher()
      const cyclic: Record<string, unknown> = { targetingKey: 'subject' }
      cyclic.self = cyclic

      expect(() => batcher.add(cyclic as EvaluationContext, [candidate('flag')])).not.toThrow()
      expect(() => batcher.add(null as never, [candidate('flag')])).not.toThrow()
      expect(batcher.stats()).toMatchObject({ pending: 0, invalid: 2 })
    })

    it('counts results that throw as invalid and keeps the exposures before them', () => {
      const { batcher } = createBatcher()
      function* results() {
        yield candidate('flag')
        throw new Error('broken')
      }

      expect(() => batcher.add({ targetingKey: 'subject' }, results())).not.toThrow()
      expect(batcher.stats()).toMatchObject({ pending: 1, invalid: 1 })
    })
  })

  it('throws TypeError for an invalid deduplicationSize', () => {
    expect(() => createBatcher({ deduplicationSize: -1 })).toThrow(TypeError)
  })

  it('queues the prerequisite and root exposures of evaluateFlags results', async () => {
    const config: UniversalFlagConfigurationV1 = {
      createdAt: '2026-12-31T00:00:00Z',
      format: 'SERVER',
      environment: { name: 'test' },
      flags: {
        prerequisite: {
          key: 'prerequisite',
          enabled: true,
          variationType: 'BOOLEAN',
          variations: { on: { key: 'on', value: true } },
          allocations: [{ key: 'static', doLog: true, rules: [], splits: [{ variationKey: 'on', shards: [] }] }],
        },
        root: {
          key: 'root',
          enabled: true,
          variationType: 'BOOLEAN',
          variations: { on: { key: 'on', value: true } },
          allocations: [
            {
              key: 'targeted',
              doLog: true,
              rules: [{ conditions: [{ flagEvaluation: { key: 'prerequisite' }, operator: 'ONE_OF', value: ['on'] }] }],
              splits: [{ variationKey: 'on', shards: [] }],
            },
          ],
        },
      },
    } as UniversalFlagConfigurationV1
    const { batcher, flushed } = createBatcher()
    const context = { targetingKey: 'subject' }

    batcher.add(context, evaluateFlags(config, context, { flagKeys: ['root'] }))

    expect((await flushed()).map(({ flag, allocation }) => [flag.key, allocation.key])).toEqual([
      ['prerequisite', 'static'],
      ['root', 'targeted'],
    ])
  })
})
