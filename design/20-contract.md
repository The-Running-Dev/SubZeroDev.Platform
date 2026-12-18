# Contract — catalogue, visibility and members' own versions (G5)

**Document status:** Contract. Derived from [`10-design.md`](10-design.md). It is authoritative for
the artifacts and modules it describes. [`00-brief.md`](00-brief.md) stays authoritative for scope
and non-goals.

Two languages are used, unchanged: **TypeScript** with `strict` for the Node workload, and **C#**
with nullable reference types for the .NET edge. G5 adds no C#.

**[`g1`](g1/20-contract.md), [`g2`](g2/20-contract.md), [`g3`](g3/20-contract.md) and
[`g4`](g4/20-contract.md) stay authoritative for everything they declare.** This document declares
only what visibility, the catalogue, usage and members' own versions add. It names every earlier
declaration it amends and never restates one.

**Invariant numbering continues G4's, from 165.** Earlier invariants that G5 amends are listed under
[*Amended invariants*](#amended-invariants), not rewritten.

The engine's shapes (`ContentPack`, `PackRef`, `StoredEpoch`, `ContentChannel`, `ContentScope`,
`ContentRegistry`, the validation error) are the vendored 0.19.5's and are not restated. Owner rulings
and recommendations are cited from the design; each is logged in [`90-decisions.md`](90-decisions.md).
G4's `OwnerKey`, `Outcome`, `StoreError`, `CatalogueStore`, `Activation`, `Limits`, `CampaignStatus`,
`PublishReceipt`, `CatalogueRefusal` and `OwnerPackEntry` are cited and extended below, not restated.

## Invariants

