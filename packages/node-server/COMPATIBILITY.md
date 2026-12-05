# Compatibility

## OpenFeature SDK Version Support

This package supports `@openfeature/server-sdk` versions `>=1.17.0 <2.0.0`.

### Version Requirements

| @openfeature/server-sdk | @openfeature/core | Notes               |
| ----------------------- | ----------------- | ------------------- |
| 1.17.0                  | ^1.6.0            | Minimum tested pair |

For newer server SDK versions, install an `@openfeature/core` version that satisfies that
server SDK release's declared peer dependency. The core range is not fixed across all supported
server SDK versions.

### Why 1.17.0 Minimum?

Exposure finalization requires the evaluation details passed to `finally` hooks, introduced in
`@openfeature/server-sdk@1.17.0`. Earlier versions cannot finalize stateless exposure decisions.

### Installation

Install the OpenFeature SDK if your application uses this package as an OpenFeature provider:

```bash
npm install @openfeature/server-sdk @openfeature/core
# or
yarn add @openfeature/server-sdk @openfeature/core
```

`@datadog/openfeature-node-server` does not install either OpenFeature package as a runtime dependency.

### For dd-trace Users

If you're using `dd-trace` and don't need OpenFeature functionality directly, you don't need to install these packages.
