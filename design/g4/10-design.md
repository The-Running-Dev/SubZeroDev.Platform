# Design — catalogue, publishing and metering (G4)

**Document status:** Design. Derived from [`00-brief.md`](00-brief.md), the owner's answers to the
premises on 2026-12-03, and the approach the owner approved the same day: **Minimal, in
game-service**, with two changes (an atomic start in the session adapter, and safe activation after
commit). If the brief changes, this is re-derived, not patched.

What this document does **not** decide is already owned elsewhere.
The engine owns the pack format, pack resolution, validation, content epochs, and the rule for when a
running game adopts new content (its `16-content-epochs.md` and content-pack spec).
[`engine-hosting-contract.md`](../../docs/docs/engine-hosting-contract.md) owns the game surface's width
and the rule that Platform learns about play only from events and store records (§2).
[`g3/20-contract.md`](../g3/20-contract.md) owns the principal, the handoff, the owner scope and the
account surface's first two routes. [`g2/20-contract.md`](../g2/20-contract.md) owns the store schema
this design extends. **Adventures owns its manifest and its own publishing path.** G4 reads what
Adventures publishes and changes nothing there. Billing stays undecided in platform-identity.

**Four labels mark every claim below that is not inherited.**

- **Fact** — read from the tree, the vendored engine, the brief or a recorded decision, and cited.
- **Recommendation** — this design's choice. Each is logged in [`90-decisions.md`](90-decisions.md)
  with what it rejected, and the owner can overturn it there.
- **Owner question** — listed under [*Open questions*](#open-questions). Nothing in this document
  settles one.
- **Owner ruling** — the owner's answer, dated and logged in [`90-decisions.md`](90-decisions.md).

Five facts shape almost everything below.

1. **The engine's content archive lives in memory, is append-only, and leaves durability to the
   host.** *(Fact: `core/registry/archive.js` in the vendored 0.16.0.)* A host persists `stored()`
   and brings it back with `restore`. Nothing published to the archive survives a restart unless
   Platform stored it.
2. **An undefined channel answer means "the registry's campaign" at a fresh start, and "nothing on
   offer" at an adoption point.** *(Fact: `createSession` and `adoptOffered` in
   `core/session/store.js`.)* So the channel alone cannot withdraw a campaign. A fresh start on a
   campaign whose pointer is gone would quietly fall back to the registry.
3. **`listCampaigns` reads the session layer's construction registry and nothing else.** *(Fact:
   `core/session/store.js`.)* A campaign that arrives only through the archive never appears in
   `list-campaigns` unless the layer is given a registry that holds it.
4. **`createSession`'s only write is the session's first record, through the host's
   `SessionRecordStore`, before the handle returns. A write that throws leaves nothing cached.**
   *(Fact: `core/session/store.js`, lines 836–853.)* The host's adapter therefore sees every fresh
   start as one insert at revision 0, and can refuse it without the engine holding a half-made
   session.
5. **The archive names one form per key forever.** *(Fact: `archive.js` refuses a held
   `(campaignId, campaignVersion)` whose form differs, with `content_version_conflict`, and accepts
   the same form again. `resolvePacks` is pure and stamps each campaign's version from the
   resolution, keeping the authored one beside it.)* The same ordered pack list therefore always
   produces the same epochs. Falling back to an earlier resolution reuses its epoch rather than
   minting a new one.

## Data model

### Packs and versions

**Fact.** A pack is data: an id, a version, a kind, `dependsOn` pack refs, built campaigns, strings
and attachments. A pack carrying a campaign id already present replaces that whole campaign. An
attachment only adds a path into its host campaign. *(Engine content-pack spec §2, §3, §3a; brief,
Environment.)*

**Owner ruling (P1): pack versions are immutable.** `(packId, version)` names one digest forever.

**Recommendation: a pack id belongs to the account that first published it.** A later version under
that id is accepted only from the same account. Imports publish as the configured owner, so an
imported pack id belongs to the owner.