| # | Invariant | Owner |
|---|---|---|
| 165 | A pack has exactly one visibility: `public`, `unlisted`, `private` or `shared`. Visibility belongs to the pack, never to a version. A shared pack's named accounts are `OwnerKey` pairs. Naming checks no enrolment | Store |
| 166 | A pack's audience is: every account for `public` and `unlisted`; its publisher for `private`; its publisher and its named accounts for `shared`. The publisher is in every audience | Resolver |
| 167 | A pack is in a viewer's resolution if and only if it is live, the viewer is in its audience, and every pack in its exact-version `dependsOn` closure is live and has the viewer in its audience. A viewer in every audience resolves the exact archived dependency | Resolver |
| 168 | A publish names a dependency only if the dependency is visible to the publisher. Any other ref is refused `dependency_unavailable`, indistinguishable from a ref that is not stored | Activation |
| 169 | A viewer's class is the set of restricted live packs whose audience includes the viewer. Viewers with the same set resolve identically. The empty set is the base class, and the base class is G4's pointers. A class id is a digest of its sorted pack ids | Resolver |
| 170 | A pack's precedence is the highest publish sequence among its versions, derived from the version rows and stored nowhere. A campaign's provider is the eligible live pack whose current version carries it, with the highest precedence, else the built-in, else none. A pin, an unpin, a visibility change, a take-down and a label never change a precedence | Resolver, Store |
| 171 | A pack's current version is its pinned version if it has a pin, else its latest publish. A publish while pinned adds the version, takes a new precedence, and leaves the pin as the current version | Store, Resolver |
| 172 | A pin names a version the pack holds, passes the same validation as a publish for every class, takes a change sequence, and is not counted as a publish. Rolling back is pinning an earlier version. An unpin is validated the same way | Activation |
| 173 | Deprecation is a label on a version. It changes no resolution, no pointer, no eligibility and no precedence. A deprecated version stays startable by new games, runnable by running games, pinnable, and eligible to be current | Store, Account surface |
| 174 | Class pointers are eager. Every change that moves a resolution recomputes, for every class, every campaign it touches and every campaign a live restricted pack touches. A class pointer row exists exactly where its class's resolution of that campaign differs from the base's | Activation, Store |
| 175 | Each ordered pack list is validated by the engine once, in a scratch archive restored from every epoch the live archive holds. A list whose epoch is held is reused. A change whose resolution is engine-invalid for any class commits nothing and moves no pointer | Activation |
| 176 | A refusal names no pack, account or engine error the requester cannot see. For a class the requester is not in, a refusal carries only a count | Activation |
| 177 | A visibility change that excludes accounts is refused `visibility_conflict` when any excluded class's recomputed resolution is engine-invalid. Nothing is written and the previous visibility stays in force. A recomputation that withdraws a campaign is not a conflict. The refusal names the affected members and the conflict, within invariant 176, and "every other member" for the base class | Activation |
| 178 | Every request reads the snapshot once, at entry. The viewer's class, the campaign's status, the registry and the channel all come from that read. A start that read the snapshot before a swap completes on its epoch | Start gate, Composition |
| 179 | The channel is built per request from one snapshot and one viewer. `current` answers synchronously with the viewer's class's pointed version, and `undefined` for a paused or withdrawn campaign. It reads no store and no session | Activation, Composition |
| 180 | `create-session`, `load-game`, `branch-session`, `resume-session` and every action each receive the viewer from the request's authenticated principal. Nothing infers a viewer from a session id or a `profileId` | Composition |
| 181 | A pointer moved by visibility, pin, unpin, take-down or publish reaches the snapshot only after the live archive holds the epoch it names, for the base and for every class | Activation |
| 182 | `unlisted` reaches every account as `public` does. An unlisted pack is absent from the packs listing, a campaign whose provider for the viewer is an unlisted pack is absent from the campaigns listing, and `list-campaigns` omits it. That campaign stays startable by campaign id | Catalogue, Composition |
| 183 | A listing shows a viewer only what is eligible for them under invariant 167 and live. The campaigns listing shows a campaign only if it is live for the viewer's class and its provider is the built-in or a pack that is not unlisted | Catalogue |
| 184 | Search is a case-insensitive match on title and author, applied to the viewer's listing. It returns nothing the listing would not | Catalogue |
| 185 | The catalogue, usage and own-version routes are account-surface routes for any verified principal. The game surface gains no operation and no MCP tool | Account surface |
| 186 | A usage read returns the member's live packs, their starts in the current UTC month, and their effective limits. Live packs and limits are the gate's own reads. Starts is the count of ledger rows with the start's month rule (invariant 153). An unreadable store is `storage_failure`, never zero | Store, Account surface |
| 187 | A member can report a pack only if it is eligible for them. Any other pack is `unknown_pack` | Account surface |
| 188 | The owner's routes list every pack, with its visibility, and take-down is unchanged. The owner's play follows the owner's own audience and is never widened | Owner authorization, Resolver |
| 189 | A suspended publisher's visibility changes, pins and unpins are refused `publishing_suspended`. A label write is not | Account surface |
| 190 | Publish, take-down, visibility change, pin, unpin, import entry and reload pass one at a time through the one activation lane (invariant 140). A label write takes a change sequence and no lane slot | Activation |
| 191 | A change's visibility and audience rows, pin row, epochs, base pointers, class pointers and change row commit in one transaction, or none do | Store |
| 192 | The migration inserts one `public` visibility row per existing pack and touches no pointer, epoch, session or ledger row. A boot that finds a pack with no visibility row, or class pointers the audience rows do not produce, fails naming it | Store, Composition |
| 193 | Visibility changes no account's live-pack count. A private, unlisted or shared pack counts against its publisher as any live pack does | Store |
| 194 | Existing saves, the built-in `world-graph-mvp` campaign and every G4 pack resolve, play and replay as before. Every session still records the resolution it started with. A visibility change, pin or label changes no stored epoch and no session | Store, Activation |
| 195 | A pause is per campaign and applies to every class. A campaign whose resolution changed for any class is `paused` when a change's restore or swap fails after commit, or its commit's outcome is unknown. A reload that succeeds clears every pause | Activation |

## Amended invariants

