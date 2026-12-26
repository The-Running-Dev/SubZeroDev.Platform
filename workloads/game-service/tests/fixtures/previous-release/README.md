# Previous-release adapter fixture

The canonical source is Platform commit
[`7c82c565a6c23743a5914fa2bdfe7fca5feb87e8`](https://github.com/The-Running-Dev/SubZeroDev.Platform/tree/7c82c565a6c23743a5914fa2bdfe7fca5feb87e8),
the last commit to vendor GameEngine 0.12.0. The JavaScript here is TypeScript's type-erased
output from that commit's store, local imports and four migrations, without behavior edits. The
engine tarball is copied byte for byte from the same commit and installed under the test-only
`@the-running-dev/game-engine-previous-release` alias. `manifest.json` records source and output
SHA-256 hashes; the tests verify every output before opening a store.

Do not patch this directory to make a test pass. From `workloads/game-service`, with the pinned
commit available in Git and the lockfile's TypeScript installed, regenerate with:

```bash
node --import tsx scripts/regenerate-mixed-version-fixture.ts previous-release
```

**Unlike [`../pre-upgrade/`](../pre-upgrade/README.md), this fixture moves on every engine
upgrade.** `tests/support/mixed-version.ts` refuses to load it unless the candidate engine is
`PREVIOUS_RELEASE_CANDIDATE`. An upgrade re-pins it: point the `previous-release` entry in
`scripts/regenerate-mixed-version-fixture.ts` at the commit that vendored the outgoing release,
regenerate, update the alias in `package.json` and both constants in the support file.

`tests/previous-release.test.ts` runs the outgoing and incoming releases against one schema:
alternating session writes with saves loaded across, profile reads in both directions with kindData
kept and format 2 stored, and code rollback over the incoming release's schema and data. These are
adapter and runtime checks against PostgreSQL, not evidence that a production rolling deployment
has been exercised.

**Held at 0.12.0 across the 0.14.0, 0.15.0, 0.16.0, 0.17.0, 0.18.0, 0.19.0, 0.19.1, 0.19.2, 0.19.3, 0.19.4, 0.19.5, 0.19.6, 0.20.0 and 0.21.0 bumps, deliberately.** The outgoing release's commit (`d4184d1`)
is a G3-shape, owner-scoped adapter. This fixture is the last ownerless G2-shape adapter, and
`previous-release.test.ts`, `owner-scope.test.ts` (S2.10) and `pre-g3-deletion.test.ts` (S9.1) use it
as the G2 schema and row writer; re-pinning would turn them into G3-versus-G3 tests and drop the
G2-instance-after-migration coverage. At `0.14.0` and `0.15.0` neither the session store nor the host
ports change, so only `PREVIOUS_RELEASE_CANDIDATE` moved, each time. At `0.16.0` the session record
gains an optional `checkpoints` field that this workload's adapter does not persist, which the engine
allows, so a G2 writer is still the right comparison and again only the constant moved. At `0.17.0`
neither the store nor the ports change, and only the constant moved; at `0.18.0`, `0.19.0`, `0.19.1`, `0.19.2`, `0.19.3`, `0.19.4`, `0.19.5` and `0.19.6` the same. At `0.20.0` the
session port gains `delete`, which changes no row, so only the constant moved. At `0.21.0`
neither the store nor the ports change, and only the constant moved. Re-pin when a
store or port change makes a G2 writer the wrong comparison.