**Recommendation: a version row is never updated.** What changes over time is held on the pack, not
on the version. A pack is **live** when it is not taken down. Its **current version** is the one
with the highest publish sequence. A new version of a live pack supersedes the earlier one, which
stays stored, because an epoch that ran against it must stay resolvable.

### Publish order

**Owner ruling (P1): a persisted publish order makes the latest override win deterministically.**

**Recommendation: one strictly increasing change sequence numbers every committed catalogue
change.** That covers each publish and each take-down. A publish's sequence number is its place in
the publish order. The sequence comes from Postgres inside the change's transaction, so a rolled-back
change leaves a gap and never a duplicate.

### Per-campaign resolution

**Owner ruling (P1): each campaign resolves separately**, from its base content, its overrides, its
attachments and their required dependencies.

**Recommendation: for each campaign, Platform picks before the engine resolves.**

- **Provider.** The live pack with the highest publish sequence whose current version carries the
  campaign. If there is none, the built-in campaign of that id. If there is neither, the campaign is
  **withdrawn**.
- **Attachments.** Every live pack whose current version attaches to the campaign, in publish order.
- **Dependencies.** The `dependsOn` closure of each pack above, by exact version. A pack whose
  closure includes a taken-down pack drops out of every resolution, as if it were not live.
- **The ordered list.** Dependencies first, then the provider, then attachments. That list goes to
  the engine's `buildValidatedPackRegistry`, and its `computeResolutionId` becomes the epoch's
  recorded resolution.

The engine never sees two providers for one campaign, so its own replacement-by-order rule never
decides between two accounts' packs. Platform's publish order does.

