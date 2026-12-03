# Brief — Catalogue, publishing, metering (G4)

> The problem, the non-goals and the definition of done are mine. A model may interrogate this
> file (`/brief`) or type it from my answers (`/interview`). It may not originate it from an idea.
>
> **Provenance of this draft:** typed by `/agentkit:interview` on 2026-12-03 from eight answers I
> gave that day, recorded below as stated, and from documents I wrote:
> - the G4 entry in [`implementation-plan.md`](../docs/docs/implementation-plan.md) §5;
> - [`engine-hosting-contract.md`](../docs/docs/engine-hosting-contract.md) §2 and §4;
> - the engine's content-pack and content-epoch designs.
>
> Readings the interview proceeded on are under *Assumptions and open questions*, labelled.

## Problem

Content packs should become the artifact Platform hosts, so content can be published to the game
service without its being built into the service. Each campaign version must record the resolution
it ran against. Play must produce a metering feed, and per-account quotas enforced from that feed
(implementation plan §5, G4; quotas added 2026-12-03).

Today none of this exists. The game service composes one built-in campaign, the engine's
`world-graph-mvp`, at startup (`workloads/game-service/src/compose.ts`). No account can publish
anything, and nothing about play is counted.

## What we do instead today (and what it costs)

Adventures publishes its own content without a rebuild, through its own API and a separate
content repository (Adventures #27–#31: a swapped content cell, multi-source ingest, and content
that cannot brick the server). That path stays as it is. Nothing published there reaches Platform's
game service.

## Who it is for

- **Ben, the owner and operator**, who sets quota limits and publishes, signed in through the
  operators realm.
- **Members, signed in through the members realm**, who publish their own packs and play
  published content. *(Members publish, decided 2026-12-03.)*
- **Adventures**, whose real campaign JSON is the first content published through the game
  service. *(Decided 2026-12-03.)*

## Non-goals

- **An approval step before a member's pack goes live.** Validation is the only gate.
  *(Decided 2026-12-03.)*
- **Plans, tiers and billing.** Quota limits are one default plus per-account overrides. No plan or
  tier is defined, and the billing question in platform-identity stays undecided.
  *(Decided 2026-12-03.)*
- **Changing Adventures' own publishing path or its repository.** The game service hosts Adventures'
  content; Adventures' API keeps its own catalogue. *(Decided 2026-12-03.)*
- **A raw-state endpoint, under any name.** Inherited unchanged from G1–G3.
- **Multiplayer, white-label and AI-assisted authoring.** Still deferred (implementation plan §5,
  *Still deferred*). Community modding is no longer deferred: members' packs may do whatever
  validation allows (below).

## Definition of done

- **Content packs are the hosted artifact.** A pack published to the game service resolves into the
  campaigns it plays. Every campaign version records the resolution identity it ran against
  (implementation plan §5).
- **A member can publish a pack, and it goes live once it validates**, with no approval step
  *(2026-12-03)*.
- **A member's pack may do anything validation allows**, including attaching to or overriding a
  campaign the member does not own *(2026-12-03)*.
- **Adventures' campaign JSON is published through the game service** and is playable there
  *(2026-12-03)*.
- **Play produces a metering feed**, derived from events or store records, never from inspecting a
  session (hosting contract §2).
- **Quotas are enforced per account on publishing and on play.** One default limit applies, and the
  owner can override it for a given account *(2026-12-03)*.
- **G4's first slice carries both tracks**: publishing and metering together, not one after the
  other *(2026-12-03)*.

## Narrowest useful version

A pack is published to the game service and played, and that play appears in the metering feed
and counts against the publishing account's quota. Both tracks are present from the first slice
*(2026-12-03)*. Which account publishes first, the owner or a member, is not stated.

## Environment

- **The game service** is the Node workload in `workloads/game-service/`, holding G2's durable
  Postgres stores and G3's ownership decorator. It vendors the engine at 0.15.0.
- **The engine already exports** pack resolution (`resolvePacks`, `computeResolutionId`,
  `buildValidatedPackRegistry`, `ContentPack`, `PackRef`), experiment gates
  (`applyExperimentGates`) and content epochs (`EpochPublication`, `StoredEpoch`, `EpochRef`,
  `epochDigest`) in the vendored 0.15.0.
- **G4's recorded blocker is met in code.** The plan's "Blocked on: content-pack resolution
  existing in engine code. Specified, unbuilt." and the hosting contract's §8 row are stale.
- **Ownership**, per hosting contract §4: Platform owns accounts, entitlements and metering, and
  which campaigns are published and to whom. The engine owns campaign content and its validation.
  Platform cannot reach into a session; anything it learns about play arrives as an event or a
  store record (§2).
- **Identity** is G3's: members and operators realms, a principal id of issuer plus subject, and
  the account surface kept separate from the game surface.
- **Adventures' campaign JSON** is published from `SubZeroDev.Adventures.Content`, exported from
  the engine's campaigns.
- **One VPS and one owner**, reachable from the public internet as since G3. Deployment
  constraints are those in [AGENTS.md](../AGENTS.md#hard-rules).

## Lifespan

Not stated. G1–G3 were built to last and maintained for years.

## Assumptions and open questions

- Assumed: Lifespan is maintained for years, as for G1–G3.
- Assumed: a published pack becomes playable without rebuilding or restarting the game service,
  and a pack that fails validation leaves the previous content serving. This follows Adventures
  #27 and #31; the plan says it "does not yet assume either".
- Assumed: the owner can take down a live pack, whoever published it. With no approval step, this
  is the only way to remove content that validates but should not be live.
- Assumed: experiment gates and an `ExperimentSource` are outside G4. Neither was asked about.
- Assumed: G4 corrects the stale blocker lines in the implementation plan §5 and the hosting
  contract §8.
- Assumed: the metering feed is consumed only by G4's quotas. No billing consumer is built.
- Open: **which packs a player's game resolves.** One shared resolution for everyone means every
  publish, member packs included, gives every existing save a new campaign version, which then
  needs migration (content-pack spec §6). The alternative is a resolution per campaign or per
  player. Content epochs (engine `16-content-epochs.md`) are the engine's mechanism for moving a
  live session to a new resolution. This affects saves, replay and the quota's unit of play.
- Open: **the quota units and the default limits**: what counts as published (packs or bytes) and
  as play (sessions or actions), over what period, and the default values.
- Open: **how a pack reaches the game service**: an upload on the account surface, a pull from a
  source as Adventures does, or both. This affects the interface members use.
- Open: **abuse handling for live member content** beyond the owner's take-down, on a service
  reachable from the public internet. Validation checks structure, not what the text says.
