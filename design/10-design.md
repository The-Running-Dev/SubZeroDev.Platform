# Design — catalogue, visibility and members' own versions (G5)

**Document status:** Design. Derived from [`00-brief.md`](00-brief.md), the red-team findings F1–F11
adjudicated on 2026-12-17 ([`redteam/2026-12-17-g5-premises.md`](redteam/2026-12-17-g5-premises.md)),
and the approach the owner approved the same day: **eager visible-set classes**, with three rulings
(a pin never reorders, a narrowing that would break a member's game is refused, an unlisted-only
campaign is hidden but startable). If the brief changes, this is re-derived, not patched.

What this document does **not** decide is already owned elsewhere.
The engine owns the pack format, pack resolution, validation, content epochs and the rule for when a
running game adopts new content. [`g4/10-design.md`](g4/10-design.md) owns the pack, version, change
sequence, per-campaign resolution, epoch, pointer, snapshot, activation lane, start gate and ledger
this design extends; where this document is silent, G4 applies unchanged.
[`g3/20-contract.md`](g3/20-contract.md) owns the principal, the owner scope and the account surface.
[`engine-hosting-contract.md`](../docs/docs/engine-hosting-contract.md) owns the game surface's width.
Billing stays undecided in platform-identity.

**Four labels mark every claim below that is not inherited.**

- **Fact** — read from the tree, the vendored engine, the brief or a recorded decision, and cited.
- **Recommendation** — this design's choice. Each is logged in [`90-decisions.md`](90-decisions.md)
  with what it rejected, and the owner can overturn it there.
- **Owner question** — listed under [*Open questions*](#open-questions). Nothing here settles one.
- **Owner ruling** — the owner's answer, dated and logged in [`90-decisions.md`](90-decisions.md).

Six facts shape almost everything below. The first three are G4's facts 2, 4 and 5, restated because
G5 leans on them harder.

1. **An undefined channel answer means "the registry's campaign" at a fresh start, and "nothing on
   offer" at an adoption point.** *(G4 fact 2.)* The channel alone cannot withdraw a campaign.
2. **`createSession` allocates the session id and asks the channel for an offer before any write**,
   with a scope of `{ campaignId, sessionId, profileId? }` and no account. The offer is synchronous
   and fail-open: a throw or a non-string is "no offer". Load and branch also offer content to the
   sessions they allocate. *(Fact: `core/session/store.js` in the vendored 0.19.5, `createSession`,
   `offeredVersion`, `adoptOffered`.)* A channel therefore cannot find the account by looking the
   session up, and cannot await a store.
3. **The archive names one form per `(campaignId, campaignVersion)` forever**, so the same ordered
   pack list always yields the same epoch. *(G4 fact 5.)*
4. **Platform builds the session layer per request**, from the snapshot's registry and the Platform
   channel, and the authenticated owner is in hand when it does. *(Fact: `compose.ts`,
   `requestPorts`; the start gate takes `owner` as an argument, `catalogue.ts`, `startGate`.)* A
   per-request, owner-aware channel needs no engine change.
5. **G4's pack lookup has no audience check.** *(Fact: `catalogue.ts`, `lookupIn` answers any held
   `(packId, version)` unless the id is taken down.)* Visibility cannot be added at the edges of the
   resolver. It has to be a property of what the resolver is given.
6. **The month a start counts in is the Postgres UTC month of the ledger row.** *(Fact: `store.ts`,
   `START_MONTH_SQL`.)* The in-memory ledger's `count` has no month filter *(`catalogue-store.ts`)*,
   so it cannot feed a usage page.

## Data model

### What G5 adds to a pack

- **Visibility, one per pack, never per version.** One of `public`, `unlisted`, `private`, `shared`.
  A shared pack carries a list of named accounts, each an `(issuer, subject)` pair. **Recommendation:
  a pack's visibility is a property of the pack, because a version is immutable and an audience is
  not.** A pack always has exactly one visibility.
- **Audience.** `public` and `unlisted`: every account. `private`: the publisher. `shared`: the
  publisher and the named accounts. **The publisher is always in the audience.** Naming resolves an opt-in sharing code to the exact pair, and does not check live enrolment.
