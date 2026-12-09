# Vendored package tarballs

Two packed npm tarballs, declared as `file:` dependencies in
[`../package.json`](../package.json):

| Tarball | Built from |
|---|---|
| `subzerodev-service-contract-0.12.0.tgz` | `SubZeroDev.ServiceContract`, `npm pack` of `main` at [`70da8ed`](https://github.com/The-Running-Dev/SubZeroDev.ServiceContract/commit/70da8ed) ([ServiceContract #22](https://github.com/The-Running-Dev/SubZeroDev.ServiceContract/pull/22)); sha256 `7027eaf8b9d5f4ad0280ab3098fca6a0413e3b401569a2b708babd551041db6c` |
| `the-running-dev-game-engine-0.17.0.tgz` | `SubZeroDev.GameEngine`, the `0.17.0` release candidate, commit `0559f781ca2271a5c61e370f98b366cf72d2f1c0`, the archive the engine's release validation run `48381054441` packed and recorded (byte-identical to the copy vendored in `SubZeroDev.ServiceContract`); sha256 `929553bbb0c1e394cbe2b5e3b52b537f4f35532f72e571591c722c49d5f02116` |

**Neither package is published to a public registry yet.** The `@subzerodev` npm organisation is
still unreserved — [Platform issue #81](https://github.com/The-Running-Dev/SubZeroDev.Platform/issues/81)
tracks it — and until it closes there is no registry to resolve either name from. The same
constraint is why S2.9's publish criterion runs against a local ephemeral registry rather than live
npm (`design/g1/90-decisions.md`, 2026-08-09).

Vendoring the **packed tarball** rather than linking the sibling source tree is deliberate, and is
the shape `SubZeroDev.ServiceContract` already uses for the engine. A `file:` link into a checkout
resolves through `src/`, so the workload would pass while `exports`, `files` and the declaration
emit were all still broken — proving nothing about the artifact that actually ships.

**This is not a copy of the contract** in the sense S3.15 forbids. It is `SubZeroDev.ServiceContract`'s
own published output, unmodified, consumed through the package's public entry point
(`loadPublishedContract`). Nothing in this repository authors, edits or regenerates a contract; the
row set, the schemas and the status mapping have exactly one home, and it is the other repository.

Both tarballs are replaced wholesale on a version bump — never edited in place.

**The engine tarball moves in lockstep with the contract's `engineVersion`, not on its own
schedule.** `compose()` asserts the loaded contract's recorded `engineVersion` against
`ENGINE_VERSION`, resolved from whichever engine package is actually installed
(`20-contract.md`, "the artifact cannot claim a version the resolved engine does not have").
`SubZeroDev.ServiceContract` generates its `0.12.0` contract against the engine's `0.17.0`
candidate, so this repository's own engine pin moves to the same `0.17.0` in the same commit —
otherwise every startup fails `EngineVersionMismatch` before the listener ever binds.

**At `0.17.0` nothing this workload implements changes.** The session store, its error codes, the
host ports and every exported type are as at `0.16.0`; the record format stays 2. What moves is
content and kind behaviour this workload passes through: the bundled `hollow-moon` campaign goes to
`1.2.0` (its whole journey, ending at the King's fall), and the engine's tier 3 reachability search
enumerates named choice parameters and host results. The golden transcript does not change. The
adapter, migrations and conformance allowlist are untouched.

**At `0.16.0` the session store's record shape and its error codes grow, and the adapter is
unchanged.**
- `StoredSessionRecord` gains an optional `checkpoints` array. `src/store.ts` does not persist it,
  which the engine allows: its type names "an adapter dropped it" as one reason a record has none.
  Such a session still loads, plays and branches; what it lacks is the per-entry digests a capture
  of it would be compared against. The conformance check's record-key allowlist
  (`src/conformance.ts`) admits the key, since a record the engine hands the store may now carry it.
- `SessionStoreErrorCode` gains `history_not_replayable`, which the engine raises when a stored
  session's log no longer replays and so cannot be branched. The contract maps it to `409`; this
  workload has no mapping of its own to change.

What else `0.16.0` adds — story-graph choice parameters, result awaits, branch nodes, the
`reportResult` host-result channel, session events and the `campaigns` package subpath — sits on
content and kinds this workload passes through rather than implements. Its trace here is the golden
transcript's `get-strings` catalog, which gains fifteen keys. The migrations are untouched. Earlier
bumps: `0.15.0` and `0.14.0` touched only content composition and kinds; the `0.12.0` host-port
changes (`revision`, `initialization`, profile `kindData`) landed in #353 and are recorded in
`design/d5/90-decisions.md`.

**The engine tarball is a release candidate, not yet a published release.** The engine's release
workflow runs this workload against the exact archive it is about to publish, so the archive is
vendored first. Publishing `0.17.0` re-packs the tagged commit and refuses unless the digest
matches, so once published this file is the published archive byte for byte. The contract tarball is
still unpublished (above). Its digest is not reproducible across checkouts: the content contract's
generated definition names carry a structure hash that differs between builds of the same commit,
with identical bodies. The digest above is the pack of the merged commit, and is the identity.
