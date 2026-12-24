# Brief — Catalogue, visibility and members' own versions (G5)

> The problem, the non-goals and the definition of done are mine. A model may interrogate this
> file (`/brief`) or type it from my answers (`/interview`). It may not originate it from an idea.
>
> **Provenance of this draft:** typed by `/agentkit:interview` on 2026-12-12 from seven answers I
> gave that day, recorded below as stated. The rest comes from documents I wrote:
> - G4's brief and design ([`g4/00-brief.md`](g4/00-brief.md), [`g4/10-design.md`](g4/10-design.md)),
>   whose non-goals G5 takes up;
> - the G4 entry and *Still deferred* in [`implementation-plan.md`](../docs/docs/implementation-plan.md) §5.
>
> Readings the interview proceeded on are under *Assumptions and open questions*, labelled.

## Problem

G4 ruled out four things on 2026-12-03, and G5 builds all four *(2026-12-12)*:

- **A catalogue players browse and search.**
- **Per-pack visibility.** A pack can be private, unlisted, or shared with named players.
- **A page where members see their own usage against their quota.**
- **Members pinning, rolling back and deprecating their own pack versions.**

Today none of these exists. A live pack reaches every player of the campaign it touches. Players
reach content only through `list-campaigns` and a campaign id. A member learns of a limit only from
a refusal. A pack's current version is always the one it published last.

## What we do instead today (and what it costs)

A member who wants an earlier version back republishes it under a new version, because versions are
immutable. A member who wants to share a pack with a few players cannot, since publishing it reaches
every player of its campaign.

## Who it is for

- **Members, signed in through the members realm.** They browse and search the catalogue, publish
  packs with a visibility, see their own usage, and manage their own pack versions.
- **Ben, the owner and operator**, who keeps G4's reach over every pack.

## Non-goals

- **A catalogue anyone can browse without signing in.** Only signed-in members browse it
  *(decided 2026-12-12)*.
- **Deprecation that stops play.** A deprecated version stays fully playable *(decided 2026-12-12)*.
- **A raw-state endpoint, under any name.** Inherited unchanged from G1–G4.
- **Multiplayer, white-label and AI-assisted authoring.** Still deferred (implementation plan §5,
  *Still deferred*).

## Definition of done

**Visibility** *(2026-12-12)*:

- A pack can be published, or changed, to be public, unlisted, private, or shared with named
  players, using an opt-in sharing code supplied by the recipient, without exposing their account
  identifier *(decided 2026-12-23)*.
- **Visibility decides whose play a pack changes, not only who sees it listed.** A player the pack
  is not visible to plays the campaigns it attaches to or overrides as if the pack were not live. A
  player it is visible to plays them with it *(per-player content, 2026-12-12)*.
- A public pack behaves exactly as every live pack does under G4.
- **An unlisted pack reaches every player, as a public pack does, and is only absent from the
  listings** *(2026-12-12)*.
- Replay stays exact, and every game still records the resolution it ran against.

**The catalogue** *(2026-12-12)*:

- Signed-in members browse and search two listings: **campaigns** and **packs** *(both, 2026-12-12)*.
- Each listing shows a member only what is visible to them.
- Search matches titles only. Public author attribution and author search are deferred; the
  publisher's account identity is not a public author name *(decided 2026-12-23)*.

**Members' usage** *(2026-12-12)*:

- A member sees their own packs live and sessions started this month, against their limits.

**Members' own versions** *(2026-12-12)*:

- A member can pin, roll back and deprecate versions of their own packs.
- **Deprecating a version only labels it.** The catalogue marks it deprecated, and it stays fully
  playable for new and running games *(2026-12-12)*.

## Narrowest useful version

A member publishes a pack shared with players they name, and only those players see it in the
catalogue and play it *(visibility and catalogue first, 2026-12-12)*.

## Environment

- **The game service** is the Node workload in `workloads/game-service/`. It holds G2's durable
  Postgres stores, G3's ownership decorator, and G4's catalogue, publishing, quotas and metering. It
  vendors the engine (0.19.6 at the 2026-12-23 review).
- **G4's content model** ([`g4/10-design.md`](g4/10-design.md), *Data model*):
  - Pack versions are immutable.
  - A pack id belongs to the account that first published it.
  - Each campaign resolves separately from one provider, its attachments and their dependencies,
    picked in publish order.
  - Platform owns the live pointer to each campaign's epoch, and the engine's archive holds the
    history.
  - A game moves to new content at a safe point or stays on what it started with (the engine's
    content-epoch rule).
- **Identity** is G3's: members and operators realms, and enrolment by the owner's invitation only.
  The account surface is kept separate from the game surface.
- **One VPS, one game-service instance**, and a population as small as invitation implies (G4's
  deployment constraint).

## Lifespan

Not stated. G1–G4 were built to last and maintained for years.

## Assumptions and open questions

- Assumed: lifespan is maintained for years, as for G1–G4.
- Resolved 2026-12-23: named players are verified principals who opt in to a local sharing code;
  the durable audience key remains the verified issuer and subject. Enrollment rules are unchanged.
- Assumed: the owner sees every pack, whatever its visibility, and keeps G4's take-down, suspension
  and report review over all of them.
- Assumed: a member can report any pack visible to them, and no other.
- Assumed: a private, unlisted or shared pack counts against its publisher's packs-live limit, as
  any live pack does.
- Assumed: when a pack stops being visible to a player mid-game, through a visibility change or by
  being un-named, that player's game follows the same epoch rule as a take-down.
- Assumed: pinning is the member choosing which stored version of their pack is current, so a later
  publish does not replace it until they unpin. Rolling back is pinning an earlier version.
- Assumed: pinning and rolling back pass the same validation as a publish, and neither is counted as
  a publish.
- Resolved 2026-12-23: title-only search. Pack title is its pack id; campaign title is resolved
  from the viewer's registry. Author identity and searchable attribution require a separate decision.
- Assumed: the usage page and version management are on the account surface, and the catalogue is
  where G4's routes put its listings. The game surface stays exactly as wide as the engine's.
- Assumed: existing saves, the built-in `world-graph-mvp` campaign and every G4 pack keep playing
  after G5 ships, reaching what they reached before. G4's brief required the same of the saves and
  campaign before it.
- Assumed: G4's remaining non-goals still bind: no approval step before a pack goes live, and no
  plans, tiers or billing. Neither was asked about again.
