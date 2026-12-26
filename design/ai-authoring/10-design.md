# Design — AI-assisted authoring

**Document status:** Design, not approved for building. Derived from [`00-brief.md`](00-brief.md) as
ruled on 2026-12-26 (`RT-` numbers point at [`red-team-2026-12-26.md`](red-team-2026-12-26.md)).
Each **recommendation** here is logged in [`90-decisions.md`](90-decisions.md) with what it
rejected. Lines marked *owner ruling* are the owner's.

## World-map needs no engine change

Checked on 2026-12-26 against the vendored engine 0.20.0, through its own validator and session
layer (not through a running game-service).

- The publish route already takes a `world-graph` campaign as content. No source builder is needed.
  The package root also exports `buildWorldGraphCampaign`, although `./authoring` does not.
- The built-in world-graph campaign starts and accepts moves.
- The engine ships a JSON schema for campaigns that covers `world-graph`.

**The engine's validator alone is not enough.** It accepted each of these edits to the built-in
campaign:

| Edit | What happened | Schema |
|---|---|---|
| A guest need without its drift curve | A move threw | refuses it |
| A guest type without its cash range | A move threw | refuses it |
| An objective with a metric kind that does not exist | It played on | refuses it |
| A starting balance below zero | The game had ended before the first move | accepts it |

So the platform adds two checks of its own, the schema and a trial play. Publishing today runs
neither, for any member.

Three edits do not exhaust the gaps. A campaign can pass the schema, the validator and a trial play
and still fail later in a game. That risk stays.

## Parts

```text
member's AI client ──MCP──┐
                          ├─► authoring service ──► game-service ──► check workload
member's browser ─────────┘        │
                                   └─► model provider (the web page's generation only)
```

- **game-service** gains operations to check, publish, report a publication's state and read the
  member's own packs. It decides whether content passes. The engine stays in its codebase.
- **check** is a second workload built from game-service's engine and check code. It has no database,
  no keys and no network route except from game-service. It runs one candidate per worker process.
- **authoring** is a new .NET workload in this repository, built on Platform's hosting, sign-in,
  identity, MCP and persistence packages. It owns the web page, the MCP server, generation, money,
  member keys, candidates and its own database. It sits behind its own edge in `PassThrough`.
- **The identity provider** gains two clients, below.

**Recommendation: a separate workload, not more game-service.** Model keys, spend and calls that
run for minutes stay out of the process that serves play.

## Authority (RT-02, RT-D01)

An AI client holding an ordinary member token could call every account route, including changing
visibility and deleting the account. So it never holds one.

