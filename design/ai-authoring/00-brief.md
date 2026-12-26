# Brief — AI-assisted authoring

> The problem, the non-goals and the definition of done are mine. A model may interrogate this
> file (`/brief`) or type it from my answers (`/interview`). It may not originate it from an idea.
>
> **Provenance of this draft:** typed by Claude on 2026-12-25 from my choices that day: which
> deferred work to brief, and answers to questions put one at a time, each with a recommendation.
> The wording of each choice was Claude's. Anything not chosen by me is under *Assumptions and open
> questions*, labelled.
>
> **Revised 2026-12-26:** I ruled on each of the 13 findings of a red-team pass on this file, one at
> a time ([PR 538](https://github.com/The-Running-Dev/SubZeroDev.Platform/pull/538)). `RT-` numbers
> below point at them.

## Problem

I want AI-assisted authoring: AI writes campaigns that play on the platform. It is one of the items
under *Still deferred* in [`implementation-plan.md`](../../docs/docs/implementation-plan.md) §5.

## What we do instead today (and what it costs)

## Who it is for

Any signed-in member, with me as the first user.

## Non-goals

## Definition of done

**What a member gets**

- A person describes a campaign in plain words and gets a playable **private** campaign without
  editing any data by hand.
- **Playable** means: a story campaign has reachable endings; a simulation or world-map campaign
  starts and accepts moves (RT-01).
- The AI creates new campaigns and new versions of the member's own packs. Older versions stay, and
  conflicting edits are refused (RT-11).
- When generation does not succeed, it may ask for clarification, then stops after a few tries and
  says why. Nothing is published (RT-10).

**Publishing**

- The AI publishes new packs only as private, under the signed-in member. A new version of the
  member's own shared, unlisted or public pack keeps that visibility and goes live to its players,
  including any campaign it adds. Changing visibility is done by the member (RT-02; revised
  2026-12-26).
- Every publish runs all the checks on exactly the content being published (RT-03).
- Repeating a publish whose reply was lost returns the first result, with no duplicate (RT-13).

**Scope of the first release**

- **Both routes** ship together: the member's own AI client (Claude or similar), using tools the
  platform gives it to check and publish, and a web page built into the platform (RT-12).
- **All three game kinds** ship together: story, simulation and world-map (RT-09).

**Money, keys and limits** (the built-in page)

- Generation is paid from my model account, up to a **monthly amount of money per member** and **one
  total ceiling** for all members (RT-04).
- Money is held before a run starts, so a cap is not exceeded. Failed runs that cost money count
  (RT-05).
- A member can use **their own API key** instead. It is stored encrypted and the member can delete
  it. A failing key stops the run and never switches to my account (RT-06).
- A member using their own key has no money cap. Platform limits on how often anyone can generate
  and publish still apply (RT-07).

**Privacy**

- Private means other members cannot see it. The page says the text is sent to an AI provider
  (RT-08).

## Narrowest useful version

Both routes and all three game kinds, as above.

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
- Assumed: authored packs follow the existing publishing limits and owner controls.

Ruled 2026-12-26, while the design was written:

- Caps: $10 a month per member and $50 in total. My own use has no per-member cap and counts toward
  the total.
- Providers: Anthropic on my account, with `claude-sonnet-5-6`. A member's own key may be for
  Anthropic or OpenAI.
- Tries: three, then generation stops.
- A story check that cannot decide fails.
- The web page has a plain play view.
- World-map authoring needs no engine change (checked in the design).
- An AI revision may not remove a campaign from a pack.