| # | Was | Now |
|---|---|---|
| 136 (G4) | … A campaign's provider is the live pack with the highest publish sequence whose current version carries it, else the built-in campaign of that id, else none | … Provider selection is invariant 170: eligible for the viewer, by precedence, with pin-aware current version. The base class's selection is G4's, whenever every pack is public |
| 137 (G4) | … Each campaign resolves separately … A pack whose closure includes a taken-down pack is in no resolution | … Each campaign resolves separately per class (invariant 169). A pack whose closure includes a taken-down pack, or a pack the viewer is excluded from, is in no resolution of that viewer (invariant 167) |
| 140 (G4) | Publishes, take-downs, import entries and reloads pass one at a time through one activation lane | … and visibility changes, pins and unpins (invariant 190) |
| 142 (G4) | … every campaign the change touched is `paused` … | … every campaign whose resolution changed for any class is `paused`, for every class (invariant 195) |
| 143 (G4) | … `list-campaigns` omits it, and a fresh start is refused … | Withdrawn and paused are per class and per viewer, read from the request's snapshot. `list-campaigns` also omits a campaign whose provider for the viewer is unlisted (invariant 182) |
| 156 (G4) | A suspended account's uploads are refused `publishing_suspended`. Suspension changes nothing about its play, its live packs or its stored versions | … Visibility changes, pins and unpins are refused too (invariant 189). Play, live packs and stored versions are unchanged |
| 163 (G4) | Account deletion touches no G4 table … | … and no G5 table. A named account's entry in an audience stays after its deletion |

G4 invariants 133–135, 138, 139, 141, 144–155, 157–162 and 164 hold as written. The listed registry
and the startable registry are both built from epochs the live archive holds, so invariant 141 holds
for them.

## Public surface

Signatures only. Shapes already in the tree are not restated.

### Visibility (TypeScript)

```ts
export type Visibility =
  | { readonly kind: "public" }
  | { readonly kind: "unlisted" }
  | { readonly kind: "private" }
  | { readonly kind: "shared"; readonly named: readonly OwnerKey[] };   // 1 to 200 entries

export type ClassId = string;                    // a digest of the sorted restricted pack ids

export interface PackAudience {
  readonly packId: string;
  readonly publisher: OwnerKey;
  readonly visibility: Visibility;
  readonly takenDown: boolean;
}

export interface PackPin {
  readonly packId: string;
  readonly version: string;
}

export interface VersionLabel {
  readonly packId: string;
  readonly version: string;
  readonly deprecated: boolean;
  readonly note: string | null;                  // 0 to 500 characters
}
```

### Resolver (TypeScript, pure)

G4's `resolveCatalogue` is replaced by one that takes the audiences and the pins.

```ts
export interface ViewerClasses {
  classOf(viewer: OwnerKey): ClassId | undefined;          // undefined: the base class
  readonly classes: ReadonlySet<ClassId>;                  // every non-base class
  members(id: ClassId): readonly OwnerKey[];               // the named accounts and publishers in it
}

export function classesOf(audiences: readonly PackAudience[]): ViewerClasses;

export function eligible(pack: string, viewerClass: ClassId | undefined, live: readonly LivePackVersion[],
  audiences: readonly PackAudience[]): boolean;            // invariant 167

export interface ClassResolution {
  readonly classId: ClassId | undefined;
  readonly campaigns: ReadonlyMap<string, CampaignResolution | "withdrawn">;
}

export function resolveCatalogue(
  live: readonly LivePackVersion[],                         // each pack's current version, pin applied
  audiences: readonly PackAudience[],
  builtIn: ContentRegistry,
  touched: ReadonlySet<string>,
): ReadonlyMap<ClassId | "base", ReadonlyMap<string, CampaignResolution | "withdrawn">>;

export function providerOf(campaignId: string, classId: ClassId | undefined,
  live: readonly LivePackVersion[], audiences: readonly PackAudience[]): string | "built-in" | undefined;
```

`CampaignResolution` is G4's. `LivePackVersion` gains the pack's precedence and its pinned flag.

### Store (TypeScript)

