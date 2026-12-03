# decision/2026-12-03-g3-s-set-archives-to-design-g3-each-inbound-citation-is-repointed-to-the-set-that-holds-it
Date: 2026-12-03
Anchor: 2026-12-03 — G3's set archives to `design/g3/`; each inbound citation is repointed to the set that holds it
Status: accepted
SupersededBy:
StatedIn: "unit/document/g3-90-decisions § 2026-12-03 — G3's set archives to `design/g3/`; each inbound citation is repointed to the set that holds it"

## Claim
Context — G3 is complete (S1–S20 shipped) and G4's brief has started. The 2026-08-21 convention archives a completed set on completion, and the 2026-11-01 ruling keeps the five root document units as role slots. Several explicit `design/<doc>.md` citations in `workloads/game-service/` had named G2 content since G2's archive; two more named G1's and D5's logs.

Chosen — the five documents move to `design/g3/`, five `unit/document/g3-*` units are anchored at them, and the root slots name G3's as their last occupant. Each explicit inbound citation is repointed to the archived set that holds what it cites, not uniformly to `design/g3/`. The roadmap's last archived ledger becomes `design/g3/30-slices.md`. Bare-filename citations, role-slot paths, `design/redteam/` and the frozen release fixtures are left as written.

Rejected — repointing every citation to `design/g3/` (turns stale G2 citations into wrong G3 ones); leaving stale citations at the root (they would name G4's documents once they exist).

Reversibility — cheap.
