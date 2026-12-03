# Datadog OpenFeature Browser

## Installation

```bash
npm install @datadog/openfeature-browser
```

## Quick Start

The main entry point is `DatadogProvider`, which is a provider for the [OpenFeature Web SDK](https://openfeature.dev/docs/reference/technologies/client/web/).

```javascript
import { DatadogProvider } from '@datadog/openfeature-browser'
import { OpenFeature } from '@openfeature/web-sdk'

// Initialize the provider
const provider = new DatadogProvider({
  applicationId: 'your-datadog-application-id',
  clientToken: 'your-datadog-client-token',
  trackExposures: true,
  enableFlagEvaluationTracking: true,
  site: 'datadoghq.com',
})

// Set the provider
await OpenFeature.setProviderAndWait(provider)

// Get a client and evaluate flags
const client = OpenFeature.getClient()
const flagValue = await client.getBooleanValue('my-flag', false)
```

## Configuration

```javascript
const provider = new DatadogProvider({
  // Required
  clientToken: 'pub_...', // Your Datadog client token
  site: 'datadoghq.com', // Datadog site (datadoghq.com, datadoghq.eu, etc.)
  env: 'production', // Environment

  // Optional Datadog configuration
  service: 'my-service', // Service name
  version: '1.0.0', // Application version
  applicationId: 'app-id', // Your application ID for RUM attribution

  // Enable exposure logging to Datadog (default: true)
  trackExposures: true,

  // Enable flag evaluation tracking
  enableFlagEvaluationTracking: true,

  // Optional Fetch-compatible implementation for flag configuration requests
  flagConfigurationFetch: globalThis.fetch,
})
```

The custom Fetch implementation applies only to flag configuration requests. Exposure and flag-evaluation intake
requests use their existing transports. It receives the provider-generated `RequestInit`, including Datadog
authentication and any configured custom headers, and may route or transform the request as needed.

### Usage attribution

When `applicationId` is set, precomputed and rules-based configuration requests send it in the `dd-application-id`
header, so Usage Attribution can split Feature Flags usage by `application.name`. The standalone
`fetchPrecomputedConfiguration` and `fetchRulesConfiguration` helpers accept the same option. A `customHeaders`
entry with that name, in any letter case, replaces the SDK value. With `overwriteRequestHeaders: true`, the header is
not sent.

When `service` is set, both requests also send it in the `dd-service` header, so Usage Attribution can split usage
by `service`. The value is sent as `fetch` sends it: as configured, without leading or trailing spaces. Datadog
decides which values it keeps, and normalizes them like other tags: `Checkout-API` is shown as `checkout-api`. If
`fetch` rejects the value (for example one with a line break or with `支付`), no header is sent, and the request still
goes out. There is no default service: without `service`, no header is sent. Apps that use Datadog RUM should pass
the same `service` to the flags provider, so usage splits the same way. A `customHeaders` entry for `dd-service`, in any letter case, replaces the SDK value.
Requests through `flaggingProxy` do not send `dd-service` by default. Proxy owners can opt in
through `customHeaders`. The proxy must forward the header and, for cross-origin requests, allow it in its CORS
response before enabling it.

### Evaluation telemetry privacy

Flag-evaluation telemetry uses the `observeFullEvaluationData` setting from the configuration used
for each evaluation. Only boolean `true` enables full data. Otherwise, nonempty valid targeting keys
are sent as `sha256_` followed by the lowercase SHA-256 digest of their exact UTF-8 bytes, and
`context.evaluation` is omitted. Empty keys remain empty; absent or malformed keys are omitted
without losing the evaluation count. Datadog service/RUM metadata is retained.

Cached configurations retain their setting until a normal refresh succeeds. A refresh does not
change evaluations already queued for upload. Older configurations without the setting use protected
telemetry. With full data enabled, evaluation context is copied before buffering.

In both modes, telemetry errors contain stable codes rather than exception messages; unknown errors
use `GENERAL`. Setting `enableFlagEvaluationTracking: false` still disables this telemetry entirely.
The privacy setting does not change evaluation inputs, assignments, exposure logging, or RUM callbacks.

### Request Timeouts and Retries for npm Consumers

The npm package provides Fetch-compatible wrappers for adding a timeout and retries. The CDN bundle does not expose
these helpers. The wrappers preserve the provider's cancellation signal and can be composed:

```javascript
import { DatadogProvider, withRetry, withTimeout } from '@datadog/openfeature-browser'

const customFetch = withRetry(withTimeout(globalThis.fetch, 5_000), 1)

const provider = new DatadogProvider({
  clientToken: 'pub_...',
  env: 'production',
  flagConfigurationFetch: customFetch,
})
```

Here, each attempt has a five-second timeout and `1` allows one retry after the initial request. The timeout includes
response-body download. The wrapper buffers the response body and is intended for flag configuration responses. A
timeout of `0` disables the timer. Valid timeout values end at `2_147_483_647`. Retry counts range from `0` to `10`.
`withRetry` uses randomized exponential backoff for Fetch `TypeError` failures, timeout failures, HTTP 408, and HTTP
5xx responses. On HTTP 503, a valid `Retry-After` value up to 30 seconds is treated as a minimum delay before jittered
backoff is added; responses that request a longer delay are not retried. It does not retry HTTP 429. Browsers report
network, CORS, and CSP failures as `TypeError`, so the wrapper cannot separate those causes. For timeout only, pass
`withTimeout(globalThis.fetch, 5_000)` directly as `flagConfigurationFetch`.

### Response signing (experimental)

Experimental. Response signing is in preview and works only on the Datadog staging site. The API can change or be
removed in a minor release, based on customer feedback. The option is `experimentalResponseSigning`.

The SDK does not send `X-stream` in any mode. The edge selects the transport. When the edge signs a response,
it buffers that response itself. A staging edge without this buffering returns no proof:
`required` then fails closed with reason `missing-proof`, and `observe` accepts the response as unverified.

Response signing is opt-in and defaults to `off`. Use `observe` to attempt verification while accepting ordinary valid
assignments, or `required` to admit only verified responses.

With a bundler, the signing code is in a separate entry point, `@datadog/openfeature-browser/signing`. Call
`enableResponseSigning()` from it once, before you create a provider or call `fetchPrecomputedConfiguration` with
`experimentalResponseSigning`. An app that never imports this entry point loads no signing code. Without the call:

- `off` works as before.
- `observe` logs one warning, sends unsigned requests, and does not verify flags.
- `required` fails at construction with `Response signing is not enabled. ...`, and sends no assignment request.

The CDN bundle (`datadog-openfeature-browser.js`) calls `enableResponseSigning()` itself, so CDN users need no change. Existing authentication,
HTTP errors, JSON validation, and experimentation opt-out checks still apply.

Response signing is staging only: it is available only on the Datadog staging site, `site: 'datad0g.com'`.
Production is not supported yet. This SDK version bundles no production root and no production EKU.
Production support comes in a later release. On every other site, including the default site:

- `observe` has no effect. The SDK logs one warning, sends the ordinary request without signing headers,
  and does not verify flags.
- `required` fails closed. The SDK logs one error at initialization and sends no assignment request.
  The provider enters its error state. Every fetch fails with the same error,
  `Flag response signing failed (unsupported-site): ...`, and evaluations return the default value.
  To load flags on that site, remove `required` or use `observe`.

```typescript
import { DatadogProvider } from '@datadog/openfeature-browser'
import { enableResponseSigning } from '@datadog/openfeature-browser/signing'

enableResponseSigning()
const provider = new DatadogProvider({
  clientToken: '<client-token>',
  site: 'datad0g.com',
  env: 'staging',
  experimentalResponseSigning: { mode: 'observe' },
})
```

`DatadogProvider.responseSigningVersion === 1` identifies support at runtime.
`trustedRootCertificates` accepts at most four standard padded base64 DER public
root certificates fixed at initialization. It is a draft option for dogfood and tests.
The only bundled root is the public staging root, `CN=Datadog Customer Signing Root CA - staging`
(SHA-256 of the DER `0e469f3cecc9cd51fd64373879636540512d56e99eecd70361c78b98c47ea934`).
The SDK bundles **no production root**. Never obtain trust anchors from an assignment response. In required mode, `new DatadogProvider(...)` throws immediately
if no trusted root is available, before any network request.
On the staging site, when no trusted root is available for the endpoint, observe mode logs one `missing-anchor` warning, sends ordinary
requests without signing headers, and does not load the verifier. Observe mode also accepts unsigned or invalidly signed responses without calling
them verified. Verification error messages contain no token, context, response, or certificate data.

Required-mode verification failures use OpenFeature error code `GENERAL`.
`PROVIDER_ERROR` events include the failure message, in the format
`Flag response signing failed (<code>): <what failed>. <fix hint>.` For example:
`Flag response signing failed (missing-proof): The response has no signature headers. A proxy, CDN or custom endpoint removed the signature headers, or the organization is not enrolled.`
iOS, Android and the browser use the same reason codes:

| Code                   | What failed                                                                    | Fix hint                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `unsupported-request`  | The SDK cannot sign this request shape                                         | Use the default flags endpoint and request options                                                 |
| `unavailable-crypto`   | The platform crypto API is not available                                       | Use a secure (HTTPS) context                                                                       |
| `missing-anchor`       | No trusted root is configured for this site                                    | Use the default staging endpoint without flaggingProxy, and leave trustedRootCertificates unset    |
| `missing-proof`        | The response has no signature headers                                          | A proxy, CDN or custom endpoint removed the signature headers, or the organization is not enrolled |
| `invalid-proof`        | The signature headers are present but not valid                                | A proxy or CDN changed the response headers                                                        |
| `response-too-large`   | The body is larger than the signed size limit                                  | Contact Datadog support                                                                            |
| `invalid-certificate`  | The certificate chain does not chain to the pinned root, or a chain rule fails | The response did not come from Datadog, or the network intercepts TLS. Contact Datadog support     |
| `invalid-signature`    | The signature does not match the request and response                          | The response changed in transit                                                                    |
| `expired-proof`        | The proof is expired or not yet valid                                          | Check the device clock                                                                             |
| `unsupported-site`     | Signing is not available on this Datadog site                                  | Response signing supports only the staging site in this release. Production is not supported yet   |
| `verifier-unavailable` | The response signing verifier did not load (browser only)                      | Check that the page can load the SDK chunk files                                                   |

`revoked-certificate` (draft) keeps the message `Response signing: revoked-certificate`.
When no usable verified configuration remains, evaluation details return the default value,
reason `ERROR`, error code `GENERAL`, and the verification failure message.
In `required` mode, one verification failure emits one `PROVIDER_ERROR` event. The OpenFeature SDK emits it when
`initialize` or `onContextChange` rejects. The event has the failure message but no `errorCode`, because the SDK
copies only the message. With `expireVerifiedFlags: true`, proof expiry outside these calls emits `PROVIDER_ERROR`
with error code `GENERAL`. By default, it moves the provider to `STALE` and emits `PROVIDER_STALE`. At the end of
`maxStaleAge`, it moves the provider to `ERROR` and emits `PROVIDER_ERROR`.
Observe-mode verification failures do not emit provider errors or change successful evaluation reasons.
On the staging site, observe mode logs one warning for each reason code, in the format
`Flag response signing failed (<code>): <what failed>. <fix hint>. Flags are not verified.`
There is no separate verification callback.

On the staging site, the resolved assignment endpoint selects the bundled
**public staging root** automatically. Signing still defaults to off.
The current catalog recognizes exactly `https://preview.ff-cdn.datad0g.com`.
A `flaggingProxy` override takes precedence over `site` for requests and trust, but
not for the staging gate: a production `site` behind a proxy follows the off-staging rules above.
Unknown origins, HTTP, nonstandard ports and URLs containing credentials receive
no bundled root. `trustedRootCertificates` explicitly replaces the catalog roots
(including when empty), for custom proxies and tests. Additional Datadog aliases
and production site roots must be provisioned before they enter the catalog.

A response carries its leaf certificate and one to three intermediate certificates
in `x-datadog-feature-flags-signing-chain`. Rotating the leaf or any intermediate
under the unchanged trusted root requires no SDK update or prior rotation history.
The SDK pins only the root. It does not pin or cache a leaf or an intermediate.
The leaf must carry the Feature Flags assignment-signing extended key usage
(staging placeholder `1.3.6.1.4.1.99999.1.1`) and must not carry anyExtendedKeyUsage.
Every certificate, including the root, must satisfy `notBefore <= now < notAfter`,
and each certificate validity must lie inside the validity of its issuer. The
SDK verifies the chain, exact request and response bytes, nonce, effective client
token, the covered request and response headers, and the original proof lifetime (at most five minutes).
Signed requests require HTTPS and reject redirects. A custom fetch implementation
must preserve the generated URL, body and headers and the exact returned bytes.
Proxies must support the signing request headers and expose the proof headers in CORS (see below).

#### Protocol: RFC 9421 profile

Response signing v1 is the FFE profile of RFC 9421 HTTP Message Signatures (ffe-system-test-data
`response-signing/v1/PROFILE.md`). Its tag is `datadog.feature-flags.precomputed-assignments.v1`. Debug logs call it
`v1`. It replaces the earlier custom transcript prototype, which the SDK no longer sends or accepts. This protocol
number is independent of X.509 v3 certificate encoding.

- The request has `Accept-Signature` (label `ffe`, a new 16-byte nonce from `crypto.getRandomValues`, the `tag`
  and `alg`) and `Content-Digest` (SHA-256 of the exact request body).
- The response proof is `Signature-Input` and `Signature` (label `ffe`), with the leaf, chain and
  `x-datadog-feature-flags-content-digest` headers. The signature is raw `r || s`, 64 bytes, and must be low-s
  (`s <= n / 2`). A high-s signature fails with `invalid-proof` (rule `signature-high-s`).
- The SDK builds the signature base from its own copy of the request and from the response. It never uses a base
  that the server sends, and it never logs the base.
- The SDK acts on `dd-flag-selection-ignored` and `x-datadog-feature-flags-minimum-leaf-not-before` only when the
  signature covers them.
- CORS: a cross-origin page needs `Accept-Signature` and `Content-Digest` in `Access-Control-Allow-Headers`. It
  also needs `Signature-Input`, `Signature`, `x-datadog-feature-flags-content-digest`,
  `x-datadog-feature-flags-signing-certificate`, `x-datadog-feature-flags-signing-chain`,
  `x-datadog-feature-flags-signing-skipped`, and each covered act-on header in `Access-Control-Expose-Headers`. A header that is not exposed is absent for the SDK, so the response
  fails with `missing-proof` or `invalid-proof`.
- Fetch joins repeated response field lines with `, `. So the SDK rejects a comma in a covered response header,
  except in the chain.
- When the edge does not sign a response, it can send `x-datadog-feature-flags-signing-skipped: <reason>`. This
  header is not signed, so the SDK never acts on it. After a failed verification, the SDK reports the value in the
  `signing.skipped` debug event. In `observe` mode it also sends the value in SDK telemetry. A value that is not a
  short lowercase token is reported as `invalid-value`.

Failures use the shared reason codes above. Debug logs (`signing.failed`) also report a fixed rule code in
`rule`. These are the corpus `rejection_reason` values:

| Reason code           | Rule codes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unsupported-request` | `accept-signature`, `request-digest`, `duplicate-request-header`, `request-header-not-ascii`, `combined-semantic-header`, `request-shape` (browser only: not HTTPS, not POST, or too large)                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `missing-proof`       | `missing-proof`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `invalid-proof`       | `response-status`, `signature-input-syntax`, `signature-syntax`, `duplicate-proof`, `component-not-allowed`, `component-duplicate`, `required-component-missing`, `request-header-not-covered`, `parameter-unknown`, `parameter-alg`, `parameter-tag`, `parameter-nonce`, `parameter-keyid`, `parameter-created`, `parameter-expires`, `certificate-base64`, `certificate-size`, `chain-count`, `chain-encoding`, `covered-component-absent`, `header-value-not-ascii`, `combined-response-header`, `minimum-leaf-not-before-syntax` (browser only), `response-digest-syntax`, `signature-length`, `signature-encoding`, `signature-high-s` |
| `expired-proof`       | `response-time`, `certificate-time`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `invalid-certificate` | `chain` (browser only: one code for the chain rules)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `revoked-certificate` | `leaf-floor`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `invalid-signature`   | `response-digest`, `signature-mismatch`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `response-too-large`  | `response-too-large`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Each allowed request header that the SDK sends must be covered with `;req`, including `DD-Assignment-Token` and
`dd-service`. The SDK acts only on covered response headers. On a signed request, the provider reports
`DD-Flag-Selection-Ignored` only from a verified response that covers it. When observe-mode verification fails, the
provider does not report it. A proxy that changes or removes a covered header breaks verification.

The browser provider has no default initialization timeout. In `required` mode, initialization waits for a
verified response, so a slow edge delays the provider for as long as the request takes.

Verification requires an accurate device clock and uses the browser's `Date.now()`.
The verifier does not use a time earlier than two floors:

- The build floor: a fixed time in each SDK release, set at or before the release date.
- The high-water mark, for each trust anchor. Each fully verified response can raise it to its `issued-at` or to
  the device clock plus 30 seconds, whichever is earlier. The SDK stores it in `localStorage` (in memory only when
  storage is not available).

So the verifier uses `max(Date.now() / 1000, build floor, high-water mark)`, in Unix seconds, as the current time for
the proof and for each certificate. A device clock that is set back cannot make a proof valid again when the proof
expired before the high-water mark. It also cannot make a leaf valid again when the leaf expired before the
release. These failures use `expired-proof`.
Proofs issued more than 30 seconds ahead of that time fail verification with `expired-proof`.
Proofs at or past their expiry time also fail with `expired-proof`; there is no expiry grace period.
In a page, the provider also measures the time since verification with `performance.now()`. A proof expires when
the later of the verification time and `issued-at`, plus that time, reaches `expires-at`, even if the wall clock moves
back.
Verified flags stay current after the clock moves back by at most 30 seconds. After a larger backward step, the
provider handles the proof as expired (see below). When the clock returns into the proof's validity window before
the deadline, the provider returns to its state before the expiry and emits the matching event. After the provider
sees the deadline, on the wall clock or on the monotonic clock, a clock change does not make that proof current
again. Only a new verified response does.

The `observe` and `required` modes load the verifier as a separate script chunk. The default mode, `off`, and
sites other than staging do not load it. With the CDN bundle, serve the `chunks/` directory next to
`datadog-openfeature-browser.js`, and let the page load scripts from that location. When the page runs the bundle
without a script URL, for example as an inline script, the SDK loads the chunk relative to the page. If the chunk does not load,
`observe` sends the request without signing, and `required` sends no assignment request and fails with
`Flag response signing failed (verifier-unavailable): ...`. A request waits at most 5 seconds for the chunk.
After that time the SDK handles the chunk as not loaded. A chunk that loads later serves the next fetch.
The SDK tries to load a failed chunk again on the next fetch.

CDN users of the chunked bundle:

- The main file has a fixed name, and the chunk file names contain a content hash. A main file cached at a mutable
  URL can request chunks that a newer upload replaced. Serve each release from an immutable versioned directory
  that holds both `datadog-openfeature-browser.js` and its `chunks/` directory. Alternatively, keep old chunks at
  the shared path for as long as cached main files can reference them. A version in a query string or in the file
  name alone is not sufficient.
- The chunk loads without Subresource Integrity. An `integrity` attribute on the main script does not cover the
  verifier code.
- A Content Security Policy without `strict-dynamic` must allow scripts from the chunk location.

Required mode uses only verified memory for the same provider and full evaluation
context. It does not read bootstrap or persistent configurations and never retries
unsigned. It persists no flag data: after a restart, flags are defaults until the first verified response.

At the expiry of the last verified proof, the behavior depends on `expireVerifiedFlags` and `maxStaleAge`
(required mode only):

- `expireVerifiedFlags: false` (default): the provider keeps serving the verified flags for at most `maxStaleAge`.
  It changes from `READY` to `STALE` and emits one `PROVIDER_STALE` event per expiry episode. A refresh that fails
  keeps the verified values. The application decides whether to refetch. In this time, a network attacker can block
  refreshes and keep the flags at their last verified values. The attacker cannot forge values.
- `maxStaleAge` (milliseconds, default `28800000`, 8 hours): the longest time in `STALE` after expiry. The SDK
  measures it with `performance.now()` from the expiry. It also ends it when the device clock passes `expires-at`
  plus `maxStaleAge`, so a device clock that is set back cannot extend it. After it, the provider behaves as with
  `expireVerifiedFlags: true`: it changes from `STALE` to `ERROR`, emits one `PROVIDER_ERROR` event, and returns
  defaults until a new verified response arrives. `maxStaleAge: 0` is the same as `expireVerifiedFlags: true`.
  A value that is not a finite number of at least 0 fails at construction.
- `expireVerifiedFlags: true`: the strict guarantee. It ignores `maxStaleAge`. The first evaluation that detects expiry returns the default
  with reason `ERROR`, error code `GENERAL`, and the `expired-proof` message. The provider changes from `READY`
  or `STALE` to recoverable `ERROR` and emits one `PROVIDER_ERROR` event per expiry episode. Defaults stay until a
  fresh verified response arrives, also while offline.

```typescript
experimentalResponseSigning: { mode: 'required', expireVerifiedFlags: true }
// Or: serve the verified flags as STALE for at most 1 hour after expiry.
experimentalResponseSigning: { mode: 'required', maxStaleAge: 60 * 60 * 1000 }
```

In both settings, repeated evaluations do not repeat the event, and a fresh verified response restores `READY`
and emits `PROVIDER_READY`. Expiry does not start a refresh. The provider detects expiry and the end of `maxStaleAge`
in two ways: a timer, and a check on each evaluation. Both change the state and send the event once, from `READY` or `STALE`. An update
already in progress keeps its reconciliation status until that update completes.

Minimum leaf not-before revocation (**draft wire**, pending the edge): a response can carry
`x-datadog-feature-flags-minimum-leaf-not-before`, unix seconds. The SDK reads it only when the signature covers it.
After a fully verified response, the SDK stores the highest value for each trust anchor in `localStorage`
(in memory only when storage is not available). It ignores a value that is greater than the `notBefore` of the
leaf in that response, or lower than the stored value. Then it rejects a leaf that starts before the stored
value, with `Response signing: revoked-certificate`. The floor applies to the leaf only and is never compared with
intermediates, so a new leaf under older intermediates verifies. Required mode fails closed; observe mode reports
the reason and accepts the response as unverified. This value holds no flag data. With the high-water mark (see the clock section), it is the only
signing data that required mode persists, and required mode stores no flag values. The edge must list the header in `Access-Control-Expose-Headers`, or the browser cannot
read it.
Observe mode keeps ordinary bootstrap and persistent fallback as **unverified**;
its persistent namespace binds the complete token, endpoint, environment, app ID,
headers, mode, selection and nested context. Upgrading into observe causes a
one-time cache cold start. Context snapshots preserve Date values, including nested
dates. Signing context keys distinguish dates from strings and objects. An unsigned observation cannot overwrite the separately
retained verified memory fallback. If WebCrypto is unavailable, observe retains
ordinary network and in-memory availability but cannot use its scoped persistent
cache. Required mode fails locally.

Off mode preserves ordinary transport and caching and performs no signing work.
Signing covers complete JSON responses in the same assignment request;
it adds no signing-specific fetch or unsigned compatibility retry. It does not add signed streaming
or change the existing unsigned streaming protocol.

### Flag selection

Use `flagSelection` to load only the flags that match a set of tags or key patterns:

```javascript
const provider = new DatadogProvider({
  clientToken: 'pub_...',
  env: 'production',
  flagSelection: {
    tags: ['team:checkout'],
    keyPatterns: ['checkout-*'],
  },
})
```

Tags match exactly and are case-sensitive, and a flag matches if it has any of the tags. Key patterns are whole-key
globs where only `*` is special. A flag is selected if it matches any requested tag or any key pattern (either list).
Each list accepts at most 31 values after dedupe; each tag and key pattern is at most 200 UTF-8 bytes after trimming.
Leading and trailing Unicode whitespace is trimmed from every value, empty values are dropped, and duplicates are
removed. Selections over a limit are dropped and the full config is loaded. Very large selections may be ignored by the
server (`too_many_values`), in which case the full config loads. When the server applies the selection, flags outside
it are not loaded and evaluations return your default with `FLAG_NOT_FOUND`. Older servers or disabled selection gates
may return the full configuration without a warning. Caller-supplied `initialFlagsConfiguration` is not filtered
locally.

Both standalone fetch helpers, `fetchPrecomputedConfiguration` and `fetchRulesConfiguration`, accept the same
`flagSelection` option with the same matching rules, normalization, per-value limits, and fallback behavior.
`fetchRulesConfiguration` sends selection in the URL, so it also drops a selection that would make the URL longer
than 8,192 bytes. For example, to fetch precomputed assignments with selection:

```javascript
const configuration = await fetchPrecomputedConfiguration({
  clientToken: 'pub_...',
  env: 'production',
  context: { targetingKey: 'user-123' },
  flagSelection: { tags: ['team:checkout'], keyPatterns: ['checkout-*'] },
})
```

Invalid selections are reported once per standalone fetch call; the provider reports them once at initialization.

### Local debug logging

Set `debugMode: true` in the provider options to print feature-flag diagnostics to `console.log`. It defaults to
`false` and does not require an OpenFeature logger or a global Datadog verbosity setting.

```javascript
const provider = new DatadogProvider({
  clientToken: 'pub_...',
  env: 'production',
  applicationId: 'app-id',
  debugMode: true,
})
```

Filter the developer console for `[Datadog Feature Flags]`. Each record includes an event name, timestamp, SDK
version, provider instance ID and sequence. Context changes have request/revision IDs; evaluations have evaluation
IDs shared with tracking decisions; exposures have event IDs, evaluations have aggregation IDs, and uploads have batch IDs. Correlation identifiers are local only and never enter intake payloads. The initial `debug.enabled` record confirms the option took effect before validation.

Logs include **raw contexts, normalized targeting attributes, flag values, defaults, parsed configuration fields,
assignment metadata and event payloads**. Transport credential values and custom-header values are omitted from
configuration diagnostics. Response bodies are never cloned for logging, and unparsed/error bodies, unknown response-envelope fields, arbitrary exception details and response-header values are omitted because they can echo credentials. HTTP status, retry/cancellation decisions and fixed failure classifications remain visible. Configured string proxies show only their origin and route category; callback endpoints use a fixed marker, without changing request URLs.
The reserved `dd_assignment_token` context member is a transport credential and is also excluded. Context attributes remain intact even if their names resemble credential fields.
Parsed configuration fields are logged at fetch, installation and cache boundaries. Per-evaluation records reference their
configuration ID/revision and retain raw context, defaults, results and the evaluated assignment without repeating
unrelated flags. Values are snapshotted at logging time. Large records are emitted as `debug.chunk` records: group by
`providerInstanceId` and `sequence`, order by `chunk`, concatenate `data`, then parse the resulting JSON.
Ordinary records retain complete values. Exceptional records have limits of 64 levels, 10,000 visited nodes and a conservative 1 MiB encoded-size budget before chunking. Truncated records include explicit markers and `diagnosticTruncation` with omitted entries, subtrees and string code units; descendant counts inside omitted subtrees are not traversed.
Accessors are marked without invoking them, and cycles/undefined/non-finite numbers/BigInts use explicit type markers.
New raw evaluator traces use an optional diagnostic observer supplied only with `debugMode: true`; they are never forwarded to the OpenFeature application logger, whose existing operational logs remain unchanged.

Useful events:

| Event                                                             | What it explains                                                                     |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `init.*`, `tracking.configured`                                   | Validation, effective settings and enabled channels                                  |
| `context.*`                                                       | Original context, RUM enrichment and attributes actually sent                        |
| `fetch.*`                                                         | HTTP status, timeout, retry attempts, cancellation and unknown transport failures    |
| `configuration.*`, `cache.*`, `provider.*`                        | Decode/install versus rejection, memory/initial/IndexedDB fallback and state changes |
| `evaluation.completed`, `evaluation.trace`, `evaluation.returned` | Value/default origin, variant metadata, local-rule trace and OpenFeature hook result |
| `exposure.*`, `tracking.policy`, `rum.*`                          | Eligibility, duplicates, opt-outs and handoff to RUM                                 |
| `evaluation.aggregated`, `batch.*`, `upload.*`                    | Aggregation, admission, flush, intake acceptance, retry and drop                     |
| `signing.*`, `authorization.*`                                    | Verification/admission, proof expiry, credential rejection and subject isolation     |
| `shutdown.*`                                                      | Close/cancellation and retained state                                                |

Signing logs distinguish observe-mode continuation from required rejection and verified-memory fallback. Required signing retains bounded body reading; raw accepted configurations are logged after parsing. A rejected fetch records `httpStatus: null` and a separate synthetic `transportStatus: 0`.

`intake_accepted` means an HTTP success response; it does not prove downstream processing. `browser_queued` means
`sendBeacon` accepted the send, without server acknowledgement. Browser network/CORS/CSP/content-blocker failures
can be indistinguishable and are reported as an unknown transport failure. Precomputed assignments expose the
server's returned metadata, not a reconstructed server rule trace. The provider emits configuration/state events;
it cannot observe whether React rendered or an Angular subscription updated the UI. Listener-failure diagnostics cover
handlers registered on the provider emitter; OpenFeature client listeners use OpenFeature's own error logging.

`DatadogCoreProvider` also accepts `{ debugMode: true }`. For application-managed tracking, pass `debugMode: true`
to each `createDatadogExposureLoggingHook`, `createDatadogEvaluationLoggingHook`, or `createDatadogRumTrackingHook`
controller whose output you want. Standalone `fetchPrecomputedConfiguration` and `fetchRulesConfiguration` accept
the same option. `DatadogDevtools` inherits a Datadog provider's setting, with an optional second options argument
to override it. Core-only mode still leaves configuration fetching and tracking ownership with the application.

Debug logging itself does not enqueue remote events or change retry/targeting policy. Application console
interceptors can still observe console output. Pending requests and persistence operations may finish after close
and log their completion; `shutdown.completed` does not claim a guaranteed network drain.

## Usage Examples

### Flag Evaluation

```javascript
const client = OpenFeature.getClient()

// Boolean flags
const showFeature = await client.getBooleanValue('show-new-feature', false)

// String flags
const theme = await client.getStringValue('app-theme', 'light')

// Number flags
const timeout = await client.getNumberValue('request-timeout', 5000)

// Object flags
const config = await client.getObjectValue('feature-config', {})
```

### Using Evaluation Context

Context must be set globally before flag evaluation and affects all subsequent evaluations:

```javascript
// Set global context (async operation)
await OpenFeature.setContext({
  targetingKey: 'user-123',
  userId: 'user-123',
  userEmail: 'user@example.com',
})

// Now evaluate flags with the context
const result = await client.getBooleanDetails('premium-feature', false)
console.log(result.value) // Flag value
console.log(result.reason) // Evaluation reason
```

### Subject authorization for assignment downloads

For environments configured to require subject authorization, obtain a JWT from your backend and include it in
one complete OpenFeature context update:

```javascript
await OpenFeature.setContext({
  targetingKey: 'user-123',
  country: 'US',
  dd_assignment_token: jwtFromYourBackend,
})
```

Your backend signs a token for the requested subject and environment. Keep the signing private key on your backend.
Your application obtains a replacement before expiration and submits it with the complete context using the same
call. Changing only the token triggers a full assignment download. When the response's `createdAt` changes,
exposure deduplication resets, so the next evaluation of each flag eligible for exposure logging can send another
exposure. Avoid unnecessary token-only updates while continuing to replace tokens before expiration.
Omitting `dd_assignment_token`, or setting it to `null` or an empty string, removes the credential;
the SDK does not restore old tokens when switching users.

The provider sends the token in the reserved `DD-Assignment-Token` header. The context is the only source of this
header: a `customHeaders` entry with that name, in any letter case, is replaced when a token is supplied and removed
when the context has no usable token. It excludes the reserved context field from Datadog targeting attributes, telemetry,
and assignment-cache data, including in portable `DatadogCoreProvider` evaluations. OpenFeature and custom
application hooks can still access the original context. Datadog's tracking hooks remove the token.
Other providers sharing that context can also read or forward it. Scope token-bearing contexts to a Datadog-only
OpenFeature domain rather than sharing them with other providers.
Customer proxies must forward `DD-Assignment-Token`, allow it in CORS preflight responses, and include CORS headers
on error responses. A blocked preflight prevents the assignment request. If the browser cannot read an authorization
rejection, the SDK treats it as an ordinary network failure: it cannot log `ASSIGNMENT_AUTHORIZATION_FAILED`, and retry
wrappers can retry the request. The subject boundary described below still applies to token-bearing requests,
including when CORS prevents the request from reaching the endpoint.

Authorization controls new downloads. A usable assignment token requires retained assignments to match the requested
targeting key, starting when the context update is accepted. A switch to another targeting key serves application
defaults while fetching and after failure. Token refreshes and ordinary attribute changes for the same targeting key
can retain downloaded assignments; fallback reports `STALE` and keeps the original downloaded context for evaluation
and telemetry. Existing experimentation opt-out checks can require stricter matching.

An explicit authorization rejection also establishes this subject boundary when no token was sent. Without usable
assignments, the provider reports `ERROR` with `GENERAL`. Removing the token, retrying, or closing/reusing the provider
does not restore another subject's retained assignments. Returning to eligible assignments or a successful download can
recover without recreating the provider. The diagnostic logger reports `ASSIGNMENT_AUTHORIZATION_FAILED` without
the token; there is no custom refresh-required event.

Ordinary no-token flows retain their previous behavior, including serving the last successful subject's assignments
during a context switch or network failure, unless a subject boundary has already been established. Missing or unusable
token values do not establish one themselves. The boundary ends when the provider accepts assignments, including
from a `STALE` fallback. A later context change without a token, such as a logout, uses the ordinary behavior above.
This release does not add a strict context-switching option.
The server rejection contract is HTTP 401 with a JSON:API error whose `code` is `ASSIGNMENT_AUTHORIZATION_FAILED`.
Other errors retain ordinary fetch-error handling; when a token was sent, server error bodies are replaced with
the HTTP status in diagnostics to avoid reflecting credentials. Token-bearing transport and response-parsing
failures use safe messages without retaining the original error object, stack, cause, or attached request metadata.
Cancellation and timeout classifications are preserved. Server-provided flag-selection diagnostic text is also
withheld from console and debug telemetry for these requests. This does not redact logging performed inside a
customer-provided fetch implementation or other application code.

The SDK forwards the token without parsing JWT claims or checking expiration against the device clock.
The assignment endpoint validates signatures, expiration, and other claims, including malformed JWTs and missing
or invalid `exp` values. Missing, `null`, or empty token values send no header. Other non-string values or strings
containing whitespace or non-ASCII characters also omit the header and log a fixed diagnostic without the value.
The assignment request still proceeds, and the endpoint decides whether authorization is required. An unusable
replacement never reuses a previous token or a custom assignment header. The reserved field is excluded from
targeting, telemetry, and assignment-cache data even when unusable. Token expiration does not itself clear downloaded assignments.

### Exposures in your own data store

Use `ExposureHook` to receive every completed evaluation with the same deduplication decision the SDK uses when
sending exposures to Datadog, so you can record exposures in your own data store:

```javascript
import { ExposureHook } from '@datadog/openfeature-browser'
import { OpenFeature } from '@openfeature/web-sdk'

OpenFeature.addHooks(
  new ExposureHook((evaluation) => {
    if (!evaluation.shouldSend()) return
    yourWarehouse.record({
      flag: evaluation.flagKey,
      variant: evaluation.variant,
      allocation: evaluation.allocation,
      targetingKey: evaluation.targetingKey,
      features: evaluation.getFeatures(), // split features, e.g. holdout.key
    })
  })
)
```

- `isExposure()` is true when the evaluation succeeded and selected an allocation that logs exposures, repeats
  included. It is false for every evaluation through a provider created with `recordExposures: false`.
- `isCacheHit()` is true when this subject was already exposed to the same flag, allocation, variant and serial ID.
- `shouldSend()` is true for a new or changed exposure: exactly what the SDK sends to Datadog.
- `getFeatures()` returns the read-only `HOOK` features of the selected split, such as `holdout.key` and
  `holdout.assignment_group`, when the flag is part of a holdout.

The callback runs on the evaluation thread; hand the data to a background queue instead of doing I/O in the callback.
An exception from the callback never affects the evaluation (the first failure logs a warning, later ones log at debug
level).

The SDK's exposure cache persists across page loads. A page reload that re-evaluates the same assignment is a cache
hit, so `shouldSend()` stays false and Datadog does not log the exposure again.

Set `trackExposures: false` to stop sending exposure events to Datadog only. The hook still receives every
evaluation, `shouldSend()` keeps its results, and the cache keeps recording. `enableExposureLogging` is deprecated
and superseded by `trackExposures`; when both are set, `trackExposures` wins.

#### Evaluate without recording (peeking)

To evaluate a flag now, for example to choose content, and record the exposure later, create a second provider
with `recordExposures: false` and `trackEvaluations: false`, and register it under its own domain. Both options
default to `true` and apply only to that provider, on `DatadogProvider` and `DatadogCoreProvider`:

- `recordExposures: false`: the provider's evaluations are not exposures. Nothing is sent to the exposure intake,
  the exposure cache is neither read nor written, and `ExposureHook` reports `isExposure()`, `isCacheHit()` and
  `shouldSend()` as false. This is stronger than `trackExposures: false`, which still records exposures without
  sending them.
- `trackEvaluations: false`: no flag evaluation events are sent and no RUM feature flag evaluations are added. With
  `DatadogProvider`, the RUM user still enriches the evaluation context. `DatadogCoreProvider` never reads the RUM
  user.

Both also apply to shared hooks from `createDatadogExposureLoggingHook`, `createDatadogEvaluationLoggingHook` and
`createDatadogRumTrackingHook`. They can only turn recording off: they do not re-enable tracking that other options
turn off. Flag values and assignments are unchanged, and a later evaluation of the same flag through a provider with
the defaults records the exposure as new.

These options are not aliases of the existing tracking options. `trackEvaluations` is not a successor of
`enableFlagEvaluationTracking` the way `trackExposures` is of `enableExposureLogging`:

| Option                                | Exposure intake | Exposure cache and `ExposureHook`         | Flag evaluation events          | RUM feature flag evaluations    | RUM user in the context (`DatadogProvider`) |
| ------------------------------------- | --------------- | ----------------------------------------- | ------------------------------- | ------------------------------- | ------------------------------------------- |
| `trackExposures: false`               | Off             | Still recorded                            | Unchanged                       | Unchanged                       | Unchanged                                   |
| `recordExposures: false`              | Off             | Not read or written; `isExposure()` false | Unchanged                       | Unchanged                       | Unchanged                                   |
| `enableFlagEvaluationTracking: false` | Unchanged       | Unchanged                                 | Off for the provider's own hook | Unchanged                       | Unchanged                                   |
| `enableRumFeatureFlagTracking: false` | Unchanged       | Unchanged                                 | Unchanged                       | Off for the provider's own hook | Off                                         |
| `trackEvaluations: false`             | Unchanged       | Unchanged                                 | Off, also through shared hooks  | Off, also through shared hooks  | Unchanged                                   |

```javascript
const options = { clientToken: 'client-token', applicationId: 'application-id', site: 'datadoghq.com' }
await OpenFeature.setProviderAndWait(new DatadogProvider(options), context)
// No context of its own: the peek domain follows the global context.
await OpenFeature.setProviderAndWait(
  'peek',
  new DatadogProvider({ ...options, recordExposures: false, trackEvaluations: false })
)

const variant = OpenFeature.getClient('peek').getStringValue('checkout-layout', 'control') // nothing recorded
// Later, when the subject sees the content:
OpenFeature.getClient().getStringValue('checkout-layout', 'control') // records the exposure
```

Register the peek domain without a context of its own. `OpenFeature.setContext()` does not update a domain that
was given its own context, so after a login the peek client would keep evaluating for the previous subject.

Each `DatadogProvider` fetches its assignments separately, so a peek provider doubles the assignment requests. Around a
configuration publish, the two providers can hold different assignments, and the peeked variant can differ from the
one recorded later.

Exposures require a Datadog provider registered directly with OpenFeature, or wrapped in `DatadogDevtools`.
Composed providers such as OpenFeature's `MultiProvider` are not supported: their child hooks finish before the
application's hooks can reject the result. Under a composed provider, the SDK sends no exposures to Datadog, does not
update the exposure cache and does not call `ExposureHook` callbacks, and logs one warning. Flag evaluation is not
affected.

#### Rules-based mode and `DatadogCoreProvider`

`DatadogProvider` wires this up automatically. In rules-based mode the application composes its own tracking
hooks, so it must share the exposure controller's cache with the provider for the verdicts to be stamped:

```javascript
import {
  composeDatadogTrackingHooks,
  createDatadogExposureLoggingHook,
  DatadogCoreProvider,
} from '@datadog/openfeature-browser/rules-based'
import { ExposureHook } from '@datadog/openfeature-browser'
import { OpenFeature } from '@openfeature/web-sdk'

// One exposure controller owns the one exposure cache; pass it to the provider.
const exposureTracking = createDatadogExposureLoggingHook({
  clientToken: 'client-token',
  applicationId: 'application-id',
  site: 'datadoghq.com',
  trackExposures: false, // record-only: no exposures go to Datadog
})
const tracking = composeDatadogTrackingHooks(exposureTracking)
await tracking.initialize()

const provider = new DatadogCoreProvider({ exposureCache: tracking.exposureCache })
provider.setConfiguration(rulesConfiguration)

await OpenFeature.setProviderAndWait('datadog-core', provider, context)
const client = OpenFeature.getClient('datadog-core')
client.addHooks(...tracking.hooks)

OpenFeature.addHooks(
  new ExposureHook((evaluation) => {
    if (!evaluation.shouldSend()) return
    yourWarehouse.record({
      flag: evaluation.flagKey,
      variant: evaluation.variant,
      allocation: evaluation.allocation,
      targetingKey: evaluation.targetingKey,
      features: evaluation.getFeatures(),
    })
  })
)
```

The provider and the Datadog send path share that one cache, so `shouldSend()` and the SDK's own deduplication
always agree. `DatadogCoreProvider.initialize()` waits for the shared cache to load, so evaluations after
`setProviderAndWait` see persisted entries; still call `tracking.initialize()` before evaluating so the recording
hooks are active. Without the `exposureCache` option, evaluations carry no exposure verdict and the tracking
hooks behave exactly as before.

### Experimentation opt-out

Select an opt-out mode when you construct the provider. Your application owns and stores the subject's preference timestamp.

```typescript
import { DatadogProvider, ExperimentationOptOutMode } from '@datadog/openfeature-browser'
import { OpenFeature } from '@openfeature/web-sdk'

const provider = new DatadogProvider({
  clientToken: '<CLIENT_TOKEN>',
  env: 'production',
  experimentationOptOutMode: ExperimentationOptOutMode.Immediate,
})

await OpenFeature.setProviderAndWait(provider, {
  targetingKey: user.id,
  ...(user.experimentationOptOutAt && {
    dd_experimentation_opt_out_at: user.experimentationOptOutAt,
  }),
})
const enabled = OpenFeature.getClient().getBooleanValue('new-route-planner', false)
```

| Mode                    | Behavior when the subject timestamp is present                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `Disabled` (default)    | Ignore the attribute.                                                                                     |
| `Immediate`             | Skip every allocation that logs experiment exposures.                                                     |
| `FutureExperimentsOnly` | Keep only exposure allocations activated strictly before the timestamp. Skip missing activation metadata. |

Use `ExperimentationOptOutMode.FutureExperimentsOnly` in the example to select the second policy.
Omit the attribute for eligible subjects. For opted-out subjects, supply a timestamp in the supported RFC3339 subset:
`YYYY-MM-DDTHH:mm:ss` with an optional decimal fraction, followed by `Z` or a numeric `+HH:mm` or `-HH:mm` offset.
Lowercase `t` and `z` are accepted. Fractional digits beyond nanoseconds are truncated without rounding.
For example, `2026-10-19T12:00:00Z`, `2026-10-19T12:00:00.123456789Z`, or `2026-10-19T08:00:00-04:00`.
Use valid calendar dates and seconds `00–59`. Both the written date and its UTC instant must have years `0000–9999`.
Whitespace, named timezones, Unicode signs, and leap seconds are rejected.
JSON `randomizationActivatedAt` values use the same format and are validated once when configuration is received. Producers should emit UTC with `Z`.
Invalid activation metadata returns `PARSE_ERROR` for the affected flag only when an opted-out subject uses `FutureExperimentsOnly`.
An invalid enabled timestamp returns the application default with `INVALID_CONTEXT` and does not send an assignment request.
In `Immediate` mode, any valid timestamp, including a future one, excludes the subject from exposure-logging allocations now.
In `FutureExperimentsOnly` mode, the SDK applies the cutoff now: it keeps exposure-logging allocations activated before the timestamp and skips those activated at or after it, or with missing activation metadata.
A future cutoff therefore keeps the subject eligible for experiments activated after now but before that cutoff. Comparisons retain nanosecond precision.
Future mode uses allocation activation, not prior enrollment. An older allocation can still assign a subject for the first time.
Holdouts use the same policy. Removing the attribute permits experimentation again.

Excluded subjects skip allocations that log experiment exposures. Evaluation continues through ordinary feature allocations in their existing order.
If none match, the application receives its default value. Skipped allocations do not log exposures.
This option does not suppress evaluation telemetry. Immediate withdrawal can change an enrolled subject's experience; account for this in experiment analysis.

`DatadogCoreProvider` accepts the same option. It applies exclusion locally for rules-based configurations.
For portable Precompute configurations, pass the same option to `fetchPrecomputedConfiguration` and the provider:

```typescript
const optOut = { experimentationOptOutMode: ExperimentationOptOutMode.Immediate }
const provider = new DatadogCoreProvider(optOut)
provider.setConfiguration(
  await fetchPrecomputedConfiguration({
    ...optOut,
    clientToken: '<CLIENT_TOKEN>',
    env: 'production',
    context,
  })
)
```

Precompute delivery requires backend support. Opted-out requests send `evaluation_options.experimentation_opt_out_mode`.
Immediate responses acknowledge `experimentation_opt_out=true`. Future responses acknowledge the named mode and exact timestamp instant.
The provider rejects unsupported responses and cached assignments from a different subject, mode, or opt-out timestamp.
With either enabled mode, `DatadogProvider` withholds assignments fetched for a different context, including for
subjects without an opt-out timestamp. Until usable assignments arrive, evaluations return the application default
with `PROVIDER_NOT_READY`, including after an ordinary failed refresh. A subject-authorization rejection without
usable assignments returns `GENERAL` instead. A malformed opt-out timestamp returns `INVALID_CONTEXT`.
With `Disabled`, the previous assignments remain available during a context change.
For portable configurations, the application remains responsible for fetching replacement assignments when the context changes.

### Subject-level evaluation telemetry opt-out

Enable the control when creating the provider. Your application supplies its decision as a typed boolean in the evaluation context.

```typescript
import { DatadogProvider } from '@datadog/openfeature-browser'
import { OpenFeature } from '@openfeature/web-sdk'

const provider = new DatadogProvider({
  clientToken: 'your-client-token',
  env: 'production',
  enableEvaluationTelemetryOptOutParameter: true,
})

await OpenFeature.setProviderAndWait(provider, {
  targetingKey: 'user-123',
  dd_evaluation_telemetry_opt_out: true,
})

const client = OpenFeature.getClient()
const enabled = client.getBooleanValue('new-feature', false)
```

Only boolean `true` suppresses new evaluation events, evaluation counts, and automatic RUM flag annotations. Missing, false, null, and other types preserve telemetry. Without explicit activation, the attribute does not suppress telemetry.

Use `OpenFeature.setContext()` to update the decision. Preserve the subject and its other attributes:

```typescript
await OpenFeature.setContext({
  ...OpenFeature.getContext(),
  dd_evaluation_telemetry_opt_out: false,
})
```

The attribute remains in the evaluation context, assignment requests, and exposure attributes. You can use it in targeting rules. Changing it follows the normal context refresh path and can produce another exposure under the existing deduplication rules.

The telemetry control does not override flag results, exclude subjects from experiments, or suppress exposures. Targeting rules that use this attribute can change assignments. Customer hooks and unrelated application telemetry remain unchanged. The control does not remove queued events or existing RUM annotations. It is not a general consent system. Exposures and assignment requests can still contain subject data.

For portable configuration, use `new DatadogCoreProvider({ enableEvaluationTelemetryOptOutParameter: true })`. The separately composed Datadog evaluation and RUM tracking hooks honor that provider's policy. Exposure hooks remain enabled. Rules evaluation receives the complete context. When fetching precomputed configuration separately, pass the same context, including this attribute, to `fetchPrecomputedConfiguration` and OpenFeature.

### RUM User Context

When RUM integration is enabled (the default), the provider includes flat primitive properties returned by
`DD_RUM.getUser()` in the OpenFeature evaluation context. The RUM user ID is used as the targeting key, while fields
set explicitly through `OpenFeature.setContext()` take precedence.

Initialize the RUM user before registering the provider:

```javascript
DD_RUM.setUser({
  id: 'user-123',
  email: 'user@example.com',
  company_name: 'Example, Inc.',
})

await OpenFeature.setProviderAndWait(new DatadogProvider(configuration))
```

If the RUM user changes after provider initialization, call
`await OpenFeature.setContext(OpenFeature.getContext())` to reconcile the provider with the latest user while
preserving explicitly configured OpenFeature properties. Nested RUM user properties are not included in the
evaluation context.

## Flag-key obfuscation

Requests to the Datadog Precompute endpoint automatically send
`X-DD-FEATURE-FLAGS-CAPABILITIES: assignment-encoding-flag-key-256-v1`.
This declares support for the `flag-key-sha256-v1` response encoding.
Datadog controls its server rollout.
Requests through `flaggingProxy` do not send this header by default. Proxy owners
can opt in through `customHeaders`. The proxy must forward the header and, for
cross-origin requests, allow it in its CORS response before enabling it.
The provider accepts both plaintext and obfuscated responses without an
application configuration change.

Dependent precomputed assignments are negotiated through the URL query parameter
`cap_dependent-flags-variant-key=v1`. The provider derives this negotiation from
its supported capabilities and adds it to every precompute request, including
requests sent through `flaggingProxy`. For application-server precomputation,
forward the opaque fingerprint described below; the Node helper reads the target
browser's capabilities and adds the query parameter to its Datadog origin request.

Continue evaluating the original flag key. The shared core hashes it with the
response's public salt before lookup. Flag values do not change. Evaluation
details, exposure events, and RUM annotations retain the original flag key. Portable
configuration and IndexedDB storage retain the descriptor with the assignments.
Unsupported or malformed encodings are rejected, not interpreted as plaintext.

Encoded portable snapshots use wire version 2, which older readers reject.
Plaintext and rules-only snapshots keep version 1. New readers accept both versions.
This version applies to SDK serialization, not the Precompute API response.

New IndexedDB writes use a separate cache key namespace for both response formats.
Older SDKs cannot read any entries in the new namespace, including plaintext.
New SDKs can read legacy plaintext
entries when the new namespace has no entry. A plaintext rollout rollback replaces
the encoded entry in the new namespace. It does not update an older SDK's cache.
A snapshot containing both encoded assignments and rules uses version 2.
Older readers reject that entire snapshot, including its rules.

Obfuscation removes readable flag-map keys. It is not encryption, authorization,
or response signing. Values, variation names, allocation names, telemetry,
and application code can still reveal a feature's purpose. Do not put sensitive
information in client-facing variant values, including JSON objects.

## Client fingerprint

When your server generates or fetches a precomputed configuration for the browser,
forward the browser SDK's fingerprint with your application's bootstrap request:

```typescript
import { getClientFingerprint } from '@datadog/openfeature-browser'

const response = await fetch('/api/bootstrap', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    clientFingerprint: getClientFingerprint(),
  }),
})
if (!response.ok) throw new Error('Cannot load bootstrap data')
const { appData, flags: wire } = await response.json()
```

The getter returns an opaque, versioned string containing the SDK name, version,
and supported capabilities. Forward it unchanged; do not parse or construct it in
application code. The SDK-owned format can grow without changes to your request code.
Currently it advertises `assignment-encoding-flag-key-256-v1` and
`dependent-flag-variant-key-v1`. Plaintext remains supported; a capability does not
require the server to use that format or provide an authorization boundary. The
fingerprint identifies the SDK, not a user or device, and is not authentication. Your
application chooses its own client-server transport.
The getter and `ClientFingerprint` type are available from both the root and
`/rules-based` entry points. The root import does not load protobuf.

## Portable configuration parsing

The default entry point supports precomputed configurations without including
the Protobuf-ES dependency. Rules-based entries are ignored:

```javascript
import { configurationFromString, DatadogProvider, getPrecomputedContext } from '@datadog/openfeature-browser'
import { OpenFeature } from '@openfeature/web-sdk'

