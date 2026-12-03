# Decision log — G3 effort

Append-only. Newest at the top. The rejected alternatives are the point — without them, every future
session relitigates the same choice.

Completed efforts keep their logs with their design sets:
[`g2/90-decisions.md`](../g2/90-decisions.md), [`g1/90-decisions.md`](../g1/90-decisions.md),
[`d5/90-decisions.md`](../d5/90-decisions.md).

**This log is effort-local.** `AGENTS.md`, *Decision logging*, decides what belongs here and what
belongs in `docs/docs/adr/`.

## Open

The owner answered Open questions 1–9 on 2026-11-02 (entries below). The two left after them, the
live game-service hostname and the client registration that obtains its tokens, were answered on
2026-11-22 (the S14 entry). None remains open.

---

### 2026-11-03 — S5: A bearer scheme without a token, or beside a second `Authorization` value, is a rejected credential

Context: S5.3 says a malformed `Authorization` value is `401 CredentialRejected`, never `Anonymous`.
The first run of the new test against the real edge showed two forms answering otherwise.
`Authorization: Bearer` (with or without the trailing space) and a request with
two `Authorization` values, the first a valid bearer token, were not rejected. The first was read as no
credential and answered `CredentialRequired`. The second authenticated as the first value and ignored
the other, and game-service saw the request. The code, not the contract, was wrong.
Chosen: `ConfiguredBearerAuthenticationProvider` reads the header as nothing, a token, or malformed.
The bearer scheme with no token, the scheme in any case or followed by other whitespace than one space
(`bearer <token>`), and a bearer among several `Authorization` values, are malformed and answer
`CredentialRejected`. `JwtBearerAuthenticationProvider`, the sample's test-grade provider, is unchanged. A value for another scheme (`Basic`) is still no bearer credential and
defers, so a deployment that adds a provider for it is unaffected; with none, the edge answers
`CredentialRequired` and forwards nothing.
Rejected: **treating every non-bearer scheme as malformed**, which would stop a second provider from
ever claiming its own scheme. **Accepting the first of several values**, which makes the answer depend
on header order. **Fixing it in the edge**, which would give the edge a second reading of a header the
provider already owns.
Reversibility: cheap.

### 2026-11-03 — S5: The provider failure is injected at the provider boundary, and the issuer outage is a listener nothing may connect to

Context: S5.6 needs a failure mid-validation, and a real edge process offers no seam to cause one.
S5.9 says "with the test issuer stopped", but the test issuer is a key pair and has no process. Each
needs a stand-in whose limits are stated.
Chosen: S5.6 is a `TerminateModeTests.cs` test that wraps the registered provider and, while armed,
answers `ProviderFailed` for a request with an `Authorization` header. It proves the edge turns that
answer into `401 ProviderFailed` with a correlation, forwards nothing, and recovers on the next request.
It returns the failure and does not throw inside the JWT handler, because the chain has no catch. The
mapping from a library fault to `ProviderFailed` is proved by `S20_7_A_library_fault_is_a_provider_failure`.
S5.9 points the edge's token issuer at a loopback listener that counts connections, shows valid tokens
succeed with a count of zero, then closes the listener and shows they still succeed. The claim that the
edge opens no connection except to game-service is carried by the `game-service-isolation` job, which
now runs `s5-credentials.test.ts` beside `s3-edge.test.ts` and fails on any non-loopback packet.
S5.7 runs an edge with `ClockTolerance` 00:00:00 and a ten-second token, so the `exp` boundary is
crossed in about twelve seconds, long enough that a loaded CI runner cannot land the earlier calls after it without moving a clock.
Rejected: **a sidecar issuer process**, which would add a server the edge is meant never to ask.
**Throwing inside the handler**, which no code path catches. **Moving the clock**, which would test the
harness and not the edge.
Reversibility: cheap.

### 2026-11-03 — S4: The cross-principal matrix is derived from the contract, and a profile row is seeded on the durable half only

Context: S4.1 requires the matrix to fail if a contract operation carrying `sessionId`, `saveId` or
`profileId` is absent from it, and S4.2 requires A's rows read back with SQL. Thirteen operations
carry an id field; `list-campaigns`, `list-saves`, `create-session` and `delete-save` carry
`profileId`, and a never-minted profile does not refuse (it answers as an empty one), so for those
"the response a never-minted id produces" is the comparison and not a 404. The in-memory store has
no SQL to read, and gameplay this short earns no achievement, so no public operation writes A a
profile row there.
Chosen: the test reads the request schemas out of the vendored contract (resolving the one `$ref`
`create-session` uses) and fails on any id-carrying operation without a matrix row; a second test
drops each row in turn and shows the check names it. B's request on A's ids and on never-minted ids
are compared whole, with the generated `sessionId` and `gameId` of a successful `create-session`
replaced. After each request, A's rows in all four owned tables are compared as the database
serialises them. A's profile row is written through A's own port on the durable half, as S2.5 does;
the in-memory half compares with A having no profile row, and S4.4's per-owner in-memory profile
store covers the profile port there. A mutation that drops the owner predicate from the save read
fails `load-game` and `delete-save` on both surfaces; one that drops the owner from the save lifecycle
probe fails the expired-row test (invariant 115). The matrix cannot see a leak in the profile read or
in the delete statement's own predicate: the profile operations answer the same for an empty and a
foreign profile, and the save read refuses before a delete runs. Those two are proved at the port by
S4.4, which fails when either is removed.
Rejected: **a hand-written list of operations**, which is the omission S4.1 exists to catch;
**mocking a profile row into the in-memory store through composition internals**, which would test
the mock; **comparing only status and code**, which would pass a body that echoes A's data.
Reversibility: cheap.

### 2026-11-03 — S4: The conformance suite runs under two owners, with a per-owner in-memory target and a leak probe after each step

Context: invariant 122 and the `ConformanceTarget` amendment in `20-contract.md` require every G2
assertion under owner A and owner B on both targets, and that each port method sees nothing of the
other owner's rows. The shipped target still had the G2 shape (`persistence`, `profiles`, an ownerless
`seedCorruptProfile`). S4.4 says "seven port methods"; the ports have eight, counting
`saves.listByProfile`.
Chosen: `ConformanceTarget` takes the amended shape (`storage: OwnerScopedStorage`, seeds take an
owner). `runPortConformance` runs each existing step once per owner against a view bound to that
owner, so the G2 assertions are unchanged, then probes from the other owner: reads of the ids the
step touched see nothing, a foreign `saves.delete` (matching and mismatched `savedAt`) removes
nothing, and a foreign `profiles.save` changes nothing the owner loads. The in-memory target keeps
one state per owner. The durable write-failure seam keys on the owner columns. Eight leaking
in-memory mutants, one per method including `listByProfile`, each fail the suite with
`MethodDiverged`. The probe covers all eight methods; the slice's "seven" is read as "every".
Rejected: **running the suite under one owner and a separate isolation test**, which leaves the G2
assertions unproven under B; **a mutant for only the methods S4.4 names**, which would leave
`listByProfile` unproven; **editing the slice text to say eight**, which is the design's to correct
and changes no behaviour.
Reversibility: cheap.

### 2026-11-03 — S3 review: Terminate mode's pinned-keys rule is the edge's own startup guard

Context: invariant 125 says the edge validates bearer tokens only against pinned keys and startup
refuses a discovery address. The edge composes Platform Identity, which accepts `Discovery` for hosts
that want it and fetches the issuer's key set while the host starts. So the rule was documented and not
enforced: a Terminate edge configured with a discovery provider and no `SigningKeys` connected to the
issuer, then started. The independent review of PR #370 found it.
Chosen: the edge checks the raw `Platform:Identity:Bearer` section in Terminate mode before it registers
Identity, so the refusal precedes any discovery or issuer connection. It refuses a provider that sets
`Discovery` (even beside `SigningKeys`) or sets no `SigningKeys`, and names the full key. Identity keeps
discovery for every other host. A host with no provider stays the composition profile's to refuse.
Proved against the real edge process with a listener standing in for the issuer: the four refused
configurations make zero connections to it, and a control shows the listener counts a connection that is
made. The in-process tests cannot show this, because a test host flattens settings before startup.
Rejected: **removing discovery from Identity**, which other hosts use; **checking after registration**,
which comes after the connection the check exists to prevent; **trusting Identity's key validation**,
which runs on keys that are present, not on whether they were meant to be fetched.
Reversibility: cheap.

### 2026-11-03 — S3 review: S3.8 is measured in a job of its own, and a startup test that raced was moved

Context: S3.8 claimed the composition ran with no network beyond its own processes, and CI rejected two
outbound TCP ports for a job that also ran other suites; the test accepted a token of an unresolvable
issuer. Nothing counted a connection attempt, so a swallowed one was invisible.
Chosen: the `game-service-isolation` job runs `s3-edge.test.ts` as a dedicated user whose every
non-loopback packet, over IPv4 and IPv6, and every DNS query is rejected and counted, with dependencies
installed first. A negative control shows each path rejects and counts; the run then fails on any counted
rejection, on a guard that saw no loopback traffic from the suite, and on any skipped test. The guard is
removed on every exit path. The Local-host guard's mechanism is reused; its proof stays the Local sample's.
Also: `A_mode_under_a_profile_that_cannot_hold_it_fails_startup` failed intermittently. Platform refuses a
profile in a hosted service's start, and when that start fails `WebApplicationFactory` can report the
host's disposal (`ObjectDisposedException: 'IServiceProvider'`) instead of the refusal: 126 of 300 starts
under CPU saturation, none idle. The refusals are asserted instead against the real edge process in S3.6,
by error code. No retry, weaker assertion or serial execution was added.
Rejected: **retrying the theory**, which hides a defect in what it reports; **asserting only that startup
throws**, which would pass on the disposal error; **keeping the in-process theory**, which can fail without
a defect in the edge.
Reversibility: cheap.

### 2026-11-03 — S3: A host that only authenticates declares `AuthenticatedTransport` ([ADR-010](../../docs/docs/adr/ADR-010-authenticated-transport-profile.md))

ADR-010 records the profile, what it admits and refuses, and why `Local` and `Operated` keep their meanings.

### 2026-11-03 — S3: Consumer modules are refused under the transport profile, and an auth failure is not audited

Context: the edge's Terminate mode needs Platform Identity's bearer provider, which `Local` refuses
(I-C3), and has no durable audit sink, which `Operated` requires (I-C2). Extends the profile of
[`d5/90-decisions.md`](../d5/90-decisions.md), 2026-08-24, and the 2026-09-03 entry that makes a consumer
declare the registrations its profile requires; it supersedes neither.
Chosen: the profile admits modules by an internal mark rather than refusing them by a list, so a module
added later is refused until it is examined. The module and durable-state check runs before any module
registers, so the refusal names the module, not a service that failed to activate. The edge's
authentication failure is `401 CredentialRejected` from the operation-scope middleware with a
correlation id and no audit write, because the profile has no trail to write it to. `Required` audit is
refused at the writer with a non-retryable error. The shipped `appsettings.json` stays `Local`, and
`GameEdge:CredentialMode` has no default.
Rejected: **a dummy provider or a sink claiming to be durable**, which register what does not do the
job; **disabling validation for the edge**; **letting `Operated` waive its audit requirement**;
**refusing modules by a list**, which admits every module nobody thought of; **a Required audit write
that falls through to the log sink**, which satisfies the class in name only.
Reversibility: cheap for the module mark and the check order. Expensive for the enum value, which is
fingerprinted and stored.

### 2026-11-03 — S2: Dispatch and both surfaces are built per request; the startup check and replay use fixed owners

Context: `forRequest(owner)` returns ports bound to one owner, but G2 built Dispatch and both
surfaces once at startup over a provider. The startup route and schema check and the in-process
replay run with no verified request.
Chosen: `serve` builds Dispatch and both surfaces for each verified request, from that request's
ports. The startup check builds them once for a reserved check owner and discards them. Replay runs
every step as one fixed replay owner.
Rejected: **one Dispatch over a provider argument** — the owner would have to travel beside the
arguments, which invariant 111 rules out. **Skipping the startup check** — it is what refuses a
route clash before binding.
Reversibility: cheap

### 2026-11-03 — S2: The sweep, the snapshot and the readiness check stay ownerless

Context: Invariant 112 puts an owner predicate on every statement a request runs. The retention
sweep, the replay snapshot and the readiness check run for the process, not for a request.
Chosen: those three keep their G2 statements, with no owner predicate. Each reads or deletes by
expiry or by schema and never answers a request.
Rejected: **sweeping per owner** — no list of owners exists to sweep by, and the sweep's
correctness does not depend on one.
Reversibility: cheap

### 2026-11-03 — S2: A write to an id another owner holds fails as an id collision

Context: Ids are minted by the engine and unique per table. An owner's write to an id another owner
holds cannot update that row, and the contract does not say what it answers.
Chosen: the write matches no row and fails with `IdCollision`. The other owner's row is unchanged.
Rejected: **silently inserting a second row** — the id is the primary key. **Answering as a
conflict** — that would tell the writer the id exists.
Reversibility: cheap

