# Datadog OpenFeature Core Library

## Configuration loading policy

The default entry point exports the shared `ConfigurationLoadingPolicy` interface and companion factory:

```ts
import { ConfigurationLoadingPolicy } from '@datadog/flagging-core'

const policy = ConfigurationLoadingPolicy.create('CONFIGURATION')
// { clientReadyOn: 'CONFIGURATION' }
```

`ConfigurationLoadingPolicy.DEFAULT` and an omitted factory argument select `FETCH`.

`backgroundUpdates` selects when fetched flags replace flags that are already in use:

```ts
ConfigurationLoadingPolicy.create('CONFIGURATION', { backgroundUpdates: 'IMMEDIATE' })
```

Without it, `CONFIGURATION` uses `NEXT_LAUNCH` and `FETCH` uses `IMMEDIATE`.

The policy and factory results are immutable. Cache eligibility and freshness remain provider concerns.
The browser provider accepts it through `configurationLoadingPolicy`; Node/server integration is deferred.

## Configuration parsing entry points

The default `@datadog/flagging-core` entry point parses precomputed configuration without
loading the protobuf decoder. To parse both precomputed and rules-based configuration,
opt into the full parser:

```ts
import { configurationFromString, configurationToString } from '@datadog/flagging-core/rules-based'
```

The `/rules-based` entry point is available through both the package's `exports` map and a
physical `rules-based/package.json` for resolvers that do not support package exports:

- Modern resolvers use the existing modular CommonJS/ESM implementations.
- Legacy resolvers use self-contained CommonJS/ESM compatibility bundles generated from the
  same source during `yarn build` / package preparation. These include the required protobuf
  code, so consumers do not have to resolve its `/wire` or `/codegenv2` subpaths.
- Both paths expose the same API and reuse the same TypeScript declarations. The default
  entry point stays modular and does not import the compatibility bundles or protobuf decoder.

The compatibility bundles increase the npm package size, but only applications using the
legacy rules-based entry point include them in their application bundle. They retain dependency
copyright/license notices and source maps, and are left unminified for the application bundler
to optimize.

The packed-package smoke test covers Android and iOS bundles with Metro package exports both
enabled and disabled, including legacy CommonJS and ESM resolution. It executes those bundles
in Node without `BigInt`, `TextEncoder`, or `TextDecoder`; this checks fallback behavior but does
not replace execution tests on an actual Hermes or JavaScriptCore runtime.

## JSON allocation validation

Every UFC JSON allocation must include `doLog` as a boolean. Both `true` and `false` are valid.
Missing, `null`, or incorrectly typed values invalidate the affected flag. Evaluation returns
the application's default with reason `ERROR` and error code `PARSE_ERROR`. Other flags remain usable.
All allocations are checked before selection, including allocations after an unconditional match.
This requirement does not change protobuf field-presence rules.

## Local Precomputation