- **The AI client's token is for the authoring MCP server only.** It comes from a pre-registered
  public Keycloak client whose audience is that server. game-api does not accept the audience, and
  the authoring service never forwards the token. The member enters the client id when adding the
  connector. **Recommendation:** pre-registration, not Keycloak's client-metadata support, which
  its [MCP guide](https://www.keycloak.org/securing-apps/mcp-authz-server) marks experimental.
- **The web page** signs in through its own confidential client.
- **The authoring service speaks to game-service with its own signing key.** It takes the member
  from the signed assertion, never from a request body.

### Which authority signed survives to the authorization check

Today `verifyHandoff` returns an `OwnerKey` and nothing else, so game-service cannot tell one signer
from another. It changes as follows.

- **Two separate trust sets**, each with its own key directory, issuer and audience: the edge's and
  authoring's. Startup refuses if a key, a key id or an issuer appears in both. With no authoring set
  configured, no authoring request verifies.
- **The verifier returns a principal**: owner, tenant and authority (`member` or `authoring`). The
  authority comes only from which trust set verified the signature, never from a claim.
- **An authoring assertion names its tenant**, which must equal the tenant game-service serves. The
  owner is the member's exact `OwnerKey`.
- **One gate sits before routing**, and refuses by default. An `authoring` principal reaches only
  the list below. Anything else answers as an unrouted path does, so a route added later is refused
  until it is listed.

| Allowed to `authoring` | Further limit |
|---|---|
| New routes under `/authoring/`: check, publish, publication state, own packs, own pack version | The member's own packs only |
| `create-session` | Only a campaign provided to this member by a pack the member owns |
| `get-scene`, `get-view`, `get-strings`, `preview-action`, `submit-action`, `resume-session` | Only the member's own session, on such a campaign |

So it reaches no `/account` route (upload, visibility, pin, deprecation, sharing code, usage,
deletion), no owner route, no catalogue or report route, no `/mcp/` route, and no other game
operation. **The configured platform owner is no exception:** owner routes require the `member`
authority as well as the owner's `OwnerKey`.

MCP tool names and descriptions are not a control. The gate is.

**A compromise of the authoring service can write private packs, publish new versions of members'
visible packs to their players, and start and play games on any member's own campaigns, using that
member's start quota.** That is the cost of this shape.

## Checks and publishing

### Candidates (RT-03, RT-D02)

`check` takes a whole pack. The authoring service sets the pack id (a new one for a new pack) and the
next version, stores those bytes and returns a **candidate id** with the findings. `publish` takes
the candidate id and nothing else, and every check runs again on the stored bytes.

A candidate is immutable and records: **tenant, `OwnerKey`, content digest, target pack, expected
revision, visibility and pin as the author was shown them, and expiry.**

**A candidate id grants nothing.** Every read of a candidate, its findings, its publish result or its
receipt is looked up by tenant, owner and id together. Another member's or tenant's id answers
exactly as an id that does not exist, whether or not its pack was ever published.

### Identifiers (RT-D04)

Refusing a campaign id that some other pack uses would tell a member that an unseen pack exists.
So the refusal is gone.

- **New pack ids and new campaign ids are minted by the authoring service**, random with 128 bits, in
  a reserved format. The member or model writes the ids it was given.
- `check` refuses a new campaign id that was not minted for this member. game-service refuses a new
  id outside the reserved format, so no built-in can be overridden.
- **The only collision test is against what the publisher can already see**, so its answer tells
  them nothing new. No invisible pack is consulted.

A new private pack is visible to its publisher alone, so it cannot change what anyone else resolves,
and nothing hidden from them can make it fail. This changes no G5 invariant and no owner ruling.

The ordinary upload route still answers `pack_id_taken` for an unseen pack's id (G4 invariant 134).
That is existing behaviour, not changed here.

### The checks, in order

1. Size (the existing 1 MiB body limit) and pack shape. Only the supported fields: `id`, `version`,
   `kindId`, `campaigns` and `strings`.
2. The engine's campaign JSON schema.
3. The engine's validator.
4. **Playable** (RT-01):
   - **story:** every ending is proven reachable;
   - **simulation and world-map:** a game starts, has not already ended, and accepts a set number of
     moves without error.

**An undecided story check fails** *(owner ruling, 2026-12-26)*. The search stops at 50,000 states and
then answers `unknown` for what it has not found. On the engine's own `hollow-moon` story it took 16
seconds and about 1.2 GB of memory, and left one of two endings `unknown`.

### Keeping checks away from play (RT-07, RT-D07)

- Checks run in the **check workload**, under its own container CPU and memory limits, so a search
  cannot take the memory or processor play needs beyond what that limit grants.
- **Per worker:** one candidate, a memory ceiling and a wall-clock limit. Defaults to start from:
  2 GB and 60 seconds.
- **Aggregate:** a fixed number of workers (start with one) inside the container limit, a bounded
  queue (start with eight) and a longest queue wait.
- **Admission:** one check or publish per member running or queued. A full queue answers
  `check_busy`, which is retryable and is not a failed check.
- **Cancellation:** a caller that gives up removes its queued check, or kills its worker.
- **Candidate storage:** per member, 20 candidates and 20 MiB; in total, 500 MiB. At the member's
  limit the oldest candidate with no publish in progress is removed. At the total limit `check` is
  refused. Candidates expire after 30 days (recommendation), swept daily.
- **The activation lane is never held for these checks.** They depend only on the candidate's bytes.
  Publish runs them first, then enters the lane for G5's own validation, which is unchanged.

All numbers are settings. The host's spare capacity has not been measured, and must be before build.

### What publish does

The order is fixed: authorize, replay, checks, then the activation lane.

1. **Replay.** The same pack, version and digest, already committed, returns the first receipt
   (G4 invariant 133, RT-13). Nothing below runs, so a retry is never refused as a conflict or
   because checks are busy. It is tested again inside the lane.
2. **Checks**, outside the lane.
3. **In the lane**, before G5's validation:

| Case | Answer |
|---|---|
| Publisher suspended | `publishing_suspended`, read again here |
| A new pack | Published `private`. The route has no visibility parameter |
| An existing pack that is not the member's | `pack_id_taken`, as today |
| Pack taken down | `pack_taken_down` |
| Latest publish sequence differs from the expected revision (RT-11) | `version_conflict` |
| Visibility or pin differs from what the author was shown | `state_changed` |
| The latest or current version has anything outside the supported fields (RT-D08) | `unsupported_pack` |
| A campaign the latest version has is missing | `campaign_removed` (see *Owner questions*) |
| A campaign the pack did not have, in a pack that is not private | Refused, so a new campaign never starts visible to others |
| Otherwise | G5 publishes it, keeping the pack's visibility (owner ruling) |

### The revision is the publish sequence, not the playable version (RT-D03)

G5 keeps them apart: a pinned pack's current version is its pin, and a publish still takes a new
precedence (invariants 170 and 171). So the **expected revision is the pack's latest publish
sequence**, which G4 and G5 already derive from the version rows.

- Reading a pack for revision returns the **latest publish**, its revision, the visibility and the
  pin. An older version can be read as a starting point; the expected revision is still the latest.
- Two revisions from one base: the first publishes and moves the sequence, the second conflicts,
  pinned or not.
- Every ordinary route that publishes (upload, import) moves the sequence, so it is caught.
- A pin, unpin or visibility change moves no sequence and no precedence. It answers `state_changed`,
  because what publishing would do has changed. The author reads again and re-checks.
- All of this is read in the activation lane, which also serializes those changes (invariant 190).

**A new version of a visible pack reaches its players as soon as it publishes.** An AI client can do
that on its own. A publish to a pinned pack adds the version, the pin stays current, and the result
says so. Older versions stay.

### Content the first release cannot write (RT-D08)

Existing packs can carry `dependsOn`, `attachments` or `experimentGate`. Authoring cannot write
them, so **it refuses to revise such a pack**, at the read and again in the lane. The pack is
untouched. Preserving those elements would be added scope and is not proposed.

### Committed is not the same as live (RT-D06)

The catalogue commits first and activates second (G5 control flow 7). So authoring tracks them apart.

| State | Meaning |
|---|---|
| Not committed | Nothing was written |
| Committed, live | The version is its pack's current version and serving |
| Committed, held | Stored, but the pack is pinned to another version |
| Committed, activation pending | Stored; its campaigns are paused until a reload succeeds (invariant 195) |
| Committed, superseded or taken down | Stored; a later change replaced or withdrew it |
| Unknown | The commit's outcome is not known yet |

- game-service answers **publication state** for a pack, version and digest from what is stored and
  what the current snapshot serves. While a reload is owed and fails, it answers `unknown`.
- **The receipt's `live` field is never used as current state.** It is what was stored with the
  commit.
- Before calling publish, the authoring service writes a **publication record**: candidate, pack,
  version, digest. It keeps that record after the candidate expires.
- **After a lost or unknown reply** it asks for the state. If that is not committed, it sends the
  same bytes again, which is safe. The candidate's bytes are kept while the outcome is unresolved.
- **A retry after expiry** answers from the publication record. An expired candidate that was never
  sent to publish answers `candidate_expired`.
- Publishing adds versions and epochs and changes none. Existing sessions keep the resolution they
  started with, and replay as before (G5 invariant 194).

**An existing inaccuracy, not fixed here:** `publishNow` stores the receipt with `live` set before
activation runs, so a replayed receipt can say `live: true` where the first answer said `false`, or
after a later change. The design above does not depend on it.

## The member's own AI client

The MCP server offers: read the format for a kind (schema, one example, writing notes), get new ids,
check, publish, publication state, list my campaigns, read one of my packs (the start of a new
version), and play. It offers nothing that changes visibility or deletes.

The platform pays nothing for this route and cannot know what the client sends its provider.

## The web page's generation

A run is stored and resumable, one at a time per member:

```text
described → generating → checking → publishing → published, or activation pending
                ▲            │           └─► outcome unknown → reconciled by publication state
                └── repair ──┤
                             ├─► needs clarification
                             └─► failed, with the reason           cancelled: from any state
                                                                   before publishing
```

- **Tries (RT-10).** Three model calls a run, counting answers to a clarification *(owner ruling,
  2026-12-26)*. After the last, it says why and publishes nothing.
- **The model's output is not schema-constrained.** Structured outputs do not take recursive
  schemas, and campaign conditions are recursive. The checks are the gate.
- **Providers** *(owner ruling, 2026-12-26)*: Anthropic and OpenAI. The owner's account is
  Anthropic's. A member's own key may be for either. One narrow interface sits over the two
  official C# SDKs, and the checks are the same for both.
- **Model** *(owner ruling, 2026-12-26)*: `claude-sonnet-5-6` on the owner's account. The OpenAI
  model is a setting, chosen when it is built.
- **Privacy (RT-08).** The page says, before the first run, that the description and any campaign
  being revised are sent to the provider in use, Anthropic or OpenAI. It states that provider's
  retention terms, checked for each model when it is built.
- **Playing** *(owner ruling, 2026-12-26)*. The page has a plain play view that starts and plays
  the member's campaign through the same play operations. This repository has no other web player
  for game-api packs.

## Money (RT-04, RT-05, RT-D05)

**Caps** *(owner ruling, 2026-12-26)*: $10 a UTC month per member and $50 in total. The owner's own use
has no per-member cap and counts toward the total. A member's own key is under no money cap.

- **Every billable request is an attempt with a durable identity**: run and attempt number, unique.
  A run has at most three, counting failed and unknown ones.
- **Reservation is one transaction.** It locks the month's total row, then the member's month row,
  adds settled spend and open holds, and writes the attempt with its hold only if both caps still
  hold. All reservations therefore serialize.
- **The hold is an upper bound.** Input: the request's size in bytes, counted as tokens, plus a fixed
  allowance. Output: `max_tokens`, which includes thinking. Both at list price. The request uses no
  tools, no prompt caching, and the standard service tier and routing, so no price modifier applies.
- **Send once.** A worker marks the attempt `sent` before the request leaves. An attempt found still
  unsent after a crash is released. A sent attempt is never sent again.
- **Settlement happens once**, from `sent` to one final state, so repeating it changes nothing.
  Reported usage settles at actual cost. A definite rejection that is not billed settles at zero.
  Anything else (timeout, dropped connection, server error, restart) is **unknown and counts the
  whole hold**.
- **The provider SDKs' own retries are set to zero**, and no HTTP retry handler sits on the provider
  client. A retry is a new attempt with its own reservation.
- **The month is the UTC month of the reservation**, by the database clock. A call that ends in the
  next month still counts in the month that held it.
- **No automatic model fallback on the owner's account.** A refusal by the model ends the run.
- Prices are settings, and a model with no price cannot be called.

At a 64,000-token output limit, a typical try on `claude-sonnet-5-6` would hold about $0.65 to $1.
Revising a pack near 1 MiB would hold about $2.75, so three tries about $8.25. These are list-price
estimates, not measured runs.

## Members' own keys (RT-06)

- Encrypted with AES-GCM under a deployment secret, bound to the member's identity, never returned
  to any client, deletable.
- A run fixes who pays when it starts, naming the stored key and its version. A failing key fails the
  run. **Nothing falls back to the owner's account or to another key.**
- Keys are never logged, and provider errors are cleaned before they are stored or shown.
- Losing or rotating the deployment secret without re-encrypting means members enter keys again.

## Cancelling, deleting and revoking (RT-D09)

Every worker holds a lease with a fencing token. Each write it makes, and each send, is conditional
on the token, the run not being cancelled, the member's **data generation** and, for a member's key,
that key's version.

| Event | Effect |
|---|---|
| Key deleted | Its runs are cancelled. No new call uses it. A call already sent cannot be recalled; its result is discarded |
| Key replaced | Runs on the old version fail. None moves to the new key |
| Run cancelled | No new call and no publish. A late result is discarded; its money still settles |
| Cancel after publishing began | Too late: the answer says so and gives the publication state |
| Authoring data deleted | The data generation advances first, so a stale worker's writes fail. Runs, descriptions, candidates, publication records and keys are removed |
| Publishing suspended | Publish is refused in the lane, whatever stage the run reached |
| Authoring's key removed from game-service | All authoring requests fail |
| Worker restarts | It reclaims the lease with a new token. A `sent` attempt is settled as unknown, never resent. A run older than 24 hours fails |
| Sign-in expires | **The run continues and may publish** (deliberate, unlike the rows above) |

- **Money records survive data deletion** until their month ends, so deleting cannot reset a cap.
  They hold identity, month and amounts, no content. After the month the identity is removed
  (recommendation).
- **Deleting the gameplay account (`DELETE /account`) is not deleting authoring data.** It leaves
  packs (invariant 163) and cancels no run. Authoring data has its own delete action on the page.
  Published packs are not authoring data and stay.
- A member disabled at the identity provider is not noticed by a stored run. The 24-hour run limit
  bounds it.

## Limits for everyone (RT-07)

Settings, per member per hour: generation runs, checks and publishes, plus the admission limits
above. They apply to both routes, with or without a member's key. The existing live-packs limit
applies to published campaigns.

## Failure modes

| Failure | Effect |
|---|---|
| A check times out or runs out of memory | That check is refused; play is unaffected |
| The check workload is down or full | Checks and publishes answer `check_busy`; play is unaffected |
| game-service is down | The candidate and publication record are kept; publishing again is safe |
| The authoring service restarts during a model call | The attempt counts its whole hold; the run fails |
| The provider is down or rate limits | The run fails; only what was billed or unknown counts |

## Acceptance scenarios

| # | Given and when | Then |
|---|---|---|
| A1 | An authoring assertion calls upload, visibility, pin, deprecation, sharing code, `DELETE /account`, each owner route, `/mcp/call-tool`, and a game operation not listed | Each answers as an unrouted path and nothing changes |
| A2 | An authoring assertion carries the platform owner's `OwnerKey` | Owner routes still answer as unrouted |
| A3 | Another member, and a member of another tenant, use a candidate id, including one never published | Same answer as a nonexistent id; no content, findings or receipt |
| A4 | Two revisions from one base, on a pinned pack; also with an unpin between check and publish | One publishes, the other `version_conflict`; the unpin case answers `state_changed`; the pin and precedence follow G5 |
| A5 | The member changes visibility after check | `state_changed`; nothing is published; a re-check publishes under the new visibility |
| A6 | A member tries to probe for another's private campaign or pack id through check and publish | They cannot name one: unminted ids are refused identically whether or not they exist |
| A7 | Concurrent runs with the member, then the total, one hold short of the cap | Only reservations that fit are written; no call is made without one |
| A8 | A provider timeout, a 5xx and a crash after send | One request each, the whole hold counted, no SDK retry, settlement repeated changes nothing |
| A9 | Commit succeeds and activation fails | State is activation pending, not published; after reload it is live |
| A10 | The publish reply is lost and the client retries | The first receipt; one version row |
| A11 | Retry after the candidate expired, published and never published | The recorded result; `candidate_expired` |
| A12 | Story searches fill every worker and the queue | Further checks answer `check_busy`; play latency and memory stay within the deployment's limits |
| A13 | Revise a pack with `dependsOn`, `attachments` or `experimentGate` | `unsupported_pack`; the stored pack is byte-for-byte unchanged |
| A14 | A member deletes their key during a generating run | No further call with it, no publish, no call on the owner's account |
| A15 | Cancel, and data deletion, while a stale worker is still running | Its writes are refused; nothing is recreated or published |
| A16 | A session started before an authoring publish, then played and replayed | Same resolution and history; older versions still listed and pinnable |

## Not designed here

Exact schemas and routes (the contract), slicing, the page's look, and the deploy configuration.

## Owner questions

**May an AI revision remove a campaign from an existing pack?** Removing one from a visible pack
withdraws it from players. **Recommendation:** no; refused, as written above, until ruled. The member
can still do it by uploading.

The rulings of 2026-12-26 are marked above and logged in [`90-decisions.md`](90-decisions.md).
