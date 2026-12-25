# Slices — catalogue, visibility and members' own versions (G5)

**Document status:** Slices. Derived from [`10-design.md`](10-design.md) and
[`20-contract.md`](20-contract.md). The contract is authoritative for every signature named below;
**no slice may introduce one that is absent from it.** Where a slice needs a signature the contract
does not carry, it stops and asks for a contract amendment rather than inventing one. The resolved
scope and remaining open decisions are named in
[*Decisions*](#decisions-that-must-be-taken-before-the-slice-that-needs-them-starts).

Each slice is vertical: it runs, and its acceptance criteria are observable from outside the code
that satisfies them. Everything is in this repository. G5 changes nothing in
`SubZeroDev.Adventures` or `SubZeroDev.Adventures.Content`, the edge or the identity realms.

**The ordering is the design's risk ordering.** The owner approved eager visible-set classes, and
the bets under it are proved in the order they could fail.
[S1](#s1--a-request-reads-one-snapshot-and-builds-its-channel-for-its-viewer) proves the first:
the engine can be offered per-viewer content by a synchronous channel closed over the request's
principal, with one snapshot read at entry (F1, F2), before any visibility exists.
[S2](#s2--visibility-is-stored-and-every-existing-pack-is-public) proves the migration over G4's
data (F10) and the durable self sharing-code prerequisite before S3.
[S3](#s3--a-pack-shared-with-named-players-changes-only-their-play) is the brief's
narrowest useful version and the first slice that computes classes and writes class pointers (F3).
[S4](#s4--dependencies-and-invalid-resolutions-respect-the-audience) and
[S5](#s5--a-member-changes-who-can-see-a-pack) prove the two refusals the owner ruled on (F5, and
invariant 176's count-only detail). [S6](#s6--a-failure-after-commit-pauses-the-campaign-for-every-class)
proves the pause ruling (F6). [S7](#s7--a-member-pins-rolls-back-and-unpins-a-version) proves that a
pin never reorders precedence (F7). Usage, labels, the two listings and reports widen what the
proved model already holds. [S13](#s13--g5-serves-in-production-and-its-documentation-says-so)
turns G5 on in production.

## Decisions that must be taken before the slice that needs them starts

**G5 adds no setting, no deployable and no secret.** Every push to `main` redeploys game-api, and the
migration in S2 runs on the production database at that deploy. Nothing needs to be in the stack's
configuration before any slice merges. S2 is the first slice that changes production data, and its
acceptance criteria include the migration over G4-shaped data.

| Needed before | Value | Whose |
|---|---|---|
| S2 finishes, before S3 starts | **How a member names another member.** One stable opt-in tenant-local sharing code per verified `OwnerKey`, issued by the game service. Member HTTP names codes, never pairs; internal audiences remain pairs. No directory, handles, display names or tenant changes | Owner, 2026-12-23 |
| S10 and S11 | **Title source.** Engine 0.19.6 supplies no authored pack title or author; pack title is pack id and campaign title is its `titleKey` resolved through the viewer's listed registry strings | Owner, 2026-12-23 |
| Deferred beyond G5 | **Public attribution and author search.** Invariant 184 and listing DTOs are now title-only. An author is not inferred from publisher identity. Any later attribution requires its own brief and contract | Owner, 2026-12-23 |
| Nothing in this plan | **Whether a take-down can be lifted** (G4, still open). No slice builds a lift, and none needs the answer | Owner |

**The `list-campaigns` composition check** (design, *Open questions* 3) is settled by S1, by reading
the code. If the composition point cannot tell `list-campaigns` from other operations on both
surfaces, S1 filters the response instead and records which it did.

---

## S1 — A request reads one snapshot and builds its channel for its viewer
**Status:** shipped

Delivers: every request on both surfaces is served from the one snapshot it read on entry, and
content is offered through a channel closed over the signed-in account. Nothing a player sees
changes, and every pack is still public.

Touches:
- **Activation**: `CatalogueSnapshot` (`statusFor`, `startableRegistry`, `listedRegistry`, `classOf`,
  answering the base class), `Activation.channelFor`
- **Start gate**: `startGate` takes the request's snapshot and viewer from its caller
- **Composition**: `requestPorts` reads the snapshot once and passes the principal to
  `create-session`, `load-game`, `branch-session`, `resume-session` and every action; `list-campaigns`
  built on `listedRegistry`

Depends on: none.

Acceptance:
- **S1.1** G4's whole game-service suite passes unchanged: replay, take-down, pause, idempotency,
  limits, import and the cross-principal proofs.
- **S1.2** A swap that completes between a fresh start's admission check and the engine's content
  offer does not change the epoch that session starts on. It is the epoch of the snapshot read at
  entry. A start that enters after the swap starts on the new epoch.
- **S1.3** Given a snapshot whose `classOf` answers differently for accounts A and B, and whose
  pointers differ for the two classes, a fresh start by A offers A's epoch and one by B offers B's.
  This holds on `create-session`, `load-game`, `branch-session`, `resume-session` and an action's
  adoption point, over HTTP and MCP. Two accounts using the same `profileId` string get their own
  class's epoch each.
- **S1.4** The channel answers `current` synchronously, reads no store and no session, and answers
  `undefined` for a paused or withdrawn campaign.
- **S1.5** With a snapshot whose `listedRegistry` omits campaign `x` and whose `startableRegistry`
  holds it, `list-campaigns` omits `x` on HTTP and on MCP, and a `create-session` naming `x` starts.
  No other operation's answer changes. The composition point is read to confirm this, and the outcome
  (the point can tell the operations apart, or the response is filtered) is logged in
  `90-decisions.md`.

Out of scope: any class, any visibility row, any route, and any change to what `list-campaigns`
returns for real data.

## S2 — Visibility is stored, and every existing pack is public
**Status:** shipped

Delivers: a pack has exactly one visibility. A G4 database boots under G5 with every pack public and
nothing about play changed, and the owner's listing shows each pack's visibility. A verified principal
can obtain or retrieve their own stable sharing code before S3 consumes codes.

Touches:
- **Store**: the one migration after G4's (`pack_visibility`, `pack_audience`, `pack_pin`,
  `version_label`, `class_pointer`, `account_sharing_code`, the widened `catalogue_change.kind` check, one `public`
  row per existing pack), `loadVisibility`, `VisibilityRows`, `getOrCreateSharingCode`, `resolveSharingCodes`,
  `sharingCodesFor`, in both the Postgres and the in-memory store
- **Composition**: the boot recomputation of class membership and the two boot checks
- **Account surface**: `POST /account/packs` writes `public` for a new pack and leaves a new version of
  an existing pack alone; `OwnerPackEntry` gains `visibility` and `pinnedVersion`; authenticated
  `PUT /account/sharing-code` (`SharingCodeBody`)

Depends on: none.

Acceptance:
- **S2.1** The migration over a database holding G4 fixture data (packs, versions, epochs, pointers,
  sessions, ledger rows) inserts one `pack_visibility` row, `public`, per `pack` row. A digest of
  every row of `pack`, `pack_version`, `content_epoch`, `campaign_pointer`, `session_start` and the
  session tables is equal before and after. No `class_pointer` or `account_sharing_code` row exists.
  If S2's migration has already landed when work begins, add an ordered additive migration for the
  empty code table instead, and test upgrades from both G4 and S2; never rewrite a deployed migration.
- **S2.2** The migration on an empty database creates the schema, and `catalogue_change.kind` accepts
  `publish`, `take_down`, `visibility`, `pin`, `unpin` and `deprecation`.
- **S2.3** Boot over the S2.1 database serves every G4 pack to every account as before. G4's replay and
  save-load proofs pass against it.
- **S2.4** A boot with one pack's `pack_visibility` row deleted exits non-zero naming the pack id. A
  boot with a `class_pointer` row for a class the audience rows do not produce exits non-zero naming
  the class.
- **S2.5** A new pack uploaded through `POST /account/packs` is stored `public`. A new version of an
  existing pack leaves its visibility as it was.
- **S2.6** The owner's `GET /account/owner/packs` shows each pack's `visibility` and a
  `pinnedVersion` of `null`.
- **S2.7** After the same sequence of writes, the in-memory store and the Postgres store return equal
  `loadVisibility` results.
- **S2.8** An unauthenticated call to `PUT /account/sharing-code` is refused; a verified principal
  receives its own `200 { sharingCode }`, no other account information, with `Cache-Control: no-store`.
  Repeated, concurrent and restarted calls return the same `share_` plus 32 lowercase hex characters.
  An operator or suspended publisher can obtain its own code; a supplied target identity cannot select
  another principal.
- **S2.9** Two principals with equal subjects and different issuers receive distinct codes; equal
  pairs across gameplay profiles retain one code. Tenant-local uniqueness, format, a forced random
  collision, atomic concurrent insertion and in-memory/Postgres parity are proved. No cross-tenant
  lookup succeeds; the service retries the collision without reassigning an existing code.
- **S2.10** Deletion of gameplay/account data retains the mapping. A different subject cannot inherit
  it. Issuance outage answers `503 storage_failure`; internal lookup returns a store error, not a
  missing member.
  No code issuance changes catalogue sequences, pointers, epochs, quota, snapshots or sessions.
- **S2.11** No code lookup/list endpoint or live identity-provider call is added. No public account fields
  appear in member responses; codes and identity claims are not logged.

Out of scope: any way to make a pack non-public (S3), any class computation, and a member directory.

## S3 — A pack shared with named players changes only their play
**Status:** shipped

Delivers: a member publishes a pack shared with players they name, and only those players, and the
publisher, play the campaigns it attaches to or overrides with it. Everyone else plays as before.
This is the brief's narrowest useful version.

Touches:
- **Resolver**: `Visibility`, `PackAudience`, `classesOf`, `eligible`, `resolveCatalogue` (classes),
  `providerOf`, `LivePackVersion`'s precedence
- **Store**: the visibility, audience and class pointer rows in the change's one transaction
- **Activation**: publish with a visibility, the per-class recomputation, the per-class snapshot
- **Account surface**: `PUT /account/packs/{packId}/versions/{version}` (`PublishRequestBody`),
  `MemberVisibility`, `visibility_malformed`

Depends on: S1, S2.

S2.8–S2.11 must be complete before S3 starts.

Acceptance:
- **S3.1** Account A publishes a pack providing campaign `c` with visibility `shared` naming B by B's sharing
  code. Once the response returns, a fresh start of `c` by B plays the pack, and so does one by A. A fresh start
  by C, and one by the owner, who is not named, plays what it played before.
- **S3.2** `private` reaches only its publisher.
- **S3.3** `public` and `unlisted` reach every account, exactly as a G4 pack does.
- **S3.4** A class pointer row exists exactly where its class's resolution of a campaign differs from
  the base's. After S3.1 that is one row, for `c` in the class holding the pack, and none for a
  campaign the pack does not touch.
- **S3.5** Two classes that resolve `c` to the same ordered list share one epoch row.
- **S3.6** After a restart, every account's resolution of `c` is what it was, and the class ids are
  the same.
- **S3.7** A body with an unknown kind, `shared` with no codes or with 201, duplicate, malformed,
  unissued or cross-tenant codes, raw pairs or extra identity fields answers the same
  `400 visibility_malformed` and writes nothing. 200 distinct issued codes are accepted. A deleted
  account's issued code remains valid for naming its exact pair; a never-issued code is not valid.
  A store outage is `503 storage_failure`, not a malformed recipient.
- **S3.8** The route requires a visibility for a new pack. The same bytes uploaded again answer `200`
  with the first safe receipt and `replayed: true`, including when the supplied valid visibility
  differs. No audience change, new row or sequence occurs on replay. A different pack digest is
  refused as before. `POST /account/packs` keeps G4's body and reply shape and public-new/unchanged-
  existing default. The stored pack body, digest, epochs and replay contain no codes.
- **S3.9** A private, unlisted or shared pack counts against its publisher's `packs_live` as any live
  pack does. Deleting a named account (G3) leaves its audience row and code mapping in place.
- **S3.10** A session B started on the shared content records that resolution, and replays exactly
  after a restart.
- **S3.11** A member receipt reveals only changed campaign ids the publisher was entitled to see
  before or after commit, never hidden content, codes or raw pairs. Replay after a subsequent audience
  change still returns the stored safe receipt without new disclosure. An unauthorized or suspended
  publisher cannot probe codes through a visibility write.

Out of scope: dependencies across audiences and engine-invalid classes (S4), changing a pack's
visibility after it is published (S5), and any listing.

## S4 — Dependencies and invalid resolutions respect the audience
**Status:** shipped

Delivers: a pack can depend on another only if its publisher can see it. A change that would leave
any member's resolution invalid is refused without telling the publisher anything about packs they
cannot see.

Touches:
- **Resolver**: `eligible` over the `dependsOn` closure
- **Activation**: the dependency visibility check, the per-class scratch validation,
  `resolution_invalid`, `dependency_unavailable`, the take-down recomputation for every class

Depends on: S3.

Acceptance:
- **S4.1** A pack whose `dependsOn` names a pack private to another account answers
  `422 dependency_unavailable`, with a body identical to that for a ref that is not stored.
- **S4.2** A publishes `p1` private and `p2` shared with B, where `p2` depends on `p1`. B's resolution
  has neither `p2` nor its campaigns. A's has both. An account in every audience of both resolves the
  exact archived dependency.
- **S4.3** A publish whose resolution is engine-invalid for one class commits nothing: no pack,
  version, epoch, pointer or class pointer row is written, and the answer is `422 resolution_invalid`.
- **S4.4** For a class the caller is in, `errors` carries the engine's errors. For classes the caller
  is not in, the body carries only `hiddenCount`, and no pack id, account or error text.
- **S4.5** An ordered list whose epoch is already held is not validated again. The scratch archive
  validates each new list once.
- **S4.6** Taking down a pack shared with B recomputes every class: B's next start of a campaign it
  provided falls back to the next eligible provider or the built-in, or is withdrawn. C's resolution is
  unchanged.

Out of scope: changing visibility (S5), pins (S7), and any message to a member other than the
publisher.

## S5 — A member changes who can see a pack
**Status:** shipped

Delivers: a publisher widens or narrows a pack's audience. A narrowing that would break another
member's campaign is refused and says only what the publisher may know. One that only removes a
campaign goes through.

Touches:
- **Activation**: `Activation.setVisibility`, `VisibilityReceipt`, `VisibilityRefusal`
  (`visibility_conflict`)
- **Account surface**: `PUT /account/packs/{packId}/visibility` (`VisibilityBody`, `MemberVisibilityConflict`), `unknown_pack`,
  `publishing_suspended`, `visibility_malformed`

Depends on: S4.

Acceptance:
- **S5.1** Changing `private` to `public` makes the pack reach every account on its next fresh start.
  The receipt answers `live: true` and `withdrawnFor: []`.
- **S5.2** Narrowing `public` to `shared` naming B, where the excluded accounts' resolutions stay
  valid, commits. Their next fresh start plays what they resolve without the pack. A game one of them
  has in progress keeps accepting actions, and its save loads.
- **S5.3** A narrowing after which an excluded class's resolution is engine-invalid answers
  `409 visibility_conflict`. The previous visibility is still in force, no row is written and
  `change_seq` is unchanged. `affected` lists only codes from the publisher's previous or submitted
  audience in an invalid class the caller can see; `every_other_member` names the base class only
  when disclosable, and `hiddenCount` counts the remaining invalid classes. A same-class unrelated
  account, hidden campaign, hidden engine error or raw owner pair is never disclosed.
- **S5.4** A narrowing that withdraws a campaign the pack alone provided is not a conflict. The
  receipt lists the campaign under `withdrawnFor` only if the caller was entitled to see it before
  or after the change. An excluded account's fresh start answers
  `410 campaign_withdrawn`, `list-campaigns` omits it for them, and an included account is unchanged.
- **S5.5** A pack the caller did not first publish, and an unknown pack, answer the same
  `404 unknown_pack`. A suspended publisher answers `403 publishing_suspended`. A malformed body
  answers `400 visibility_malformed` (same validation and no-write proofs as S3.7). Unknown/foreign
  packs and suspended publishers are refused before recipient lookup. Lookup outage is `503 storage_failure`.
- **S5.6** A visibility change alters no account's `packs_live`, no stored epoch and no session.
- **S5.7** A start that read the snapshot before a visibility change swaps completes on the epoch it
  read.
- **S5.8** On successful narrowing, a campaign id withdrawn only for other classes is omitted from
  the reply if the publisher was never entitled to see it. No raw owner pair or unrelated code is
  present in member replies, errors or diagnostics.

Out of scope: a failure after commit (S6), code rotation and a member directory.

## S6 — A failure after commit pauses the campaign for every class
**Status:** shipped

Delivers: if a change commits and its epochs cannot be made live, the campaigns it changed stop
serving new starts for every player, and a reload brings them back.

Touches:
- **Activation**: the pause set across every class, the reload, the one lane for every change
  (invariants 181, 190, 195)

Depends on: S5.

Acceptance:
- **S6.1** With the live archive's restore forced to fail after a visibility change commits, every
  campaign whose resolution changed for any class answers `503 content_paused` to a fresh start by A,
  by B and by C alike. A campaign the change did not touch is unaffected.
- **S6.2** During the pause a running game for any account keeps accepting actions and its save loads.
  The channel answers `undefined` at an adoption point, so it is offered nothing.
- **S6.3** No pointer, base or class, reaches the snapshot until the live archive holds every epoch the
  change names. A restore that fails on one class's epoch exposes none of the change's pointers.
- **S6.4** A commit whose outcome is unknown pauses the same campaigns and answers `outcome_unknown`.
- **S6.5** A reload that succeeds clears every pause and rebuilds the snapshot from the base and class
  pointer rows. A restart does the same through boot.
- **S6.6** Two changes submitted together (a publish and a visibility change) pass the lane one at a
  time. Their change sequence numbers are distinct and strictly increasing.

Out of scope: a pause scoped to a class (rejected in the design), and the pin lane entries (S7).

## S7 — A member pins, rolls back and unpins a version
**Status:** shipped

Delivers: a publisher chooses which stored version of their pack is current, goes back to an earlier
one, and returns to the latest. Pinning never changes which pack wins a campaign.

Touches:
- **Activation**: `Activation.pin`, `Activation.unpin`, `PinReceipt`, `VisibilityRefusal`
  (`unknown_version`, `resolution_invalid`)
- **Resolver**: the pack's current version with a pin applied, precedence derived from the version rows
- **Account surface**: `PUT /account/packs/{packId}/pin` (`PinBody`), `DELETE /account/packs/{packId}/pin`

Depends on: S6.

Acceptance:
- **S7.1** After pinning version 1 of a pack whose latest is version 2, the next fresh start plays
  version 1's content. Publishing version 3 adds the version and takes a new precedence, and the
  current version stays 1.
- **S7.2** Pinning an earlier version rolls back to it. Unpinning returns the current version to the
  latest publish.
- **S7.3** Two packs, `p` by A and `q` by B, both provide `c`, and `q` was published later, so `q`
  provides it. A pins or unpins `p`: `q` still provides `c`. A publishes a new version of `p`: `p`
  provides `c`. After a restart the providers are the same.
- **S7.4** A version the pack does not hold answers `404 unknown_version`. A pack the caller did not
  first publish answers `404 unknown_pack`. A suspended publisher's pin and unpin answer
  `403 publishing_suspended`.
- **S7.5** A pin or unpin that leaves some class's resolution engine-invalid answers
  `422 resolution_invalid` with `hiddenCount`, commits nothing, and moves no pointer.
- **S7.6** A pin and an unpin each take a change sequence number, add no `pack_version` row and change
  no account's `packs_live`.
- **S7.7** A pin and a publish submitted together pass the lane in order. A restore that fails after a
  pin commits pauses the campaigns the pin changed, as in S6.

Out of scope: deprecation (S9), and counting a pin as a publish.

## S8 — A member sees their usage against their limits
**Status:** shipped

Delivers: a member reads their live packs and this month's starts against their limits, and the same
count the start gate enforces.

Touches:
- **Store**: `CatalogueStore.startsThisMonth` in both stores, with the gate's UTC month rule
- **Account surface**: `GET /account/usage` (`UsageBody`)

Depends on: none.

Acceptance:
- **S8.1** A member with 3 live packs against a limit of 25, and 7 fresh starts this UTC month against
  a limit of 300, reads `packsLive` of 3 over 25 and `sessionsThisMonth` of 7 over 300. `resetsAt` is
  the first instant of the next UTC month.
- **S8.2** A start at 23:59:59 UTC on a month's last day counts in that month and not the next. The
  in-memory store and the Postgres store return the same count for the same rows.
- **S8.3** An override of either limit shows as the effective limit. A taken-down pack is not counted.
- **S8.4** The route takes no parameter that selects another account, and the body holds only the
  caller's figures.
- **S8.5** With the store unreachable the route answers `503 storage_failure`, never a zero.
- **S8.6** After a start is refused at the limit, `used` equals `limit`. A retried start with the same
  `Idempotency-Key` counts once.

Out of scope: plans, tiers, billing and any past month's history.

## S9 — A member sees and labels their own versions
**Status:** shipped

Delivers: a member lists their own packs and versions, and marks a version deprecated or not. A
deprecated version stays fully playable.

Touches:
- **Store**: `CatalogueStore.setLabel`, `VersionLabel`
- **Account surface**: `GET /account/packs` (`OwnPackEntry`),
  `PUT /account/packs/{packId}/versions/{version}/deprecation` (`DeprecationBody`), `request_malformed`

Depends on: S7.

Acceptance:
- **S9.1** `GET /account/packs` lists only the caller's packs, each with its visibility,
  `currentVersion`, `pinnedVersion`, `takenDownAt`, and every version with its `publishSeq`,
  `deprecated` and `note`.
- **S9.2** Deprecating a version with a note of 500 characters answers `204`, and the listing shows it
  deprecated with the note. A note of 501 characters answers `400 request_malformed`. Setting
  `deprecated` to `false` clears it.
- **S9.3** A deprecated current version is still played by the next fresh start, a running game on it
  continues, and it can be pinned.
- **S9.4** A label write changes no pointer, class pointer, epoch or precedence, and the snapshot's
  generation is the same after it.
- **S9.5** A label write takes a change sequence number greater than every earlier one, and completes
  while a change is held in the lane.
- **S9.6** A version the pack does not hold answers `404 unknown_version`. A pack the caller did not
  first publish answers `404 unknown_pack`. A suspended publisher's label write is accepted.
- **S9.7** A taken-down pack still appears in its publisher's list, with `takenDownAt` set.
- **S9.8** Own-pack shared visibility returns only the exact previously supplied `recipientCodes`
  for its explicit audience, not the implicit publisher or other accounts in the class. Foreign
  packs and raw pairs are absent, even after restart or recipient account deletion. An unreadable
  mapping returns `503 storage_failure`; the operator's moderation listing retains internal visibility.

Out of scope: deprecation that stops play (brief, *Non-goals*), and a version's removal.

## S10 — Members browse and search the packs listing
**Status:** shipped

Delivers: a signed-in member browses and searches the packs visible to them, and sees nothing that is
not.

Touches:
- **Catalogue**: `Catalogue.packs`, `catalogue()`, `PackListing`
- **Account surface**: `GET /account/catalogue/packs?q=`

Depends on: S9.

Acceptance:
- **S10.1** A member's listing holds every live public pack, and every private or shared pack that has
  them in its audience. It holds no pack taken down and no other member's private or shared pack.
  Each entry has `packId`, `title`, `currentVersion`, `pinned`, `deprecated` and `visibility`, in
  `packId` order.
- **S10.2** An unlisted pack is in no account's listing, its publisher's included. Its publisher still
  sees it in `GET /account/packs`.
- **S10.3** A pack's title is its pack id, as declared in the amended contract; no author or identity
  field is present. Searching an email, login, subject, sharing code or display name that is not part of
  a visible title returns no results.
- **S10.4** `?q=` matches a case-insensitive substring of the title. A query of 200 characters is
  accepted and 201 answers `400 request_malformed`. A search for another member's private pack's id
  returns an empty list.
- **S10.5** With the store unreachable the route answers `503 storage_failure`.
- **S10.6** The game surface gains no operation: the engine's operations and the MCP tool list are
  unchanged.

Out of scope: an author, filters, any ordering beyond `packId`, and a listing for anyone who is not
signed in (brief, *Non-goals*).

## S11 — Members browse campaigns, and an unlisted-only campaign stays startable
**Status:** shipped

Delivers: a member browses the campaigns they can play. A campaign provided only by an unlisted pack
is hidden from every listing and is still startable by anyone who has its id.

Touches:
- **Catalogue**: `Catalogue.campaigns`, `CampaignListing`
- **Account surface**: `GET /account/catalogue/campaigns?q=`

Depends on: S10.

Acceptance:
- **S11.1** A member's listing holds the campaigns live for their class whose provider is the built-in
  campaign or a pack that is not unlisted. Each entry has `campaignId` and `title`, the campaign's
  `titleKey` resolved through the viewer's listed registry strings. No author or identity field is
  present, including for built-in campaigns.
- **S11.2** A campaign whose provider is an unlisted pack is in neither listing and absent from
  `list-campaigns` on HTTP and MCP. A fresh start naming its id by any account succeeds and writes one
  ledger row.
- **S11.3** A campaign provided by a pack shared with B is in B's listing and not in C's.
- **S11.4** A campaign withdrawn or paused for the viewer's class is not listed.
- **S11.5** An unlisted pack that overrides a built-in campaign hides that campaign from the listings
  for every account it reaches, and the campaign remains startable.
- **S11.6** `?q=` follows the same rules as S10.4, and the campaigns listing and `list-campaigns`
  agree for one viewer.

Out of scope: an author, and the player-facing browse page.

## S12 — A member reports only a pack they can see
**Status:** shipped

Delivers: a member reports a pack visible to them, and cannot learn that any other exists.

Touches:
- **Account surface**: `POST /account/packs/{packId}/reports`'s eligibility check,
  `GET /account/owner/packs`

Depends on: S3.

Acceptance:
- **S12.1** B reports a pack shared with B: `201`, and the owner's report list shows it.
- **S12.2** C reports that pack, another member's private pack, and a pack that does not exist: all
  three answer the same `404 unknown_pack` body.
- **S12.3** Any account reporting an unlisted pack answers `201`.
- **S12.4** The owner's `GET /account/owner/packs` lists every pack, each with its visibility. The
  owner, if not named, plays what a member in the same position plays. Take-down is unchanged.
- **S12.5** A report changes no pack, pointer, class pointer, limit or suspension.

Out of scope: notifying the owner outside the route, and any change to the owner's report routes.

## S13 — G5 serves in production, and its documentation says so
**Status:** shipped

Delivers: the live game-api serves G5, existing G4 packs and saves behave as they did, and the
documents that listed G5 as planned say it shipped.

Touches:
- **Documentation**: the implementation plan §5 G5 entry and *Still deferred*, and
  `workloads/game-service/README.md`
- **Roadmap**: `lastArchivedLedger` is not touched while this effort is active

Depends on: S12 and S11 (and their transitive prerequisites).

Acceptance:
- **S13.1** The deployed game-api reports this commit on `/health/deployed`, and readiness is ready.
- **S13.2** Through the live edge, an unauthenticated `GET /account/usage` is refused as an account
  route is. The signed-in half is L1.1.
- **S13.3** Moved to L1.2.
- **S13.4** The implementation plan's G5 entry no longer reads as planned work, and its *Still
  deferred* list no longer names what G5 built.
- **S13.5** The documentation build passes.
- **S13.6** Moved to L1.3.

Out of scope: a second instance, eviction from the archive, a member directory, public author attribution, author search, code rotation, and billing.

## S14 — The owner restores a pack they took down
**Status:** in progress

Delivers: the owner undoes a take-down. The publisher has the same pack id and versions back, and new
games can use the pack again.

Touches:
- **Store**: a `restore` change that clears the pack's take-down mark, in one transaction with the
  pointers it writes
- **Activation and account surface**: `POST /account/owner/packs/{packId}/restore`
- **[`20-contract.md`](20-contract.md)**: the route, its receipt, and the take-down invariant (147 in
  G4), which says nothing reverses a take-down

Depends on: S13.

Acceptance:
- **S14.1** After a restore the pack has the current version, visibility and place in publish order it
  had before the take-down, and every class that can see it resolves it again.
- **S14.2** A pack that dropped out only because its closure included the restored pack resolves again.
- **S14.3** The publisher can publish a new version under the same id. A restore is not refused by the
  publisher's live-pack limit, and lifts no suspension.
- **S14.4** Games and saves started while the pack was down stay on the content they started with,
  under the engine's safe adoption.
- **S14.5** A restore of a pack that is not taken down changes nothing, an unknown pack answers
  `404 unknown_pack`, and anyone but the owner gets the unrouted response.
- **S14.6** A take-down, restore and take-down sequence survives a restart, with each change numbered
  in order.

Out of scope: restoring single versions, notifying the publisher, and a restore on the MCP surface.

## Later: L1 — Signed-in members prove G5 on the live service

Marked for doing later (Owner, 2026-12-25). It is outside the ledger's numbered slices, so it has no
status and nothing picks it up as the next slice. To start it, give it the next slice number and a
status.

Delivers: the signed-in checks that S13 did not run.

Touches: the deployed game-api only. No code.

Depends on: S13, and two test member accounts the owner authorizes.

Acceptance:
- **L1.1** Through the live edge, a member's `GET /account/usage` and
  `GET /account/catalogue/packs` answer `200`.
- **L1.2** Through the live edge, `list-campaigns` still includes each imported Adventures campaign
  and `world-graph-mvp`, and a save made before G5 loads.
- **L1.3** With the authorized test accounts, prove self-code opt-in, idempotency, code-based shared
  publish and change, exclusion on listings and play, and title-only search through the deployed
  account surface. Use existing G3 authentication; no realm, tenant policy or enrollment changes.
  Preserve G4 replay and HTTP/MCP behavior, and disclose no identity.
