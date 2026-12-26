# Slices — AI-assisted authoring

**Document status:** Slices. Derived from [`00-brief.md`](00-brief.md) and
[`10-design.md`](10-design.md). Building was approved by the owner on 2026-12-26. `A` numbers are the
design's acceptance scenarios. Each slice adds the signatures it introduces to
[`20-contract.md`](20-contract.md) in its own pull request.

Each slice ends runnable and is safe to deploy by itself. A merge to `main` redeploys game-api, and
until S11 no authoring key is configured there and no other workload is deployed, so nothing before
S11 changes what a member can do. Both routes and all three kinds reach members together (RT-09,
RT-12).

The order follows the risk: the authority boundary, then the checks that guard what gets published,
then publishing against G5's rules, and only then the parts that spend money.

## Needed from the owner

| Needed before | What |
|---|---|
| S2's limits are trusted, and before S11 | A measurement of the host's spare memory and processor |
| S11 | An Anthropic API key for the platform's account, and the address the authoring page is served at |

## S1 — game-service knows who signed
Delivers: a second trust set for the authoring service, the authority carried on the verified
principal, and one default-deny gate that currently lets `authoring` reach nothing.
Depends on: none. Scenarios: A1, A2.

## S2 — A check workload says whether a pack is playable
Delivers: schema, engine validator, trial play and story reachability in a separate workload, one
candidate per worker process, with the queue, limits and `check_busy`.
Depends on: none. Scenarios: A12.

## S3 — Authoring publishes a new private pack
Delivers: the check and publish routes for `authoring`, the reserved id format, publish replay, and
publication state, including committed but not live.
Depends on: S1, S2. Scenarios: A9, A10.

## S4 — Authoring revises the member's own pack and plays it
Delivers: own packs and versions read, the revision and visibility rules inside the activation lane,
the refusal of unsupported content and removed campaigns, and the play operations for `authoring`.
Depends on: S3. Scenarios: A4, A5, A6, A13, A16.

## S5 — The authoring service holds candidates
Delivers: the new .NET workload with its database, its signed calls to game-service, minted ids,
candidates with their ownership and quotas, publication records.
Depends on: S4. Scenarios: A3, A11.

## S6 — A member's own AI client authors over MCP
Delivers: the MCP server, its identity client, and the per-hour limits.
Depends on: S5.

## S7 — The platform pays for a generation run
Delivers: stored resumable runs, money reservation and settlement, the Anthropic provider, the
three-try repair loop.
Depends on: S5. Scenarios: A7, A8.

## S8 — The web page
Delivers: the confidential sign-in client, describe, clarify, publish, the privacy notice, and the
plain play view.
Depends on: S7.

## S9 — A member uses their own key
Delivers: encrypted keys for Anthropic and OpenAI, the OpenAI provider, key deletion and replacement.
Depends on: S8. Scenarios: A14.

## S10 — Cancel and delete
Delivers: run cancellation, authoring data deletion, leases with fencing, the 24-hour run limit.
Depends on: S9. Scenarios: A15.

## S11 — Deployed
Delivers: the check and authoring workloads, database, edge, identity clients and documentation in
production, with a signed-in check of both routes.
Depends on: S6, S10.
