# decision/2026-12-23-search-titles-only-public-authorship-is-deferred
Date: 2026-12-23
Anchor: 2026-12-23 — Search titles only; public authorship is deferred
Status: accepted
SupersededBy:
StatedIn: "unit/document/00-brief § Definition of done", "unit/document/10-design § 8. The catalogue, search and usage", "unit/document/20-contract § Invariants", "unit/document/30-slices § Decisions that must be taken before the slice that needs them starts", "unit/document/90-decisions § 2026-12-23 — Search titles only; public authorship is deferred"

## Claim
Context — Invariant 184 promised title and author search, but S10/S11 deferred authorship and neither the vendored Engine 0.19.6 ContentPack nor the verified principal provides public author attribution.

Chosen — Amend invariant 184, listing DTOs and acceptance: title-only case-insensitive substring search over the viewer's eligible listing; pack title is pack id, campaign title is its titleKey resolved in the viewer's listed registry. Public authorship and author search are deferred beyond G5.

Rejected — Using publisher subject, username, email, display name or a fabricated Unknown author. A new authored/public profile system would require a distinct contract, consent, attribution and migration decisions.

Reversibility — Cheap; a later explicit attribution feature can be additive without changing ownership or replay.
