# Slices — catalogue, publishing and metering (G4)

**Document status:** Slices. Derived from [`10-design.md`](10-design.md) and
[`20-contract.md`](20-contract.md). The contract is authoritative for every signature named below;
**no slice may introduce one that is absent from it.** Where a slice needs a signature the contract
does not carry, it stops and asks for a contract amendment rather than inventing one.

Each slice is vertical: it runs, and its acceptance criteria are observable from outside the code
that satisfies them. Everything is in this repository. Nothing changes in `SubZeroDev.Adventures`
or `SubZeroDev.Adventures.Content`; [S11](#s11--adventures-campaigns-arrive-by-scheduled-import)
reads what the latter publishes.

**The ordering is the design's risk ordering.** The owner approved Minimal with two changes, and
each is the bet a slice proves first.
[S1](#s1--a-members-pack-plays-and-the-start-counts-against-the-players-quota) proves the first: the
quota check, the session's first write and its ledger row commit in one transaction in the session
adapter, with the engine's `SessionStore` contract unchanged. **S1 is also the brief's narrowest
useful version** (a pack is published, played, and the play counts against the player's quota), and
it carries both tracks, as the brief requires.
[S2](#s2--a-failure-after-commit-pauses-instead-of-serving-a-stale-pointer) proves the second: a
pointer is exposed only once its epoch is held, and a failure after commit pauses what it touched.
[S3](#s3--one-game-service-instance-serves-the-catalogue) enforces the single instance that S1's and
S2's in-process lane depends on. Everything after S3 widens the catalogue's rules, adds the owner's
and members' routes, the import, and turns G4 on in production.

## Decisions that must be taken before the slice that needs them starts

**Every push to `main` redeploys game-api.** `container.yml` deploys the stack whenever an image
changes, and `DEPLOY_GAME_API_ENABLED` is on. Invariant 164 makes startup refuse without the default
limits or the owner principal. So the values a slice makes required must be in the deployed stack's
configuration before that slice **merges**, not merely before G4 is called done.

| Needed before | Value | Whose |
|---|---|---|
| S1 merges | **The default limit values**: `packs_live` 25, `sessions_per_month` 300 (`90-decisions.md`, owner ruling) | Decided |
| S1 merges | **The owner principal**: issuer `https://id.subzerodev.com/realms/operators`, and the owner's subject in it, held in the stack's var-file rather than the repository (`90-decisions.md`, owner ruling) | Supplied |
| S12 starts | **An operators-realm client** issuing the game-service audience, and that realm's JWKS to pin | Defined as `game-owner` in `realm/operators.json` (`90-decisions.md`); registered in production by `configure` |
| S12 starts | **The import source's manifest address and interval** (contract, *Unresolved*). The address is the Pages root of `SubZeroDev.Adventures.Content` | Decided: `adventures`, the Pages `manifest.json`, hourly (`90-decisions.md`) |

S1 adds the settings to `deploy/game-api/compose.yaml` and its README. The owner puts the values in
the stack's var-file and applies it before S1 merges; a value set before the compose file reads it
changes nothing.

**Whether a take-down can be lifted** (design, *Open questions* 2) stays open. No slice builds a
lift, and none needs the answer.

**The Adventures manifest's shape was read at `/plan`** (contract, *Unresolved*), from
`SubZeroDev.Adventures.Content` at `10ea240`: `manifest.json` is `formatVersion` 2, with
`campaigns[]` entries of `file`, `id`, `version` and `digest` (`sha-256:<hex>`), and a top-level
`resolution`. Each referenced file holds `formatVersion`, `catalog`, `campaign` and `strings`. S11
builds against that shape.

---

## S1 — A member's pack plays, and the start counts against the player's quota
**Status:** shipped

Delivers: a member uploads a pack that provides a campaign, and the next fresh start plays it with
no rebuild or restart. Every fresh start, of any campaign, is one ledger row against the playing
account's month, and a start past the account's limit is refused and names the limit.

Touches:
- **Migrations**: the one G4 migration, with every table, the `catalogue_change_seq` sequence, and
  every key, unique, check and index the contract declares
- **Store**: `CatalogueStore` (`loadAll`, `commit`, `limits`), `CommitFailure`, `Limits`,
  `LimitKind`, `LedgerEntry`; `persistence(owner, guard?)` with the guarded first write
  (`StartGuard`, `StartRefusal`), the transaction advisory lock and the database month; the
  in-memory store's per-owner mutex
- **Resolver**: `resolveCatalogue`, providers only: the live pack whose current version carries the
  campaign, else the built-in
- **Activation**: `bootActivation`, `Activation` (`snapshot`, `channel`, `publish`),
  `CatalogueSnapshot`, `CampaignStatus` (`live`), `PackSubmission`, `PublishReceipt`,
  `CatalogueRefusal` (`pack_invalid`, `storage_failure`); the lane, the scratch archive, commit,
  restore and swap
- **Start gate**: `startGate` on both surfaces, answering `session_limit_reached` and
  `quota_unavailable`
- **Account surface**: `POST /account/packs`, answering `201`, `pack_malformed`, `pack_too_large`
  and `pack_invalid`
- **Composition**: `CatalogueSettings` without `import`; boot restoring every stored epoch in change
  order before readiness; each request's session layer built from the snapshot's registry with the
  Platform channel
- **Deployment**: the default-limit and owner settings in `deploy/game-api/compose.yaml` and its
  README

Depends on: none.

Before merge: the default limit values and the owner principal are in the deployed stack's var-file
and applied (*Decisions*, above).

Acceptance:
- **S1.1** game-service started without either default limit, or without the owner principal, exits
  non-zero before listening, and its error names the missing setting.
- **S1.2** A member uploads a valid pack providing a campaign no one else provides. The answer is
  `201` with `live: true` and the campaign in `campaigns`. Without a restart, `list-campaigns` lists
  it, and a fresh start on it plays and accepts an action.
- **S1.3** A pack overriding `world-graph-mvp` makes the next fresh start play the pack's version.
  Its `content_epoch` row holds the `StoredEpoch`, the digest, the resolution id and the ordered pack
  refs, and its `campaign_pointer` row names it. A session started on the built-in before the
  publish keeps accepting actions.
- **S1.4** After a restart, the campaigns from S1.2 and S1.3 are live at the same versions without
  being published again, and readiness answers `503` until boot has restored them.
- **S1.5** A pack the engine refuses answers `422 pack_invalid` with the engine's errors. No row is
  written in any G4 table, no sequence number is taken, and the previous content keeps serving.
- **S1.6** A body that is not JSON, or not a pack, answers `400 pack_malformed`. A body over the
  configured cap answers `413 pack_too_large` without being parsed.
- **S1.7** Each fresh start, on HTTP and on MCP, writes exactly one `session_start` row, holding the
  player's owner, the campaign and the database clock's UTC month. A ledger insert made to fail
  leaves no session row either.
- **S1.8** With the default `sessions_per_month` at N, the account's (N+1)th fresh start this month
  answers `403 session_limit_reached` in the two-member envelope, with `Retry-After` at the start of
  the next UTC month, and writes nothing. Another account still starts, including on a pack the first
  account published.
- **S1.9** On the durable store, N parallel fresh starts by one account at N−1 starts this month
  leave exactly one more session and one more ledger row. Every other start is refused
  `session_limit_reached`.
- **S1.10** `load-game`, `branch-session`, `resume-session` and an action each write no ledger row,
  including for an account at its limit.
- **S1.11** With the store unreachable, or the limit unreadable, a fresh start answers
  `503 quota_unavailable` and no session exists.
- **S1.12** The durable and in-memory stores pass one conformance suite for the guarded write. G2's
  replay, contention and byte-identity proofs and G3's ownership proofs pass unchanged.

Out of scope: refusing an upload on version, ownership or the pack limit (S4). Pausing on a failure
after commit (S2). Idempotency keys (S5). Attachments and dependencies (S6). Any owner route (S7).

## S2 — A failure after commit pauses instead of serving a stale pointer
**Status:** shipped

Delivers: when the runtime cannot activate what Postgres committed, new games on the affected
campaigns are refused until a reload succeeds, instead of starting on content the store no longer
names. Every other campaign keeps serving.

Touches:
- **Activation**: `reload`, `CampaignStatus` (`paused`), the lane's pause-then-reload with backoff,
  `CatalogueRefusal` (`outcome_unknown`), `BootFailure`
- **Start gate**: `content_paused`
- **Composition**: boot's `integrity_failure` and `unsupported` handling

Depends on: S1.

Acceptance:
- **S2.1** With restore into the live archive made to fail after commit, the upload answers `201`
  with `live: false`. Each campaign the change touched is `paused`: a fresh start answers
  `503 content_paused` before the engine is called, `list-campaigns` omits it, and the Platform
  channel answers `undefined`. Untouched campaigns keep starting.
- **S2.2** With the commit's outcome made unknown, the upload answers `503 outcome_unknown` and the
  touched campaigns are `paused`. The same upload retried after recovery answers the committed
  receipt, or commits.
- **S2.3** A second change submitted while the first is failing is not taken until the first one's
  pause is in the snapshot.
- **S2.4** Once the fault clears, a reload succeeds without a restart. Every pause clears, and each
  campaign is live at its committed pointer.
- **S2.5** A restore delayed after commit never exposes the new pointer: a fresh start racing it
  plays the previous version, never a version the live archive lacks.
- **S2.6** A stored epoch whose digest fails integrity stops boot. The process exits non-zero naming
  the campaign id and version.
- **S2.7** A stored epoch the engine reports `unsupported` is never offered. A campaign whose pointer
  names it boots `paused`.

Out of scope: losing the single-instance lock (S3).

## S3 — One game-service instance serves the catalogue
**Status:** shipped

Delivers: a deployment that briefly overlaps two game-service processes still serves from exactly
one, so two activation lanes never run over one catalogue.

Touches:
- **Composition**: the session-scoped advisory lock on a dedicated connection, with its bounded
  retry
- **Activation**: pausing every campaign on lock loss, and reloading once the lock is retaken

Depends on: S2.

Acceptance:
- **S3.1** A second process started against the same database while the first holds the lock does
  not report ready. After the bounded retry it exits non-zero, saying it could not take the lock.
- **S3.2** A second process started as the first exits takes the lock within the retry and serves.
- **S3.3** With the lock's connection terminated from Postgres, every campaign is `paused`. When the
  lock is retaken and a reload succeeds, every campaign is live again, without a restart.
- **S3.4** The deployment notes in `deploy/game-api/README.md` state one instance as G4's
  constraint and what an overlap does.

Out of scope: any cross-instance coordination.

## S4 — Pack versions, pack ownership and the live-pack limit
**Status:** shipped

Delivers: a version once published means one thing forever, a pack id stays with the account that
first published it, the latest override wins by publish order, and an account cannot hold more live
packs than its limit.

Touches:
- **Activation**: `CatalogueRefusal` (`version_exists`, `pack_id_taken`, `pack_limit_reached`),
  `PublishReceipt.replayed`
- **Store**: `CatalogueStore.liveCount`
- **Resolver**: the provider chosen by publish sequence
- **Account surface**: the `200` replay, and the limit's value on `pack_limit_reached`

Depends on: S1.

Acceptance:
- **S4.1** The same pack bytes uploaded again answer `200` with the original receipt and
  `replayed: true`. No row is written and no sequence number is taken.
- **S4.2** The same `(packId, version)` with another digest answers `409 version_exists`.
- **S4.3** A version under a pack id another account published answers `409 pack_id_taken`.
- **S4.4** A new version of a live pack serves new starts. The earlier version's row and epoch stay,
  and a game on the earlier epoch keeps playing.
- **S4.5** Two accounts' packs provide one campaign: new starts play the later publish. A new
  version of the earlier pack makes it the provider.
- **S4.6** With `packs_live` at N, an account's (N+1)th live pack answers
  `403 pack_limit_reached` with `limit` N. A new version of one of its live packs is accepted.
- **S4.7** With the live count unreadable, an upload answers `503 storage_failure` and commits
  nothing.
- **S4.8** Across every upload in S4.1–S4.6, `change_seq` strictly increases, and no `pack_version`
  row's columns differ from when it was inserted.

Out of scope: take-down (S8). Imports counting against the owner (S11).

## S5 — A retried start counts once
**Status:** shipped

Delivers: an HTTP client that retries a fresh start with the same `Idempotency-Key` gets the
original session back, and the player's month counts it once.

Touches:
- **Store**: `CatalogueStore.findStart`; the key's re-read inside the guarded write
- **Start gate**: the replay, `idempotency_key_malformed`, `idempotency_key_reused`
- **HTTP surface**: reading `Idempotency-Key` on `create-session` only

Depends on: S1.

Acceptance:
- **S5.1** A fresh start retried with the same key and campaign answers the first session's id and
  current scene. It writes nothing and the month's count is unchanged.
- **S5.2** The same key with another campaign answers `409 idempotency_key_reused`.
- **S5.3** A key that is empty, longer than 200 characters, or not printable ASCII answers
  `400 idempotency_key_malformed`.
- **S5.4** On the durable store, a retry racing its original leaves exactly one session and one
  ledger row, and both answers name the same session.
- **S5.5** The same key from two accounts starts two sessions.
- **S5.6** An MCP `create-session` takes no key, and two identical MCP calls count twice. No other
  operation reads the header.

Out of scope: idempotency for uploads beyond the digest replay (S4.1).

## S6 — Attachments and dependencies resolve per campaign
**Status:** shipped

Delivers: a member's pack can add a path into someone else's campaign, or build on another pack,
and every player of that campaign gets it on their next start. Each campaign resolves on its own.

Touches:
- **Resolver**: attachments in publish order, the `dependsOn` closure, and the touched set
- **Activation**: `CatalogueRefusal` (`dependency_unavailable`); validation against history in the
  scratch archive

Depends on: S4.

Acceptance:
- **S6.1** A pack attaching to `world-graph-mvp` reaches the next fresh start of it. Two attachments
  resolve in publish order, and the epoch's pack refs list dependencies, then the provider, then the
  attachments.
- **S6.2** A pack whose `dependsOn` names a version that is not stored answers
  `422 dependency_unavailable` naming it.
- **S6.3** A new version of a pack another live pack depends on re-resolves the dependent's
  campaigns, and each gets a new epoch only if its resolution changed.
- **S6.4** Publishing a pack that touches campaign A leaves every other campaign's pointer and epoch
  unchanged.
- **S6.5** A pack whose content collides with an epoch the live archive holds is refused
  `pack_invalid`, and the live archive is unchanged.

Out of scope: a taken-down dependency (S8).

## S7 — The owner is recognised, and sees the catalogue
**Status:** shipped

Delivers: the owner, signed in through the operators realm, reaches owner routes on game-service
through the edge and sees every pack and every campaign's state. To anyone else, the routes do not
exist.

Touches:
- **Edge**: the `operators` named bearer provider (`Platform:Identity:Bearer:operators:*`)
- **Owner authorization**: `isOwner`
- **Account surface**: `GET /account/owner/packs`, `OwnerPackEntry`, `OwnerCampaignEntry`
- **Deployment**: the operators provider's settings in `deploy/game-api/compose.yaml` and its README

Depends on: S4.

Acceptance:
- **S7.1** The edge, configured with the operators provider, passes an operators-realm token with
  the game-service audience to game-service with its issuer and subject. A token with another
  audience is refused at the edge. The edge fetches no key.
- **S7.2** The owner's `GET /account/owner/packs` lists every pack with its publisher, current
  version, publish sequence, source and take-down time, and every campaign with its status and
  resolution id (`null` for the built-in at its initial version).
- **S7.3** A members-realm principal, an operators principal with another subject, and the owner's
  subject under the members issuer each receive exactly the status and body of an unrouted path,
  on every owner route.
- **S7.4** G3's members-realm proofs pass unchanged with both providers configured.

Out of scope: any owner action (S8–S10).

## S8 — The owner takes down any pack
**Status:** shipped

Delivers: the owner removes a live pack, whoever published it. New games fall back to the next
provider or are refused, and games already playing it keep going under the engine's epoch rule
(decision A).

Touches:
- **Activation**: `Activation.takeDown`, `TakeDownReceipt`, `CampaignStatus` (`withdrawn`),
  `CatalogueRefusal` (`pack_taken_down`, `unknown_pack`)
- **Resolver**: dropping a taken-down pack and every pack whose closure includes it
- **Start gate**: `campaign_withdrawn`
- **Account surface**: `POST /account/owner/packs/{packId}/take-down`

Depends on: S6, S7.

Acceptance:
- **S8.1** Taking down the latest provider of a campaign makes new starts play the earlier provider,
  or the built-in. An epoch already stored for that resolution is reused and no new epoch row is
  written.
- **S8.2** Taking down the only provider of a campaign with no built-in withdraws it: a fresh start
  answers `410 campaign_withdrawn` before the engine is called, `list-campaigns` omits it, and the
  channel answers `undefined`. The receipt lists it under `withdrawn`.
- **S8.3** A game started on the taken-down content keeps accepting actions, and its save loads.
  No epoch leaves the live archive or the store.
- **S8.4** A pack depending on the taken-down pack drops from every resolution, and its campaigns
  fall back or are withdrawn. An upload whose `dependsOn` names the taken-down pack answers
  `422 dependency_unavailable`.
- **S8.5** A new version under the taken-down pack id answers `409 pack_taken_down`.
- **S8.6** Repeating the take-down answers the first receipt. A take-down naming a built-in campaign
  or an unknown pack answers `404 unknown_pack`.
- **S8.7** The taken-down pack no longer counts toward its publisher's live packs.

Out of scope: lifting a take-down (owner question, *Decisions* above).

## S9 — The owner sets limits and suspends publishing
**Status:** shipped

Delivers: the owner raises or lowers one account's limits and stops one account publishing, without
touching its play or its live packs. Deleting an account leaves what other players depend on.

Touches:
- **Store**: `setOverride`, `LimitOverride`, `suspended`, `setSuspended`
- **Account surface**: `PUT /account/owner/accounts/suspension` (`SuspensionBody`),
  `PUT /account/owner/accounts/limits` (`LimitsBody`), `publishing_suspended`,
  `request_malformed`

Depends on: S7.

Acceptance:
- **S9.1** A suspended account's upload answers `403 publishing_suspended`. Its live packs keep
  serving, and its fresh starts are counted and allowed as before.
- **S9.2** Lifting the suspension lets the account upload again.
- **S9.3** An override of `sessions_per_month` applies to the account's next fresh start. Setting
  both fields `null` deletes the override row, and the default applies again.
- **S9.4** An override of `packs_live` applies to the account's next upload. The owner overrides
  their own limits like anyone's.
- **S9.5** A body with a negative value, a missing issuer or subject, or an unknown member answers
  `400 request_malformed`.
- **S9.6** Deleting an account (G3) removes its sessions, saves and profiles, and leaves every G4
  row. Its live packs keep serving and its ledger rows keep counting this month.

Out of scope: plans, tiers and any usage page (brief, Non-goals).

## S10 — A member reports a pack to the owner
**Status:** shipped

Delivers: a member flags a pack, and the owner sees the report. Nothing is taken down
automatically.

Touches:
- **Store**: `addReport`, `listReports`, `ReportEntry`
- **Account surface**: `POST /account/packs/{packId}/reports` (`NewReportBody`),
  `GET /account/owner/reports`, `report_malformed`, `unknown_pack`

Depends on: S7.

Acceptance:
- **S10.1** A report answers `201` with a report id, and the owner's list shows it with the pack,
  the version if given, the reporter, the text and the time.
- **S10.2** The same member reporting the same pack and version again answers `200` with the first
  id, and the list shows one report.
- **S10.3** Text that is empty or longer than 2000 characters answers `400 report_malformed`. An
  unknown pack answers `404 unknown_pack`.
- **S10.4** No report changes any pack, pointer, limit or suspension.

Out of scope: notifying the owner outside the route.

## S11 — Adventures' campaigns arrive by scheduled import
**Status:** shipped

Delivers: game-service keeps Adventures' published campaigns in its catalogue without a hand-made
upload, through the same validation and lane as an upload, and never undoes the owner's take-down.

Touches:
- **Import**: `runImport`, `ImportSettings`, `ImportReport`; the manifest shape read at `/plan`
  (*Decisions* above), each entry mapped to a pack published as the owner with source `import` and a
  version derived from the entry's digest
- **Store**: `importRecord`, `writeImportRecord`
- **Composition**: `CatalogueSettings.import`, the schedule, the run once after boot
- **Deployment**: the import settings in `deploy/game-api/compose.yaml` and its README

Depends on: S8.

Acceptance:
- **S11.1** With an import source configured and no manifest address or interval, startup exits
  non-zero naming the setting. An `http` address is refused the same way.
- **S11.2** Against a fixture copy of the manifest and its files, every campaign it lists is
  published as the owner with source `import`, and a fresh start on each accepts an action.
- **S11.3** A run with the manifest's digest unchanged publishes nothing.
- **S11.4** A file whose digest differs from the manifest's is recorded, and nothing from that file
  is published.
- **S11.5** An entry naming a taken-down pack is skipped and recorded. An entry the engine refuses
  is recorded and its previous version keeps serving.
- **S11.6** Imported packs count against the owner's live packs, and an entry past the limit is
  recorded `pack_limit_reached`.
- **S11.7** An unreachable source is recorded and changes nothing that is served.
- **S11.8** Import entries and uploads submitted together pass the lane one at a time, and every
  change sequence number is distinct.
- **S11.9** game-service's only outbound connections are to its store and the configured source
  (G3 invariant 125, as amended).

Out of scope: changing Adventures' own publishing path or its repositories (brief, Non-goals).

## S12 — G4 serves in production, and its documentation says so
**Status:** shipped

Delivers: the owner signs in through the operators realm against the live game-api, Adventures'
campaigns are imported there, and the documents that called G4 blocked say it shipped.

Touches:
- **Deployment**: the operators provider and the import source enabled in the deployed stack
- **Documentation**: the implementation plan §5 G4 entry and the hosting contract §8 row (both
  stale, per the brief's *Environment*), and `workloads/game-service/README.md`

Depends on: S11, and the operators-realm client and the import settings (*Decisions* above).

Acceptance:
- **S12.1** The deployed game-api reports this commit on `/health/deployed`, and readiness is
  ready.
- **S12.2** Through the live edge, the owner's `GET /account/owner/packs` lists the imported
  Adventures packs, and a member principal receives the unrouted response.
- **S12.3** Through the live edge, `list-campaigns` includes each imported Adventures campaign and
  `world-graph-mvp`.
- **S12.4** The implementation plan's G4 entry no longer says it is blocked on content-pack
  resolution, and the hosting contract §8 row no longer lists it as unbuilt.
- **S12.5** The documentation build passes.

Out of scope: a second instance, eviction from the archive, and billing.

## S13 — The public roadmap states G4's non-goals, not D5's
**Status:** in progress
Status: todo

Delivers: someone reading the public roadmap while G4's ledger is active sees what G4 rules out,
instead of the closed D5 brief's list (issue #442).

Touches:
- **Site**: `site/src/roadmap/roadmapData.ts` (`briefNonGoals` and its comment) and
  `site/src/roadmap/roadmapData.test.ts`

Depends on: none.

Acceptance:
- **S13.1** While `design/30-slices.md` exists, the exported `nonGoals` has one entry per bullet
  under `design/00-brief.md` § *Non-goals*, in the brief's order. Each title is that bullet's bold
  lead without its closing full stop. For G4 that makes 9 entries, the first being "An approval step
  before a member's pack goes live".
- **S13.2** A test reads `design/00-brief.md` and fails if the list and the brief's *Non-goals*
  bold leads differ in count, order or text. Replacing the brief with another effort's, without
  replacing the list, fails it.
- **S13.3** Between efforts (`design/30-slices.md` absent) `nonGoals` is still empty; the existing
  between-efforts test passes unchanged.
- **S13.4** The site's tests and build pass.

Out of scope: generating the list from the brief at build time, changing how the roadmap page lays
out non-goals, and editing the brief.
