# Contract — catalogue, publishing and metering (G4)

**Document status:** Contract. Derived from [`10-design.md`](10-design.md). It is authoritative for
the artifacts and modules it describes. [`00-brief.md`](00-brief.md) stays authoritative for scope
and non-goals.

Two languages are used, unchanged from G1–G3: **TypeScript** with `strict` for the Node workload,
and **C#** with nullable reference types for the .NET edge. G4's C# is configuration only.

**[`g1/20-contract.md`](../g1/20-contract.md), [`g2/20-contract.md`](../g2/20-contract.md) and
[`g3/20-contract.md`](../g3/20-contract.md) stay authoritative for everything they declare.** This
document declares only what the catalogue, publishing and metering add. It names every earlier
declaration it amends and never restates one.

**Invariant numbering continues G3's, from 133.** Earlier invariants that G4 amends are listed under
[*Amended invariants*](#amended-invariants), not rewritten.

The engine's shapes (`ContentPack`, `PackRef`, `StoredEpoch`, `ContentChannel`, `ContentRegistry`,
the validation error) are the vendored 0.16.0's and are not restated. Owner rulings and
recommendations are cited from the design; each is logged in [`90-decisions.md`](90-decisions.md).

## Invariants

| # | Invariant | Owner |
|---|---|---|
| 133 | A `(packId, version)` names one digest forever. The same digest again returns the original receipt and writes nothing. Another digest is refused `version_exists`. No version row is updated or deleted | Activation, Store |
| 134 | A pack id belongs to the account that first published it. A version from any other account is refused `pack_id_taken` | Activation |
| 135 | Every publish is validated by the engine before anything commits, in a scratch archive restored from every epoch the live archive holds. A refusal commits nothing and moves no pointer | Activation |
| 136 | Every committed publish and take-down takes one change sequence number from Postgres inside its transaction. Numbers strictly increase, may skip, and never repeat. A campaign's provider is the live pack with the highest publish sequence whose current version carries it, else the built-in campaign of that id, else none | Store, Resolver |
| 137 | Each campaign resolves separately, from one ordered list: the `dependsOn` closure, then the provider, then attachments in publish order. A pack whose closure includes a taken-down pack is in no resolution | Resolver |
| 138 | Every epoch row holds the engine's `StoredEpoch`, its digest, the resolution id and the ordered pack refs it resolved. Epoch rows are never updated or deleted | Store |
| 139 | Postgres is authoritative for packs, versions, epochs and pointers. A change's rows commit in one transaction, or none of them do | Store, Activation |
| 140 | Publishes, take-downs, import entries and reloads pass one at a time through one activation lane | Activation |
| 141 | A pointer reaches the snapshot, and so the start gate and the channel, only after the live archive holds the epoch it names | Activation |
| 142 | If a restore or swap fails after commit, or a commit's outcome is unknown, every campaign the change touched is `paused` before the lane takes another change. It stays `paused` until a reload succeeds | Activation |
| 143 | For a `paused` or `withdrawn` campaign, the Platform channel answers `undefined`, `list-campaigns` omits it, and a fresh start is refused before the engine is called | Activation, Start gate, Composition |
| 144 | A take-down commits whether or not a fallback exists. Nothing removes an epoch from the live archive or the store | Activation, Store |
| 145 | Boot restores every stored epoch in change order and builds the first snapshot before readiness reports ready. An `integrity_failure` fails the boot, naming the epoch | Composition, Activation |
| 146 | The built-in campaigns have no pack row, count against no limit and cannot be taken down. Each is the provider wherever no live pack provides its id | Resolver, Activation |
| 147 | A taken-down pack accepts no new version, by upload or by import, and nothing in G4 reverses a take-down | Activation, Import |
| 148 | An account's live-pack count is computed from pack rows inside the publish transaction, and is stored nowhere | Store |
| 149 | A publish that would raise its publisher's live-pack count above the publisher's limit is refused `pack_limit_reached`. A new version of a live pack does not raise it. Imports count against the configured owner | Activation |
| 150 | The quota check, the session's first record and its ledger row are written in one transaction under a per-account lock, or none is. No other path writes the ledger, and no ledger row is updated or deleted | Store |
| 151 | Only `create-session`'s first write carries a start guard. `load-game`, `branch-session`, `resume-session` and every action consume no quota and write no ledger row | Start gate, Store |
| 152 | A `create-session` whose idempotency key is already in the owner's ledger, for the same campaign, answers that session's id and current scene, writes nothing and counts nothing. For another campaign it is refused `idempotency_key_reused` | Start gate, Store |
| 153 | A start's month is the UTC calendar month of the database clock in its transaction | Store |
| 154 | If a limit or a count cannot be read, a start is refused `quota_unavailable` and a publish `storage_failure`. Neither is let through | Start gate, Activation, Store |
| 155 | The ledger is the metering feed. Nothing about play is derived from reading a session or a blob | Store |
| 156 | A suspended account's uploads are refused `publishing_suspended`. Suspension changes nothing about its play, its live packs or its stored versions | Account surface |
| 157 | An owner route runs only for a principal whose issuer and subject equal the configured owner's, byte for byte. Any other principal receives exactly the response an unrouted path does | Owner authorization |
| 158 | The edge accepts the operators issuer only through its own named bearer provider, with pinned keys and the game-service audience. G3 invariant 125 applies to it unchanged. game-service tells realms apart by issuer alone | Edge |
| 159 | A report changes no pack, pointer, limit or suspension. The same member reporting the same pack and version again receives the first report | Account surface |
| 160 | The import verifies every digest the manifest states before it publishes anything from that file. Imported packs take the same lane and the same validation as uploads, with source `import`. An unchanged manifest digest is a no-op | Import |
| 161 | game-service serves only while it holds the single-instance advisory lock. If the lock's connection drops, every campaign is `paused` until the lock is retaken and a reload succeeds | Composition, Activation |
| 162 | Every quota refusal names its limit in its code. A game-surface refusal keeps the two-member envelope and carries `Retry-After`. An account-surface refusal also carries the limit's value | Start gate, Account surface |
| 163 | Account deletion (G3 invariant 120) touches no G4 table. Packs, versions, epochs, pointers, ledger rows, limits, suspensions, reports and import records stay | Store, Account surface |
| 164 | Startup refuses, naming the setting, without both default limits or without the owner principal. With an import source configured, it also refuses without a manifest address and an interval | Composition |