- **A pin, optional, one per pack.** It names one held version of the pack.
- **A label, optional, per version.** Deprecated or not, with a note. A label changes no version row.
- **A precedence key, derived.** The highest publish sequence among the pack's versions. It is read
  from the version rows and stored nowhere.

**The current version of a pack** is its pinned version if it has a pin, otherwise its latest
publish. **A pack's precedence is its latest publish sequence, always.** A pin, an unpin, a visibility
change and a label never move it *(Owner ruling, F7)*. Publishing while pinned adds the version and
moves the precedence to the new publish, and the pin stays the current version. Unpinning returns
the pack's current version to its latest publish. A restart derives the same precedence from the same
rows.

### Addressing a member without publishing their identity

The account contracts in G3 and G4 identify a principal by the exact verified issuer and subject.
Platform's enrollment service and Keycloak login profiles are not a public directory; Adventures'
account/session identifiers and mutable profile fields are not that pair. The enrollment flow may
derive a login name from email, making an automatic username/display-name disclosure particularly
inappropriate. Engine 0.19.6 supplies no authored pack author or title.

**Owner decision (2026-12-23):** keep `OwnerKey` as the only ownership/audience identity. A member
opts in via authenticated `PUT /account/sharing-code` to get or retrieve one stable random,
tenant-local code. Give the code to a publisher out of band. The member HTTP surface accepts codes
for shared audiences and resolves them to exact pairs from the local game-service store. The
resolver, snapshot, epoch and engine never receive codes. The member sees only their own code or
codes they explicitly supplied as a publisher. The operator's existing moderation view is unchanged.

Codes are forwardable addressing tokens, not credentials: knowing one permits naming its holder,
not impersonating or playing as them. No directory, username, email, display name, lookup or
rotation/reassignment is added. Code issuance does not check live enrolment, change a quota,
catalogue sequence, generation or game. Account deletion does not delete the mapping or audience;
a new subject never inherits the old account's identity, and deleting game data cannot recycle its
code. Revoke a grant by changing visibility, not by modifying a code. Keycloak, Adventures,
enrollment policy and the edge need no change.

### Eligibility and the viewer

A **viewer** is the authenticated account making a request.

**A pack is in a viewer's resolution when all three hold:** it is live, the viewer is in its
audience, and every pack in its exact-version `dependsOn` closure is live and has the viewer in its
audience. A viewer excluded from a dependency resolves without that dependency and without any pack
that requires it. A viewer who is in every audience uses the exact archived dependency, as under G4
*(F4)*.

**Recommendation: a publish names a dependency only if the dependency is visible to the publisher.**
Otherwise it is `dependency_unavailable`, the same answer as a dependency that is not stored, so the
refusal reveals nothing about another member's pack.

### Classes

A **class** is the set of restricted (private or shared) live packs whose audience includes a
viewer. Viewers with the same set see the same packs, so they resolve the same way. **The base class
is the empty set**: every account named in no restricted audience, and a public-only world. The base
class is G4's pointer rows, unchanged.

A class is named by a digest of its sorted pack ids. The number of classes is at most one more than
the number of distinct accounts that publish or are named in a restricted pack. **Recommendation:
at the invitation-only population G5 targets, that bound is accepted, and it is stated in terms of
classes, not share lists** *(F3)*.

### Pointers and epochs

- **Epochs** are G4's, unchanged: append-only, one per `(campaignId, campaignVersion)`. A class that
  resolves a campaign to an ordered pack list already held reuses its epoch (*fact 3*).
- **Base pointers** are G4's `campaign_pointer` rows, unchanged. They are the base class's answer.
- **Class pointers** are new rows, `(class, campaign) → live at an epoch, or withdrawn`. **A class
  pointer row exists exactly where the class's resolution of that campaign differs from the base's.**
  A viewer in a class reads that class's row first, then the base's.
- **Pause is per campaign, for every class.** A campaign marked `paused` is paused for every viewer
  *(Owner ruling, F6)*.

### The snapshot

G4's snapshot is extended, still swapped whole. It holds:

- the generation;
- per campaign, the base status, and per class, an override;
- which class each named account is in (accounts in no class are the base);
- for each class, a registry built once at the swap: **the startable registry** (every campaign live
  for the class, at its pointed version) and **the listed registry** (the same without campaigns
  whose provider is an unlisted pack).

