import type { EvaluationContext, EvaluationDetails, FlagValue } from '@openfeature/core'
import { FlagEvaluationBatcher, type FlagEvaluationBatcherOptions } from '../../src/batching/flag-evaluation-batcher'
import * as privacy from '../../src/configuration/evaluation-privacy'
import { FlagEvaluationAggregator } from '../../src/configuration/flagEvaluationAggregator'
import type { FlagEvaluationEvent } from '../../src/configuration/flagEvaluationEvent.types'
import { evaluateFlags, type UniversalFlagConfigurationV1 } from '../../src/evaluation'

function details(flagKey: string, overrides: Partial<EvaluationDetails<FlagValue>> = {}): EvaluationDetails<FlagValue> {
  return {
    flagKey,
    value: true,
    variant: 'on',
    reason: 'STATIC',
    flagMetadata: { allocationKey: 'allocation', __dd_eval_timestamp_ms: 1000 },
    ...overrides,
  }
}

function createBatcher(options: Partial<FlagEvaluationBatcherOptions> = {}) {
  const sent: FlagEvaluationEvent[][] = []
  const batcher = new FlagEvaluationBatcher({
    send: (events) => {
      sent.push(events)
    },
    ...options,
  })
  const flushed = async () => {
    await batcher.flush({ maxSends: 10 })
    return sent.flat()
  }
  return { batcher, flushed }
}

