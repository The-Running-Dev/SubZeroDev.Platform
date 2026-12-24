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
`ContentRegistry`, the validation error) are the vendored engine's (currently 0.19.6) and are not restated.
Owner rulings and recommendations are cited from the design; each is logged in [`90-decisions.md`](90-decisions.md).
G4's `OwnerKey`, `Outcome`, `StoreError`, `CatalogueStore`, `Activation`, `Limits`, `CampaignStatus`,
`PublishReceipt`, `CatalogueRefusal` and `OwnerPackEntry` are cited and extended below, not restated.

## Invariants

| # | Invariant | Owner |
|---|---|---|
| 165 | A pack has exactly one visibility: `public`, `unlisted`, `private` or `shared`. Visibility belongs to the pack, never to a version. A shared pack stores exact `OwnerKey` pairs. Member input names 1–200 distinct, locally issued sharing codes, resolved to pairs in the service's tenant. No live enrolment check is made | Store |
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
| 176 | A refusal names no pack, account or engine error the requester cannot see. For a class the requester is not in, a refusal carries only a count; member-facing affected accounts are limited to previously or currently supplied codes (invariant 197) | Activation |
| 177 | A visibility change that excludes accounts is refused `visibility_conflict` when any excluded class's recomputed resolution is engine-invalid. Nothing is written and the previous visibility stays in force. A recomputation that withdraws a campaign is not a conflict. The member refusal names only eligible affected codes and conflict details within invariants 176 and 197; `every_other_member` denotes the base class only where its details may be disclosed | Activation |
| 178 | Every request reads the snapshot once, at entry. The viewer's class, the campaign's status, the registry and the channel all come from that read. A start that read the snapshot before a swap completes on its epoch | Start gate, Composition |
| 179 | The channel is built per request from one snapshot and one viewer. `current` answers synchronously with the viewer's class's pointed version, and `undefined` for a paused or withdrawn campaign. It reads no store and no session | Activation, Composition |
| 180 | `create-session`, `load-game`, `branch-session`, `resume-session` and every action each receive the viewer from the request's authenticated principal. Nothing infers a viewer from a session id or a `profileId` | Composition |
| 181 | A pointer moved by visibility, pin, unpin, take-down or publish reaches the snapshot only after the live archive holds the epoch it names, for the base and for every class | Activation |
| 182 | `unlisted` reaches every account as `public` does. An unlisted pack is absent from the packs listing, a campaign whose provider for the viewer is an unlisted pack is absent from the campaigns listing, and `list-campaigns` omits it. That campaign stays startable by campaign id | Catalogue, Composition |
| 183 | A listing shows a viewer only what is eligible for them under invariant 167 and live. The campaigns listing shows a campaign only if it is live for the viewer's class and its provider is the built-in or a pack that is not unlisted | Catalogue |
| 184 | Search is a case-insensitive substring match on title alone, applied to the viewer's listing. Pack title is pack id; campaign title is its `titleKey` resolved through the viewer's listed registry strings. It returns nothing the listing would not. Authorship is deferred | Catalogue |
| 185 | The catalogue, usage, self sharing-code and own-version routes are account-surface routes for any verified principal. The game surface gains no operation and no MCP tool | Account surface |
| 186 | A usage read returns the member's live packs, their starts in the current UTC month, and their effective limits. Live packs and limits are the gate's own reads. Starts is the count of ledger rows with the start's month rule (invariant 153). An unreadable store is `storage_failure`, never zero | Store, Account surface |
| 187 | A member can report a pack only if it is eligible for them. Any other pack is `unknown_pack` | Account surface |
| 188 | The owner's routes list every pack, with its visibility, and take-down is unchanged. The owner's play follows the owner's own audience and is never widened | Owner authorization, Resolver |
| 189 | A suspended publisher's visibility changes, pins and unpins are refused `publishing_suspended`. A label write is not | Account surface |
| 190 | Publish, take-down, visibility change, pin, unpin, import entry and reload pass one at a time through the one activation lane (invariant 140). A label write takes a change sequence and no lane slot | Activation |
| 191 | A change's visibility and audience rows, pin row, epochs, base pointers, class pointers and change row commit in one transaction, or none do | Store |
| 192 | The migration creates an empty sharing-code table, inserts one `public` visibility row per existing pack and touches no pointer, epoch, session or ledger row. A boot that finds a pack with no visibility row, or class pointers the audience rows do not produce, fails naming it | Store, Composition |
| 193 | Visibility changes no account's live-pack count. A private, unlisted or shared pack counts against its publisher as any live pack does | Store |
| 194 | Existing saves, the built-in `world-graph-mvp` campaign and every G4 pack resolve, play and replay as before. Every session still records the resolution it started with. A visibility change, pin or label changes no stored epoch and no session | Store, Activation |
| 195 | A pause is per campaign and applies to every class. A campaign whose resolution changed for any class is `paused` when a change's restore or swap fails after commit, or its commit's outcome is unknown. A reload that succeeds clears every pause | Activation |
| 196 | A verified principal can opt in to one stable, tenant-local, cryptographically random sharing code for its exact `OwnerKey`. Issuance is atomic, idempotent and collision-safe. Codes aren't credentials, handles, engine inputs or authorization; no rotation, reassignment, identity-directory lookup or live identity-provider request. Account or gameplay deletion preserves the mapping and audience rows. Issuance changes no catalogue sequence, snapshot, epoch, quota or session | Store, Account surface |
| 197 | Member wire visibility accepts and returns codes, never raw owner pairs or identity/profile claims. Conflicts expose only known recipient codes in disclosable classes, and the base marker only where permitted; other classes are count-only. Receipts expose only campaign ids the requester was entitled to see before or after the change. The original safe publish receipt is persisted and replayed; replay does not apply submitted visibility a second time. Owner moderation remains G4 | Account surface, Activation |

