# Design state — index

The corpus-wide facts a single record cannot state alone: the unit table of contents, and the
four reverse edges AgentKit's `design/10-design.md` § *Derived* forbids writing onto a record
(`Invariant.BoundBy`, `Contract.Consumers`, `Decision.Affects`, `Question.Affects`). Every
table below is a **projected** marked region (`AGENTS.md` § *Marked regions*) — rendered by
`tools/Update-DesignProjection.ps1` from `design/state/`, and overwritten on every
regeneration. Nothing here is written by hand.

This corpus covers the D5 document chain, archived at `design/d5/` (`design/d5/00-brief.md` through
`design/d5/90-decisions.md`; the root `unit/document/*` records are role slots for the active
effort and are empty between efforts) only — no module-level unit, contract or question records
exist yet, so `Held by` in `d5/20-contract.md`'s Invariants table and the sections below that depend on them stay empty until
that follow-on work is done. An empty table here means no record exists yet, not that nothing is
true.

## Units

<!-- units:start -->
| Id | Kind | Anchor |
|---|---|---|
| `unit/document/00-brief` | document | `design/00-brief.md` |
| `unit/document/10-design` | document | `design/10-design.md` |
| `unit/document/20-contract` | document | `design/20-contract.md` |
| `unit/document/30-slices` | document | `design/30-slices.md` |
| `unit/document/90-decisions` | document | `design/90-decisions.md` |
| `unit/document/agent` | document | `agent.md` |
| `unit/document/AGENTS` | document | `AGENTS.md` |
| `unit/document/codex-PROFILES` | document | `codex/PROFILES.md` |
| `unit/document/d5-00-brief` | document | `design/d5/00-brief.md` |
| `unit/document/d5-10-design` | document | `design/d5/10-design.md` |
| `unit/document/d5-20-contract` | document | `design/d5/20-contract.md` |
| `unit/document/d5-30-slices` | document | `design/d5/30-slices.md` |
| `unit/document/d5-90-decisions` | document | `design/d5/90-decisions.md` |
| `unit/document/g3-00-brief` | document | `design/g3/00-brief.md` |
| `unit/document/g3-10-design` | document | `design/g3/10-design.md` |
| `unit/document/g3-20-contract` | document | `design/g3/20-contract.md` |
| `unit/document/g3-30-slices` | document | `design/g3/30-slices.md` |
| `unit/document/g3-90-decisions` | document | `design/g3/90-decisions.md` |
| `unit/document/g4-00-brief` | document | `design/g4/00-brief.md` |
| `unit/document/g4-10-design` | document | `design/g4/10-design.md` |
| `unit/document/g4-20-contract` | document | `design/g4/20-contract.md` |
| `unit/document/g4-30-slices` | document | `design/g4/30-slices.md` |
| `unit/document/g4-90-decisions` | document | `design/g4/90-decisions.md` |
| `unit/document/issue-template-bug` | document | `.github/ISSUE_TEMPLATE/bug.md` |
| `unit/document/issue-template-story` | document | `.github/ISSUE_TEMPLATE/story.md` |
| `unit/document/issuer-00-brief` | document | `design/issuer/00-brief.md` |
| `unit/document/issuer-10-design` | document | `design/issuer/10-design.md` |
| `unit/document/issuer-20-contract` | document | `design/issuer/20-contract.md` |
| `unit/document/issuer-30-slices` | document | `design/issuer/30-slices.md` |
| `unit/document/issuer-90-decisions` | document | `design/issuer/90-decisions.md` |
| `unit/document/README` | document | `README.md` |
| `unit/document/state-index` | document | `design/state-index.md` |
| `unit/script/read-designstate` | script | `tools/Read-DesignState.ps1` |
| `unit/script/test-designdrift` | script | `tools/Test-DesignDrift.ps1` |
| `unit/script/test-gatescache` | script | `tools/Test-GatesCache.ps1` |
| `unit/script/update-designprojection` | script | `tools/Update-DesignProjection.ps1` |
<!-- units:end -->

## Invariants — bound by

