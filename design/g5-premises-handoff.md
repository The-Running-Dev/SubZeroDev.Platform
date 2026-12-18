# G5 premises — handoff for a red-team pass

**Status:** Premises only. No G5 design exists. `design/10-design.md` and `design/20-contract.md` are not
written, because the `/design` procedure stops for the owner's agree/disagree on these premises, and then
for approval of an approach, before it writes either.

**Reviewer:** Codex (a different vendor from the author, which is the point of the pass).

**Task.** Attack the six premises below, using the attack surfaces in the kit's `redteam` skill (data
model, boundaries, failure modes, scale, concurrency, non-goals, absence). Findings only: no verdict, no
score, no summary, no proposed fixes. Write them to `design/redteam/<YYYY-MM-DD>-g5-premises.md` in the
file format the `redteam` skill gives, with `Target: design/g5-premises-handoff.md @ <sha>`. Leave every
`Status:` as `unadjudicated`. One complete pass; do not start another.

## What to read first

| Read | For |
|---|---|
| [`00-brief.md`](00-brief.md) | G5's scope, assumptions and non-goals. The brief governs; a premise that contradicts it is a `brief conflict` finding. |
| [`g4/10-design.md`](g4/10-design.md), [`g4/20-contract.md`](g4/20-contract.md) | The content model G5 builds on. Invariants 133–164 are the ones most premises lean on. |
| `workloads/game-service/node_modules/@the-running-dev/game-engine/dist/core/registry/archive.d.ts` | `ContentChannel`, `ContentScope`, `ContentArchive`. Vendored engine is **0.19.5**. |
| `workloads/game-service/src/catalogue.ts` | Activation, the lane, the snapshot and the channel (`createActivation`, around line 640). |

## Facts, checked against the tree on 2026-12-17

- **F-a.** `ContentChannel.current(scope)` returns the `campaignVersion` a session should be on, or
  `undefined` for no offer. `ContentScope` is `{ campaignId, sessionId, profileId? }`. It does not carry
  the session's owner.
- **F-b.** G4's channel is `current: (scope) => snapshot.pointed(scope.campaignId)`. One pointer per
  campaign, for every viewer.
- **F-c.** The archive holds one authored form per `(campaignId, campaignVersion)` forever, and never
  evicts (`archive.d.ts` header). The same ordered pack list always yields the same epoch (G4 design,
  fact 5; stated against engine 0.16.0 and **not yet re-verified against 0.19.5**).
- **F-d.** G4's provider rule: the live pack with the highest publish sequence whose current version
  carries the campaign; else the built-in; else withdrawn (G4 invariant 136). A version row is never
  updated (invariant 133).
- **F-e.** G4 builds the session layer per request from the snapshot's single registry, so
  `list-campaigns` and a fresh start see one catalogue for everyone.

## The premises

1. **Visibility is a per-viewer input to G4's resolver, not a filter on listings.**
   For a viewer V, the visible packs are the live packs that are public, unlisted, shared with V, or
   published by V. The owner sees every pack. G4's resolution runs over that set instead of over all live
   packs. One campaign can therefore have several live epochs at once, one per distinct visible set that
   changes the result. A pack whose dependency is not visible to V drops out for V, as a taken-down
   dependency does in G4.
2. **The engine needs no change.** The channel receives `sessionId` and an optional `profileId`; the
   archive holds many versions per campaign. Platform's channel maps the session to its owner through the
   store and answers that viewer's pointer. *Not yet verified:* that this lookup is cheap under the
   session lock, and that `list-campaigns` and fresh start can be given a per-viewer registry (F-e).
3. **Epochs are made when a change commits, never at game start.** A publish, take-down, visibility
   change or pin recomputes every audience it touches, validates in a scratch archive, and commits the
   epoch and pointer rows together (G4 invariants 135, 139, 141). The start path stays a pointer read.
   Epochs per campaign are bounded by distinct share lists plus one.
4. **Losing sight of a pack mid-game is G4's take-down rule applied per viewer.** Running games and
   saves keep their archived content, and the engine adopts new content at its safe points. A fresh start
   uses the viewer's next resolution, or is refused `campaign_withdrawn` if none exists. Visibility is
   checked at fresh starts and at the channel's adoption offers, not on every action. Unlisted differs
   from private only in listings; it is never an access check.
5. **Pin, rollback and deprecation are rows beside the immutable versions.** G4 invariant 133 stays. A
   pack's current version becomes "the pinned version, else the highest". A pin takes a change sequence
   number, so the latest action wins deterministically and cross-account provider order stays defined. A
   pin is not a publish, counts against no limit, and passes the same validation as a publish. A
   deprecation is a label in its own table and changes nothing about play, pinning or resolution.
6. **Counts reuse G4's sources, and the design targets engine 0.19.5.** Packs live is G4's computed
   count, regardless of visibility. Sessions this month comes from the ledger. The usage page and the
   catalogue are read-only views with no new counter. Every G4 fact G5 relies on is re-verified against
   0.19.5 rather than inherited from 0.16.0.

## Held open on purpose

- How "named players" are identified. The brief says members named by account; G3's principal is an
  issuer and subject pair.
- Whether the owner can lift a take-down. G4 left it open and built no lift route.

Do not settle either one in a finding's framing; if a premise silently depends on one, that is a finding.
