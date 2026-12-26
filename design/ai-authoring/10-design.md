# Design — AI-assisted authoring

**Document status:** Design, not approved for building. Derived from [`00-brief.md`](00-brief.md) as
ruled on 2026-12-26 (`RT-` numbers point at [`red-team-2026-12-26.md`](red-team-2026-12-26.md)).
Each **recommendation** here is logged in [`90-decisions.md`](90-decisions.md) with what it
rejected. [*Owner questions*](#owner-questions) are not settled by anything below.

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
                          ├─► authoring service ──► game-service ──► check worker
member's browser ─────────┘        │
                                   └─► model provider (the web page's generation only)
```

- **game-service** gains two operations, *check* and *publish*, and runs the checks.
  It is the only place the engine is.
- **authoring** is a new .NET workload in this repository, built on Platform's hosting, sign-in,
  identity, MCP and persistence packages. It owns the web page, the MCP server, generation, money,
  member keys and its own database. It sits behind its own edge in `PassThrough`.
- **The identity provider** gains two clients, below.

**Recommendation: a separate workload, not more game-service.** Model keys, spend and calls that
run for minutes stay out of the process that serves play.

## Authority (RT-02)

An AI client holding an ordinary member token could call every account route, including changing
visibility and deleting the account. So it never holds one.

- **The AI client's token is for the authoring MCP server only.** It comes from a pre-registered
  public Keycloak client whose audience is that server. game-api does not accept the audience, and
  the authoring service never forwards the token. The member enters the client id when adding the
  connector. **Recommendation:** pre-registration, not Keycloak's client-metadata support, which
  its [MCP guide](https://www.keycloak.org/securing-apps/mcp-authz-server) marks experimental.
- **The web page** signs in through its own confidential client.
- **The authoring service speaks to game-service with its own signing key.** game-service accepts
  that key for check, publish as limited below, reading the member's own packs and playing, and for nothing
  else. It takes the member from the signed assertion, never from a request body. Visibility, pin,
  take-down and account deletion are unreachable with it.
- **A compromise of the authoring service can write private packs, publish new versions of members'
  visible packs to their players, and play as any member.** That is the cost of this shape.

## Checks and publishing

### One candidate, checked and published as the same bytes (RT-03)

`check` takes a whole pack, stores it in the authoring database and returns a **candidate id** and
the findings. `publish` takes the candidate id and nothing else. It runs every check again on the
stored bytes.

### The checks, in order

1. Size (the existing 1 MiB body limit) and pack shape. No `dependsOn` and no attachments in the
   first release.
2. The engine's campaign JSON schema.
3. The engine's validator.
1. **Playable** (RT-01):
   - **story:** every ending is proven reachable;
   - **simulation and world-map:** a game starts, has not already ended, and accepts a set number of
     moves without error.

**An undecided story check fails** *(owner ruling, 2026-12-26)*. The search stops at 50,000 states and then
answers `unknown` for what it has not found. On the engine's own `hollow-moon` story it took 16
seconds and about 1.2 GB of memory, and left one of two endings `unknown`.

**So the checks run in a separate worker process**, with a time limit and a memory limit, a few at a
time. Run inside game-service they would stop all play while they ran. A check that exceeds a limit
is a refusal saying so.

### What the publish route refuses

| Case | Answer |
|---|---|
| A new pack | Published `private`. The route has no visibility parameter |
| An existing pack that is not the member's | `pack_id_taken`, as today |
| A new version of the member's shared, unlisted or public pack | Published, keeping that visibility (owner ruling, 2026-12-26) |
| A campaign the pack did not already have, in a pack that is not private | Refused, so a new campaign is never visible to others from the start |
| An existing pack without the version the author started from, or with a stale one | `version_conflict`, decided inside the publish lane (RT-11) |
| A campaign id that a built-in or another pack already provides | Refused, so a new campaign never silently overrides one |

**A retry returns the first result** (RT-13). G4 already answers a repeated pack, version and digest
with the first receipt, and a candidate id names fixed bytes. That answer is given before the
version-conflict test, or a retry would look like a conflict.

**A new version of a visible pack reaches its players as soon as it publishes**, with no further
step from the member. An AI client can do that on its own. The older version stays, and the member
can pin it again.

A publish to a pinned pack adds the version but the pin stays current. The result says so.

## The member's own AI client

The MCP server offers: read the format for a kind (schema, one example, writing notes), check,
publish, list my campaigns, read one of my campaigns (the start of a new version), and play. It
offers nothing that changes visibility or deletes.

The platform pays nothing for this route and cannot know what the client sends its provider.

## The web page's generation

A run is stored and resumable, one at a time per member:

```text
described → money held → generating → checking → published
                  ▲                        │
                  └──── repair ────────────┤
                                           ├─► needs clarification
                                           └─► failed, with the reason
```

- **Tries (RT-10).** Three model calls a run, counting answers to a clarification (*owner
  question 2*). After the last, it says why and publishes nothing.
- **The model's output is not schema-constrained.** Structured outputs do not take recursive
  schemas, and campaign conditions are recursive. The checks are the gate.
- **Providers** *(owner ruling, 2026-12-26)*: Anthropic and OpenAI. The owner's account is
  Anthropic's. A member's own key may be for either. One narrow interface sits over the two
  official C# SDKs, and the checks are the same for both.
- **Model (recommendation):** `claude-opus-5-6` on Anthropic. `claude-sonnet-5-6` costs half as much
  per token (*owner question 1*). The OpenAI model is a setting, chosen when it is built.
- **Privacy (RT-08).** The page says, before the first run, that the description and any campaign
  being revised are sent to the provider in use, Anthropic or OpenAI. It states that provider's
  retention terms, which for Anthropic's model above is up to 30 days. OpenAI's are to be checked
  when it is built.
- **Playing** *(owner ruling, 2026-12-26)*. The page has a plain play view that starts and plays
  the member's campaign through the same play operations. This repository has no other web player
  for game-api packs.

## Money (RT-04, RT-05)

- **Hold before every model call**, not once a run. The hold is the counted input tokens plus a
  margin at the input price, plus `max_tokens` at the output price. One database transaction checks
  the member's month and the total ceiling and writes the hold. If either would be exceeded, no call
  is made.
- **Settle from the usage the provider reports.** If the outcome of a call is unknown (timeout,
  restart), the whole hold counts as spent.
- **No automatic model fallback on the owner's account**, so a call cannot be billed at a price the
  hold did not assume. A refusal by the model ends the run.
- **Caps** *(owner ruling, 2026-12-26)*: $10 a month per member and $50 a month in total. The owner's own use has no
  per-member cap and counts toward the total.
- The month is the UTC month the hold was made in. Prices are settings, and a model with no price
  cannot be called.

At a 64,000-token output limit, one try on `claude-opus-5-6` holds roughly $1.30 to $1.60, and a run
of three at most about $5. That is from list prices and an estimated input size, not a measured run.
Typical runs should cost much less: the built-in world-map campaign is 11.5 KB.

## Members' own keys (RT-06)

- Encrypted with AES-GCM under a deployment secret, bound to the member's identity, never returned
  to any client, deletable.
- A run fixes who pays when it starts. A failing key fails the run. Nothing switches accounts.
- Keys are never logged, and provider errors are cleaned before they are stored or shown.
- Losing or rotating the deployment secret without re-encrypting means members enter keys again.

## Limits for everyone (RT-07)

Settings, per member per hour: generation runs, checks and publishes. Plus a fixed number of checks
running at once. They apply to both routes, with or without a member's key. The existing
live-packs limit applies to published campaigns.

## Failure modes

| Failure | Effect |
|---|---|
| The check worker times out or runs out of memory | That check is refused; play is unaffected |
| game-service is down | Publish fails and the candidate is kept; publishing again is safe |
| The authoring service restarts during a model call | The hold counts as spent; the run fails |
| The provider is down or rate limits | The run fails; only what was billed or unknown counts |
| The member's sign-in expires during a run | The publish still completes: the run already holds who asked for it |
| A member deletes their account | game-service keeps packs, as today. The authoring data needs its own delete action |

Candidates and descriptions are kept 30 days (recommendation), then removed.

## Not designed here

Exact schemas and routes (the contract), slicing, the page's look, and the deploy configuration.

## Owner questions

1. **Which Claude model?** Recommendation: `claude-opus-5-6`.
2. **How many tries?** Recommendation: three.
