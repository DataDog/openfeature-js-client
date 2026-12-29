# Changelog

> **Legend**
>
> See [Gitmoji](https://gitmoji.dev/) for a guide on the emojis used.

---

## @datadog/openfeature-browser@2.6.0, @datadog/flagging-core@3.8.0

**Bug Fixes:**

- Enforce UInt32 shard dimensions and UInt64 version core components in protobuf rules, and compute shard coordinates only for reached ranges with a bound [CORE]
- Accept exactly representable integer rules values above `Number.MAX_SAFE_INTEGER`. Inexact protobuf int64 reads return the caller default with `TYPE_MISMATCH` while retaining the flag [CORE]

**Features:**

- Add `ConfigurationLoadingPolicy` with `clientReadyOn: 'FETCH' | 'CONFIGURATION'`, the immutable `ConfigurationLoadingPolicy.DEFAULT` and the `ConfigurationLoadingPolicy.create()` factory. The `DatadogProvider` `configurationLoadingPolicy` option can make the client ready after eligible cached or initial configuration and its context are installed, while fetched updates continue. `FETCH` remains the default. Loading from cache alone does not mark the provider `STALE`; existing matching, age, signing and authorisation rules still apply ([#548](https://github.com/DataDog/openfeature-js-client/pull/548)) [CORE] [BROWSER]
- Add the `refetchAfter` provider option, in milliseconds. It reuses eligible recent flags for the same effective context without a request. The default, `0`, preserves fetching after each completed context update. `staleAfter`, `expireAfter`, signing and assignment-token restrictions still apply ([#526](https://github.com/DataDog/openfeature-js-client/pull/526)) [BROWSER]
- Add the evaluated configuration's environment ID and name to evaluation metadata as `__dd_environment_id` and `__dd_environment_name`, and to precomputed snapshots and browser flag evaluation telemetry, including dependency evaluations and eligible default/error results. Core exports `EnvironmentIdentity`, `metadataEnvironmentIdentity()`, `precomputedEnvironmentIdentity()` and `withEnvironmentIdentity()` ([#483](https://github.com/DataDog/openfeature-js-client/pull/483)) [CORE] [BROWSER]
- Add `clearCachedData()` to `DatadogProvider`. It deletes the flags that the provider stores in IndexedDB for every evaluation context of its client token, and its exposure deduplication cache. It also removes the flags from memory, and evaluations return defaults with `PROVIDER_NOT_READY` until the next context update. Add the static `DatadogProvider.clearAllCachedData()`, which deletes the stored data of all client tokens without a provider instance. Use them on logout or account deletion. Deletion from IndexedDB is best-effort: if storage is not available or fails, the promises still resolve and stored data can remain. With `experimentalResponseSigning`, `clearCachedData()` can leave signed entries that a provider with other options stored for the same client token; call `DatadogProvider.clearAllCachedData()` to delete the entries of all signing configurations ([#525](https://github.com/DataDog/openfeature-js-client/pull/525)) [BROWSER]
- Add `backgroundUpdates` to `ConfigurationLoadingPolicy`. With `'NEXT_LAUNCH'`, a page keeps the flags in use for the same evaluation context, and stores the fetched flags for the next page load. This is the default with the `CONFIGURATION` loading policy. With `'IMMEDIATE'`, the fetched flags replace the flags in use. This is the default with `FETCH`, so apps that do not set a loading policy keep their current behavior. With `experimentalResponseSigning` set to `required`, the provider always uses `'IMMEDIATE'`. A flag that you turn off stays on in open pages, and in the next page if it starts from flags stored before the change. Use `'IMMEDIATE'` if a change must reach users quickly ([#556](https://github.com/DataDog/openfeature-js-client/pull/556)) [CORE] [BROWSER]

**Bug Fixes:**

- With `experimentalResponseSigning` set to `observe` or `required`, the certificate chain verifier now gives the same verdict as libdd-rc, the Datadog Remote Config library, for each chain. Before, the browser could reject a chain that libdd-rc accepts, with `invalid-certificate`. A pinned root without an authority key identifier is now rejected. The verifier chunk no longer uses an ASN.1 library and is about 30 KB gzip smaller. The default, `off`, does not change ([#545](https://github.com/DataDog/openfeature-js-client/pull/545)) [BROWSER]

**Performance:**

- `DatadogCoreProvider.setConfiguration()` no longer computes the configuration ID when debug logging is off, so `READY` does not wait for it. The first evaluation that assigns a variant computes the ID, once per installed configuration ([#541](https://github.com/DataDog/openfeature-js-client/pull/541)) [BROWSER]
- `getMD5Hash` uses an MD5 implementation in this repository instead of `spark-md5`, and `configurationToString` encodes rules responses with `btoa` where it exists. Hash values and wire output do not change. `spark-md5` is no longer a runtime dependency ([#541](https://github.com/DataDog/openfeature-js-client/pull/541)) [CORE]
- The configuration ID is a 64-bit structural hash of the decoded configuration instead of an MD5 of its protobuf re-encoding. Core exports it as `computeConfigurationId()` ([#544](https://github.com/DataDog/openfeature-js-client/pull/544)) [BROWSER] [CORE]

**Usage Notes:**

- The configuration ID in `__dd_core_configuration_id` is now 16 hexadecimal characters instead of 32. The ID no longer changes when the server returns the same configuration with its flags in a different order. After you upgrade, `DatadogCoreProvider` sends one extra exposure per flag and subject on their next evaluation when stored exposure deduplication entries carry the old ID. Deduplication then resumes. This configuration-ID change does not affect `DatadogProvider` exposure deduplication ([#544](https://github.com/DataDog/openfeature-js-client/pull/544)) [BROWSER]
- `DatadogProvider` and `fetchPrecomputedConfiguration()` now fetch precomputed assignments from `compute.ff-cdn.<site>` instead of `preview.ff-cdn.<site>`. If your Content Security Policy `connect-src` directive or your network allowlist names `preview.ff-cdn.<site>`, add `compute.ff-cdn.<site>` before you upgrade. A `flaggingProxy` endpoint does not change. `experimentalResponseSigning` trusts both hosts ([#517](https://github.com/DataDog/openfeature-js-client/pull/517)) [BROWSER]

**Internal Changes:**

- Add shared progressive stream parsers and a full-configuration outcome tracker as foundations for provider integration. This release does not add a progressive-loading provider option ([#538](https://github.com/DataDog/openfeature-js-client/pull/538)) [CORE]
- Pin browser and Node.js workspace dependencies to `@datadog/flagging-core@3.8.0`. The Node.js package version is unchanged and is not part of this release [CORE] [BROWSER] [NODE-SERVER]
- Advance the browser response-signing build floor to 17 December 2026 [BROWSER]

## @datadog/openfeature-node-server@2.10.1

**Performance:**

- `DatadogNodeServerProvider` and `DatadogCoreProvider` no longer allocate a Node.js `EventEmitter` or handler map until the first event handler subscribes ([#537](https://github.com/DataDog/openfeature-js-client/pull/537)) [NODE-SERVER]

## @datadog/openfeature-node-server@2.10.0, @datadog/flagging-core@3.7.1

**Features:**

- Add `DatadogCoreProvider` to `@datadog/openfeature-node-server/rules-based`. It evaluates a locally supplied rules or precomputed configuration without fetching, polling, or a tracer. With a valid configuration, registration is synchronous and the provider is immediately ready. `setConfiguration()` replaces the active snapshot. Tracking is off by default; `createExposureTracking()` opts in to exposure and dependency tracking ([#469](https://github.com/DataDog/openfeature-js-client/pull/469)) [NODE-SERVER]
- Use `@datadog/flagging-core@3.7.1`. Node.js now gets core 3.7.0's `ONE_OF` and `NOT_ONE_OF` list indexing ([#505](https://github.com/DataDog/openfeature-js-client/pull/505)), cross-realm `Date` comparisons ([#469](https://github.com/DataDog/openfeature-js-client/pull/469)) and exact precomputed numeric checks ([#493](https://github.com/DataDog/openfeature-js-client/pull/493)) [NODE-SERVER]

**Performance:**

- Make `DatadogNodeServerProvider` cheaper to construct and initialize. Dependency telemetry sidecars, including the default ones in `DatadogNodeServerProvider` and `DatadogCoreProvider`, no longer allocate their maps until an evaluation produces dependency telemetry. `initialize()` skips the diagnostics bookkeeping when `onDiagnostic` is not set ([#531](https://github.com/DataDog/openfeature-js-client/pull/531)) [NODE-SERVER]
- Prepare received configurations without collecting every flag descriptor first ([#531](https://github.com/DataDog/openfeature-js-client/pull/531)) [CORE]

**Usage Notes:**

- Behavior change for Node.js: with core 3.7.x, every UFC JSON allocation must have a boolean `doLog`. A missing, `null` or non-boolean value makes the flag return the application default with reason `ERROR` and error code `PARSE_ERROR`. Other flags stay usable. Protobuf and precomputed configurations do not change ([#421](https://github.com/DataDog/openfeature-js-client/pull/421)) [NODE-SERVER]

## @datadog/openfeature-browser@2.5.1

**Bug Fixes:**

- Stop the `@openfeature/react-sdk` flag hooks from re-rendering in a loop. Browser providers no longer stamp each evaluation with a new time in `flagMetadata`, so repeated evaluations of an unchanged assignment settle to equal details. Flag evaluation events keep their first and last evaluation times ([#522](https://github.com/DataDog/openfeature-js-client/pull/522), [#499](https://github.com/DataDog/openfeature-js-client/issues/499)) [BROWSER]

**Usage Notes:**

- `DatadogProvider` and `DatadogCoreProvider` results no longer include `__dd_eval_timestamp_ms` in `flagMetadata`. The Node.js provider still includes it ([#522](https://github.com/DataDog/openfeature-js-client/pull/522), [#499](https://github.com/DataDog/openfeature-js-client/issues/499)) [BROWSER]

## @datadog/openfeature-browser@2.5.0, @datadog/flagging-core@3.7.0

**Features:**

- Add the experimental `experimentalResponseSigning` option (`ResponseSigningConfiguration`, `ResponseSigningMode`, `ResponseSigningFailureReason`). It verifies the RFC 9421 signature and the certificate chain of each precomputed assignment response. It works on the default flags endpoint of each supported site, with one pinned root (the Datadog Remote Config root R1), and it can change or be removed in a minor release. The default mode, `off`, adds no signing headers and does not load the verifier. The `observe` and `required` modes load the verifier as a separate chunk: CDN users must serve the `chunks/` directory next to `datadog-openfeature-browser.js` ([#510](https://github.com/DataDog/openfeature-js-client/pull/510), [#511](https://github.com/DataDog/openfeature-js-client/pull/511), [#485](https://github.com/DataDog/openfeature-js-client/pull/485), [#518](https://github.com/DataDog/openfeature-js-client/pull/518)) [BROWSER]
- Add the `staleAfter` and `expireAfter` provider options, in milliseconds. Past `staleAfter`, the provider still serves the flags with reason `STALE` and changes to `STALE`. Past `expireAfter`, the provider serves default values with reason `ERROR` and error code `GENERAL`, and changes to `ERROR`. Both are off by default ([#509](https://github.com/DataDog/openfeature-js-client/pull/509)) [BROWSER]
- Add the `recordExposures` and `trackEvaluations` options to `DatadogProvider` and `DatadogCoreProvider`. With `recordExposures: false`, evaluations of that provider are not exposures. With `trackEvaluations: false`, the provider sends no flag evaluation telemetry and no RUM feature flag annotations. Both default to `true` ([#498](https://github.com/DataDog/openfeature-js-client/pull/498)) [BROWSER]

**Bug Fixes:**

- Check precomputed numeric assignments against their original JSON tokens. An inexact whole number, a nonzero underflow or an overflow returns `TYPE_MISMATCH` and the caller default. Exact integers above `Number.MAX_SAFE_INTEGER` are accepted ([#493](https://github.com/DataDog/openfeature-js-client/pull/493)) [CORE] [BROWSER]
- Compare `Date` context values correctly when they come from another realm ([#469](https://github.com/DataDog/openfeature-js-client/pull/469)) [CORE]

**Performance:**

- Index `ONE_OF` and `NOT_ONE_OF` lists, so that evaluation time no longer grows with the list size ([#505](https://github.com/DataDog/openfeature-js-client/pull/505)) [CORE]

**Usage Notes:**

- Behavior change: every UFC JSON allocation must have a boolean `doLog`. A missing, `null` or non-boolean value makes the flag return the application default with reason `ERROR` and error code `PARSE_ERROR`. Other flags stay usable. Protobuf and precomputed configurations do not change ([#421](https://github.com/DataDog/openfeature-js-client/pull/421)) [CORE]
- The browser provider shares a pending assignment download when `OpenFeature.setContext()` receives the same effective context and normalized assignment token. The effective context includes RUM user enrichment. An update after the pending download completes still triggers a new download ([#492](https://github.com/DataDog/openfeature-js-client/pull/492)) [BROWSER]

## @datadog/openfeature-node-server@2.9.0

**Features:**

- Use `@datadog/flagging-core@3.6.0`, which resolves/keeps `targetingKey` in the evaluation context. An explicit `id` context attribute is available to targeting rules as `id`. If no explicit `id` is set, the context targeting key is aliased as `id`. ([#484](https://github.com/DataDog/openfeature-js-client/pull/484)) [NODE-SERVER]

**Usage Notes:**

- Behavior change: JSON configurations with `targetingKey` conditions can change outcome. `ONE_OF`, `MATCHES` and `IS_NULL: false` can start to match. `NOT_ONE_OF` and `NOT_MATCHES` can start to match keys that they do not list. `IS_NULL: true` stops matching subjects that have a targeting key ([#484](https://github.com/DataDog/openfeature-js-client/pull/484)) [NODE-SERVER]

## @datadog/openfeature-browser@2.4.0, @datadog/flagging-core@3.6.0

**Features:**

- Resolve `targetingKey` in JSON targeting rules. The context targeting key is available to rule matching as both `id` and `targetingKey`. An explicit `id` context attribute still has precedence. Protobuf configurations already behaved this way ([#484](https://github.com/DataDog/openfeature-js-client/pull/484)) [CORE]
- Reconstruct dependent precomputed assignments from the `flags` and `flagEvaluationErrors` maps, including obfuscated prerequisite references ([#458](https://github.com/DataDog/openfeature-js-client/pull/458)) [CORE]
- Consume dependent precomputed assignments. A failed root serves the caller default. A missing, quarantined or malformed prerequisite fails the root closed. Selected prerequisites reach exposure hooks, RUM enrichment and ordered dependency telemetry. The browser cache uses a new v3 namespace and reads v2 snapshots during the upgrade ([#458](https://github.com/DataDog/openfeature-js-client/pull/458)) [BROWSER]
- Add `getClientFingerprint()` and the `ClientFingerprint` type. Applications forward this opaque value unchanged when they request bootstrap data that includes a precomputed configuration. The fingerprint identifies the SDK, not a user or a device ([#460](https://github.com/DataDog/openfeature-js-client/pull/460), [#458](https://github.com/DataDog/openfeature-js-client/pull/458)) [BROWSER]
- Support subject authorization for assignment downloads. Put a backend-issued token in the `dd_assignment_token` context field. The SDK sends it only in the `DD-Assignment-Token` request header and excludes it from targeting, telemetry, logs and the assignment cache ([#454](https://github.com/DataDog/openfeature-js-client/pull/454)) [BROWSER]
- Add the opt-in `debugMode` option to providers, standalone fetch helpers and tracking hooks. It writes structured `console.log` records about context, configuration, evaluation and delivery. It excludes transport credentials and the assignment token ([#450](https://github.com/DataDog/openfeature-js-client/pull/450)) [BROWSER]
- Send SDK lifecycle telemetry for initialization results and configuration fetch errors through the existing flag evaluation intake, with `sdk_name` set to `browser` ([#444](https://github.com/DataDog/openfeature-js-client/pull/444), [#455](https://github.com/DataDog/openfeature-js-client/pull/455)) [BROWSER]
- Protect flag evaluation telemetry with evaluated consent. Unless the configuration explicitly opts in to full data, telemetry hashes targeting keys and omits the evaluation context ([#424](https://github.com/DataDog/openfeature-js-client/pull/424)) [BROWSER]
- Support `flagSelection` tags and key patterns in standalone `fetchPrecomputedConfiguration`, matching `fetchRulesConfiguration` ([#467](https://github.com/DataDog/openfeature-js-client/pull/467)) [BROWSER]
- Send `dd-application-id` on rules-based configuration requests when `applicationId` is set, as precomputed requests do, so Usage Attribution can split this usage by `application.name`. `fetchRulesConfiguration` accepts `applicationId`. A `customHeaders` entry for `dd-application-id`, in any letter case, replaces the SDK value on both requests ([#475](https://github.com/DataDog/openfeature-js-client/pull/475)) [BROWSER]
- Send `service` in `dd-service` on precomputed and rules-based configuration requests, so Usage Attribution can split this usage by `service`. It is sent as configured, the same way Datadog RUM reads `service`, and as `fetch` sends it: trimmed, with no header when `fetch` rejects the value. It is not sent through `flaggingProxy` unless `customHeaders` sets it. A `customHeaders` entry for `dd-service`, in any letter case, replaces the SDK value. `fetchPrecomputedConfiguration` and `fetchRulesConfiguration` accept `service` ([#476](https://github.com/DataDog/openfeature-js-client/pull/476)) [BROWSER]

**Bug Fixes:**

- Report the `DD-Flag-Selection-Ignored` reason only when it is one of the known reasons, and `unknown` otherwise. Report it only after the configuration is accepted ([#477](https://github.com/DataDog/openfeature-js-client/pull/477)) [BROWSER]

**Usage Notes:**

- Behavior change: JSON configurations with `targetingKey` conditions can change outcome. `ONE_OF`, `MATCHES` and `IS_NULL: false` can start to match. `NOT_ONE_OF` and `NOT_MATCHES` can start to match keys that they do not list. `IS_NULL: true` stops matching subjects that have a targeting key ([#484](https://github.com/DataDog/openfeature-js-client/pull/484)) [CORE]
- This release adds no public response signing option ([#489](https://github.com/DataDog/openfeature-js-client/pull/489)) [BROWSER]

## @datadog/openfeature-node-server@2.8.0, @datadog/flagging-core@3.5.0

**Features:**

- Evaluate variant-key flag dependencies with bounded, memoized graph traversal; emit prerequisite evaluation telemetry and retain exposures only for prerequisites that contributed to the selected allocation ([#414](https://github.com/DataDog/openfeature-js-client/pull/414), [#437](https://github.com/DataDog/openfeature-js-client/pull/437)) [CORE]
- Add `precomputeConfiguration` for producing context-specific assignments from parsed rules while preserving assignment metadata, consent, and experimentation opt-out acknowledgement. Failed or unassigned flags are omitted without fabricated defaults and can be reported through a diagnostic callback ([#448](https://github.com/DataDog/openfeature-js-client/pull/448)) [CORE]
- Precompute dependent flags using the backward-compatible `flags` and `flagEvaluationErrors` maps, ordered dependency traces, and selected-path `isPresentInAssignment` semantics. Encoded output hashes top-level keys and encrypts prerequisite keys for capable target SDKs ([#457](https://github.com/DataDog/openfeature-js-client/pull/457)) [CORE]
- Support `flagSelection.keyPatterns` in `precomputeConfiguration`, evaluating selected roots and including their prerequisite assignments for client telemetry even when those prerequisite keys do not match the selection ([#467](https://github.com/DataDog/openfeature-js-client/pull/467)) [CORE]
- Preserve evaluated full-data consent in configuration snapshots and evaluation results so telemetry producers can hash targeting keys and omit evaluation context unless the configuration explicitly opts in ([#424](https://github.com/DataDog/openfeature-js-client/pull/424)) [CORE]
- Add Node.js helpers for local and target-SDK precomputation, including capability-aware encoded output and standalone precomputed configuration fetching ([#448](https://github.com/DataDog/openfeature-js-client/pull/448), [#461](https://github.com/DataDog/openfeature-js-client/pull/461), [#462](https://github.com/DataDog/openfeature-js-client/pull/462)) [NODE-SERVER]
- Support dependent flags, evaluation errors, selected prerequisite telemetry, and obfuscated prerequisite keys in Node.js precomputed output ([#457](https://github.com/DataDog/openfeature-js-client/pull/457)) [NODE-SERVER]
- Support `flagSelection.keyPatterns` in Node.js precomputation, including prerequisite assignments required by selected roots even when their keys do not match the selection ([#467](https://github.com/DataDog/openfeature-js-client/pull/467)) [NODE-SERVER]
- Add immediate per-subject experimentation opt-out to the Node.js provider ([#420](https://github.com/DataDog/openfeature-js-client/pull/420)) [NODE-SERVER]
- Expose Node.js SDK diagnostic observations for readiness milestones and sustained outages ([#473](https://github.com/DataDog/openfeature-js-client/pull/473)) [NODE-SERVER]

**Bug Fixes:**

- Normalize dependent-root graph failures to `GENERAL`, retain prerequisite-specific diagnostics, and fail closed for missing or unassigned prerequisites, cycles, malformed nodes, and depth violations ([#456](https://github.com/DataDog/openfeature-js-client/pull/456), [#470](https://github.com/DataDog/openfeature-js-client/pull/470)) [CORE]
- Trim flag-selection values in linear time while preserving the existing Unicode whitespace and canonicalization contract ([#478](https://github.com/DataDog/openfeature-js-client/pull/478)) [CORE]
- Exclude the reserved `dd_assignment_token` credential from portable configuration snapshots, evaluation inputs, telemetry, and serialized assignments ([#454](https://github.com/DataDog/openfeature-js-client/pull/454)) [CORE]
- Preserve evaluated full-data consent in Node.js evaluation telemetry and fail dependent-root evaluations consistently with the core evaluator ([#424](https://github.com/DataDog/openfeature-js-client/pull/424), [#456](https://github.com/DataDog/openfeature-js-client/pull/456)) [NODE-SERVER]

**Internal Changes:**

- Pin browser and Node.js workspace dependencies to `@datadog/flagging-core@3.5.0`. The browser package version is unchanged and is not part of this release. Publish core before Node.js.

**Bug Fixes:**

- Resolve the `targetingKey` attribute in JSON rules-based configurations from the evaluation context's targeting key, matching protobuf configurations ([#484](https://github.com/DataDog/openfeature-js-client/pull/484)) [CORE]

**Usage Notes:**

- Behaviour change: rules on `targetingKey` in JSON configurations now see the context's targeting key instead of no value. `ONE_OF`, `MATCHES` and `IS_NULL: false` conditions can start matching, `NOT_ONE_OF` and `NOT_MATCHES` conditions can start matching keys they don't list, and `IS_NULL: true` conditions stop matching subjects with a targeting key. `id` resolution and bucketing are unchanged [CORE]

## @datadog/openfeature-browser@2.3.0, @datadog/openfeature-node-server@2.7.0, @datadog/flagging-core@3.4.0

**Features:**

- Add split features to flag metadata. A holdout split carries `holdout.key`, `holdout.assignment_group` and `holdout.should_include_in_holdout_analysis` as `__dd_feature.*` entries. Features routed to Datadog are added to exposure events and evaluation counts ([#438](https://github.com/DataDog/openfeature-js-client/pull/438), [#439](https://github.com/DataDog/openfeature-js-client/pull/439)) [BROWSER] [NODE-SERVER] [CORE]
- Add the exposure deduplication verdict to flag metadata as `__dd_exposure_cache_hit`. The Datadog exposure send and the metadata use the same decision ([#438](https://github.com/DataDog/openfeature-js-client/pull/438), [#439](https://github.com/DataDog/openfeature-js-client/pull/439)) [BROWSER] [NODE-SERVER] [CORE]
- Add `ExposureHook`, which hands each evaluation to a callback with the exposure decision (`isExposure()`, `isCacheHit()`, `shouldSend()`) and the split's `HOOK` features (`getFeatures()`), so applications can record exposures in their own data store ([#439](https://github.com/DataDog/openfeature-js-client/pull/439)) [BROWSER]
- Add `trackExposures`. Set it to `false` to stop sending exposure events to Datadog while the exposure cache and `ExposureHook` keep working ([#439](https://github.com/DataDog/openfeature-js-client/pull/439)) [BROWSER]
- Add the `exposureCache` option to `DatadogCoreProvider`, so rules-based mode shares one exposure cache with the tracking hooks ([#439](https://github.com/DataDog/openfeature-js-client/pull/439)) [BROWSER]

**Bug Fixes:**

- Send and record an exposure only after the evaluation succeeds. A later hook that rejects the result no longer leaves a sent exposure behind ([#438](https://github.com/DataDog/openfeature-js-client/pull/438), [#439](https://github.com/DataDog/openfeature-js-client/pull/439)) [BROWSER] [NODE-SERVER]
- Record exposures with the minimum supported OpenFeature server SDK (1.15.0 with core 1.3.0) ([#438](https://github.com/DataDog/openfeature-js-client/pull/438)) [NODE-SERVER]
- Do not count an assignment whose reason is `ERROR` as an exposure ([#439](https://github.com/DataDog/openfeature-js-client/pull/439)) [BROWSER]

**Usage Notes:**

- Behaviour change: exposures now require a Datadog provider registered directly with OpenFeature, or wrapped in `DatadogDevtools`. Under a composed provider such as OpenFeature's `MultiProvider`, the SDK sends no exposures, does not update the exposure cache and does not call `ExposureHook` callbacks. It logs one warning. Flag evaluation is not affected ([#439](https://github.com/DataDog/openfeature-js-client/pull/439)) [BROWSER]
- `enableExposureLogging` is deprecated. Use `trackExposures`; when both are set, `trackExposures` wins [BROWSER]
- `ExposureHook` passes the callback a copy of the evaluated context. Changes to it do not affect later evaluations [BROWSER]
- Split features need configuration that includes them. Older configurations add no `__dd_feature.*` entries [BROWSER] [NODE-SERVER]

## @datadog/openfeature-browser@2.2.0, @datadog/openfeature-node-server@2.6.0, @datadog/flagging-core@3.3.0

**Features:**

- Load selected flags by tags or key patterns with the optional `flagSelection` setting. Normalize selections consistently across precomputed and rules-based requests, and isolate cached configurations by selection ([#426](https://github.com/DataDog/openfeature-js-client/pull/426)) [BROWSER] [CORE]
- Add opt-in `Immediate` and `FutureExperimentsOnly` experimentation opt-out modes using the application's `dd_experimentation_opt_out_at` timestamp. Share allocation filtering, activation timestamp preparation, and precomputed response acknowledgement checks in core ([#423](https://github.com/DataDog/openfeature-js-client/pull/423)) [BROWSER] [CORE]
- Add opt-in subject-level evaluation telemetry suppression through `enableEvaluationTelemetryOptOutParameter` and the boolean `dd_evaluation_telemetry_opt_out` context attribute. This suppresses new evaluation events, counts, and automatic RUM flag annotations; it does not suppress exposures or assignment requests ([#418](https://github.com/DataDog/openfeature-js-client/pull/418)) [BROWSER]

**Bug Fixes:**

- Handle configuration withdrawal and recovery in the Node provider. Clear stale exposure state, report unavailable configuration, and install replacement configuration before notifying listeners ([#430](https://github.com/DataDog/openfeature-js-client/pull/430)) [NODE-SERVER]
- Include SDK source contents in published browser and core JavaScript source maps ([#422](https://github.com/DataDog/openfeature-js-client/pull/422)) [BROWSER] [CORE]

**Usage Notes:**

- Flag selection requires server support; older servers or disabled gates may return the full configuration. Invalid or oversized selections fall back to loading all flags. Caller-supplied initial configurations are not filtered locally. [BROWSER]
- Experimentation opt-out is disabled by default. Precomputed delivery requires backend acknowledgement; enabled modes withhold assignments from a different context until usable replacements arrive. Future mode uses allocation activation time, not prior enrollment, and skips exposure allocations with missing activation metadata. [BROWSER] [CORE]
- The Node provider does not expose experimentation opt-out controls in this release. [NODE-SERVER]

**Internal Changes:**

- Add provider instance IDs, logical fetch sequence numbers, and fetch triggers to precomputed assignment requests for request diagnostics ([a56eb89](https://github.com/DataDog/openfeature-js-client/commit/a56eb890810ffcd1d03af51290f906ec547710c8)) [BROWSER]
- Pin browser and Node.js internal dependencies to `@datadog/flagging-core@3.3.0`. Publish core before browser and Node.js.

## @datadog/openfeature-node-server@2.5.0

**Features:**

- Add standalone `fetchRulesConfiguration` with a server distribution channel by default and an explicit `distributionChannel: 'client'` option for browser bootstrap data. Support custom Fetch, request cancellation, timeouts, and typed fetch errors ([#409](https://github.com/DataDog/openfeature-js-client/pull/409)) [NODE-SERVER]
- Export rules fetching, parsing, and portable configuration serialization through `@datadog/openfeature-node-server/rules-based`, without initializing a tracer or provider. Keep the protobuf decoder out of the root provider entrypoint ([#408](https://github.com/DataDog/openfeature-js-client/pull/408)) [NODE-SERVER]

**Usage Notes:**

- Only forward client-distributed configuration to browsers. Serialization does not remove server-only flags. Customer-facing exports through `dd-trace/openfeature` require a separate integration; this package remains internal to Datadog. [NODE-SERVER]
- Package imports are now limited to `@datadog/openfeature-node-server`, `@datadog/openfeature-node-server/rules-based`, and `@datadog/openfeature-node-server/package.json`. Replace internal deep imports such as `@datadog/openfeature-node-server/cjs/index.js` with the root import. Existing root imports continue to work ([#408](https://github.com/DataDog/openfeature-js-client/pull/408)) [NODE-SERVER]

**Internal Changes:**

- Use the already-published exact `@datadog/flagging-core@3.2.0` dependency, including shared endpoint construction. Core and browser package versions are unchanged by this release.
- Add packed-package SSR round-trip checks, self-contained declarations, and provider/SSR bundle-size and dependency-boundary reports ([#408](https://github.com/DataDog/openfeature-js-client/pull/408), [#410](https://github.com/DataDog/openfeature-js-client/pull/410)) [NODE-SERVER]

## @datadog/openfeature-browser@2.1.0, @datadog/flagging-core@3.2.0

**Features:**

- Support SHA-256-obfuscated keys in precomputed assignment responses. Applications continue to evaluate flags by their original keys, and telemetry keeps those keys. Obfuscation hides readable flag names; it does not encrypt values or authenticate responses ([#405](https://github.com/DataDog/openfeature-js-client/pull/405)) [BROWSER] [CORE]
- Persist precomputed configurations and exposure deduplication in IndexedDB. Restore matching configurations when a network request fails, and preserve exposure-cache updates across tabs ([#188](https://github.com/DataDog/openfeature-js-client/pull/188)) [BROWSER]
- Version portable snapshots that contain obfuscated assignments so older readers reject an unsupported encoding. Store new browser snapshots separately from legacy cache entries ([#405](https://github.com/DataDog/openfeature-js-client/pull/405)) [BROWSER] [CORE]
- Export `buildEndpointHost` to share validated flagging endpoint construction with server-side configuration fetchers ([#409](https://github.com/DataDog/openfeature-js-client/pull/409), [#408](https://github.com/DataDog/openfeature-js-client/pull/408)) [CORE]

**Bug Fixes:**

- Run exposure, evaluation, and RUM tracking hooks in the OpenFeature `finally` stage so tracking can inspect the final evaluation result ([#406](https://github.com/DataDog/openfeature-js-client/pull/406)) [BROWSER]
- Keep the DevTools marker available until the last active provider wrapper closes ([#390](https://github.com/DataDog/openfeature-js-client/pull/390)) [BROWSER]
- Bound exposure caches and flag-key lookup caches. Clear the lookup cache when the obfuscation salt changes, and retain exposure resets when configuration timestamps change ([#405](https://github.com/DataDog/openfeature-js-client/pull/405)) [BROWSER]

**Upgrade Notes:**

- Direct Datadog Precompute requests now advertise `X-DD-FEATURE-FLAGS-CAPABILITIES`. The endpoint must allow this header in CORS responses before this browser release is used. Configured customer proxies do not receive this header automatically; they can opt in after supporting the header and encoded responses ([#405](https://github.com/DataDog/openfeature-js-client/pull/405)) [BROWSER]
- Existing localStorage and Chrome-storage exposure entries are not migrated or deleted. Upgrading can produce repeat exposures. Persistent storage failures use in-memory operation ([#188](https://github.com/DataDog/openfeature-js-client/pull/188)) [BROWSER]

**Internal Changes:**

- Pin browser and Node.js internal dependencies to `@datadog/flagging-core@3.2.0`. The Node.js package version is unchanged and is not part of this release. Publish core before browser.

## @datadog/flagging-core@3.1.1

**Bug Fixes:**

- Support legacy Metro resolution of `@datadog/flagging-core/rules-based` so React Native consumers can import rules-based APIs when package exports are disabled ([#402](https://github.com/DataDog/openfeature-js-client/pull/402)) [CORE]

**Internal Changes:**

- Pin browser and Node.js internal dependencies to `@datadog/flagging-core@3.1.1`. Their package versions are unchanged and are not part of this release.

## @datadog/flagging-core@3.1.0, @datadog/openfeature-node-server@2.4.0

**Features:**

- Bind the root-level `observeFullEvaluationData` privacy choice to the configuration used for each server-side flag evaluation and expose it as `__dd_observe_full_evaluation_data` result metadata. Consent is captured once, requires the literal boolean `true`, and fails closed across JSON and protobuf success, default, error, and exception paths ([#388](https://github.com/DataDog/openfeature-js-client/pull/388)) [CORE] [NODE-SERVER]

**Internal Changes:**

- Pin browser and Node.js internal dependencies to `@datadog/flagging-core@3.1.0`. The browser package version is unchanged and is not part of this release.

## @datadog/openfeature-browser@2.0.0

**Breaking Changes:**

- Remove the inherited, deprecated `allowFallbackToLocalStorage` initialization option through the upgrade to `@datadog/browser-core@7.1.0`. Applications that specify this option should remove it ([#286](https://github.com/DataDog/openfeature-js-client/pull/286)) [BROWSER]

**Features:**

- Add the evaluation-only `DatadogCoreProvider` through the opt-in `@datadog/openfeature-browser/rules-based` entrypoint. Applications supply precomputed or rules-based configurations and can evaluate rules locally as the OpenFeature context changes, without built-in fetching or telemetry ([#336](https://github.com/DataDog/openfeature-js-client/pull/336), [#349](https://github.com/DataDog/openfeature-js-client/pull/349)) [BROWSER]
- Support portable configuration wire formats and opt-in rules-based parsing, and expose `getPrecomputedContext` for restoring the context associated with precomputed configurations ([#344](https://github.com/DataDog/openfeature-js-client/pull/344), [#353](https://github.com/DataDog/openfeature-js-client/pull/353), [#346](https://github.com/DataDog/openfeature-js-client/pull/346)) [BROWSER]
- Add standalone `fetchPrecomputedConfiguration` and `fetchRulesConfiguration` helpers with custom Fetch support, and reuse matching precomputed bootstrap configurations when initializing `DatadogProvider` ([#351](https://github.com/DataDog/openfeature-js-client/pull/351)) [BROWSER]
- Add opt-in exposure, evaluation, and RUM tracking hook factories and `composeDatadogTrackingHooks`. Applications register hooks with OpenFeature and explicitly initialize and shut down their tracking resources ([#349](https://github.com/DataDog/openfeature-js-client/pull/349)) [BROWSER]

**Bug Fixes:**

- Scope persistent exposure deduplication to the telemetry destination and configuration for both `DatadogProvider` and standalone exposure hooks. Existing unscoped cache entries are not reused, so upgrading can produce a one-time repeat exposure. Function-valued telemetry proxies use memory-only deduplication ([#349](https://github.com/DataDog/openfeature-js-client/pull/349)) [BROWSER]
- Preserve exposure deduplication across equivalent configuration refreshes, clean up tracking resources even if the final flush fails, and settle pending context updates during provider shutdown ([#349](https://github.com/DataDog/openfeature-js-client/pull/349), [#391](https://github.com/DataDog/openfeature-js-client/pull/391)) [BROWSER]
- Include the core fix for negated string and SHA-256 string comparisons in local rules-based evaluation ([#386](https://github.com/DataDog/openfeature-js-client/pull/386)) [BROWSER]
- Report the browser package version in configuration requests instead of `independent`, and preserve release-mode version stamping through packaging and publishing rebuilds ([#395](https://github.com/DataDog/openfeature-js-client/pull/395)) [BROWSER]

**Internal Changes:**

- Align the internal precomputed configuration representation with core `3.0.1`, including removal of the deprecated `PrecomputedFlag.extraLogging` field ([#336](https://github.com/DataDog/openfeature-js-client/pull/336)) [BROWSER]
- Share precomputed evaluation with core and keep generated protobuf code isolated from the default/precomputed entrypoints, with packed-package dependency-boundary and bundle-size guardrails ([#336](https://github.com/DataDog/openfeature-js-client/pull/336), [#344](https://github.com/DataDog/openfeature-js-client/pull/344), [#382](https://github.com/DataDog/openfeature-js-client/pull/382)) [BROWSER]
- Use the already-published exact `@datadog/flagging-core@3.0.1` dependency. Core and Node.js package versions are unchanged by this release.

## @datadog/flagging-core@3.0.1

**Bug Fixes:**

- Honor negated string and SHA-256 string comparisons in protobuf rules-based configurations. Missing or unsupported context values continue to fail the condition rather than becoming matches through negation ([#386](https://github.com/DataDog/openfeature-js-client/pull/386)) [CORE]

**Internal Changes:**

- Pin browser and Node.js internal dependencies to `@datadog/flagging-core@3.0.1`. Browser and Node.js package versions are unchanged and will be released separately.

## @datadog/flagging-core@3.0.0

**Breaking Changes:**

- Remove the deprecated `extraLogging` field from `PrecomputedFlag` metadata ([#336](https://github.com/DataDog/openfeature-js-client/pull/336)) [CORE] [BROWSER]

**Features:**

- Add portable flags configuration wire parsing and serialization APIs, including the opt-in `@datadog/flagging-core/rules-based` entrypoint for rules-based configuration parsing ([#344](https://github.com/DataDog/openfeature-js-client/pull/344), [#351](https://github.com/DataDog/openfeature-js-client/pull/351)) [CORE] [BROWSER]
- Move browser precomputed evaluation onto shared core evaluation APIs so browser and Node can share the same evaluator surface ([#336](https://github.com/DataDog/openfeature-js-client/pull/336)) [CORE] [BROWSER]

**Internal Changes:**

- Add protobuf-based UFC decoding, evaluation fixtures, and entrypoint guardrails to keep rules-based parsing isolated from default/precomputed entrypoints ([#344](https://github.com/DataDog/openfeature-js-client/pull/344), [#382](https://github.com/DataDog/openfeature-js-client/pull/382)) [CORE] [BROWSER]

## @datadog/flagging-core@2.2.0

**Internal Changes:**

- fix(core): support canonical FFE validation and extended SemVer version parts ([#370](https://github.com/DataDog/openfeature-js-client/pull/370)) [CORE] [NODE-SERVER]

## @datadog/openfeature-node-server@2.3.0

**Internal Changes:**

- fix(core): support canonical FFE validation and extended SemVer version parts ([#370](https://github.com/DataDog/openfeature-js-client/pull/370)) [CORE] [NODE-SERVER]

## @datadog/openfeature-browser@1.4.0

**Features:**

- Allow a custom Fetch-compatible implementation for browser flag configuration requests so applications can own timeout, retry, proxy, and header behavior ([#348](https://github.com/DataDog/openfeature-js-client/pull/348)) [BROWSER]

**Bug Fixes:**

- Make browser Fetch timeout and retry helpers preserve cancellation, buffer response bodies within the timeout, safely replay request bodies, bound retry inputs, and apply `Retry-After` with jittered backoff ([#376](https://github.com/DataDog/openfeature-js-client/pull/376)) [BROWSER]

## @datadog/openfeature-node-server@2.1.0

**Bug Fixes:**

- Remove `@openfeature/server-sdk` and `@openfeature/core` as runtime/peer dependencies, replacing the OpenFeature `EventEmitter` with a self-contained `NodeProviderEventEmitter` and bundling all `@openfeature/*` type declarations into a single self-contained `index.d.ts` via `dts-bundle-generator` ([#356](https://github.com/DataDog/openfeature-js-client/pull/356)) [NODE-SERVER]

  This restores SSI (Single-Step Instrumentation) compatibility with `dd-trace-js`, where `dd-trace` is installed outside the application's `node_modules` tree and would otherwise get a separate copy of the OpenFeature SDK with a different event-emitter identity. The published package now has zero runtime imports from `@openfeature/*`.

**Internal Changes:**

- Add prepack guard (`verify-no-openfeature-dep.js`) that fails the publish if `@openfeature/server-sdk` or `@openfeature/core` appear in `dependencies`/`peerDependencies`, or if compiled `.js` files contain runtime `@openfeature` imports ([#356](https://github.com/DataDog/openfeature-js-client/pull/356)) [NODE-SERVER]
- Add TypeScript consumer test (`test-app-node/typecheck.ts`) verifying the bundled `index.d.ts` compiles both with and without `@openfeature/*` installed, including an `OpenFeature.setProvider(provider)` compatibility check against the minimum supported SDK versions ([#356](https://github.com/DataDog/openfeature-js-client/pull/356)) [NODE-SERVER]
- Add unit tests for `NodeProviderEventEmitter` covering emit/addHandler, handler error isolation, removeHandler LIFO semantics, removeAllHandlers scoping, getHandlers, and setLogger routing ([#356](https://github.com/DataDog/openfeature-js-client/pull/356)) [NODE-SERVER]
- Pin TypeScript to 5.9.3 via root `resolutions` to satisfy `dts-bundle-generator`'s nested dependency ([#356](https://github.com/DataDog/openfeature-js-client/pull/356)) [NODE-SERVER]
- Update `COMPATIBILITY.md` to reflect that `@openfeature/server-sdk` is no longer a peer dependency ([#356](https://github.com/DataDog/openfeature-js-client/pull/356)) [NODE-SERVER]

## @datadog/flagging-core@2.0.2, @datadog/openfeature-browser@1.2.5, @datadog/openfeature-node-server@2.0.2

**Bug Fixes:**

- Remove `@datadog/js-core` from `@datadog/flagging-core` and `@datadog/openfeature-node-server` by moving the epoch timestamp primitive into core ([#342](https://github.com/DataDog/openfeature-js-client/pull/342)) [NODE-SERVER]

**Internal Changes:**

- Enforce packed Node.js dependency-tree purity against browser SDK packages ([#342](https://github.com/DataDog/openfeature-js-client/pull/342)) [NODE-SERVER]

## @datadog/flagging-core@2.0.1, @datadog/openfeature-browser@1.2.4, @datadog/openfeature-node-server@2.0.1

**Bug Fixes:**

- Align shared UFC evaluation reasons and malformed-configuration isolation with the canonical cross-SDK fixtures ([#275](https://github.com/DataDog/openfeature-js-client/pull/275)) [BROWSER] [NODE-SERVER]

**Internal Changes:**

- Source evaluator regression coverage from `DataDog/ffe-system-test-data` ([#275](https://github.com/DataDog/openfeature-js-client/pull/275)) [BROWSER] [NODE-SERVER]

## @datadog/flagging-core@2.0.0

**Breaking Changes:**

- Major version bump. `@datadog/flagging-core` cannot be safely updated within the 1.x range — existing `^1.2.1` consumers would pull new 1.x versions and risk version skew — so these additions ship as `2.0.0`.

**Features:**

- refactor: extract rules-based UFC evaluator into `@datadog/flagging-core` ([#332](https://github.com/DataDog/openfeature-js-client/pull/332))
- feat: adopt js-core 0.0.3 (TimeStamp types, monitor, util) ([#308](https://github.com/DataDog/openfeature-js-client/pull/308))

**Bug Fixes:**

- fix(core): serialize precomputed.response in configurationToString ([#331](https://github.com/DataDog/openfeature-js-client/pull/331))

**Internal Changes:**

- Align Node.js flagevaluation EVP metadata ([#317](https://github.com/DataDog/openfeature-js-client/pull/317))

## @datadog/openfeature-browser@1.2.3

**Features:**

- feat(browser): support uk1.datadoghq.com site ([#309](https://github.com/DataDog/openfeature-js-client/pull/309))

**Internal Changes:**

- refactor(browser): migrate dateNow from browser-core to js-core ([#300](https://github.com/DataDog/openfeature-js-client/pull/300))

## @datadog/openfeature-browser@1.2.2, @datadog/openfeature-node-server@2.0.0

**Bug Fixes:**

- fix: pin @datadog/flagging-core to exact version to prevent version skew [BROWSER] [NODE-SERVER]

**Internal Changes:**

- chore: switch to lerna independent versioning ([#288](https://github.com/DataDog/openfeature-js-client/pull/288))
- chore: pin exact versions for internal dependencies ([#283](https://github.com/DataDog/openfeature-js-client/pull/283))
- ci: add npm compatibility smoke test ([#282](https://github.com/DataDog/openfeature-js-client/pull/282))

> **Note:** This is the first stable release with the serialId feature. v1.2.0 had yarn syntax issues, v1.2.1 had loose dependency issues. `node-server` is bumped to 2.0.0 to prevent automatic upgrades by older dd-trace versions with unpinned dependencies.

## v1.2.0

**Internal Changes:**

- feat(node): expose serial ID in flagMetadata for span enrichment ([#269](https://github.com/DataDog/openfeature-js-client/pull/269)) [NODE-SERVER]
- 👷 ci(deps): Bump dependabot/fetch-metadata ([#267](https://github.com/DataDog/openfeature-js-client/pull/267))

## v1.1.2

**Internal Changes:**

- 👷 ci(deps)(deps): Bump actions/setup-node in the github-actions group ([#222](https://github.com/DataDog/openfeature-js-client/pull/222))
- 👷 chore(deps)(deps): Bump follow-redirects from 1.15.11 to 1.16.0 ([#245](https://github.com/DataDog/openfeature-js-client/pull/245))
- 👷 chore(deps)(deps): Bump tmp from 0.2.3 to 0.2.5 ([#228](https://github.com/DataDog/openfeature-js-client/pull/228))
- 👷 chore(deps-dev)(deps-dev): Bump glob from 11.1.0 to 13.0.6 ([#216](https://github.com/DataDog/openfeature-js-client/pull/216))
- 👷 chore(deps): Bump axios from 1.13.4 to 1.15.0 ([#244](https://github.com/DataDog/openfeature-js-client/pull/244))
- update missed touchpoints on v1.1.1 release
- fix: replace Map<string, string> constraint with CacheDelegate to avoid MapIterator in declarations ([#263](https://github.com/DataDog/openfeature-js-client/pull/263)) [BROWSER] [NODE-SERVER]
- Executing automated changes ([#252](https://github.com/DataDog/openfeature-js-client/pull/252))
- fix(browser): bump @datadog/browser-core to ^6.33.0 ([#261](https://github.com/DataDog/openfeature-js-client/pull/261)) [BROWSER] [NODE-SERVER]
- Executing automated changes ([#254](https://github.com/DataDog/openfeature-js-client/pull/254)) [BROWSER] [NODE-SERVER]
- Executing automated changes ([#253](https://github.com/DataDog/openfeature-js-client/pull/253)) [NODE-SERVER]
- chore(browser): move @types/chrome from dependencies to devDependencies ([#250](https://github.com/DataDog/openfeature-js-client/pull/250)) [BROWSER]
- fix(node): mark open @openfeature/server-sdk as non-optional ([#248](https://github.com/DataDog/openfeature-js-client/pull/248)) [NODE-SERVER]
- Remove nested attributes from setContext example ([#234](https://github.com/DataDog/openfeature-js-client/pull/234)) [BROWSER]
- chore: Harden npm supply chain with @lavamoat/allow-scripts ([#233](https://github.com/DataDog/openfeature-js-client/pull/233))

## v1.1.1

\*_ Bug Fixes_

- fix: allow null targeting key for static and rule-only flags (#232)

## v1.1.0

**Behavior Changes:**

- Add IndexedDB persistence for browser flag configurations ([#186](https://github.com/DataDog/openfeature-js-client/pull/186)) [BROWSER]
- Enable RUM feature flag tracking by default if RUM is available ([#176](https://github.com/DataDog/openfeature-js-client/pull/176)) [BROWSER]

**Internal Changes:**

- 👷 chore(deps-dev)(deps-dev): Bump lerna from 8.2.3 to 9.0.3 ([#173](https://github.com/DataDog/openfeature-js-client/pull/173))
- 👷 chore(deps)(deps): Bump lodash from 4.17.21 to 4.17.23 ([#169](https://github.com/DataDog/openfeature-js-client/pull/169))
- 👷 ci(deps)(deps): Bump the github-actions group with 4 updates ([#168](https://github.com/DataDog/openfeature-js-client/pull/168))
- 👷 chore(deps)(deps): Bump js-yaml from 3.14.1 to 3.14.2 ([#170](https://github.com/DataDog/openfeature-js-client/pull/170))
- Fix license validation CI and improve developer docs ([#187](https://github.com/DataDog/openfeature-js-client/pull/187))
- Executing automated changes ([#182](https://github.com/DataDog/openfeature-js-client/pull/182)) [NODE-SERVER]
- Executing automated changes ([#181](https://github.com/DataDog/openfeature-js-client/pull/181)) [BROWSER]
- VULN UPGRADE: minor upgrades — 8 packages (minor: 4 · patch: 4) ([#180](https://github.com/DataDog/openfeature-js-client/pull/180)) [BROWSER]
- Executing automated changes ([#177](https://github.com/DataDog/openfeature-js-client/pull/177))
- Release v1.0.0 - GA ([#166](https://github.com/DataDog/openfeature-js-client/pull/166)) [BROWSER] [NODE-SERVER]
- Simplify Dependabot config with grouping and auto-merge ([#167](https://github.com/DataDog/openfeature-js-client/pull/167))

## v1.0.0

**Behavior Changes:**

- Default enableExposureLogging to true ([#152](https://github.com/DataDog/openfeature-js-client/pull/152)) [BROWSER]

## v0.3.3

**Internal Changes:**

- fix: sdk metadata param names to match backend expectation

## v0.3.2

**Internal Changes:**

- 👷 ci(deps): bump actions/setup-go from 6.0.0 to 6.1.0 ([#105](https://github.com/DataDog/openfeature-js-client/pull/105))
- 👷 ci(deps): bump actions/setup-python from 6.0.0 to 6.1.0 ([#107](https://github.com/DataDog/openfeature-js-client/pull/107))
- 👷 ci(deps): bump actions/setup-node from 4.4.0 to 6.1.0 ([#104](https://github.com/DataDog/openfeature-js-client/pull/104))
- fix(core): resolve peer dependency errors for dd-trace-js users ([#150](https://github.com/DataDog/openfeature-js-client/pull/150)) [BROWSER] [NODE-SERVER]
- bug: allow empty string as valid targeting key in evaluation (FFL-1730) ([#142](https://github.com/DataDog/openfeature-js-client/pull/142)) [NODE-SERVER]
- fix(core): include empty string targeting keys in flag evaluation events ([#141](https://github.com/DataDog/openfeature-js-client/pull/141)) [BROWSER] [NODE-SERVER]

## v0.3.1

**Internal Changes:**

- 👷 chore(deps-dev): bump prettier from 3.6.2 to 3.7.4 ([#124](https://github.com/DataDog/openfeature-js-client/pull/124))
- 👷 chore(deps-dev): bump ts-jest from 29.4.0 to 29.4.6 ([#122](https://github.com/DataDog/openfeature-js-client/pull/122))
- fix(browser): prevent exposure cache from being cleared on page load ([#136](https://github.com/DataDog/openfeature-js-client/pull/136)) [BROWSER]
- chore: don't group package updates ([#103](https://github.com/DataDog/openfeature-js-client/pull/103))

## v0.3.0

**Internal Changes:**

- chore:add dependabot ([#97](https://github.com/DataDog/openfeature-js-client/pull/97))
- [EX-1234] Add flagevaluation tracking event emission. ([#94](https://github.com/DataDog/openfeature-js-client/pull/94)) [BROWSER] [NODE-SERVER]
- drop support for RUM custom actions exposure logging ([#95](https://github.com/DataDog/openfeature-js-client/pull/95)) [BROWSER]
- chore: validate license name, script python requirements ([#93](https://github.com/DataDog/openfeature-js-client/pull/93))
- docs: update contributing with guide to install dd-license-attribution ([#96](https://github.com/DataDog/openfeature-js-client/pull/96))
- Update copyright notice to 2025-present ([#92](https://github.com/DataDog/openfeature-js-client/pull/92)) [BROWSER] [NODE-SERVER]
- remove preview tag from docs ([#91](https://github.com/DataDog/openfeature-js-client/pull/91))
- chore: validate version consistency in CI ([#90](https://github.com/DataDog/openfeature-js-client/pull/90))
- chore(deps-dev): bump glob from 11.0.3 to 11.1.0 ([#88](https://github.com/DataDog/openfeature-js-client/pull/88))
- chore: CI check to validate licenses are up to date ([#89](https://github.com/DataDog/openfeature-js-client/pull/89))
- chore: upgrade to latest version of openfeature sdk ([#87](https://github.com/DataDog/openfeature-js-client/pull/87)) [NODE-SERVER]

## v0.2.0

**Internal Changes:**

- chore(deps): bump axios from 1.10.0 to 1.13.2 ([#85](https://github.com/DataDog/openfeature-js-client/pull/85))
- Add application.id, view.url, and service properties to browser exposure events. ([#78](https://github.com/DataDog/openfeature-js-client/pull/78)) [BROWSER] [NODE-SERVER]

## v0.1.0

## v0.1.0-preview.16

**Internal Changes:**

- feat: initialization timeout in node OF provider ([#79](https://github.com/DataDog/openfeature-js-client/pull/79)) [NODE-SERVER]
- fix: run prettier and add it to CI ([#80](https://github.com/DataDog/openfeature-js-client/pull/80)) [BROWSER] [NODE-SERVER]

## v0.1.0-preview.15

- Internal updates

## v0.1.0-preview.14

- Internal updates

## v0.1.0-preview.13

- Internal updates

## v0.1.0-preview.12

**Internal Changes:**

- point README to @preview
- fix: install core tarball into browser when testing pack ([#67](https://github.com/DataDog/openfeature-js-client/pull/67))
- fix: remove 'src' reference, add testing ([#65](https://github.com/DataDog/openfeature-js-client/pull/65)) [BROWSER] [NODE-SERVER]

## v0.1.0-preview.11

**Internal Changes:**

- FFL-1239 Remap actual variationType to expected values ([#63](https://github.com/DataDog/openfeature-js-client/pull/63)) [BROWSER]

## v0.1.0-preview.10

**Internal Changes:**

- fix: allow for experimentation to clear exposure cache
- feat: in-memory exposure caching for server SDK
- fix: initialization errors not surfacing in browser sdk
- feat: deduplication of exposure logging in browser SDK
- chore(deps): bump form-data from 4.0.3 to 4.0.4

## v0.1.0-preview.9

**Internal Changes:**

- fix: remove @openfeature/web-sdk dependency in core sdk

## v0.1.0-preview.8

**Internal Changes:**

- fix: support Node 18 in Node SDK
- chore: fix linting and formatting issues

## v0.1.0-preview.7

**Internal Changes:**

- fix: non-exported core functionality
- fix: issues with status not emitting correctly in node sdk
- fix: include spark-md5 in the correct package
- fix: hooks availability in node sdk

## v0.1.0-preview.6

**Internal Changes:**

- feat: exposure logging in node sdk

## v0.1.0-preview.5

**Internal Changes:**

- feat: OpenFeature support for NodeJS, internal package support only
- chore: fix editor errors in jest test files

## v0.1.0-preview.4

**Internal Changes:**

- fix: export FlaggingInitConfiguration ([#36](https://github.com/DataDog/openfeature-js-client/pull/36)) [BROWSER]
- chore: remove env name param from request and add sdk details ([#34](https://github.com/DataDog/openfeature-js-client/pull/34)) [BROWSER]

## v0.1.0-preview.3

**Internal Changes:**

- Match RELEASE_TAG on preview to tag correctly. ([#31](https://github.com/DataDog/openfeature-js-client/pull/31))

## v0.1.0-alpha.15

**Internal Changes:**

- fix: browser-core dep ([#28](https://github.com/DataDog/openfeature-js-client/pull/28)) [BROWSER]

## v0.1.0-alpha.14

**Internal Changes:**

- add files to browser/core package.json to (hopefully) pack esm directory for import in shopist ([#26](https://github.com/DataDog/openfeature-js-client/pull/26)) [BROWSER]
- Add support for publishing preview releases. ([#25](https://github.com/DataDog/openfeature-js-client/pull/25))
- bump docs for alpha 13; required & optional init ([#24](https://github.com/DataDog/openfeature-js-client/pull/24))

## v0.1.0-alpha.13

**Internal Changes:**

- [FFL-888] feat: use fastly endpoints ([#22](https://github.com/DataDog/openfeature-js-client/pull/22)) [BROWSER]
- [FFL-887] Make application ID an optional param ([#21](https://github.com/DataDog/openfeature-js-client/pull/21)) [BROWSER]

## v0.1.0-alpha.12

**Internal Changes:**

- fix: preserve proxy protocol, add app key and api key to config ([#17](https://github.com/DataDog/openfeature-js-client/pull/17)) [BROWSER]

## v0.1.0-alpha.11

**Internal Changes:**

- docs: add lightweight documentation to README.md ([#14](https://github.com/DataDog/openfeature-js-client/pull/14))
- [FFL-450] Add exposures logging to EVP track ([#10](https://github.com/DataDog/openfeature-js-client/pull/10)) [BROWSER]

## v0.1.0-alpha.9

**Internal Changes:**

- drop extra changelog entry
- add subject attributes to exposure log [BROWSER]
- Revert "refactor: remove deprecated logging" [BROWSER]
- refactor: remove deprecated logging [BROWSER]
- feat: update timestamps to use unix format [BROWSER]
- test: add tests for exposures [BROWSER]
- chore: use jsdom test environment [BROWSER]
- [FFL-450] Add exposures logging to EVP track [BROWSER]
- chore: run format:fix ([#12](https://github.com/DataDog/openfeature-js-client/pull/12)) [BROWSER]
- fix: better package to directory mapping ([#11](https://github.com/DataDog/openfeature-js-client/pull/11))
- feat: Lerna multi package build setup similar to browser-sdk ([#9](https://github.com/DataDog/openfeature-js-client/pull/9)) [BROWSER]

## v0.1.0-alpha.8

**Public Changes:**

- ✨ Initial OpenFeature JS client implementation [CORE] [BROWSER]

**Internal Changes:**

- 👷 Set up monorepo structure with Lerna [CORE] [BROWSER]
- 🔧 Configure build system with TypeScript and Webpack [CORE] [BROWSER]
- ✅ Add initial test setup [CORE] [BROWSER]
