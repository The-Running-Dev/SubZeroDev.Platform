# decision/2026-12-23-member-sharing-uses-stable-local-codes-not-public-identities
Date: 2026-12-23
Anchor: 2026-12-23 — Member sharing uses stable local codes, not public identities
Status: accepted
SupersededBy:
StatedIn: "unit/document/00-brief § Definition of done", "unit/document/10-design § Addressing a member without publishing their identity", "unit/document/20-contract § Invariants", "unit/document/30-slices § Decisions that must be taken before the slice that needs them starts", "unit/document/90-decisions § 2026-12-23 — Member sharing uses stable local codes, not public identities"

## Claim
Context — The G5 model stores issuer/subject pairs but the original S3 member wire accepted them. G3/Keycloak enrollment and Adventures account contracts do not expose a stable public member handle; a login name can derive from email. Identity-provider configuration and enrollment are out of scope.

Chosen — Keep exact tenant-scoped OwnerKey identity in the game service. A verified principal opts in to a persistent random 128-bit sharing code through the self route. Member wire visibility and permitted affected recipients use codes; no raw pair, directory or profile information is exposed. Known codes are addressing tokens, not credentials. The existing grant is changed by the visibility route. Preserve mappings through game/account deletion and retain original safe publish receipts. S2 includes the code prerequisite before S3; the numeric roadmap ledger stays intact.

Rejected — Raw issuer/subject on member HTTP; mutable or email-derived login handles; Keycloak public profiles or a separate directory; code-as-credential or rotating codes in G5. Each risks privacy, stable grants or unnecessary scope.

Reversibility — Additive mapping and member DTO boundary; durable pairs, classes, digests and replay stay unchanged. Rotation or author profiles need a later explicit contract.