**Recommendation: the built-in campaigns are the provider of last resort and cannot be taken
down.** `world-graph-mvp` is the archive's initial registry *(Fact: `createContentArchive({ kinds,
initial })`)*. It has no pack row, counts against no limit, and no route names it. A take-down of the
last pack overriding it moves it back to the built-in.

### Epochs and pointers

**Owner ruling (P2): Platform owns the live pointer, and the engine archive holds history.** The
pointer and the epoch records are committed together in Postgres.

- **Stored epoch.** One row per `(campaignId, campaignVersion)`: the engine's `StoredEpoch`, its
  digest, the resolution id and the ordered pack refs it resolved. The row is append-only. This is
  how every campaign version records the resolution it ran against *(brief, Definition of done)*.
- **Campaign pointer.** One row per campaign touched by any pack. It holds either `live`, with the
  epoch key it points at, or `withdrawn`. It also holds the change sequence that last set it. A
  campaign with no row is the built-in's, at the archive's initial version.

### The in-memory catalogue

**Recommendation: the runtime holds one immutable snapshot and swaps it whole.** A snapshot holds:

- the generation, which is the last change sequence it reflects;
- each campaign's status: `live` with its epoch key, or `withdrawn`, or `paused`;
- a registry holding each live campaign at its pointed version, which the session layer is built
  with.

`paused` exists only in memory. It marks a campaign whose committed state the runtime could not
activate (*Control flow* §7).

### The session-start ledger

**Owner ruling (P3): successful new games are counted from an append-only ledger, per playing
account, per UTC calendar month.**

**Recommendation: one ledger row per fresh start, written in the transaction that writes the
session's first record.** The row holds the owner, the session id, the campaign id, the UTC month
and the optional idempotency key. The month is computed from the database's clock in that
transaction. The key is unique per owner. **The ledger is the metering feed.** It is a store record
written with the session, never derived from reading one *(hosting contract §2)*.

### Limits, suspension and reports

- **Limits.** One default per limit kind, from configuration, plus a per-account override row whose
  null field means "the default". The two kinds are `packs_live` and `sessions_per_month`.
  *(Brief.)* The default values are the brief's one open item.
- **Live-pack count.** Computed from the pack records, never stored as a counter *(Owner ruling,
  P3)*. It is the number of live packs the account publishes. A new version of a live pack does not
  change it, and a taken-down pack is not live.
- **Suspension.** A row per suspended publisher. Lifting a suspension deletes the row.
- **Report.** A row per member report: the pack, optionally a version, the reporter, a bounded free
  text and the time. A repeat report by the same member for the same pack and version returns the
  first.

### The import record

**Recommendation: one row per import source** holds the manifest digest last imported, when it was
checked, and each entry's last outcome. An unchanged manifest digest is a no-op.

### Not modelled

- Pack visibility, browsing, search, member usage pages and version rollback. *(Brief, Non-goals.)*
- Experiment gates. The engine's `applyExperimentGates` is not called, and a pack's
  `experimentGate` is ignored. *(Brief, Assumptions.)*
- Any per-session or per-action meter. Play counts starts only.

## Module boundaries

The modules form one acyclic order. Each depends only on modules above it.

1. **Engine** (vendored, unchanged). Pack resolution, validation, the content archive, the session
   layer.
2. **Store** (G2, G3; extended). The catalogue tables, the ledger, limits, suspensions, reports and
   the import record, in the same Postgres and migration chain. **The session adapter gains a
   guarded first write**: given a start guard, its insert at revision 0 runs the quota check, the
   insert and the ledger entry in one transaction under a per-account lock. The in-memory store
   implements the same ports, with a per-owner mutex in place of the lock, for conformance.
   The engine's `SessionStore` contract is unchanged *(Owner ruling, approach change 1)*.
3. **Resolver** (new, pure). Pack records in, per-campaign ordered pack lists out. It calls the
   engine's `resolvePacks`, `buildValidatedPackRegistry` and `computeResolutionId`, and touches no
   store.
4. **Activation** (new). The one lane through which every catalogue change passes: prepare,
   validate, commit, restore into the live archive, swap the snapshot. It owns the live archive, the
   snapshot and the **Platform channel**, a `ContentChannel` answering from the snapshot. It depends
   on the Store, the Resolver and the engine archive.
5. **Start gate** (new). Wraps `create-session` on both surfaces. It reads the snapshot, replays an
   idempotent retry, builds the start guard, and turns an adapter refusal into a refusal. It
   depends on Activation and the Store.
6. **Account surface** (G3; extended). The member routes (upload, report) and the owner routes
   (packs, take-down, suspension, limits, reports). It depends on Activation, the Store and **Owner
   authorization**, a pure comparison against the configured owner principal.
7. **Import** (new). The scheduled pull of Adventures' manifest and the content it references. It
   depends on Activation and the Store.
8. **Composition** (G2, G3; extended). Boot order, the schedule, and building each request's session
   layer from the snapshot.
9. **Edge** (configuration only). A second pinned bearer provider for the operators issuer. *(Fact:
   `BearerSettings.ReadAll` reads every named provider under `Platform:Identity:Bearer`.)*

**Recommendation: no module but Activation writes a pointer or an epoch, and no module but the
session adapter writes the ledger.**

## Control flow

### 1. A member uploads a pack

1. The edge authenticates and mints the handoff. game-service verifies it *(G3)*.
2. The account surface reads the body, bounded in size, and refuses a suspended publisher.
3. The upload enters the activation lane, and waits for any change ahead of it.
4. **Prepare.**
   1. If the version is held with the same digest, the original receipt is returned and nothing
      else runs. If it is held with another digest, the upload is refused.
   2. The pack id's owner and take-down state are checked.
   3. The publisher's live-pack count, with this pack included, is checked against their limit.
   4. The Resolver computes every campaign the pack touches, with the candidate added. The touched
      set is the campaigns it carries, the campaigns it attaches to, and those of every live pack
      whose closure includes it.
   5. Each resolution is published into a **scratch archive**, restored first from the live
      archive's held epochs, so the engine's validation sees all history, including string
      collisions.
   6. A refusal at any step commits nothing and changes no pointer. The publisher receives the
      engine's validation errors *(brief: "the publisher is told why")*.
5. **Commit.** One transaction writes the pack row if new, the version row, the new epoch rows and
   the pointer rows, and takes the change sequence.
6. **Activate.** Each new epoch is restored into the live archive. Then one new snapshot is built and
   swapped in. A pointer becomes visible only in that swap, after its epoch is held *(Owner ruling,
   approach change 2)*.
7. The receipt names the pack, the version, the publish sequence and the campaigns now live.

### 2. The owner takes down a pack

1. Owner authorization passes (§9).
2. In the lane, prepare recomputes every campaign the pack touched without it, and without any pack
   whose closure includes it.
   - **A campaign with a fallback** resolves to it. If that resolution's epoch is already stored, it
     is reused *(Fact 5)*.
   - **A campaign without one** becomes `withdrawn`.
3. One transaction marks the pack taken down and writes the pointer rows, and any new epoch rows.
4. Activation restores, then swaps.

**Owner ruling (decision A):** the take-down goes through whether or not a playable fallback exists.
New games start on the fallback, or are refused if there is none. Games in progress and saves keep
their archived content and follow the engine's safe adoption.

### 3. A fresh start

1. The start gate reads the snapshot once.
   - A `withdrawn` campaign is refused `campaign_withdrawn`.
   - A `paused` campaign is refused `content_paused`.
   - Either refusal happens before the engine is called *(Fact 2)*.
2. If the request carries an idempotency key already in the owner's ledger, the gate returns that
   session's id and current scene. It writes nothing and counts nothing.
3. The gate builds a start guard and calls the engine's `createSession` on a session layer built
   from the snapshot's registry, with the Platform channel.
4. The engine writes the first record. The adapter, holding the guard:
   1. opens a transaction and takes the per-account lock;
   2. re-reads the key, in case a concurrent retry committed;
   3. reads the limit and the owner's count for the month;
   4. inserts the session and the ledger row.
   
   If the limit is reached, the key is taken, or the quota cannot be read, the adapter records the
   reason on the guard and throws, and nothing is written.
5. The engine maps the throw to `storage_failure`. The gate reads the guard's reason instead:
   - `limit_reached` names the limit and when the month resets;
   - a taken key replays (step 2);
   - an unreadable quota is `quota_unavailable`.

**Owner ruling (P3): loading and branching consume no session quota.** Only `create-session`
carries a guard. `load-game`, `branch-session`, `resume-session` and every action write sessions
exactly as before.

### 4. A game in progress meets new content

Nothing Platform-specific runs. At each adoption point the engine asks the Platform channel. The
channel answers the snapshot's pointed version for a live campaign, and `undefined` for a paused or
withdrawn one. The engine adopts when the kind judges it safe, and never fails a command for it
*(engine `16-content-epochs.md` §5.3)*. Queries never adopt.

### 5. Boot

1. Startup takes the single-instance lock (*Distribution*), and refuses to serve without it.
2. The live archive is created from the built-in registry.
3. Every stored epoch is restored in change order *(Owner ruling, P2: restored before game traffic
   is served)*.
   - `integrity_failure` fails the boot.
   - `unsupported` is recorded and never offered. A campaign whose pointer names it starts
     `paused`.
4. The pointer rows become the first snapshot.
5. The listener reports ready. Until then readiness is `503`.

### 6. The scheduled import

**Owner ruling (P5): the job is scheduled in game-service** and imports the published Adventures
manifest together with the content it references.

1. The job runs on a fixed interval, and once after boot.
2. It fetches the manifest. If the manifest's digest matches the import record, it stops.
3. It fetches every file the manifest references, and verifies each digest the manifest states.
4. It maps each manifest entry to a pack, published as the owner with source `import`. The pack's
   version derives from the entry's digest, so a manifest-only change, such as a new attachment, is
   a new version. Built as `<entry version>+<first 16 hex of the digest>` (`90-decisions.md`, S11).
5. Each pack goes through the same lane and the same validation as an upload, and counts against
   the owner's limit.
   - A pack already taken down is skipped and recorded. **The import never reverts a take-down.**
   - A refused entry is recorded and leaves its previous version serving.
6. The import record is written last. While an entry holds an outcome a later run can clear, it keeps
   the previous manifest digest, so the next interval retries (`90-decisions.md`, S11).
7. An unreachable source logs, records the failure, and changes nothing.

### 7. Activation fails after commit

**Owner ruling (approach change 2).** If restoring into the live archive or swapping the snapshot
fails after the commit, or the commit's outcome is unknown, the lane does three things before it
takes another change:

1. It swaps in a snapshot that marks every campaign the change touched `paused`, take-downs
   included. A stale pointer then cannot keep accepting new games.
2. It schedules a **reload** in the lane, with backoff. A reload restores every stored epoch the live
   archive lacks, and rebuilds the snapshot from the pointer rows.
3. It answers the request: committed and not yet live, or outcome unknown.

A reload that succeeds clears every pause. A restart does the same through boot.

### 8. A member reports a pack

The account surface records the report, and answers with its id. Nothing is taken down
automatically *(brief, Assumptions)*.

### 9. Owner routes

**Owner ruling (P4).** The edge pins the operators issuer with a game-service audience, beside the
members issuer. game-service authorizes every owner route by comparing the verified principal with
the configured owner `(issuer, subject)`, exactly.

**Recommendation: any other principal is answered as an unrouted path is.** The routes advertise
nothing.

The routes cover:

- listing packs with their state, and the campaigns' pointers and pauses;
- take-down;
- suspending and lifting an account's publishing;
- setting and clearing an account's limit overrides;
- listing reports.

## Distribution

- **One game-service process, one Postgres, one edge** on the one VPS *(brief, Environment)*. G4
  adds no deployable and no queue.
- **Owner ruling: one game-service instance is G4's deployment constraint.** Activation, the
  snapshot and the import schedule are process state. A second instance would need cross-instance
  coordination for activation and scheduled imports, and G4 builds none.
- **Recommendation: the constraint is enforced.** Boot takes a session-scoped Postgres advisory lock
  on a dedicated connection, and retries it for a bounded time before failing. If that connection
  drops, every campaign is paused until the lock is retaken and a reload succeeds. A deployment that
  overlaps two instances therefore serves from one.
- **Steady-state dependencies.** game-service now also opens outbound HTTPS to the configured
  content source, for the import only. If the source is unreachable, nothing that is served changes.
- **Memory.** The live archive never evicts *(Fact 1)*, and each change builds a scratch archive from
  it. Both grow with the number of epochs ever published. At an invitation-only population this is
  accepted. Eviction is the engine's to offer.
- **Edge.** Configuration only: a second named bearer provider, pinned keys, no discovery
  ([G3 invariant 125](../g3/20-contract.md)).
- **Migration.** One, after G3's. It adds tables and changes no existing row.

## Failure modes

| Failure | Effect | Recovery |
|---|---|---|
| Postgres unreachable during an upload or take-down | Refused before commit, retryable. Pointers unchanged | Retry. A retried upload is idempotent by digest |
| Commit outcome unknown | Touched campaigns paused. Answered `outcome_unknown` | Reload from Postgres. A retry returns the committed receipt, or commits |
| Restore into the live archive fails after commit | Touched campaigns paused | Reload with backoff, or restart |
| Postgres unreachable at a fresh start | Refused `quota_unavailable`, retryable. Never let through *(brief, Assumptions)* | Retry |
| Limit or ledger unreadable | Same as above | Same as above |
| Validation refuses a pack | Nothing committed. Errors returned to the publisher | The publisher fixes it and publishes a new version |
| Stored epoch fails integrity at boot | Boot fails, naming the epoch | Operator. The data is wrong, and the process must not guess |
| Stored epoch unsupported at boot | Recorded and never offered. Its campaign paused if a pointer names it | A later publish or take-down moves the pointer |
| Import source unreachable, or a digest mismatch | Recorded. Nothing changes | The next interval |
| Single-instance lock lost | Every campaign paused | Lock retaken, then a reload |
| A dependency is taken down | Its dependents drop from every resolution, and their campaigns fall back or are withdrawn | Decision A |
| Process crash mid-change | The transaction either committed or did not | Boot restores the committed state |

## Concurrency and ordering

- **Catalogue changes are serialized in-process** by the activation lane: uploads, take-downs,
  import entries and reloads. One instance (*Distribution*) makes that sufficient. The live-pack
  count and the version insert therefore cannot interleave with another publish.
- **Fresh starts run concurrently.** Two starts for the same account serialize at the quota check,
  on the per-account lock in the start transaction *(Owner ruling, approach change 1)*. Starts for
  different accounts do not contend.
  - **Recommendation:** the lock is a transaction-scoped advisory lock keyed by a hash of the owner.
    A hash collision only serializes two accounts. It never miscounts.
- **A retry racing its original** waits on the lock, finds the key the original committed, and
  replays it. Exactly one ledger row results.
- **Every request reads one snapshot at entry.** A start that read a live pointer before a take-down
  swapped the snapshot completes on that epoch. From then on it is an existing game under decision A.
  Every request that reads the snapshot after the swap sees the take-down.
- **Limit overrides** commit on their own. The next start's transaction reads them under the lock.
- **The month boundary** is the database clock's UTC month in the start transaction. A start
  committed at 23:59:59.999 on the last day counts in that month.
- **Adoption** is the engine's, per session, under its session lock. Platform only answers the
  channel from the snapshot.

## Alternatives considered

### Minimal, in game-service (approved)

The catalogue, activation, ledger, import and routes live inside game-service, over its Postgres.
**Owner ruling, 2026-12-03,** with two changes: the atomic start in the session adapter, and safe
activation after commit. Chosen because it adds no deployable, keeps the quota check in the same
transaction as the session write, and keeps the engine archive in the process that serves it.

### Ideal: a separate .NET catalogue and metering service

A Platform module using the outbox, with game-service asking it for pointers and reporting starts.
**Rejected:** two deployables to run and version on one VPS, and a reservation protocol to make a
quota check atomic with a session write in another database. It offers reuse that nobody has asked
for.

### Lateral: an event-sourced catalogue

Every publish and take-down is an event, and pointers and counts are projections rebuilt at boot.
**Rejected:** a projection bug rewrites history, and the quota check still needs a materialised view
read under a lock. That is the same table the minimal design keeps, with a rebuild added.

### Quota check in a wrapper before `createSession`

Check the count, then call the engine. **Rejected:** the check and the write are not atomic, so two
concurrent starts can both pass the check. That is what approach change 1 forbids.

### Preparing in the live archive

Publish the candidate into the live archive before commit, since nothing is offered until a pointer
moves. **Rejected:** a commit that then fails leaves an uncommitted epoch held under its key. A later
upload of the same version with other bytes would be refused for content that does not exist.

### Counting live packs in a counter column

**Rejected:** a second source of truth for a number the pack records already determine *(Owner
ruling, P3)*.

### A required idempotency key

**Rejected:** it breaks every existing client of `create-session`, including the MCP surface, whose
tool table G4 does not widen. Without a key, a client retry is a new start, and the client chose
that.

### Taking down a version instead of a pack

**Rejected:** the next version, or the next import poll, would put the content straight back. A
take-down that the import cannot undo has to hold the pack id *(Owner ruling, P5)*.

## Open questions

1. **The default limit values** for `packs_live` and `sessions_per_month`. Settled: 25 live packs
   and 300 starts a month (`90-decisions.md`, 2026-12-03 owner ruling).
2. **Owner question: can a take-down be lifted?** The brief gives the owner take-down and nothing
   that reverses it. This design builds no lift route. A taken-down pack id stays down, and its
   publisher would need a new id. If the owner wants a lift, it is one route and one column in a
   later slice.