## Amended invariants

| # | Was | Now |
|---|---|---|
| 125 (G3) | … In steady state the edge opens no outbound connection except to its workload, and game-service none except to its store | … In steady state the edge opens no outbound connection except to its workload, and game-service none except to its store and, for the import only, the configured content source |

G3 invariant 120 holds as written: deletion still removes every owned row of its four tables in one
transaction. Invariant 163 states what it leaves. G2 invariant 30 holds for every operation error.
The start gate's refusals are host refusals, encoded as G3's `assertion_refused` is (see
[*Error semantics*](#error-semantics)).

## Public surface

Signatures only. Shapes already in the tree are not restated.

### Store (TypeScript)

```ts
export type LimitKind = "packs_live" | "sessions_per_month";

export interface Limits {
  readonly packsLive: number;
  readonly sessionsPerMonth: number;
}

export interface LimitOverride {                 // null means "the default"
  readonly packsLive: number | null;
  readonly sessionsPerMonth: number | null;
}

export type StartRefusal =
  | { readonly kind: "limit_reached"; readonly limit: number; readonly resetsAt: Date }
  | { readonly kind: "duplicate"; readonly sessionId: string; readonly campaignId: string }
  | { readonly kind: "quota_unavailable" };

export interface StartGuard {
  readonly owner: OwnerKey;
  readonly campaignId: string;
  readonly idempotencyKey: string | undefined;
  refusal: StartRefusal | undefined;             // written by the session adapter only
}

// OwnerScopedStorage (G3) is amended:
//   persistence(owner: OwnerKey): SessionPersistence
//   becomes  persistence(owner: OwnerKey, guard?: StartGuard): SessionPersistence
// With a guard, the session store's insert at revision 0 runs invariant 150's transaction.
// Without one it is unchanged. The engine's SessionStore contract is unchanged.

export interface LedgerEntry {
  readonly sessionId: string;
  readonly campaignId: string;
  readonly month: string;                        // YYYY-MM, UTC
  readonly startedAt: Date;
}

export interface CatalogueStore {                // implemented by the durable and in-memory stores
  loadAll(): Promise<Outcome<CatalogueRows, StoreError>>;
  commit(change: CatalogueChange): Promise<Outcome<CommittedChange, CommitFailure>>;
  liveCount(publisher: OwnerKey): Promise<Outcome<number, StoreError>>;
  limits(account: OwnerKey): Promise<Outcome<Limits, StoreError>>;   // default merged with override
  setOverride(account: OwnerKey, override: LimitOverride): Promise<Outcome<void, StoreError>>;
  suspended(account: OwnerKey): Promise<Outcome<boolean, StoreError>>;
  setSuspended(account: OwnerKey, suspended: boolean): Promise<Outcome<void, StoreError>>;
  addReport(report: NewReport): Promise<Outcome<ReportEntry, StoreError>>;
  listReports(): Promise<Outcome<readonly ReportEntry[], StoreError>>;
  findStart(owner: OwnerKey, idempotencyKey: string): Promise<Outcome<LedgerEntry | undefined, StoreError>>;
  importRecord(source: string): Promise<Outcome<ImportRecord | undefined, StoreError>>;
  writeImportRecord(record: ImportRecord): Promise<Outcome<void, StoreError>>;
}

export interface NewReport {                     // the route mints reportId and reportedAt; a repeat is
  readonly reportId: string;                     // told apart by the id addReport answers with (90-decisions, S10)
  readonly packId: string;
  readonly version: string | null;
  readonly reporter: OwnerKey;
  readonly text: string;
  readonly reportedAt: Date;
}

export interface ImportRecord {                  // the content_import row, one per source (90-decisions, S11)
  readonly source: string;
  readonly manifestDigest: string | null;        // sha-256 of the manifest's bytes; kept at its previous value
                                                 // while an entry holds a retryable outcome
  readonly checkedAt: Date;
  readonly outcome: ImportReport;                // the last run's report, with each entry's last outcome
}

export type CommitFailure =
  | { readonly kind: "refused"; readonly error: StoreError }      // known not committed
  | { readonly kind: "outcome_unknown" };
```

### Resolver (TypeScript, pure)

```ts
export interface CampaignResolution {
  readonly campaignId: string;
  readonly packs: readonly PackRef[];            // dependencies, provider, attachments
  readonly provider: PackRef | "built-in";
}

export function resolveCatalogue(
  live: readonly LivePackVersion[], builtIn: ContentRegistry, touched: ReadonlySet<string>,
): ReadonlyMap<string, CampaignResolution | "withdrawn">;
```

### Activation (TypeScript)

```ts
export type CampaignStatus =
  | { readonly state: "live"; readonly campaignVersion: string }
  | { readonly state: "withdrawn" }
  | { readonly state: "paused" };

export interface CatalogueSnapshot {
  readonly generation: number;                   // the last change sequence it reflects
  status(campaignId: string): CampaignStatus | undefined;   // undefined: no such campaign
  readonly registry: ContentRegistry;            // each live campaign at its pointed version
}

export interface PackSubmission {
  readonly publisher: OwnerKey;
  readonly pack: ContentPack;
  readonly body: JsonValue;                      // the pack's wire form, kept as the version row's body
  readonly source: "upload" | "import";
}

export interface PublishReceipt {
  readonly packId: string;
  readonly version: string;
  readonly publishSeq: number;
  readonly live: boolean;                        // false: committed, activation pending (invariant 142)
  readonly replayed: boolean;
  readonly campaigns: readonly string[];         // campaigns this publish changed
}

export interface TakeDownReceipt {
  readonly packId: string;
  readonly changeSeq: number;
  readonly live: boolean;
  readonly fellBack: readonly string[];
  readonly withdrawn: readonly string[];
}

export interface OwnerListing {                  // the body of GET /account/owner/packs
  readonly packs: readonly OwnerPackEntry[];     // each pack's latest version, by id
  readonly campaigns: readonly OwnerCampaignEntry[];   // built-in and pointer ids; status from the snapshot
}

export type CatalogueRefusal =
  | { readonly code: "pack_invalid"; readonly errors: readonly ValidationError[] }
  | { readonly code: "dependency_unavailable"; readonly missing: readonly PackRef[] }
  | { readonly code: "version_exists" | "pack_id_taken" | "pack_taken_down" | "unknown_pack" }
  | { readonly code: "pack_limit_reached"; readonly limit: number }
  | { readonly code: "storage_failure" | "outcome_unknown" };

export interface Activation {
  snapshot(): CatalogueSnapshot;
  readonly channel: ContentChannel;              // answers from snapshot() at call time
  readonly archive: ResolutionArchive;           // the live archive the engine is composed over
  publish(submission: PackSubmission): Promise<Outcome<PublishReceipt, CatalogueRefusal>>;
  takeDown(packId: string, actor: OwnerKey): Promise<Outcome<TakeDownReceipt, CatalogueRefusal>>;
  reload(): Promise<Outcome<void, StoreError>>;
  ownerListing(): Promise<Outcome<OwnerListing, StoreError>>;   // reads the store's rows and the snapshot
  knows(packId: string, version: string | null): boolean;       // a pack row, taken down or not, and that version
  close(): void;                                 // stops a reload a fault scheduled; composition's close() calls it
  suspend(): void;                               // invariant 161: the lock was lost; every campaign paused, no change taken
  resume(): Promise<Outcome<void, StoreError>>;  // the lock is held again; reloads in the lane
}

export interface ReloadBackoff {                 // invariant 142: first wait, doubled per failure up to maxMs
  readonly initialMs: number;                    // default 1000
  readonly maxMs: number;                        // default 30000
}

export type BootFailure =
  | { readonly kind: "integrity_failure"; readonly campaignId: string; readonly campaignVersion: string }
  | { readonly kind: "storage_failure" };

export function bootActivation(
  store: CatalogueStore, builtIn: ContentRegistry, kinds: KindRegistry,
  archive?: ContentArchive,                      // the engine's archive; omitted, boot makes its own
  options?: { readonly reloadBackoff?: ReloadBackoff },
): Promise<Outcome<Activation, BootFailure>>;
```

**The single-instance lock (invariant 161) is composition's.** A durable composition takes it before
it migrates, on a connection of its own: `pg_try_advisory_lock(hashtext('subzerodev.game-service.instance'),
hashtext(schema))`, so the key is the schema and two schemas never contend. It asks every 500 ms
for up to `GAME_SERVICE_INSTANCE_LOCK_WAIT_MS` (digits only; default 30000), then fails as
`CompositionError` `{ code: "InstanceLockNotAcquired"; waitedMs: number }`. When that connection
ends, composition calls `suspend()`, answers not ready (`instance_lock_lost`), and asks again with
the reconnect backoff (5 s doubling to 60 s); once held it calls `resume()`. While suspended,
`publish` answers `storage_failure` and `reload()` answers `Unreachable`. `close()` releases the lock
last. `DurableStoreConfiguration.instanceLock` is `{ kind: "enforced"; waitMs?: number } | { kind:
"waived" }`, enforced when omitted; only `harness-entrypoint.ts` waives it, for G2's two-instance
proofs over one schema, and `main.ts` has no way to.

### Start gate, owner authorization and import (TypeScript)

```ts
export function startGate(
  activation: Activation, storage: OwnerScopedStorage, store: CatalogueStore,
): CreateSessionGate;                             // wraps create-session on both surfaces

export function isOwner(principal: OwnerKey, owner: OwnerKey): boolean;   // exact equality only

export interface ImportSettings {                 // GAME_SERVICE_IMPORT_SOURCE, _MANIFEST_URL, _INTERVAL_SECONDS:
  readonly source: string;                        // the import record's key; all three or none
  readonly manifestUrl: URL;                      // https only; files are fetched from its origin only
  readonly intervalSeconds: number;               // an integer, at least 1
}

export type ImportOutcome =                       // per entry (90-decisions, S11)
  | { readonly code: "published" | "replayed"; readonly version: string; readonly publishSeq: number }
  | { readonly code: "digest_mismatch"; readonly expected: string; readonly actual: string }
  | { readonly code: "file_unreachable" | "file_malformed" }
  | CatalogueRefusal;

export interface ImportReport {
  readonly unchanged: boolean;
  readonly entries: readonly { readonly packId: string; readonly outcome: ImportOutcome }[];
  readonly failure?: "source_unreachable" | "manifest_malformed" | "storage_failure";   // a run that
}                                                 // stopped before its entries; the record keeps its digest

export function runImport(
  settings: ImportSettings, activation: Activation, store: CatalogueStore, owner: OwnerKey,
): Promise<ImportReport>;

export interface CatalogueSettings {
  readonly defaults: Limits;                      // invariant 164
  readonly owner: OwnerKey;                       // invariant 164
  readonly uploadMaxBytes: number;                // default 4 MiB
  readonly import: ImportSettings | undefined;
}
```

### Game surface (HTTP and MCP)

`create-session` accepts an optional `Idempotency-Key` request header on HTTP: 1 to 200 printable
ASCII characters. The MCP tool table and the operation table are unchanged. An MCP
`create-session` carries no key, so each call is a fresh start. No other operation reads the header.
game-edge forwards it verbatim in both credential modes and does not validate it (`90-decisions.md`,
*The edge forwards `Idempotency-Key` in both credential modes*). The gate refuses a malformed key
first, then a paused campaign, then looks the key up, then checks the limit, so a held key replays
even at the month's limit.

An imported pack's id is its campaign id, and its version is `<entry version>+<first 16 hex of the
file's digest>` (`90-decisions.md`, S11).

### Account surface (HTTP, on game-service, reached through the edge)

Member routes, for any verified principal:

```text
POST /account/packs                              body ContentPack         → 201 PublishReceipt
                                                                           → 200 PublishReceipt (replayed)
POST /account/packs/{packId}/reports             body NewReportBody       → 201 { "reportId": string }
                                                                           → 200 { "reportId": string } (repeat)
```

Owner routes, for the configured owner only (invariant 157):

```text
GET  /account/owner/packs                        → 200 { "packs": OwnerPackEntry[], "campaigns": OwnerCampaignEntry[] }
POST /account/owner/packs/{packId}/take-down     → 200 TakeDownReceipt (a repeat answers the first)
PUT  /account/owner/accounts/suspension          body SuspensionBody      → 204
PUT  /account/owner/accounts/limits              body LimitsBody          → 204
GET  /account/owner/reports                      → 200 { "reports": ReportEntry[] }
```

```ts
export interface NewReportBody { readonly version?: string; readonly text: string; }   // text 1–2000 chars
export interface SuspensionBody { readonly issuer: string; readonly subject: string; readonly suspended: boolean; }
export interface LimitsBody extends LimitOverride { readonly issuer: string; readonly subject: string; }
// Both fields null deletes the override row.

export interface OwnerPackEntry {
  readonly packId: string;
  readonly publisher: OwnerKey;
  readonly currentVersion: string;
  readonly publishSeq: number;
  readonly source: "upload" | "import";
  readonly takenDownAt: string | null;           // ISO 8601
}

export interface OwnerCampaignEntry {
  readonly campaignId: string;
  readonly status: CampaignStatus;
  readonly resolutionId: string | null;          // null for the built-in at its initial version
}

export interface ReportEntry {
  readonly reportId: string;
  readonly packId: string;
  readonly version: string | null;
  readonly reporter: OwnerKey;
  readonly text: string;
  readonly reportedAt: string;                   // ISO 8601
}
```

### Edge configuration (C#)

No code. A second named provider under the existing `Platform:Identity:Bearer` section:

```text
Platform:Identity:Bearer:operators:Issuer
Platform:Identity:Bearer:operators:Audiences:0     the game-service audience
Platform:Identity:Bearer:operators:SigningKeys     pinned (G3 invariant 125)
```

The audience is the first entry of Platform's `Audiences` list, as the members provider binds it
(`90-decisions.md`, *The bearer audience key is `Audiences:0`*).

## Persisted schemas

One migration, after G3's. It adds tables and changes no existing row. `change_seq` comes from one
Postgres sequence, `catalogue_change_seq`.

| Table | Column | Type | Null | Owner |
|---|---|---|---|---|
| `pack` | `tenant_id`, `pack_id` | `text` | not null | Host |
| `pack` | `owner_issuer`, `owner_subject` | `text` | not null | Host |
| `pack` | `taken_down_seq` | `bigint` | null | Host |
| `pack` | `taken_down_at` | `timestamptz` | null | Host |
| `pack` | `created_at` | `timestamptz` | not null | Host |
| `pack_version` | `tenant_id`, `pack_id`, `version` | `text` | not null | Host |
| `pack_version` | `change_seq` | `bigint` | not null | Host |
| `pack_version` | `digest` | `text` | not null | Host |
| `pack_version` | `body` | `jsonb` | not null | Engine (pack) |
| `pack_version` | `source` | `text`, `upload` or `import` | not null | Host |
| `pack_version` | `published_at` | `timestamptz` | not null | Host |
| `catalogue_change` | `tenant_id` | `text` | not null | Host |
| `catalogue_change` | `change_seq` | `bigint` | not null | Host |
| `catalogue_change` | `kind` | `text`, `publish` or `take_down` | not null | Host |
| `catalogue_change` | `pack_id` | `text` | not null | Host |
| `catalogue_change` | `version` | `text` | null | Host |
| `catalogue_change` | `actor_issuer`, `actor_subject` | `text` | not null | Host |
| `catalogue_change` | `committed_at` | `timestamptz` | not null | Host |
| `content_epoch` | `tenant_id`, `campaign_id` | `text` | not null | Host |
| `content_epoch` | `campaign_version` | `text` | not null | Engine (the epoch's content address, not the pack's version) |
| `content_epoch` | `digest` | `text` | not null | Engine |
| `content_epoch` | `stored` | `jsonb` | not null | Engine (`StoredEpoch`) |
| `content_epoch` | `resolution_id` | `text` | not null | Engine |
| `content_epoch` | `packs` | `jsonb` | not null | Host |
| `content_epoch` | `change_seq` | `bigint` | not null | Host |
| `content_epoch` | `created_at` | `timestamptz` | not null | Host |
| `campaign_pointer` | `tenant_id`, `campaign_id` | `text` | not null | Host |
| `campaign_pointer` | `state` | `text`, `live` or `withdrawn` | not null | Host |
| `campaign_pointer` | `campaign_version` | `text`, an epoch's `campaign_version` | null | Host |
| `campaign_pointer` | `change_seq` | `bigint` | not null | Host |
| `account_limit` | `tenant_id`, `owner_issuer`, `owner_subject` | `text` | not null | Host |
| `account_limit` | `packs_live`, `sessions_per_month` | `integer` | null | Host |
| `account_limit` | `set_at` | `timestamptz` | not null | Host |
| `publishing_suspension` | `tenant_id`, `owner_issuer`, `owner_subject` | `text` | not null | Host |
| `publishing_suspension` | `suspended_at` | `timestamptz` | not null | Host |
| `pack_report` | `tenant_id`, `report_id` | `text` | not null | Host |
| `pack_report` | `pack_id` | `text` | not null | Host |
| `pack_report` | `version` | `text` | null | Host |
| `pack_report` | `reporter_issuer`, `reporter_subject` | `text` | not null | Host |
| `pack_report` | `text` | `text` | not null | Host |
| `pack_report` | `reported_at` | `timestamptz` | not null | Host |
| `session_start` | `tenant_id`, `session_id` | `text` | not null | Host |
| `session_start` | `owner_issuer`, `owner_subject` | `text` | not null | Host |
| `session_start` | `campaign_id` | `text` | not null | Host |
| `session_start` | `month` | `date`, the first day of the UTC month | not null | Host |
| `session_start` | `idempotency_key` | `text` | null | Host |
| `session_start` | `started_at` | `timestamptz` | not null | Host |
| `content_import` | `tenant_id`, `source` | `text` | not null | Host |
| `content_import` | `manifest_digest` | `text` | null | Host |
| `content_import` | `checked_at` | `timestamptz` | not null | Host |
| `content_import` | `outcome` | `jsonb` | not null | Host |

- **Keys.**
  - `pack` `(tenant_id, pack_id)`; `pack_version` `(tenant_id, pack_id, version)`;
    `catalogue_change` `(tenant_id, change_seq)`.
  - `content_epoch` `(tenant_id, campaign_id, campaign_version)`; `campaign_pointer`
    `(tenant_id, campaign_id)`.
  - `account_limit` and `publishing_suspension` `(tenant_id, owner_issuer, owner_subject)`.
  - `pack_report` `(tenant_id, report_id)`; `session_start` `(tenant_id, session_id)`;
    `content_import` `(tenant_id, source)`.
- **Uniques and checks.**
  - `pack_version (tenant_id, change_seq)` is unique.
  - `session_start (tenant_id, owner_issuer, owner_subject, idempotency_key)` is unique where the
    key is not null.
  - `pack_report (tenant_id, reporter_issuer, reporter_subject, pack_id, coalesce(version, ''))` is
    unique.
  - `campaign_pointer.campaign_version` is not null exactly when `state` is `live`, and a live
    pointer references `content_epoch`.
  - `account_limit` values are non-negative when present.
- **Indexes.** `pack (tenant_id, owner_issuer, owner_subject)` for the live count.
  `session_start (tenant_id, owner_issuer, owner_subject, month)` for the monthly count.
- **Existing rows.** None are touched. A campaign with no pointer row is the built-in's at the
  archive's initial version, so existing sessions and saves keep playing.
- **Platform §7 obligations.** `tenant_id` is a primary-key member of every new table. No G4 column
  enters an engine blob, and the owner never reaches the engine (G3 invariant 113).

## Error semantics

Operation errors are unchanged (G2 invariant 30). The start gate's refusals are **host refusals**,
answered before or instead of the engine's result, outside the contract's status mapping. They use
the same `{ code, correlation }` envelope on both surfaces, as G3's `assertion_refused` does.
Account-surface refusals use that envelope and add the members named below.

| Condition | Answered by | Status | Code | Retryable | Readiness |
|---|---|---|---|---|---|
| Body not a pack, or not JSON | Account surface | 400 | `pack_malformed` | No | — |
| Body over the configured cap | Account surface | 413 | `pack_too_large` | No | — |
| Engine validation refuses | Activation | 422 | `pack_invalid`, with `errors` | No | — |
| A `dependsOn` ref not stored, or taken down | Activation | 422 | `dependency_unavailable`, with `missing` | No | — |
| Version held with another digest | Activation | 409 | `version_exists` | No | — |
| Pack id owned by another account | Activation | 409 | `pack_id_taken` | No | — |
| Pack id taken down | Activation | 409 | `pack_taken_down` | No | — |
| Publisher suspended, checked before the body is read | Account surface | 403 | `publishing_suspended` | No | — |
| Live-pack limit reached | Activation | 403 | `pack_limit_reached`, with `limit` | No | — |
| Committed, activation pending | Activation | 201 | — (`live: false`) | — | — |
| Commit outcome unknown | Activation | 503 | `outcome_unknown` | Yes | — |
| Store unreachable, publish or owner route | Account surface | 503 | `storage_failure` | Yes | — |
| Unknown pack on report or take-down, or a reported version the pack never had | Account surface | 404 | `unknown_pack` | No | — |
| Report body invalid | Account surface | 400 | `report_malformed` | No | — |
| Owner-route body invalid | Account surface | 400 | `request_malformed` | No | — |
| Any principal not the owner, on an owner route | Account surface | As an unrouted path | As an unrouted path | — | — |
| Fresh start on a withdrawn campaign | Start gate | 410 | `campaign_withdrawn` | No | — |
| Fresh start on a paused campaign | Start gate | 503 | `content_paused` | Yes | — |
| Monthly session limit reached | Start gate | 403 | `session_limit_reached`, with `Retry-After` at the next UTC month | After the reset | — |
| Limit or count unreadable at a start | Start gate | 503 | `quota_unavailable` | Yes | — |
| `Idempotency-Key` malformed | Start gate | 400 | `idempotency_key_malformed` | No | — |
| `Idempotency-Key` known for another campaign | Start gate | 409 | `idempotency_key_reused` | No | — |
| Boot not complete | Composition | 503 | — | — | Not ready |
| Stored epoch fails integrity at boot | Composition | — | — | — | The process does not start, naming the epoch. A durable store first reached after startup boots then: the process stays live and not ready, naming the epoch |
| Catalogue unreadable at boot | Composition | 503 | — | — | Not ready, `catalogue_boot_failed`; the boot retries |
| Default limits or owner principal unset | Composition | — | — | — | The process does not start, naming the setting |
| Single-instance lock not acquired in the bounded retry | Composition | — | — | — | The process does not start: `InstanceLockNotAcquired`, with `waitedMs`. A process whose first store attempt was unreachable and later meets a held lock stays live and not ready, `instance_lock_held`, and keeps asking |
| Single-instance lock's connection lost | Composition | 503 on a fresh start | `content_paused` | Yes | Not ready, `instance_lock_lost`; every campaign paused until the lock is retaken and a reload succeeds |

**A refusal is distinguished from an infrastructure failure by code.** `quota_unavailable`,
`content_paused`, `storage_failure` and `outcome_unknown` are infrastructure and retryable. Every
other code is a refusal the caller cannot retry into success.

**`session_limit_reached` names its limit and nothing else on the game surface.** The envelope stays
two members (invariant 162). The limit's value is the owner's to show, not the player's, and the
brief builds no usage page.

**A take-down repeated answers the first receipt.** A take-down of a built-in campaign has no pack
to name and is `unknown_pack`.

## Unresolved

Settled since this contract was written: the manifest address and interval (`90-decisions.md`, *The
production import*), and the operators-realm client, `game-owner` (`90-decisions.md`, *The owner
signs in through an operators client of its own*).

- **Whether a take-down can be lifted** (design, *Open questions* 2). Nothing above declares a lift.