### 2026-11-03 — S2: The in-memory target keeps one map per table and one session layer per owner

Context: The in-memory configuration must be owner-scoped the same way as the durable one, and G1
kept one long-lived session layer for every caller.
Chosen: each entry is held beside its owner, never inside its record. Reads filter by owner. Each
owner gets one long-lived session layer and profile store, cached for the process with no bound.
Rejected: **a separate map per owner** — the snapshot would have to merge them back into one
ordering. **A fresh layer per request** — loses G1's in-memory session cache.
Reversibility: cheap

### 2026-11-03 — S2: The probe is one process-lived owner-taking object, bound per request by the decorator

Context: Invariant 69 keeps one lifecycle probe for the process, and invariant 116 has Dispatch
use a probe decorated for the request.
Chosen: composition holds one probe whose methods take the owner first. `ownershipDecorator` binds
it to the request's owner on each call, without copying or rebuilding it.
Rejected: **a probe built per request** — breaks invariant 69.
Reversibility: cheap

### 2026-11-03 — S2: Six tables are owner-scoped, not four

Context: The contract names `session`, `save`, `profile` and `profile_achievement`. G2 also keeps
`profile_terminal` and `profile_kind_data`, each keyed by profile.
Chosen: the migration adds owner columns to all six and re-keys all four profile tables by owner.
Rejected: **scoping only the four named** — a terminal or kind-data row would collide across owners
sharing a profile id.
Reversibility: costly

### 2026-11-03 — S2: A G2 instance's profile writes fail after the G3 migration

Context: The contract says rows a still-running G2 instance writes after the migration take the
reserved empty owner. G2 writes profiles with `on conflict (tenant_id, profile_id)`, and that is
no longer a unique key once profiles are keyed by owner.
Chosen: keep the owner-first profile key. A G2 profile write fails, and the G2 adapter reports
`profile_write_failed`, changing nothing. G2 session and save writes still take the reserved owner.
The mixed-version tests pin this.
Rejected: **keeping a `(tenant_id, profile_id)` unique index for G2** — two owners could then never
hold the same profile id.
Reversibility: costly

### 2026-11-03 — S2: The conformance target is bound to one fixed owner

Context: The conformance seam exposes one `SessionPersistence`, and the durable store now hands out
persistence per owner.
Chosen: the conformance target is the store's persistence for a fixed conformance owner.
Rejected: **an ownerless persistence for conformance** — that would be the one unscoped store path.
Reversibility: cheap

### 2026-11-03 — S2: `DurableStore` exposes its ports as one `storage` member

Context: G2's `DurableStore` exposed `persistenceForRequest()` and its profile store separately.
The contract's `OwnerScopedStorage` groups persistence, profiles and the probe.
Chosen: `DurableStore.storage` is that `OwnerScopedStorage`, replacing the separate members.
Rejected: **keeping the G2 members beside it** — two ways to reach the same rows, one ownerless.
Reversibility: cheap

### 2026-11-03 — S2: The account surface is left to S8

Context: The contract amendment's store members include account deletion and export, and S2 touches
the store.
Chosen: S2 adds no account member. S8 owns it.
Rejected: **adding the members now, unused** — S8's acceptance would then test code it did not ship.
Reversibility: cheap

### 2026-11-02 — S1: The gate writes `assertion_refused` itself, outside the vendored status mapping

Context: The contract's error table gives `assertion_refused` a `401`, but the vendored
service-contract 0.8.0 package has no row for it, and its status mapping has no fallback.
Chosen: the gate writes the `{ code, correlation }` envelope and the `401` directly, in the same
canonical encoding every wire error uses.
Rejected: **adding the row to the vendored package** — a service-contract release for a code no
operation returns. **Routing it through `wireError`** — fails loudly on the unmapped code.
Reversibility: cheap

### 2026-11-02 — S1: Verification keys are a directory of `<key id>.pem` files

Context: The contract fixes `HandoffSettings` but not how an operator supplies it.
Chosen: `GAME_SERVICE_HANDOFF_KEYS_DIR` names a directory with one P-256 public key per
`<key id>.pem` file. `GAME_SERVICE_HANDOFF_ISSUER` and `GAME_SERVICE_HANDOFF_AUDIENCE` are required.
`GAME_SERVICE_HANDOFF_CLOCK_TOLERANCE_SECONDS` defaults to 30 and
`GAME_SERVICE_HANDOFF_MAX_LIFETIME_SECONDS` to 60. Any unreadable or non-P-256 file refuses the whole
set.
Rejected: **one key in one variable** — no way to configure several key ids for rotation. **Skipping
a bad file** — a rotation that silently did not happen.
Reversibility: cheap

### 2026-11-02 — S1: A test signing proxy stands in for the edge's signer until S3

Context: S1.8 requires G2's edge-fronted replay to pass with assertions, but the edge signs nothing
until S3.
Chosen: the edge-fronted harness puts a test-only proxy between the edge and the workload. The proxy
drops any caller assertion and adds a test-key assertion bound to each forwarded request line.
Rejected: **skipping the edge-fronted proofs until S3** — S1.8 names them. **Letting the edge pass a
caller-supplied assertion through** — a pass-through S3 would have to remove.
Reversibility: cheap

### 2026-11-02 — S1: A wrong `typ` and an expiry at or before issue are `malformed`

Context: `HandoffRefusal` has no value for a token of another type or for `exp <= iat`.
Chosen: both are `malformed`. A token of another type is not a handoff assertion at all, and an
expiry at or before issue is not a lifetime of any length.
Rejected: **`unsupported_kind` for `typ`** — that value is about `pkind`. **`lifetime_exceeded` for
`exp <= iat`** — no limit was exceeded.
Reversibility: cheap

### 2026-11-02 — S1: The documented start generates a throwaway verification key

Context: Invariant 110 refuses to start without a key, and the README's and CI's documented start
commands had none. Nothing signs for the workload until S3.
Chosen: the documented start generates a P-256 key pair with `openssl`, keeps the public key and
discards the private one. Until S3 the documented workload answers only its probes.
Rejected: **a key committed to the repository** — a published private key is a bypass. **A
development off switch** — invariant 110.
Reversibility: cheap

### 2026-11-02 — Verifying Platform's bearer chain counts as adopting Platform's Identity

Context: Open question 9. The edge composes Identity's bearer authentication; game-service verifies
only the edge's handoff.
Chosen: yes, as the owner ruled. G3 adopts Identity through the edge's bearer chain and composes no
other Identity module.
Rejected: **composing Identity's account module as well** — re-keys owners when an account is created
(2026-11-01, owner key). **game-service validating bearer tokens itself** — a second authentication
stack (2026-11-01, handoff).
Reversibility: cheap

### 2026-11-02 — Abuse limits: 60 requests per 60 seconds per principal, else per address, in process

Context: Open question 8. The limiter's placement was decided on 2026-11-01; its values, key order
and topology were not.
Chosen: one edge instance per workload, limited in process, keyed by principal and otherwise by
client address, never before authentication. Shipped default 60 requests per 60 seconds. No shared
enforcement and no capacity commitment.
Rejected: **limiting before authentication as well** — counts refused credentials against an address
for no ownership benefit. **A shared limiter for several instances** — a stateful dependency for an
instance count nobody plans. **A stated capacity commitment** — nothing measures it yet.
Reversibility: cheap

### 2026-11-02 — game-service is deployed live, on the same VPS under its own hostname

Context: Open question 7. G3's CI evidence was decided on 2026-11-01; whether a live game-service is
also required was not.
Chosen: yes. game-service runs behind its own edge on the existing VPS, under its own hostname, and
signs players in through Adventures' OIDC issuer. The hostname is not yet chosen, nor is the client
registration that obtains its tokens.
Rejected: **CI evidence only** — leaves the terminate path unproven outside CI, with only
Adventures' pass-through live. **A separate host** — a second machine for one workload.
Reversibility: cheap

### 2026-11-02 — G2's offline steady state binds: the edge pins the issuer's keys and fetches nothing

Context: Open question 6. Background key-set refresh from a discovery document is an outbound
dependency in steady state.
Chosen: it binds. In terminate mode the edge uses Identity's `BearerSettings.SigningKeys`, and startup
refuses a discovery address (invariant 125). Rotation is an operator step: pin the new key before the
issuer signs with it. This supersedes the key-set readiness reporting in 2026-11-01, "Authentication
failures keep Platform's mapping"; `KeyMaterialUnavailable` cannot occur with pinned keys.
Rejected: **discovery with background refresh** — an outbound dependency on every edge. **Discovery
once at startup** — still a startup dependency on the issuer, and a stale set after rotation
anyway.
Reversibility: cheap — Identity accepts either key source.

### 2026-11-02 — Cutover: the edge sits behind the existing reverse proxy, and Platform deploys it

Context: Open question 5.
Chosen: the existing reverse proxy keeps TLS and public routing and routes Adventures' API host to
the edge, and the edge lists the proxy in `TrustedProxies`. Platform owns the edge's deployment. Existing
Adventures sign-ins continue, with no downtime. Rollback restores the proxy's direct route to
Adventures.
Rejected: **the edge in front of the proxy, terminating TLS** — moves certificates into the edge for
no G3 requirement. **Adventures owning the edge's deployment** — splits one component's release
across repositories. **Forcing every player to sign in again** — pass-through keeps the cookie, so
nothing requires it.
Reversibility: cheap — rollback is one proxy route.

### 2026-11-02 — All of Adventures' API moves behind the edge

Context: Open question 4. #340 names the signed-in routes that bypass the edge today.
Chosen: every Adventures API route is served through the edge, so no direct route remains after
cutover.
Rejected: **only #340's routes** — leaves a direct route beside the edge, the bypass the brief closes.
Reversibility: cheap

### 2026-11-02 — Pre-G3 rows are deleted at migration

Context: Open question 3. The design recommended leaving them unreachable under the reserved empty
owner.
Chosen: the G3 migration deletes every row of the four tables present when it runs (invariant 128).
The reserved empty owner remains, for rows a still-running G2 instance writes afterwards.
Rejected: **leaving them unreachable** — keeps data no player can reach or delete.
Reversibility: one-way — deleted rows are not recoverable.

### 2026-11-02 — Account deletion removes game-service's owned rows only, irreversibly

Context: Open question 2. Invariant 120 fixed the floor; everything beyond it was open.
Chosen: deletion removes game-service's owned rows in one transaction and nothing else: no Platform
account mapping, sign-in, credential, issuer account or Adventures data (invariant 126). It keeps no
copy. A write committed before deletion is deleted with the rest; a later write by a still-valid
credential starts a new, empty account (invariant 127).
Rejected: **also revoking sign-ins or credentials** — G3 holds neither, and bearer tokens are not
introspected. **A recovery window** — a retained copy of what the player asked to remove.
**Refusing writes after deletion** — needs a tombstone keyed by owner, which is itself retained
data.
Reversibility: cheap to change the rule; each deletion is one-way.

### 2026-11-02 — MCP tool calls are in G3's ownership scope

Context: Open question 1. G1 named MCP as bypassing the edge.
Chosen: in scope. MCP reaches game-service only through the edge, and each id-bearing tool is
refused a foreign id exactly as the matching HTTP operation is (invariant 129).
Rejected: **documenting MCP as unavailable in G3** — leaves "every operation carrying an id" short of
its own wording.
Reversibility: cheap

### 2026-11-02 — The contract declares the lifetime maximum, the store's owner scope and a test minter

Context: the slice plan found S1 and S2 needed signatures the contract left implicit.
Chosen: `HandoffSettings.maxLifetimeSeconds`, `IncomingRequestLine`, the Store's owner-scope
interfaces with `ownershipDecorator(storage, owner)`, the amended `ConformanceTarget`, and a
test-support `mintTestAssertion`, all amended in one change.
Rejected: **deriving the maximum from the edge's lifetime** — couples two deployments' settings
silently. **Leaving the minter to S1** — every harness would grow its own. **Amending slice by
slice** — the contract would disagree with itself between slices.
Reversibility: cheap

### 2026-11-02 — The brief's ownership wording: authority comes from the edge

Context: the brief said ownership is "checked at the edge"; the design checks it in game-service,
against a principal the edge vouches for.
Chosen: the owner's wording, "Ownership is enforced on every operation carrying an id, against a
principal only the edge can vouch for, and ids are unguessable."
Rejected: **keeping "checked at the edge"** — describes approach A, which the design gate rejected.
Reversibility: cheap

### 2026-11-01 — The process-lived lifecycle probe is wrapped per request, and the wrapped one is used

Context: G2 composes the probe once, process-lived (invariant 69), and in the per-request
composition discards the lifecycle member's result. Under ownership, an undecorated probe answers
`expired` for any caller's id — an existence oracle for foreign sessions.
Chosen: each request's composition passes the process-lived probe through the seam with the live
ports, and Dispatch uses the decorated result (invariant 116). The probe is not rebuilt. G2's
"discarded" prose is amended; invariants 69 and 74 hold.
Rejected: **rebuilding the probe per request** — breaks invariant 69 and its pool and schema
guarantees. **Leaving the probe undecorated and filtering its answer in Dispatch** — puts an owner
in Dispatch, which must never see a principal.
Reversibility: cheap