<!-- bound-by:start -->
| Invariant | Bound by |
|---|---|
| I-A1 | — |
| I-A2 | — |
| I-A3 | — |
| I-A4 | — |
| I-A5 | — |
| I-A6 | — |
| I-A7 | — |
| I-A8 | — |
| I-A9 | — |
| I-A10 | — |
| I-A11 | — |
| I-A12 | — |
| I-A13 | — |
| I-A14 | — |
| I-B1 | — |
| I-B2 | — |
| I-B3 | — |
| I-B4 | — |
| I-B5 | — |
| I-B6 | — |
| I-B7 | — |
| I-C1 | — |
| I-C2 | — |
| I-C3 | — |
| I-C4 | — |
| I-C5 | — |
| I-C6 | — |
| I-C7 | — |
| I-C8 | — |
| I-C9 | — |
| I-C10 | — |
| I-C11 | — |
| I-C12 | — |
| I-C13 | — |
| I-C14 | — |
| I-C15 | — |
| I-C16 | — |
| I-E1 | — |
| I-E2 | — |
| I-E3 | — |
| I-E4 | — |
| I-E5 | — |
| I-I1 | — |
| I-I2 | — |
| I-I3 | — |
| I-I4 | — |
| I-I5 | — |
| I-I6 | — |
| I-I7 | — |
| I-I8 | — |
| I-I9 | — |
| I-I10 | — |
| I-I11 | — |
| I-I12 | — |
| I-I13 | — |
| I-I14 | — |
| I-I15 | — |
| I-I16 | — |
| I-I17 | — |
| I-I18 | — |
| I-I19 | — |
| I-I20 | — |
| I-I21 | — |
| I-I22 | — |
| I-K1 | — |
| I-K2 | — |
| I-K3 | — |
| I-K4 | — |
| I-K5 | — |
| I-K6 | — |
| I-K7 | — |
| I-K8 | — |
| I-K9 | — |
| I-L1 | — |
| I-L2 | — |
| I-L3 | — |
| I-L4 | — |
| I-L5 | — |
| I-L6 | — |
| I-L7 | — |
| I-L8 | — |
| I-L9 | — |
| I-M1 | — |
| I-M2 | — |
| I-M3 | — |
| I-M4 | — |
| I-M5 | — |
| I-M6 | — |
| I-M7 | — |
| I-M8 | — |
| I-M9 | — |
| I-M10 | — |
| I-M11 | — |
| I-O1 | — |
| I-O2 | — |
| I-O3 | — |
| I-O4 | — |
| I-O5 | — |
| I-O6 | — |
| I-O7 | — |
| I-O8 | — |
| I-OB1 | — |
| I-P1 | — |
| I-P2 | — |
| I-P3 | — |
| I-P4 | — |
| I-P5 | — |
| I-P6 | — |
| I-P7 | — |
| I-P8 | — |
| I-P9 | — |
| I-P10 | — |
| I-P11 | — |
| I-R1 | — |
| I-R2 | — |
| I-R3 | — |
| I-R4 | — |
| I-R5 | — |
| I-R6 | — |
| I-R7 | — |
| I-S1 | — |
| I-S2 | — |
| I-S3 | — |
| I-ST1 | — |
| I-ST2 | — |
| I-ST3 | — |
| I-ST4 | — |
| I-ST5 | — |
| I-ST6 | — |
| I-ST7 | — |
| I-ST8 | — |
| I-ST9 | — |
| I-T1 | — |
| I-T2 | — |
| I-T3 | — |
| I-T4 | — |
| I-T5 | — |
| I-T6 | — |
| I-T7 | — |
| I-T8 | — |
| I-U1 | — |
| I-U2 | — |
| I-U3 | — |
| I-U4 | — |
| I-U5 | — |
| I-U6 | — |
| I-U7 | — |
| I-U8 | — |
| I-U9 | — |
| I-U10 | — |
| I-U11 | — |
| I-U12 | — |
| I-U13 | — |
| I-U14 | — |
| I-W1 | — |
<!-- bound-by:end -->

## Contracts — consumers

<!-- consumers:start -->
| Contract | Consumers |
|---|---|
| _(no contract records yet)_ | |
<!-- consumers:end -->

## Decisions — in force for