const configuration = configurationFromString(wire)
const context = getPrecomputedContext(configuration)

const provider = new DatadogProvider({
  applicationId: 'app-id',
  clientToken: 'pub_...',
  site: 'datadoghq.com',
  env: 'production',
  initialFlagsConfiguration: configuration,
})

if (context !== undefined) {
  await OpenFeature.setProviderAndWait(provider, context)
} else {
  await OpenFeature.setProviderAndWait(provider)
}
```

For protected environments, add a current `dd_assignment_token` to the context passed to
`setProviderAndWait` above; without one, the initial refresh can be rejected even when cached
assignments remain usable. `precomputeConfiguration()` excludes this reserved field before
evaluating rules and creating a snapshot. `getPrecomputedContext(configuration)` returns a copy
of the stored context; it does not sanitize snapshots from older or custom producers, which
must also exclude the token.

Rules-based configurations contain targeting rules that the SDK evaluates locally
against the OpenFeature evaluation context, rather than assignments precomputed for one context.
Applications that use them can opt into the full parser and its Protobuf-ES dependency
through the rules-based entry point:

```javascript
import {
  configurationFromString,
  DatadogProvider,
  getPrecomputedContext,
} from '@datadog/openfeature-browser/rules-based'
```

### Using DatadogCoreProvider with portable configuration

`DatadogCoreProvider` is a minimal evaluation-only provider for applications that supply their own flags configuration, such as an SSR bootstrap or local init payload. The application controls configuration delivery through `setConfiguration()`; changing the OpenFeature context does not fetch or poll configuration, and the provider does not install tracking hooks or send telemetry.

For static initialization, a context-specific precomputed configuration must use the OpenFeature context for which it was computed. Use `getPrecomputedContext()` to access a detached copy through the supported API. An empty context (`{}`) is treated literally and does not select the embedded context.

```javascript
import {
  configurationFromString,
  getPrecomputedContext,
  DatadogCoreProvider,
} from '@datadog/openfeature-browser/rules-based'
import { OpenFeature } from '@openfeature/web-sdk'

