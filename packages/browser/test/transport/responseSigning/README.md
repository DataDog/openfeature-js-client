# Response signing fixtures

Public v1 is the first release of this protocol. Earlier v1/v2 POCs and the draft
v3 format were never public compatibility targets. The native verifier rejects
prototype request versions, response versions and transcript domains; X.509 v3
certificate encoding is unchanged.

Signature version `1` carries the intermediate certificates in
`x-datadog-feature-flags-signing-chain`, and the transcript ends with
`SHA256(leaf) || u8(n) || SHA256(intermediate[0]) || ... || SHA256(intermediate[n-1])`.
`../../ffe-response-signing-data/response-signing/chain/` holds test credentials issued by a local test CA (credential JSON `version` 1)
and the public test roots `root-a.pem` and `root-b.pem`. The private keys are test-only.
Leaves are valid for 72 hours, so the tests inject `now` (`FIXTURE_NOW` in `chainFixtures.ts`).
`verification.spec.ts` covers the chain fixture table, the transcript, and synthetic chains
that change one certificate-profile rule at a time.

`../../ffe-response-signing-data/response-signing/chain/staging-us1-dc-intermediate.pem` is the public us1.staging DC intermediate.
A test checks that it links to the bundled staging root under the client profile.

The chain fixtures and all six shared v1 suites come from the `ffe-response-signing-data` git submodule
(`ffe-system-test-data`, `response-signing/`). `verification.spec.ts` checks the SHA-256 of `v1/manifest.json`. To refresh, move the submodule to a new
commit and update the manifest hash in `verification.spec.ts` in the same change.

Run `yarn workspace @datadog/openfeature-browser test --runInBand test/transport/responseSigning/verification.spec.ts`.
The verifier runs all 116 shared response cases: 96 core, four isolated-certificate,
two nested-DER, two subject-DER, six near-expiry and six extension-profile cases.
It skips `signing_cases`, because they apply only to signers. A case
`anchor_der_base64` replaces the file anchor for that case. Each rejected case
asserts its `sdk_reason`, the shared reason code. `rejection_reason` is a rule code. The test pins the upstream manifest hash and checks each file against the
manifest, so byte changes require a deliberate copy from a new commit. The KeyUsage
named-bit-list regression is a synthetic native test in `verification.spec.ts`.

These files are test inputs and are not included in the published SDK. Loading
them adds no runtime network requests, certificate fetches or trust anchors.

## Response signing v2 (RFC 9421 profile, prototype)

`rfc9421Fixtures.ts` is an independent v2 test signer. It is written from
`response-signing/v2/PROFILE.md` and RFC 9421 only, and does not call the SDK.
It builds the request field lines, the signature base and a raw `r || s`
signature with the chain credentials above.

- `rfc9421.spec.ts` has one group for each verifier step and rule of PROFILE.md.
  Each rejection asserts the shared reason code and the v2 rule code.
- `structuredFields.spec.ts` tests the strict RFC 8941 parser and serializer.
- `providerV2.spec.ts` tests v2 as the default protocol through the provider.
- `rfc9421Conformance.spec.ts` runs every response case of
  `response-signing/v2/corpus.json` and pins the SHA-256 of `v2/manifest.json`.
  The response headers go through `Headers.append`, so repeated field lines
  arrive joined with `, `, as in a browser. For an accepted case, the test
  compares the base of the last WebCrypto `verify` call with `signature_base`.
  For a rejected case, it asserts `sdk_reason`. It also asserts the rule code,
  except for a case with `rule_code_informative` and for the v1 chain codes
  (rule 8), which the browser reports as `chain` or `certificate-time`. For a case with
  `platform_dependent`, it asserts only that the verifier rejects.
