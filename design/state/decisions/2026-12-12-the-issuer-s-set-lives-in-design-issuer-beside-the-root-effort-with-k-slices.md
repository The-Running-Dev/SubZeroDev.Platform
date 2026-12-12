# decision/2026-12-12-the-issuer-s-set-lives-in-design-issuer-beside-the-root-effort-with-k-slices
Date: 2026-12-12
Anchor: 2026-12-12 — The issuer's set lives in `design/issuer/`, beside the root effort, with `K` slices
Status: accepted
SupersededBy:
StatedIn: "unit/document/issuer-90-decisions § 2026-12-12 — The issuer's set lives in `design/issuer/`, beside the root effort, with `K` slices"

## Claim
Context — the root `design/` holds the active effort (G5 from 2026-12-12); the issuer is a separate effort run in parallel.

Chosen — a complete set in `design/issuer/` with unit records anchored there, slice ids `K1`–`K7`, invariants `I-K<n>`, branches `issuer/K<n>-…`.

Rejected — queueing behind G5; planning every slice in FileManager; reusing `S<n>` ids.

Reversibility — cheap.
