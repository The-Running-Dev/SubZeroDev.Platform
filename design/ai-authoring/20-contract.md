# Contract — AI-assisted authoring

Grows a section with each slice of [`30-slices.md`](30-slices.md). Types and signatures are in the
tree; what is here is what the tree cannot say.

## S1 — the authoring trust set

| Setting | Meaning |
|---|---|
| `GAME_SERVICE_AUTHORING_KEYS_DIR` | One P-256 `<key id>.pem` per key, as for the edge's set |
| `GAME_SERVICE_AUTHORING_ISSUER` | The assertion's `iss` |
| `GAME_SERVICE_AUTHORING_AUDIENCE` | The assertion's `aud` |

- All three or none. None means no assertion can carry the `authoring` authority.
- A key, key id or issuer also in the edge's set stops startup.
- An authoring assertion is the edge's handoff assertion (`design/g3/20-contract.md`) plus `tid`,
  the tenant, which must be the one tenant game-service serves. Without it the refusal is
  `wrong_tenant`, answered as every other refusal is.
- Clock tolerance and lifetime bound are the edge set's.
- The authority comes from the set whose key id verified. No claim can set it.
- `authoring` is refused ahead of routing with the unrouted answer. A route reaches it only by being
  named in that gate.

## S2 — the check workload

`POST /check` with `{ "admissionKey": string, "pack": { id, version, kindId, campaigns, strings } }`.
The admission key names the member; one check per key is running or queued.

| Status | Body | Meaning |
|---|---|---|
| 200 | `{ passed, findings: [{ code, campaignId?, detail? }] }` | The verdict |
| 422 | `check_refused`, `reason` | Out of time or memory: this candidate is refused |
| 503 | `check_busy` | Retry; nothing was checked |
| 413 | `pack_too_large` | Over 1 MiB |
| 400 | `request_malformed` | |

- Findings stop at the first stage that fails: shape, schema, engine validator, then play.
- A simulation or world trial takes 20 moves. A game that ends by playing before then passes; one
  that is over at the start, throws, or accepts no move fails.
- One seed is used, so the same candidate gets the same verdict.
- The limits are starting values. The host's spare capacity is unmeasured.

## S3 — the authoring routes

`POST /authoring/check`, `/authoring/publish` and `/authoring/publication`, each with `{ "pack": … }`
and nothing else. The pack is what authoring writes: `id`, `version`, `kindId`, `campaigns`,
`strings`. It is stored with an empty `dependsOn`. Errors are `{ code, correlation }`.

| Route | Answer |
|---|---|
| check | The check workload's report, with S2's refusals |
| publish | 201 and the publish receipt; 200 for a replay; else a refusal |
| publication | `{ state }`: `not_committed`, `live`, `held`, `activation_pending`, `superseded`, `taken_down`, `unknown` |

- Pack and campaign ids are `ai-` and 32 lowercase hex digits. Check reports another as the finding
  `id_not_reserved`; publish answers 422 with that code.
- Publish answers, besides the upload route's refusals: `pack_check_failed` (422, with findings),
  `publishing_suspended`, `version_conflict` (the pack already has a version) and
  `campaign_id_taken` (a campaign the publisher already sees).
- A replay is answered before the checks, so it needs no check workload.
- The publication question carries the pack, not a digest, so no caller has to reproduce the
  catalogue's canonical digest. The authoring service keeps the bytes while an outcome is unresolved.
- Another member's publication answers `not_committed`.
- `GAME_SERVICE_CHECK_URL` is the check workload's address. Without it, or when it cannot be
  reached, check and publish answer `check_busy`.

## S4 — revising and playing

`POST /authoring/packs` with `{}` lists the member's own packs: `packId`, `kindId`, `revision`,
`currentVersion`, `pinnedVersion`, `visibility`, `takenDown`, `supported`, `versions`, `campaigns`.

`POST /authoring/pack` with `{ packId, version? }` answers one version in the form authoring writes
(`pack`), with `version`, `latestVersion`, `versions`, `revision`, `visibility`, `audience` and
`pinnedVersion`. `revision` is the latest publish sequence whichever version is read. `audience` is a
token of the visibility and its recipients, which are not sent. Another member's pack answers
`unknown_pack`; also `unknown_version`, `pack_taken_down` and `unsupported_pack`.

