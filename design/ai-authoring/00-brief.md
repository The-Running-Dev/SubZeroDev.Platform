# Brief — AI-assisted authoring

> The problem, the non-goals and the definition of done are mine. A model may interrogate this
> file (`/brief`) or type it from my answers (`/interview`). It may not originate it from an idea.
>
> **Provenance of this draft:** typed by Claude on 2026-12-25 from my choices that day: which
> deferred work to brief, and answers to questions put one at a time, each with a recommendation.
> The wording of each choice was Claude's. Anything not chosen by me is under *Assumptions and open
> questions*, labelled.

## Problem

I want AI-assisted authoring: AI writes campaigns that play on the platform. It is one of the items
under *Still deferred* in [`implementation-plan.md`](../../docs/docs/implementation-plan.md) §5.

## What we do instead today (and what it costs)

## Who it is for

Any signed-in member, with me as the first user.

## Non-goals

## Definition of done

- A person describes a campaign in plain words and gets a playable **private** campaign without
  editing any data by hand.
- That works in **both** places:
  - **Their own AI client** (Claude or similar), using tools the platform gives it to check and
    publish a campaign.
  - **A web page built into the platform**, where they describe it.
- It covers **all three game kinds**: story, simulation and world-map.
- On the built-in page, generation is paid from my model account, up to a **monthly cap per
  member**. A member can instead use **their own API key**.

## Narrowest useful version

## Environment

- The engine validates campaign data; AI only writes it
  ([`game-engine-as-a-service.md`](../../docs/docs/game-engine-as-a-service.md)).
- The game service registers all three kinds (`story-graph`, `simulation`, `world-graph`).
- Publishing, validation and private visibility exist from G4 and G5.
- The vendored engine's `authoring` entry has source builders for `story-graph` and `simulation`,
  and none specific to `world-graph`.

## Lifespan

## Assumptions and open questions

- Assumed: lifespan is maintained for years, as for the G stages.
- Assumed: the AI also writes new versions of the member's own packs.
- Assumed: a member using their own key is not subject to the monthly cap.
- Assumed: authored packs follow the existing publishing limits, visibility and owner controls.
- Open: the size of the monthly cap, and what it counts (money, tokens or generations). Affects
  metering and my bill.
- Open: whether my own use is capped.
- Open: which model providers are supported, on my account and with a member's key.
- Open: how a member's key is held. Storing other people's keys is a security exposure the design
  has to answer.
- Open: which of the two places, and which game kind, comes first.
