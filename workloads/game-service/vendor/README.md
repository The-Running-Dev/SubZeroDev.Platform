# Vendored package tarballs

Two packed npm tarballs, declared as `file:` dependencies in
[`../package.json`](../package.json):

| Tarball | Built from |
|---|---|
| `subzerodev-service-contract-0.19.0.tgz` | `SubZeroDev.ServiceContract`, `npm pack` of `main` at [`7229c60`](https://github.com/The-Running-Dev/SubZeroDev.ServiceContract/commit/7229c60c3398c38276e6c4fc7d7f9a0cff1e8ded) ([ServiceContract #32](https://github.com/The-Running-Dev/SubZeroDev.ServiceContract/pull/32)); sha256 `c57ac16c19823c6178697e76b2844efeffbd8c76eeab9b05cfd947527b6f2d15` |
| `the-running-dev-game-engine-0.19.4.tgz` | `SubZeroDev.GameEngine` `0.19.4` release candidate, commit [`e7269be`](https://github.com/The-Running-Dev/SubZeroDev.GameEngine/commit/e7269beaaa4d41131446a0acf68687819cbf5cf8), not yet published: the archive the release validation run `49837232338` packed, which publishing re-verifies (and byte-identical to the copy vendored in `SubZeroDev.ServiceContract`); sha256 `7327f08424498568c72d22c8eeaef1b5bd4d79c628b27ef4a81c73dd84c4a031` |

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
`SubZeroDev.ServiceContract` generates its `0.19.0` contract against the engine's `0.19.4`, so both
pins move together in this bump.

**At `0.19.4` nothing this workload implements changes.** It is a patch: `branchSession` now reads
its source from the store under the session lock, so a branch sees what another instance committed.
Contract `0.19.0` differs from `0.18.0` only in `engineVersion`. The adapter, migrations and conformance allowlist are
untouched.

**At contract `0.15.0` the `create-session` request narrows `kindProfileData`** beside the
`audience` it already narrowed, so `start_game` and `POST /v1/create-session` accept exactly
`{ campaignId, seed?, profileId? }` — the three keys the engine's own local MCP server closes
`start_game` to ([ServiceContract #27](https://github.com/The-Running-Dev/SubZeroDev.ServiceContract/issues/27)).
Nothing this workload implements changes: both transports validate against the contract's schema,
so the narrowing reaches them with the tarball. `tests/mcp-parity.test.ts` holds the refusals, the
positional binding and the error envelope on both transports, with and without the start gate.

**At `0.19.0` nothing this workload implements changes.** The session store, its error codes, the
host ports and every exported type are as at `0.18.0`; the record format stays 2, and the bundled
campaigns are unchanged. What `0.19.0` adds is a local stdio MCP host (`game-engine mcp`) that this
workload does not run. Its one trace here is the base reason code `invalid_arguments`, which that
host answers a malformed tool call with: the golden transcript's `get-strings` catalog gains its
one key, `core.reason.invalid_arguments`, and nothing else in the transcript moves. The adapter,
migrations and conformance allowlist are untouched.

**At `0.18.0` nothing this workload implements changes.** The session store, its error codes, the
host ports and every exported type are as at `0.17.0`; the record format stays 2. The only change is
content this workload passes through: the bundled `hollow-moon` campaign goes to `1.3.0`, which adds
the Wick Coast and ends the journey at `beacon-lit`; the King's fall becomes the achievement
`king-fallen`. The golden transcript does not change. The adapter, migrations and conformance
allowlist are untouched.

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

**The engine tarball is vendored before it is published.** The engine's release workflow runs
this workload against the exact archive it is about to publish, so each version's archive is
vendored as a release candidate first. Publishing re-packs the tagged commit and refuses unless the
digest matches, so once published the vendored file is the published archive byte for byte. `0.19.4`
is vendored as a candidate and is not published yet. The contract tarball is still unpublished (above). Its digest is not reproducible across checkouts: the content contract's
generated definition names carry a structure hash that differs between builds of the same commit,
with identical bodies. The digest above is the pack of the merged commit, and is the identity.