```ts
export interface VisibilityRows {
  readonly audiences: readonly PackAudience[];
  readonly pins: readonly PackPin[];
  readonly labels: readonly VersionLabel[];
  readonly classPointers: readonly ClassPointer[];
}

export interface ClassPointer {
  readonly classId: ClassId;
  readonly campaignId: string;
  readonly state: "live" | "withdrawn";
  readonly campaignVersion: string | null;
  readonly changeSeq: number;
}

export interface CatalogueStore {                // G4's, extended
  loadVisibility(): Promise<Outcome<VisibilityRows, StoreError>>;
  startsThisMonth(account: OwnerKey): Promise<Outcome<number, StoreError>>;   // invariant 186
  setLabel(label: VersionLabel, actor: OwnerKey): Promise<Outcome<number, StoreError>>;  // answers change_seq
}

// CatalogueChange (G4) gains: visibility?, audience rows, pin or unpin, class pointer upserts and deletes.
// commit() is unchanged in shape and runs invariant 191's transaction.
```

`startsThisMonth` and the start gate's count read the same ledger rows by the same month rule. The
in-memory store implements it with the same month filter, so the two stores agree *(F11)*.

### Activation (TypeScript)

```ts
export type ViewerStatus = CampaignStatus;       // live | withdrawn | paused, for one viewer

export interface CatalogueSnapshot {             // G4's, extended
  readonly generation: number;
  statusFor(viewer: OwnerKey, campaignId: string): ViewerStatus | undefined;
  startableRegistry(viewer: OwnerKey): ContentRegistry;     // every campaign live for the viewer
  listedRegistry(viewer: OwnerKey): ContentRegistry;        // the same, without unlisted-only campaigns
  classOf(viewer: OwnerKey): ClassId | undefined;
}
// G4's status(campaignId) and registry remain, answering for the base class.

export interface PublishRequest {
  readonly pack: ContentPack;
  readonly body: JsonValue;
  readonly visibility?: Visibility;              // required for a new pack on the new route
}

export interface VisibilityReceipt {
  readonly packId: string;
  readonly changeSeq: number;
  readonly live: boolean;
  readonly withdrawnFor: readonly string[];      // campaign ids withdrawn for some class
}

export interface PinReceipt {
  readonly packId: string;
  readonly version: string | null;               // null after an unpin
  readonly changeSeq: number;
  readonly live: boolean;
}

export type VisibilityRefusal =
  | { readonly code: "visibility_conflict"; readonly affected: readonly (OwnerKey | "every_other_member")[];
      readonly errors: readonly ValidationError[]; readonly hiddenCount: number }
  | { readonly code: "resolution_invalid"; readonly errors: readonly ValidationError[]; readonly hiddenCount: number }
  | { readonly code: "unknown_version" | "visibility_malformed" | "not_publisher" };

export interface Activation {                    // G4's, extended
  channelFor(snapshot: CatalogueSnapshot, viewer: OwnerKey): ContentChannel;   // invariant 179
  setVisibility(packId: string, publisher: OwnerKey, visibility: Visibility):
    Promise<Outcome<VisibilityReceipt, CatalogueRefusal | VisibilityRefusal>>;
  pin(packId: string, publisher: OwnerKey, version: string):
    Promise<Outcome<PinReceipt, CatalogueRefusal | VisibilityRefusal>>;
  unpin(packId: string, publisher: OwnerKey): Promise<Outcome<PinReceipt, CatalogueRefusal | VisibilityRefusal>>;
  publish(submission: PackSubmission & { readonly visibility?: Visibility }):
    Promise<Outcome<PublishReceipt, CatalogueRefusal | VisibilityRefusal>>;
}
```

`hiddenCount` is the number of invalid classes the requester is not in (invariant 176).

### Catalogue (TypeScript, pure over a snapshot and rows)

```ts
export interface PackListing {
  readonly packId: string;
  readonly title: string;
  readonly author: string;
  readonly currentVersion: string;
  readonly pinned: boolean;
  readonly deprecated: boolean;
  readonly visibility: "public" | "private" | "shared";    // never "unlisted": it is not listed
}

export interface CampaignListing {
  readonly campaignId: string;
  readonly title: string;
  readonly author: string;
}

export interface Catalogue {
  packs(viewer: OwnerKey, query?: string): readonly PackListing[];
  campaigns(viewer: OwnerKey, query?: string): readonly CampaignListing[];
}

export function catalogue(snapshot: CatalogueSnapshot, rows: VisibilityRows, packs: readonly LivePackVersion[]): Catalogue;
```

