# Vendored package tarballs

Two packed npm tarballs, declared as `file:` dependencies in
[`../package.json`](../package.json):

| Tarball | Built from |
|---|---|
| `subzerodev-service-contract-0.23.0.tgz` | `SubZeroDev.ServiceContract`, `npm pack` of `main` at [`9274740`](https://github.com/The-Running-Dev/SubZeroDev.ServiceContract/commit/92747408ba3eb0cd906b07613a3ca9de2f65ada5) ([ServiceContract #36](https://github.com/The-Running-Dev/SubZeroDev.ServiceContract/pull/36)); sha256 `d8ffdd747bbd9bd5a033418c0cf93cd7db550d3aa05bba8d4ef169785535d39d` |
| `the-running-dev-game-engine-0.21.0.tgz` | `SubZeroDev.GameEngine` `0.21.0` release candidate, commit [`bdb47ae`](https://github.com/The-Running-Dev/SubZeroDev.GameEngine/commit/bdb47aeef01e576d601f906a39ebfd1062a8a1c5), not yet published; publishing re-packs the tagged commit and re-verifies the digest (byte-identical to the copy vendored in `SubZeroDev.ServiceContract`); sha256 `ebbfacd40eac19de4d71e048eb3404dce8963f31abe8e8471d0c0867190af327` |

**Neither package is published to a public registry yet**, so there is no registry to resolve either
name from. The public npm scope is `@subzerodevelopment`
([ADR-003](../../../docs/docs/adr/ADR-003-package-scopes-and-registries.md)); the contract package
is still built as `@subzerodev/service-contract` until its own repository renames it. The same
lack of a published package is why S2.9's publish criterion runs against a local ephemeral registry
rather than live npm (`design/g1/90-decisions.md`, 2026-08-09).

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
`SubZeroDev.ServiceContract` generates its `0.23.0` contract against the engine's `0.21.0`, so both
pins move together in this bump.

**At `0.21.0` nothing this workload implements changes.** The release adds the engine's `check` and
`check-mcp` commands, which this workload does not run. Contract `0.23.0` differs from `0.22.0` only
in `engineVersion`.

**At `0.20.0` sessions can be deleted.** `SessionRecordStore.delete` is a required port member, so
both adapters implement it, conditional on `revision`, and the conformance checks cover it. Contract
`0.22.0` adds the `delete-session` operation (MCP tool `delete_session`), which both transports serve
from the contract row. No migration changes.

**At `0.19.6` nothing this workload implements changes.** The one source change is
`SceneBody.bindings`, optional and projection-only; the adapter, migrations and conformance
allowlist are untouched. Contract `0.21.0` differs from `0.20.0` only in `engineVersion`.

**At `0.19.5` nothing this workload implements changes.** It adds the `/conformance` subpath, a
test-only persistence conformance suite this workload does not import. Contract `0.20.0` differs
from `0.19.0` only in `engineVersion`. The adapter, migrations and conformance allowlist are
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
digest matches, so once published the vendored file is the published archive byte for byte. `0.21.0`
is vendored as a candidate and is not published yet. The contract tarball is still unpublished (above). Its digest is not reproducible across checkouts: the content contract's
generated definition names carry a structure hash that differs between builds of the same commit,
with identical bodies. The digest above is the pack of the merged commit, and is the identity.