## Amended invariants

| # | Was | Now |
|---|---|---|
| 136 (G4) | … A campaign's provider is the live pack with the highest publish sequence whose current version carries it, else the built-in campaign of that id, else none | … Provider selection is invariant 170: eligible for the viewer, by precedence, with pin-aware current version. The base class's selection is G4's, whenever every pack is public |
| 137 (G4) | … Each campaign resolves separately … A pack whose closure includes a taken-down pack is in no resolution | … Each campaign resolves separately per class (invariant 169). A pack whose closure includes a taken-down pack, or a pack the viewer is excluded from, is in no resolution of that viewer (invariant 167) |
| 140 (G4) | Publishes, take-downs, import entries and reloads pass one at a time through one activation lane | … and visibility changes, pins and unpins (invariant 190) |
| 142 (G4) | … every campaign the change touched is `paused` … | … every campaign whose resolution changed for any class is `paused`, for every class (invariant 195) |
| 143 (G4) | … `list-campaigns` omits it, and a fresh start is refused … | Withdrawn and paused are per class and per viewer, read from the request's snapshot. `list-campaigns` also omits a campaign whose provider for the viewer is unlisted (invariant 182) |
| 156 (G4) | A suspended account's uploads are refused `publishing_suspended`. Suspension changes nothing about its play, its live packs or its stored versions | … Visibility changes, pins and unpins are refused too (invariant 189). Play, live packs and stored versions are unchanged |
| 163 (G4) | Account deletion touches no G4 table … | … and no G5 table. A named account's audience entry and any sharing-code mapping stay after its deletion |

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
  | { readonly kind: "shared"; readonly named: readonly OwnerKey[] };   // 1 to 200 distinct pairs

// Member surface only. SharingCode is validated at runtime, never an identity claim.
export type SharingCode = string;               // exactly 38 ASCII characters: share_ + 32 lowercase hex
export type MemberVisibility =
  | { readonly kind: "public" }
  | { readonly kind: "unlisted" }
  | { readonly kind: "private" }
  | { readonly kind: "shared"; readonly recipientCodes: readonly SharingCode[] }; // 1–200 distinct codes
export interface SharingCodeBody { readonly sharingCode: SharingCode; }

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
  getOrCreateSharingCode(account: OwnerKey): Promise<Outcome<SharingCode, StoreError>>;
  resolveSharingCodes(codes: readonly SharingCode[]): Promise<Outcome<readonly OwnerKey[] | undefined, StoreError>>;
  sharingCodesFor(accounts: readonly OwnerKey[]): Promise<Outcome<readonly (SharingCode | undefined)[], StoreError>>;
  startsThisMonth(account: OwnerKey): Promise<Outcome<number, StoreError>>;   // invariant 186
  setLabel(label: VersionLabel, actor: OwnerKey): Promise<Outcome<number, StoreError>>;  // answers change_seq
}