const configuration = configurationFromString('...flags configuration string...')
const provider = new DatadogCoreProvider()
provider.setConfiguration(configuration)
const context = getPrecomputedContext(configuration)

if (context === undefined) {
  await OpenFeature.setProviderAndWait(provider)
} else {
  await OpenFeature.setProviderAndWait(provider, context)
}

const client = OpenFeature.getClient()
const enabled = client.getBooleanValue('new-checkout', false)
```

For dynamic context, use the `@datadog/openfeature-browser/rules-based` entry point and a rules-based configuration wire. After registering the provider, use `OpenFeature.setContext()` normally; context changes are evaluated locally without fetching configuration.

To send the same exposure, flag-evaluation, and RUM tracking events as `DatadogProvider`, compose the Datadog tracking hooks you need and register them with OpenFeature. This only enables telemetry transport—flag configuration remains application-managed. Import only the hook factories your application uses.

```javascript
import {
  DatadogCoreProvider,
  createDatadogEvaluationLoggingHook,
  createDatadogExposureLoggingHook,
  createDatadogRumTrackingHook,
  composeDatadogTrackingHooks,
} from '@datadog/openfeature-browser/rules-based'

const trackingOptions = {
  clientToken: 'client-token',
  applicationId: 'application-id',
  site: 'datadoghq.com',
  service: 'storefront',
}

