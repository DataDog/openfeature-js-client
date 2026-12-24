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

## Rules evaluation boundaries

Protobuf shard dimensions use unsigned 32-bit counts and bounds. Timestamp
dimensions retain their wider range. Version core components use unsigned 64-bit
decimal values and compare without conversion to JavaScript Numbers; numeric
prerelease identifiers are not subject to that bound. An invalid attribute version
does not match, while an invalid configured comparand produces a parse error.

The evaluator computes an MD5 shard coordinate only when a reached split constrains
that dimension. A selected range with neither endpoint does not need a targeting
key. For a reached shard covering part of the traffic, an empty string is a present
key and is hashed; an absent key returns `TARGETING_KEY_MISSING`. Bounded full-range
behavior is unchanged; its cross-SDK key requirement remains outside this update.

Rules results follow the shared numeric getter policy, documented in the
[numeric conformance contract](https://github.com/DataDog/ffe-system-test-data/pull/65)
and the [precomputed precision fix](https://github.com/DataDog/openfeature-js-client/pull/493).
A Number getter preserves finite `NUMERIC` variation values, including `-1e300`
and `1e300`, through protobuf decoding and portable serialization.
Number getters also accept exactly representable integer values above
`Number.MAX_SAFE_INTEGER`, including `9007199254740992`. A protobuf integer that
cannot be represented exactly returns the caller default with `TYPE_MISMATCH`;
the decoded flag remains present. JSON rules APIs accept already-parsed objects
and evaluate the Number values supplied by the caller. They cannot recover digits
lost by an upstream `JSON.parse()` or another numeric conversion. Preserve integer
precision in the configuration producer and ingestion layer.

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