**Fact: a registry holds epochs that the live archive already holds, so a class registry is
references, not copies.** The snapshot's size is classes × campaigns pointers, at an invitation-only
population.

### Counting and the usage page

The usage page reads three numbers per member: live packs, starts in the current UTC month, and the
effective limits. **Live packs and the limits are the gate's own reads. Starts in the month is a new
ledger read with the gate's month rule**, never the in-memory all-time count *(F11)*.

### Existing G4 data

**Recommendation: the migration gives every existing pack a `public` visibility row, in the same
migration that creates the table.** Nothing else changes: no pointer, epoch, session or ledger row is
touched. The sharing-code table starts empty, and no class exists, so every viewer is in the base class and resolves as G4 resolved
*(F10)*.

## Module boundaries

The modules keep G4's acyclic order. Only the changes are listed.

1. **Engine** (vendored, unchanged by G5; currently 0.19.6).
2. **Store** (extended). Visibility, audience, sharing-code, pin and label rows; class pointer rows; the month count
   for a member; the same transactional commit for every change. The session adapter and the
   engine's `SessionStore` contract are unchanged.
3. **Resolver** (extended, pure). It gains **visible-set classes**: given the live packs with their
   audiences, pins and precedence, it computes each class, each class's eligible packs, and each
   class's ordered list per campaign. It still touches no store.
4. **Activation** (extended). The one lane for every change that moves a resolution: publish,
   take-down, visibility change, pin, unpin. It validates each new ordered list once, writes every
   row of the change in one transaction, restores new epochs, and swaps the snapshot. **It owns the
   per-request channel**, built from a snapshot and a viewer.
5. **Start gate** (extended). One snapshot read at request entry, the viewer's class, the status, the
   registry and the channel all from it.
6. **Catalogue** (new). The two listings, search and the usage read. Pure over a snapshot and the
   store's rows. It depends on Activation and the Store.
7. **Account surface** (extended). The member routes for the catalogue, usage, own-version management and self-code issuance, beside G4's. It translates member wire codes to pairs and projects member results back to permitted codes.
8. **Composition** (extended). Builds each request's session layer from one snapshot and the
   viewer, and picks the listed registry for `list-campaigns` only.

**Recommendation: no module but Activation writes a pointer, a class pointer or an epoch, and no
module but the Account surface and Activation write visibility, pins or labels.**

## Control flow

### 1. A member publishes a pack with a visibility

1. The account surface authenticates the principal, refuses a suspended publisher, and reads the
   bounded body. For shared visibility it validates and resolves all recipient codes, after the
   existing publisher and suspension gates; no raw pair is accepted from a member.
2. The change enters the lane.
3. **Prepare.**
   1. G4's checks run: same digest with valid visibility input returns the first safe receipt without applying visibility again, another digest is refused, the pack id's
      owner and take-down state, the live-pack limit.
   2. Every `dependsOn` ref is checked as visible to the publisher.
   3. **The Resolver computes the classes that the change produces**, and every campaign the pack
      touches or any live restricted pack touches, for every class.
   4. **Each ordered list with no stored epoch is published into a scratch archive** restored from
      the live archive, so the engine validates it with all history. A list whose epoch is held is
      reused and not validated again.
4. A refusal at any step commits nothing. The publisher is told the engine's errors for any class
   they are in. For a class they are not in, **the refusal carries a count and no pack, account or
   error text**.
5. **Commit.** One transaction writes the pack and version rows, the visibility and audience rows, the
   new epochs, the base pointers, the class pointers (inserted, updated or deleted so that the
   invariant on class pointers holds) and the change.
6. **Activate.** New epochs are restored, then one snapshot is built and swapped. The publish receipt
   exposes only changed campaign ids the publisher was entitled to see before or after the change;
   its original safe projection is replayed rather than recomputed.

**A publish on the G4 route takes `public` for a new pack, and leaves the visibility alone for a new
version of an existing pack.** The new route names the visibility, and requires it for a new pack.

### 2. A member changes a pack's visibility

1. The account surface authenticates and checks ownership/suspension, validates and resolves codes
   as in a publish. In the lane, prepare computes the classes **before and after** the change.
