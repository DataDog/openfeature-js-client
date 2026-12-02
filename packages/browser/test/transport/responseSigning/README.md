# Response signing fixtures

Response signing v1 is the FFE profile of RFC 9421 HTTP
Message Signatures. The earlier custom transcript prototype is removed. The SDK
does not send its request headers and does not accept its proof headers. X.509 v3
certificate encoding is unchanged.

`../../ffe-response-signing-data/response-signing/chain/` holds test credentials issued by a local test CA (credential JSON `version` 1)
and the public test roots `root-a.pem` and `root-b.pem`. The private keys are test-only.
Leaves are valid for 72 hours, so the tests inject `now` (`FIXTURE_NOW` in `chainFixtures.ts`).

`../../ffe-response-signing-data/response-signing/chain/staging-us1-dc-intermediate.pem` is the public us1.staging DC intermediate.
A test checks that it links to the bundled staging root under the client profile.

These files are test inputs and are not included in the published SDK. Loading
them adds no runtime network requests, certificate fetches or trust anchors.

## Test signer and tests

`rfc9421Fixtures.ts` is an independent test signer. It is written from
`response-signing/v1/PROFILE.md` and RFC 9421 only, and does not call the SDK.
It builds the request field lines, the signature base and a raw `r || s`
signature with the chain credentials above. Its signatures are low-s.
`flipS` gives the high-s encoding of the same signature.

- `verification.spec.ts` covers the chain fixture table, the bundled root, the
  leaf floor, the clock floors, and synthetic chains that change one
  certificate-profile rule at a time.
- `verification.spec.ts` also has the ffe-v1 algorithm rules: every certificate
  signature is `ecdsa-with-SHA256` without parameters, and every certificate key
  is an uncompressed P-256 point. Each case changes one field of one role.
- `certificateFuzz.spec.ts` is a seeded fuzz test of `parseCertificate` and of
  `verifyResponse` with a malformed chain certificate. Every failure must be a
  `ResponseVerificationError`. Set `FUZZ_SEED` and `FUZZ_RUNS` for a longer run.
- `ffeV1Chain.spec.ts` runs the 988 chain-only ffe-v1 cases of
  `response-signing/rc-detached/ffe-v1/` in the `ffe-v1-chain-data` submodule
  (DataDog/ffe-system-test-data#93). Each case goes through `proofCertificates`,
  `verifyChain` without the proof window, and `verifyLeafSignature`. The verdict
  must match. The browser reports the rule 8 certificate codes as `chain`. The
  test pins the SHA-256 of each case file.
- `signingOptIn.spec.ts` tests the default entry point without
  `enableResponseSigning()`, and checks that the import graphs of `index.ts`
  and `rules-based.ts` contain no signing module. The other provider tests call
  `enableResponseSigning()` first.
- `rfc9421.spec.ts` has one group for each verifier step and rule of PROFILE.md.
  Each rejection asserts the shared reason code and the rule code.
- `structuredFields.spec.ts` tests the strict RFC 8941 parser and serializer.
- `provider.spec.ts` tests the provider states, including proof expiry and
  `maxStaleAge`.
- `providerRfc9421.spec.ts` tests the request headers, the debug rule codes and
  the edge `x-datadog-feature-flags-signing-skipped` header through the provider.
- `rfc9421Conformance.spec.ts` runs every response case of
  `response-signing/v1/corpus.json` of the `ffe-response-signing-data` git
  submodule (`ffe-system-test-data`), and pins the SHA-256 of
  `v1/manifest.json`. To refresh, move the submodule to a new commit and update
  the manifest hash in the same change.
  The response headers go through `Headers.append`, so repeated field lines
  arrive joined with `, `, as in a browser. For an accepted case, the test
  compares the base of the last WebCrypto `verify` call with `signature_base`.
  For a rejected case, it asserts `sdk_reason`. It also asserts the rule code,
  except for a case with `rule_code_informative` and for the chain codes
  (rule 8), which the browser reports as `chain` or `certificate-time`. For a case with
  `platform_dependent`, it asserts only that the verifier rejects. It skips
  `signing_cases`, because they apply only to signers.