// CatalogueChange (G4) gains: visibility?, audience rows, pin or unpin, class pointer upserts and deletes.
// commit() is unchanged in shape and runs invariant 191's transaction.
```

`startsThisMonth` and the start gate's count read the same ledger rows by the same month rule. The
in-memory store implements it with the same month filter, so the two stores agree *(F11)*.

The sharing-code store is tenant-scoped. `getOrCreateSharingCode` generates 16 random bytes using
a cryptographic RNG, encodes them as lowercase hex after `share_`, and atomically inserts or
returns the existing mapping. A uniqueness collision with another owner retries generation; a
same-owner race returns the winner's code. Both lookup methods preserve input order, compare
exact strings and return no partial success on store failure. `resolveSharingCodes` returns
`undefined` if any code is unknown in that tenant. `sharingCodesFor` is internal only; an expected
mapping missing for a persisted recipient is an integrity/storage failure, never an excuse to
return its pair. The in-memory implementation has the same uniqueness and idempotency semantics.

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
  readonly withdrawnFor: readonly string[];      // campaign ids withdrawn for some class, projected under invariant 197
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
The lane computes conflict detail against the committed old and proposed audiences: even for a
disclosable class, `affected` includes only recipients in this publisher's previous or submitted
audience (not other members of the class). The base marker is allowed only for a disclosable base
class. The account surface translates those pairs to their immutable known codes; engine errors
are still visibility-filtered. No hidden audience information is returned on success either:
project `PublishReceipt.campaigns` (G4) and `VisibilityReceipt.withdrawnFor` to campaign ids
the caller is entitled to know in the before or after resolution/registry of the change, including
a startable unlisted campaign. Record that safe publish receipt at the original commit; a
same-digest replay returns it with `replayed: true`, not a new projection or new audience write.
Existing G4 receipts retain their original semantics. The pack's wire body and digest exclude
visibility metadata and sharing codes.

### Catalogue (TypeScript, pure over a snapshot and rows)

```ts
export interface PackListing {
  readonly packId: string;
  readonly title: string;
  readonly currentVersion: string;
  readonly pinned: boolean;
  readonly deprecated: boolean;
  readonly visibility: "public" | "private" | "shared";    // never "unlisted": it is not listed
}

export interface CampaignListing {
  readonly campaignId: string;
  readonly title: string;
}

export interface Catalogue {
  packs(viewer: OwnerKey, query?: string): readonly PackListing[];
  campaigns(viewer: OwnerKey, query?: string): readonly CampaignListing[];
}

export function catalogue(snapshot: CatalogueSnapshot, rows: VisibilityRows, packs: readonly LivePackVersion[]): Catalogue;
```

Titles are derived without publisher metadata: pack id for packs, campaign `titleKey` resolved
through the viewer's listed registry strings for campaigns. Neither listing carries an author,
account identifier, handle, display name, email or sharing code.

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
PUT  /account/sharing-code                       → 200 SharingCodeBody (no request body)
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
export interface PublishRequestBody { readonly pack: ContentPack; readonly visibility?: MemberVisibility; }
export interface VisibilityBody { readonly visibility: MemberVisibility; }
export interface MemberVisibilityConflict {
  readonly code: "visibility_conflict";
  readonly correlation: string;
  readonly affected: readonly (SharingCode | "every_other_member")[];
  readonly errors: readonly ValidationError[];
  readonly hiddenCount: number;
}
export interface PinBody { readonly version: string; }
export interface DeprecationBody { readonly deprecated: boolean; readonly note?: string; }

export interface UsageBody {
  readonly packsLive: { readonly used: number; readonly limit: number };
  readonly sessionsThisMonth: { readonly used: number; readonly limit: number; readonly resetsAt: string };  // ISO 8601
}

export interface OwnPackEntry {
  readonly packId: string;
  readonly visibility: MemberVisibility;
  readonly currentVersion: string;
  readonly pinnedVersion: string | null;
  readonly takenDownAt: string | null;
  readonly versions: readonly { readonly version: string; readonly publishSeq: number;
    readonly deprecated: boolean; readonly note: string | null }[];
}
```

`PUT /account/sharing-code` authenticates using G3's verified principal (including an operator acting
as a player). It returns only that caller's code, with `Cache-Control: no-store`, and accepts no
target account. It is not affected by publishing suspension. Codes are intended to be copied and
given to a publisher; they are forwardable addressing tokens, not secrets that authorize play.
There is no code-to-account endpoint, list, search, rotation or automatic provisioning. Do not log
or trace codes, raw pairs or profile claims in member-facing diagnostics.