2. **A widening** (a new audience that contains the old) is prepared like a publish.
3. **A narrowing** removes accounts, or all accounts but the named ones. The members it excludes are
   the old audience minus the new. Their classes are recomputed without the pack and without every
   pack that needs it.
4. **Owner ruling (F5): if any recomputed class's resolution fails the engine's validation, the change
   is refused.** The previous visibility stays in force and nothing is written. The refusal names the
   conflict and the affected members only as previously or currently supplied recipient codes in a class whose
   details the publisher may see. The base marker `every_other_member` is only disclosed for a
   disclosable base class; other classes contribute only a count. No unrelated class members or
   hidden engine errors are exposed.
5. Otherwise it commits, and the excluded viewers' pointers move to resolutions without the pack. A
   campaign the pack alone provided becomes `withdrawn` for them. **A withdrawal is not a refusal.**
   G4's decision A holds: a change goes through whether or not a playable fallback exists. The
   withdrawal receipt contains only campaign ids the caller was entitled to see before or after the
   change.
6. Games already in progress for an excluded viewer keep their archived content and follow the
   engine's safe adoption (G4 control flow 4).

### 3. A member pins, rolls back, unpins or deprecates

- **Pin or roll back.** The target must be a version the pack holds. In the lane, prepare resolves
  every class with that version as the pack's current version, under the same validation as a
  publish. The change takes a change sequence, and **moves no precedence**. It is not counted as a
  publish.
- **Unpin.** The current version returns to the pack's latest publish, validated the same way.
- **Deprecate or restore.** A label write. It changes no resolution, no pointer and no eligibility.
  It needs no lane slot and no snapshot swap. The listings read it from the store. **A deprecated
  version stays fully playable for new and running games and stays pinnable** *(brief; F8)*. A
  pinned older version is playable by new games because it is current.

### 4. A request meets the snapshot (fresh start, load, branch, resume, action)

1. **The request reads the snapshot once, at entry**, and takes the viewer from the authenticated
   principal. Everything below reads that one snapshot.
2. The viewer's class, then the campaign's status for that class, come from the snapshot. A
   `withdrawn` campaign is refused `campaign_withdrawn`. A `paused` one is refused `content_paused`.
   For a fresh start both happen before the engine is called *(G4 flow 3)*.
3. The session layer is built from the class's **startable registry**, and the channel is built from
   the same snapshot and viewer. **The channel is a pure function of the two, answers synchronously,
   and never reads the session store.**
4. **The owner reaches the channel by closure.** A fresh start (`createSession`, whose offer is made
   before any write), `load-game`, `branch-session`, `resume-session` and every action each run in a
   request that holds the principal, and each gets a channel closed over it. Nothing infers the owner
   from a session id or a `profileId` *(F1)*.
5. `list-campaigns` alone is built on the class's **listed registry**.
6. The rest follows G4: the start gate's quota transaction, the idempotency replay, the adoption rule
   at each later point.