<!-- decision-affects:start -->
| Decision | In force for |
|---|---|
| decision/2026-08-24-ambient-principal-is-total-principal-id-is-issuer-plus-subject | `unit/document/d5-90-decisions` |
| decision/2026-08-24-audit-joins-actions-transaction-two-classes-when-not | `unit/document/d5-90-decisions` |
| decision/2026-08-24-audit-record-has-no-payload-redaction-boundary-moves-to-core | `unit/document/d5-90-decisions` |
| decision/2026-08-24-billing-and-licensing-contribute-to-one-entitlement-seam-union | `unit/document/d5-90-decisions` |
| decision/2026-08-24-caller-who-may-not-see-a-resource-is-told-it-does-not-exist | `unit/document/d5-90-decisions` |
| decision/2026-08-24-composition-profile-is-declared-validated-at-startup-and-fingerprinted | `unit/document/d5-90-decisions` |
| decision/2026-08-24-entitlement-is-decided-at-admission-and-carried-with-work | `unit/document/d5-90-decisions` |
| decision/2026-08-24-framework-owns-questions-modules-own-answers | `unit/document/d5-90-decisions` |
| decision/2026-08-24-licensed-installation-is-the-database-expiry-and-grace-stored-verified | `unit/document/d5-90-decisions` |
| decision/2026-08-24-mcp-tool-catalogue-freezes-at-startup-secret-shaped-parameter-fails | `unit/document/d5-90-decisions` |
| decision/2026-08-24-organization-holds-a-tenant-it-is-not-one | `unit/document/d5-90-decisions` |
| decision/2026-08-24-placement-recorded-for-nine-capabilities-under-adr-006-no-dependency | `unit/document/d5-90-decisions` |
| decision/2026-08-24-tenant-escape-is-declared-type-plus-audited-read-only-scope | `unit/document/d5-90-decisions` |
| decision/2026-08-29-durable-audit-sink-declares-itself-audit-table-keyed-by-event-id | `unit/document/d5-90-decisions` |
| decision/2026-08-29-licence-tier-is-opaque-name-with-well-known-community-baseline | `unit/document/d5-90-decisions` |
| decision/2026-08-29-module-packages-are-subzerodev-platform-capability | `unit/document/d5-90-decisions` |
| decision/2026-08-29-platform-mcp-adopts-official-mcp-csharp-sdk-projects-at-boundary | `unit/document/d5-90-decisions` |
| decision/2026-08-29-provenance-is-a-named-type-well-known-names-are-public-surface | `unit/document/d5-90-decisions` |
| decision/2026-08-29-tools-exposure-is-not-a-field-its-producer-fills-in | `unit/document/d5-90-decisions` |
| decision/2026-08-31-iauditable-createdby-becomes-non-null-under-total-principal | `unit/document/d5-90-decisions` |
| decision/2026-09-02-isharedreadscopefactory-gains-isopenfor-tentity | `unit/document/d5-90-decisions` |
| decision/2026-09-03-consumer-declaring-operated-supplies-profiles-two-registrations | `unit/document/d5-90-decisions` |
| decision/2026-09-03-entitlement-contributor-registers-under-keyed-di-slot | `unit/document/d5-90-decisions` |
| decision/2026-09-03-frozen-contributor-set-reaches-fingerprint-as-parameter | `unit/document/d5-90-decisions` |
| decision/2026-09-05-endpoint-declares-its-permission-and-feature-undeclared-fails-startup | `unit/document/d5-90-decisions` |
| decision/2026-09-05-pipelines-authorization-check-never-resource-scoped | `unit/document/d5-90-decisions` |
| decision/2026-09-19-d5-package-delivery-uses-approved-lockstep-version | `unit/document/d5-90-decisions` |
| decision/2026-09-19-d5-retains-the-consumer-evidence-objection | `unit/document/d5-90-decisions` |
| decision/2026-09-21-10-design-open-questions-2-resolved-separate-frontend-build | `unit/document/d5-90-decisions` |
| decision/2026-09-21-auditing-is-not-a-pipeline-step-evaluator-denials-writer-actions | `unit/document/d5-90-decisions` |
| decision/2026-09-21-byactorasync-filters-on-issuer-and-subject | `unit/document/d5-90-decisions` |
| decision/2026-09-21-connectionunauthenticated-dropped-from-mcperror | `unit/document/d5-90-decisions` |
| decision/2026-09-21-endpoints-undeclared-permission-fails-startup-as-unregisteredpermission | `unit/document/d5-90-decisions` |
| decision/2026-09-21-notamember-names-principal-administrative-action-targets-never-caller | `unit/document/d5-90-decisions` |
| decision/2026-09-21-organizations-and-billing-gain-retryable-storeunavailable | `unit/document/d5-90-decisions` |
| decision/2026-09-21-platform-takes-two-endpoint-exemptions-probes-and-mcp-transport | `unit/document/d5-90-decisions` |
| decision/2026-09-21-required-audit-failures-are-surfaced-never-discarded | `unit/document/d5-90-decisions` |
| decision/2026-09-25-adr-009-supersedes-the-2026-08-10-identity-withdrawal | `unit/document/d5-90-decisions` |
| decision/2026-09-25-every-permission-provider-takes-grants-from-a-revocable-source | `unit/document/d5-10-design` |
| decision/2026-09-25-hosted-and-self-hosted-are-two-methods-when-surfaces-differ | `unit/document/d5-10-design` |
| decision/2026-09-25-identity-gains-generic-bearer-path-asymmetric-only-background-key-refresh | `unit/document/d5-10-design` |
| decision/2026-09-25-platform-validates-credentials-never-conducts-sign-in | `unit/document/d5-10-design` |
| decision/2026-09-25-token-validation-adopts-microsoft-identitymodel-corrects-in-box-claim | `unit/document/d5-10-design` |
| decision/2026-09-25-vendor-dialect-ships-as-configuration-source-packages | `unit/document/d5-10-design` |
| decision/2026-09-26-redteam-f1-accepted-risk-sign-out-not-platforms | `unit/document/d5-90-decisions` |
| decision/2026-09-28-provider-failure-carried-normalised-first-registered | `unit/document/d5-20-contract`, `unit/document/d5-90-decisions` |
| decision/2026-09-28-provider-failure-reaches-caller-as-retryable-failure | `unit/document/d5-20-contract`, `unit/document/d5-90-decisions` |
| decision/2026-09-29-untested-invariants-held-by-instruction | `unit/document/d5-20-contract`, `unit/document/d5-90-decisions` |
| decision/2026-09-30-generic-bearer-path-configuration-schema | `unit/document/d5-20-contract`, `unit/document/d5-90-decisions` |
| decision/2026-09-30-generic-path-settings-defect-is-configuration-error | `unit/document/d5-20-contract`, `unit/document/d5-90-decisions` |
| decision/2026-10-01-unclaimed-credential-ends-chain-rejected | `unit/document/d5-20-contract`, `unit/document/d5-90-decisions` |
| decision/2026-10-08-a-channel-credential-never-leaves-the-server | `unit/document/d5-90-decisions` |
| decision/2026-10-08-a-mirror-past-its-maximum-age-cannot-answer-so-a-mirrored-role-s-revocation-is-bounded | `unit/document/d5-90-decisions` |
| decision/2026-10-08-a-principal-is-an-authenticated-party-and-an-account-is-optional | `unit/document/d5-90-decisions` |
| decision/2026-10-08-a-second-identity-joins-an-account-only-through-linkasync-with-a-credential-validated-now | `unit/document/d5-90-decisions` |
| decision/2026-10-08-adventures-becomes-a-hosted-consumer-its-identity-stays-evidence | `unit/document/d5-90-decisions` |
| decision/2026-10-08-audit-retention-is-one-setting-off-by-default-pruned-by-the-audit-store | `unit/document/d5-90-decisions` |
| decision/2026-10-08-barstrad-is-a-service-operated-for-venues-an-unreachable-channel-degrades-readiness | `unit/document/d5-90-decisions` |
| decision/2026-10-08-development-environment-migration-is-built-in-persistence-through-the-runner-s-lock | `unit/document/d5-90-decisions` |
| decision/2026-10-08-global-and-tenant-writes-need-module-declared-permissions-and-every-change-is-a-required-a | `unit/document/d5-90-decisions` |
| decision/2026-10-08-identity-owns-an-optional-per-host-account-store-keyed-on-as-a-second-module-type | `unit/document/d5-90-decisions` |
| decision/2026-10-08-iplatformmodule-gains-initializeasync-and-shutdownasync | `unit/document/d5-90-decisions` |
| decision/2026-10-08-optimistic-concurrency-is-an-opt-in-iversioned-column-checked-by-iversionguard | `unit/document/d5-90-decisions` |
| decision/2026-10-08-runtime-settings-are-a-new-module-subzerodev-platform-runtimesettings-the-fourteenth-packa | `unit/document/d5-90-decisions` |
| decision/2026-10-08-runtime-settings-are-read-through-every-time-with-no-cache-and-no-fingerprint-input | `unit/document/d5-90-decisions` |
| decision/2026-10-08-seeding-is-iseeder-run-by-migrate-mode-after-migrations-each-seeder-stating-its-tenant | `unit/document/d5-90-decisions` |
| decision/2026-10-08-the-adventures-poc-is-recorded-against-g2-as-adopted-adapted-rejected-or-deferred | `unit/document/d5-90-decisions` |
| decision/2026-10-08-the-automator-s-audience-is-both-and-stays-unsettled | `unit/document/d5-90-decisions` |
| decision/2026-10-08-the-dispatcher-records-an-inbox-row-before-each-handler-so-database-effects-are-exactly-on | `unit/document/d5-90-decisions` |
| decision/2026-10-08-the-edge-streams-per-route-with-its-own-first-byte-budget-and-aborts-a-broken-stream | `unit/document/d5-90-decisions` |
| decision/2026-10-08-the-engine-owns-the-in-memory-rollback-on-a-failed-persistence-write | `unit/document/d5-90-decisions` |
| decision/2026-10-08-the-public-roadmap-renders-the-active-effort-s-slices | `unit/document/d5-90-decisions` |
| decision/2026-10-08-the-user-layer-exists-only-for-an-account-per-tenant-the-implicit-tenant-has-no-tenant-lay | `unit/document/d5-90-decisions` |
| decision/2026-10-17-adventures-is-a-workload-behind-platform-s-edge-not-a-package-consumer | `unit/document/d5-90-decisions` |
| decision/2026-10-17-the-edge-forwards-every-path-mcp-included-rather-than-one-version-and-operation-template | `unit/document/d5-90-decisions` |
| decision/2026-10-17-the-edge-s-readiness-probes-the-workload-s-readiness-endpoint-not-its-liveness | `unit/document/d5-90-decisions` |
| decision/2026-11-01-d5-s-set-archives-to-design-d5-the-root-s-five-document-units-stay-as-role-slots | `unit/document/d5-90-decisions` |
| decision/2026-11-01-the-public-roadmap-renders-a-between-efforts-state-when-no-ledger-is-active | `unit/document/d5-90-decisions` |
| decision/2026-12-03-g3-s-set-archives-to-design-g3-each-inbound-citation-is-repointed-to-the-set-that-holds-it | `unit/document/g3-90-decisions` |
| decision/2026-12-12-filemanager-is-the-bundled-issuer-s-first-consumer-and-the-issuer-runs-as-a-module-in-its-host | `unit/document/issuer-90-decisions` |
| decision/2026-12-12-g4-s-set-archives-to-design-g4-each-inbound-citation-is-repointed-to-the-set-that-holds-it | `unit/document/g4-90-decisions` |
| decision/2026-12-12-the-issuer-s-set-lives-in-design-issuer-beside-the-root-effort-with-k-slices | `unit/document/issuer-90-decisions` |
| decision/2026-12-23-member-sharing-uses-stable-local-codes-not-public-identities | `unit/document/00-brief`, `unit/document/10-design`, `unit/document/20-contract`, `unit/document/30-slices`, `unit/document/90-decisions` |
| decision/2026-12-23-search-titles-only-public-authorship-is-deferred | `unit/document/00-brief`, `unit/document/10-design`, `unit/document/20-contract`, `unit/document/30-slices`, `unit/document/90-decisions` |
<!-- decision-affects:end -->