### 2026-11-01 — Invariant 41 is restated to admit key material and abuse-limit counters

Context: G1's invariant 41 forbids the edge any cache. Terminating credentials needs Identity's
cached key set, and abuse limits need counters.
Chosen: the edge's only process state is the key set and the limiter's counters, and neither changes
the bytes of any forwarded request or response. No per-session state, affinity or response cache.
Rejected: **keeping 41 verbatim and moving limits to the reverse proxy** — leaves the brief's abuse
limits outside anything CI can exercise. **Dropping 41** — loses the guarantee that forwarding never
mixes callers, which #340's cookie pass-through depends on.
Reversibility: cheap

### 2026-11-01 — The owner key is the principal id as established, and the game-service edge composes no account module

Context: with `IdentityAccountsModule` composed, a principal that later creates a Platform account
authenticates as `(platform.account, <id>)`, so every row keyed by its raw pair would become
unreachable.
Chosen: the owner key is `(issuer, subject)` exactly as the bearer chain establishes it; only kind
`Account` may own state; the game-service edge does not compose the account module in G3.
Rejected: **keying on the Platform account id** — requires explicit account creation before any
game operation, and pulls account lifecycle into G3 ahead of Open question 2. **Hashing or deriving
the key** — adds nothing the pair lacks and makes the store unreadable against the issuer.
Reversibility: expensive — changing the key later means re-keying every owned row.

### 2026-11-01 — G3's evidence composes the real edge, game-service, Postgres and a test issuer

Context: the brief's live proof is Adventures; the owner required that CI exercise the integration
rather than substitute mocked authentication.
Chosen: CI runs a test issuer serving a real discovery document and key set and signing real
tokens, behind the real edge, against the real game-service and Postgres (invariant 123).
Adventures' proofs run at a pinned revision pointed at the same issuer. A live game-service
deployment is Open question 7.
Rejected: **an injected principal or a stub authentication provider** — proves the decorator, not
the boundary. **A hosted identity provider in CI** — an external dependency and a secret in every
run, for no assurance the test issuer lacks.
Reversibility: cheap

### 2026-11-01 — game-service has no unauthenticated mode

Context: local runs and G2's harnesses would be simpler with the verifier off.
Chosen: no configuration disables the verifier, and game-service refuses to start without a
verification key (invariant 110). Harnesses and replay sign with a test key (invariant 124).
Rejected: **an environment switch** — a bypass with a configuration value in front of it, and the
first thing a misconfigured deployment would ship with. **Loopback-only exemption** — every process on the host
shares loopback, so it is a network position, not a credential.
Reversibility: cheap

### 2026-11-01 — Abuse limits are in-process at the edge, keyed by principal, else by address

Context: one VPS is the baseline; instance count and capacity are owner questions.
Chosen: an in-process limiter per edge instance, after authentication, keyed by principal or by
client address; `429` with `Retry-After`, never forwarded (invariant 121). Values are Open question
8. A second instance multiplies the effective limit; ownership is unaffected.
Rejected: **a shared limiter store** — a new stateful dependency for a capacity commitment nobody
has made. **Limits only at the reverse proxy** — untestable from a fresh clone and blind to the
principal.
Reversibility: cheap

### 2026-11-01 — Authentication failures keep Platform's mapping

Context: the brief asks that refusal be distinguished from infrastructure failure. Platform's
`AuthenticationError` maps every failure to unauthenticated, never a server error, and none is
retryable.
Chosen: keep `401` with distinct codes — `CredentialRejected` and the new `CredentialRequired` for
refusals, `KeyMaterialUnavailable` and `ProviderFailed` for infrastructure — with Identity's key-set
readiness check reporting degradation.
Rejected: **`503` for infrastructure failures** — overrides a Platform-wide contract for one
workload and changes every other host's behaviour. **One undifferentiated `401`** — fails the brief.
Reversibility: cheap

### 2026-11-01 — The account surface is two routes on game-service, outside the operation and tool tables

Context: the brief requires listing a principal's saves and deleting its account; §5 fixes the game
surface's width.
Chosen: `GET /account/saves` and `DELETE /account` on game-service behind the same verifier, reading
through the per-request decorated store, never through Dispatch or the engine (invariants 118–120).
The listing spans every profile and never carries engine state. Deletion's floor is one transaction
over the four owned tables; anything beyond is Open question 2.
Rejected: **new game operations** — widens the contract the engine owns. **A Platform .NET account
module reading the game store** — a second store consumer across the runtime boundary G2 keeps.
**Reusing `list-saves` per profile** — requires the caller to know every profile it ever named.
Reversibility: cheap

### 2026-11-01 — game-service's initial contract is bearer-only

Context: the owner asked why bearer is the right first contract without excluding browsers.
Chosen: game-service accepts only a bearer token at the edge. A bearer token is not ambient, so the
contract has no CSRF or CORS surface; terminate mode drops `Cookie` and `Origin` together and never
returns `Set-Cookie`.
Rejected: **a cookie session first** — no browser client exists, and it brings anti-forgery and CORS
into scope for no caller. Browsers remain addable later through the SignIn module's cookie; only the
edge's authentication step changes, not the handoff.
Reversibility: cheap

### 2026-11-01 — A foreign id is indistinguishable from an unknown one

Context: [`d5/90-decisions.md`](../d5/90-decisions.md) 2026-08-24 tells a caller who may not see a
resource that it does not exist. The Adventures POC answers foreign ids `403`.
Chosen: identical responses on every operation, both surfaces and the lifecycle probe, including for
a foreign expired session (invariant 115). It holds by construction: the owner predicate finds no
row.
Rejected: **`404` unknown, `403` foreign** — an existence oracle on every id. **A new wire code for
cross-principal refusal** — the engine's contract has none, and adding one reveals existence.
Reversibility: cheap

### 2026-11-01 — Ownership is host-owned owner columns enforced in the store, applied through the seam decorator

Context: the ports carry no owner and must not (G2 invariants 48, 49); `profileId` is caller-chosen;
§6.3 requires the store's paths be decorated.
Chosen: `owner_issuer` and `owner_subject` on all four tables, in every predicate and stamped on
every insert (invariant 112). Profiles are namespaced by owner. The store executes under an owner
scope; the decorator is the only module that maps a principal to one (invariant 111). Pre-G3 rows
take a reserved empty owner pending Open question 3.
Rejected: **a separate ownership ledger** — claim and write become two statements, leaving unowned
rows and orphan claims. **Binding `profileId` to a principal-derived key** — changes caller input and
needs a refusal the engine lacks. **Owner in the blob** — breaks invariant 49 and byte identity.
**A contract-aware edge checking ownership** — reverses
[`d5/90-decisions.md`](../d5/90-decisions.md) 2026-10-17, "the edge still reads no contract".
Reversibility: expensive — a schema migration and a key change on two tables.

### 2026-11-01 — The edge's credential handling is a mode per deployment: terminate or pass-through

