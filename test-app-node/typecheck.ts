/**
 * TypeScript consumer test for @datadog/openfeature-node-server.
 *
 * Verifies that the bundled index.d.ts type declarations compile correctly
 * from a consumer's perspective. This test must pass in BOTH scenarios:
 *
 * 1. WITHOUT @openfeature/server-sdk installed (SSI / dd-trace scenario):
 *    The bundled index.d.ts should be self-contained with no @openfeature/*
 *    references. A consumer who only has dd-trace (not the OF SDK) must be
 *    able to import and use the provider without TypeScript errors.
 *
 * 2. WITH @openfeature/server-sdk installed (normal consumer scenario):
 *    The provider should be compatible with the OpenFeature SDK's types.
 *
 * This catches issues that dts-bundle-generator might introduce:
 * - Dangling @openfeature/* type references in the bundled index.d.ts
 * - Missing or incompatible inlined types
 * - Broken re-exports from @datadog/flagging-core
 */

import diagnostics_channel from 'node:diagnostics_channel'
import {
  type ClientFingerprint,
  DatadogNodeServerProvider,
  type DatadogNodeServerProviderOptions,
  fetchPrecomputedConfiguration,
  type PrecomputedConfigurationFetchOptions,
  type FlagSelection as RootFlagSelection,
  type SDKDiagnostic as RootSDKDiagnostic,
  type UniversalFlagConfigurationV1,
} from '@datadog/openfeature-node-server'
import {
  type ConfigurationFetchErrorCode,
  ConfigurationPrecomputeError,
  type ConfigurationPrecomputeErrorCode,
  configurationFromRulesBinary,
  configurationFromString,
  configurationToString,
  DatadogCoreProvider,
  type DatadogCoreProviderOptions,
  type FlagSelection,
  type FlagsConfiguration,
  fetchRulesConfiguration,
  type PrecomputeConfigurationOptions,
  type PrecomputeEvaluationError,
  precomputeConfiguration,
  type RulesConfigurationFetchOptions,
  type SDKDiagnostic,
} from '@datadog/openfeature-node-server/rules-based'

// --- Test 1: DatadogNodeServerProvider can be instantiated with correct options ---
// Consumers get the channel from diagnostics_channel.channel() (returns Channel<unknown, unknown>)
// and must cast to the type expected by the provider options.
const exposureChannel = diagnostics_channel.channel(
  'dd-trace:openfeature:exposure'
) as DatadogNodeServerProviderOptions['exposureChannel']

const options: DatadogNodeServerProviderOptions = {
  exposureChannel,
  initializationTimeoutMs: 5000,
}

const provider = new DatadogNodeServerProvider(options)

// --- Test 2: Provider metadata is properly typed ---
const providerName: string = provider.metadata.name

// --- Test 3: Paradigm type is inlined correctly ---
const runsOn: 'server' | 'client' = provider.runsOn

// --- Test 4: Events emitter is accessible and typed ---
const events = provider.events

// --- Test 5: Hooks array is accessible ---
const hooks = provider.hooks

// --- Test 6: UniversalFlagConfigurationV1 type is usable and correctly shaped ---
const config: UniversalFlagConfigurationV1 = {
  createdAt: '2024-01-01T00:00:00Z',
  format: 'universal-flag-configuration',
  environment: {
    name: 'production',
  },
  flags: {},
}

// --- Test 7: setConfiguration accepts the correct type ---
provider.setConfiguration(config)

// --- Test 8: getConfiguration returns the correct type ---
const retrieved = provider.getConfiguration()
if (retrieved) {
  const createdAt: string = retrieved.createdAt
  const format: string = retrieved.format
  void [createdAt, format]
}

// --- Test 9: setError accepts unknown ---
provider.setError(new Error('test error'))

// --- Test 10: initialize returns a Promise<void> ---
const initPromise: Promise<void> = provider.initialize()

// --- Test 11: Provider is compatible with OpenFeature.setProvider ---
// Verifies that our provider can be registered with the OpenFeature SDK without
// type errors. This is the key integration point: if the bundled type
// declarations drift from the Provider interface that @openfeature/server-sdk
// expects, this call will fail to compile.
//
// This test only type-checks when @openfeature/server-sdk is installed (normal
// consumer scenario). In the SSI/dd-trace scenario where the SDK is absent, the
// directive below suppresses the missing-module error and OpenFeature resolves
// to `any`, making the call a type-check no-op.
//
// Run against the minimum supported SDK version to catch regressions early:
//   OF_SERVER_SDK_VERSION=1.15.0 OF_CORE_VERSION=1.3.0 \
//     yarn test:node-install:with-of
//
// biome-ignore lint/suspicious/noTsIgnore: This import must compile both with and without the optional SDK.
// @ts-ignore: @openfeature/server-sdk may not be installed (SSI/dd-trace scenario)
import { OpenFeature } from '@openfeature/server-sdk'

OpenFeature.setProvider(provider)

// Verify all bindings are used (no unused variable errors with strict mode)
void [providerName, runsOn, events, hooks, initPromise]

