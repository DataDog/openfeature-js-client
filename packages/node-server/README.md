# Datadog OpenFeature Node.js Server Client

This package provides OpenFeature integration for Node.js server environments and is designed exclusively for internal Datadog use. Support is not provided for external organizations or third-party usage.

## Offline Initialization and Local Evaluation

`DatadogCoreProvider` evaluates locally supplied rules or precomputed assignments without fetching, polling, or initializing a tracer or uploader. It is exported from `/rules-based`; the root entry point remains protobuf-free.

Use the [configuration helpers](#standalone-configuration-helpers) to fetch and serialize server-distributed rules as `flags.json`. With a valid local snapshot, registration is synchronous and immediately ready; OpenFeature evaluation methods return promises.

```javascript
import { readFileSync } from 'node:fs'
import { OpenFeature } from '@openfeature/server-sdk'
import {
  configurationFromString,
  DatadogCoreProvider,
  fetchRulesConfiguration,
} from '@datadog/openfeature-node-server/rules-based'

const configuration = configurationFromString(readFileSync('flags.json', 'utf8'))
const provider = new DatadogCoreProvider({ configuration })
OpenFeature.setProvider(provider)
const client = OpenFeature.getClient()

const enabled = await client.getBooleanValue('checkout-enabled', false, { targetingKey: 'user-123' })
```

Refresh server-distributed rules without blocking evaluations against the active snapshot:

```javascript
const next = await fetchRulesConfiguration({ apiKey: process.env.DD_API_KEY, env: 'production' })
provider.setConfiguration(next)
```

Unlike the browser provider, Node requires a valid configuration at construction, throws `TypeError` for invalid replacements, and returns a full detached copy from `getConfiguration()`. Construction, `setConfiguration()`, and `getConfiguration()` synchronously copy the configuration and can block the event loop for large snapshots; keep them outside the per-request evaluation path. Failed fetches or invalid replacements leave the active configuration and provider status unchanged; handle refresh errors in the calling application. Mixed configurations prefer precomputed assignments when their context and experimentation opt-out policy match; otherwise, they use valid rules. Applications own refresh timing and ordering; snapshots do not expire automatically. Evaluation errors use the caller's default.

For a provider dedicated to one subject, such as a single-subject worker, use a [locally precomputed snapshot](#local-precomputation):

```javascript
import { precomputeConfiguration } from '@datadog/openfeature-node-server/rules-based'

const context = { targetingKey: 'user-123' }
const subjectProvider = new DatadogCoreProvider({ configuration: precomputeConfiguration(configuration, context) })
OpenFeature.setProvider('single-subject', subjectProvider)
const subjectClient = OpenFeature.getClient('single-subject')
const subjectEnabled = await subjectClient.getBooleanValue('checkout-enabled', false, context)
```

Helper-generated snapshots require the same evaluation context; a mismatch returns the caller's default with `INVALID_CONTEXT`. External snapshots without a stored context apply to every request, so retain the context for subject-specific assignments. Use rules for a shared provider serving multiple users, not per-user snapshot swaps. Keep server-distributed rules and their precomputed results on the server.

Tracking is off by default. Internal tracer integrations can use `createExposureTracking({ collectDependencyEvaluations: true })` and spread its `providerOptions` into the provider options without replacing the cache or sidecar. Attach `createHook(sink)` with `provider.hooks.push()` or, for a single client, `client.addHooks()`. Do not use global `OpenFeature.addHooks()`: the hook would also receive unrelated providers' evaluations. Dependency evaluation collection defaults to false and requires rules; precomputed snapshots track only the requested root flag. Alternatively, `exposureChannel` installs a hook. Use one sink per shared tracking state, registered once; dependency exposures go only to the first hook that finalizes them. Shared tracking state shares deduplication and configuration-generation resets. Initialize persistent supplied caches before constructing the provider. Supplied caches must invalidate their lookup state synchronously when cleared; deferred persistence must preserve later admissions. The integration owns telemetry opt-out, delivery, writer cleanup, and clearing supplied caches; provider shutdown clears only its own cache.

Both Node providers exclude `dd_assignment_token` from exposure attributes and exposure deduplication. Targeting in `DatadogNodeServerProvider` is unchanged.

Deduplication resets when the configuration kind or either capability's `createdAt` changes; rules without `createdAt` share one generation. Within a generation, value-only changes remain deduplicated, while changes to allocation key, variant key, or split serial ID are new exposures.

## Standalone Configuration Helpers

Requires Node.js 18 or newer. Fetch and parse rules without initializing a tracer or provider.

```javascript
import { fetchRulesConfiguration, configurationToString } from '@datadog/openfeature-node-server/rules-based'

// The server distribution channel is the default. Rules do not depend on an evaluation context.
const configuration = await fetchRulesConfiguration({ apiKey, env: 'production' })

// For browser bootstrap data, explicitly fetch client-distributed rules.
const clientConfiguration = await fetchRulesConfiguration({
  distributionChannel: 'client',
  clientToken,
  env: 'production',
  flagSelection: { tags: ['team:checkout'], keyPatterns: ['checkout-*'] },
})
const wire = configurationToString(clientConfiguration)
// Pass wire through the framework's safe SSR data serializer, not raw inline HTML.
```

**Only forward client-distributed configuration to the browser.** Serialization does not remove server-only flags. The client endpoint's access controls and opt-in requirements still apply.

Initialize the browser provider from the serialized configuration:

```javascript
import { configurationFromString, DatadogCoreProvider } from '@datadog/openfeature-browser/rules-based'
import { OpenFeature } from '@openfeature/web-sdk'

const provider = new DatadogCoreProvider()
provider.setConfiguration(configurationFromString(wire))
await OpenFeature.setProviderAndWait(provider, context)
```

The returned `FlagsConfiguration` is **not** the legacy UFC JSON accepted by `DatadogNodeServerProvider.setConfiguration()`. Importing that provider from the root entrypoint does not load the protobuf decoder.

### Precomputed Fetching

Fetch client-distributed assignments from Datadog for one context without loading
the protobuf decoder, initializing a provider, or recording tracking events:

```typescript
import { configurationToString, fetchPrecomputedConfiguration } from '@datadog/openfeature-node-server'

const configuration = await fetchPrecomputedConfiguration({
  distributionChannel: 'client',
  clientToken,
  env: 'production',
  context,
  clientFingerprint,
  flagSelection: { tags: ['team:checkout'], keyPatterns: ['checkout-*'] },
})
const wire = configurationToString(configuration)
```

The helper is also exported from `/rules-based`. Both entry points export the same
`ConfigurationFetchError` class, so `instanceof` works with either import.
The root parser and serializer handle only precomputed configurations; use
`/rules-based` to retain rules.

`distributionChannel: 'client'` is required in this draft. The endpoint does not
support server-distributed flags or API-key authentication; those are deferred.

Forward the browser's opaque `getClientFingerprint()` string unchanged as
`clientFingerprint`. Omission or a valid fingerprint with no supported capabilities uses the plaintext
baseline, not the Node SDK's capabilities. Unknown or unimplemented capabilities
are ignored. Datadog controls its encoding rollout: an encoding-capable client can
receive plaintext. A response using an encoding the target did not advertise is
rejected with `ConfigurationFetchError` (`decode`).

The helper decodes the SDK-owned wire internally. The target SDK fingerprint is used
locally to validate response compatibility. When it advertises dependent-flag support,
the helper adds `cap_dependent-flags-variant-key=v1` to the origin query; target
capabilities are not forwarded in a header. The request source still identifies the
requesting Node SDK.

`flagSelection` optionally requests flags matching any of the `tags` or whole-key
glob `keyPatterns`. The helper trims, deduplicates, and sorts each list, then sends
it in the JSON body's `data.attributes.flag_selection` (`tags` and `key_patterns`).
Each list accepts at most 31 distinct nonempty values of at most 200 UTF-8 bytes each.
An empty selection requests all flags. An invalid or over-limit selection is not
sent; the full configuration is requested and `logger.error()` reports why.
`logger` defaults to `console` and also reports a server-ignored selection through
the `DD-Flag-Selection-Ignored` response header. Logger failures do not stop fetching.
The rules-fetch URL size limit does not apply to this POST-body selection.

Selection is best-effort, not an access-control boundary. The helper preserves
the server's returned assignments without filtering them locally. When selection
is applied, omitted flags return the receiving provider's default value with
`FLAG_NOT_FOUND`; select every flag the client evaluates.

`site`, `fetch`, `timeoutMs` and `signal` follow the rules-fetch transport
conventions below. Optional `applicationId` maps to `dd-application-id`.
The helper snapshots a JSON-compatible context and binds the returned assignments
to it. Malformed context, fingerprints (including unsupported wire versions), or other options fail with `invalid_options`
before any request. Use the same context when initializing the receiving provider.
There is no polling, retry, tracking or automatic server fallback.

`experimentationOptOutMode` accepts `disabled` (default), `immediate`, or
`future_experiments_only`, matching local precomputation. For an opted-out context,
the helper sends the effective policy and requires the response to acknowledge it;
future-only mode also requires a matching cutoff timestamp. With opt-out enabled,
an invalid timestamp fails with `invalid_options` before fetching, and a missing or
mismatched acknowledgment fails with `decode`. Initialize the receiving provider with the same
context and opt-out mode. This option does not change the existing Node provider's
supported modes.

### Rules Fetch Options and Errors

- `distributionChannel` selects the configuration channel to fetch, not where the helper runs. It defaults to `server`; use `client` when preparing configuration for browser or mobile SDKs.
- `flagSelection` optionally requests flags matching any of the `tags` or whole-key glob `keyPatterns`. Both distribution channels support selection; omitting it requests the full configuration.
- `site` defaults to `datadoghq.com`.
- `fetch` overrides global Fetch. Custom transports must honor `signal` and `redirect: 'manual'`; redirects are rejected to protect credentials.
- `logger` reports dropped or server-ignored selections through `error(message)`. It defaults to `console`; provide your application's logger to route these diagnostics elsewhere.
- `timeoutMs` defaults to `5000` and covers the request and response-body read. `signal` supports caller cancellation and earlier deadlines.
- Failures throw `ConfigurationFetchError` with a `code` and, for HTTP errors, `status`. Timeouts use `timeout`; other caller cancellations use `cancelled`.

Applications own retries, polling, storage, tracking, and fallback.

### Local Precomputation

`precomputeConfiguration(configuration, context, options?)` evaluates parsed rules locally for one context and returns a precomputed-only `FlagsConfiguration`. It reuses the shared evaluator without initializing a provider or tracer, fetching, polling, or emitting tracking events. Parsing, fetching, and serialization remain separate building blocks.

```typescript
import {
  configurationToString,
  fetchRulesConfiguration,
  precomputeConfiguration,
} from '@datadog/openfeature-node-server/rules-based'

const rules = await fetchRulesConfiguration({
  distributionChannel: 'client',
  clientToken,
  env: 'production',
})
const context = { targetingKey: user.id, country: user.country }
const precomputed = precomputeConfiguration(rules, context, {
  flagSelection: { keyPatterns: ['checkout-*'] },
  onEvaluationError: ({ flagKey, errorCode }) => {
    console.warn('Flag evaluation failed during precomputation', { flagKey, errorCode })
  },
})
const wire = configurationToString(precomputed)
// Send wire through the framework's safe SSR serializer and use the same context in the browser.
```

You can also pass rules parsed with `configurationFromString()` or `configurationFromRulesBinary()`. The existing browser initialization example above accepts the resulting wire. A configuration containing both capabilities is evaluated using its rules, not its existing precomputed assignments.

- The helper captures one evaluation time and a detached JSON-compatible context. Recompute when rules or context change; a precomputed-only provider cannot reevaluate rules for a different subject. Dates, undefined values, nonfinite numbers, custom class instances, and cycles are not portable context values and are rejected.
- Complete successful assignments are included in `attributes.flags`. A failed dependency graph root is retained in `attributes.flagEvaluationErrors` so receivers can return the caller's default with the original error; ordinary flag failures remain absent and are reported only through `onEvaluationError`. A flag with no matching assignment is not included in the precomputed response. This is Datadog's assignment-only format, not an OFREP bulk response.
- `onEvaluationError` receives the flag key and error code for each evaluation failure after the entire snapshot has been computed. It receives no context, values, or raw error messages; no-assignment outcomes do not invoke it. Exceptions thrown by the callback propagate.
- Missing or malformed rules, invalid contexts, and invalid options throw `ConfigurationPrecomputeError` with `invalid_configuration`, `invalid_context`, or `invalid_options`, respectively. A valid configuration with no flags produces an empty, context-bound snapshot.
- `flagSelection` supports only `keyPatterns` for local precomputation: source rules do not contain tag metadata. Patterns match the whole flag key, case-sensitively, with only `*` special; any matching pattern selects the flag. Patterns use the same Unicode whitespace trimming, deduplication, and limits as fetch selection (31 distinct nonempty patterns, 200 UTF-8 bytes each). Omitted selections and selections with no nonempty `keyPatterns` include all assignments; a `null` selection is also treated as absent at runtime. No matches produce an empty snapshot. Any defined `tags` value, including `[]` or `null`, malformed selections, and selections over a limit throw `invalid_options`, rather than falling back to all flags. Tags are also rejected by the TypeScript type.
- Selection chooses the initial root flags without modifying the source rules. Precomputation also includes the transitive configured prerequisite assignments needed by those roots, even when their keys do not match. `onEvaluationError` reports failures across the selected-root and prerequisite closure. A shared rules snapshot can be reused with different selections; local selection cannot restore flags absent from that snapshot.
- Values (including scalar/null JSON), variants, reasons, allocation keys, serial IDs, exposure-logging intent, raw split features, environment, and configuration consent are retained. Source rules and their ETag are not forwarded; the rules ETag is not a validator for this context-specific output. Precomputation itself does not record an exposure.
- The helper's `experimentationOptOutMode` accepts `disabled` (default), `immediate`, or `future_experiments_only`. Enabled modes use the context's `dd_experimentation_opt_out_at` timestamp and preserve the effective policy in `evaluation_options`. When precomputing for Node's `DatadogCoreProvider`, use `disabled` or `immediate` and configure the provider with the same mode; snapshots acknowledging `future_experiments_only` return `INVALID_CONTEXT`.
- Pass the target SDK's opaque `clientFingerprint` to let the Node helper select a supported encoding and generate its salt. Keys in both top-level maps are hashed. Each nested prerequisite key is encrypted and authenticated using the plaintext root key; a capable receiver uses the caller's root key to decrypt it and hashes the recovered parent key for the top-level lookup. Omitting the fingerprint preserves plaintext prerequisite keys. The fingerprint is consumed locally and is not forwarded to the Datadog origin request.

To prepare output for a particular browser SDK, send the opaque string returned
by its `getClientFingerprint()` getter to your application server. For example,
in the browser:

```typescript
import { getClientFingerprint } from '@datadog/openfeature-browser'

const requestBody = JSON.stringify({ clientFingerprint: getClientFingerprint() })
```

On the Node server, read that string from the request and pass it unchanged to the helper.
Using a Web `Request` with the JSON body above:

```typescript
async function precomputeForClient(request: Request) {
  const { clientFingerprint } = await request.json()
  const precomputed = precomputeConfiguration(rules, context, { clientFingerprint })
  return configurationToString(precomputed)
}
```

Your application chooses its own client-server transport. Read compatibility from
the target browser SDK, not from a browser SDK installed on the Node server.

Omitting the fingerprint, or providing a valid fingerprint with no supported capabilities,
preserves plaintext output. With `assignment-encoding-flag-key-256-v1`, the Node
helper uses the shared core encoder to hash flag-map keys with a fresh random
salt and records `obfuscated: true` and the encoding descriptor. Values and
telemetry metadata are unchanged. The browser still evaluates the original keys.
The SDK-owned wire includes a format version, SDK name/version, and capabilities.
Do not parse or construct it in application code. Malformed fingerprints and
unsupported wire versions throw `ConfigurationPrecomputeError` with `invalid_options`.
Unknown capability strings and future optional wire fields are ignored. SDK identity
is metadata, not authentication or a substitute for capability negotiation.
The Node SDK's own capabilities are never substituted for the client's.
This option is specific to the Node helper; the runtime-agnostic core helper
continues to return plaintext assignments.

**Precomputation is not an access-control boundary.** For client-directed SSR output, use client-distributed rules or an explicitly reviewed client-safe policy. Do not expose server-only flags or private context attributes merely because the rules were removed. Select a context that is safe to send to that client.

### Flag Selection

Selection reduces the configuration payload fetched from the backend, including configurations prepared for SSR. Values are trimmed, deduplicated, and sorted by UTF-8 bytes using the same canonicalizer as the browser SDK. Each list accepts up to 31 distinct nonempty values, and each value can be at most 200 UTF-8 bytes. The helper sends repeated `selected_flag_tags` and `selected_flag_key_patterns` query parameters with RFC 3986 percent-encoding.

Selection is best-effort, matching the browser SDK. Malformed or over-limit selections are not sent, and the full configuration is requested instead. This also applies to errors while reading or encoding selection values and to selections that would make the URL exceed 8192 bytes. The helper logs one error per fetch explaining the reason and limit, without including selection values or credentials. Empty selections request the full configuration without logging an error.

The backend may also ignore selection and return the full configuration. When a selection was sent and a successful response includes a nonempty `DD-Flag-Selection-Ignored` header, the helper logs one error containing the server's reason before parsing the response. These fallbacks do not reject the fetch. Exceptions thrown by a custom logger do not interrupt configuration loading. No provider, tracer, or telemetry pipeline is initialized for these diagnostics.

When the backend applies a selection, flags outside it are absent from the returned configuration. A browser provider initialized from that wire returns the caller's default value for those flags, with `FLAG_NOT_FOUND` in the evaluation details. Select every flag the page evaluates.

**Selection is not an access-control boundary.** The helper returns the configuration supplied by the backend without filtering it locally. Continue to use the client distribution channel for anything forwarded to a browser or mobile SDK.

## Per-subject experimentation opt-out

Set the `experimentationOptOutMode` provider option to `ExperimentationOptOutMode.Immediate`.
The supported modes are `Disabled` (the default) and `Immediate`. `FutureExperimentsOnly` is not supported by this provider. Unsupported mode values throw during provider construction.
The provider uses the explicit option only. When using `dd-trace-js`, the tracer owns
`DD_FEATURE_FLAGS_EXPERIMENTATION_OPT_OUT_MODE` and passes the resolved mode to this provider.

```typescript
import { DatadogNodeServerProvider, ExperimentationOptOutMode } from '@datadog/openfeature-node-server'

const provider = new DatadogNodeServerProvider({
  exposureChannel,
  experimentationOptOutMode: ExperimentationOptOutMode.Immediate,
})
// Supply the customer's stored preference with each evaluation.
const context = {
  targetingKey: athlete.id,
  ...(athlete.experimentationOptOutAt ? { dd_experimentation_opt_out_at: athlete.experimentationOptOutAt } : {}),
}
```

Use the shared timestamp subset: `YYYY-MM-DDTHH:mm:ss`, optionally followed by a decimal fraction, then `Z` or a numeric `±HH:mm` offset. Lowercase `t` and `z` are accepted. Fractions beyond nine digits are truncated without rounding. Calendar fields must be valid, seconds must be `00`–`59`, and both the written and normalized UTC year must be `0000`–`9999`. Whitespace, named time zones, compact offsets, Unicode signs, and leap seconds are rejected.

In immediate mode, any valid timestamp excludes the subject immediately, including a future timestamp.
The evaluator skips exposure-logging allocations before targeting and randomization, then tries ordinary allocations in order.
If none match, it returns the application's default value.
An invalid attribute returns `INVALID_CONTEXT` and the application default.
Disabled mode ignores the attribute.
Evaluation telemetry remains independent.
Immediate withdrawal can change an enrolled subject's experience; account for this in experiment analysis.

## Diagnostic observations for integrations

Pass `onDiagnostic` in the `DatadogNodeServerProvider` options to receive initialization outcomes and
configuration-fetch errors. Initialization timing starts when `initialize()` is called.
The provider measures initialization duration and configuration arrival. It reports `ready`, `failed`, or
`incomplete` when closed while waiting for configuration. The callback can return a promise; delivery is never
awaited. Synchronous errors and rejected callback promises do not affect provider behavior.
Without a callback, diagnostic measurement is disabled.

An integration that polls for configuration calls `reportConfigurationFetchStart()` once before each sequential
poll and `reportConfigurationFetchResult(success)` after the poll completes, including its retries. Do not report
cancellation as a failed fetch. Configuration-fetch errors are reported only after initialization finishes.
Startup fetch failures are covered by the initialization observation. Each later outage is reported once, with at
most one error report per minute per provider. If a new outage starts during the cooldown, a later failed poll
reports it after the cooldown ends. A successful fetch allows the next outage to be reported.

The callback receives an `SDKDiagnostic` observation with a timestamp, event type, and initialization or error
fields. The integration supplies SDK, service, and environment identity and handles buffering and delivery.
The provider does not send network requests for diagnostics. Call `onClose()` and await its result before closing
the delivery mechanism so an initialization result already in progress can be reported.

After `onClose()`, the provider reports no further diagnostics, even if it is initialized again.

### Offline core provider

`DatadogCoreProvider` accepts the same `onDiagnostic` callback and emits the same `SDKDiagnostic` observations.
Timing starts inside its constructor and includes snapshot validation and provider setup. A valid snapshot records
`configuration_received`; completed setup reports `ready`. Failed construction reports `INIT_FAILED` and throws the
original constructor error. Fetching or parsing completed before construction is outside these timings.

Observations are delivered synchronously during construction. Start diagnostic delivery before constructing the
provider so the first observation can be buffered. Callback promises are not awaited, and callback errors do not
affect construction. The provider has no `initialize()` method and remains ready on synchronous OpenFeature
registration. It starts no fetch, poll, or uploader. Without `onDiagnostic`, measurement is disabled.

Caller-owned refresh uses the same `reportConfigurationFetchStart()` and `reportConfigurationFetchResult(success)`
methods as `DatadogNodeServerProvider`. Report one start per sequential refresh attempt, including its retries, and
report the final fetch result. Do not report cancellation as failure. Report fetch success separately from applying
the configuration: invalid replacements and evaluation errors are not fetch failures. A failed refresh leaves the
active snapshot available. The shared outage suppression and cooldown rules above apply.

Successful replacements do not emit another initialization observation. `onClose()` stops diagnostics permanently;
await it before closing diagnostic delivery. Synchronous construction has already succeeded or failed, so closing
the core provider does not create an incomplete initialization observation.

## End-user license agreement

https://www.datadoghq.com/legal/eula