### Start gate and composition (TypeScript)

```ts
// G4's startGate(activation, storage, store) now takes the request's snapshot and viewer from
// its caller. The session layer it builds uses startableRegistry(viewer) and channelFor(snapshot, viewer).
// list-campaigns alone is built on listedRegistry(viewer).
```

### Account surface (HTTP)

Member routes, for any verified principal, beside G4's:

```text
GET  /account/catalogue/packs?q=                 → 200 { "packs": PackListing[] }
GET  /account/catalogue/campaigns?q=             → 200 { "campaigns": CampaignListing[] }
GET  /account/usage                              → 200 UsageBody
GET  /account/packs                              → 200 { "packs": OwnPackEntry[] }
PUT  /account/packs/{packId}/versions/{version}  body PublishRequestBody → 201 PublishReceipt
                                                                           → 200 PublishReceipt (replayed)
PUT  /account/packs/{packId}/visibility          body VisibilityBody     → 200 VisibilityReceipt
PUT  /account/packs/{packId}/pin                 body PinBody            → 200 PinReceipt
DELETE /account/packs/{packId}/pin               → 200 PinReceipt
PUT  /account/packs/{packId}/versions/{version}/deprecation   body DeprecationBody → 204
```

G4's `POST /account/packs` and `POST /account/packs/{packId}/reports` keep their bodies and replies. On
`POST /account/packs`, a new pack is `public` and a new version of an existing pack leaves the
visibility alone.

```ts
export interface PublishRequestBody { readonly pack: ContentPack; readonly visibility?: Visibility; }
export interface VisibilityBody { readonly visibility: Visibility; }
export interface PinBody { readonly version: string; }
export interface DeprecationBody { readonly deprecated: boolean; readonly note?: string; }

export interface UsageBody {
  readonly packsLive: { readonly used: number; readonly limit: number };
  readonly sessionsThisMonth: { readonly used: number; readonly limit: number; readonly resetsAt: string };  // ISO 8601
}

export interface OwnPackEntry {
  readonly packId: string;
  readonly visibility: Visibility;
  readonly currentVersion: string;
  readonly pinnedVersion: string | null;
  readonly takenDownAt: string | null;
  readonly versions: readonly { readonly version: string; readonly publishSeq: number;
    readonly deprecated: boolean; readonly note: string | null }[];
}
```

`OwnerPackEntry` (G4) gains `visibility: Visibility` and `pinnedVersion: string | null`.

## Persisted schemas

One migration, after G4's. It adds tables, widens one check, and inserts one row per existing pack.
`tenant_id` is a primary-key member of every new table (Platform §7).

| Table | Column | Type | Null | Owner |
|---|---|---|---|---|
| `pack_visibility` | `tenant_id`, `pack_id` | `text` | not null | Host |
| `pack_visibility` | `kind` | `text`, `public`, `unlisted`, `private` or `shared` | not null | Host |
| `pack_visibility` | `change_seq` | `bigint` | not null | Host |
| `pack_visibility` | `set_at` | `timestamptz` | not null | Host |
| `pack_audience` | `tenant_id`, `pack_id` | `text` | not null | Host |
| `pack_audience` | `member_issuer`, `member_subject` | `text` | not null | Host |
| `pack_pin` | `tenant_id`, `pack_id` | `text` | not null | Host |
| `pack_pin` | `version` | `text` | not null | Host |
| `pack_pin` | `change_seq` | `bigint` | not null | Host |
| `version_label` | `tenant_id`, `pack_id`, `version` | `text` | not null | Host |
| `version_label` | `deprecated` | `boolean` | not null | Host |
| `version_label` | `note` | `text` | null | Host |
| `version_label` | `change_seq` | `bigint` | not null | Host |
| `class_pointer` | `tenant_id`, `class_id`, `campaign_id` | `text` | not null | Host |
| `class_pointer` | `state` | `text`, `live` or `withdrawn` | not null | Host |
| `class_pointer` | `campaign_version` | `text`, an epoch's `campaign_version` | null | Host |
| `class_pointer` | `change_seq` | `bigint` | not null | Host |

