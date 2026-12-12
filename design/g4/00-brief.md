# Brief — Catalogue, publishing, metering (G4)

> The problem, the non-goals and the definition of done are mine. A model may interrogate this
> file (`/brief`) or type it from my answers (`/interview`). It may not originate it from an idea.
>
> **Provenance of this draft:** typed by `/agentkit:interview` on 2026-12-03 from eight answers I
> gave that day. A re-run the same day, after `/brief` listed what the first draft was missing,
> added eight more. Both sets are recorded below as stated, alongside documents I wrote:
> - the G4 entry in [`implementation-plan.md`](../../docs/docs/implementation-plan.md) §5;
> - [`engine-hosting-contract.md`](../../docs/docs/engine-hosting-contract.md) §2 and §4;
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
- **Members, signed in through the members realm**, who publish their own packs, play
  published content, and report a pack to the owner. *(Members publish, decided 2026-12-03;
  reports, decided 2026-12-03.)*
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
- **Per-pack visibility.** No private, unlisted or named-player packs. A live pack reaches everyone
  on the campaign it touches. *(Decided 2026-12-03.)*
- **A catalogue players browse or search.** *(Decided 2026-12-03.)*
- **A page where members see their own usage or quota.** A refusal still says which limit was
  reached. *(Decided 2026-12-03.)*
- **Members pinning, rolling back or deprecating their own pack versions.** *(Decided 2026-12-03.)*

## Definition of done

- **Content packs are the hosted artifact.** A pack published to the game service resolves into the
  campaigns it plays. Every campaign version records the resolution identity it ran against
  (implementation plan §5).
- **A member can publish a pack, and it goes live once it validates**, with no approval step
  *(2026-12-03)*.
- **A member's pack may do anything validation allows**, including attaching to or overriding a
  campaign the member does not own *(2026-12-03)*.
- **A live pack reaches every player of the campaign it attaches to or overrides.** Players do
  not opt in *(2026-12-03)*.
- **A game in progress moves to newly published content when it is safe to, and otherwise stays
  on the content it started with**, which stays playable. This is the engine's content-epoch rule:
  the campaign's kind judges whether the move is safe, and replay stays exact *(2026-12-03)*.
- **A published pack becomes playable without rebuilding or restarting the game service**
  *(2026-12-03)*.
- **A pack that fails validation leaves the previous content serving, and the publisher is told
  why** *(2026-12-03)*.
- **The owner can take down any live pack, whoever published it.** Games already playing it follow
  the same epoch rule *(2026-12-03)*.
- **Existing saves and the built-in `world-graph-mvp` campaign keep playing after G4 ships**
  *(2026-12-03)*.
- **Packs arrive by upload and by pull.** A signed-in account uploads a pack on the account
  surface. The game service also pulls Adventures' campaign JSON from
  `SubZeroDev.Adventures.Content`, so it stays in sync without a hand-made upload *(2026-12-03)*.
- **Adventures' campaign JSON is published through the game service** and is playable there
  *(2026-12-03)*.
- **Abuse handling has three parts:** the owner's take-down, the owner suspending an account's
  publishing, and a member reporting a pack to the owner *(2026-12-03)*.
- **Play produces a metering feed**, derived from events or store records, never from inspecting a
  session (hosting contract §2).
- **Quotas are enforced per account on publishing and on play.** Publishing counts packs live at
  once. Play counts sessions started per calendar month (UTC), against the playing account's quota,
  not the publisher's. One default limit applies to each, and the owner can override it for a given
  account *(2026-12-03)*.
- **G4's first slice carries both tracks**: publishing and metering together, not one after the
  other *(2026-12-03)*.

## Narrowest useful version

A pack is published to the game service and played, and that play appears in the metering feed
and counts against the playing account's quota *(player's quota, decided 2026-12-03)*. Both
tracks are present from the first slice *(2026-12-03)*. Which account publishes first, the owner
or a member, is not stated.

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
  the account surface kept separate from the game surface. Enrolment in both realms is by the
  owner's invitation only (`workloads/identity-provider/README.md`, decided 2026-11-27).
- **Adventures' campaign JSON** is published from `SubZeroDev.Adventures.Content`, exported from
  the engine's campaigns.
- **A pack is data, not code.** It carries built campaigns and strings, and is validated like any
  other content, so the engine needs no sandbox for it (engine content-pack spec §2 and §8). A
  pack that carries a campaign with an id already present replaces that whole campaign. An
  attachment can only add a path into a host campaign, never edit or remove one (§3, §3a).
- **Moving a live game to new content** is the engine's content-epoch design
  (`16-content-epochs.md`): a game adopts the new content at a safe point or stays pinned, and a
  pinned game's content must stay resolvable.
- **One VPS and one owner**, reachable from the public internet as since G3. Deployment
  constraints are those in [AGENTS.md](../../AGENTS.md#hard-rules).

## Lifespan

Not stated. G1–G3 were built to last and maintained for years.

## Assumptions and open questions

- Assumed: Lifespan is maintained for years, as for G1–G3.
- Assumed: experiment gates and an `ExperimentSource` are outside G4. Neither was asked about.
- Assumed: G4 corrects the stale blocker lines in the implementation plan §5 and the hosting
  contract §8.
- Assumed: the metering feed is consumed only by G4's quotas. No billing consumer is built.
- Assumed: every member may publish. Enrolment is by invitation, so every publisher is someone the
  owner invited.
- Assumed: the default limits apply to every account, the owner's included, and the owner can
  override their own like any other.
- Assumed: at a limit, the publish or the new session is refused, and the refusal names the limit.
  A session already running is not cut off, since play counts sessions started.
- Assumed: if the quota cannot be checked, the publish or session is refused rather than let
  through.
- Assumed: each counted act is counted once. A retried publish or session start is not counted
  twice, and the feed agrees with the store records it is derived from.
- Assumed: suspending an account's publishing leaves its play and its live packs unaffected. Its
  packs go only through take-down.
- Assumed: a member's report reaches the owner on the operators side. Nothing is taken down
  automatically.
- Assumed: the pull of Adventures' content runs from the VPS, which can reach
  `SubZeroDev.Adventures.Content`. Pulled content is published as the owner's and goes through
  the same validation as an upload.
- Assumed: "playable" for Adventures' content means a session starts on each published campaign
  and accepts actions.
- Assumed: one game-service instance on the one VPS, and a population as small as invitation
  implies.
- Assumed: the new publish, take-down, suspension, report and quota routes are on the account
  surface, and play stays on the game surface (G3's separation).
- Open: **the default limit values** for packs live and sessions per month. Values are not needed
  to design, only to deploy.
