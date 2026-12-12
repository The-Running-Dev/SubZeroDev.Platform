# Decision log — G4 effort

Append-only. Newest at the top. The rejected alternatives are the point — without them, every future
session relitigates the same choice.

Completed efforts keep their logs with their design sets:
[`g3/90-decisions.md`](../g3/90-decisions.md), [`g2/90-decisions.md`](../g2/90-decisions.md),
[`g1/90-decisions.md`](../g1/90-decisions.md), [`d5/90-decisions.md`](../d5/90-decisions.md).

**This log is effort-local.** `AGENTS.md`, *Decision logging*, decides what belongs here and what
belongs in `docs/docs/adr/`.

## Open

- **Owner question: can a take-down be lifted?** The design builds no lift route
  ([`10-design.md`](10-design.md#open-questions), 2).

---

### 2026-12-10 — Identity pins Microsoft.Bcl.Cryptography 10.0.16 over IdentityModel's 10.0.2

Context: GHSA-jhxf-6qff-p2jg (CVE-2026-128145, high, published 2026-12-10) covers
Microsoft.Bcl.Cryptography 10.0.0 through 10.0.15. `SubZeroDev.Platform.Identity` reaches 10.0.2
through Microsoft.IdentityModel.Tokens 8.23.0, so NuGet audit raises NU1903, which
`TreatWarningsAsErrors` makes a restore failure: Identity, GameEdge and every build that restores
them stopped, the engine's consumer matrix included. The newest IdentityModel, 8.25.0, still
depends on 10.0.2.
Chosen: a direct `PackageReference` to Microsoft.Bcl.Cryptography 10.0.16, the first patched
version, in the Identity project only, commented to be dropped once IdentityModel depends on a
patched version. It adds no package to the graph; it lifts one already there.
Rejected: bumping IdentityModel to 8.25.0, which leaves the vulnerable dependency in place;
suppressing NU1903 for this advisory (`NuGetAuditSuppress`), which keeps shipping the vulnerable
assembly; central package management with transitive pinning, a repository-wide change for one
package.
Reversibility: cheap

### 2026-12-08 — Codex gets an assistant client of its own, `codex`, with a port-less loopback redirect

Context: the 2026-12-03 entry ([`g3/90-decisions.md`](../g3/90-decisions.md)) gave Claude and ChatGPT
one pre-registered public client each for the Dashboard's MCP endpoint. ChatGPT's custom MCP
connectors are not available on the owner's account, so the second assistant the Dashboard verifies
against is Codex (CLI 0.158.0). Codex is a native client: it
takes a pre-registered `oauth.client_id`, listens for the callback on `127.0.0.1`, and with no
`scopes` setting asks for every scope discovery lists, which this realm refuses as `invalid_scope`
(checked against production on 2026-12-08).
Chosen: a third public client, `codex`, the same as `claude` and `chatgpt` in every setting (standard
flow, PKCE S256 only, consent, optional `dashboard:read`, no offline session), registering the
port-less loopback `http://127.0.0.1/callback`, which Keycloak matches on any port (RFC 8252 §7.3), as
`game-owner` already does. The operator's Codex entry pins the listener to that path with
`callback_url` and names `dashboard:read` as its only scope; that is the Dashboard's install guide.
`chatgpt` stays, unused until ChatGPT offers custom connectors on the account.
Rejected: **reusing `game-owner` or another existing loopback client**, which would carry the game
audience or another client's consent into Codex, against the one-client-per-assistant rule.
**A fixed port in the registration**, which fails whenever the operator's chosen port is taken and
buys nothing a loopback listener can be held to. **Codex's default callback path**
(`/callback/<suffix>`, a generated path segment), which would need a wildcard redirect.
**Dynamic registration**, rejected on 2026-12-03 for the same reasons.
Reversibility: cheap. The client is one definition entry `configure` creates and removes.

### 2026-12-04 — The owner signs in through an operators client of its own, `game-owner`

Context: S12 needs a live owner token, and no operators client issued the game audience (S7 shipped
the operators token provider ahead of any such client). The owner signs in with the operator's
passkey; the game-service matches the owner by issuer and subject.
Chosen: one new public client in `realm/operators.json`, `game-owner`: standard flow with PKCE S256
only, no consent, no offline session (the realm has no `offline_access`), the loopback redirect
`IDP_GAME_CLI_REDIRECT`, and a `game-audience` mapper naming `IDP_GAME_AUDIENCE` — the members
names, so one deployment value covers both realms and game-service keeps one audience. Defining
`GAME_AUDIENCE` in the operators realm turns on `check`'s rule that no other client there may carry it.
Rejected: **adding the game audience to `dashboard`**, which would let every Dashboard token reach
game-service; **a separate owner audience**, which game-service would have to accept beside the
members one for no gain, since the owner routes already key on issuer and subject; **reusing the
name `game-cli`**, which would blur which realm a client belongs to in `check` and the tests.
Reversibility: easy — delete the client from the definition and run `configure`; `check` then
reports it as unexpected until it is removed from Keycloak.

### 2026-12-04 — The production import: source `adventures`, the Content Pages manifest, hourly

Context: S12 enables the scheduled import in the deployed stack (*Decisions that must be taken*,
`30-slices.md`). The address was named at `/plan` as the Pages root of `SubZeroDev.Adventures.Content`;
the interval was left to S12.
Chosen: `GAME_API_IMPORT_SOURCE` = `adventures`,
`GAME_API_IMPORT_MANIFEST_URL` = `https://the-running-dev.github.io/SubZeroDev.Adventures.Content/manifest.json`
and `GAME_API_IMPORT_INTERVAL_SECONDS` = `3600`, held in the game-api var-file. An unchanged manifest
costs one small fetch per run, and the content changes by hand-published releases, so an hour is
well inside how fresh it needs to be.
Rejected: **minutes**, which only adds fetches against a source that changes a few times a month;
**daily**, which leaves a fix waiting most of a day for no saving.
Reversibility: easy — one var-file value and an apply; the import record makes any interval safe.

### 2026-12-04 — The implementation plan marks G3 shipped beside G4

Context: S12.4 corrects the implementation plan's G4 entry; the same page still showed G3 as the
next open track, though `g3/90-decisions.md` records S1–S20 shipped.
Chosen: the Track B line and the status sentence say G1–G4 have shipped, in the same edit.
Rejected: **leaving G3 for its own change**, which would publish a page this slice knows is wrong.
Reversibility: easy — documentation only.

### 2026-12-04 — Import outcomes and the import record

Context: the contract names `ImportRecord` and an import outcome per entry without defining either,
and says the record holds the manifest digest that lets an unchanged run stop early.
Chosen: an entry's outcome is `published` or `replayed` (with version and publish sequence),
`digest_mismatch` (expected and actual), `file_unreachable`, `file_malformed`, or the activation's
own refusal (`pack_taken_down`, `pack_invalid`, `pack_limit_reached`, …). The report adds an
optional run-level `failure` — `source_unreachable`, `manifest_malformed` or `storage_failure` — for
a run that stopped before its entries; such a run keeps the previous digest and each entry's last
outcome. The manifest digest is sha-256 of the manifest's bytes, not its `resolution`, which does not
cover file names. The record is written last and keeps the previous digest (null on a first run)
while any entry holds an outcome a later run can clear without the manifest changing —
`file_unreachable`, `digest_mismatch`, `storage_failure`, `outcome_unknown`, `pack_limit_reached` —
so the next interval retries them; every entry already published replays.
Rejected: **recording the new digest whatever happened**, which leaves a transient failure stuck
until the source changes; **the manifest's `resolution` as the digest**, which a renamed file does
not change.
Reversibility: easy — the record is one row per source and the next run rewrites it.

### 2026-12-04 — An imported pack's version is the entry's version qualified by its digest

Context: the slice derives a pack version "from the entry's digest"; an entry whose file changed
under the same version string would otherwise be refused `version_exists`.
Chosen: the pack version is `<entry version>+<first 16 hex of its digest>`; the pack id is the
campaign id, its one campaign keeps the file's own campaign version. The file's campaign id and
version must equal the entry's, and the file must parse as a pack, or the entry is
`file_malformed`.
Rejected: **the digest alone**, which hides the author's version from the owner's listing; **the
entry's version alone**, which cannot take a corrected file without a version bump.
Reversibility: moderate — versions already published keep their names.

### 2026-12-04 — An import fetches only from its manifest's origin, over https

Context: S11.9 allows outbound connections only to the store and the configured source; a manifest
entry's `file` is a relative address that could resolve anywhere.
Chosen: each file address is resolved against the manifest address and refused as
`file_malformed`, unfetched, when its origin differs. The transport is https only, takes no
redirect (anything but `200` fails), caps a body at 16 MiB and a request at 30 s.
Rejected: **following redirects**, which reaches origins the owner never configured; **an
allow-list setting**, a second address to keep in step with the first.
Reversibility: easy.

### 2026-12-04 — Import settings: a source, an https manifest address and an interval, as a set

Context: S11.1 refuses a source with no manifest address or interval, and an `http` address.
Chosen: `GAME_SERVICE_IMPORT_SOURCE`, `GAME_SERVICE_IMPORT_MANIFEST_URL` and
`GAME_SERVICE_IMPORT_INTERVAL_SECONDS` (an integer, at least 1); an empty value counts as unset. No
source and neither other setting is no import. A source missing either other setting, an address
that is not https, or an address or interval without a source stops startup naming the setting.
The deployed stack passes them from optional `GAME_API_IMPORT_*` values. The first run starts once
the catalogue is booted (and, durable, the instance lock is held); a tick with no catalogue is
skipped; runs never overlap; shutdown waits for a run in flight.
Rejected: **ignoring an address without a source**, which hides a half-configured import.
Reversibility: easy.

### 2026-12-04 — A taken-down pack's entry is skipped before it is published

Context: invariant 147: a taken-down pack accepts no version by import. Publishing an unchanged
entry of a taken-down pack would answer as a replay of its last version rather than a refusal.
Chosen: each run reads the owner's listing once and records `pack_taken_down` for an entry naming
a taken-down pack, after the file is verified and before it is published. The store's own refusal
still stands behind it.
Rejected: **relying on the publish refusal alone**, which reports an unchanged entry as replayed.
Reversibility: easy.

### 2026-12-04 — A report names a pack, and a version, that exist; the caller mints its id

Context: S10.3 makes an unknown pack `unknown_pack`, and says nothing of a version the pack never
had, of a taken-down pack, or of how the route tells a first report (`201`) from a repeat (`200`)
when `addReport` answers a `ReportEntry` either way.
Chosen: the activation gains `knows(packId, version)`, read from its loaded pack rows: a pack with a
row — taken down or not — is known, and a given version must be one of its versions; anything else
is `404 unknown_pack`. The body is checked first, so a malformed body is `report_malformed` whatever
it names. `NewReport` carries a `reportId` and `reportedAt` the route mints; the store answers the
first entry for the same reporter, pack and version, and an id other than the one minted is the
repeat. `text` is refused when blank after trimming or past 2000 characters counted as code points,
and stored as sent; `version`, when present, is a string. The list is oldest first, same-instant
reports in id order.
Rejected: **accepting any version string**, which lets one member write unbounded rows against a
pack by varying it; **refusing taken-down packs**, which hides a report about what was served;
**a `repeated` flag on `addReport`**, which changes the contract's signature for what the id
already says.
Reversibility: easy — loosening the version check later breaks no client that sent a valid report.

### 2026-12-04 — A suspended upload is refused before its body is read

Context: invariant 156 refuses a suspended account's uploads with `publishing_suspended`; the
contract's error table does not order it against `pack_too_large`, `pack_malformed` or the
activation's refusals.
Chosen: the upload route asks the store whether the publisher is suspended first, before the body
is read against the cap, so a suspended account gets `403 publishing_suspended` whatever it sends.
The check is the route's, not the activation's: the S11 import publishes through the activation and
is not an upload. A store that cannot answer is `503 storage_failure`. `ComposedCatalogue` gains
`store()` — the catalogue store, `undefined` while the durable store is down — so the account
surface reaches `suspended`, `setSuspended` and `setOverride` without a new Activation member.
Rejected: **checking after validation**, which spends a parse and an engine validation on an upload
that is refused anyway; **a check inside `publish`**, which would also stop the owner's import.
Reversibility: easy — the check moves within the route without changing any answer but the order.

### 2026-12-04 — Owner-route bodies: exact members, integer limits, both limit members required

Context: S9.5 makes a negative value, a missing issuer or subject, or an unknown member
`request_malformed`. `LimitsBody` extends `LimitOverride`, whose members are `number | null`, and
`account_limit`'s columns are `integer`.
Chosen: a body must be a JSON object with exactly its contract members — every one present, no
other. `issuer` and `subject` are non-empty strings; `suspended` a boolean; each limit `null` or an
integer from 0 to 2,147,483,647. Leaving a limit member out is malformed, not "keep the default":
`null` says that. A body past 16 KiB, not JSON or not an object is malformed too. Any other method
on an owner path answers `unknown_operation`, as the listing's does.
Rejected: **an absent limit member meaning `null`**, which would make a typo'd member name a
silent reset; **accepting any number**, which a fractional or out-of-range value would turn into a
`storage_failure` from the column.
Reversibility: easy — loosening a refusal later breaks no client that sent a valid body.

### 2026-12-04 — S8's repeat take-down answers from the pointers it wrote

Context: S8.6 says a repeated take-down answers the first receipt, and S8.1 says an unchanged
resolution writes neither an epoch nor a pointer. The store keeps the take-down's change seq on the
pack row and on every pointer that change wrote.
Chosen: the receipt lists only the campaigns whose pointer the take-down wrote, split into
`fellBack` (live) and `withdrawn`. A repeat rebuilds it from the pointer rows that still carry the
take-down's change seq, so it survives a restart; `live` is recomputed. The touched set is the
current version's campaigns plus those of every live pack whose closure, read before the take-down,
includes it.
Rejected: **an in-memory receipt map**, which a restart loses; **a receipt column or table**, a
migration for a value the pointers already hold.
Reversibility: easy — a stored receipt can be added later without changing the route's answer; a
campaign a later change moved drops out of the repeat's lists.

### 2026-12-04 — A take-down fallback that fails validation withdraws the campaign

Context: decision A says a take-down goes through whether or not a fallback exists. A fallback
resolution can still fail engine validation, which on a publish refuses the whole change.
Chosen: the take-down shares the publish's preparation step in a "withdraw" mode: a fallback that
does not validate is logged and that campaign is withdrawn; the take-down itself never refuses for
content. The owner, not the publisher, is the change's actor, and the store's take-down skips the
owner check that a publish makes.
Rejected: **refusing the take-down**, which would let a broken fallback keep a pack the owner wants
gone live; **serving the unvalidated fallback**, which breaks the snapshot's validity rule.
Reversibility: easy — local to `prepare`'s mode.

### 2026-12-04 — A new version under a taken-down id: owner, then replay, then take-down

Context: invariant 134 gives a pack id to the account that first published it, checked before the
replay so no other account reads a receipt; control flow §1 puts the replay before the take-down
check. S8.5 adds `pack_taken_down`.
Chosen: another account's version is `409 pack_id_taken`; the publisher's byte-identical replay of a
stored version still answers its receipt; the publisher's new version is `409 pack_taken_down`. The
store also refuses a version under a taken-down pack at commit. The take-down route's only refusals
are `404 unknown_pack` (a built-in campaign id, or no such pack) and `503`.
Rejected: **`pack_taken_down` to every account**, which would tell a stranger an id's history that
`pack_id_taken` already withholds.
Reversibility: easy — the order of three checks.

### 2026-12-04 — S7 ships the operators provider before any client issues its token

Context: S7.1 configures the edge with the operators realm for game-service's audience, and the
contract lists the operators-realm client that issues that audience as an unresolved deployment
value. Main pushes redeploy game-api, and compose now requires `GAME_API_OPERATORS_TOKEN_JWKS`.
Chosen: the operators realm's public JWKS (`/realms/operators/protocol/openid-connect/certs`, one EC
P-256 ES256 key) is pinned in the private var-file and applied to the game-api stack from the S7
branch before merge, as S1 did for the owner values; the provider's issuer is `GAME_API_OWNER_ISSUER`
and its audience `GAME_API_TOKEN_AUDIENCE`, so the edge and game-service cannot name different
owners or audiences. No operators client issues that audience yet, so no live owner token exists:
S7 is proven by the edge tests and game-service tests, not live.
Rejected: **creating the operators client in this slice**, which is an identity-provider change the
contract leaves to deployment; **a separate owner-audience variable**, which would be a second value
that must equal the first.
Reversibility: easy — the client is added in the identity provider when the owner first signs in;
nothing here changes.

### 2026-12-04 — The bearer audience key is `Audiences:0`, not `Audience`

Context: the contract writes the operators provider as `Platform:Identity:Bearer:operators:Audience`.
Platform's bearer options bind a list, `Audiences`, as the members provider already does.
Chosen: `Platform__Identity__Bearer__operators__Audiences__0`, matching the library and the members
provider; the contract's singular is read as the one value of that list.
Rejected: **adding a singular `Audience` key to Platform's options**, which would give the library two
spellings of one setting for a deployment's convenience.
Reversibility: easy.

### 2026-12-04 — `Activation` gains `ownerListing`

Context: S7.2's listing needs every pack's latest version, every campaign's status and its
resolution id. The contract's `Activation` exposes publishing and reloads, not reads of the rows
behind the snapshot.
Chosen: `Activation.ownerListing()` reads the store's rows and the current snapshot and returns
packs (latest version by `changeSeq`, sorted by id) and campaigns (built-in ids and pointer ids,
sorted). A campaign's `resolutionId` is its live or paused epoch's id; a built-in at its initial
version has none. The campaign status is the snapshot's, so a pack-provided campaign shows the
version its epoch serves, not the pack's own version label.
Rejected: **a second store reader beside `Activation`**, which would give the catalogue two owners
of its rows; **reporting the pack's version label as the campaign version**, which is not what a
start is served.
Reversibility: easy — an internal interface.

### 2026-12-04 — An owner route to anyone else is compared with the same-shaped unrouted path

Context: S7.3 says a non-owner gets exactly the status and body of an unrouted path. The account
surface answers an unrouted path by its shape: two segments under `/account/` are
`unsupported_version`, three or more `unknown_operation`.
Chosen: game-service routes `/account/owner/...` only when `isOwner` holds and otherwise lets the
request fall through untouched, so the answer is the surface's own. The tests compare each owner
route with the same path where `owner` is replaced by a segment nothing routes, for each of S7.3's
three principals.
Rejected: **comparing with one fixed unrouted path**, which differs by shape and would push the
handler to forge an answer instead of falling through.
Reversibility: easy.

### 2026-12-04 — S5.6's test wraps every configured bearer provider

Context: S5.6's test replaced the edge's one bearer provider with a failing wrapper. With the
operators provider pinned beside the members one, the loop kept only the last provider, and the
members token was then refused after recovery.
Chosen: each configured provider is wrapped in its own failing provider, all reading one switch.
Rejected: **pinning the operators provider only in S7's tests**, which would leave S7.4 unproven
by the rest of the terminate-mode suite.
Reversibility: easy.

### 2026-12-04 — S6 attachments are shown on a story-graph host

Context: S6.1 asks for a pack attaching to `world-graph-mvp` to reach the next start. Engine 0.15.0
composes attachments only for kinds that implement `composeContent`, and only story-graph does; a
world-graph host answers `compose_unsupported`, and a story-graph module into a world-graph host
`include_kind_mismatch`.
Chosen: S6.1 is demonstrated on a story-graph host campaign a member pack provides. An attachment to
`world-graph-mvp` is refused `422 pack_invalid` naming `compose_unsupported`, and a test pins that
refusal so the day the engine composes world-graph shows up as a failing test, not a silent change.
Rejected: **composing world-graph in game-service**, which would put content semantics in the
workload that the engine owns; **leaving the attachment unvalidated**, which would publish an epoch
no start could play.
Reversibility: easy — once the engine composes world-graph, the refusal test flips to the S6.1 form.

### 2026-12-04 — A built-in host is composed as a pack of its own

Context: the resolver's ordered list names packs by ref, and the built-in is no pack: an attachment
to a campaign only the built-in provides would have nothing to compose onto.
Chosen: when the provider is the built-in and the list is not empty, the built-in campaign is given
to the engine as a synthetic pack `built-in:<campaign>` at the campaign's version, with its
provenance strings, placed after the dependencies and before the attachments. It is never a ref in
any stored resolution; the epoch's pack refs stay dependencies, then attachments.
Rejected: **refusing every attachment to a built-in campaign**, which the design does not do.
Reversibility: easy — internal to the publish path.

### 2026-12-04 — A campaign resolves with only the attachments it hosts

Context: a pack can carry a campaign and attach to another. Resolving the carried campaign with the
pack whole hands the engine an attachment whose host is not in that campaign's list, and the engine
refuses it `attachment_host_missing`.
Chosen: each pack in a campaign's ordered list is given to the engine with only its attachments to
that campaign (invariant 137). A pack resolved alone is also cut to that one campaign, as S1 did; in
a longer list every campaign is kept, since a module or a dependency may be what the host composes.
Rejected: **validating each pack whole**, which refuses every attachment pack that carries its own
module.
Reversibility: easy — internal to the publish path; the resolution id is over refs and unchanged.

### 2026-12-04 — An unchanged resolution writes neither an epoch nor a pointer

Context: invariant 137's touched set reaches campaigns whose resolution a publish may leave as it
was — a dependent pinning the old version of a dependency, or a campaign the previous version
reached as well. S6.3 asks for a new epoch only where the resolution changed.
Chosen: an epoch whose key is already persisted is not written again, and a pointer whose state and
version are unchanged is not rewritten, so its change sequence stays. The receipt still names every
touched campaign.
Rejected: **rewriting the pointer with the new change sequence**, which would report a change to a
campaign whose players see none.
Reversibility: easy.

### 2026-12-04 — The live archive is checked before commit, and a pack carries `attachments` on the wire

Context: S6.5 asks that content colliding with a held epoch leaves the live archive unchanged. The
scratch archive holds every stored epoch, so it already refuses a held key with other content; the
live archive is the last word on what a key means. Attachments also need a wire field: the pack's
wire form had none.
Chosen: after the scratch publish, a key the live archive holds with a different digest is refused
`pack_invalid` naming `content_version_conflict` before anything is written. The wire form gains an
optional `attachments` array in the engine's `CampaignAttachment` shape, decoded structurally like
the rest; the engine validates its content. The resolver takes an optional lookup for stored pack
versions, so a dependency on a version that is no longer the latest still resolves.
Rejected: **a separate attachments upload**, which would let a campaign be half-published.
Reversibility: the wire field is additive; removing it would refuse packs that carry it.

### 2026-12-04 — The Adventures edge admits 300 requests a minute per caller

Context: outside G4's slices. Players on Adventures were refused `429 RateLimited` after about ten
quick turns under the edge's default `AbuseLimits` of 60 requests in 60 s. Adventures cut a turn to
about three requests plus query refetches and now waits out a `Retry-After` of 60 s or less, but 60 a
minute is still tight for an interactive game, and players behind one NAT share one address budget.
Chosen: `deploy/adventures-edge/compose.yaml` sets `PermitCount` 300 and `Window` 00:01:00. The
library default stays 60 for every other workload. The window stays a minute so `Retry-After` never
exceeds what Adventures' client waits out.
Rejected: **raising the default in `GameEdgeOptions`**, which loosens every edge to fix one workload.
**A longer window with a proportionally larger count**, which would let `Retry-After` pass 60 s and
leave Adventures' client failing instead of waiting. **Removing the limit** (`int.MaxValue`), which
drops the abuse bound the edge exists to hold.
Reversibility: cheap — one deploy setting.

### 2026-12-04 — The edge forwards `Idempotency-Key` in both credential modes

Context: S5's Touches list names the HTTP surface only, but every member start reaches game-service
through game-edge, and the edge's header policy drops every caller header it does not name. Without
a change the key never arrives, and a retried start through the edge counts twice (invariant 152
holds only for callers that bypass the edge).
Chosen: the edge forwards a caller's `Idempotency-Key` verbatim in pass-through and terminate mode
alike. It names a request, not a caller, so it carries no credential; game-service validates it.
The edge test contract pins it on the buffered and streamed paths.
Rejected: **forwarding it in pass-through mode only**, beside `Cookie` and `Origin`, which leaves
terminate mode — the mode game-service's edge runs in — metering a retry twice. **Validating the key
at the edge**, a second copy of the start gate's rule.
Reversibility: cheap — one entry in the edge's header policy.

### 2026-12-04 — A start key is looked up before the limit, and a lookup that fails writes nothing

Context: invariant 152 answers a retry with the first session; the contract does not say where the
lookup sits against the pause and limit checks, nor what a lookup that cannot read the ledger
answers.
Chosen: a malformed key is refused first, then a paused campaign, then the key is looked up before
the engine is called; the durable adapter re-reads it under the owner's advisory lock, so a retry
racing its original replays, and the unique index is only the backstop. A held key replays even at
the month's limit, because the start it names was already counted. A lookup that fails answers
`503 quota_unavailable` with nothing written. The replay reads the scene through `resumeSession`,
so a retry whose session has since been deleted answers that session's engine code.
Rejected: **checking the limit first**, which refuses a client's retry of a start it was already
charged for. **Starting a fresh session when the lookup fails**, which can count one start twice.
Reversibility: cheap — the order is one function.

### 2026-12-04 — Ownership is checked before the replay, and a replay answers from the version row

Context: invariant 133 says the same digest returns "the original receipt" and writes nothing, and
134 refuses another account's version `pack_id_taken`. Neither says which wins when another account
sends a publisher's exact bytes, nor what the receipt holds when the replayed version is no longer
the pack's current one. Receipts are not stored.
Chosen: the activation checks the pack id's owner first, so another account's identical bytes
answer `409 pack_id_taken` and never read the publisher's receipt. Any held version replays, current
or not: `publishSeq` is that version's own change sequence, `campaigns` the campaigns the pack
carries, and `live` what the snapshot says now. The durable commit also refuses a version under a
pack another account owns, as the in-memory store already did, so the rule does not rest on the
lane's check alone.
Rejected: **storing each receipt**, a column for a value the version row already determines except
for the campaigns an earlier version dropped. **Replaying only the current version**, which answers
`version_exists` to a client retrying an upload that a later one overtook.
Reversibility: cheap — the order is one function, and no stored shape changed.

### 2026-12-04 — The live-pack limit is read outside the commit, only for a publish that adds a pack

Context: invariant 149 refuses a publish that would raise the publisher's live-pack count above its
limit, and a new version of a live pack does not raise it. `CatalogueStore.liveCount` is the count.
Chosen: a publish whose pack id is not live reads `limits` then `liveCount` from the store before
validating, and refuses `pack_limit_reached` when the count is already at the limit; either read
failing answers `503 storage_failure` with nothing written. The reads sit outside the commit's
transaction: the lane serializes every publish in the process and the single-instance lock
(invariant 161) makes that lane the only writer, so nothing changes the count between read and
commit.
Rejected: **counting from the activation's loaded state**, which S4.7's unreadable count could not
exercise and which a reload owed after a fault would leave stale. **Counting inside the commit's
transaction**, a second guard the single lane already gives.
Reversibility: cheap — moving the read into `commit` changes one store method.

### 2026-12-04 — The single-instance lock is keyed by schema, and only the proof harness waives it

Context: invariant 161 and *Distribution* in `10-design.md` call for a session-scoped advisory lock
with a bounded retry. G2's two-instance contention proofs (`spawnInstances`) and the S12.4
concurrent-migration test run two durable processes over one schema on purpose, and S1.12 requires
G2's proofs to pass unchanged.
Chosen: the lock's two keys are a fixed namespace and the schema, so a schema is one catalogue and
parallel proofs on their own schemas never contend; the two-key form never meets
`node-pg-migrate`'s one-key lock. `DurableStoreConfiguration.instanceLock` is enforced unless it says
`waived`, and only `harness-entrypoint.ts` sets that, when `harness.ts` marks the instance as one of
two sharing a store (`GAME_SERVICE_HARNESS_SHARED_STORE=1`); the S12.4 test composes with it waived
in-process. `main.ts` reads no such setting.
Rejected: **one key for the whole database**, which makes every parallel proof on its own schema
contend for one lock. **Rewriting G2's contention proofs to run one instance**, which removes what
they prove. **An environment variable `main.ts` honours to skip the lock**, which puts the overlap
back one setting away from production.
Reversibility: cheap — the key and the policy are internal to composition.

### 2026-12-04 — A lost lock suspends the activation, and a background busy lock stays live

Context: invariant 161 says every campaign is paused while the lock is lost. It does not say what a
publish does meanwhile, what readiness answers, or what a process does that first reached the store
after startup and then met a held lock.
Chosen: the lock's connection ending (`error` or `end`) calls `Activation.suspend()`: the snapshot
keeps every campaign it knows as `paused`, no scheduled reload swaps a snapshot in, a publish
answers `storage_failure` (retryable, as for any store fault), and a publish already past its commit
answers `live: false`. Readiness answers `instance_lock_lost`. Composition asks for the lock again on
the reconnect backoff, and `resume()` reloads in the lane. A process whose first store attempt was
unreachable, and which meets a held lock on a later attempt, stays live and not ready
(`instance_lock_held`) and keeps asking: it is already listening, so exiting would be a restart
nobody asked for.
Rejected: **exiting on a lost lock**, which turns a Postgres restart into a process restart and
loses the sessions in flight. **Leaving readiness healthy while suspended**, which tells a deploy
gate a process serving nothing is the serving instance. **Queuing publishes until the lock returns**,
which holds the owner's request open for an unbounded time.
Reversibility: cheap — internal to composition and the activation.

### 2026-12-04 — A fault after commit pauses through the snapshot, and the reload backs off

Context: invariant 142 says a change that committed but was not activated pauses what it touched
until a reload succeeds. It does not say how the pause reaches the snapshot when building a new
snapshot is itself what failed, what the lane does with the next change, or how often the reload
retries.
Chosen: a commit whose outcome is unknown (refused as `outcome_unknown`, or one that threw), a
restore that answers anything but `restored`, and a snapshot build that throws all pause every
campaign the change touched by swapping in the previous snapshot with those campaigns removed and
answering `paused` — a swap that reads nothing from the archive, so it cannot fail in turn. A
reload is then owed: scheduled after 1 s, doubling to a 30 s ceiling, back to 1 s after a success,
and the lane runs it before it takes another change. If that reload fails, the change answers
`storage_failure`. A commit the store refused outright pauses nothing: nothing was written.
`bootActivation` takes the backoff as an option so a test can shorten it, and `Activation.close()`
stops the timer when composition closes.
Rejected: **pausing by rebuilding the snapshot from the stored rows**, which needs the store that
may just have failed. **Pausing every campaign**, which takes down content the change never
touched. **A fixed retry interval**, which either hammers a store that is down or leaves a pause
long after it recovers. **Taking the next change while a reload is owed**, which validates it
against state the store may already have moved past.
Reversibility: cheap — the lane and the backoff are internal to the activation.

### 2026-12-04 — Same-body replay arrives in S2, ahead of S4's full rule

Context: S2.2 needs an upload retried after `outcome_unknown` to answer the committed receipt.
Invariant 136's replay rule is S4.1's slice.
Chosen: S2 answers a submission whose `(packId, version)` is the pack's live version with the
same `canonicalDigest` as a replay: the stored `publishSeq`, `replayed: true`, and `live` from the
snapshot. Anything else is validated and committed as before. S4.1 extends it to the rest of
invariant 136.
Rejected: **leaving the retry to commit again**, which the store refuses as a duplicate version and
the member sees as a failure of an upload that succeeded. **Building all of S4.1 now**, which
widens S2 past its acceptance.
Reversibility: cheap — S4.1 replaces it.

### 2026-12-04 — The channel answers from the snapshot's pointers, and the in-memory request layer follows the snapshot

Context: the channel must never offer a version the live archive lacks (S2.5), and a pause swaps
the snapshot without a new change sequence, so the in-memory profile's per-owner request layer,
cached by generation, would keep serving the campaign a pause removed.
Chosen: `channel.current` answers from the pointers captured with the current snapshot, `undefined`
for a paused campaign. The in-memory request layer is cached against the snapshot object itself.
Rejected: **answering from the activation's working state**, which a publish moves before its
snapshot is swapped in. **Bumping the generation on a pause**, which would give a pause a change
sequence the store never issued.
Reversibility: cheap.

### 2026-12-04 — A stored epoch's version is the engine's content address

Context: S1 found that the engine's archive keys an epoch by a digest of its resolved content, not by
the campaign version string the pack declares. The contract's table had `content_epoch.campaign_version`
as a host value.
Chosen: `content_epoch.campaign_version` holds the engine's content address, and a live pointer holds
the same value. The contract's table now says so. The pack's own version stays on `pack_version`.
Rejected: **storing the pack's version string and mapping it to the digest at boot**, which keeps a
second key for the same epoch and lets two packs declaring one version collide.
Reversibility: costly once epochs are stored — a migration would rewrite every key and pointer.

### 2026-12-04 — Activation shares the engine's archive, and a submission keeps the pack's wire form

Context: the engine is composed over one content archive and resolves sessions through it. The
contract's `Activation` restored epochs into an archive it did not expose, and `PackSubmission`
carried only the parsed pack.
Chosen: `bootActivation` takes the engine's archive (making its own when omitted), and `Activation`
exposes it as `archive`, so a publish's epochs are playable by the engine that serves the next start.
`PackSubmission` carries `body`, the wire form the version row persists.
Rejected: **a second archive copied into the engine after each publish**, which opens a window where
the snapshot points at an epoch the engine cannot resolve. **Re-serialising the parsed pack for the
row**, which stores something the publisher never sent.
Reversibility: cheap — both are additions to internal interfaces.

### 2026-12-04 — A catalogue boot after startup leaves the service not ready instead of exiting

Context: invariant 145 fails the boot on an integrity failure, and the contract had the process not
start. A durable store unreachable at startup connects later, under the startup backoff (G2), so its
catalogue boots after the process is already serving probes.
Chosen: a boot at startup that fails integrity fails composition, as before (`CatalogueIntegrity`). A
later boot that fails integrity leaves the process live and not ready, naming the epoch, and does not
retry. A boot that cannot read the catalogue answers not ready, `catalogue_boot_failed`, and retries on
the reconnect interval; at startup it is `CatalogueUnavailable`.
Rejected: **exiting the process from the background connect**, which turns a data fault into a restart
loop that the orchestrator hides. **Retrying an integrity failure**, which no retry can fix.
Reversibility: cheap.

### 2026-12-03 — Owner ruling: the default limits are 25 live packs and 300 starts a month, and the owner is the operators-realm principal

Context: invariant 164 makes startup refuse without the default limits and the owner principal, and
every push to `main` redeploys game-api, so S1 cannot merge until both are in the deployed stack.
Chosen: `packs_live` defaults to 25 and `sessions_per_month` to 300. The owner is issuer
`https://id.subzerodev.com/realms/operators` with the owner's existing subject in that realm, the same
principal the Dashboard already pins. The subject lives in the stack's var-file, not in the
repository.
Rejected: **the other default values put to the owner**. **A subject committed to the repository**,
which publishes an identifier only the deployment needs.
Reversibility: cheap — each is one configuration value, and per-account overrides take precedence.

### 2026-12-03 — Catalogue refusals are distinct codes, and quota refusals name their limit in the code

Context: the brief requires that a publisher is told why a pack failed, and that a refusal at a limit
names the limit. The game surface's operation errors are a closed set the engine's contract maps
(G2 invariant 30), and G3 already answers one host refusal, `assertion_refused`, outside it.
Chosen: one code per refusal (`20-contract.md`, *Error semantics*). The two quota refusals are
`pack_limit_reached` and `session_limit_reached`. Start-gate refusals use the two-member envelope,
as `assertion_refused` does, and `session_limit_reached` carries `Retry-After` at the next UTC month.
Account-surface refusals add `errors`, `missing` or `limit`.
Rejected: **one `limit_reached` code with the kind in the body**, which widens the game surface's
envelope for one refusal. **Adding the codes to the engine's status mapping**, which changes a
vendored contract Platform does not own. **Answering a quota refusal `429`**, which the edge's abuse
limiter already uses for a different meaning.
Reversibility: cheap.

### 2026-12-03 — Account deletion leaves the catalogue, the ledger, reports and limits in place

Context: G3 invariant 120 deletes an account's sessions, saves and profiles. G4 adds rows an account
causes but other players depend on (packs, epochs, pointers), and rows that exist to count it (the
ledger).
Chosen: deletion touches no G4 table (invariant 163). A deleted account's live packs keep serving
until the owner takes them down, and its ledger rows keep counting this month's starts.
Rejected: **deleting the account's packs with it**, which would pull content out from under every
other player's game and bypass the take-down path that decision A governs. **Deleting its ledger
rows**, which would let deletion reset a month's quota.
Reversibility: cheap — nothing is deleted that a later choice could not still delete.

### 2026-12-03 — A taken-down dependency drops every pack that depends on it

Context: a pack's `dependsOn` names exact versions. A take-down of a dependency leaves its
dependents unresolvable as published.
Chosen: a pack whose closure includes a taken-down pack is in no resolution (invariant 137). Its
campaigns fall back or are withdrawn, under decision A.
Rejected: **refusing the take-down while dependents are live**, which lets any publisher shield a
pack by depending on it. **Taking the dependents down too**, which records a take-down the owner
never made.
Reversibility: cheap.

### 2026-12-03 — A take-down holds the pack id, and nothing in G4 lifts it

Context: the brief gives the owner take-down and nothing that reverses it. The import re-publishes
whatever the manifest lists.
Chosen: take-down marks the pack, not a version. A taken-down pack accepts no version by upload or
import (invariant 147). No lift route is built, and whether one should be is an open owner question.
Rejected: **taking down a version**, which the next version or the next import poll undoes.
**Building a lift route now**, which settles an owner question the brief left open.
Reversibility: cheap — a lift is one route and one column.

### 2026-12-03 — Owner routes answer any other principal as an unrouted path

Context: owner routes sit on the account surface beside member routes. A distinct refusal would tell
any member that owner routes exist and where.
Chosen: exact `(issuer, subject)` equality with the configured owner (invariant 157). Any other
principal receives the unrouted response.
Rejected: **`403` for non-owners**, which advertises the routes. **A role claim in the token**, which
puts authority in an issuer configuration that G3 deliberately keeps out of game-service.
Reversibility: cheap.

### 2026-12-03 — The single instance is enforced with a session-scoped advisory lock

Context: the owner ruled one game-service instance G4's deployment constraint. A deployment that
briefly overlaps two processes would otherwise run two activation lanes over one catalogue.
Chosen: boot takes a session-scoped Postgres advisory lock on a dedicated connection, with a bounded
retry. Losing it pauses every campaign until it is retaken and a reload succeeds (invariant 161).
Rejected: **documenting the constraint only**, which leaves the overlap to chance. **A lease row with
a heartbeat**, which adds a clock-dependent protocol where Postgres already offers the lock.
Reversibility: cheap.

### 2026-12-03 — Starts serialize per account on a transaction advisory lock, and the month is the database's

Context: the owner required the quota check and the session's first write to be atomic. Two starts
for one account must not both pass a check at the limit, and the month boundary must not depend on
which process clock read it.
Chosen: the start transaction takes `pg_advisory_xact_lock` on a hash of the owner. The month is the
UTC month of the database clock in that transaction (invariant 153).
Rejected: **`SERIALIZABLE` isolation**, which turns contention into retries the gate would have to
own. **A row lock on a per-account counter**, which is the counter column rejected below. **The
process clock**, which differs across a restart and from the row's `started_at`.
Reversibility: cheap.

### 2026-12-03 — An idempotency key is optional, and only on HTTP

Context: a retried start must not count twice (brief, Assumptions). Existing clients of
`create-session`, the MCP surface among them, send no key.
Chosen: an optional `Idempotency-Key` header on HTTP `create-session`, unique per owner in the
ledger. A known key replays. With another campaign it is refused `idempotency_key_reused`. MCP gains
no argument, and an MCP start counts per call.
Rejected: **a required key**, which breaks every existing client. **An MCP tool argument**, which
widens the MCP tool table G3 invariant 118 holds. **Deduplicating by time window**, which counts a
real second game as a retry.
Reversibility: cheap.

### 2026-12-03 — The quota check runs in the session adapter's first write, and its reason rides on a start guard

Context: the engine maps any throw from a session write to `storage_failure`. The first write is the
only point where the check and the session row can share a transaction (design, fact 4).
Chosen: the start gate passes a `StartGuard` to `persistence(owner, guard)`. The adapter's insert at
revision 0 checks, inserts the session and the ledger row, or records the refusal on the guard and
throws. The gate answers from the guard.
Rejected: **a check before `createSession`**, which is not atomic. **Widening the engine's
`SessionStore` port**, which changes a contract Platform does not own. **Parsing the thrown error**,
which makes the refusal depend on the engine's message text.
Reversibility: cheap.

### 2026-12-03 — Candidates are validated in a scratch archive restored from the live one

Context: the engine validates a publish against the epochs its archive holds, including string
collisions with history. The live archive never evicts and names one form per key forever (design,
facts 1 and 5).
Chosen: each change restores a scratch archive from the live archive's held epochs, publishes the
candidate there, commits, and only then restores the new epochs into the live archive.
Rejected: **publishing into the live archive before commit**, which leaves an uncommitted epoch
holding its key after a failed commit. **Validating without history**, which misses collisions the
live archive would then refuse.
Reversibility: cheap.

### 2026-12-03 — The built-in campaigns are the provider of last resort

Context: `world-graph-mvp` must keep playing after G4 ships (brief, Definition of done), and a
take-down needs somewhere to fall back to.
Chosen: the built-in registry is the archive's initial registry. It has no pack row, counts against
no limit, cannot be taken down, and provides wherever no live pack does (invariant 146).
Rejected: **importing the built-in as an owner pack**, which makes it subject to take-down and
limits. **Withdrawing a campaign when its last override is taken down**, which would withdraw
`world-graph-mvp`.
Reversibility: cheap.

### 2026-12-03 — Pack ids belong to their first publisher, version rows are immutable, and one sequence orders every change

Context: members publish packs that may override any campaign. Without an owner per id, one member
could publish a new version of another's pack. The owner ruled that versions are immutable and that a
persisted order decides which override wins.
Chosen: a pack id belongs to the account that first published it (invariant 134). Version rows are
never updated. Live state is held on the pack. One Postgres sequence numbers every publish and
take-down (invariant 136). The live-pack count is computed, never stored (invariant 148).
Rejected: **ids shared across accounts**, which lets anyone supersede anyone's pack. **A
`live` flag on each version**, which updates a row the owner ruled immutable. **Ordering by
timestamp**, which ties. **A counter column for live packs**, a second source of truth.
Reversibility: expensive once members have published — ids and versions are what saved epochs name.

### 2026-12-03 — Owner ruling: one game-service instance is G4's deployment constraint

Context: activation, the snapshot and the import schedule are process state. A second instance
would need cross-instance coordination for each.
Chosen: one instance, stated as G4's deployment constraint and enforced (entry above).
Rejected: **building cross-instance coordination**, which nothing at an invitation-only population
asks for.
Reversibility: expensive — lifting it needs a coordination design.

### 2026-12-03 — Owner ruling: Minimal, in game-service, with an atomic start and safe activation after commit

Context: `/design` offered three approaches: Minimal in game-service, a separate .NET catalogue and
metering service, and an event-sourced catalogue.
Chosen: Minimal, with two changes. **The start is atomic in the session adapter**: the quota check,
the first write and the ledger row in one transaction. **Activation is safe after commit**: a pointer
is exposed only once its epoch is held, and a failure after commit pauses the touched campaigns until
a reload.
Rejected: **the .NET service**, two deployables and a reservation protocol for an atomic check across
databases. **The event-sourced catalogue**, a rebuilt projection that a bug rewrites, with the same
locked read still needed.
Reversibility: expensive — the catalogue's home is the shape of every slice.

### 2026-12-03 — Owner ruling: the five premises the design proceeds on

Context: `/design` put five premises to the owner before choosing an approach.
Chosen:
- **P1.** Pack versions are immutable. A persisted publish order makes the latest override win
  deterministically. Each campaign resolves separately from its base, overrides, attachments and
  their dependencies.
- **P2.** Platform owns the live pointer, and the engine archive holds history. Pointers and epochs
  commit together in Postgres and are restored before game traffic is served.
- **P3.** Successful new games are counted from an append-only ledger per playing account per UTC
  month. Loading and branching consume no quota. The live-pack count comes from pack records.
- **P4.** The edge pins the operators issuer with a game-service audience, and game-service compares
  the principal with the configured owner exactly.
- **P5.** The import runs on a schedule in game-service and imports the published Adventures
  manifest with the content it references. A take-down holds against the import.
Rejected: **a pointer held in the engine archive**, which does not survive a restart (design, fact 1).
**Counting from session rows**, which a deletion or expiry would undercount. **The import as an
external job pushing uploads**, which needs a credential and a second deployable.
Reversibility: expensive — each premise is load-bearing in the contract.

### 2026-12-03 — Owner ruling (decision A): a take-down goes through whether or not a fallback exists

Context: taking down the only provider of a campaign leaves nothing for new games to start on.
Chosen: the take-down commits. New games start on the fallback, or are refused `campaign_withdrawn`
if there is none. Games in progress and saves keep their archived content and follow the engine's
safe adoption.
Rejected: **refusing the take-down when no fallback exists**, which lets a pack's sole provision of a
campaign shield it from abuse handling. **Ending games in progress**, which breaks the brief's rule
that a game stays on content it started with when moving is unsafe.
Reversibility: cheap.

### 2026-12-12 — G4's set archives to `design/g4/`; each inbound citation is repointed to the set that holds it

Context: G4 is complete (S1–S13 shipped), and the owner has started G5's brief. The 2026-08-21
convention (`../g2/90-decisions.md`) archives a completed set on completion, and the 2026-11-01 entry
(`../d5/90-decisions.md`) keeps the five root `unit/document/*` units as role slots. The 2026-12-03
entry (`../g3/90-decisions.md`) did the same for G3. Repointing checked each explicit
`design/<doc>.md` citation outside the archived sets against the heading, slice or invariant it
names. Every one in `workloads/game-service/`, `deploy/` and the Identity project file names G4:
slices S1–S11, invariants 134 onward, or a 2026-12-03/04/10 entry in this log. The only citations of
earlier sets' content are the frozen release snapshots under `workloads/game-service/tests/fixtures/`,
which name G2's documents and stay as written. No `design/state/` decision record names a G4
document, so no `StatedIn` changes.
Chosen: the five documents move to `design/g4/`, links re-based for the extra depth, and the root
returns to stage 0. Five units `unit/document/g4-*` are anchored at the moved files; the root slots
name G4's as their last occupant. Each explicit inbound citation is repointed to the archived set that
actually holds what it cites, here `design/g4/`, found by searching the sets for the cited heading,
slice or invariant rather than assuming. The roadmap's `lastArchivedLedger` becomes
`design/g4/30-slices.md`. Left as written: bare-filename citations; the role-slot paths in
`AGENTS.md`, `agent.md`, `build/`, `tools/`, `.claude/`, the site's reading of the active slot and the
design-state units; `design/redteam/`, which records its target as it was reviewed; and the frozen
release snapshots under `workloads/game-service/tests/fixtures/`, which must stay byte-for-byte what
shipped.
Rejected: **repointing every citation to one set without checking it**, the mechanical reading of the
convention; it would turn any stale earlier-set citation into a wrong G4 one that looks current.
**Leaving the citations at the root**, which would point them at G5's documents once its design and
contract land.
Reversibility: cheap. Moving the files back and reversing the repointing restores the layout; the
`g4-` units are additive.
