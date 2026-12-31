import type { EvaluationContext, EvaluationDetails, FlagValue } from '@openfeature/core'
import { type AggregationDiagnostic, FlagEvaluationAggregator } from '../../src/configuration/flagEvaluationAggregator'

// Pins the events and bucket keys of the aggregator. They must not change when its internals move.
const GOLDEN_INPUT: Array<[EvaluationContext, EvaluationDetails<FlagValue>, string?]> = [
  [
    { targetingKey: 'user-1', plan: 'pro' },
    {
      flagKey: 'checkout',
      value: true,
      variant: 'on',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        allocationKey: 'rollout',
        targetingRuleKey: 'rule-1',
        __dd_eval_timestamp_ms: 1000,
        __dd_environment_id: 'env-id',
        __dd_environment_name: 'prod',
        __dd_has_evaluation_features: true,
        '__dd_evaluation_feature.team': 'growth',
        '__dd_evaluation_feature.area': 'cart',
      },
    },
  ],
  [
    { targetingKey: 'user-1', plan: 'free' },
    {
      flagKey: 'checkout',
      value: true,
      variant: 'on',
      reason: 'TARGETING_MATCH',
      flagMetadata: {
        allocationKey: 'rollout',
        targetingRuleKey: 'rule-1',
        __dd_eval_timestamp_ms: 2000,
        __dd_environment_id: 'env-id',
        __dd_environment_name: 'prod',
        __dd_has_evaluation_features: true,
        '__dd_evaluation_feature.area': 'cart',
        '__dd_evaluation_feature.team': 'growth',
      },
    },
  ],
  [
    { targetingKey: 'user-1', plan: 'pro' },
    {
      flagKey: 'checkout',
      value: true,
      variant: 'on',
      reason: 'TARGETING_MATCH',
      flagMetadata: { allocationKey: 'rollout', __dd_eval_timestamp_ms: 3000, __dd_observe_full_evaluation_data: true },
    },
  ],
  [
    { targetingKey: 'user-2' },
    {
      flagKey: 'banner',
      value: 'blue',
      reason: 'ERROR',
      errorCode: 'FLAG_NOT_FOUND' as never,
      flagMetadata: { __dd_eval_timestamp_ms: 4000 },
    },
  ],
  [
    { targetingKey: 'user-2' },
    { flagKey: 'banner', value: 'blue', reason: 'ERROR', flagMetadata: { __dd_eval_timestamp_ms: 5000 } },
    'CUSTOM_CODE',
  ],
  [
    {},
    {
      flagKey: 'banner',
      value: 'red',
      variant: 'red',
      reason: 'STATIC',
      flagMetadata: { __dd_eval_timestamp_ms: 6000 },
    },
  ],
]

describe('FlagEvaluationAggregator golden output', () => {
  it('keeps the same events and bucket keys', () => {
    const diagnostics: AggregationDiagnostic[] = []
    const flushed: unknown[] = []
    const aggregator = new FlagEvaluationAggregator(
      10_000,
      (events) => flushed.push(...events),
      (diagnostic) => diagnostics.push(diagnostic)
    )
    for (const [context, details, error] of GOLDEN_INPUT) aggregator.addEvaluation(context, details, error)
    aggregator.flush()

    const keys = diagnostics.filter(({ type }) => type === 'add').map(({ aggregationId }) => aggregationId)
    const events = flushed.map((event) => ({ ...(event as object), timestamp: 0 }))
    expect({ keys, events }).toMatchInlineSnapshot(`
      {
        "events": [
          {
            "allocation": {
              "key": "rollout",
            },
            "environment": {
              "id": "env-id",
              "name": "prod",
            },
            "evaluation_count": 2,
            "features": {
              "area": "cart",
              "team": "growth",
            },
            "first_evaluation": 1000,
            "flag": {
              "key": "checkout",
            },
            "last_evaluation": 2000,
            "runtime_default_used": false,
            "targeting_key": "sha256_c6c289e49e9c05b2145860387b73bcb18df43fb09a1e4a4a9713c76c88bb541b",
            "targeting_rule": {
              "key": "rule-1",
            },
            "timestamp": 0,
            "variant": {
              "key": "on",
            },
          },
          {
            "allocation": {
              "key": "rollout",
            },
            "context": {
              "evaluation": {
                "plan": "pro",
              },
            },
            "evaluation_count": 1,
            "first_evaluation": 3000,
            "flag": {
              "key": "checkout",
            },
            "last_evaluation": 3000,
            "runtime_default_used": false,
            "targeting_key": "user-1",
            "timestamp": 0,
            "variant": {
              "key": "on",
            },
          },
          {
            "error": {
              "message": "FLAG_NOT_FOUND",
            },
            "evaluation_count": 1,
            "first_evaluation": 4000,
            "flag": {
              "key": "banner",
            },
            "last_evaluation": 4000,
            "runtime_default_used": true,
            "targeting_key": "sha256_d92b69cfb82cecab45c753f56002b2c0e6d01f132fe39f2c878858dc9528e10b",
            "timestamp": 0,
          },
          {
            "error": {
              "message": "GENERAL",
            },
            "evaluation_count": 1,
            "first_evaluation": 5000,
            "flag": {
              "key": "banner",
            },
            "last_evaluation": 5000,
            "runtime_default_used": true,
            "targeting_key": "sha256_d92b69cfb82cecab45c753f56002b2c0e6d01f132fe39f2c878858dc9528e10b",
            "timestamp": 0,
          },
          {
            "evaluation_count": 1,
            "first_evaluation": 6000,
            "flag": {
              "key": "banner",
            },
            "last_evaluation": 6000,
            "runtime_default_used": false,
            "timestamp": 0,
            "variant": {
              "key": "red",
            },
          },
        ],
        "keys": [
          "0:false:1ebdf51f803012c2664bf3b8f33f1c10",
          "0:false:1ebdf51f803012c2664bf3b8f33f1c10",
          "0:true:4bb4439f29dceb48aa4bcf2464b13e95",
          "0:false:077fa8e298029b3eeef629e45128613f",
          "0:false:767d14c7d5c8cbfd1e457e3416272b52",
          "0:false:ed43c7812906eadf81b2e922319cb4a6",
        ],
      }
    `)
  })
})
