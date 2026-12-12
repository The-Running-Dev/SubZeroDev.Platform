# decision/2026-12-12-g4-s-set-archives-to-design-g4-each-inbound-citation-is-repointed-to-the-set-that-holds-it
Date: 2026-12-12
Anchor: 2026-12-12 — G4's set archives to `design/g4/`; each inbound citation is repointed to the set that holds it
Status: accepted
SupersededBy:
StatedIn: "unit/document/g4-90-decisions § 2026-12-12 — G4's set archives to `design/g4/`; each inbound citation is repointed to the set that holds it"

## Claim
Context — G4 is complete (S1–S13 shipped) and G5's brief has started. The 2026-08-21 convention archives a completed set on completion, and the 2026-11-01 ruling keeps the five root document units as role slots. Every explicit `design/<doc>.md` citation outside the archived sets names G4 content: slices S1–S11, invariants 134 onward, or a 2026-12-03/04/10 entry; the only citations of earlier sets' content are frozen release snapshots.

Chosen — the five documents move to `design/g4/`, five `unit/document/g4-*` units are anchored at them, and the root slots name G4's as their last occupant. Each explicit inbound citation is repointed to the archived set that holds what it cites, found by searching the sets rather than assumed. The roadmap's last archived ledger becomes `design/g4/30-slices.md`. Bare-filename citations, role-slot paths, `design/redteam/` and the frozen release fixtures are left as written.

Rejected — repointing every citation to one set without checking it (turns any stale earlier-set citation into a wrong G4 one); leaving citations at the root (they would name G5's documents once they exist).

Reversibility — cheap.
