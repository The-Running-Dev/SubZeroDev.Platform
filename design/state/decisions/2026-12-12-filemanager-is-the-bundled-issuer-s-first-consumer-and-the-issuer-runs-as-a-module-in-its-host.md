# decision/2026-12-12-filemanager-is-the-bundled-issuer-s-first-consumer-and-the-issuer-runs-as-a-module-in-its-host
Date: 2026-12-12
Anchor: 2026-12-12 — FileManager is the bundled issuer's first consumer, and the issuer runs as a module in its host
Status: accepted
SupersededBy:
StatedIn: "unit/document/issuer-90-decisions § 2026-12-12 — FileManager is the bundled issuer's first consumer, and the issuer runs as a module in its host"

## Claim
Context — 2026-12-03 (`unit/document/g3-90-decisions`) parked a bundled ASP.NET Core Identity + OpenIddict issuer until a named consumer answered its start condition. On 2026-12-12 the owner named FileManager and answered each question.

Chosen — `SubZeroDev.Platform.Issuer`, in Platform, composed as a module into the consumer's host on its own origin under `/connect/*`. This amends 2026-12-03's "separately deployable host or workload"; the rest of that shape stands. One consumer today; placed in Platform because 2026-12-03 already sited it there and a second consumer is foreseeable.

Rejected — a separately deployable host (a second process, port and certificate per desktop install); code in FileManager (identity infrastructure in a product).

Reversibility — moderate.