## Questions — blocks and answered

<!-- question-affects:start -->
| Question | Blocks | Answered |
|---|---|---|
| _(no question records yet)_ | | |
<!-- question-affects:end -->

## Outstanding

From a checkout with no network: the outstanding work, its order, and each item's criteria,
mirrored from GitHub by `tools/Update-WorkMirror.ps1` into `WorkRef` records
(`design/10-design.md` § *WorkRef*). **GitHub stays the authority** — this table is a mirror,
stale by default, and never cited as the reason work is or is not done. `Mirrored at` names the
commit the mirror was taken at; check it against `git log` before trusting an entry that looks old.

<!-- outstanding:start -->
| Rank | Issue | Title | Criteria | Mirrored at |
|---|---|---|---|---|
| 11 | #24 | BarStrad's commercial model is undecided, and two of the brief's binding statements depend on the answer | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| 12 | #25 | A live Discord webhook is committed in the BarStrad repository | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| 19 | #58 | Runtime settings, as distinct from startup configuration | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| 21 | #60 | Optimistic concurrency as a contributed column | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| 22 | #61 | Seeding has callers but no infrastructure | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| 23 | #62 | No consumer-side idempotency seam, where ABP has an inbox | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| 24 | #63 | IPlatformModule has one lifecycle hook where ABP has seven | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| 25 | #68 | Development-environment automatic migration application is promised and was never built | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| 187 | #187 | Audit retention is deferred out of D5 and the table grows without bound | 1, 2 | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| 224 | #224 | Re-enable McpInvocationTests.A_cancelled_call_writes_no_audit_record_and_never_completes_the_invoker once the SDK ships the cancellation fix | — | `4943900bd936ddd5ae4ce7f093d71caf09d30b32` |
| 260 | #260 | Test the uncovered part of 21 invariants held by instruction | — | `a1fa59377986e0d2e823dddd30080e138d787518` |
| 263 | #263 | Red-team F2 is a brief conflict between 10-design.md and #92's own criteria | 1, 2 | `a1fa59377986e0d2e823dddd30080e138d787518` |
| 264 | #264 | Red-team F3 is a defect: the next-request revocation promise does not hold for mirrored issuer roles | 1, 2, 3 | `a1fa59377986e0d2e823dddd30080e138d787518` |
| 265 | #265 | A provider that cannot answer still reaches the caller as forbidden | 1, 2 | `a1fa59377986e0d2e823dddd30080e138d787518` |
| 273 | #273 | D5-S22 — One issuer serves many customer tenants | S22.1, S22.2, S22.3, S22.4, S22.5, S22.6 | `d8b525938ffd5fdec1346afadb7d6b51f36cd37c` |
| 274 | #274 | D5-S23 — A vendor's settings arrive as a configuration source | S23.1, S23.2, S23.3, S23.4, S23.5, S23.6 | `d8b525938ffd5fdec1346afadb7d6b51f36cd37c` |
| milestone/5 | #80 | Decide which slice set the public site's roadmap page renders | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| milestone/6 | #81 | Settle the @subzerodev registry reservations — only signing in settles it | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| milestone/6 | #85 | The engine writes the mutated blob to memory before persistence on two of its four write paths, and the four disagree with each other | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| milestone/6 | #86 | The Adventures POC already implements what G2, G3 and G4 will need, against this same engine release | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| milestone/3 | #92 | Permissions must never travel inside the login token | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| milestone/3 | #93 | Accounts are matched on the provider's own identifier, never on email | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| milestone/3 | #94 | Configuration-only needs an escape hatch for providers that ignore the standard | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| milestone/3 | #97 | D3 is built but not proven, and Adventures is the product that would prove it | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| milestone/3 | #98 | What is a principal, when one consumer's principal never has an account? | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| milestone/3 | #99 | The Automator's audience is unsettled, and its Identity row depends on it | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| milestone/3 | #100 | Identity is being replaced in SubZeroDev.Adventures, and that build is the evidence | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
| milestone/5 | #110 | The edge cannot front a streaming workload, and nothing says so | — | `7158bcdedec0a5b27d358bd598f865429e0c0e5c` |
<!-- outstanding:end -->