Context: one edge deployment serves one workload. game-service needs Platform authentication;
Adventures authenticates with its own cookie session and needs guest sessions, sign-in and
cross-origin writes to keep working (#340).
Chosen: `Terminate` for game-service — consume the bearer, drop `Cookie` and `Origin`, mint the
handoff. `PassThrough` for Adventures — forward `Cookie` and `Origin` together, return every
`Set-Cookie` verbatim, forward CORS and preflight from the workload. Both modes strip hop-by-hop
headers, caller forwarding headers and any caller handoff header (invariants 97–104).
Rejected: **one policy for every workload** — either breaks Adventures' cookies or forwards cookies
to a workload that must never see them. **Edge-side cookie rewriting** — makes the edge hold a view
of each workload's session, contrary to invariant 41.
Reversibility: cheap

### 2026-11-01 — The edge hands the principal to game-service as a signed, request-bound assertion

Context: the owner chose this approach at the design gate. Shared proxy networks and alternate
ingress routes, including today's direct route, mean network position is not a credential.
Chosen: approach **B**. The edge mints a short-lived compact JWS (ES256) binding issuer, audience,
principal, kind, method, path and query, request id and expiry; game-service verifies it against
configured public keys by key id and refuses everything else with `401 assertion_refused`
(invariants 106–110). A compromised host or malicious operator is proposed out of scope.
Rejected: **A, an unsigned principal header** — the guarantee rests on network wiring CI cannot
prove, and one route defeats it silently. **C, pass-through with a new .NET resolver** — a new
process and a per-request cross-runtime dependency on every game operation. **game-service
validating bearer tokens itself** — a second authentication stack, which the brief rules out.
**Mutual TLS** — authenticates the edge, not the principal, and still needs a principal header.
Reversibility: expensive — every workload deployment and harness carries the verifier and its keys.

### 2026-11-03 — S6: The edge copies no caller header wholesale; one allow-list decides both directions, on both paths

Context: S6 asks each header row of the credential table to follow its mode. Before this slice the
forwarder sent the method, path, body, `Content-Type` and trace headers and nothing else, so the
table's pass-through rows (`Cookie`, `Origin`, `Set-Cookie`, `Access-Control-*`) did not exist, and a
list of headers to strip would have let any name not on it through.
Chosen: `HeaderPolicy` is the single owner. Inbound it is an allow-list: `Cookie`, `Origin`,
`Access-Control-Request-Method` and `-Headers` in pass-through only; `X-Forwarded-For`, `-Proto` and
`-Host` always, set by the edge. Outbound it keeps `Location`, `Cache-Control` and `Vary` in both modes
and `Set-Cookie` and `Access-Control-*` in pass-through only, every value, read unvalidated so a comma
in `Expires` cannot split or merge one. The buffered and streamed paths call the same two methods, so
invariant 104 holds by construction. A header the table does not name (`Authorization`, `Forwarded`,
hop-by-hop headers, `Proxy-Authorization`) is dropped without a rule of its own.
Rejected: **a deny-list of known-dangerous headers**, which fails open for the next header anyone
invents. **Copying the caller's headers and removing some**, which is the shape of the bug the table
exists to prevent. **Two policies, one per relay path**, which is how the paths would drift apart.
Reversibility: cheap.

### 2026-11-03 — S6: `TrustedProxies` is text validated at startup; a listed proxy's `X-Forwarded-*` replace the connection's per header; a terminate-mode preflight is anonymous

Context: S6.5 needs the edge to take a trusted proxy's `X-Forwarded-For` and to ignore everyone
else's. Three points the slice does not settle.
Chosen: `GameEdge:TrustedProxies` is a list of strings, because the configuration binder has no
`IPAddress` converter and would skip a malformed entry silently. Program parses each at startup and
names the full key (`'GameEdge:TrustedProxies:0' must be an IP address.`) before the host listens.
An IPv4-mapped IPv6 connection address matches its IPv4 entry. The default, empty, trusts nobody. When
the connecting address is listed, each of `X-Forwarded-For`, `-Proto` and `-Host` the proxy sent
replaces the edge's own value for that header; one it did not send falls back to the connection's.
`Forwarded` never passes, listed or not. Pass-through also forwards `Access-Control-Request-Method`
and `-Headers`: they carry no credential and the workload cannot answer a preflight without them.
Terminate mode drops the workload's `Access-Control-*` and answers no preflight itself, so an
anonymous preflight is `401 CredentialRequired` like any anonymous request. A browser client of
game-service is therefore a same-origin or native one until a decision says otherwise.
Rejected: **binding `TrustedProxies` as `IPAddress`**, which hides a typo. **Trusting the loopback
by default**, which makes a co-located attacker a proxy. **Parsing `Forwarded`**, a second header
format for one fact. **Having the edge answer the terminate-mode preflight**, which is the CORS
policy the design assigns to nobody.
Reversibility: cheap.

### 2026-11-03 — S7: Adventures is proved from a test-only project, at a pinned commit, against an HTTPS test issuer, with a recording proxy between the edge and the workload

Context: S7 runs a revision of another repository behind the real edge. Four points the slice leaves open.
Chosen: the proof is its own project, `workloads/adventures-proof`, not a test inside `game-service`,
because it shares nothing with that workload and its CI job must reach the network to clone and install
Adventures, which `game-service` and `game-service-isolation` must not. Adventures is pinned by commit
in `adventures-pin.json`; `npm run prepare-adventures` clones that commit and installs it, and the tests
refuse to start without the matching marker. Adventures runs from its own source with `tsx`, on a database
created and dropped per run in the PostgreSQL the `game-service` compose file provides. The test issuer
serves HTTPS with a per-run certificate that Adventures' process trusts through `NODE_EXTRA_CA_CERTS`,
because `openid-client` refuses an HTTP issuer; no HTTP exemption is introduced. A recording proxy sits
between edge and Adventures so that S7.3 can show the refusal was Adventures' own answer rather than infer
it from a status code. The edge's port is chosen before Adventures starts, because Adventures builds its
OIDC `redirect_uri` from the address a browser reaches it at.
Rejected: **a shared package for the process helpers**, which has one consumer today. **A plain-HTTP
issuer with the check disabled**, which proves a configuration Adventures does not run in. **Following the
tip of Adventures' default branch**, where a change there would fail this repository's build for a reason
nothing here changed. **Running the proof in `game-service-isolation`**, whose point is that nothing it
runs can reach out.
Reversibility: cheap.

### 2026-11-03 — S8: account deletion removes six tables, the routes sit outside the tables, and the in-memory store drops its cached layer

Context: S8 adds `GET /account/saves` and `DELETE /account`. Four points the slice and the contract leave open.
Chosen: deletion covers every table the owner migration puts an owner column on, which is six, not the
four the contract and S8.3 name: `profile_terminal` and `profile_kind_data` hold per-owner profile data
too, and leaving them would keep a deleted player's data. One transaction deletes children first
(`profile_achievement`, `profile_terminal`, `profile_kind_data`, `profile`, `save`, `session`) and rolls
back on any error. The two routes are answered in `lifecycle.ts` after the handoff is verified and before
the surfaces, so neither enters the operation table or the MCP table; any other verb on those paths is
`404 unknown_operation`. `204` is not an `HttpStatus`, so the account response has its own file-local
type rather than widening the type the game surface uses. The in-memory store keeps one engine layer per
owner with a live-session cache, so a successful `deleteAll` also drops that layer; without it a deleted
session stays reachable. An in-memory save has no stored expiry, so its listed `expiresAt` is its creation
time plus the save TTL, a nominal value; the durable store reports the column.
Rejected: **deleting only the four named tables**, which leaves personal data behind. **Registering the
routes as operations**, which would put them on the MCP surface and break the parity S8.5 asserts.
**Adding 204 to `HttpStatus`**, which every game-surface handler would then have to consider.
Reversibility: cheap, except the six-table list, which a new owned table must extend.

### 2026-11-03 — S10: the limiter keys on the principal or the proxy's address, counts only admitted requests, and "disabled" means a limit that cannot fire

Context: S10 adds the abuse limiter of invariant 121. The contract fixes the key, the response and the
default; six points it leaves open.
Chosen: a fixed window that opens at the first request after the last one closed, in memory per instance.
A refused request is not counted, so a caller that keeps asking is admitted again when its window closes
rather than being held out by its own retries. `Retry-After` is the window's remaining time rounded up to
whole seconds, at least one. The limiter runs after the Terminate-mode `401`, before the assertion is
signed and the body read, so a refused credential is never counted. An unauthenticated caller is counted
under the connection's address, or, when the connection is a configured trusted proxy that sent
`X-Forwarded-For`, under the last entry, the one that proxy appended; earlier entries are the caller's
claim and a caller must not choose its own key. The contract has no off switch, so S10.4's "limiting
disabled by configuration" is a `PermitCount` of `int.MaxValue`. When `AbuseLimits` is present both fields
are required, `PermitCount` at least 1 and `Window` at least one second, because `Retry-After` is whole
seconds; a breach stops startup naming the key. Expired counters are swept at most once per window. No
telemetry counter is added, since none is specified.
Rejected: **a sliding window**, which costs a list of timestamps per caller for a bound no acceptance row
asks for. **Counting refused requests**, which makes a polite client retrying on `Retry-After` pay for its
earlier flood. **The first `X-Forwarded-For` entry**, which the caller writes. **A boolean to disable
limiting**, a signature the contract does not carry.
Reversibility: cheap.

### 2026-11-04 — S11: the composition job is a gate over the four fresh-clone jobs, and the rollback is rehearsed against a route table

Context: S11.1 asks for one CI job that, from a fresh clone, runs every proof and fails if any fails. The
proofs already run as four jobs (`build`, `game-service`, `game-service-isolation`, `adventures-proof`),
each from a fresh clone and each needing its own toolchain, network rule or privilege; one job that
repeated them would need all four setups at once and prove nothing the four do not. S11.3 asks for a
rollback rehearsed once, and the reverse proxy is not in this repository.
Chosen: `g3-composition` is a job that needs all four, runs even when one fails, and fails unless every
one succeeded; its result is the single answer to "do all of G3's proofs hold on a fresh clone". It
carries a comment saying what each job covers and that it is not the live smoke check. The rollback is
rehearsed by `workloads/adventures-proof/tests/cutover-rollback.test.ts` through a test-only route table
(`support/route-table.ts`) that holds one public address and switches between the direct route and the
edge, with a tap behind the edge only so a request is known to be on the cutover route exactly when the
tap saw it. The documented procedure is the same one change: point the host's route back at Adventures.
Rejected: **a fifth job that re-runs everything**, which doubles CI time and maintains two copies of each
job's setup. **Rehearsing against a real proxy in CI**, which would test the proxy's configuration, not
this repository's code, and which S12 does on the live host.
Reversibility: cheap. Nothing checks that the gate's `needs` list stays complete: a new proof job added
outside it would not be covered by `g3-composition`.

### 2026-11-21 — R1-a: Keycloak's security events are recorded off-host in PostgreSQL through `pg`, and a restore replays them onto a held realm

Context: the owner selected R1-a for Keycloak restores: a durable record of security events kept off
Keycloak's server, a replay of the removals and disables a restore would roll back, and a session reset.
The G1 spike used a local file written by the test, which is not a production record: it lives beside
the thing it must survive, it has no write discipline, and nothing tells a missing stretch from a quiet
one. The implementation (`workloads/identity-restore`) needs a store a restore of Keycloak's database
cannot roll back, that a compromised recorder can append to but not rewrite, and that records which
stretches of time it holds.
Chosen: a schema on a PostgreSQL server that is not Keycloak's, reached with `pg` 8.23 (node-postgres, MIT,
pure JavaScript; the optional native binding is not installed; 13 runtime packages beside `pg`, the
`pg-*` and `postgres-*` family plus `pgpass`, `split2` and `xtend`). Three roles: the
recorder may only INSERT events and windows (column-level, so the server's clock sets `polled_at`) and
read windows; the restore may read and append to its log; the owner keeps the rest. Each poll writes a
window, `covered` or `gap`, and a window is covered only when the event configuration was safe, the
recorder's own canary login after the window was found, and no event arrived late into an earlier
window. Coverage of a restore's replay window is computed from these rows and any hole blocks reopening.
Rejected: **the spike's local file**, for the reasons above. **A log shipper such as Vector into object
storage**, which moves events but records nothing about which stretches were seen, so gap detection
would be rebuilt beside it. **S3 Object Lock or MinIO in compliance mode**, which gives stronger
immutability than grants but needs an object store the platform does not run and makes the restore's
time-range reads a listing exercise; reconsider it if a compromised recorder becomes the threat that
matters. **A Keycloak event-listener SPI**, which would see events in-process but runs a Java extension
inside the identity server, is rolled back with nothing on failure of its outbound write unless it is
built with its own queue, and must be rebuilt for every Keycloak upgrade. **An ORM or query builder**,
for four tables.
Reversibility: moderate. The store is behind two interfaces (`RecorderStore`, `RestoreStore`); a second
backend is a new class, but records already written stay in PostgreSQL until the owner migrates or
retires them. Where the record server runs, its backup frequency and retention are not decided here.

### 2026-11-22 — Identity slice 1: the member identity provider is a Keycloak workload, its realm kept as code and checked

Context: G3 needs a real issuer for members. ADR-009 keeps any substrate a deployment choice and
never a Platform package. The G1 spike chose Keycloak 26.8.1. It found that the spike's two custom
flows let a username-only visitor reach a set-up page, and it proved the fixA flow shape that stops
this. A hand-configured realm can drift back to the unsafe shape without anyone noticing.
Chosen: `workloads/identity-provider` runs Keycloak 26.8.1 (pinned by digest) on its own
PostgreSQL. The realm is `realm/members.json`, applied by `cli.ts configure` through the admin API.
The browser flow is built by API calls rather than by realm import, because an import that carries
flows drops the built-in ones. `configure` ends with `check` and fails if any problem remains.
`check` covers the flow shape and its binding, browser-flow overrides on every client in the realm
(OD-12 F1), which clients get the game audience, an ES256-only published key set, a username-only
user profile, and the required actions. Signing keys are created once and never replaced by
`configure`. A drifted flow is refused rather than rebuilt in place. First-credential enrolment is
still open (D3/D5), so the suite enrols members through a test-only client that `check` flags.
Rejected: **realm import as the only mechanism**, which cannot express the flow without drift and
replaces keys on re-import. **Rebuilding the flow when it drifts**, which leaves members facing a
half-built flow during the rebuild. **An enrolment path in the realm now**, which would settle D3/D5
by default.
Reversibility: cheap for the workload. The issuer, audience and key pinning reach the edge only as
configuration.

### 2026-11-22 — Identity slice 2: a real member token crosses the edge, and only the game audience is accepted

Context: slice 1 proved the realm issues a game-audience token. Nothing yet proved that the edge
accepts it unchanged, or that a token the same realm issues to another client is refused.
Chosen: `workloads/game-service/tests/keycloak-through-edge.test.ts` runs the real edge in
Terminate mode in front of the real game-service. It pins the realm's issuer, its published key set
and the game audience through the same `Platform__Identity__Bearer__game__*` settings the test
issuer uses. A passkey sign-in through `game-cli` starts and plays a game. The handoff names the
realm as issuer and the token's `sub` as subject. The same member's token from `adventures`, a new
confidential client with its own audience, is refused with 401 and the workload sees nothing. The
tokens come from `identity-provider/tests/support/mint.ts` run as a child process, so the Keycloak
client code keeps one owner. The `game-service` CI job now brings up and configures the identity
provider before its suite runs.
Rejected: **importing the identity-provider helpers into game-service**, which would give two
workloads one module across incompatible TypeScript settings. **A copy of the helpers**, which
would drift. **A new CI job with Keycloak, PostgreSQL and the edge**, which repeats the
game-service job's setup.
Reversibility: cheap. The edge's configuration is unchanged; only test settings name Keycloak.

### 2026-11-22 — Identity slice 3: members manage their own credentials, and the realm enables only the actions it uses

Context: a signed-in member needs to add and remove passkeys, replace recovery codes and sign out.
Keycloak offers all of these as application-initiated actions (`kc_action`). Probing showed that
Keycloak also enables `UPDATE_PASSWORD`, `CONFIGURE_TOTP`, `UPDATE_PROFILE` and others by default,
and that a signed-in passkey member could use `kc_action=UPDATE_PASSWORD` to add a password
credential to their account.
Chosen: `requiredActions` in `realm/members.json` is the complete enabled set:
`webauthn-register-passwordless`, `CONFIGURE_RECOVERY_AUTHN_CODES` and `delete_credential`.
`configure` disables every other action and `check` fails on any enabled action that the
definition does not list. Sign-out is the OIDC logout or revocation endpoint. Refresh tokens rotate
with no reuse. `tests/account.test.ts` proves each action and the refusals.
Recorded, not decided: Keycloak lets a member delete their only credential, which leaves them with
no way in. The test pins that behaviour. Whether to prevent it belongs to the open recovery
decisions (D3/D5). An access token already issued stays valid at the edge until it expires (D9).
Rejected: **Keycloak's account console**, which is a second client with its own flows and pages to
check. **Leaving Keycloak's default actions enabled and checking only that ours are on**, which
leaves a password path one request away.
Reversibility: cheap. Enabling another action is one line in the definition.

### 2026-11-22 — Identity slice 4: the realm stores the events a restore needs, a least-privilege client reads them, and backups carry a verifiable sidecar

Context: the identity-restore work (R1-a, PR #381, open and not merged) restores the member realm from
a database dump and replays stored Keycloak events from the dump's start. It needs three things from
the live realm: stored user and admin events of named types for long enough, a client it can read
them with, and dumps whose start time it can trust. The realm as built in slices 1 to 3 had none
of these.
Chosen: `realm/members.json` gains an `events` section, and `configure` and `check` cover it. The
section turns on user events, admin events and admin-event representations, for an explicit and
complete list of types, which includes the ten PR #381 requires. It also sets both expiries,
including the admin-event expiry, which is the realm attribute `adminEventsExpiration`. A
confidential client, `identity-recorder`, has only a service account, with `view-events` and
`view-realm`. `check` fails on extra or missing service-account roles. `backup` runs `pg_dump -Fc`
and writes `<dump>.meta.json` as `{startedAtMs, finishedAtMs, sha256, bytes}`, with `startedAtMs`
read before the dump begins. It refuses paths in the repository, never overwrites, and leaves
nothing behind on failure. `tests/events.test.ts` and `tests/backup.test.ts` prove all of this
in CI, including a `pg_restore` round trip into a scratch database.
The boundary with PR #381: this workload has its own `backup`, written to the sidecar format
PR #381's `verifiedMeta` reads. No code from that branch is copied or imported here.
`tests/restore-boundary.test.ts` runs PR #381's `runCycle` and `verifiedMeta` from a checkout of
that branch, in a child process, only when `IDENTITY_RESTORE_DIR` is set. It is not in CI, so main
does not depend on an unmerged branch. It shows a covered recorder window that holds a member's
sign-in. A hand-run negative control, with one required type removed, shows a gap.
Test-only: both 30-day expiries, which are `values` defaults. Retention of events and of dumps is
not decided.
Not settled here: R1 (how the realm is restored), D6 and OD-16 remain G1 production gates. Building
these pieces does not waive any of them, and no test here restores the live realm, replays events,
or shows complete-loss recovery. Dump file mode 0600 is not enforced on Windows.
Rejected: **calling PR #381's `backup`** from this workload, which would make main depend on an
unmerged branch. **An empty `enabledEventTypes`**, which stores every type in Keycloak but lets a
later edit narrow the list without the recorder noticing. **Giving the recorder `view-users`**,
which it does not need to read events.
Reversibility: cheap. The events section, the client and `backup` can each be removed on their own.
The events already stored expire on their own.

### 2026-11-22 — Identity slice 4 follow-up: the restore boundary test runs in CI against the merged identity-restore workload

Context: the slice 4 entry ran `tests/restore-boundary.test.ts` only when `IDENTITY_RESTORE_DIR`
pointed at a checkout of PR #381, so main would not depend on an unmerged branch. PR #381 is now
merged as `workloads/identity-restore`.
Chosen: `tests/support/restore-boundary.ts` imports `recorder.ts`, `keycloak.ts` and `backup.ts`
from `workloads/identity-restore/src` by a path relative to itself, and the test runs whenever
Keycloak is up, so the identity-provider CI job runs it. Those files load only node builtins and
each other at run time, so the job needs no install for identity-restore. Nothing is copied, and
identity-provider's package does not depend on identity-restore.
Rejected: **keeping the `IDENTITY_RESTORE_DIR` gate**, which leaves the only proof that the two
workloads agree outside CI. **A package dependency on identity-restore**, which this test does not
need.
Reversibility: cheap. Restore the gate in the two test files.

### 2026-11-22 — S14: game-service is served at `game-api.subzerodev.com`, and its tokens come from the `members` realm's `game-cli` client

Context: S14 waited on two decisions: the live hostname, and the client registration that obtains
game-service tokens, which sets the audience the edge accepts. The ruling on question 7 says
players sign in "through Adventures' OIDC issuer" but not which issuer that is. Adventures' API
signs players in through a generic OIDC issuer set in its own deployment. The Keycloak `members`
realm (`workloads/identity-provider`) is not deployed anywhere live.
Chosen (owner ruling): the hostname is `game-api.subzerodev.com`. The issuer is the Keycloak
`members` realm, and the client is its existing public `game-cli` client, so the live edge pins
that realm's keys and accepts the game audience. Identity slice 2 proved this path through the
`Terminate` edge in CI. The owner also authorised S14's live deployment.
Rejected: **`game-service.subzerodev.com`** and **`game-engine.subzerodev.com`**. **The issuer
Adventures signs in with today**, which needs a new client registered there. **A new dedicated
client** and **one client per caller (CLI and MCP)**, each a new registration with its own
audience for the edge to accept. **Adventures' confidential `adventures` client**, which keeps
its tokens server-side and is refused by the edge.
Not settled here: with the realm as the live issuer, going live puts the realm into production.
R1, D6 and OD-16 remain G1 production gates, and neither this ruling nor the deployment
authorisation waives them. D9 (token lifetimes) and D3/D5 (first-credential enrolment) stay open.
Until enrolment is decided, no real member can get a first credential. S14.1 and S14.2 no longer
wait on a decision. They wait on the live identity provider and on a deployment path, which this
repository does not yet have.
Reversibility: cheap. The hostname is one DNS record and one proxy route. The issuer and the
audience are edge settings.

### 2026-11-25 — Deployment path: Platform deploys through SubZeroDev.Infra, one stack per workload

Context: S12 and S14 need a way to put Platform's workloads on the VPS, and this repository has
none: no images, no deploy workflow, no stack. The other SubZeroDev apps (SubZeroDev.com, the
Blog, Adventures and the Dashboard) deploy through SubZeroDev.Infra. Each has a `deploy/` OpenTofu
root that calls Infra's `modules/app`, which creates a Cloudflare tunnel with a DNS record per
route, a Portainer Git stack and the repository's GitHub deploy settings. A push to main builds the
image with `container.yml@v1`, and Infra's `deploy.yml` validates the digest and revision, pins the
image in the stack and waits until the health path reports that revision. Public routing on the
VPS has moved to that pattern since the 2026-11-02 cutover ruling: Adventures' API host is served
through Adventures' own tunnel, its Nginx Proxy Manager host is gone, and TLS terminates at
Cloudflare. Infra's module allows one call per repository, and its deploy pins one image per app.
Chosen (owner rulings):
- Platform deploys the way the other apps do, through SubZeroDev.Infra's `modules/app` and
  `deploy.yml`.
- One stack per workload, each with its own `deploy/` root here. `adventures-edge` (S12) is the
  edge in front of Adventures' API. `game-api` (S14) is the `Terminate` edge and game-service, with
  game-service's Postgres in the module's long-lived platform stack so that deploys never restart
  it.
- A push to main deploys, behind one repository variable per stack, so S12 can be live while S14
  stays off.
- Infra's deploy pins several images per app against one revision, so the `game-api` deploy
  verifies both game-edge and game-service.
- Adventures keeps `adventures-api.subzerodev.com`. Cutover changes the route in Adventures' tunnel
  to Platform's edge on `proxy-net`, and rollback changes it back. This is the 2026-11-02 ruling
  with Adventures' tunnel as the existing proxy. The `adventures-edge` stack has a hostname of its
  own only for its deploy health check.
- The changes this needs in SubZeroDev.Infra (a per-stack switch, several images per app) and in
  SubZeroDev.Adventures (the route) are made as pull requests there.
Rejected: **one stack for both workloads**, which redeploys S14 with every S12 change. **One
shared switch**, under which S14's deploy runs and fails while only S12 is applied. **Pinning only
the edge, with game-service on `:latest`** (the precedent of Adventures' frontend): the deploy never
verifies game-service's revision, and a later push can move `:latest` past the pinned edge.
**Platform taking the hostname** with its own tunnel and the DNS record moved out of Adventures'
state, which makes rollback two applies in two repositories. **A webhook redeploy from this
repository**, the pattern Infra replaced.
Not settled here: the name of the `adventures-edge` health hostname (proposed:
`adventures-edge.subzerodev.com`). The edge's `TrustedProxies` under a tunnel, where the peer is a
`cloudflared` container and the client address arrives in `CF-Connecting-IP` and
`X-Forwarded-For`. The edge's health path must report its build revision for Infra's deploy to wait
on it, which Platform's probes do not do yet. Nothing here deploys the Keycloak realm or waives R1,
D6, OD-16, D3/D5 or D9, and S14 still waits on them. Recording this applies nothing live: each
root's first apply and the Adventures route change are operator steps.
Reversibility: moderate. The roots and images are additive. The Infra module changes are new minor
versions that existing callers do not see. The cutover is one route in Adventures' root.

### 2026-11-26 — `adventures-edge` trusts Adventures' tunnel connector, at a fixed address on a network of its own

Context: the 2026-11-25 deployment path left `TrustedProxies` under a tunnel unsettled. Behind
Adventures' tunnel every request reaches the edge from the `cloudflared` container. With
`TrustedProxies` empty, every anonymous player is counted under that one address and shares a
single `AbuseLimits` budget (60 requests a minute by default). The deploy's `/readyz` polling
shares it too. `TrustedProxies` takes exact addresses, and a container's address on `proxy-net` is
assigned when it starts. `proxy-net` was created outside every stack, so whether it can carry a
fixed address is not known from here.
Chosen (owner ruling):
- The edge trusts Adventures' tunnel connector, and counts the address Cloudflare appends last to
  `X-Forwarded-For`. That is the entry the edge already reads from a trusted proxy (2026-11-03).
- The connector reaches the edge on `adventures-edge-ingress`, a network the `adventures-edge`
  stack creates with subnet `10.213.80.0/28` and dynamic addresses limited to `10.213.80.0/29`.
  Adventures' `cloudflared` joins it at `10.213.80.10`, which is
  `GameEdge:TrustedProxies:0`. This is the `game-api-ingress` pattern.
- Adventures' route targets `adventures-edge-ingress:8080`, an alias on that network only. The
  service name `adventures-edge` would also resolve on `proxy-net`, where the connector would
  arrive from an address the edge does not trust.
- `proxy-net` is unchanged.
Rejected: **a fixed address on `proxy-net`**. It works only if `proxy-net` was created with
`--subnet`; otherwise `proxy-net` has to be recreated, which disconnects every stack on it.
**Leaving `TrustedProxies` empty** and raising the budget: one player can still exhaust it for
everyone.
Not settled here: `game-api`'s `TrustedProxies`, which stays empty; its connector is already alone
on `game-api-ingress`, but that network has no fixed subnet. The `adventures-edge` health
hostname. Nothing is applied. The subnet must not overlap a network already on the VPS; Docker
refuses an overlap, so a clash fails the first deploy loudly.
Reversibility: cheap. It is one setting and one network here, and one compose file and one route in
Adventures. Detaching means dropping Adventures' `compose.edge.yaml` and applying, before this
stack's network can be removed.

### 2026-11-26 — `adventures-edge`'s health hostname is `adventures-edge.subzerodev.com`

Context: the 2026-11-25 deployment path gives the `adventures-edge` stack a hostname of its own, which
Infra's deploy polls for `/health/deployed`. Players keep reaching Adventures at
`adventures-api.subzerodev.com`; this hostname carries only the edge's health checks. The name was
proposed and left unsettled there and in the 2026-11-26 trusted-proxy entry.
Chosen (owner ruling): `health_route` is `adventures-edge`, now the variable's default, so the stack's
health hostname is `adventures-edge.subzerodev.com`.
Rejected: **`adventures-edge-health`**, which says in the name that it is health-only, at the cost of a
name that differs from the stack, the service and the Portainer stack it checks.
Not settled here: `game-api`'s `TrustedProxies`. The G1 gates in front of S14 are unchanged.
Reversibility: cheap. Changing the label is one variable and one apply; the old route and DNS record
are replaced.

### 2026-11-27 — Identity owner rulings: invite-only email enrolment, recovery codes then owner reset, token lifetimes, an operators realm, `id.subzerodev.com`, and OD-16 retired

Context: the 27 Nov Keycloak Supabase-exit handoff asks the owner to settle enrolment, recovery,
token lifetimes and whether operators use a separate realm, then to authorise the identity
workload's deployment with a stable issuer hostname and passkey relying-party ID before anyone
enrols. D3/D5 (first-credential enrolment and recovery), D9 (token lifetimes) and the G1 production
gates R1, D6 and OD-16 stood in front of S14. No SubZeroDev repository has an email sender. A
passkey is bound to its relying-party ID for good, so changing that ID later means every account
re-enrols. OD-16 first appears in #382 (2026-11-22) as a G1 production gate and is defined nowhere:
not in this repository, Notes, the other SubZeroDev repositories or any GitHub issue.
Chosen (owner rulings):
- **Enrolment (D3/D5) is invite-only, by email link.** Sign-up stays off. The owner creates each
  account, with an email only an administrator can set, and Keycloak's execute-actions email sends
  a short-lived link to register a passkey and recovery codes. Email stays off as a sign-in factor.
- **The realm's email goes out through Resend**, over plain SMTP from a verified `subzerodev.com`
  sending domain whose SPF and DKIM records live in SubZeroDev.Infra's Cloudflare OpenTofu. This is
  Keycloak's sender only. Platform's Notifications tier stays Undecided.
- **Recovery (D3/D5) is recovery codes, then an owner reset.** Recovery codes are the member's own
  way back. Failing that, the owner resets the account and sends a new link; the account, and so
  its subject and progress, stays the same. There is no email-based self-service reset.
- **Token lifetimes (D9), written into the realm rather than left to Keycloak's defaults:** access
  token 5 minutes; browser SSO session 2 hours idle and 10 hours maximum; `game-cli` keeps
  `offline_access`, with an offline session of 30 days idle. Refresh tokens keep rotating with no
  reuse. Five minutes is the longest a signed-out or reset account's access token stays usable at
  an edge, which validates locally and never asks Keycloak.
- **Operators sign in on a realm of their own,** `operators`, on the `members` pattern: invite-only,
  passkey plus recovery codes, no GitHub login. The Dashboard's portfolio moves to that realm's
  issuer and subject in the operator migration (handoff step 6).
- **The identity workload is authorised to deploy** to the VPS through SubZeroDev.Infra, as its own
  stack under the 2026-11-25 deployment path. The host is `id.subzerodev.com`, so the issuers are
  `https://id.subzerodev.com/realms/members` and `https://id.subzerodev.com/realms/operators`. Both
  realms' passkey relying-party ID is `id.subzerodev.com` exactly.
- **OD-16 is retired as unrecorded.** It never had a definition. Anything real it stood for gets its
  own written decision when someone names it.
Rejected: for enrolment, **a link the owner delivers by hand** from a private mail catcher on the
VPS, more manual work and a sensitive component to guard, and **open passkey sign-up**, which is
not invite-only. For the sender, **Postmark**, whose free allowance is small; **Amazon SES**, which
needs an AWS account and a sandbox exit; and **Gmail SMTP**, which sends from a personal address
rather than `subzerodev.com`. For recovery, **a self-service email reset**, under which whoever
controls the inbox can take the account, and **no recovery**, which loses the member's progress.
For lifetimes, **15-minute access tokens**, a third of the refresh traffic for up to 15 minutes of
access after sign-out or reset, and **no offline access for the CLI**, which signs the player in
again at least every 10 hours. For operators, **an `operators` realm that brokers GitHub**, which
puts a GitHub OAuth app secret in Keycloak and makes operator sign-in depend on GitHub, and
**operators as a role in `members`**, which puts operator and player accounts under one realm's
settings, lockouts and restores. For the relying party, **`subzerodev.com`**, which would let the
host move without re-enrolment but lets any `subzerodev.com` subdomain, third-party-hosted ones such
as GitHub Pages included, ask for these passkeys; and **not deploying yet**. For OD-16, **keeping it
open until its source turns up**, which blocks production on a gate no one can state.
Not settled here: R1 (how the realm is restored) and D6 (how members a restore replay leaves without
credentials are recovered) remain the G1 production gates. The owner reset above is a way back for
an account, but this ruling does not say it is D6's answer. Whether a member may delete their only
credential is still open. The brute-force numbers (D3) and event and backup retention are still test
values. Recording this applies nothing live: the realm settings, the `operators` realm, the SMTP
configuration, a `deploy/identity-provider` root, the Infra DNS records and the Resend domain are
later changes, and each one's first apply is an operator step.
Reversibility: cheap for the lifetimes, the sender and OD-16, which are configuration or a label.
Expensive for the relying-party ID and the issuer host: once anyone has enrolled, changing either
means every account re-enrols and every edge re-pins.

### 2026-11-29 — `invite` keeps the account it made when the email fails, and reports how far it got

Context: `invite` creates the account and then asks Keycloak to email the enrolment link, as two
admin requests. When the email request threw, it deleted the account, so the invite could be
repeated. That was never an owner ruling; it was in the code and the README. The 28 Nov reliability
review found what it does when the failure is uncertain. If Keycloak sent the email and only the
answer was lost, the delete leaves a live link naming a subject that no longer exists. If the member
follows that link before the delete lands, the delete removes an enrolled account. A lost create
answer, or a Location the code could not use, left an account no one was told about.
Chosen: `invite` never deletes. Its answer says how far it got. On the create side it throws when
nothing was created (bad input, an existing username, a 4xx, no admin token). It reports creation
unknown, with no id, when the create went out and the answer was lost, was 5xx, or had no Location
naming a user of the realm. Then nothing is mailed, deleted or taken over. On the email side it
answers the account's id with `acknowledged` (a 2xx, which is accepted for sending, not delivered),
`rejected` (a 4xx), `unknown` (a 5xx or a lost answer) or `not-attempted` (never sent). The CLI
exits 1 for everything but `acknowledged` and says which state it is in.
Rejected: **keeping the delete**, which orphans a sent link and can delete an enrolled account.
**Finding the account by username after a lost create answer and carrying on**, which can take over
an account someone else made under that name in the meantime. **Recommending `reset` as the resend
after `unknown`**, which removes anything the member registered through a link that did go out.
Not settled here: a resume or resend command with durable state, and the reset's own partial-failure
behaviour, come next, in the same review's step 2. So do bounded request deadlines. The link
lifetime (15 minutes proposed) is still the owner's. Nothing here closes R1 or D6, and nothing live
was touched.
Reversibility: cheap. It is the behaviour of one operator command; no stored state changes shape.

### 2026-11-30 — The owner reset is a journalled operation that `status`, `resume` and `resend` continue

Context: `reset` removed the credentials, ended the sessions, revoked the grants and sent the link as
separate admin requests, in memory. Each commits on its own. A crash or a lost answer partway left an
account with some of its credentials and sessions, enabled, and nothing that recorded how far the reset
got; repeating it could send a second link, or remove what the member had just registered through the
first. The 2026-11-29 entry left a resume or resend command with durable state as the next step.
Chosen: `reset` writes a record to a journal in an owner-named state directory outside the repository
(`--state DIR` or `IDP_STATE_DIR`) before its first request and after each step: disable (read back),
revoke (logout, grants, credentials, then read back empty and still disabled; a 404 counts as removed
only when the account is present and the thing is no longer listed), enable (read back), mail (the
attempt recorded as sending before the request, its outcome after, as `invite` classifies it). The
record holds the account's id, salted fingerprints of its username and address, and what was found and
removed; never a token, code, address or link. `status` reads the record and the account and changes
neither. `resume` continues from the record and never sends a second email. `resend` removes nothing
and asks for one more email while nothing is enrolled. Before any email the account is looked at: the
operation stops when the account is gone, its address changed, it was disabled after the reset enabled
it, or the enrolment is partial, and completes when a passkey and recovery codes are both registered
again. A new reset refuses an account with an unfinished operation, and an account already disabled
(a suspension, or a reset whose record was lost). Every command is bound to the instance, realm and
account its record names, and takes a per-account lock in the state directory.
Rejected: **retrying inside one command**, which a crash still interrupts and which cannot tell a lost
answer from a refusal. **Removing credentials before disabling**, which lets a member sign in, or enrol
through an old link, between the steps. **Re-enabling an account found disabled at the email step**,
which would undo a suspension made after the reset. **Storing the username or address in the record**,
which puts personal data on the owner's disk for no gain over a fingerprint.
Not settled here: whether `resend` should be allowed while an earlier link may still be valid (it is
allowed, and says a second link is valid alongside the first). More than one writer per account: the
lock serializes commands sharing one state directory on one machine, not another directory, another
machine or the Admin Console. The link lifetime is still Keycloak's default; 15 minutes is only a
proposal and is the owner's. An invitation link sent before the reset stays valid once the account is
enabled again. `invite` is not journalled yet. Bounded request deadlines are still open. Nothing here
closes R1 or D6, and nothing live was touched.
Reversibility: cheap. It is the behaviour of operator commands; the journal is local to the owner's
machine and holds nothing another workload reads.

### 2026-11-30 — An operator pulls the production identity backup over a remote Docker host; the scheduled copy comes next

Context: `backup` read the `db` container through the `docker` on the machine it ran on, so it could
back up a local stack but not `deploy/identity-provider` on the VPS. There was no off-host copy of the
member realm, whose dump is the only home of its signing keys and members' credentials.
Chosen: `backup --docker-host URL` (or `IDP_DOCKER_HOST`) passes the engine to every `docker` command
as `-H`: the container lookup, the `pg_dump` and a reading of the database's clock. The dump streams
to the operator's disk under the same guards as before (outside the repository, never overwritten,
mode 0600, nothing left on failure). The sidecar keeps its four keys. Because the dump is timed by two
clocks, `startedAtMs` is the earlier of the operator's clock and the database's before the dump and
`finishedAtMs` the later after it, so a skew widens the replay window instead of opening a gap. A
clock that cannot be read fails the backup. A command after `--` runs as given, so `--docker-host` is
refused with it. Nothing in the deployment changes.
Rejected: **a backup service on the host first**, which is the next step but needs a bucket, a token and
a key the owner has not issued; a manual pull is available now. **Trusting the operator's clock alone**,
which a remote host's skew could put after the snapshot and open a gap in the replay. **Copying a dump
written on the host**, which leaves a secret on the host's disk.
Not settled here: the scheduled push (a service in `deploy/identity-provider` that encrypts to a public
key whose private half stays off-host, and writes through a write-only R2 token) is the next change.
Retention is not decided, and nothing deletes a dump. The SSH leg was not exercised by the tests; it is
Docker's own transport. No production backup has been taken by this change. Nothing here closes R1 or
D6, and nothing live was touched.
Reversibility: cheap. It is an operator command's option; the deployment is unchanged.

### 2026-11-30 — The identity provider's scheduled backup, recorder and restore rehearsal wait until before the first consumer cuts over

Context: the 2026-11-30 backup entry named a scheduled, encrypted push to R2 as the next change, and the
Supabase-exit plan put the identity-restore recorder and a restore rehearsal after it, as gates before
any consumer moves. The deployment at `id.subzerodev.com` is live, but no consumer signs in through
it: the Dashboard, Watchdog and Adventures still sign in through Supabase and `game-api` (S14) is not
live. The owner is its only user and there is one VPS. Losing the realm today costs a `configure` and
one re-enrolment.
Chosen: park the scheduled push, deploying the recorder and the restore rehearsal. They come back
before the first consumer depends on the realm: a consumer storing data under its subject ids, or
anyone other than the owner enrolling. The manual pull (`backup --docker-host`) stays.
Rejected: **building them now**, which spends the bucket, token, key and a second host on a realm that
nothing depends on yet.
Not settled here: R1-a's ruling that the record is kept off the Keycloak host stands. Whether a
single-host recorder is acceptable at the owner's scale is to be decided when this work comes back.
Retention, backup frequency, and what to do when a gap cannot be closed stay open. Nothing here
closes R1 or D6, and nothing live was touched.
Reversibility: cheap. Nothing was built or removed.

### 2026-11-30 — D6: members a restore leaves with no way to sign in get an owner reset after it reopens

Context: a restore replays only removals recorded after the backup, never additions. A member who
added passkey B after the backup and then removed passkey A comes back with neither: no passkey and no
recovery codes (`carol` in G1). identity-restore found these members and held the realm unless
`--allow-replay-lockouts` was passed, with how to recover them left as D6. The 2026-11-27 ruling made
recovery codes, then an owner reset, the only way back, and the owner reset is now a journalled,
resumable operation (2026-11-30).
Chosen: the realm reopens and the owner resets each member the replay left with nothing. The restore
report names them in `resetsOwed`, with the identity-provider `reset` command for each; the CLI also
prints each to stderr. The acknowledgment flag is now `--accept-resets-owed`: without it the realm
stays held and the blocking finding names the members. The reset keeps the member's account, subject
and everything a consumer stored under it; the member enrols a passkey again from the new link.
Rejected: **holding the realm until each member is recovered**, which locks everyone out and cannot
finish, because a reset link cannot be used while the realm is held. **Skipping a replayed removal
when it would leave nothing**, which undoes a removal that may have been a lost or compromised device.
**The restore sending the reset links itself**, which puts email sending inside the restore workload,
against the 2026-11-27 ruling that the reset is an owner act.
Not settled here: R1 stays open, as do the other residual exposures in the identity-restore README.
A member who enrolled after the backup is gone entirely; inviting them again makes a new subject,
which this does not cover. Nothing live was touched.
Reversibility: cheap. It is a policy in the restore's report and one flag; no restore has run in
production.

### 2026-11-30 — R1, split: an off-host scheduled backup and an owner-only restore before S14; the removals record before anyone else enrols

Context: R1 asks how the member realm is restored, and is a G1 gate in front of S14. R1-a
(2026-11-21) answered with a mechanism: an off-host PostgreSQL record of Keycloak's events, replayed
as removals onto a held realm, because a dump restored on its own brings back what was removed after
it was taken: passkeys, used recovery codes, deleted or disabled accounts, and sessions. That
mechanism is built in `workloads/identity-restore` and has never been deployed or rehearsed, and the
scheduled backup, the recorder and the rehearsal were parked (2026-11-30). S14 is the first consumer
that stores data under a member's subject: game progress that a lost realm would orphan. Today the
owner is the only member.
Chosen: R1 is met in two parts. **Before S14 goes live:** a scheduled backup that leaves the VPS, and
an owner-only restore: put the dump back, end every session in both realms, `check` the realm, and
the owner re-applies by hand whatever they removed or used since the backup (a passkey, a recovery
code). The procedure is in the identity-provider README and was rehearsed on a disposable stack.
`restore` puts the dump back after checking it against its sidecar, and `end-sessions` ends the
sessions; both are identity-provider commands. **Before anyone other than
the owner enrols:** the recorder, the replay and its rehearsal, as R1-a rules them. Until then a
restore is safe because the only member whose removals it could undo is the person running it.
Rejected: **the whole of R1-a with the record on the same VPS**, which reverses R1-a's off-host rule to
save a host. **The whole of R1-a on a second host or managed PostgreSQL now**, which pays for a host
and a rehearsal to protect removals only the owner can make. **Staying parked**, which lets S14 store
game progress under subject ids with no off-host copy of the realm that issues them.
Not settled here: the scheduled push itself (encrypting to a public key whose private half stays
off-host, through a write-only R2 token) is the next change and needs a bucket, token and key the
owner issues. Its frequency (the recovery point) and how long copies are kept are proposed there for
the owner to confirm. What to do when a gap in the record cannot be closed returns with the recorder.
Whether the record may share the Keycloak host is still R1-a's off-host rule, unchanged. Nothing here
deploys anything or touches the live realm.
Reversibility: cheap. It is an order of work and a documented procedure; the trigger for the second
part (anyone else enrolling) can be moved earlier at any time.

### 2026-11-30 — The identity provider's scheduled backup: daily, encrypted to the owner's key, pushed to a locked R2 bucket and kept 30 days

Context: the R1 split (2026-11-30) made a scheduled backup that leaves the VPS the remaining part due
before S14, with its frequency and retention left for the owner to confirm. The owner confirmed daily
and 30 days.
Chosen: two services in the identity-provider stack. `backup` dumps the realm's database at start and
daily at 02:30 UTC, piping it through a digest into `gpg`, encrypted to the owner's OpenPGP public key,
so the plaintext dump never touches a disk. Beside each copy it writes the sidecar `restore` checks
(start and finish times, sha256 and size of the plaintext). It holds the database password and sits
only on the `db` network, which has no way out. `upload` holds the R2 token, sits on its own network,
never reaches the database, and moves finished copies to the bucket every five minutes, refusing to
overwrite one. The copies wait on a memory-only volume between the two. The bucket, its 30-day bucket
lock, a lifecycle rule deleting copies after 31 days, the token and the key pair are made by the owner
by hand, like the state bucket; the deploy README lists the steps. The bucket name, endpoint and
public key live in the var-file; the token in `TF_VAR_backup_*`. The next apply, an admin session's
included, needs them.
Rejected: **a write-only token**, which R2 does not offer: the token is Object Read & Write scoped to
the one bucket, and the bucket lock stops it deleting or overwriting a copy for 30 days, which is what
write-only was for. **One container holding both the database password and the token**, which puts
both secrets one compromise apart. **Signing the copies**, which adds a key on the VPS to protect
against someone who holds the token adding a copy, while the lock already keeps every existing one as
written. **A dump on the host's disk**, which leaves plaintext on the VPS.
Not settled here: nothing alerts when either service is unhealthy; that waits for the Watchdog. A copy
older than 30 days is gone. The private key's custody is the owner's. Nothing here deploys anything:
R1's first part is met only once the owner has made the bucket, token and key, applied, and decrypted
one copy. The recorder and the replay stay parked until anyone else enrols.
Reversibility: cheap. Removing the two services and the inputs stops it; the bucket and its copies
expire on their own.

### 2026-12-01 — game-api's edge trusts its tunnel connector, at a fixed address on `game-api-ingress`

Context: the 2026-11-26 entries left `game-api`'s `TrustedProxies` empty. Its connector was already
alone on `game-api-ingress`, but that network had no fixed subnet, so the connector's address was
assigned when it started. Behind the tunnel every anonymous player would share one `AbuseLimits`
budget under the connector's address. The 2026-11-26 entry calls its arrangement "the
`game-api-ingress` pattern"; `game-api-ingress` had no fixed subnet then, and gets one here.
Chosen: the `adventures-edge` arrangement. `game-api-platform` creates `game-api-ingress` with subnet
`10.213.82.0/28` and dynamic addresses limited to `10.213.82.0/29`. `game-api-tunnel` joins it at
`10.213.82.10`, which is `GameEdge:TrustedProxies:0`, and the edge counts the address Cloudflare
appends last to `X-Forwarded-For`. The connector joins no other network, so the route
`http://game-edge:8080` reaches the edge only from the trusted address.
Rejected: **leaving it empty**, which lets one player exhaust the budget for every anonymous caller.
**Trusting the whole subnet**, which would trust anything else that ever joins the network.
Not settled here: nothing is applied. The subnet must not overlap a network already on the VPS; the
first-apply steps in `deploy/game-api/README.md` check it, and Docker refuses an overlap. The G1
gates in front of S14 are unchanged.
Reversibility: cheap. One setting and the network's IPAM block; the platform stack is created with
them, so changing the subnet later means recreating `game-api-ingress`, which restarts the tunnel.

### 2026-12-01 — S14's live check uses two synthetic members the owner enrols and keeps

Context: S14.2–S14.4 need two members of the live `members` realm signing in through game-cli, one
reaching for the other's session, and a request that reaches game-service without the edge. The
repository's own proofs mint members against a disposable Keycloak with admin access and a mail
catcher (`tests/support/mint.ts`), which the live realm has neither of.
Chosen: two synthetic members, invited by the owner with `invite` to addresses the owner reads, each
enrolled with a software passkey by `tests/support/smoke-member.ts` in `workloads/identity-provider`.
The passkey's private key is kept in a file outside the repository, which the owner holds; the
recovery codes are not kept. `workloads/game-service/scripts/live-smoke.ts` signs both in through
game-cli on each run, plays as A, reaches for A's session as B, reads the edge's and game-service's
revisions, and sends two requests straight to game-service from a throwaway container on its
network. It prints a report with no token in it. A unit test proves the check fails for each wrong
answer.
Rejected: **the owner's own passkey**, which a script cannot use and which is one member, not two.
**Minting through the admin API on the live realm**, which needs a member created without an email
and an admin session for every run. **A browser automation of a real authenticator**, which proves
nothing more about the server and needs a device on hand.
Not settled here: whether two owner-held synthetic members count as "anyone other than the owner"
enrolling, which is R1's trigger for the recorder and the replay (2026-11-30). They are read here as
the owner's, since only the owner holds their keys; the owner is to confirm. Whether they are removed
after S14 passes. Nothing here enrols them or runs the check: both are the owner's, after the first
apply, and neither passes R1's first part.
Reversibility: cheap. Removing the two accounts and their files ends it; the script and the test stay
harmless without them.

### 2026-12-02 — S12's member sign-in checks move to the Adventures identity migration

Context: S12.2 asks the live check to cover a sign-in, and a sign-in made before cutover still being
recognised. Through the edge, the sign-in start and the callback route work, and the state cookie is
`HttpOnly`, `SameSite=Lax` and `Secure`. A completed member sign-in fails between the browser and
Supabase, before any request reaches Adventures or the edge. Adventures' consent page fails after the
emailed link, and Supabase's built-in mailer allows only a few emails an hour.
The three member sessions created in August 2026 are valid until February 2027, but none is in a
browser the owner uses. Adventures still signs in through Supabase (2026-11-30), and moving it to the
`members` realm at `id.subzerodev.com` is the next step of the Supabase-exit plan.
Chosen: S12 ships on S12.1 and S12.2's edge checks (`deploy/adventures-edge/README.md`, "Live since
2026-11-26"). The two member checks become acceptance for the Adventures identity migration. That
migration's live check signs in through `id.subzerodev.com`, through the edge, and says what happens
to sessions minted through Supabase.
Rejected: **repairing the Supabase sign-in first**, which spends work on a provider the next step
removes. **Leaving S12 open**, which ties a finished edge to an identity change outside its scope.
Not settled here: why the consent page fails after the emailed link (Adventures now shows
Supabase's reason, SubZeroDev.Adventures #119). Whether members signed in through Supabase keep their
players after the migration.
Reversibility: cheap. Only the acceptance moves; nothing live changed.

### 2026-12-02 — Adventures signs in through the `members` realm, and the owner's player moves with it

Context: Adventures signed in through Supabase (2026-11-30), and moving it to the `members` realm at
`id.subzerodev.com` is the next step of the Supabase-exit plan. S12's two member checks became that
migration's acceptance (2026-12-02, above). The production database held one member signed in through
Supabase, the owner, whose player carries the owner's progress.
Chosen: Adventures' OIDC settings point at the `members` realm with the `adventures` client
(SubZeroDev.Adventures #122). The client asks for `openid` only, the one scope the realm grants it
(#125). The owner's player was rebound from the Supabase identity to the owner's `members` identity
with a one-off command (#124), after a database backup. The member sessions minted through Supabase
were ended at cutover. The callback passes the issuer's `iss` through (#127): Keycloak sends it
(RFC 9207), and its absence had failed every sign-in. The owner then signed in through the edge and
reached the same player and its achievements.
Rejected: **leaving the owner's progress on an orphaned player**, which loses it for no gain with one
member to move. **Keeping Supabase sessions valid after cutover**, which leaves sign-ins alive that no
longer have a provider behind them.
Not settled here: whether the `members` realm accepts an email address at sign-in. It is
username-only today (`workloads/identity-provider/realm/members.json`).
Reversibility: moderate. The previous OIDC settings and the pre-cutover database backup are kept
outside the repository, so restoring both brings Supabase sign-in back. Sign-ins made through
`members` since then would be lost.

### 2026-12-03 — Owner commands have a 30 s request deadline, and only reads are retried

Context: S15. The identity provider's owner commands (`configure`, `check`, `invite`, `reset`,
`resume`, `resend`) talked to Keycloak's admin API with no deadline, so a Keycloak that took the
connection and never answered held the command indefinitely. The 2026-11-29 and 2026-11-30 decisions
left bounded deadlines open. A crash test at "create sent, no answer" (S16) needs one to end.
Chosen: every admin request, the token request included, has a deadline of 30 s
(`REQUEST_TIMEOUT_MS`), covering the whole answer body. A read (`GET`) is retried up to 3 times
(`READ_RETRIES`) after a `503`, a `429` or a dropped connection. The wait is full jitter on a 500 ms
base (`RETRY_BASE_MS`) doubling per attempt, capped at 5 s (`RETRY_CAP_MS`). A `Retry-After` is waited
out in full plus up to the base as jitter, and one longer than the cap ends the retries with that
answer. A read that times out is not retried, so the deadline is the longest one attempt waits, and
it fails as a failed read (`NoAnswerError`). A change (`POST`, `PUT`, `DELETE`) is sent once. One that
times out or loses its connection fails as uncertain (`UncertainRequestError`). `invite` reports it
as unknown, and `reset` notes the step's outcome as unknown and stays at that step for `resume`. The
bootstrap wait on the token request's `503` is unchanged, with its own 120 s bound.
Rejected: **retrying changes**, which Keycloak's admin API cannot make safe without an idempotency
key: a create could make two accounts and an email could send two links. **One deadline for a read
and all its retries**, which hides from the owner how long one attempt may take. **Retrying a read
that timed out**, which multiplies the longest wait by the retry count.
Not settled here: deadlines on the backup and restore commands, which run on Docker rather than the
admin API.
Reversibility: cheap. The values are constants in `src/admin.ts`, and each can be overridden per
connection.

### 2026-12-03 — A bundled .NET issuer stays a recorded option, started only for a named deployment

Context: the 2026-11-27 review of keeping Keycloak alongside a .NET issuer proposed an optional
ASP.NET Core Identity + OpenIddict host for a deployment that must ship its issuer with its .NET
installation, or customize it beyond what Keycloak supports at acceptable cost. A standalone .NET
product is the candidate. No such deployment exists. The Supabase exit finished on Keycloak, and
nothing in this repository waits on a second issuer. The review lived only in private notes, which
are being removed now that their work is imported here.
Chosen: no slice. The option is recorded with its start condition and shape, so that it can be picked
up without the notes. **Start condition:** a named consumer whose installation must carry its issuer,
or a lifecycle requirement Keycloak cannot meet at acceptable cost, described by its installer,
operators, persistence, reachable endpoints, first sign-in method and recovery. Building it is a
separate owner decision. **Shape:** a separately deployable host or workload. ASP.NET Core Identity
holds credentials and user lifecycle, and OpenIddict serves OAuth/OIDC with code + PKCE and a signed
access-token format the existing bearer validator accepts. Platform's packages keep trusting
configured issuers through the same provider-neutral seam (ADR-009).
`IdentityAccountsModule` keeps mapping issuer + subject to a host's account and holds no
credentials. Profiles, roles and permissions stay with the apps. One installation has one credential
authority. Two accepted issuers are allowed only during a bounded migration, with per-client trust,
an explicit mapping to the same account where intended, and a date to remove the old trust. **Done
when:** a named deployment installs, starts and restores the host. A representative user signs in,
reaches a real protected action, and is refused for the wrong audience or a missing permission.
Recovery, key rollover and the agreed session revocation are shown, and the consumer still
integrates through Platform's seam.
Rejected: **slicing it now**, which builds and maintains a second issuer for no consumer. **Leaving
it only in the notes**, which loses the start condition once the notes are removed.
Not settled here: which consumer, if any, will be first.
Reversibility: cheap. Nothing is built, and this entry is the whole of it.

### 2026-12-03 — `invite` is journalled, and an account it may have made is adopted only on the owner's word

Context: S16. `invite` creates an account and asks Keycloak to email it, two admin requests that each
commit on their own. Before this, an interrupted invitation left the owner to work out from the Admin
Console whether the account existed and whether a link went out. A create whose answer is lost may
still have made the account, and Keycloak's admin API has no idempotency key to ask it.
Chosen: `invite` is an operation in the reset's journal, of kind `invite`, written before the create
with salted fingerprints of the username and address, no account, and phase `create`; the account's
id is written once Keycloak names it in the create's Location, and the operation moves to `mail`.
From there it is the reset's `mail` phase: `resume` never sends a second email, `resend` asks for one
more, and the operation completes once both credentials are registered. Addresses are kept in lower
case, as Keycloak keeps them. **At `create`**, `resume` needs `--username` and `--email` again, since
the record holds neither; both are checked against the fingerprints. It looks the username up: none
found sends the create again; one found with the same address is reported by id and not adopted, and
the owner continues with `resume ID --account UUID`, checked against both fingerprints; one found
with another address stops the operation and nothing is done to it. A create Keycloak refuses (4xx)
stops the operation; a 5xx, a lost or hung answer, or a success without a Location naming a user of
the realm leaves it at `create`. **Locks**: a new invitation holds its username's lock until it
starts, then its own operation's; later commands on it hold the operation's lock and, once the
account is known, the account's, which is the lock a reset takes. A pending invitation or reset of
the username refuses a new one of either, naming it. A record with no kind, written before this, is
read as a reset.
Rejected: **adopting the account found under the username** on a lost create, which would mail a link
to an account the owner never confirmed was the invitation's. **Deleting it**, which would take away a
subject a consumer may already hold. **Keeping the username or address in the record** to resume
without asking, which would put both in the clear in the owner's state directory.
Not settled here: more than one writer per account, whether `resend` may run while an earlier link
may still be valid, and the link lifetime (S19).
Reversibility: cheap. Records carry their kind; a later version can read these.

### 2026-12-03 — An SMTP failure is an `unknown` email, and S17.1 is amended to say so

Context: S17. S17.1 asked that an SMTP refusal before the message is accepted make `invite` report
`rejected`. Against Keycloak 26.8.1 with a test relay in front of Mailpit, a `550` refusal and a
message taken, delivered and then dropped without a reply both come back from
`execute-actions-email` as the same 500 with the same text; the SMTP reply reaches only Keycloak's
server log. One sent nothing and the other delivered a live link, and the CLI sees no difference.
This holds for any mail server behind Keycloak, Resend included: the 500 is Keycloak's.
Chosen: S17.1 is amended. An SMTP refusal is recorded `unknown`, like any 5xx from the email, and
`rejected` stays for Keycloak's own 4xx (a disabled account, no address), which come before any
SMTP. Production mail stays Keycloak to Resend over SMTP, unchanged. The code already answered this
way; `tests/mail-faults.test.ts` now proves it against a real SMTP conversation.
Rejected: **reporting the refusal as `rejected`**, which would report a dropped reply the same way:
"no link went out" while one is in the member's inbox. **A mail queue on the VPS** between Keycloak
and Resend: Keycloak's hand-off would rarely fail and Resend outages would be retried, but
`acknowledged` would then mean "queued on the VPS", a Resend refusal would become a bounce in a queue
nobody watches, and it is a `deploy/` change that protects only the owner's few invitations today.
**The CLI sending the mail itself**: Keycloak has no stock admin endpoint that returns the action
link, so it needs a Keycloak extension, and it puts a live link in the CLI's hands.
Option, not started: **settling an `unknown` from Resend's list of sent emails**, matched by
recipient and time. It needs a Resend key that can read, broader than the sending-only key the realm
holds, and "Resend has no record yet" is still not proof. Start condition: the first real `unknown`
email in use.
Not settled here: whether `resend` may run while an earlier link may still be valid (an `unknown`
email is exactly that case), and the link lifetime (S19).
Reversibility: cheap. The outcome mapping is one function; the slice text records the amendment.

### 2026-12-03 — Assistants sign in to the operators realm with one public client each, and only `dashboard:read` names the MCP audience

Context: The Dashboard's MCP endpoint is to be reachable from Claude and ChatGPT connectors as the
owner. Each connector runs an OAuth authorization-code flow against the endpoint's authorization
server, and the Dashboard checks every call's access token itself (issuer, audience, scope, subject,
expiry, signature). The operators realm had one client, `dashboard`, with no audience for the
endpoint and no consent, and it advertised `offline_access`, which Claude asks for whenever discovery
lists it.
Chosen: one pre-registered public client per assistant, `claude` and `chatgpt`, each standard flow
with PKCE S256 only, asking the operator's consent, its redirects the vendors' own callbacks. An
optional client scope, `dashboard:read`, held only by those two clients, puts the endpoint's audience
(`IDP_DASHBOARD_MCP_AUDIENCE`) in the access token alone and the scope in its `scope` claim; `check`
fails if any other client or scope names that audience. The built-in `offline_access` scope is
deleted from the realm, so an assistant's refresh token lives and dies with the owner's SSO session
(2-hour idle, 10-hour maximum) and revoking that session ends the connector. Discovery stays public,
as it already was through the proxy. `dashboard` is unchanged.
Rejected: **one shared client for every assistant**, which makes the assistants indistinguishable in
consents, events and revocation, and must list every vendor's redirects on one client. **Dynamic
client registration**, which lets anyone who reaches the realm register a client and puts a writable
registration endpoint on the internet for two known vendors. **Putting the MCP audience on
`dashboard`**, which would make every Dashboard session token valid at the endpoint. **Keeping
`offline_access`**, which gives a connector a token that outlives sign-out and survives every
session revocation short of a reset.
Not settled here: whether ChatGPT accepts a public client; if it insists on a secret, `chatgpt`
becomes confidential and the rest stands.
Reversibility: cheap. The clients and the scope are definition entries `configure` creates and
removes.

### 2026-12-03 — An enrolment link lasts 24 hours, in both realms, however it is sent (S19)

Context: S19 waited on the owner's choice of how long an unused enrolment link stays valid. Nothing
set it, so links lasted Keycloak's default for links an administrator sends, 12 hours. The 2026-11-29
review proposed 15 minutes. A member whose link runs out asks for a new one through `resend`.
Chosen: 24 hours (the owner, 2026-12-03), one value for both realms and for invitation, `resend` and
reset links alike. `LINK_LIFESPAN_SECONDS` in `src/members.ts` owns it. Every `execute-actions-email`
the CLI sends asks for it as `lifespan`, so the request, not the realm, fixes a CLI link's lifetime.
`loadDefinition` makes it each realm's `actionTokenGeneratedByAdminLifespan`, so a link sent from
the admin console lasts as long, `configure` writes it, and `check` names a realm that differs. A
definition file that sets the value itself is refused, so it has one owner.
Rejected: **15 minutes** (the review's proposal), **1 hour**, and **keeping the 12-hour default
written down**, the alternatives put to the owner; each is a shorter window if an email is
intercepted or forwarded, against more resends for a member who opens the email late. **Setting
only the realm's lifetime**, which a request naming its own `lifespan` overrides. **Writing the value
into each realm file as well**, which gives it two owners that can disagree.
Reversibility: cheap. One constant, then `configure` against each realm; links already sent keep the
lifetime they were sent with.

### 2026-12-03 — An earlier enrolment link keeps working for its 24 hours; a new email invalidates nothing (#427)

Context: S18 and S20 recorded what Keycloak 26.8.1 does with links already out. Two unspent links to
one account (an `invite`, then a `resend`) both enrol, in either order. An invitation link left
unspent enrols after a `reset` of the account, and a passkey registration already open when a reset
runs completes after it. The 2026-11-30 reset decision left open whether `resend` may send while an
earlier link may still be valid, and S18 and S20 left open how a link or registration from before a
reset should behave.
Chosen: accept Keycloak's behaviour, bounded by the link lifetime (the owner, 2026-12-03). Every link
the CLI sends, a reset's included, goes to the one address on the account, so an earlier link is in
the same mailbox as the new one. Invalidating it would protect against no one the new link does not
already reach. An earlier link, and a registration opened from one, keep working until the link's
24 hours run out (S19); after that Keycloak refuses them (#431). A new email by itself invalidates
nothing, and the runbook says so beside `resend` and `reset`. Nothing in `src/` changes.
Rejected: **only the newest link works**, by revoking earlier action tokens on every send. Nothing
in the CLI or the realm definition revokes an outstanding action token, so it means building and
proving a revocation mechanism (a custom provider, or changing what the token is bound to), for a
mailbox the new link reaches anyway.
**A reset ends the account's earlier links**, the same mechanism with the same answer.
Reversibility: cheap to tighten later. A provider that revokes earlier tokens can be added without
touching the journal, and S18 and S20's tests would then be inverted to prove it.

### 2026-12-03 — The owner operations have one writer: the owner, from one machine and one state directory (#430)

Context: the 2026-11-30 reset decision journals each operation in a state directory and takes a lock
file per account. The locks keep two commands sharing one state directory apart; they do not
serialize another state directory, another machine, or the Admin Console. #430 asked who may run the
commands and make overlapping administrative changes.
Chosen: one writer (the owner, 2026-12-03). Only the owner runs `invite`, `reset`, `resume` and
`resend`, from one machine with one state directory (`--state DIR` or `IDP_STATE_DIR`). The owner
makes no Admin Console change to an account while an operation on it is unfinished; `status` lists
the unfinished ones. That fits the platform as it is: one VPS, one owner. A lost state directory
loses the records, not the accounts: the owner starts a new one and reads each affected account in
the Admin Console. One that has enrolled needs nothing. One that is enabled with no credentials, or
with only one of a passkey and codes, gets a new `reset` from the new directory, which sends one
link. One left disabled by an interrupted reset is refused by `reset` (it cannot tell that from a
suspension), so the owner enables it in the Admin Console once sure it is not a suspension, then
runs `reset`, which disables it again and redoes the revocation. The runbook names the steps.
Rejected: **several writers with shared coordination** (a lock held in Keycloak, or a shared journal),
which needs a lease, fencing across restarts and lost acknowledgements, and a proof that competing
commands cannot overlap, for a platform with one operator.
Reversibility: moderate. A second operator would need the coordination rejected here before they ran
a command; until then the limit costs nothing.

### 2026-12-03 — A member may delete their last credential; the owner reset is the way back (#432)

Context: Keycloak 26.8.1 lets a signed-in member delete any of their credentials, their only one
included (`kc_action=delete_credential:<id>`), after a confirmation page. A member who deletes their
last passkey with no recovery codes left cannot sign in. `tests/account.test.ts` recorded this
without accepting it.
Chosen: keep Keycloak's behaviour (the owner, 2026-12-03). Recovery codes are a usable credential, so
a member who deletes their passkey while codes remain still signs in with a code; that is not a
lockout. A member who deletes every credential asks the owner, who runs `reset`: the account and its
subject stay, the member re-enrols through the new link, and signs in as the same `sub` with the same
audience and scope (`tests/account.test.ts`, #432).
Rejected: **refusing the deletion of the last usable credential**, which needs a custom required
action or provider in place of Keycloak's, and leaves a member who wants to stop using a lost
passkey unable to remove it.
Reversibility: cheap. A provider that refuses the last deletion can be added later; the test would be
inverted.

### 2026-12-03 — A partial enrolment stops the operation for the owner, who decides per account

Context: #431 found that a passkey registration open as its link expires is stored, the recovery
codes that follow are refused, and the passkey signs in on its own. The operation reads that as a
partial enrolment: it stops, and `resend` sends nothing.
Chosen: keep the stop (the owner, 2026-12-03). The owner looks at the account and decides: leave the
passkey, or run `reset` to remove it and send a new link. Nothing removes it automatically.
Rejected: **removing the passkey and sending a new link automatically**, which acts on an account
whose member may be mid-way through enrolling again, without the owner seeing it. **Treating a
passkey alone as complete**, which leaves the member without recovery codes and without being told.
Reversibility: cheap. The verdict is one rule in `src/reset.ts`.

### 2026-12-03 — G3's set archives to `design/g3/`; each inbound citation is repointed to the set that holds it

Context: G3 is complete (S1–S20 shipped), and the owner has started G4's brief. The 2026-08-21
convention (`../g2/90-decisions.md`) archives a completed set on completion, and the 2026-11-01 entry
(`../d5/90-decisions.md`) keeps the five root `unit/document/*` units as role slots. Repointing found
that many explicit `design/<doc>.md` citations in `workloads/game-service/` had named G2 content since
G2's own archive: the two-instance proof, the retention horizon, the startup migrations, S12.6/S12.7
and "Provisioning the store" live in `../g2/`, not in this set. Two more named G1's and D5's logs. No
`design/state/` decision record names a G3 document, so no `StatedIn` changes.
Chosen: the five documents move to `design/g3/`, links re-based for the extra depth, and the root
returns to stage 0. Five units `unit/document/g3-*` are anchored at the moved files; the root slots
name G3's as their last occupant. Each explicit inbound citation is repointed to the set that
actually holds what it cites — `design/g3/`, `design/g2/`, `design/g1/` or `design/d5/` — found by
searching each archived set for the cited heading or date, rather than all to `design/g3/`. The
roadmap's `lastArchivedLedger` becomes `design/g3/30-slices.md`. Left as written: bare-filename
citations; the role-slot paths in `AGENTS.md`, `agent.md`, `build/`, `tools/`, `.claude/` and the
design-state units; `design/redteam/`, which records its target as it was reviewed; and the frozen
release snapshots under `workloads/game-service/tests/fixtures/`, which must stay byte-for-byte what
shipped.
Rejected: **repointing every citation to `design/g3/`**, the mechanical reading of the convention;
it would turn each stale G2 citation into a wrong G3 one that looks current. **Leaving the stale
citations at the root**, which would have pointed them at G4's documents once its brief and design
land.
Reversibility: cheap. Moving the files back and reversing the repointing restores the layout; the
`g3-` units are additive.