**A start that read the snapshot before a swap completes on that snapshot's epoch**, whatever the
swap changed. A request that reads it after the swap sees the change *(F2; G4's concurrency rule)*.

### 5. The owner takes down a pack

G4's flow 2, with the recomputation done for every class: a campaign falls back, or becomes
`withdrawn`, per class. The take-down goes through whether or not a playable fallback exists.

### 6. Boot and migration

1. G4's single-instance lock, then the migration. **The migration creates G5's tables and gives every
   existing pack one `public` visibility row and creates the empty sharing-code table.**
2. The live archive is created, every stored epoch is restored in change order, and
   `integrity_failure` fails the boot, as in G4.
3. **The pack, audience, pin and visibility rows, the base pointers and the class pointers are loaded.
   The Resolver recomputes each class's membership from the audience rows.** Boot resolves no pack
   list and validates nothing.
4. Two checks, each a boot failure naming the thing: a pack with no visibility row, and a class
   pointer row whose class is not one the audience rows produce, or a computed class with no row where
   the resolver's selection shows a difference.
5. The first snapshot is built. The listener reports ready.

**First G5 boot over G4 data.** Every pack is `public`, no class exists, every viewer is in the base
class, and every pointer is G4's. A G4 pack is discoverable and playable by the same members, and
saves resolve and replay as before *(F10)*.

### 7. Activation fails after commit

G4's flow 7, unchanged in shape and widened in scope. **If restoring or swapping fails after the
commit, or the commit's outcome is unknown, every campaign whose resolution changed for any class is
`paused`, for every class**, before the lane takes another change *(Owner ruling, F6)*.

- **During the pause:** a fresh start on a paused campaign is refused `content_paused` for every
  viewer. At an adoption point the channel answers `undefined`, so no running game is offered
  anything. Existing games and saves keep their archived content. Campaigns the change did not touch
  are unaffected.
- **Resuming:** a reload restores every stored epoch the live archive lacks and rebuilds the snapshot
  from the base and class pointer rows. A reload that succeeds clears every pause. A restart does the
  same through boot.

### 8. The catalogue, search and usage

- **Packs listing.** The packs the viewer is eligible for, that are not `unlisted` and not taken down,
  each with its current version, whether the pin is set, and its deprecation label.
- **Campaigns listing.** The campaigns live for the viewer's class whose provider is the built-in or a
  pack that is not `unlisted`. **A campaign whose only provider is an unlisted pack is in neither
  listing, and is still startable by anyone with its campaign id** *(Owner ruling, F9)*.
- **Search** filters either listing by a case-insensitive substring match on title alone. Pack title
  is its pack id; campaign title is its `titleKey` resolved through the viewer's listed registry
  strings. It reads the same visible set, so it can never return what the listing would hide.
  Authorship is explicitly deferred: no author field, author search or inferred publisher name.
- **Usage.** Live packs, starts this UTC month, and the two effective limits, for the signed-in member
  only. An unreadable store is `storage_failure`, never a zero.

### 9. Reports and owner routes

A member can report only a pack they are eligible for. Any other pack is `unknown_pack`. The owner's
routes still list every pack, now with its visibility, and take-down is unchanged. **Recommendation:
the owner's own play follows the owner's own audience**, so the owner sees every pack and plays what
any member in the same position plays.

## Distribution

- **One game-service process, one Postgres, one edge**, exactly as G4. G5 adds no deployable and no
  queue, and G4's one-instance constraint and advisory lock still bind.
- **Cost, by distinct visible-set classes** *(F3)*. A change validates each *new* ordered list once,
  so a change costs at most (campaigns it touches, plus campaigns touched by any restricted pack)
  × (classes). At an invitation-only population that is a handful of validations. Boot validates
  nothing and restores the stored epochs.
- **Memory.** The archive never evicts, and it also holds every historical epoch, including the ones
  a class resolved once and no longer does. Epochs grow with the number of distinct ordered lists ever
  resolved, not with the number of viewers. That growth is accounted for separately from the class
  count, and accepted. Eviction is the engine's to offer.
- **Edge.** No change. The catalogue, usage and version routes are account-surface routes reached as
  G4's are.
- **Migration.** One, after G4's. It adds tables, widens the change-kind check, and inserts one
  visibility row per pack. If S2 has already landed, the code table is a subsequent additive migration.
  No sharing code is created until its holder opts in.

## Failure modes

| Failure | Effect | Recovery |
|---|---|---|
| A publish, pin or visibility change makes some class's resolution invalid | Refused, nothing committed. A count for classes the requester is not in | The publisher fixes it or changes the plan |
| Narrowing refused | Previous visibility stays. The refusal names the affected members and the conflict | Publish a compatible version first, or narrow differently |
| Commit outcome unknown, or restore or swap fails after commit | Touched campaigns paused for every class. `outcome_unknown` or `live: false` | Reload with backoff, or restart |
| Postgres unreachable at a start, a usage read or a change | `quota_unavailable`, or `storage_failure`. Never a zero, never let through | Retry |
| Boot finds a pack with no visibility row, or class rows that disagree with the audience rows | The boot fails, naming the pack or the class | Operator. The data is wrong, and the process must not guess |
| A named account is deleted | Nothing. Both mapping and audience entry stay; only that exact verified pair can match | None needed |
| A sharing code is invalid, duplicate, or not issued in this tenant | `visibility_malformed`, no write or recipient-specific detail | Correct the code out of band |
| Code issuance or resolution cannot reach the store | `storage_failure`, no inferred identity or visibility change | Retry |
| A dependency is narrowed away from a dependent's publisher | The dependent drops from that viewer's resolution, publisher included | Publisher republishes against a visible dependency |
| A visibility change races a fresh start | The start completes on the snapshot it read | None. It is an existing game from then on |
| Unlisted-only campaign | Absent from both listings, startable by id | By design |
| Process crash mid-change | The transaction committed or did not | Boot restores the committed state |

G4's failure rows still apply to everything G5 does not touch.

## Concurrency and ordering

- **Every change that moves a resolution passes the one activation lane**: publish, take-down,
  visibility change, pin, unpin, import entry and reload. A label write is a single row write and
  needs no lane slot, because it moves no resolution.
- **A pin raced with a publish** is two lane entries in order. A publish while pinned leaves the pin.
  A pin after a publish validates against the published state.
- **Every request reads one snapshot at entry**, and the viewer's class, status, registry and
  channel all come from it. There is no point at which admission and content selection can read
  different snapshots *(F2)*.
- **A change and a pointer are one transaction**: base pointers, class pointers, epochs, audience and
  visibility rows, and the change row commit together or not at all. A class pointer reaches the
  snapshot only after the live archive holds the epoch it names (G4 invariant 141).
- **Fresh starts, the quota lock, the month boundary and adoption** are G4's, unchanged.
- **Precedence is read from the version rows**, so two changes on one pack cannot produce two
  precedences, and a restart cannot reorder providers.

## Alternatives considered

### Eager visible-set classes (approved)

At each commit, resolve once per distinct class, validate each new list, and persist class pointers.
**Owner ruling, 2026-12-17.** Chosen because it keeps validation at publish time, where the
publisher can be told why, keeps the hot path a lookup, and bounds the work by classes rather than
share lists or requests.

### Lazy resolution at a viewer's first request

Resolve and cache a viewer's list when they first ask. **Rejected:** a validation failure surfaces
at a player's request, where no publisher can be told, and a failed first request is a failed start.
It also leaves no stored answer to restore after a restart.

### Resolve per request, store nothing per class

Compute each viewer's registry on every request. **Rejected:** the engine's validation and registry
build run on the hot path, and replay would depend on recomputing the same list rather than reading a
recorded one.

### A pause scoped to a class

Pause only the classes a change touched. **Rejected:** a second dimension of pause state to persist,
clear and reason about, for one instance and one population. G4's campaign-wide pause is simple and
safe. Revisit if a second instance or a larger population arrives *(Owner ruling, F6)*.

### Visibility as a listing filter only

Hide a private pack from the catalogue but let it resolve for everyone. **Rejected by the brief:**
visibility decides whose play a pack changes.

### A pin that takes a new precedence

Treat pinning as a publish, so the pinned pack wins ties. **Rejected:** a pin or rollback by one
member would reorder competing providers across accounts, which changes G4's precedence rule
without anyone deciding it *(Owner ruling, F7)*.

### Falling back past a revoked pack to whatever resolves

Let a narrowing commit and give an excluded member whatever the engine accepts. **Rejected:** it can
leave a member with an invalid or silently different campaign. The refusal tells the publisher what
breaks *(Owner ruling, F5)*.

### Finding the owner by session id in the channel

Look the session up from the channel's scope. **Rejected:** the session id is allocated before any
write, so there is nothing to find, and the channel is synchronous and fail-open *(fact 2)*.

### Visibility on each version

**Rejected:** a version is immutable and its audience is not. A per-version audience also lets two
versions of one pack answer to different viewers in one resolution.

## Open questions

2. **Settled (Owner, 2026-12-25): a take-down can be lifted.** The owner restores the pack as it was:
   same id, versions and visibility. S14 builds it. Until then a taken-down pack stays out of every
   audience.
3. **Implementation check, not an owner decision: where the request's operation is known.** The
   listed registry applies to `list-campaigns` only. **Fact: the session layer is built per request,
   and the operation name was not read for this design.** The slice that builds it must confirm the
   composition point can tell `list-campaigns` from every other operation on both surfaces. If it
   cannot, the fallback is filtering `list-campaigns`' answer at the response.
