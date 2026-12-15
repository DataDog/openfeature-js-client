import { type AllFlagsLoadedOutcome, createAllFlagsLoadedTracker, streamEndOutcome } from './all-flags-loaded'

const outcomes: AllFlagsLoadedOutcome[] = ['complete', 'partial', 'cached', 'superseded', 'failed']

describe('createAllFlagsLoadedTracker', () => {
  it.each(outcomes)('resolves with %s', async (outcome) => {
    const tracker = createAllFlagsLoadedTracker()
    expect(tracker.outcome).toBeUndefined()
    expect(tracker.settle(outcome)).toBe(true)
    await expect(tracker.promise).resolves.toBe(outcome)
    expect(tracker.outcome).toBe(outcome)
  })

  it('keeps the first outcome and reports later settles as ignored', async () => {
    const tracker = createAllFlagsLoadedTracker()
    tracker.settle('complete')
    expect(tracker.settle('superseded')).toBe(false)
    await expect(tracker.promise).resolves.toBe('complete')
  })

  it('stays pending until settled', async () => {
    const tracker = createAllFlagsLoadedTracker()
    const pending = Symbol('pending')
    await expect(Promise.race([tracker.promise, Promise.resolve(pending)])).resolves.toBe(pending)
  })

  it('never rejects', async () => {
    const tracker = createAllFlagsLoadedTracker()
    const settled = tracker.promise.then(
      () => 'resolved',
      () => 'rejected'
    )
    for (const outcome of outcomes) tracker.settle(outcome)
    await expect(settled).resolves.toBe('resolved')
  })

  it('maps the end of a read stream to complete, partial, or no outcome', () => {
    expect(streamEndOutcome({ initialFlags: true, endRecord: true })).toBe('complete')
    expect(streamEndOutcome({ initialFlags: true, endRecord: false })).toBe('partial')
    expect(streamEndOutcome({ initialFlags: false, endRecord: false })).toBeUndefined()
  })
})
