# Brief — Multiplayer

> The problem, the non-goals and the definition of done are mine. A model may interrogate this
> file (`/brief`) or type it from my answers (`/interview`). It may not originate it from an idea.
>
> **Provenance of this draft:** typed by Claude on 2026-12-25 from my choices and typed answers
> that day, to questions put one at a time, each with a recommendation. The wording of each card
> choice was Claude's. Anything not chosen by me is under *Assumptions and open questions*,
> labelled.

## Problem

I want members to play games together. It is one of the items under *Still deferred* in
[`implementation-plan.md`](../../docs/docs/implementation-plan.md) §5.

## What we do instead today (and what it costs)

Each game has one owner, and nobody else can play in it.

## Who it is for

Signed-in members.

## Non-goals

## Definition of done

All three ways of playing, delivered **in turn**, in this order:

1. **A shared story, taking turns.** A few members play one game, each choosing in turn, at any
   pace.
2. **A group votes live.** Everyone is online together and votes on each choice.
3. **Separate players in one world.** Each player has their own character and affects the others.

Players join in any of three ways:

- The person starting the game adds members by their **sharing code**.
- An **invite link** that any signed-in member can use.
- An **open lobby** that lists games any member can join.

A player who misses their turn is **skipped after a time limit** set for that game.

## Narrowest useful version

Members taking turns in one shared story.

## Environment

- Sessions have one owner today, and ownership is checked on every operation that carries an id
  ([`g3/00-brief.md`](../g3/00-brief.md)). Multiplayer changes that rule.
- The [vision](../../docs/docs/game-engine-as-a-service.md) lists multiplayer as far future. Any
  change the engine needs belongs to SubZeroDev.GameEngine.

## Lifespan

## Assumptions and open questions

- Assumed: lifespan is maintained for years, as for the G stages.
- Assumed: how players join is chosen per game.
- Assumed: a game that uses a link or the lobby still admits signed-in members only.
- Open: the engine changes each way of playing needs, above all separate characters in one world.
- Open: who may see and remove players in a game listed in the lobby.
- Open: how many players a game can have.
- Open: how a live vote is closed, and how a tie is settled.
- Open: what a skipped turn does, and whose quota a shared game counts against.
