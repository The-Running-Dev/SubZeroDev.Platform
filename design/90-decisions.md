# Decision log

Append-only. Newest at the top. The rejected alternatives are the point — without them, every future session relitigates the same choice.

Once the entries pass 64 KiB, `node tools/decisions.ts --rotate` moves the oldest word for word into `design/decisions/` and lists every entry in an `## Index` here; `--show "<words>"` prints an archived one.

### 2026-12-27 — The chat server's login proxy signs its owner in through an operators client of its own, `chat`
Context: the chat server at `https://chat.subzerodev.com` is Chatwoot's free edition, which cannot sign in
through OpenID Connect. The owner chose a login proxy in front of its agent pages, against this provider, in
place of Cloudflare Access.
Chosen: `chat`, the same as `licensing` (2026-12-18) in every setting, with the fixed redirect
`https://chat.subzerodev.com/oauth2/callback`. An admin session file,
`deploy/identity-provider/chat-client-session.json`, configures the operators realm and saves the secret
Keycloak generates outside every repository.
Rejected: **an `email` scope on the client**, so the proxy could admit by address: no operators token carries
one, and the subject identifies the owner. **Reusing `workflows` or `licensing`**: one secret would open two
unrelated servers.
Reversibility: cheap. The client is one definition entry.

### 2026-12-26 — The workflows server signs its owner in through an operators client of its own, `workflows`
Context: SubZeroDev.Workflows moves to the VPS as `https://workflows.subzerodev.com`. Its site is public;
everything under `/console`, which is n8n, asks for a sign-in on the operators realm first. The server is a
confidential web client and needs only the owner's subject and issuer.
Chosen: `workflows`, the same as `licensing` (2026-12-18) in every setting, with the fixed redirect
`https://workflows.subzerodev.com/sign-in/callback`. An admin session file,
`deploy/identity-provider/workflows-client-session.json`, configures the operators realm and saves the
secret Keycloak generates outside every repository.
Rejected: **reusing `n8n`** (2026-12-23), a service account with no redirect that reads the Dashboard;
signing people in with it would join two unrelated rights in one secret. **Reusing `licensing` or
`dashboard`**, for the reason `licensing` gave.
Reversibility: cheap. The client is one definition entry.

### 2026-12-25 — The public npm scope is `@subzerodevelopment`
Context: [ADR-003](../docs/docs/adr/ADR-003-package-scopes-and-registries.md), amended. The name
`subzerodev` is another account's on npm.
Chosen (Owner): `@subzerodevelopment`. The contract package's public name becomes
`@subzerodevelopment/service-contract`, superseding the name in the 2026-08-09 entry
(`design/g1/90-decisions.md`). The vendored tarball keeps its old name until
`SubZeroDev.ServiceContract` renames it.
Rejected: leaving npm unsettled, which keeps a name that cannot be published under.
Reversibility: cheap until the first publish

### 2026-12-25 — The owner can restore a pack they took down
Context: G4 left open whether a take-down can be lifted, so a mistaken one could not be corrected.
Chosen (Owner): the owner restores the pack as it was. S14 builds it.
Rejected: keeping a take-down final; unlocking the id only for a corrected new version.
Reversibility: cheap

### 2026-12-25 — The signed-in live check of G5 is left for later, as L1
Context: S13's signed-in checks need two authorized test member accounts.
Chosen (Owner): they are not run now. They are L1, under a `## Later:` heading, and S13 is shipped
on what was checked: the live revision and readiness, the unauthenticated refusal, and the documents.
Rejected: a `queued` status, which the ledger allows only beside an `in progress` slice.
Reversibility: cheap

### 2026-12-25 — S12: a taken-down pack stays reportable by its audience
Context: invariant 187 allows a report only of an eligible pack, eligibility (167) needs the pack
live, and G4 S10.1 lets a taken-down pack be reported.
Chosen: a taken-down pack is reportable by the accounts in its audience; any other pack needs the
reporter to be eligible for it.
Rejected: refusing every report of a taken-down pack, which drops G4 behaviour no G5 slice removes.
Reversibility: cheap

