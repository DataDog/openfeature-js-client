# Browser Flags SDK performance benchmark

First-pass startup and evaluation benchmark for the released `@datadog/openfeature-browser` provider. It runs a
production build of a small page in desktop Chrome (stable channel, headed) through `playwright-core`.

## Modes

- `precompute`: `DatadogProvider` downloads assignments from `https://preview.ff-cdn.datad0g.com/precompute-assignments`.
- `rules`: the page calls `fetchRulesConfiguration` (`https://ufc-client.ff-cdn.datad0g.com/api/v2/feature-flagging/config/rules-based/client`)
  and gives the result to `DatadogCoreProvider`, with the exposure and evaluation hooks composed as the README of the
  provider shows.

## Timers

All timers use `performance.mark` in the page:

- `ffe:initialize-start`: just before `OpenFeature.setProviderAndWait` (precompute) or before `fetchRulesConfiguration` (rules).
- `ffe:configuration-received`: `responseEnd` of the configuration request (Resource Timing).
- `ffe:parse-done`: the first `PROVIDER_CONFIGURATION_CHANGED` event (precompute) or the end of `fetchRulesConfiguration` (rules).
- `ffe:ready`: `setProviderAndWait` resolved.

In precompute mode the runner also reads the SDK `sdk_initialization` diagnostic from the intake request and records
`configuration_received` and `provider_ready` as a cross-check. Rules mode has no such diagnostic.

## Measurements

- `cold`: a new Chrome profile for each run. In precompute mode, half of the runs use a new targeting key and half a
  repeated key. One discarded run comes first.
- `warm`: one profile; each run reloads the page with HTTP cache and IndexedDB.
- `eval`: each workflow flag, evaluated `--iterations` times after a correctness check, with exposure logging on and
  off (`trackExposures`). A workflow that does not return its expected result gets no timing.
- `types` (precompute): lookup time per value type, cycling over up to 50 flags of each type.

Evaluation samples are the mean time of one evaluation in a batch of `--batch` evaluations. The page is
cross-origin isolated, so `performance.now()` has 5 µs resolution.

## Run

```bash
npm ci && npm run build
cp bench.config.example.json bench.config.local.json
FFE_BENCH_CLIENT_TOKEN_SMALL=... node run.mjs --mode precompute --profile small \
  --config bench.config.local.json --workflows <ffe-system-test-data>/performance-suites/workflows.yaml
node results.mjs out/raw-*.json --out <ffe-system-test-data>/performance-suites/results/2026-12-first-pass/browser
```

Timed runs take the shared Mac lock `/tmp/ffe-perf-mac.lock`, check AC power, booted simulators and emulators, and
wait for a 1-minute load average below 4.0. `--no-lock` is for smoke tests only. `smoke/` has a local mock of the
flag CDN and small workflow files for those tests.