const tracking = composeDatadogTrackingHooks(
  createDatadogExposureLoggingHook(trackingOptions),
  createDatadogEvaluationLoggingHook(trackingOptions),
  createDatadogRumTrackingHook()
)

await tracking.initialize()

const provider = new DatadogCoreProvider()
provider.setConfiguration(configuration)

await OpenFeature.setProviderAndWait('datadog-core', provider, context)
const client = OpenFeature.getClient('datadog-core')
client.addHooks(...tracking.hooks)

// Later, when replacing the active flag configuration before another evaluation:
provider.setConfiguration(nextConfiguration)

// When this client no longer needs tracking:
client.clearHooks()
await tracking.shutdown()
```

`composeDatadogTrackingHooks()` combines the supplied controllers' hooks and lifecycle methods. It does not initialize resources or register hooks with OpenFeature automatically. The composed result (and each exposure controller) exposes the one exposure cache as `exposureCache`; pass it to `DatadogCoreProvider`'s `exposureCache` option to stamp exposure deduplication verdicts in rules-based mode, as described in [Exposures in your own data store](#exposures-in-your-own-data-store).

The exposure controller accepts the same `trackExposures` option as `DatadogProvider` (default `true`; the deprecated
`enableExposureLogging` alias behaves identically). With `trackExposures: false` it runs record-only: nothing is
sent to Datadog, but the shared cache keeps recording so `ExposureHook` verdicts stay correct.
`recordExposures` is a provider option, not a controller option: pass it to `DatadogCoreProvider`. The controller
ignores it.

`tracking.initialize()` loads the exposure deduplication cache and starts the included hooks' transports, timers, and subscriptions. Exposure and evaluation hooks do not collect events until initialization completes; creating their controllers does not start those resources. Initialization is a no-op for hooks without a lifecycle, such as RUM tracking.

`tracking.shutdown()` flushes pending exposure/evaluation events and stops their timers and subscriptions. Requests already handed to the browser transport may still complete or retry. Both lifecycle methods are idempotent, and initialization after shutdown starts tracking again without clearing persisted exposure deduplication. Individual exposure and evaluation controllers also expose these methods. Lifecycle failures do not interrupt flag evaluation.

The application owns manually registered hooks: clearing client hooks or removing `DatadogCoreProvider` does not shut down their resources. Unregister them and call `tracking.shutdown()` when they are no longer needed. The regular `DatadogProvider` shuts down its own tracking resources through OpenFeature's provider lifecycle.

Precomputed assignments retain the existing exposure-reset behavior for plaintext and obfuscated responses.
On a refresh, `DatadogProvider` clears exposure deduplication when a previously loaded `createdAt` changes.
It does not clear on the first fetch without an initial configuration.
`DatadogCoreProvider` includes the configuration identity in exposure deduplication. Replacing the configuration,
including a changed `createdAt` or obfuscation salt, permits another exposure.
Reapplying the same configuration preserves deduplication. Neither provider emits an exposure until the application evaluates a flag.
`createdAt` is a configuration timestamp, not an experiment revision. This behavior does not depend on it changing on every request.

Exposure caches retain up to 50,000 entries per scope, matching the Node provider's limit.
Exposure checks use a bounded in-memory cache. Background IndexedDB transactions merge newly recorded exposures
with the stored entries, so instances sharing a scope preserve each other's writes without replaying their loaded snapshots.
Memory removes the least recently used entries; persistence removes the oldest written entries when it reaches its limit.
Evicted entries can produce another exposure.
Clearing a scope stores an empty cache with an incremented invalidation counter. Other instances reject pending or retried
writes with an older counter. On their next write, they discard stale memory and pending entries, then load the current cache.
This can produce repeat exposures. Other tabs' memory caches are not updated immediately, and concurrent tabs can still log
the same exposure. The cache reduces duplicates; it does not guarantee exactly-once logging across tabs.
If IndexedDB is unavailable or a storage operation fails, evaluation and in-memory deduplication continue.
An abrupt page exit can lose an unfinished write and permit a repeat exposure after reload.

For rules-based configurations, `DatadogCoreProvider` also includes the rules configuration identity. Changed rules allow new exposures without clearing application-managed hook state. Retrieval metadata (`fetchedAt` and `etag`) and the server's `createdAt` build timestamp do not change that identity. These fields remain available on the configuration and in its portable wire representation.

Both the standalone exposure hook and `DatadogProvider` scope persistent exposure caches by telemetry site, client token, proxy URL, environment, application, service, and source. Scope values are hashed into the storage namespace; raw tokens are not stored in cache keys. Recreating a hook with the same scope retains deduplication, while another destination can emit its own exposures. Existing localStorage and Chrome storage entries are not migrated or deleted, so upgrading can produce repeat exposures. Function-valued telemetry proxies use memory-only deduplication because their destination cannot be inferred reliably from the callback's identity.

To exclude one of these integrations, omit that hook factory from both the import list and `composeDatadogTrackingHooks()` call.

## SDK lifecycle telemetry

`DatadogProvider` sends SDK initialization and configuration-fetch error diagnostics through the same
`/api/v2/flagevaluation` JSONL transport as flag evaluations. No RUM initialization or flag evaluation is required.
Diagnostics are independent of the evaluation, exposure, and RUM tracking options.

An initialization report records `ready`, `failed`, `cached_fallback`, or `incomplete`, with elapsed timings.
Pending initialization produces an incomplete observation on page exit or provider close, at most once.
There is no initialization timeout observation. A resumed page can later report its settled result.
After initialization settles, at most one configuration-fetch error is reported before the provider closes.
Initializing a closed provider starts a new diagnostic lifecycle, including new timings and error limits.
Each initialize-to-close lifecycle produces at most three diagnostic records. Transport batching can delay delivery, and page-exit delivery
is best effort. No diagnostic events does not establish whether the SDK is healthy.

Reports require `env` and either `applicationId` or `service`; `applicationId` takes precedence when both are provided.
They contain SDK name/version, application or service identity, environment, timings, and bounded error codes.
They do not contain flag values, evaluation context, targeting keys, client tokens, raw errors, or an instance identifier.
Reports are separate observations and must not be correlated to a specific instance from their timestamps alone.
Diagnostic queue failures do not change evaluation results.

The wire schema fixture in `test/data/sdkdiagnostic-v1.json` matches the flageval worker's diagnostic contract.
`yarn test:browser-install` tests the packaged SDK in Chromium, including mixed evaluation/diagnostic batches.
For manual staging checks, run `yarn dev` in `test-app` after that command and open `/diagnostics.html`.

## End-user license agreement

https://www.datadoghq.com/legal/eula
