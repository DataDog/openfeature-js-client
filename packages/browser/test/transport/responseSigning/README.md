# Response signing fixtures

Public v1 is the first release of this protocol. Earlier v1/v2 POCs and the draft
v3 format were never public compatibility targets. The native verifier rejects
prototype request versions, response versions and transcript domains; X.509 v3
certificate encoding is unchanged.

The core corpus, nested-DER certificate regressions, and subject-DER,
extension-profile, and near-expiry supplements come from the exact
`ffe-system-test-data` revision pinned by `../../ffe-response-signing-data`.
Initialize it with `git submodule update --init packages/browser/test/ffe-response-signing-data`
from the repository root. CI checks out submodules and Dependabot proposes pin updates.

Run `yarn workspace @datadog/openfeature-browser test --runInBand test/transport/responseSigning/verification.spec.ts`.
The verifier consumes all 46 core response cases, both nested-DER cases, and all
14 supplemental response cases. It also checks four isolated certificate cases. The
two private-key matching cases apply only to server signers. Tests check the
original fixture hashes so byte changes require deliberate review. The separate
public-only KeyUsage regression remains a native supplementary test.

These files are test inputs and are not included in the published SDK. Loading
them adds no runtime network requests, certificate fetches or trust anchors.

The RFC 9421 (v1 profile) corpus comes from a second submodule,
`../../ffe-response-signing-v1-data`, pinned to DataDog/ffe-system-test-data#95 at
`60f8276e3501fc05b616291ba5a477ca9c5ff50f`. That revision replaces the files that
`verification.spec.ts` reads, so the two verifiers use separate pins. Initialize it with
`git submodule update --init packages/browser/test/ffe-response-signing-v1-data`.
`rfc9421Conformance.spec.ts` runs all 264 response cases and pins the manifest hash; to
update, move the pin, review the corpus diff, and change `MANIFEST_SHA256`. After #95
merges, move the pin to its merge commit.