- **Keys.** `pack_visibility` and `pack_pin` `(tenant_id, pack_id)`; `pack_audience`
  `(tenant_id, pack_id, member_issuer, member_subject)`; `version_label`
  `(tenant_id, pack_id, version)`; `class_pointer` `(tenant_id, class_id, campaign_id)`.
- **Uniques and checks.**
  - `pack_visibility.pack_id` references `pack`, and `pack_audience` rows exist only for a `shared`
    pack.
  - `pack_pin` references `pack_version` by `(tenant_id, pack_id, version)`.
  - `version_label` references `pack_version`, and a `note` is at most 500 characters.
  - `class_pointer.campaign_version` is not null exactly when `state` is `live`, and a live row
    references `content_epoch`.
  - **`catalogue_change.kind` is widened** to `publish`, `take_down`, `visibility`, `pin`, `unpin` and
    `deprecation`. No row changes.
- **Indexes.** `pack_audience (tenant_id, member_issuer, member_subject)` for a member's listing;
  `class_pointer (tenant_id, campaign_id)`.
- **Existing rows.** One `pack_visibility` row, `public`, per existing `pack` row. **No existing row is
  updated.** No `campaign_pointer`, `content_epoch`, `pack_version` or `session_start` row is touched,
  and no `class_pointer` row is written, so the base class is every viewer's class.
- **Platform §7 obligations.** No G5 column enters an engine blob, and the viewer never reaches the
  engine except through the channel's closure.

## Error semantics

Operation errors are unchanged (G2 invariant 30). G5's refusals are host refusals on the account
surface, using G4's `{ code, correlation }` envelope plus the members named below.

| Condition | Status | Code | Retryable |
|---|---|---|---|
| Visibility body invalid, or `shared` with no or over 200 named accounts | 400 | `visibility_malformed` | No |
| Pin or label names a version the pack does not hold | 404 | `unknown_version` | No |
| Visibility, pin or label route for a pack the caller did not first publish | 404 | `unknown_pack` | No |
| Resolution engine-invalid for some class, on publish, pin or unpin | 422 | `resolution_invalid`, with `errors` for the caller's classes and `hiddenCount` | No |
| Narrowing that would leave an excluded member invalid | 409 | `visibility_conflict`, with `affected`, `errors`, `hiddenCount`. The previous visibility stays in force | No |
| A `dependsOn` ref the publisher cannot see | 422 | `dependency_unavailable`, as for a ref not stored | No |
| Suspended publisher, on a visibility, pin or unpin route | 403 | `publishing_suspended` | No |
| Deprecation body invalid | 400 | `request_malformed` | No |
| Search query over 200 characters | 400 | `request_malformed` | No |
| Usage, listing or own-packs read cannot reach the store | 503 | `storage_failure` | Yes |
| Commit outcome unknown, or committed and not yet live | 503 or 200 `live: false` | `outcome_unknown` | Yes |
| Fresh start on a paused or withdrawn campaign, per the viewer's class | 503 or 410 | `content_paused`, `campaign_withdrawn` | As G4 |

**A report on a pack the viewer is not eligible for is `unknown_pack`.** A take-down repeated, a
refusal on an owner route and every start-gate refusal are G4's.

**Invariant 176 governs every refusal's detail.** `errors` carries only engine errors that concern a
pack the caller can see.

## Unresolved

- **How one member names another** (design, *Open questions* 1). The contract accepts `OwnerKey`
  pairs. It declares no handle, invitation code or lookup route.
- **Whether a take-down can be lifted** (G4, still open). Nothing above declares a lift.
- **Where a pack's title and author come from for search and listings.** `PackListing` and
  `CampaignListing` carry both. The slice that builds them reads the engine's pack format and fixes
  the source before declaring a field.
- **The composition point that tells `list-campaigns` from other operations** (design, *Open
  questions* 3). Invariant 182 holds on either implementation.
