import { createBatch, createFlushController } from '@datadog/browser-core'
import type { AssignmentCache, PrecomputedFlag } from '@datadog/flagging-core'
import type { EvaluationDetails, HookContext } from '@openfeature/web-sdk'
import { bindPrecomputedDependencyEvaluations } from '../../../core/src/evaluation/precomputed-dependencies'
import { validateAndBuildFlaggingTrackingConfiguration } from '../../src/domain/configuration'
import { DatadogCoreProvider } from '../../src/openfeature/core-provider'
import { createExposureLoggingHook, stampExposureCacheVerdict } from '../../src/openfeature/exposures'

jest.mock('@datadog/browser-core', () => ({
  ...jest.requireActual('@datadog/browser-core'),
  addTelemetryDebug: jest.fn(),
  createBatch: jest.fn(({ flushController }) => ({
    flushController,
    add: jest.fn(),
    stop: jest.fn(),
  })),
  createFlushController: jest.fn(() => ({
    preparePageExitFlushObservable: new (jest.requireActual('@datadog/browser-core').Observable)(),
  })),
  createHttpRequest: jest.fn(),
  createIdentityEncoder: jest.fn(),
  createPageMayExitObservable: jest.fn(() => ({
    subscribe: jest.fn(() => ({ unsubscribe: jest.fn() })),
  })),
  Observable: jest.fn().mockImplementation(() => ({ notify: jest.fn() })),
}))

const configuration = validateAndBuildFlaggingTrackingConfiguration({
  clientToken: 'tracking-token',
  env: 'test',
})!

const dependencyFlags = {
  parent: {
    allocationKey: 'parent-allocation',
    variationKey: 'parent-on',
    variationType: 'boolean',
    variationValue: true,
    reason: 'TARGETING_MATCH',
    doLog: true,
  },
} satisfies Record<string, PrecomputedFlag>

describe('parent exposure writer failures', () => {
  it('does not poison deduplication when batch admission throws', () => {
    const cache = {
      has: jest.fn(() => false),
      set: jest.fn(),
      init: jest.fn(() => Promise.resolve()),
      clear: jest.fn(() => Promise.resolve()),
    } satisfies AssignmentCache
    const hook = createExposureLoggingHook(configuration, cache)
    const batch = jest.mocked(createBatch).mock.results.slice(-1)[0].value
    batch.add.mockImplementationOnce(() => {
      throw new Error('writer unavailable')
    })

    const evaluate = () => {
      const flagMetadata = { allocationKey: 'root-allocation', doLog: false }
      bindPrecomputedDependencyEvaluations(
        flagMetadata,
        [{ flagKey: 'parent', isPresentInAssignment: true }],
        dependencyFlags
      )
      const details: EvaluationDetails<boolean> = {
        flagKey: 'root',
        value: true,
        variant: 'root-on',
        reason: 'TARGETING_MATCH',
        flagMetadata,
      }
      stampExposureCacheVerdict(details, { targetingKey: 'subject' }, cache)
      hook.finally!(
        {
          context: { targetingKey: 'subject' },
          providerMetadata: new DatadogCoreProvider().metadata,
        } as HookContext,
        details
      )
    }

    evaluate()
    expect(batch.add).toHaveBeenCalledTimes(1)
    expect(cache.set).not.toHaveBeenCalled()

    evaluate()
    expect(batch.add).toHaveBeenCalledTimes(2)
    expect(cache.set).toHaveBeenCalledTimes(1)
    expect(cache.set.mock.calls[0][0]).toMatchObject({ flag: { key: 'parent' } })

    hook.shutdown()
    expect(jest.mocked(createFlushController)).toHaveBeenCalled()
  })
})