The `/rules-based` entry point exports `precomputeConfiguration(configuration, context, options?)` alongside the parsers and serializer. It resolves rules for one context into a precomputed-only configuration without network calls, provider initialization, or tracking. The Node package wraps this helper and adds `clientFingerprint` support for encoding flag-map keys; the core helper returns plaintext keys unless `options.obfuscation` is supplied. See its [local precomputation guide](../node-server/README.md#local-precomputation) for input validation, omission diagnostics, opt-out policy, and SSR safety constraints.

The helper follows the Rust assignment-only precomputation contract: complete successful assignments are included in `attributes.flags`, failed dependency-graph roots are included in the sibling `attributes.flagEvaluationErrors` map, other failed flags remain absent and are reported through `onEvaluationError` when supplied, and no application defaults are fabricated. Typed single-flag evaluation and precomputation share the protobuf assignment resolver. The JSON scalar/null cases in the helper's tests mirror `precomputed_object_variation_preserves_scalar_json_values` in the Rust evaluator's `rules_based/precomputed.rs` tests.

`flagSelection` patterns select initial root flags. Successfully assigned transitive prerequisites needed by those roots are included even when their keys do not match a pattern.

Passing an `obfuscation` descriptor hashes keys in both top-level maps using `flag-key-sha256-v1`. Each nested dependency `flagKey` is instead authenticated ciphertext bound to the plaintext root key: AES-256-GCM with a key derived by HKDF-SHA256 from the root key and response salt, the shared dependency-key domain as AAD, and the unpadded base64url envelope `nonce || ciphertext || tag`. Plain precomputed packets retain plaintext dependency keys. This local helper produces the capable packet shape directly; HTTP capability forwarding and cache partitioning remain the responsibility of the delivery layer.

## Preparing activation timestamps

Rules configurations are snapshots. The protobuf decoder prepares randomization activation
timestamps once, and the Node provider prepares JSON configurations in `setConfiguration`.
Invalid activation marks only the affected flag as a parse error, regardless of opt-out mode.
Evaluation compares the prepared seconds and fractional seconds without reparsing the timestamp;
using a JavaScript `Date` here would lose the nanosecond precision needed at the opt-out cutoff.

Direct JSON core consumers can call `prepareUniversalFlagConfiguration(configuration)` when
receiving configuration. Existing low-level evaluation calls still accept raw configurations
and prepare each flag once on first use. Replace changed flags instead of mutating prepared
flags in place. Preparation does not change the serialized configuration.

## Precomputed dependent assignments

Successful dependency records contain only `flagKey` and `isPresentInAssignment`; their
assignment details come from the dependency's top-level flag entry. Root-relative dependency
failures remain inline error records and never include `isPresentInAssignment`.

`attributes.flags` contains only complete assignments. Terminal root failures are carried in
the sibling `attributes.flagEvaluationErrors` map under the failed flag key. The two maps are
mutually exclusive by key. A capable client resolves an entry from `flagEvaluationErrors` with
the caller's default while retaining its `reason`, `errorCode`, and dependency telemetry. Older
clients ignore the sibling map and therefore treat the failed flag as absent; no placeholder
assignment value is fabricated.

For obfuscated responses, keys in both maps are hashed. Each `dependencyEvaluations[].flagKey`
is authenticated ciphertext bound to the plaintext root key. The capable client decrypts the
reference with the caller-supplied root key, hashes the recovered plaintext prerequisite key,
and uses that digest for the top-level lookup. Plain responses keep plaintext dependency keys.

When a present prerequisite produces no assignment, the root is terminally returned as
`reason: "ERROR"` with `errorCode: "GENERAL"`, and the prerequisite is an inline dependency
error. The server does not continue to a later root fallback, and the unassigned prerequisite
does not receive a standalone top-level flag entry.

## Evaluating several flags

`evaluateFlags(configuration, context, { flagKeys })` evaluates the listed flags of a rules-based
configuration for one context. It is for runtimes without a provider, such as edge workers.

```ts
const results = evaluateFlags(configuration, { targetingKey: 'user-123' }, { flagKeys: ['checkout-v2', 'banner'] })
const checkout = results[0].value ?? false // undefined: no variant is assigned, so use your default
```

- `flagKeys` is required. Pass the flags that the caller uses. The results are in the same order, and a
  duplicate key is evaluated once.
- The type of each flag comes from its `variationType`. `value` is `undefined` when no variant is assigned,
  for example for a disabled flag or an error. A key that is not in the configuration gives `FLAG_NOT_FOUND`.
- Object values are detached copies.
- Prerequisites come from the full configuration, also when they are not in `flagKeys`.
- `exposures` lists the exposures to log for a result: its prerequisites in evaluation order, then the flag.
  Prerequisite exposures are kept only when the flag succeeds.
- `dependencyEvaluations` lists the prerequisite results, to count together with the flag.

## Batching exposures without timers

Edge runtimes limit the sub-requests of each request and have no timers between requests.
`ExposureBatcher` buffers exposures in the isolate, and the caller decides when to send them.

```ts
const exposures = new ExposureBatcher({
  send: (events) => fetch(intakeUrl, { method: 'POST', body: JSON.stringify(events) }),
})

exposures.add(context, evaluateFlags(configuration, context, { flagKeys }))
// In a later handler of the same request. It starts at most 4 sends and does not wait for them.
flushAll([exposures], { maxSends: 4, onlyIfDue: true })
```

- `add()` never throws. It copies the context and removes `dd_assignment_token`.
- An exposure is skipped when the same flag and targeting key had the same allocation, variant and serial id.
  Attributes are not part of this check, as in the other Datadog SDKs. The cache holds `deduplicationSize`
  pairs (default 1000).
- The buffer holds `maxPending` exposures (default 100). When it is full, a new exposure is dropped and counted
  in `stats().dropped`.
- A batcher is due at `flushAtSize` pending exposures (default 50) or when the oldest is `flushAtAgeMs` old
  (default 10 000). It checks this only when `isDue()` or `flush({ onlyIfDue: true })` is called.
- `flush()` and `flushAll()` remove the batches from the buffer and start the sends before they return. The promise
  resolves when the sends settle, and never rejects. `flushAll()` shares `maxSends` across batchers in array order.
- A failed send is not retried. Its exposures are removed from the deduplication cache, so the next request of
  the subject queues them again.
- Pending exposures are lost when the runtime ends the isolate.

`FlagEvaluationBatcher` counts evaluations in the same way, for the `flagevaluation` intake:

```ts
const evaluations = new FlagEvaluationBatcher({ send: sendEvaluations })

const results = evaluateFlags(configuration, context, { flagKeys })
exposures.add(context, results)
evaluations.add(context, results)
flushAll([exposures, evaluations], { maxSends: 4, onlyIfDue: true })
```

- It counts the prerequisites of each result before the result.
- Buckets have the same identity and events as `FlagEvaluationAggregator`, including the hashed targeting key.
  It hashes the targeting key once per `add()` call.
- The buffer holds `maxPending` buckets (default 200). When it is full, a new bucket is dropped and counted. An
  evaluation that matches a pending bucket is always counted. It is due at 100 buckets or after 10 000 ms.

## Evaluation telemetry

`FlagEvaluationAggregator` reads `__dd_observe_full_evaluation_data` from the evaluation result.
Only literal `true` allows full data. Otherwise it hashes valid nonempty targeting keys with
SHA-256 over exact UTF-8, preserves empty keys, omits invalid/missing keys, and discards evaluation
context before aggregation. It keeps full-data and protected evaluations in separate groups.

Full-data context is captured as an owned JSON copy; unserializable context is omitted while retaining
the evaluation. The aggregator never consults a newer configuration during flush. Both modes use only
`PROVIDER_NOT_READY`, `PROVIDER_FATAL`, `FLAG_NOT_FOUND`, `PARSE_ERROR`, `TYPE_MISMATCH`,
`TARGETING_KEY_MISSING`, `INVALID_CONTEXT`, or `GENERAL` for telemetry errors. Successful evaluations
have no error field. This behavior applies to evaluation telemetry, not targeting inputs or exposures.

## Adding a public entry point

`packages/core/package.json` **`exports` is the single source of truth** for public paths.
To add `@datadog/flagging-core/foo`:

1. Create `src/foo.ts` with the intended exports. Keep any required initialization in this
   source entry point, rather than adding it to a bundler-specific list.
2. Add its modern mapping to `exports`:

   ```json
   {
     "./foo": {
       "types": "./cjs/foo.d.ts",
       "import": "./esm/foo.js",
       "require": "./cjs/foo.js",
       "default": "./esm/foo.js"
     }
   }
   ```

3. Run `yarn workspace @datadog/flagging-core build` and commit the generated metadata with
   the source change. Add the feature's behavior tests as usual.

The build generates the physical fallback manifests, publish-file list, legacy declaration
mappings, and compatibility-bundle side-effect entries. It discovers and builds a CJS/ESM
compatibility bundle for every public JavaScript subpath automatically. Do not edit those
fallback manifests or register new paths in the Webpack configuration or smoke fixtures.

Concrete nested subpaths are supported; wildcard exports and mismatched CJS/ESM/type targets
fail with an actionable error. Removing a path from `exports` and rebuilding removes its
owned fallback manifest and derived metadata without deleting unrelated files.

`yarn check:entrypoints` checks generated metadata without changing files. CI runs it before
building, and `prepack` checks it before packing so a stale publish-file list cannot silently
omit a new entry point. The packed-package tests discover every declared path and generate
static imports for the full Metro matrix. The default entry point remains separate and light.

## End-user license agreement

https://www.datadoghq.com/legal/eula