// Standalone configuration helpers do not require OpenFeature or browser types.
const flagSelection: FlagSelection = { tags: ['checkout'], keyPatterns: ['ffe-*'] } as const
const serverOptions: RulesConfigurationFetchOptions = { apiKey: 'server-key', env: 'prod', flagSelection }
const clientOptions: RulesConfigurationFetchOptions = {
  logger: { error: (message: string) => console.error(message) },
  distributionChannel: 'client',
  clientToken: 'client-token',
  env: 'prod',
  flagSelection,
  timeoutMs: 5000,
  signal: new AbortController().signal,
  fetch: globalThis.fetch,
}
const pendingConfiguration: Promise<FlagsConfiguration> = fetchRulesConfiguration(serverOptions)
const timeoutCode: ConfigurationFetchErrorCode = 'timeout'
void fetchRulesConfiguration(clientOptions)
const decoded: FlagsConfiguration = configurationFromRulesBinary(new Uint8Array())
OpenFeature.setProvider('offline', new DatadogCoreProvider({ configuration: decoded }))
// @ts-expect-error: Synchronous registration requires an initial configuration in the options object.
new DatadogCoreProvider({})
// @ts-expect-error: Configuration is supplied through options, not as a positional argument.
new DatadogCoreProvider(decoded)
const serialized: string = configurationToString(decoded)
const restored: FlagsConfiguration = configurationFromString(serialized)
const precomputeOptions: PrecomputeConfigurationOptions = {
  experimentationOptOutMode: 'future_experiments_only',
  onEvaluationError(error: PrecomputeEvaluationError) {
    const key: string = error.flagKey
    const code: string = error.errorCode
    void [key, code]
  },
}
const snapshot: FlagsConfiguration = precomputeConfiguration(decoded, { targetingKey: 'subject' }, precomputeOptions)
const precomputeError: ConfigurationPrecomputeErrorCode = new ConfigurationPrecomputeError('invalid_context').code
void [snapshot, precomputeError]

// @ts-expect-error: Precomputation takes a parsed configuration, not the serialized wire.
precomputeConfiguration(serialized, {})
// @ts-expect-error: A target context is required.
precomputeConfiguration(decoded)

// @ts-expect-error: Client distribution channel must be explicit; credentials never select the channel.
const missingDistributionChannel: RulesConfigurationFetchOptions = { clientToken: 'token', env: 'prod' }
// @ts-expect-error: Credentials for the other distribution channel must not be sent.
const conflictingCredentials: RulesConfigurationFetchOptions = {
  distributionChannel: 'client',
  clientToken: 'token',
  apiKey: 'key',
  env: 'prod',
}
// @ts-expect-error: The existing Node provider still expects legacy UFC JSON, not FlagsConfiguration.
provider.setConfiguration(restored)
void [pendingConfiguration, timeoutCode, missingDistributionChannel, conflictingCredentials]

// Forwarded unchanged from the target SDK's getClientFingerprint() result.
declare const clientFingerprint: ClientFingerprint
const precomputedSelection: RootFlagSelection = {
  tags: ['team:checkout'] as const,
  keyPatterns: ['checkout-*'] as const,
}
const precomputedFetchOptions: PrecomputedConfigurationFetchOptions = {
  distributionChannel: 'client',
  clientToken: 'token',
  env: 'prod',
  context: {},
  clientFingerprint,
  flagSelection: precomputedSelection,
  logger: { error: (_message: string) => {} },
  experimentationOptOutMode: 'future_experiments_only',
}
void fetchPrecomputedConfiguration(precomputedFetchOptions)
void precomputeConfiguration(decoded, {}, { clientFingerprint })
// @ts-expect-error: Fingerprints are opaque strings, not application-constructed capability objects.
void precomputeConfiguration(decoded, {}, { clientFingerprint: { capabilities: [] } })
// @ts-expect-error: The fetch helper takes the same opaque string contract.
void fetchPrecomputedConfiguration({ ...precomputedFetchOptions, clientFingerprint: { capabilities: [] } })
// @ts-expect-error: Precomputed fetching requires an explicit client channel.
void fetchPrecomputedConfiguration({ clientToken: 'token', env: 'prod', context: {} })
// @ts-expect-error: Server-distributed precomputed fetching is not implemented.
void fetchPrecomputedConfiguration({ distributionChannel: 'server', apiKey: 'key', env: 'prod', context: {} })
// @ts-expect-error: Opt-out mode must be one of the supported policy names.
void fetchPrecomputedConfiguration({ ...precomputedFetchOptions, experimentationOptOutMode: true })
// @ts-expect-error: Selection lists contain strings, not numbers.
void fetchPrecomputedConfiguration({ ...precomputedFetchOptions, flagSelection: { tags: [42] } })
// @ts-expect-error: Selection diagnostics require an error method.
void fetchPrecomputedConfiguration({ ...precomputedFetchOptions, logger: {} })

// The tracer can use the same callback and refresh notifications with either provider.
const onDiagnostic = async (observation: SDKDiagnostic): Promise<void> => {
  const rootObservation: RootSDKDiagnostic = observation
  void rootObservation
}
const coreDiagnosticOptions: DatadogCoreProviderOptions = { configuration: decoded, onDiagnostic }
const nodeDiagnosticOptions: DatadogNodeServerProviderOptions = { exposureChannel, onDiagnostic }
const diagnosticProvider = new DatadogCoreProvider(coreDiagnosticOptions)
const refreshReporter: Pick<
  DatadogNodeServerProvider,
  'reportConfigurationFetchStart' | 'reportConfigurationFetchResult'
> = diagnosticProvider
refreshReporter.reportConfigurationFetchStart()
refreshReporter.reportConfigurationFetchResult(false)
const diagnosticsClosed: Promise<void> = diagnosticProvider.onClose()
void [nodeDiagnosticOptions, diagnosticsClosed]
