# Response signing fixtures

The v1 profile corpus comes from the `../../ffe-response-signing-v1-data` submodule,
pinned to DataDog/ffe-system-test-data main at `54ccf0b81cb428ea34b1bd58ce737e8dd31d0ea9` (the #107 merge commit).
Initialize it with `git submodule update --init packages/browser/test/ffe-response-signing-v1-data`
from the repository root.

- `rfc9421Conformance.spec.ts` runs the 278 response cases through the RFC 9421 verifier (not the
  chain rules) and pins the manifest hash. To update, move the pin, review the corpus diff, and change
  `MANIFEST_SHA256`.
- `chain/v1CorpusChain.spec.ts` runs the chain verifier over each response case that has a certificate,
  a chain header and an anchor, and that expects accept or a chain rule.
- `chain/featureFlagsV1Chain.spec.ts` runs all 805 cases of
  `response-signing/rc-detached/feature-flags-v1/` (543 chain cases and 262 Wycheproof leaf signature
  cases) and pins the hash and the case count of each case file.

These files are test inputs and are not included in the published SDK. Loading
them adds no runtime network requests, certificate fetches or trust anchors.
