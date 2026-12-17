# Response signing fixtures

The v1 profile corpus comes from the `../../ffe-response-signing-v1-data` submodule,
pinned to DataDog/ffe-system-test-data#95 merge commit `4d8f2153aa83fe380380cbc393c0181692bda9e2`.
Initialize it with `git submodule update --init packages/browser/test/ffe-response-signing-v1-data`
from the repository root.

- `rfc9421Conformance.spec.ts` runs all 278 response cases and pins the manifest hash.
  To update, move the pin, review the corpus diff, and change `MANIFEST_SHA256`.
- `chain/featureFlagsV1Chain.spec.ts` runs all 718 cases of
  `response-signing/rc-detached/feature-flags-v1/` (456 chain cases and 262 Wycheproof leaf signature
  cases) and pins the hash and the case count of each case file.

These files are test inputs and are not included in the published SDK. Loading
them adds no runtime network requests, certificate fetches or trust anchors.