### 2026-12-25 — S9: a shared audience is listed with its codes sorted
Context: the store keeps a pack's audience as accounts, not in the order the codes were supplied.
Chosen: `GET /account/packs` answers the exact codes, in sorted order. A label body that is not
`DeprecationBody`, or whose note holds a NUL, answers `request_malformed`, after the `unknown_pack`
and `unknown_version` checks.
Rejected: storing the supplied order.
Reversibility: cheap

### 2026-12-25 — S8: `resetsAt` on the usage read comes from the process clock
Context: the contract's `startsThisMonth` answers a count only. The gate takes both the month and the
reset instant from the database clock.
Chosen: the count uses the database clock's month, as the gate does, and `resetsAt` is computed from
the process clock. The two differ only while the clocks disagree across a month boundary.
Rejected: widening `startsThisMonth` to answer the reset instant.
Reversibility: cheap

### 2026-12-25 — S7: a version published while pinned is validated when it becomes current
Context: the contract validates a pin and an unpin as a publish, and does not say whether a version
published under a pin, which resolves nothing yet, is validated too.
Chosen: it is stored with the publish's structural and dependency checks only, and the engine sees it
at the unpin or the pin that makes it current, which refuses it then. A `PinBody` that is not
`{ version }` answers `pack_malformed`.
Rejected: resolving the catalogue a second time, without the pin, on every publish.
Reversibility: cheap

### 2026-12-25 — S5: a class is disclosable when the publisher sees every restricted pack in it
Context: a `visibility_conflict` may name recipients and engine errors only for a class whose details
the publisher may see, and the contract does not say which those are.
Chosen: a class holding no restricted pack the publisher cannot see. The base is always one. Every
other invalid class adds to `hiddenCount` and nothing else. A change to a taken-down pack answers
`pack_taken_down`.
Rejected: only the publisher's own class — the publisher is in every audience of their pack, so no
excluded class is ever theirs and a conflict could never say anything.
Reversibility: cheap

### 2026-12-25 — S4: a failure in the base alone stays `pack_invalid`
Context: the contract answers `resolution_invalid` for a resolution invalid for some class, and G4's
publish answers `pack_invalid`.
Chosen: invalid for the base answers `pack_invalid` as G4 did; invalid for any other class answers
`resolution_invalid`. A dependency counts as visible only with its whole closure, so a refusal names
the ref the publisher wrote and never one behind it. A list is held by campaign id and resolution id.
Rejected: `resolution_invalid` for every invalid resolution — it changes `POST /account/packs`, whose
reply G5 keeps.
Reversibility: cheap

### 2026-12-24 — S3: the first publish receipt is a column on `pack_version`
Context: invariant 197 has a replay answer the original safe receipt, and the contract's schema table
names no place to keep it.
Chosen: a nullable `receipt` column on `pack_version`, written in the publish's own transaction and
added by its own migration. A version published before it has none and replays as G4 did.
Rejected: deriving the receipt again at replay — after an audience change it could name campaigns the
publisher was not entitled to see. Editing S2's migration — a landed migration is not rewritten.
Reversibility: cheap to stop reading; the column stays once the migration has run

### 2026-12-24 — S2: an existing pack's visibility row carries its first publish's change sequence
Context: the visibility migration inserts one `public` row per stored pack, each needing a `change_seq`,
and no catalogue change records that insert.
Chosen: the pack's lowest publish sequence. Boot requires a visibility row for every pack, so S1's
image cannot publish a new pack after this migration and then be upgraded again without one.
Rejected: a new catalogue change for the backfill — the migration would have to invent an actor.
Defaulting a missing row to `public` at boot — the contract makes it an integrity failure.
Reversibility: cheap for the sequence; the rows stay once the migration has run