For the version and visibility routes, authenticate and enforce existing publisher/unknown-pack and
suspension gates before recipient lookup (preserve G4's publish ownership refusal and the G5
visibility route's `unknown_pack`). Validate the strict discriminated member visibility
shape (reject extra identity fields, raw pairs, malformed, missing, duplicate, over-limit or
unknown/cross-tenant codes). Resolve all codes before entering the resolver; do not check Keycloak
or create an identity. A failed validation writes nothing and returns the same
`visibility_malformed` envelope irrespective of the failing recipient. A failed store read is
`storage_failure`, not an unknown-code result. A same-byte retry with valid visibility input
returns the original publish receipt and applies no audience change; explicit visibility mutation
uses the visibility route. Own-packs projects only its publisher's own explicitly named audience
back to the exact codes originally supplied, not implicit publishers or other class members.

`OwnerPackEntry` (G4) gains `visibility: Visibility` and `pinnedVersion: string | null`.

## Persisted schemas

One migration, after G4's. It adds tables, widens one check, and inserts one row per existing pack.
If the S2 migration has already landed, add the sharing-code table in the next additive migration;
never rewrite a deployed migration.
`tenant_id` is a primary-key member of every new table (Platform §7).

| Table | Column | Type | Null | Owner |
|---|---|---|---|---|
| `account_sharing_code` | `tenant_id`, `owner_issuer`, `owner_subject` | `text` | not null | Host |
| `account_sharing_code` | `code` | `text`, `^share_[0-9a-f]{32}$` | not null | Host |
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

- **Keys.** `account_sharing_code` `(tenant_id, owner_issuer, owner_subject)`; `pack_visibility` and `pack_pin` `(tenant_id, pack_id)`; `pack_audience`
  `(tenant_id, pack_id, member_issuer, member_subject)`; `version_label`
  `(tenant_id, pack_id, version)`; `class_pointer` `(tenant_id, class_id, campaign_id)`.
- **Uniques and checks.**
  - `account_sharing_code` has unique `(tenant_id, code)`, the exact code format and length checks above, and no
    foreign key to user, gameplay or session records. Entries are immutable and never recycled.
    The tenant is the existing service scope, not supplied by the member.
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
  and no `class_pointer` or `account_sharing_code` row is written, so the base class is every viewer's class.
- **Platform §7 obligations.** No G5 column enters an engine blob, and the viewer never reaches the
  engine except through the channel's closure.

## Error semantics

Operation errors are unchanged (G2 invariant 30). G5's refusals are host refusals on the account
surface, using G4's `{ code, correlation }` envelope plus the members named below.

| Condition | Status | Code | Retryable |
|---|---|---|---|
| Visibility body invalid, or `shared` with missing, duplicate, malformed, unknown/cross-tenant or over 200 codes | 400 | `visibility_malformed` | No |
| Pin or label names a version the pack does not hold | 404 | `unknown_version` | No |
| Visibility, pin or label route for a pack the caller did not first publish | 404 | `unknown_pack` | No |
| Resolution engine-invalid for some class, on publish, pin or unpin | 422 | `resolution_invalid`, with `errors` for the caller's classes and `hiddenCount` | No |
| Narrowing that would leave an excluded member invalid | 409 | `visibility_conflict`, with `affected`, `errors`, `hiddenCount`. The previous visibility stays in force | No |
| A `dependsOn` ref the publisher cannot see | 422 | `dependency_unavailable`, as for a ref not stored | No |
| Suspended publisher, on a visibility, pin or unpin route | 403 | `publishing_suspended` | No |
| Deprecation body invalid | 400 | `request_malformed` | No |
| Search query over 200 characters | 400 | `request_malformed` | No |
| Usage, listing, own-packs or sharing-code issuance/lookup cannot reach the store | 503 | `storage_failure` | Yes |
| Commit outcome unknown, or committed and not yet live | 503 or 200 `live: false` | `outcome_unknown` | Yes |
| Fresh start on a paused or withdrawn campaign, per the viewer's class | 503 or 410 | `content_paused`, `campaign_withdrawn` | As G4 |

**A report on a pack the viewer is not eligible for is `unknown_pack`.** A take-down repeated, a
refusal on an owner route and every start-gate refusal are G4's.

**Invariant 176 governs every refusal's detail.** `errors` carries only engine errors that concern a
pack the caller can see.

## Unresolved

- **Whether a take-down can be lifted** (G4, still open). Nothing above declares a lift.
- **The composition point that tells `list-campaigns` from other operations** (design, *Open
  questions* 3). Invariant 182 holds on either implementation.