A revision is `/authoring/publish` with `{ pack, expect: { revision, audience, pinnedVersion } }`,
the three as the read answered them. Without `expect`, publish creates a pack, as in S3. It answers
S3's refusals and, in the activation lane:

| Code | Meaning |
|---|---|
| `version_conflict` | Something published since; also `expect` for a pack that does not exist |
| `state_changed` | The visibility or pin differs |
| `unsupported_pack` | The latest or current version holds `dependsOn`, `attachments`, `experimentGate` or another member authoring does not write (an empty `dependsOn` or `attachments` is not held) |
| `campaign_removed` | A campaign of the latest version is missing |

- A new campaign may be added. It takes the pack's visibility.
- The visibility and pin stand. The receipt of a publish to a pinned pack also carries
  `pinnedVersion`.
- The reserved format applies to ids the pack does not already hold, so a pack made by upload keeps
  its own.

`authoring` also reaches `/v1/create-session`, `get-scene`, `get-view`, `get-strings`,
`preview-action`, `submit-action` and `resume-session`, with the member's own quota. The campaign,
named or the session's, must be provided to the member by one of their own packs; otherwise the
answer is the unrouted one. A session the member does not hold answers `unknown_session`.

## S5 — the authoring service's candidates

`workloads/authoring`. No HTTP route yet; the operations the MCP server and the page will call:

| Operation | Answer |
|---|---|
| Mint | Up to 20 ids in the reserved format, recorded for the member |
| Check (`pack`, or `pack` and the pack it revises with what the author was shown) | The check report, with `candidateId`, `packId`, `version`; or `id_not_minted` findings and no candidate |
| Publish (`candidateId`) | game-service's receipt or refusal; `outcome_unknown`; `candidate_expired` |
| State (`candidateId`) | game-service's publication state |

- The service sets the pack id and version. A new pack is `1.0.0`; a revision raises the latest
  version's last number past every version held.
- A candidate id another member or tenant holds answers `unknown_candidate`, as one never issued.
- `candidate_limit` and `candidate_store_full` refuse a check the quotas cannot take.
- A publish with no readable answer is sent again, same bytes, on the next call, even past expiry.

## S6 — the MCP server

The authoring service serves MCP at `/mcp` (streamable HTTP). It composes as `Operated`, with a
durable audit of every tool call.

- **Token:** a bearer token from the member realm's `authoring-assistant` client, verified by
  `Platform:Identity:Bearer:Assistant`. Without one, `/mcp` answers 401 with
  `WWW-Authenticate: Bearer resource_metadata="…"`, and
  `/.well-known/oauth-protected-resource/mcp` names the resource and the realm (RFC 9728).
- **Member:** the token's issuer and subject, in game-service's one tenant.
- **Tools:** `authoring_format`, `authoring_new_ids`, `authoring_check`, `authoring_publish`,
  `authoring_publication_state`, `authoring_list_packs`, `authoring_read_pack`, `authoring_play`.
  A refusal is a tool error whose text is the JSON `{ code, … }`.
- **Hourly limits** per member (`Authoring:HourlyLimits`): `Checks` 30, `Publishes` 10,
  `IdRequests` 60. Over one, the answer is `hourly_limit`. Replaying a finished publish, or sending
  one again to resolve a lost answer, is not counted.
- **game-service** `/authoring/format` with `{ kindId }` answers `{ kindId, notes, example,
  campaignSchema }`, or `unknown_kind`. `kindId` is `story-graph`, `simulation` or `world-graph`.

## S7 — platform-paid generation runs

No route serves these yet; the web page (S8) calls them.

- **Start** `{ description, kind, revises? }`: `description` up to 4000 characters, `kind` a
  campaign kind (taken from the pack when revising). Answers `runId`, or `run_in_progress`,
  `hourly_limit` (`Authoring:HourlyLimits:Runs`, 5), `generation_unavailable` (no API key).
- **View** answers `{ runId, state, reason?, question?, result? }`. `state` is `generating`,
  `needs_clarification`, `publishing`, `published`, `activation_pending` or `failed`.
- **Answer** `{ runId, answer }` resumes a run that asked a question, else `not_waiting`.
- **Failure reasons:** `tries_exhausted`, `member_cap`, `total_cap`, `model_refused`,
  `provider_rejected`, `provider_busy`, `run_expired` (24 hours), `generation_unavailable`, or the
  publish refusal (`version_conflict`, `state_changed`, …).