### 2026-12-24 — S1: `list-campaigns` is told apart at composition, and a snapshot answers `pointedFor`
Context: the design left open whether composition can tell `list-campaigns` from other operations
(*Open questions* 3), and the contract's `CatalogueSnapshot` carries no way for `channelFor` to read
a viewer's pointed version.
Chosen: every operation reaches the session store by its own method, so composition serves
`listCampaigns` alone from the listed registry; no response filtering. `CatalogueSnapshot` gains
`pointedFor(viewer, campaignId)`, and `startGate` takes the request's snapshot as an optional last
argument, with the viewer being the `owner` it already receives.
Rejected: filtering the listing response — not needed. Deriving the offer from
`startableRegistry(viewer)` — it names a version for a built-in campaign with no pointer, so a running
session would be offered content G4 never offered it.
Reversibility: cheap

### 2026-12-23 — n8n reads the Dashboard as a service account of its own, `n8n`, in the operators realm

Context: the owner's n8n posts a daily GitHub digest from the morning brief the Dashboard stores, which it
reads through the Dashboard's read-only MCP endpoint. That job runs with nobody present, and an operator's
sign-in cannot serve it: the realm ends a session after 2 idle hours or 10 hours in total and has no
offline access, by design (D9).
Chosen (the owner, 2026-12-23): a confidential operators client, `n8n`, with a service account. It uses
client credentials only and takes a new 5-minute token on each run, so there is no session to keep and
every lifetime stays as it is. Its one optional scope is `dashboard:read`, so it and the assistants are the
only holders of the MCP audience, and it is the only operators client with a service account. The account
holds no role: an empty `serviceAccountRoles` now means none at all, which `configure` applies by removing
the realm's default roles, and `check` enforces. Keycloak generates the secret. The token's `sub` is the
account's own id, which the Dashboard is set to admit for MCP reads (its own change, in its own repository).
Rejected: **longer sessions or `offline_access` for an operator sign-in**, which weakens every operator's
session for one job and leaves a long-lived token carrying the owner's identity. **Reusing an assistant's
client**, which is public, needs the operator's passkey and consent, and would tie the job's revocation to
the assistant's. **Leaving the default roles on the account**, which are harmless in a token
(`fullScopeAllowed` is false) but are grants nobody chose.
Reversibility: cheap. Disable or delete the client to end the access at once. `configure` does not delete a
client whose entry is removed from `realm/operators.json`, so removing it takes both steps.

### 2026-12-20 — The members realm sends its enrolment email in its own theme, carried by a built Keycloak image

Context: the first invitation the invitation service sent reached the owner as Keycloak's stock
execute-actions email: "Your administrator has just requested that you update your Members account by
performing the following action(s): requiredAction.webauthn-register-passwordless, Generate Recovery
Codes", a plain "Link to account update" and "This link will expire within 1 day". The base email
theme has no label for the passkey action, so its key reached the reader, and nothing told the member
their username, which they type at every sign-in. The owner asked for an email that welcomes a person
and reads plainly (2026-12-20, in the Adventures project).
Chosen: an email theme, `workloads/identity-provider/themes/subzerodev`, parented on `base`, with a
branded HTML layout, an HTML and a plain-text `executeActions.ftl`, and every word in
`messages_en.properties`; `emailTheme` in `realm/members.json` selects it. The steps follow the link's
required actions, each with a plain title and one sentence, so an action added later still gets its
label. One template serves invitations and resets, because the template is given nothing that tells
them apart, so a reset has one line of its own. Keycloak gets the theme through
`keycloak.Dockerfile` (the pinned stock image plus the theme), published as
`platform-identity-keycloak`; the local compose file builds the same file, so the tests read the real
email. English only: the realm is not internationalised, and turning that on touches the username-only
user profile, which is a decision of its own. The operators realm keeps the stock email.
The brand the email welcomes the member to (and its subject) is a realm message override, `localization`
in `realm/members.json`, from `IDP_EMAIL_BRAND`: the deployment says "SubZeroDev Adventures", and the
theme itself says "SubZeroDev" when nothing overrides it, since Platform depends on no product. Step
titles, the button and headings are Title Case (owner, 2026-12-20).
Rejected: **naming Adventures in the theme**, which makes a Platform artefact name a product. **A
theme per brand**, for one string. **Overriding only the message bundle** (a label for the passkey action), which fixes the
raw key and nothing else the owner asked for. **A theme JAR in `providers/`**, which needs `kc.sh
build` and an optimised start for no gain over a directory. **Mounting the theme into the stock
image**, which a Portainer Git stack cannot do from the repository. **Writing the theme from an
environment variable at start**, as the proxy does with its configuration, which works for one file
and not for a tree of templates. **A Bulgarian bundle now**, which nothing would select until the
realm is internationalised.
Reversibility: cheap. Drop `emailTheme` from the realm and run `configure`; Keycloak falls back to its
stock email when the theme is absent, so the image can stay.