describe('FlagEvaluationBatcher', () => {
  it('merges repeats into one bucket and counts them', async () => {
    const { batcher, flushed } = createBatcher()

    batcher.add({ targetingKey: 'subject' }, [details('flag'), details('flag')])
    batcher.add({ targetingKey: 'subject' }, [
      details('flag', { flagMetadata: { allocationKey: 'allocation', __dd_eval_timestamp_ms: 2000 } }),
    ])

    const events = await flushed()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ evaluation_count: 3, first_evaluation: 1000, last_evaluation: 2000 })
    expect(batcher.stats()).toMatchObject({ queued: 1, merged: 2 })
  })

  it('keeps the hashed targeting key in the bucket, as the other SDKs do', async () => {
    const { batcher, flushed } = createBatcher()

    batcher.add({ targetingKey: 'one' }, [details('flag')])
    batcher.add({ targetingKey: 'two' }, [details('flag')])

    const events = await flushed()
    expect(events).toHaveLength(2)
    expect(events[0].targeting_key).toMatch(/^sha256_/)
  })

  it('counts prerequisites before the root', async () => {
    const { batcher, flushed } = createBatcher()

    batcher.add({ targetingKey: 'subject' }, [
      {
        ...details('root'),
        dependencyEvaluations: [
          { flagKey: 'prerequisite', details: { variant: 'on', reason: 'STATIC', flagMetadata: {} } },
          { flagKey: 'missing', details: { reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' as never } },
        ],
      },
    ])

    expect((await flushed()).map((event) => [event.flag.key, event.error?.message])).toEqual([
      ['prerequisite', undefined],
      ['missing', 'FLAG_NOT_FOUND'],
      ['root', undefined],
    ])
  })

  it('drops a new bucket when the buffer is full but still merges into a pending bucket', () => {
    const { batcher } = createBatcher({ maxPending: 1 })

    batcher.add({ targetingKey: 'subject' }, [details('first'), details('second'), details('first')])

    expect(batcher.stats()).toMatchObject({ pending: 1, queued: 1, merged: 1, dropped: 1 })
  })

  it('keeps full-data and protected evaluations in separate buckets', async () => {
    const { batcher, flushed } = createBatcher()
    const full = details('flag', { flagMetadata: { __dd_observe_full_evaluation_data: true } })

    batcher.add({ targetingKey: 'subject', plan: 'pro' }, [details('flag'), full])

    const events = await flushed()
    expect(events.map((event) => [event.targeting_key, event.context])).toEqual([
      [expect.stringMatching(/^sha256_/), undefined],
      ['subject', { evaluation: { plan: 'pro' } }],
    ])
  })

  it('captures the context once per add and consent mode', () => {
    const { batcher } = createBatcher()
    const capture = jest.spyOn(privacy, 'captureEvaluationContext')

    batcher.add({ targetingKey: 'subject' }, [details('a'), details('b'), details('c')])

    expect(capture).toHaveBeenCalledTimes(1)
    capture.mockRestore()
  })

  it('removes the assignment token from full-data context', async () => {
    const { batcher, flushed } = createBatcher()

    batcher.add({ targetingKey: 'subject', dd_assignment_token: 'secret', plan: 'pro' }, [
      details('flag', { flagMetadata: { __dd_observe_full_evaluation_data: true } }),
    ])

    expect((await flushed())[0].context).toEqual({ evaluation: { plan: 'pro' } })
  })

  it('never throws for invalid input', () => {
    const { batcher } = createBatcher()
    function* broken() {
      yield details('flag')
      throw new Error('broken')
    }

    expect(() => batcher.add(null as never, [details('flag')])).not.toThrow()
    expect(() => batcher.add({ targetingKey: 'subject' }, broken())).not.toThrow()
    expect(batcher.stats()).toMatchObject({ pending: 1, invalid: 2 })
  })

  it('gives the same events as FlagEvaluationAggregator for the same input', async () => {
    const input: Array<[EvaluationContext, EvaluationDetails<FlagValue>]> = [
      [{ targetingKey: 'a', plan: 'pro' }, details('flag')],
      [{ targetingKey: 'a', plan: 'free' }, details('flag')],
      [{ targetingKey: 'b' }, details('flag', { variant: 'off' })],
      [{ targetingKey: 'b' }, details('other', { reason: 'ERROR', errorCode: 'GENERAL' as never, variant: undefined })],
      [
        { targetingKey: 'c', plan: 'pro' },
        details('flag', {
          flagMetadata: {
            __dd_observe_full_evaluation_data: true,
            __dd_environment_name: 'prod',
            __dd_environment_id: 'env',
            __dd_eval_timestamp_ms: 3000,
          },
        }),
      ],
      [{}, details('flag')],
    ]
    const aggregated: FlagEvaluationEvent[] = []
    const aggregator = new FlagEvaluationAggregator(10_000, (events) => aggregated.push(...events))
    const { batcher, flushed } = createBatcher()

    for (const [context, evaluation] of input) {
      aggregator.addEvaluation(context, evaluation)
      batcher.add(context, [evaluation])
    }
    aggregator.flush()

    const withoutTimestamp = (events: FlagEvaluationEvent[]) => events.map(({ timestamp: _t, ...event }) => event)
    expect(withoutTimestamp(await flushed())).toEqual(withoutTimestamp(aggregated))
  })

  it('counts the results of evaluateFlags with their prerequisites', async () => {
    const config = {
      createdAt: '2026-12-31T00:00:00Z',
      format: 'SERVER',
      environment: { name: 'test' },
      flags: {
        root: {
          key: 'root',
          enabled: true,
          variationType: 'BOOLEAN',
          variations: { on: { key: 'on', value: true } },
          allocations: [
            {
              key: 'targeted',
              doLog: true,
              rules: [{ conditions: [{ flagEvaluation: { key: 'absent' }, operator: 'ONE_OF', value: ['on'] }] }],
              splits: [{ variationKey: 'on', shards: [] }],
            },
          ],
        },
      },
    } as UniversalFlagConfigurationV1
    const { batcher, flushed } = createBatcher()
    const context = { targetingKey: 'subject' }

    batcher.add(context, evaluateFlags(config, context, { flagKeys: ['root'] }))

    expect(
      (await flushed()).map((event) => [event.flag.key, event.error?.message, event.runtime_default_used])
    ).toEqual([
      ['absent', 'FLAG_NOT_FOUND', true],
      ['root', 'GENERAL', true],
    ])
  })
})