- **Settings** (`Authoring:Generation`): `AnthropicApiKeyPath`, `Model` `claude-sonnet-5-6`,
  `MaxTokens` 64000, `RequestTimeout` 20 minutes, `Prices:<model>:{Input,Output}` in dollars per
  million tokens, `MemberMonthlyDollars` 10, `TotalMonthlyDollars` 50, `OwnerIssuer` and
  `OwnerSubject`.
- **Money** is kept in millionths of a dollar. An attempt is `reserved`, `sent`, then `settled` or
  `released`; a month counts settled cost plus open holds.

## S8 — the web page

Served by the authoring service when `SubZeroDev:SignIn:Web` is configured, else not at all.

- **Sign-in:** `Platform.SignIn`, method `Web`, a confidential client (`ClientSecretPath`) with a
  proof key. The token's audience is `Authoring:Web:Audience`, one of
  `Platform:Identity:Bearer:Assistant:Audiences` beside the AI client's. Each audience is accepted
  only at its own routes: the page's at `/api`, the AI client's at `/mcp`.
- **Page:** `/`, `/app.js`, `/app.css`, with `Content-Security-Policy: default-src 'self'`.
- **Routes,** all `401` without the page's token:
  - `GET /api/packs`, `GET /api/pack?packId=`
  - `GET /api/runs` (the newest run, or `{}`), `GET /api/runs/{id}`
  - `POST /api/runs` `{ description, kind, revises? }`, `POST /api/runs/{id}/answer` `{ answer }`
  - `POST /api/play` `{ operation, request }`, the operations of the MCP `authoring_play` tool
- game-service's `/authoring/packs` also answers `titles`, campaign id to title, on each pack.
- **Realm:** client `authoring-web`, with `AUTHORING_WEB_AUDIENCE`, `AUTHORING_WEB_REDIRECT` and
  `AUTHORING_WEB_HOME`.

## S9 — a member's own key

- **Routes** (the page's token): `GET /api/keys` `{ available, keys: [{ provider }] }`,
  `PUT /api/keys/{provider}` `{ key }`, `DELETE /api/keys/{provider}`. `provider` is `anthropic` or
  `openai`. No route answers a key. Without a secret, `keys_unavailable`.
- **Start a run** takes `ownKey` (a provider), else the platform pays. `no_key` when none is stored.
- **Settings:** `Authoring:MemberKeys:SecretPath` (at least 32 bytes) and `OpenAiModel`
  (`gpt-6.1-terra`). An Anthropic key uses the platform's model.
- **Storage:** AES-GCM under a key derived from the secret, bound to the member, provider and
  version.
- **Deleting a key** cancels the runs on it (`cancelled`, `key_deleted`); **replacing** it fails them
  (`key_replaced`). A provider's 401 or 403 fails the run with `key_rejected`.
- A run on a member's key keeps its three tries, holds no money and counts toward no cap.

## S10 — cancel and delete

- `POST /api/runs/{id}/cancel`: a run generating or waiting on the member becomes `cancelled`. Once
  publishing has begun it answers `409` `too_late` with the run as it stands.
- `DELETE /api/data`: cancels and removes the member's runs, descriptions, candidates, publication
  records, minted ids and keys. Money records and hourly counts stay. Published packs stay. A money
  record whose run was deleted loses its identity once its month has ended.
- **Leases:** a worker takes a run for 60 seconds with a new fencing token and renews it while it
  works. Every write it makes, and marking a request sent, happens only while the run exists, has
  not ended and carries that token. Settling money is the exception.
- A request left open by an ended run or a lapsed lease is released if never sent, else counts its
  whole hold.

## S11 — deployment

- `GET /health/deployed`, anonymous: `200` `{"revision","status":"Healthy"}`, or `503` with a null
  revision for a build that was given none.
- The stacks: `deploy/authoring`. game-api's stack gains `game-check` and the `game-api-authoring`
  network, and game-service takes the authoring public key as
  `GAME_SERVICE_AUTHORING_VERIFICATION_KEY_PEM_B64` with `GAME_SERVICE_AUTHORING_KEY_ID`.