### 2026-12-20 — Member invitations go through an invitation service with its own service account

Context: Adventures shipped an invite-request queue whose approval was four manual steps, ending
with the owner running `invite` from this repository's CLI on their PC and typing its operation ID
back into Adventures. The owner found that far too complicated and decided (2026-12-20, in the
Adventures project) that Approve on Adventures' admin page should invite the member in one step,
through Platform, with Platform keeping durability, resend and expiry.
Chosen: `workloads/identity-provider/src/invite-service.ts`, the existing `invite`, `resume` and
`resend` operations behind a small HTTP API (start or continue, resend, status), run as its own
image in the identity-provider stack on a network the consumer joins and never published. It signs
in as a new members-realm client, `invite-service`, a service account holding `manage-users` and
`view-users` with its composites `query-users` and `query-groups` (Keycloak has no create-only role), which `configure` grants and `check` compares like
`identity-recorder`'s. Callers present one bearer secret (at least 32 characters, compared by hash),
which reaches invitations of the members realm only, and a daily cap (default 20) bounds what a
leaked secret can start. The caller names each invitation by its own request id, so a retry or a
double click continues one invitation and never sends a second email without an explicit resend.
The username is derived from the address's local part, with 2 to 99 added when taken (owner's choice,
2026-12-20), and is never stored: resuming an interrupted create matches the candidates against the
record's fingerprint. The service's journal is a volume in the stack. This narrows the 2026-12-03 one-
writer rule (`g3/90-decisions.md`, #430): the service is the one writer for member invitations; the
owner's CLI keeps `reset`, operator invitations and its own journal, and does not run `invite` for
members while the service is deployed. A lost create answer still stops for the owner, as before.
Rejected: **Adventures calling Keycloak's admin API itself** (owner, 2026-12-20), which puts a
user-management credential and Keycloak's failure semantics in a consumer. **Open self-registration**
(owner), which drops the review. **The master admin for the service**, which reaches every realm.
**A shared journal between the CLI and the service**, which is the several-writer coordination #430
rejected. **Asking the requester or the approver for a username**, which the owner passed over.
Reversibility: cheap. Stop the service and the CLI's `invite` works as before; the client is one
entry in `realm/members.json`.

### 2026-12-18 — The licensing server signs operators in through an operators client of its own, `licensing`

Context: the SubZeroDev licensing server (its own repository) now has an operator console and a global
tool that sign in through any OpenID server its owner configures on the server's `/settings` page.
SubZeroDev's own operators sign in at `https://id.subzerodev.com/realms/operators`, which has no client
for it. The server is a confidential web client: it holds a secret, and it needs only the operator's
subject and issuer.
Chosen: a fifth operators client, `licensing`, the same as `dashboard` in every setting that matters
(confidential, standard flow only, PKCE S256, no consent, no offline session, `fullScopeAllowed` false,
`basic` as its only scope), with no optional scopes, so no token it receives names the MCP or game
audience. Its redirect is the fixed `https://licensing.subzerodev.com/sign-in/callback`, like the
assistants' vendor callbacks: the server has one deployment and no local twin in this repository, so
there is no `${…}` placeholder and the owner sets no environment variable for it. Keycloak generates the
secret; it is never in the definition. The owner runs `configure`, reads the secret through the admin
API, and enters it on the server's `/settings` page.
Rejected: **reusing `dashboard`**, which would give the licensing server the Dashboard's secret and
redirect and make one revocation take down both. **A public client**, which holds no secret and so
leaves the code exchange unauthenticated against a server that can keep one. **A placeholder redirect
like `${DASHBOARD_REDIRECT}`**, which adds an environment setting to every `configure` run for a value
that never differs. **The members realm**, which holds players, not operators.
Reversibility: cheap. The client is one definition entry `configure` creates and removes; moving the
server to another address is a one-line edit of its redirect.

### 2026-12-17 — The first G5 boot migrates every existing pack to `public`
**Context:** G4 packs have no visibility (red-team F10). They must stay discoverable and playable for the same members, and saves must still resolve and replay.
**Chosen (Recommendation):** the migration inserts one `public` visibility row per existing pack and touches no pointer, epoch, session or ledger row. Every viewer is then in the base class.
**Rejected:** defaulting absent rows to `public` at read time (a missing row would hide a bug), and `private` (breaks every existing player).
**Reversibility:** one-way in practice once members change a visibility; the migration itself rewrites nothing.

### 2026-12-17 — The usage page reads the ledger by the gate's own month rule
**Context:** Red-team F11 flagged the in-memory ledger `count`, which has no month filter.
**Chosen (Recommendation):** a new `startsThisMonth` read over `session_start` rows with the UTC-month rule; the in-memory store gets the same filter. Live packs and limits are the gate's own reads.
**Rejected:** the all-time in-memory helper, and a counter table (a second source of truth for G4's metering feed).
**Reversibility:** easy; a read path only.

### 2026-12-17 — Visibility, named members and the owner's play
**Context:** The brief says named players are "named by account" and the owner sees every pack.
**Chosen (Recommendation):** named accounts are stored and compared as `OwnerKey` pairs. The owner's operator routes list every pack; the owner's own play follows the owner's own audience and is never widened. How a member learns another member's pair is an Owner question, not settled here.
**Rejected:** a handle or invitation scheme (undecided identity territory), and widening the owner's play (makes the owner's experience differ from a member's in the same position).
**Reversibility:** the pair is the stable key; a handle can be layered on later.

### 2026-12-17 — Deprecation is a label table, outside the lane
**Context:** Red-team F8 (not sustained). Invariant 133 forbids updating version rows; deprecation only labels.
**Chosen (Recommendation):** a `version_label` table. A label changes no resolution, pointer or eligibility, so it takes a change sequence but no lane slot or snapshot swap. A deprecated version stays startable, runnable and pinnable.
**Rejected:** a column on `pack_version` (violates 133), and a label that withdraws the version from new games (the brief forbids it).
**Reversibility:** easy.

### 2026-12-17 — An unlisted-only campaign is hidden but startable
**Context:** Red-team F9. A campaign whose only provider is an unlisted pack.
**Chosen (Owner ruling):** absent from both catalogue listings and from `list-campaigns`, and playable by anyone with its campaign id. The session layer is built per request on the listed registry for `list-campaigns` alone and on the startable registry for every other operation.
**Rejected:** visible in the listing (not unlisted), and unstartable (the brief says an unlisted pack reaches every player as a public one does).
**Reversibility:** moderate; it changes what clients can discover.

### 2026-12-17 — A narrowing that would break a member's game is refused
**Context:** Red-team F5. Revoking a pack can leave an excluded member with an engine-invalid fallback.
**Chosen (Owner ruling):** the change is refused `visibility_conflict`, naming the affected members and the conflict, and the previous visibility stays in force. A recomputation that withdraws a campaign is not a conflict. Detail about classes the requester is not in is a count only (Recommendation).
**Rejected:** committing and falling back silently, and committing then pausing.
**Reversibility:** easy to relax.

### 2026-12-17 — A pin never reorders precedence
**Context:** Red-team F7, a brief conflict. G4 orders providers by latest publish sequence.
**Chosen (Owner ruling):** a pack's precedence is its highest publish sequence, derived. Pin, unpin, rollback, visibility change and label never move it. Publishing while pinned takes a new precedence and leaves the pin as current.
**Rejected:** a pin that takes a new sequence (one member's pin would reorder competing providers across accounts).
**Reversibility:** moderate; it fixes cross-account behaviour.

### 2026-12-17 — Eager visible-set classes
**Context:** Share lists could multiply resolutions beyond the premises' bound (F3), and the owner is unavailable to the engine's channel (F1).
**Chosen (Owner ruling):** at each commit, resolve once per distinct class and validate each new ordered list once. Class pointers are persisted only where they differ from the base. Accounts named nowhere share the base class. The channel and registry are built per request from one snapshot and the authenticated viewer. The pause stays campaign-wide for every class, as in G4 (F6), and every request reads one snapshot at entry (F2).
**Rejected:** lazy resolution at a viewer's first request; per-request resolution with nothing stored; a pause scoped to a class; a per-viewer stored epoch for every account; finding the owner by session id in the channel; visibility on each version.
**Reversibility:** moderate; class pointers are derived from audience rows and can be dropped and rebuilt.

### 2026-12-23 — Member sharing uses stable local codes, not public identities
**Context:** The G5 model stores issuer/subject pairs but the original S3 member wire accepted them. G3/Keycloak enrollment and Adventures account contracts do not expose a stable public member handle; a login name can derive from email. Identity-provider configuration and enrollment are out of scope.
**Chosen (Owner ruling):** Keep exact tenant-scoped OwnerKey identity in the game service. A verified principal opts in to a persistent random 128-bit sharing code through the self route. Member wire visibility and permitted affected recipients use codes; no raw pair, directory or profile information is exposed. Known codes are addressing tokens, not credentials. The existing grant is changed by the visibility route. Preserve mappings through game/account deletion and retain original safe publish receipts. S2 includes the code prerequisite before S3; the numeric roadmap ledger stays intact.
**Rejected:** Raw issuer/subject on member HTTP; mutable or email-derived login handles; Keycloak public profiles or a separate directory; code-as-credential or rotating codes in G5. Each risks privacy, stable grants or unnecessary scope.
**Reversibility:** Additive mapping and member DTO boundary; durable pairs, classes, digests and replay stay unchanged. Rotation or author profiles need a later explicit contract.

### 2026-12-23 — Search titles only; public authorship is deferred
**Context:** Invariant 184 promised title and author search, but S10/S11 deferred authorship and neither the vendored Engine 0.19.6 ContentPack nor the verified principal provides public author attribution.
**Chosen (Owner ruling):** Amend invariant 184, listing DTOs and acceptance: title-only case-insensitive substring search over the viewer's eligible listing; pack title is pack id, campaign title is its titleKey resolved in the viewer's listed registry. Public authorship and author search are deferred beyond G5.
**Rejected:** Using publisher subject, username, email, display name or a fabricated Unknown author. A new authored/public profile system would require a distinct contract, consent, attribution and migration decisions.
**Reversibility:** Cheap; a later explicit attribution feature can be additive without changing ownership or replay.

### 2026-12-24 — A replay treats an enrolment email and an admin grant revocation as nothing to replay

Context: the fresh-host restore rehearsal (issue #429) could not reopen the realm. identity-restore
classed any admin action on a user it did not know as blocking, which included `execute-actions-email`
(every `invite`, `resend`, `reset` and invitation-service call) and `DELETE users/{id}/consents/{client}`
(every `reset`). One invitation after a backup would have held every restore of it.
Chosen: the email is an `info` finding. The grant revocation counts as a session event, like the member's
own `REVOKE_GRANT`: the session reset refuses every token issued before the restore.
Rejected: **replaying the revocation**, which adds an intent for a consent record no member client asks
for (`consentRequired` is false on all of them). **Letting the operator accept unknown actions**, which
turns a fail-closed check into a flag to pass.
Not settled here: a realm with a consent-asking client would get the consent record back, so that client
would not ask again. A link in an unused enrolment email still works after a restore until it expires.
Reversibility: cheap.

### 2026-12-24 — Before others enrol: a reset of everyone after an unrecorded stretch, and a rehearsal on the real setup

Context: issue #429. The fresh-host rehearsal used one Docker engine and a local record store, and showed
that a host lost suddenly leaves the recorder's last interval unread, about 70 s at the default settings.
Chosen (Owner ruling): when a
restore has a gap that cannot be closed, every member is reset and the realm then reopens; recent disables
and deletions are rechecked by the owner. Others enrol only after the recorder is live, the reset of
everyone is built, and a restore rehearsal passes against that database.
Rejected: **accepting the
unrecorded stretch**, which silently brings back what was removed in it. **Keeping the realm closed**,
which leaves no way back after a sudden loss. **Enrolling on the 2026-12-24 rehearsal**, or once the parts
are built but before the chosen database has been rehearsed against.
Also chosen (Owner ruling): the record database runs in a shared PostgreSQL on the VPS, with a copy of it
leaving the VPS every minute. This amends R1-a, which kept the record off Keycloak's server: the off-host
part is now that copy, and losing the VPS loses about the last 3 minutes of the record. It replaces the
same day's earlier choice of a managed PostgreSQL elsewhere, which would have lost about 70 s.
Rejected for the record: **a managed PostgreSQL elsewhere**, and **the VPS with no copy**, which loses the
record with the realm.
Not settled here: retention of the record and its copies. Nothing is built or deployed, and neither is the
reset of everyone.
Reversibility: cheap until members enrol.

### 2026-12-29 — The MCP contract bridge sits outside `src/` and carries a vendored assembly

Context: a provider written to the neutral MCP contract
([SubZeroDev.MCP](https://github.com/The-Running-Dev/SubZeroDev.MCP)) should run inside a Platform host
under Platform's authorization, entitlement and audit. Its contracts package is not on a registry.
Chosen: `bridges/SubZeroDev.Platform.Mcp.Bridge`, not packable, referenced by no Platform package. It
references `Platform.Mcp`, and `SubZeroDev.MCP.Contracts` as an assembly in `vendor/` built from a named
commit, with its hash and licence. The checks that are internal to the contract's server are copied.
`Platform.Mcp` gains optional fields and `IToolRefusalFormatter`, so that a caller reads the contract's
names and error codes.
Rejected: **a local package feed in `nuget.config`**, which changes restore for every project and leaves
an unreserved package id open to a public package of the same name. **A project under `src/`**, which
joins the published package set. **A reference to the contract's content or server packages**, which the
bridge does not need. **Waiting for publication**, which needs registry accounts.
A provider's write tools are supplied only when named. A tool requires a paid feature only when the
host says so. A producer, invoker or formatter name shared with another component stops startup,
because Platform would hand one component's tool to the other's code. A cancelled write that has not
finished is answered to Platform as failed, so that it is recorded; its outcome is not known.
Departs from ADR-006 rule 2 in that the bridge references a module, which is its whole purpose; no
Platform project references the bridge.
Reversibility: cheap for the bridge, delete the folder. Expensive for the `Platform.Mcp` additions once
published.

## Open
- Whether a take-down can be lifted (inherited from G4, unbuilt). Owner question.
- Where `list-campaigns` can be told apart from other operations at composition (design *Open questions* 3). Implementation check.


- Where a pack's title and author come from for search. Settled by reading the engine's pack format.

### 2026-12-24 — The reset of everyone is restore's to remove and the owner's to send

Context: the ruling above that every member is reset after a gap that cannot be closed.
Chosen: `restore --reset-everyone` removes every member's credentials while the realm is held, so it can
reopen with nothing from the gap able to sign in. The links go out through the existing owner `reset`, one
per member, as for D6. It acts only where the record has a gap, and not on a `read-source` gap, which is a
missing or wrong argument.
Rejected: **the restore sending the links**, which the 2026-11-27 ruling leaves to the owner. **Reopening
first and resetting member by member**, which leaves removed passkeys and codes usable until each reset.
Reversibility: cheap to change; a run of it is not, short of restoring the dump again.

### 2026-12-25 — The GitHub release is published only after its assets are verified

Context: the release step created a published release in one call, so a bad or partial upload was
public.
Chosen: create a draft, upload, compare each asset's size and SHA-256 with the local file, then
publish. A failure leaves the draft, and a tag that already has a release is refused.
Rejected: **deleting the draft on failure**, which destroys what there is to inspect. **Reusing or
overwriting an existing draft**, which publishes something this run did not create.
Reversibility: cheap.

### 2026-12-25 — The enrolment email links back to the site the account is for

Context: the invite-to-play pilot in the Adventures project found that the enrolment email sets up a
passkey and then leaves the member with no way back to the site that invited them.
Chosen: a realm message override, `homeUrl`, beside `brandName`, from `IDP_EMAIL_HOME_URL`, shown in
both parts with one line asking the member to choose Sign In in the browser they used before. The
theme's own value is empty, so a realm with no override shows no link.
Rejected: **the address in the theme**, which makes a Platform artefact name a product. **The client's
base URL**, which the execute-actions email is not given unless the link names a client. **A redirect
after enrolment**, which changes the action link's contract and still leaves the email without the
address for later.
Reversibility: cheap. Remove the override and run `configure`.

### 2026-12-27 — The Admin Console is reached over an SSH tunnel, for now

Context: adding one sign-in client took a pull request, a temporary admin session and a separate step to
store its secret, and the Admin Console was reachable by no route.
Chosen: publish Keycloak on the host's loopback address, set `--hostname-admin` and the `master` realm's
frontend URL to the tunnel's local address, and open it with one script. Clients added there are not in
the realm files. This is interim; #558 holds the wanted end state.
Rejected: **a permanent admin hostname behind an access gate**, which puts the console on the internet and
waits on the gate. **One command over the realm files**, which gives no console. **`--hostname-admin`
alone**, which was tried on Keycloak 26.8.1: the console still signs in at the public hostname.
Reversibility: cheap. Revert the compose change and clear the `master` realm's frontend URL.

### 2026-12-31 — Academy realm, Stage A: the interfaces it adds and what the plan left open

Context: [`academy-realm-plan.md`](academy-realm-plan.md) F1 to F4 add public interfaces that
`20-contract.md` does not hold (`configure --all-realms`, `INVITE_REALM`, `/readyz`,
`productionDefaults` and `strict` in a realm file), and left three details open.
Chosen: the interfaces as the plan words them. `ACADEMY_EMAIL_BRAND` also names the sign-in pages and
the passkey prompt, so no product is named in a realm file. `/readyz` reads the service account itself
and asks whether it may manage accounts, so a lost `manage-users` fails it; a lost `view-users` alone
does not, because `manage-users` includes viewing and nothing stops working, and `check` still names it.
The strict check also reports a group on a service account and a post-logout redirect on a client.
Added after review (F7 to F9): production values are checked for form as well as presence, the URL
rule covering every realm's redirects, home links and audiences; `check` asks for the same values, the
mail password apart; and a state directory names its owning Keycloak and realm in `owner.json`.
Rejected: **reading the roles from the token**, which the client's token does not carry. **A second
literal name for the sign-in pages**, which puts a product name in the repository.
Reversibility: cheap. Change the realm file or the service and run `configure`.

### 2027-01-02 — The academy realm sends its email from academy@

Context: [`academy-realm-plan.md`](academy-realm-plan.md) set the academy realm's sender to the existing
`no-reply@id-mail.subzerodev.com`. The owner chose `academy@id-mail.subzerodev.com` instead.
Chosen: the academy realm's setup and passkey emails come from `academy@`. The Resend key is unchanged:
it is restricted to the domain, not to one address.
Rejected: **`no-reply@`**, as `members` and `operators` use, which the plan had.
Reversibility: cheap. Change the session file and run `configure --realm academy`.
