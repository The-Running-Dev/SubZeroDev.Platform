/**
 * The catalogue's activation and the start gate (G4, `design/g4/20-contract.md`, "Catalogue,
 * activation and the start gate (TypeScript)").
 *
 * One live archive holds every epoch the process can play. Boot restores the stored epochs into it
 * in change order before the service reports ready (invariant 145); a publish validates its
 * candidate in a scratch archive first (invariant 135), commits one change under one sequence
 * number (invariants 136, 139) through one lane (invariant 140), and only then restores the new
 * epochs into the live archive and repoints the campaigns (invariant 141). The session layer reads
 * the snapshot's registry and the channel; a campaign no pack provides is the built-in, last
 * (invariant 146).
 *
 * This module may import engine values; `store.ts` must not import it (`tests/dependency-direction`).
 */
import {
  buildValidatedPackRegistry,
  canonicalDigest,
  computeResolutionId,
  createContentArchive,
  fromPortable,
} from "@the-running-dev/game-engine";
import type {
  BuiltCampaign,
  CampaignAttachment,
  Campaign,
  ContentArchive,
  ContentChannel,
  ContentPack,
  ContentRegistry,
  KindRegistry,
  LocKey,
  PackRef,
  PortableCampaign,
  SessionPersistence,
  SessionStore,
  StoredEpoch,
  ValidationError,
} from "@the-running-dev/game-engine";
import { err, ok } from "./types.js";
import type {
  Activation,
  AuthoredPack,
  RevisionExpectation,
  BootFailure,
  CampaignResolution,
  CampaignStatus,
  CatalogueRefusal,
  ClassId,
  CatalogueRows,
  CatalogueSnapshot,
  CatalogueStore,
  CatalogueChange,
  VisibilityReceipt,
  PinReceipt,
  StoredPublishReceipt,
  ClassPointer,
  ClassPointerChanges,
  NewClassPointer,
  Visibility,
  CreateSessionGate,
  JsonValue,
  LivePackVersion,
  NewEpoch,
  NewPointer,
  Outcome,
  OwnerCampaignEntry,
  OwnerKey,
  OwnPackRecord,
  OwnerListing,
  OwnerPackEntry,
  OwnerScopedStorage,
  PackAudience,
  PackSubmission,
  PublicationState,
  PublishReceipt,
  StartGuard,
  StartOutcome,
  StoreError,
  TakeDownReceipt,
  ViewerClasses,
  VisibilityRows,
} from "./types.js";

// ------------------------------------------------------------------------------------ the pack wire form

/** What `POST /account/packs` reads: a pack whose campaigns are portable campaign bodies and whose
 *  strings are one record (`design/g4/90-decisions.md`, "The pack's wire form"). */
export interface DecodedPack {
  readonly pack: ContentPack;
  readonly body: JsonValue;
  /** `canonicalDigest` of the body: the version row's digest (invariant 133). */
  readonly digest: string;
}

const PLACEHOLDER_CATALOG = { title: "", description: "", duration: "", contentNotice: "", featured: false };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Structure only: anything that is not this shape is `pack_malformed` (S1.6). Whether the content
 *  is valid is the engine's question, asked by `publish` (`pack_invalid`, S1.5). */
export function decodePack(body: unknown): DecodedPack | undefined {
  if (!isRecord(body)) return undefined;
  const { id, version, kindId, dependsOn, campaigns, strings, attachments } = body;
  if (!nonEmptyString(id) || !nonEmptyString(version) || !nonEmptyString(kindId)) return undefined;
  if (!Array.isArray(dependsOn) || !Array.isArray(campaigns) || !isRecord(strings)) return undefined;
  if (attachments !== undefined && !Array.isArray(attachments)) return undefined;
  const attached: CampaignAttachment[] = [];
  for (const attachment of attachments ?? []) {
    const decoded = decodeAttachment(attachment);
    if (decoded === undefined) return undefined;
    attached.push(decoded);
  }
  const refs: PackRef[] = [];
  for (const ref of dependsOn) {
    if (!isRecord(ref) || !nonEmptyString(ref["id"]) || !nonEmptyString(ref["version"])) return undefined;
    refs.push({ id: ref["id"], version: ref["version"] });
  }
  for (const value of Object.values(strings)) {
    if (typeof value !== "string") return undefined;
  }
  const built: BuiltCampaign[] = [];
  for (const campaign of campaigns) {
    if (!isRecord(campaign)) return undefined;
    if (!nonEmptyString(campaign["id"]) || !nonEmptyString(campaign["version"]) || !nonEmptyString(campaign["kindId"])) {
      return undefined;
    }
    try {
      const portable = { formatVersion: 2, catalog: PLACEHOLDER_CATALOG, campaign, strings: {} } as unknown as PortableCampaign;
      built.push(fromPortable(portable).built);
    } catch {
      return undefined;
    }
  }
  const pack: ContentPack = {
    id,
    version,
    kindId,
    dependsOn: refs,
    campaigns: built,
    strings: new Map(Object.entries(strings as Record<string, string>)) as ReadonlyMap<LocKey, string>,
    ...(attached.length > 0 ? { attachments: attached } : {}),
  } as ContentPack;
  return { pack, body: body as JsonValue, digest: canonicalDigest(body) };
}

/** An attachment's envelope (engine content-pack spec §3a): a host id, and an include naming its
 *  module by id and authored version. The binding and payload are the kind's, checked by validation. */
function decodeAttachment(value: unknown): CampaignAttachment | undefined {
  if (!isRecord(value) || !nonEmptyString(value["hostCampaignId"]) || !isRecord(value["include"])) return undefined;
  const include = value["include"];
  const ref = include["ref"];
  if (!nonEmptyString(include["alias"]) || !isRecord(ref) || !nonEmptyString(ref["id"]) || !nonEmptyString(ref["version"])) {
    return undefined;
  }
  return value as unknown as CampaignAttachment;
}

// ------------------------------------------------------------------------------------ authored content

const AUTHORED_MEMBERS = new Set(["id", "version", "kindId", "campaigns", "strings"]);

/** Whether authoring can rewrite a stored body without losing anything: it holds only the members
 *  authoring writes, and `dependsOn` or `attachments` only if empty. */
export function isAuthorable(body: JsonValue): boolean {
  if (!isRecord(body)) return false;
  return Object.entries(body).every(
    ([member, value]) =>
      AUTHORED_MEMBERS.has(member) ||
      ((member === "dependsOn" || member === "attachments") && Array.isArray(value) && value.length === 0),
  );
}

export function bodyCampaignIds(body: unknown): readonly string[] {
  const campaigns = isRecord(body) && Array.isArray(body["campaigns"]) ? body["campaigns"] : [];
  return campaigns.map((campaign) => (isRecord(campaign) ? String(campaign["id"]) : ""));
}

/** Stands for a pack's visibility, recipients included, without naming them. */
export function audienceToken(visibility: Visibility): string {
  const named =
    visibility.kind === "shared"
      ? [...new Set(visibility.named.map((owner) => JSON.stringify([owner.issuer, owner.subject])))].sort()
      : [];
  return canonicalDigest({ kind: visibility.kind, named });
}

function listAuthored(rows: CatalogueRows, visibility: VisibilityRows, publisher: OwnerKey): readonly AuthoredPack[] {
  const audiences = new Map(visibility.audiences.map((audience) => [audience.packId, audience.visibility]));
  const pins = new Map(visibility.pins.map((pin) => [pin.packId, pin.version]));
  const own: AuthoredPack[] = [];
  for (const pack of rows.packs) {
    if (!sameOwner(pack.owner, publisher)) continue;
    const held = audiences.get(pack.packId);
    const versions = rows.versions
      .filter((row) => row.packId === pack.packId)
      .sort((a, b) => a.changeSeq - b.changeSeq)
      .map((row) => ({ version: row.version, publishSeq: row.changeSeq, body: row.body }));
    if (held === undefined || versions.length === 0) continue;
    own.push({
      packId: pack.packId,
      visibility: held,
      pinnedVersion: pins.get(pack.packId) ?? null,
      takenDown: pack.takenDownAt !== null,
      versions,
    });
  }
  return own.sort((a, b) => byString(a.packId, b.packId));
}

// ------------------------------------------------------------------------------------ the resolver

function campaignIds(pack: ContentPack): readonly string[] {
  return pack.campaigns.map((built) => built.campaign.id);
}

/** The campaigns a pack attaches to: hosts it does not have to carry. */
function attachedTo(pack: ContentPack): readonly string[] {
  return (pack.attachments ?? []).map((attachment) => attachment.hostCampaignId);
}

/** Every campaign a pack's resolution can change: those it carries and those it attaches to. */
function reachedBy(pack: ContentPack): readonly string[] {
  return [...campaignIds(pack), ...attachedTo(pack)];
}

function refKey(ref: PackRef): string {
  return JSON.stringify([ref.id, ref.version]);
}

/** Finds a stored pack version by exact `{ id, version }`. */
export type PackLookup = (ref: PackRef) => ContentPack | undefined;

/**
 * The `dependsOn` closure of `pack`, by exact version (invariant 137): each dependency after its
 * own dependencies, each once. A ref `lookup` cannot find is `missing`, and its own dependencies
 * are unknown.
 */
export function dependencyClosure(
  pack: ContentPack,
  lookup: PackLookup,
): { readonly packs: readonly PackRef[]; readonly missing: readonly PackRef[] } {
  const packs: PackRef[] = [];
  const missing: PackRef[] = [];
  const seen = new Set<string>([refKey({ id: pack.id, version: pack.version })]);
  const visit = (from: ContentPack): void => {
    for (const dependency of from.dependsOn) {
      const ref = { id: dependency.id, version: dependency.version };
      if (seen.has(refKey(ref))) continue;
      seen.add(refKey(ref));
      const found = lookup(ref);
      if (found === undefined) {
        missing.push(ref);
        continue;
      }
      visit(found);
      packs.push(ref);
    }
  };
  visit(pack);
  return { packs, missing };
}

/**
 * Each touched campaign, resolved on its own (invariant 137). The provider is the live pack version
 * with the highest publish sequence that carries the campaign; failing that, the built-in
 * (invariant 146); failing both, the campaign is withdrawn. The attachments are every other live
 * pack attaching to it, in publish order. The ordered list is the `dependsOn` closure of the
 * provider and the attachments, then the provider, then the attachments, each ref once. A pack whose
 * closure `lookup` cannot complete is in no resolution, as if it were not live. Without `lookup`,
 * only the live versions are found.
 */
export function resolveCatalogue(
  live: readonly LivePackVersion[],
  builtIn: ContentRegistry,
  touched: ReadonlySet<string>,
  lookup: PackLookup = (ref) => live.find((entry) => entry.packId === ref.id && entry.version === ref.version)?.pack,
): ReadonlyMap<string, CampaignResolution | "withdrawn"> {
  const closures = new Map<LivePackVersion, readonly PackRef[]>();
  for (const entry of live) {
    const closure = dependencyClosure(entry.pack, lookup);
    if (closure.missing.length === 0) closures.set(entry, closure.packs);
  }
  const usable = [...closures.keys()].sort((a, b) => a.publishSeq - b.publishSeq);
  const resolved = new Map<string, CampaignResolution | "withdrawn">();
  for (const campaignId of touched) {
    const provider = usable.filter((entry) => campaignIds(entry.pack).includes(campaignId)).at(-1);
    if (provider === undefined && !builtIn.campaigns.has(campaignId)) {
      resolved.set(campaignId, "withdrawn");
      continue;
    }
    const attachments = usable.filter((entry) => entry !== provider && attachedTo(entry.pack).includes(campaignId));
    const packs: PackRef[] = [];
    const listed = new Set<string>();
    const add = (ref: PackRef): void => {
      if (listed.has(refKey(ref))) return;
      listed.add(refKey(ref));
      packs.push(ref);
    };
    for (const entry of provider === undefined ? attachments : [provider, ...attachments]) {
      for (const dependency of closures.get(entry) ?? []) add(dependency);
    }
    const providerRef = provider === undefined ? undefined : { id: provider.packId, version: provider.version };
    if (providerRef !== undefined) add(providerRef);
    for (const entry of attachments) add({ id: entry.packId, version: entry.version });
    resolved.set(campaignId, { campaignId, packs, provider: providerRef ?? "built-in" });
  }
  return resolved;
}

// ------------------------------------------------------------------------------------ viewer classes

function accountKey(account: OwnerKey): string {
  return JSON.stringify([account.issuer, account.subject]);
}

/** A viewer's class is the set of restricted live packs whose audience includes the viewer; the
 *  empty set is the base class (invariant 169). */
export function classesOf(audiences: readonly PackAudience[]): ViewerClasses {
  const packsOf = new Map<string, { readonly account: OwnerKey; readonly packs: string[] }>();
  for (const audience of audiences) {
    if (audience.takenDown) continue;
    const { visibility } = audience;
    if (visibility.kind === "public" || visibility.kind === "unlisted") continue;
    const accounts = new Map<string, OwnerKey>([[accountKey(audience.publisher), audience.publisher]]);
    if (visibility.kind === "shared") for (const named of visibility.named) accounts.set(accountKey(named), named);
    for (const [key, account] of accounts) {
      const held = packsOf.get(key) ?? { account, packs: [] };
      held.packs.push(audience.packId);
      packsOf.set(key, held);
    }
  }
  const classOfAccount = new Map<string, ClassId>();
  const members = new Map<ClassId, OwnerKey[]>();
  for (const [key, { account, packs }] of packsOf) {
    const id: ClassId = canonicalDigest([...packs].sort(byString));
    classOfAccount.set(key, id);
    const held = members.get(id);
    if (held === undefined) members.set(id, [account]);
    else held.push(account);
  }
  return {
    classOf: (viewer) => classOfAccount.get(accountKey(viewer)),
    classes: new Set(members.keys()),
    members: (id) => members.get(id) ?? [],
  };
}

/** Every pack's audience as the state holds it. */
function audiencesOf(
  visibility: ReadonlyMap<string, Visibility>,
  owners: ReadonlyMap<string, OwnerKey>,
  takenDown: ReadonlyMap<string, number>,
): readonly PackAudience[] {
  return [...visibility].flatMap(([packId, held]) => {
    const publisher = owners.get(packId);
    return publisher === undefined ? [] : [{ packId, publisher, visibility: held, takenDown: takenDown.has(packId) }];
  });
}

/** Whether a pack's audience includes a class: everyone for `public` and `unlisted`, and otherwise
 *  the accounts of a class, which hold the pack or do not (invariant 166). */
function visibilityTo(
  audiences: readonly PackAudience[],
  classes: ViewerClasses,
): (classId: ClassId | undefined) => (packId: string) => boolean {
  const byPack = new Map(audiences.map((audience) => [audience.packId, audience] as const));
  return (classId) => {
    const member = classId === undefined ? undefined : classes.members(classId)[0];
    return (packId) => {
      const audience = byPack.get(packId);
      // A pack with no audience row yet is the one being published under an existing id.
      if (audience === undefined) return false;
      const { visibility } = audience;
      if (visibility.kind === "public" || visibility.kind === "unlisted") return true;
      if (member === undefined) return false;
      return (
        sameOwner(member, audience.publisher) ||
        (visibility.kind === "shared" && visibility.named.some((named) => sameOwner(named, member)))
      );
    };
  };
}

/** The live packs a viewer who sees `visible` resolves over: the pack and every pack in its
 *  `dependsOn` closure must be visible (invariant 167). */
function eligibleLive(live: readonly LivePackVersion[], visible: (packId: string) => boolean, lookup: PackLookup): readonly LivePackVersion[] {
  return live.filter(
    (entry) => visible(entry.packId) && dependencyClosure(entry.pack, lookup).packs.every((ref) => visible(ref.id)),
  );
}

/** The live packs `viewer` is eligible for: in the pack's audience and in that of every pack in its
 *  closure, each of them live (invariant 167). */
function eligibleFor(state: LoadedState, viewer: OwnerKey): readonly LivePackVersion[] {
  const lookup = lookupIn(state.packs, state.takenDown);
  const seen = (packId: string): boolean => inAudience(state, packId, viewer);
  return eligibleLive([...state.live.values()], seen, lookup).filter((entry) => dependencyClosure(entry.pack, lookup).missing.length === 0);
}

/** Whether the pack's audience holds the account (invariant 166). */
function inAudience(state: LoadedState, packId: string, viewer: OwnerKey): boolean {
  const visibility = state.visibility.get(packId);
  const publisher = state.owners.get(packId);
  if (visibility === undefined || publisher === undefined) return false;
  if (visibility.kind === "public" || visibility.kind === "unlisted") return true;
  return sameOwner(viewer, publisher) || (visibility.kind === "shared" && visibility.named.some((named) => sameOwner(viewer, named)));
}

// ------------------------------------------------------------------------------------ activation

interface Pointer {
  readonly state: "live" | "withdrawn";
  readonly campaignVersion: string | null;
  readonly changeSeq: number;
}

function epochKey(campaignId: string, campaignVersion: string): string {
  return JSON.stringify([campaignId, campaignVersion]);
}

function asStored(value: JsonValue): StoredEpoch {
  return value as unknown as StoredEpoch;
}

function toJson(stored: StoredEpoch): JsonValue {
  return JSON.parse(JSON.stringify(stored)) as JsonValue;
}

/** The pack with only `campaignId` among its campaigns: each campaign is validated and published on
 *  its own, so one campaign's epoch never carries another's. */
function packFor(pack: ContentPack, campaignId: string): ContentPack {
  return attachingTo({ ...pack, campaigns: pack.campaigns.filter((built) => built.campaign.id === campaignId) }, campaignId);
}

/** The pack with only its attachments to `campaignId`: a campaign resolves on its own (invariant
 *  137), so an attachment to another campaign is that campaign's to compose, and its host is not in
 *  this list. */
function attachingTo(pack: ContentPack, campaignId: string): ContentPack {
  if (pack.attachments === undefined) return pack;
  const { attachments, ...rest } = pack;
  const kept = attachments.filter((attachment) => attachment.hostCampaignId === campaignId);
  return kept.length > 0 ? { ...rest, attachments: kept } : rest;
}

/**
 * The packs a resolution names, in its order, for `buildValidatedPackRegistry`. A provider resolved
 * alone is cut to the one campaign (`packFor`), as S1 published it; in a longer list every pack
 * keeps its campaigns, since an attachment's module or a dependency's campaign may be what the host
 * composes. Every pack keeps only its attachments to this campaign (`attachingTo`). A
 * built-in host with attachments is given as a pack of its own, so the engine composes onto it.
 * Undefined when a named pack is not found.
 */
function orderedPacks(
  resolution: CampaignResolution,
  liveAfter: readonly LivePackVersion[],
  lookup: PackLookup,
  builtIn: ContentRegistry,
): readonly ContentPack[] | undefined {
  const packs: ContentPack[] = [];
  for (const ref of resolution.packs) {
    const found = liveAfter.find((entry) => entry.packId === ref.id && entry.version === ref.version)?.pack ?? lookup(ref);
    if (found === undefined) return undefined;
    packs.push(attachingTo(found, resolution.campaignId));
  }
  if (resolution.provider === "built-in") {
    const host = builtInPack(builtIn, resolution.campaignId);
    if (host === undefined) return undefined;
    const dependencies = resolution.packs.length - packs.filter((p) => attachedTo(p).includes(resolution.campaignId)).length;
    packs.splice(dependencies, 0, host);
    return packs;
  }
  if (packs.length === 1) return [packFor(packs[0]!, resolution.campaignId)];
  return packs;
}

/** The built-in campaign as a pack, so attachments to it can be composed (`design/g4/90-decisions.md`,
 *  "A built-in host is composed as a pack of its own"). It is never a ref in any resolution. */
function builtInPack(builtIn: ContentRegistry, campaignId: string): ContentPack | undefined {
  const campaign = builtIn.campaigns.get(campaignId);
  if (campaign === undefined) return undefined;
  const strings = builtIn.provenance?.get(campaignId)?.strings ?? new Map<LocKey, string>();
  return {
    id: `built-in:${campaignId}`,
    version: campaign.version,
    kindId: campaign.kindId,
    dependsOn: [],
    campaigns: [{ campaign, strings }],
    strings,
  };
}

/** How long the lane waits before it retries a reload a fault scheduled (invariant 142): the first
 *  wait, doubled after each failure up to the ceiling, and back to the first after a success. */
export interface ReloadBackoff {
  readonly initialMs: number;
  readonly maxMs: number;
}

export const DEFAULT_RELOAD_BACKOFF: ReloadBackoff = { initialMs: 1000, maxMs: 30_000 };

export interface ActivationOptions {
  readonly reloadBackoff?: ReloadBackoff;
}

/** What the activation holds between changes, rebuilt whole from the stored rows by boot and by
 *  every reload. */
interface LoadedState {
  /** The latest live version of each pack. */
  readonly live: Map<string, LivePackVersion>;
  /** Every stored pack version's digest and publish sequence, keyed `[packId, version]`: what a
   *  retried upload is compared with (invariant 133). */
  readonly versions: Map<string, StoredVersion>;
  /** Every stored pack version that decodes, keyed `[packId, version]`: what a `dependsOn` closure
   *  reads, since a dependency is pinned to an exact version that need not be current. */
  readonly packs: Map<string, ContentPack>;
  /** Every pack id's first publisher, taken down or not (invariant 134). */
  readonly owners: Map<string, OwnerKey>;
  /** Each taken-down pack id's take-down change sequence (G4 S8). No version of one is found by a
   *  closure, so a pack depending on it is in no resolution (invariant 137). */
  readonly takenDown: Map<string, number>;
  readonly pointers: Map<string, Pointer>;
  /** The version a pack is pinned to, where it is pinned (invariant 171). */
  readonly pins: Map<string, string>;
  /** Every pack's visibility (invariant 165). */
  readonly visibility: Map<string, Visibility>;
  /** Keyed `[classId, campaignId]` (invariant 174). */
  readonly classPointers: Map<string, ClassPointer>;
  readonly paused: Set<string>;
  /** Epoch keys with a `content_epoch` row, so a pointer never names one without it. */
  readonly persisted: Set<string>;
  /** The campaign version each held ordered list resolved to, keyed `[campaignId, resolutionId]`:
   *  a held list is reused and never validated again (invariant 175). */
  readonly lists: Map<string, string>;
  /** Every epoch restored beyond the built-in, in order: what a scratch archive starts from. */
  readonly held: StoredEpoch[];
  generation: number;
}

interface StoredVersion {
  readonly digest: string;
  readonly publishSeq: number;
  readonly receipt?: StoredPublishReceipt;
}

/** Finds a stored pack version that is not taken down: the lookup every closure and resolution
 *  reads (invariant 137). */
function lookupIn(packs: ReadonlyMap<string, ContentPack>, takenDown: ReadonlyMap<string, number>): PackLookup {
  return (ref) => (takenDown.has(ref.id) ? undefined : packs.get(epochKey(ref.id, ref.version)));
}

/** Whether some account that saw the pack no longer does. */
function narrows(before: Visibility, after: Visibility): boolean {
  if (after.kind === "public" || after.kind === "unlisted") return false;
  if (before.kind === "public" || before.kind === "unlisted") return true;
  if (before.kind === "private" || after.kind === "shared" && before.kind !== "shared") return false;
  const kept = after.kind === "shared" ? after.named : [];
  return before.named.some((named) => !kept.some((other) => sameOwner(other, named)));
}

function sameVisibility(a: Visibility, b: Visibility): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind !== "shared" || b.kind !== "shared") return true;
  const keys = (named: readonly OwnerKey[]): string => JSON.stringify([...new Set(named.map((o) => JSON.stringify([o.issuer, o.subject])))].sort());
  return keys(a.named) === keys(b.named);
}

function sameOwner(a: OwnerKey, b: OwnerKey): boolean {
  return a.issuer === b.issuer && a.subject === b.subject;
}

/** Invariant 157: the configured owner is one exact issuer and subject. Nothing else is compared —
 *  no prefix, no case folding, no realm inferred from a subject. */
export function isOwner(principal: OwnerKey, owner: OwnerKey): boolean {
  return principal.issuer === owner.issuer && principal.subject === owner.subject;
}

function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The owner's listing (G4 S7). Every pack row, with its latest version by change sequence. Every
 * campaign the built-in or a pointer names, with the snapshot's status — what is being served —
 * and the resolution id of the epoch it is served from. A campaign the snapshot does not know yet
 * (a change the activation has not swapped in) takes its status from its pointer row.
 */
function listForOwner(rows: CatalogueRows, visibility: VisibilityRows, builtIn: ContentRegistry, snapshot: Snapshot): OwnerListing {
  const audiences = new Map(visibility.audiences.map((audience) => [audience.packId, audience.visibility]));
  const pins = new Map(visibility.pins.map((pin) => [pin.packId, pin.version]));
  const latest = new Map<string, CatalogueRows["versions"][number]>();
  for (const version of rows.versions) {
    const held = latest.get(version.packId);
    if (held === undefined || version.changeSeq > held.changeSeq) latest.set(version.packId, version);
  }
  const packs: OwnerPackEntry[] = [];
  for (const pack of rows.packs) {
    const version = latest.get(pack.packId);
    const held = audiences.get(pack.packId);
    // A pack and its visibility commit together; a read between the two queries skips the pack.
    if (version === undefined || held === undefined) continue;
    packs.push({
      packId: pack.packId,
      publisher: { issuer: pack.owner.issuer, subject: pack.owner.subject },
      currentVersion: pins.get(pack.packId) ?? version.version,
      publishSeq: version.changeSeq,
      source: version.source,
      takenDownAt: pack.takenDownAt === null ? null : pack.takenDownAt.toISOString(),
      visibility: held,
      pinnedVersion: pins.get(pack.packId) ?? null,
    });
  }
  packs.sort((a, b) => byString(a.packId, b.packId));

  const pointers = new Map(rows.pointers.map((pointer) => [pointer.campaignId, pointer]));
  const epochs = new Map(rows.epochs.map((epoch) => [`${epoch.campaignId}\u0000${epoch.campaignVersion}`, epoch.resolutionId]));
  const ids = new Set<string>([...builtIn.campaigns.keys(), ...pointers.keys()]);
  const campaigns: OwnerCampaignEntry[] = [...ids].sort(byString).map((campaignId) => {
    const pointer = pointers.get(campaignId);
    const fromRow: CampaignStatus | undefined =
      pointer === undefined
        ? undefined
        : pointer.state === "live" && pointer.campaignVersion !== null
          ? { state: "live", campaignVersion: pointer.campaignVersion }
          : { state: "withdrawn" };
    const status = snapshot.status(campaignId) ?? fromRow ?? { state: "withdrawn" };
    // A paused campaign is still pointed at a version; the listing names the epoch it would serve.
    const version = status.state === "live" ? status.campaignVersion : status.state === "paused" ? (pointer?.campaignVersion ?? null) : null;
    const resolutionId = version === null ? null : (epochs.get(`${campaignId}\u0000${version}`) ?? null);
    return { campaignId, status, resolutionId };
  });
  return { packs, campaigns };
}

function listOwn(rows: CatalogueRows, visibility: VisibilityRows, publisher: OwnerKey): readonly OwnPackRecord[] {
  const audiences = new Map(visibility.audiences.map((audience) => [audience.packId, audience.visibility]));
  const pins = new Map(visibility.pins.map((pin) => [pin.packId, pin.version]));
  const labels = new Map(visibility.labels.map((label) => [`${label.packId}\u0000${label.version}`, label]));
  const own: OwnPackRecord[] = [];
  for (const pack of rows.packs) {
    if (pack.owner.issuer !== publisher.issuer || pack.owner.subject !== publisher.subject) continue;
    const held = audiences.get(pack.packId);
    const versions = rows.versions.filter((row) => row.packId === pack.packId).sort((a, b) => a.changeSeq - b.changeSeq);
    const latest = versions.at(-1);
    // A pack and its visibility commit together; a read between the two queries skips the pack.
    if (latest === undefined || held === undefined) continue;
    own.push({
      packId: pack.packId,
      visibility: held,
      currentVersion: pins.get(pack.packId) ?? latest.version,
      pinnedVersion: pins.get(pack.packId) ?? null,
      takenDownAt: pack.takenDownAt === null ? null : pack.takenDownAt.toISOString(),
      versions: versions.map((row) => {
        const label = labels.get(`${row.packId}\u0000${row.version}`);
        return { version: row.version, publishSeq: row.changeSeq, deprecated: label?.deprecated ?? false, note: label?.note ?? null };
      }),
    });
  }
  return own.sort((a, b) => byString(a.packId, b.packId));
}

type IntegrityFailure = Extract<BootFailure, { readonly kind: "integrity_failure" }>;

/**
 * Rebuilds the activation's state from the stored rows: every stored epoch restored in change order
 * into `archive`, then the pointers (invariant 145). An epoch already held at the same digest is
 * skipped, so it runs again over the same archive — a boot retry, or a reload. An epoch the engine
 * reports `unsupported` is never offered; a campaign whose pointer names one is `paused` (S2.7).
 */
function loadState(
  rows: CatalogueRows,
  shown: VisibilityRows,
  builtIn: ContentRegistry,
  archive: ContentArchive,
): Outcome<LoadedState, IntegrityFailure> {
  const live = new Map<string, LivePackVersion>();
  const versions = new Map<string, StoredVersion>();
  const packs = new Map<string, ContentPack>();
  const pointers = new Map<string, Pointer>();
  const paused = new Set<string>();
  const persisted = new Set<string>();
  const lists = new Map<string, string>();
  const held: StoredEpoch[] = [];
  const unsupported = new Set<string>();
  let generation = 0;

  const owners = new Map(rows.packs.map((row) => [row.packId, row] as const));
  const latest = new Map<string, (typeof rows.versions)[number]>();
  for (const version of rows.versions) {
    generation = Math.max(generation, version.changeSeq);
    versions.set(epochKey(version.packId, version.version), {
      digest: version.digest,
      publishSeq: version.changeSeq,
      ...(version.receipt === undefined ? {} : { receipt: version.receipt }),
    });
    const decoded = decodePack(version.body);
    if (decoded !== undefined) packs.set(epochKey(version.packId, version.version), decoded.pack);
    const current = latest.get(version.packId);
    if (current === undefined || version.changeSeq > current.changeSeq) latest.set(version.packId, version);
  }
  const pins = new Map(shown.pins.map((pin) => [pin.packId, pin.version] as const));
  for (const [packId, version] of latest) {
    const owner = owners.get(packId);
    if (owner === undefined || owner.takenDownSeq !== null) continue;
    // The current version is the pinned one; the precedence is the latest publish's (invariant 170).
    const current = pins.get(packId) ?? version.version;
    const decoded = packs.get(epochKey(packId, current));
    if (decoded === undefined) {
      console.error("[game-service] a stored pack version no longer decodes; it is not live", { packId, version: current });
      continue;
    }
    live.set(packId, { packId, version: current, publishSeq: version.changeSeq, pack: decoded, owner: owner.owner });
  }

  const epochs = [...rows.epochs].sort((a, b) => a.changeSeq - b.changeSeq);
  for (const epoch of epochs) {
    generation = Math.max(generation, epoch.changeSeq);
    const key = epochKey(epoch.campaignId, epoch.campaignVersion);
    const holding = archive.stored(epoch.campaignId, epoch.campaignVersion);
    if (holding !== undefined) {
      if (holding.digest !== epoch.digest) {
        return err({ kind: "integrity_failure", campaignId: epoch.campaignId, campaignVersion: epoch.campaignVersion });
      }
      persisted.add(key);
      lists.set(epochKey(epoch.campaignId, epoch.resolutionId), epoch.campaignVersion);
      if (!builtInHolds(builtIn, epoch.campaignId, epoch.campaignVersion)) held.push(holding);
      continue;
    }
    const restored = archive.restore(asStored(epoch.stored));
    if (restored.outcome === "integrity_failure") {
      return err({ kind: "integrity_failure", campaignId: epoch.campaignId, campaignVersion: epoch.campaignVersion });
    }
    persisted.add(key);
    if (restored.outcome === "unsupported") {
      console.error("[game-service] a stored epoch is not supported by this engine; it is never offered", restored.ref);
      unsupported.add(key);
      continue;
    }
    held.push(asStored(epoch.stored));
    lists.set(epochKey(epoch.campaignId, epoch.resolutionId), epoch.campaignVersion);
  }

  for (const pointer of rows.pointers) {
    generation = Math.max(generation, pointer.changeSeq);
    pointers.set(pointer.campaignId, { state: pointer.state, campaignVersion: pointer.campaignVersion, changeSeq: pointer.changeSeq });
    if (pointer.state === "live" && pointer.campaignVersion !== null && unsupported.has(epochKey(pointer.campaignId, pointer.campaignVersion))) {
      console.error("[game-service] a campaign's pointer names an unsupported epoch; the campaign is paused", {
        campaignId: pointer.campaignId,
        campaignVersion: pointer.campaignVersion,
      });
      paused.add(pointer.campaignId);
    }
  }

  const packOwners = new Map(rows.packs.map((row) => [row.packId, row.owner] as const));
  const takenDown = new Map<string, number>();
  for (const row of rows.packs) {
    if (row.takenDownSeq === null) continue;
    takenDown.set(row.packId, row.takenDownSeq);
    generation = Math.max(generation, row.takenDownSeq);
  }
  const visibility = new Map(shown.audiences.map((audience) => [audience.packId, audience.visibility] as const));
  const classPointers = new Map<string, ClassPointer>();
  for (const pointer of shown.classPointers) {
    generation = Math.max(generation, pointer.changeSeq);
    classPointers.set(epochKey(pointer.classId, pointer.campaignId), pointer);
    if (pointer.campaignVersion !== null && unsupported.has(epochKey(pointer.campaignId, pointer.campaignVersion))) {
      paused.add(pointer.campaignId);
    }
  }
  return ok({ live, versions, packs, owners: packOwners, takenDown, pointers, visibility, classPointers, pins, paused, persisted, lists, held, generation });
}

/** Invariant 192: every pack has its visibility row, and no class pointer names a class the audience
 *  rows do not produce. A boot that finds otherwise fails naming it. */
function checkVisibility(rows: CatalogueRows, visibility: VisibilityRows): Outcome<void, BootFailure> {
  const stored = new Set(visibility.audiences.map((audience) => audience.packId));
  const missing = rows.packs.map((pack) => pack.packId).sort(byString).find((packId) => !stored.has(packId));
  if (missing !== undefined) return err({ kind: "visibility_missing", packId: missing });
  const { classes } = classesOf(visibility.audiences);
  const unknown = visibility.classPointers.find((pointer) => !classes.has(pointer.classId));
  if (unknown !== undefined) return err({ kind: "unknown_class", classId: unknown.classId });
  return ok(undefined);
}

/**
 * Boot (invariant 145): the stored rows loaded and restored into `archive`, the one the engine was
 * composed over; omitted, boot makes its own. A boot that fails partway may run again over the same
 * archive.
 */
export async function bootActivation(
  store: CatalogueStore,
  builtIn: ContentRegistry,
  kinds: KindRegistry,
  archive: ContentArchive = createContentArchive({ kinds, initial: builtIn }),
  options: ActivationOptions = {},
): Promise<Outcome<Activation, BootFailure>> {
  const loaded = await store.loadAll();
  if (!loaded.ok) return err({ kind: "storage_failure" });
  const visibility = await store.loadVisibility();
  if (!visibility.ok) return err({ kind: "storage_failure" });
  const checked = checkVisibility(loaded.value, visibility.value);
  if (!checked.ok) return checked;
  const state = loadState(loaded.value, visibility.value, builtIn, archive);
  if (!state.ok) return state;
  return ok(createActivation({ store, builtIn, kinds, archive }, state.value, options.reloadBackoff ?? DEFAULT_RELOAD_BACKOFF));
}

function builtInHolds(builtIn: ContentRegistry, campaignId: string, campaignVersion: string): boolean {
  return builtIn.campaigns.get(campaignId)?.version === campaignVersion;
}

/** What one change writes beside its own rows. */
interface Prepared {
  readonly epochs: readonly NewEpoch[];
  readonly pointers: readonly NewPointer[];
  readonly classPointers: readonly NewClassPointer[];
  readonly classPointerDeletes: NonNullable<ClassPointerChanges["classPointerDeletes"]>;
}

/** The class pointers after a change committed them under `changeSeq`. */
function classPointersAfter(
  held: ReadonlyMap<string, ClassPointer>,
  prepared: Prepared,
  changeSeq: number,
): Map<string, ClassPointer> {
  const next = new Map(held);
  for (const gone of prepared.classPointerDeletes) next.delete(epochKey(gone.classId, gone.campaignId));
  for (const row of prepared.classPointers) next.set(epochKey(row.classId, row.campaignId), { ...row, changeSeq });
  return next;
}

/** Every campaign whose pointer a change writes or deletes, for any class: what a fault pauses. */
function changedBy(touched: ReadonlySet<string>, prepared: Prepared): ReadonlySet<string> {
  return new Set([
    ...touched,
    ...prepared.classPointers.map((row) => row.campaignId),
    ...prepared.classPointerDeletes.map((row) => row.campaignId),
  ]);
}

interface ActivationContext {
  readonly store: CatalogueStore;
  readonly builtIn: ContentRegistry;
  readonly kinds: KindRegistry;
  readonly archive: ContentArchive;
}

/** A snapshot and the pointers captured with it: the channel answers from the same swap the
 *  registry and the statuses came from, never from state a later change has moved on. */
interface Snapshot extends CatalogueSnapshot {
  pointed(campaignId: string): string | undefined;
}

type BaseSnapshot = Pick<Snapshot, "generation" | "status" | "registry" | "pointed">;

/** What one viewer class sees differently from the base: its pointers and the registry they make. */
interface ClassView {
  readonly registry: ContentRegistry;
  readonly pointers: ReadonlyMap<string, Pointer>;
}

function statusOf(pointer: Pointer): CampaignStatus {
  return pointer.state === "live" && pointer.campaignVersion !== null
    ? { state: "live", campaignVersion: pointer.campaignVersion }
    : { state: "withdrawn" };
}

/** For each class, the base under `undefined`: the campaigns whose provider for it is an unlisted
 *  pack, which no listing names though each stays startable (invariant 182). */
function unlistedProvided(
  context: ActivationContext,
  state: LoadedState,
  classes: ViewerClasses,
): ReadonlyMap<ClassId | undefined, ReadonlySet<string>> {
  const unlisted = new Set([...state.visibility].filter(([, held]) => held.kind === "unlisted").map(([packId]) => packId));
  const hidden = new Map<ClassId | undefined, ReadonlySet<string>>();
  if (unlisted.size === 0) return hidden;
  const live = [...state.live.values()];
  const carried = new Set(live.filter((entry) => unlisted.has(entry.packId)).flatMap((entry) => campaignIds(entry.pack)));
  const lookup = lookupIn(state.packs, state.takenDown);
  const visible = visibilityTo(audiencesOf(state.visibility, state.owners, state.takenDown), classes);
  for (const classId of [undefined, ...classes.classes]) {
    const resolved = resolveCatalogue(eligibleLive(live, visible(classId), lookup), context.builtIn, carried, lookup);
    const ids = new Set<string>();
    for (const [campaignId, resolution] of resolved) {
      if (resolution !== "withdrawn" && resolution.provider !== "built-in" && unlisted.has(resolution.provider.id)) ids.add(campaignId);
    }
    hidden.set(classId, ids);
  }
  return hidden;
}

/** A viewer reads their class's row first, then the base's; a pause covers every class (invariant 195). */
function forViewers(
  base: BaseSnapshot,
  classes: ViewerClasses,
  views: ReadonlyMap<ClassId, ClassView>,
  hidden: ReadonlyMap<ClassId | undefined, ReadonlySet<string>>,
): Snapshot {
  const viewOf = (viewer: OwnerKey): ClassView | undefined => {
    const id = classes.classOf(viewer);
    return id === undefined ? undefined : views.get(id);
  };
  const paused = (campaignId: string): boolean => base.status(campaignId)?.state === "paused";
  return {
    ...base,
    classOf: (viewer) => classes.classOf(viewer),
    statusFor(viewer, campaignId) {
      const row = viewOf(viewer)?.pointers.get(campaignId);
      return row === undefined || paused(campaignId) ? base.status(campaignId) : statusOf(row);
    },
    startableRegistry: (viewer) => viewOf(viewer)?.registry ?? base.registry,
    listedRegistry(viewer) {
      const registry = viewOf(viewer)?.registry ?? base.registry;
      const unlisted = hidden.get(classes.classOf(viewer));
      if (unlisted === undefined || unlisted.size === 0) return registry;
      return { ...registry, campaigns: new Map([...registry.campaigns].filter(([id]) => !unlisted.has(id))) };
    },
    pointedFor(viewer, campaignId) {
      const row = viewOf(viewer)?.pointers.get(campaignId);
      if (row === undefined || paused(campaignId)) return base.pointed(campaignId);
      return row.state === "live" && row.campaignVersion !== null ? row.campaignVersion : undefined;
    },
  };
}

/** `under` with each pointer applied over it, in change order. */
function registryOver(
  archive: ContentArchive,
  under: ContentRegistry,
  pointers: ReadonlyMap<string, Pointer>,
  paused: ReadonlySet<string>,
): ContentRegistry {
  const campaigns = new Map<string, Campaign>(under.campaigns);
  const strings = new Map<LocKey, string>(under.strings);
  const provenance = new Map(under.provenance ?? []);
  const ordered = [...pointers.entries()].sort((a, b) => a[1].changeSeq - b[1].changeSeq);
  for (const [campaignId, pointer] of ordered) {
    if (pointer.state === "withdrawn" || pointer.campaignVersion === null || paused.has(campaignId)) {
      campaigns.delete(campaignId);
      continue;
    }
    const registry = archive.resolve(campaignId, pointer.campaignVersion);
    const campaign = registry?.campaigns.get(campaignId);
    if (registry === undefined || campaign === undefined) {
      campaigns.delete(campaignId);
      continue;
    }
    campaigns.set(campaignId, campaign);
    for (const [key, value] of registry.strings) strings.set(key, value);
    const authored = registry.provenance?.get(campaignId);
    if (authored !== undefined) provenance.set(campaignId, authored);
  }
  for (const campaignId of paused) campaigns.delete(campaignId);
  return { campaigns, strings, provenance };
}

function buildSnapshot(context: ActivationContext, state: LoadedState): Snapshot {
  const { builtIn, archive } = context;
  const registry = registryOver(archive, builtIn, state.pointers, state.paused);
  const classes = classesOf(audiencesOf(state.visibility, state.owners, state.takenDown));
  const rows = new Map<ClassId, Map<string, Pointer>>();
  for (const row of state.classPointers.values()) {
    const held = rows.get(row.classId) ?? new Map<string, Pointer>();
    held.set(row.campaignId, row);
    rows.set(row.classId, held);
  }
  const views = new Map<ClassId, ClassView>(
    [...rows].map(([id, pointers]) => [id, { registry: registryOver(archive, registry, pointers, state.paused), pointers }] as const),
  );
  const pointers = new Map(state.pointers);
  const paused = new Set(state.paused);
  const base: BaseSnapshot = {
    generation: state.generation,
    registry,
    status(campaignId: string): CampaignStatus | undefined {
      if (paused.has(campaignId)) return { state: "paused" };
      const pointer = pointers.get(campaignId);
      if (pointer !== undefined) {
        return pointer.state === "live" && pointer.campaignVersion !== null
          ? { state: "live", campaignVersion: pointer.campaignVersion }
          : { state: "withdrawn" };
      }
      const campaign = builtIn.campaigns.get(campaignId);
      return campaign === undefined ? undefined : { state: "live", campaignVersion: campaign.version };
    },
    pointed(campaignId: string): string | undefined {
      if (paused.has(campaignId)) return undefined;
      const pointer = pointers.get(campaignId);
      return pointer?.state === "live" && pointer.campaignVersion !== null ? pointer.campaignVersion : undefined;
    },
  };
  return forViewers(base, classes, views, unlistedProvided(context, state, classes));
}

/** `previous` with every campaign in `touched` paused. It reads nothing from the archive, so the
 *  swap a fault needs cannot itself fail (invariant 142). */
function pausedOver(previous: Snapshot, touched: ReadonlySet<string>, generation: number): Snapshot {
  const pausing = new Set(touched);
  const without = (registry: ContentRegistry): ContentRegistry => {
    const campaigns = new Map(registry.campaigns);
    for (const campaignId of pausing) campaigns.delete(campaignId);
    return { ...registry, campaigns };
  };
  return {
    generation,
    registry: without(previous.registry),
    status: (campaignId) => (pausing.has(campaignId) ? { state: "paused" } : previous.status(campaignId)),
    pointed: (campaignId) => (pausing.has(campaignId) ? undefined : previous.pointed(campaignId)),
    classOf: (viewer) => previous.classOf(viewer),
    statusFor: (viewer, campaignId) => (pausing.has(campaignId) ? { state: "paused" } : previous.statusFor(viewer, campaignId)),
    startableRegistry: (viewer) => without(previous.startableRegistry(viewer)),
    listedRegistry: (viewer) => without(previous.listedRegistry(viewer)),
    pointedFor: (viewer, campaignId) => (pausing.has(campaignId) ? undefined : previous.pointedFor(viewer, campaignId)),
  };
}

/** `previous` with every campaign it knows paused: the swap the single-instance lock's loss needs.
 *  Like `pausedOver`, it reads nothing from the archive (invariant 161). */
function pausedEverywhere(previous: Snapshot): Snapshot {
  const empty = (registry: ContentRegistry): ContentRegistry => ({ ...registry, campaigns: new Map() });
  const paused = (status: CampaignStatus | undefined): CampaignStatus | undefined =>
    status === undefined ? undefined : { state: "paused" };
  return {
    generation: previous.generation,
    registry: empty(previous.registry),
    status: (campaignId) => paused(previous.status(campaignId)),
    pointed: () => undefined,
    classOf: (viewer) => previous.classOf(viewer),
    statusFor: (viewer, campaignId) => paused(previous.statusFor(viewer, campaignId)),
    startableRegistry: (viewer) => empty(previous.startableRegistry(viewer)),
    listedRegistry: (viewer) => empty(previous.listedRegistry(viewer)),
    pointedFor: () => undefined,
  };
}

function createActivation(context: ActivationContext, initial: LoadedState, backoff: ReloadBackoff): Activation {
  let state = initial;
  let snapshot = buildSnapshot(context, state);
  // The one lane (invariant 140): each publish and each reload starts after the previous one settles.
  let lane: Promise<unknown> = Promise.resolve();
  // Set when a change committed (or may have) but was not activated; cleared by a reload that
  // succeeds. While it is set, the lane reloads before it takes another change.
  let reloadOwed = false;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let reloadDelay = backoff.initialMs;
  let closed = false;
  // Set while the single-instance lock is lost (invariant 161): every campaign is paused, no change
  // is taken, and no reload swaps a snapshot in, until `resume()`.
  let suspended = false;

  function inLane<T>(work: () => Promise<T>): Promise<T> {
    const run = lane.then(work);
    lane = run.catch(() => undefined);
    return run;
  }

  const channel: ContentChannel = {
    current: (scope) => snapshot.pointed(scope.campaignId),
  };

  function scheduleReload(): void {
    if (closed || reloadTimer !== undefined) return;
    const delay = reloadDelay;
    reloadDelay = Math.min(reloadDelay * 2, backoff.maxMs);
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined;
      if (reloadOwed && !closed && !suspended) void inLane(reloadNow);
    }, delay);
    reloadTimer.unref?.();
  }

  function reloadFailed(error: StoreError, detail: unknown): Outcome<void, StoreError> {
    console.error("[game-service] the catalogue reload failed; paused campaigns stay paused", detail);
    if (reloadOwed) scheduleReload();
    return err(error);
  }

  /** Restores every stored epoch the archive lacks and rebuilds the state from the pointer rows.
   *  A success clears every pause a fault set (invariant 142, S2.4). */
  async function reloadNow(): Promise<Outcome<void, StoreError>> {
    // Without the lock another process may be changing the catalogue: nothing is swapped in.
    if (suspended) return err({ code: "Unreachable" });
    try {
      const rows = await context.store.loadAll();
      if (!rows.ok) return reloadFailed(rows.error, rows.error);
      const shown = await context.store.loadVisibility();
      if (!shown.ok) return reloadFailed(shown.error, shown.error);
      const next = loadState(rows.value, shown.value, context.builtIn, context.archive);
      if (!next.ok) return reloadFailed({ code: "RowUndeserializable", column: "content_epoch.stored" }, next.error);
      const built = buildSnapshot(context, next.value);
      if (suspended) return err({ code: "Unreachable" });
      state = next.value;
      snapshot = built;
      reloadOwed = false;
      reloadDelay = backoff.initialMs;
      if (reloadTimer !== undefined) clearTimeout(reloadTimer);
      reloadTimer = undefined;
      return ok(undefined);
    } catch (thrown) {
      return reloadFailed({ code: "StatementFailed", statement: "reload" }, thrown);
    }
  }

  /** A change committed, or may have, and was not activated: every campaign it touched is paused
   *  in the snapshot before the lane answers, and a reload is owed (invariant 142). */
  function pauseAfterFault(touched: ReadonlySet<string>, generation: number, detail: unknown): void {
    console.error("[game-service] a change was not activated after commit; the campaigns it touched are paused until a reload succeeds", detail);
    for (const campaignId of touched) state.paused.add(campaignId);
    snapshot = pausedOver(snapshot, touched, Math.max(generation, snapshot.generation));
    reloadOwed = true;
    scheduleReload();
  }

  /**
   * The epochs, base pointers and class pointers a change writes, each ordered list validated in a
   * scratch archive. The base resolves the touched campaigns over the packs everyone sees; each
   * class resolves every campaign its restricted packs reach, and holds a row only where that
   * differs from the base (invariant 174). A resolution the engine refuses refuses a publish
   * (`"refuse"`); a take-down goes through whether or not a playable fallback exists (decision A),
   * so there the campaign is withdrawn instead (`"withdraw"`).
   */
  function prepare(
    touched: ReadonlySet<string>,
    liveAfter: readonly LivePackVersion[],
    audiences: readonly PackAudience[],
    lookup: PackLookup,
    onInvalid: "refuse" | "withdraw",
    publisher?: OwnerKey,
    failures?: Map<ClassId | "base", ValidationError[]>,
  ): Outcome<Prepared, CatalogueRefusal> {
    // Validated in a scratch archive holding everything the live one does (invariant 135): a held
    // key republished with other content is refused here, before anything is written (invariant 133).
    const scratch = createContentArchive({ kinds: context.kinds, initial: context.builtIn });
    for (const held of state.held) {
      if (scratch.stored(held.form.campaign.id, held.form.campaign.version) === undefined) scratch.restore(held);
    }

    const epochs: NewEpoch[] = [];
    const addEpoch = (epoch: NewEpoch): void => {
      if (state.persisted.has(epochKey(epoch.campaignId, epoch.campaignVersion))) return;
      if (epochs.some((e) => e.campaignId === epoch.campaignId && e.campaignVersion === epoch.campaignVersion)) return;
      epochs.push(epoch);
    };
    /** Each new ordered list this change has put to the engine, so that classes sharing one validate
     *  it once. */
    const validated = new Map<string, Outcome<string, readonly ValidationError[]>>();
    const withdrawnAt = (campaignId: string): NewPointer => ({ campaignId, state: "withdrawn", campaignVersion: null });

    /** Where one resolution points, with its epoch added, or the engine's errors for it. */
    const pointerFor = (
      campaignId: string,
      resolution: CampaignResolution | "withdrawn" | undefined,
      live: readonly LivePackVersion[],
    ): Outcome<NewPointer, readonly ValidationError[]> => {
      if (resolution === undefined || resolution === "withdrawn") return ok(withdrawnAt(campaignId));
      if (resolution.provider === "built-in" && resolution.packs.length === 0) {
        const version = context.builtIn.campaigns.get(campaignId)?.version;
        const builtInEpoch = version === undefined ? undefined : context.archive.stored(campaignId, version);
        if (version === undefined || builtInEpoch === undefined) return ok(withdrawnAt(campaignId));
        addEpoch({
          campaignId,
          campaignVersion: version,
          digest: builtInEpoch.digest,
          stored: toJson(builtInEpoch),
          resolutionId: context.builtIn.resolution ?? computeResolutionId([]),
          packs: [],
        });
        return ok({ campaignId, state: "live", campaignVersion: version });
      }
      const ordered = orderedPacks(resolution, live, lookup, context.builtIn);
      if (ordered === undefined) return ok(withdrawnAt(campaignId));
      const resolutionId = computeResolutionId(ordered);
      const list = epochKey(campaignId, resolutionId);
      // A list naming a version not stored yet cannot be held, so the engine sees it (G4's S6.5).
      const stored = resolution.packs.every((ref) => state.versions.has(epochKey(ref.id, ref.version)));
      const reused = stored ? state.lists.get(list) : undefined;
      if (reused !== undefined) return ok({ campaignId, state: "live", campaignVersion: reused });
      let answer = validated.get(list);
      if (answer === undefined) {
        answer = validate(campaignId, ordered, resolution.packs);
        validated.set(list, answer);
      }
      return answer.ok ? ok({ campaignId, state: "live", campaignVersion: answer.value }) : answer;
    };

    /** The engine's verdict on one new ordered list, with its epoch added when it is valid. */
    function validate(
      campaignId: string,
      ordered: readonly ContentPack[],
      packs: readonly PackRef[],
    ): Outcome<string, readonly ValidationError[]> {
      const built = buildValidatedPackRegistry(ordered, context.kinds);
      if (!built.ok || built.value === undefined) return err(errorsOf(built.errors));
      const published = scratch.publish(built.value);
      if (!published.ok) return err(errorsOf(published.errors));
      const version = built.value.campaigns.get(campaignId)?.version;
      const epoch = version === undefined ? undefined : scratch.stored(campaignId, version);
      if (version === undefined || epoch === undefined) {
        return err([{ code: "campaign_missing", messageKey: "campaign_missing", path: campaignId } as ValidationError]);
      }
      // The live archive is the last word on what a key means (invariant 133): one it holds with
      // other content is refused before anything is written, so it never changes.
      const held = context.archive.stored(campaignId, version);
      if (held !== undefined && held.digest !== epoch.digest) {
        return err([
          { code: "content_version_conflict", messageKey: "core.reason.content_version_conflict", path: campaignId } as ValidationError,
        ]);
      }
      addEpoch({
        campaignId,
        campaignVersion: version,
        digest: epoch.digest,
        stored: toJson(epoch),
        resolutionId: built.value.resolution ?? computeResolutionId(ordered),
        packs,
      });
      return ok(version);
    }

    const classes = classesOf(audiences);
    const visible = visibilityTo(audiences, classes);
    const open = visible(undefined);
    // What only a restricted pack reaches changes nothing for the base, which gets no row for it.
    const restrictedReach = new Set(liveAfter.filter((entry) => !open(entry.packId)).flatMap((entry) => reachedBy(entry.pack)));

    const pointers: NewPointer[] = [];
    const baseLive = eligibleLive(liveAfter, open, lookup);
    const base = resolveCatalogue(baseLive, context.builtIn, touched, lookup);
    for (const campaignId of [...touched].sort()) {
      const resolution = base.get(campaignId);
      const existing = state.pointers.get(campaignId);
      const untouched =
        resolution === "withdrawn" || (resolution?.provider === "built-in" && resolution.packs.length === 0);
      if (existing === undefined && untouched && restrictedReach.has(campaignId)) continue;
      const resolved = pointerFor(campaignId, resolution, baseLive);
      if (!resolved.ok && onInvalid === "refuse") {
        // A caller that must say who is affected hears every failure, not the first.
        if (failures === undefined) return err({ code: "pack_invalid", errors: resolved.error });
        failures.set("base", [...(failures.get("base") ?? []), ...resolved.error]);
        continue;
      }
      if (!resolved.ok) {
        console.error("[game-service] a take-down's fallback did not validate; the campaign is withdrawn", { campaignId, errors: resolved.error });
      }
      const pointer = resolved.ok ? resolved.value : withdrawnAt(campaignId);
      // A campaign whose resolution did not change keeps its pointer row, and its change sequence.
      if (existing !== undefined && existing.state === pointer.state && existing.campaignVersion === pointer.campaignVersion) continue;
      pointers.push(pointer);
    }

    /** What the base serves once this change lands. */
    const baseAfter = (campaignId: string): Omit<NewPointer, "campaignId"> => {
      const held = pointers.find((pointer) => pointer.campaignId === campaignId) ?? state.pointers.get(campaignId);
      if (held !== undefined) return held;
      const version = context.builtIn.campaigns.get(campaignId)?.version;
      return version === undefined ? { state: "withdrawn", campaignVersion: null } : { state: "live", campaignVersion: version };
    };

    const rows = new Map<string, NewClassPointer>();
    const invalidOwn: ValidationError[] = [];
    let ownInvalid = false;
    const hidden = new Set<ClassId>();
    for (const classId of [...classes.classes].sort()) {
      const sees = visible(classId);
      const live = eligibleLive(liveAfter, sees, lookup);
      const reached = new Set(live.filter((entry) => !open(entry.packId)).flatMap((entry) => reachedBy(entry.pack)));
      const resolved = resolveCatalogue(live, context.builtIn, reached, lookup);
      for (const campaignId of [...reached].sort()) {
        const answer = pointerFor(campaignId, resolved.get(campaignId), live);
        if (!answer.ok && onInvalid === "refuse") {
          failures?.set(classId, [...(failures.get(classId) ?? []), ...answer.error]);
          if (publisher !== undefined && classes.classOf(publisher) === classId) {
            ownInvalid = true;
            invalidOwn.push(...answer.error);
          } else hidden.add(classId);
          continue;
        }
        const pointer = answer.ok ? answer.value : withdrawnAt(campaignId);
        const served = baseAfter(campaignId);
        if (served.state === pointer.state && served.campaignVersion === pointer.campaignVersion) continue;
        rows.set(epochKey(classId, campaignId), { classId, ...pointer });
      }
    }
    if (failures !== undefined && failures.size > 0) {
      return err({ code: "resolution_invalid", errors: [], hiddenCount: failures.size });
    }
    // A failure in the base alone answered above, as G4 did; one in a class is G5's (invariant 176).
    if (ownInvalid || hidden.size > 0) return err({ code: "resolution_invalid", errors: invalidOwn, hiddenCount: hidden.size });

    const classPointers = [...rows].flatMap(([key, row]) => {
      const held = state.classPointers.get(key);
      return held !== undefined && held.state === row.state && held.campaignVersion === row.campaignVersion ? [] : [row];
    });
    const classPointerDeletes = [...state.classPointers]
      .filter(([key]) => !rows.has(key))
      .map(([, row]) => ({ classId: row.classId, campaignId: row.campaignId }));
    return ok({ epochs, pointers, classPointers, classPointerDeletes });
  }

  /** The receipt of a version already stored under this digest (invariant 133). */
  function storedReceipt(pack: ContentPack, digest: string): PublishReceipt | undefined {
    const stored = state.versions.get(epochKey(pack.id, pack.version));
    if (stored === undefined || stored.digest !== digest) return undefined;
    if (stored.receipt !== undefined) {
      return { packId: pack.id, version: pack.version, publishSeq: stored.publishSeq, ...stored.receipt, replayed: true };
    }
    const campaigns = [...campaignIds(pack)].sort();
    return {
      packId: pack.id,
      version: pack.version,
      publishSeq: stored.publishSeq,
      live: !suspended && campaigns.every((campaignId) => snapshot.status(campaignId)?.state === "live"),
      replayed: true,
      campaigns,
    };
  }

  /** The refusals only an authored publish meets, after the replay and the take-down answer. */
  async function authoredRefusal(
    submission: PackSubmission,
    expected: RevisionExpectation | undefined,
  ): Promise<CatalogueRefusal | undefined> {
    const barred = await context.store.suspended(submission.publisher);
    if (!barred.ok) return { code: "storage_failure" };
    if (barred.value) return { code: "publishing_suspended" };
    const { pack } = submission;
    // Only what the publisher already sees is consulted, so the answer says nothing new.
    const taken = (ids: readonly string[]): boolean =>
      ids.some((campaignId) => snapshot.statusFor(submission.publisher, campaignId) !== undefined);
    if (!state.owners.has(pack.id)) {
      if (expected !== undefined) return { code: "version_conflict" };
      return taken(campaignIds(pack)) ? { code: "campaign_id_taken" } : undefined;
    }
    if (expected === undefined) return { code: "version_conflict" };

    const rows = await context.store.loadAll();
    if (!rows.ok) return { code: "storage_failure" };
    const versions = rows.value.versions.filter((row) => row.packId === pack.id).sort((a, b) => a.changeSeq - b.changeSeq);
    const latest = versions.at(-1);
    const visibility = state.visibility.get(pack.id);
    if (latest === undefined || visibility === undefined) return { code: "storage_failure" };
    const pinned = state.pins.get(pack.id) ?? null;
    if (latest.changeSeq !== expected.revision) return { code: "version_conflict" };
    if (audienceToken(visibility) !== expected.audience || pinned !== expected.pinnedVersion) return { code: "state_changed" };
    const current = versions.find((row) => row.version === (pinned ?? latest.version));
    if (current === undefined || !isAuthorable(latest.body) || !isAuthorable(current.body)) return { code: "unsupported_pack" };
    const before = bodyCampaignIds(latest.body);
    const after = new Set(campaignIds(pack));
    if (before.some((campaignId) => !after.has(campaignId))) return { code: "campaign_removed" };
    const added = [...after].filter((campaignId) => !before.includes(campaignId));
    if (added.length === 0) return undefined;
    if (visibility.kind !== "private") return { code: "campaign_added" };
    return taken(added) ? { code: "campaign_id_taken" } : undefined;
  }

  async function publishNow(
    submission: PackSubmission & { readonly visibility?: Visibility },
    authored?: { readonly expected: RevisionExpectation | undefined },
  ): Promise<Outcome<PublishReceipt, CatalogueRefusal>> {
    // A change committed without the lock could race another process's lane.
    if (suspended) return err({ code: "storage_failure" });
    if (reloadOwed) {
      const reloaded = await reloadNow();
      if (!reloaded.ok) return err({ code: "storage_failure" });
    }
    const { pack } = submission;
    const digest = canonicalDigest(submission.body);

    // A pack id stays with the account that first published it (invariant 134), checked before
    // the replay so another account never reads this one's receipt.
    const owner = state.owners.get(pack.id);
    if (owner !== undefined && !sameOwner(owner, submission.publisher)) return err({ code: "pack_id_taken" });

    // A version names one digest forever (invariant 133): the same bytes answer the original
    // receipt and write nothing; other bytes are refused.
    const stored = state.versions.get(epochKey(pack.id, pack.version));
    if (stored !== undefined) {
      const replayed = storedReceipt(pack, digest);
      if (replayed !== undefined) return ok(replayed);
      // Two revisions of one base usually name the same next version: the second is told the pack
      // moved, not that its version is taken.
      if (authored !== undefined && !state.takenDown.has(pack.id)) {
        const refusal = await authoredRefusal(submission, authored.expected);
        if (refusal !== undefined) return err(refusal);
      }
      return err({ code: "version_exists" });
    }

    // A taken-down pack id accepts no version (invariant 147).
    if (state.takenDown.has(pack.id)) return err({ code: "pack_taken_down" });
    if (authored !== undefined) {
      const refusal = await authoredRefusal(submission, authored.expected);
      if (refusal !== undefined) return err(refusal);
    }

    const previous = state.live.get(pack.id);
    // Visibility belongs to the pack: a version may restate it, never change it.
    const current = state.visibility.get(pack.id);
    if (current !== undefined && submission.visibility !== undefined && !sameVisibility(current, submission.visibility)) {
      return err({ code: "visibility_malformed" });
    }
    const visibility = current ?? submission.visibility ?? { kind: "public" };

    // A new version of a live pack does not raise the count; any other publish does (invariant
    // 149). Both reads come from the store, so a count it cannot read refuses before anything is
    // written.
    if (previous === undefined) {
      const limits = await context.store.limits(submission.publisher);
      if (!limits.ok) return err({ code: "storage_failure" });
      const live = await context.store.liveCount(submission.publisher);
      if (!live.ok) return err({ code: "storage_failure" });
      if (live.value >= limits.value.packsLive) return err({ code: "pack_limit_reached", limit: limits.value.packsLive });
    }
    // A dependency is pinned to an exact version, current or not, and never a taken-down pack's;
    // the candidate finds itself.
    const found = lookupIn(state.packs, state.takenDown);
    const lookup: PackLookup = (ref) => (ref.id === pack.id && ref.version === pack.version ? pack : found(ref));
    // A publisher names only a dependency they can see; any other answers as one not stored
    // (invariant 168).
    const before = audiencesOf(state.visibility, state.owners, state.takenDown);
    const held = classesOf(before);
    const seen = visibilityTo(before, held)(held.classOf(submission.publisher));
    // Seen means eligible: a ref whose own closure is hidden is reported as itself, so that the
    // refusal never names a pack the publisher cannot see (invariant 176).
    const closure = dependencyClosure(pack, (ref) => {
      if (ref.id === pack.id) return lookup(ref);
      const target = seen(ref.id) ? lookup(ref) : undefined;
      if (target === undefined) return undefined;
      return dependencyClosure(target, lookup).packs.every((deeper) => deeper.id === pack.id || seen(deeper.id))
        ? target
        : undefined;
    });
    if (closure.missing.length > 0) return err({ code: "dependency_unavailable", missing: closure.missing });

    // The touched set (control flow §1, 4.4): the campaigns the pack carries and attaches to, those
    // its previous version reached, and those of every live pack whose closure includes it.
    const touched = new Set<string>([...reachedBy(pack), ...(previous ? reachedBy(previous.pack) : [])]);
    for (const entry of state.live.values()) {
      if (entry.packId === pack.id) continue;
      const reached = dependencyClosure(entry.pack, lookup);
      if ([...reached.packs, ...reached.missing].some((ref) => ref.id === pack.id)) {
        for (const campaignId of reachedBy(entry.pack)) touched.add(campaignId);
      }
    }
    // A publish while pinned adds the version and takes a new precedence; the pin stays current
    // (invariant 171).
    const pinned = state.pins.get(pack.id);
    const kept = pinned === undefined ? undefined : state.packs.get(epochKey(pack.id, pinned));
    const published: LivePackVersion = {
      packId: pack.id,
      version: pack.version,
      publishSeq: Number.MAX_SAFE_INTEGER,
      pack,
      owner: submission.publisher,
    };
    const candidate: LivePackVersion =
      pinned === undefined || kept === undefined ? published : { ...published, version: pinned, pack: kept };
    const liveAfter = [...[...state.live.values()].filter((entry) => entry.packId !== pack.id), candidate];
    const owners = new Map(state.owners).set(pack.id, owner ?? submission.publisher);
    const shown = new Map(state.visibility).set(pack.id, visibility);
    const audiences = audiencesOf(shown, owners, state.takenDown);
    const prepared = prepare(touched, liveAfter, audiences, lookup, "refuse", submission.publisher);
    if (!prepared.ok) return prepared;
    const { epochs, pointers, classPointers, classPointerDeletes } = prepared.value;
    const changed = changedBy(touched, prepared.value);

    // The receipt names only campaigns the publisher may know of: this pack's, and those of the
    // dependents they can see (invariant 197).
    const classes = classesOf(audiences);
    const sees = visibilityTo(audiences, classes)(classes.classOf(submission.publisher));
    const answered = new Set<string>([...reachedBy(pack), ...(previous ? reachedBy(previous.pack) : [])]);
    for (const entry of state.live.values()) {
      if (!sees(entry.packId)) continue;
      for (const campaignId of reachedBy(entry.pack)) if (touched.has(campaignId)) answered.add(campaignId);
    }

    const recorded: StoredPublishReceipt = { live: !suspended, campaigns: [...answered].sort() };
    let committed: Awaited<ReturnType<CatalogueStore["commit"]>>;
    try {
      committed = await context.store.commit({
        receipt: recorded,
        kind: "publish",
        actor: submission.publisher,
        packId: pack.id,
        version: pack.version,
        digest,
        body: submission.body,
        source: submission.source,
        visibility,
        epochs,
        pointers,
        classPointers,
        classPointerDeletes,
      });
    } catch (thrown) {
      // A commit that threw may or may not have reached the database: its outcome is unknown.
      committed = err({ kind: "outcome_unknown" });
      console.error("[game-service] a catalogue commit threw", thrown);
    }
    if (!committed.ok) {
      if (committed.error.kind !== "outcome_unknown") return err({ code: "storage_failure" });
      pauseAfterFault(changed, snapshot.generation, { packId: pack.id, version: pack.version, cause: "outcome_unknown" });
      return err({ code: "outcome_unknown" });
    }
    const changeSeq = committed.value.changeSeq;

    // Held before any pointer names it (invariant 141). Nothing below changes `state` until every
    // epoch is held and the new snapshot is built, so a fault leaves the previous pointers serving
    // everything it did not touch.
    try {
      const restoredEpochs: StoredEpoch[] = [];
      for (const epoch of epochs) {
        if (context.archive.stored(epoch.campaignId, epoch.campaignVersion) !== undefined) continue;
        const restored = context.archive.restore(asStored(epoch.stored));
        if (restored.outcome !== "restored") {
          pauseAfterFault(changed, changeSeq, { packId: pack.id, version: pack.version, epoch: restored.ref, outcome: restored.outcome });
          return ok(receipt(pack, changeSeq, false, answered));
        }
        restoredEpochs.push(asStored(epoch.stored));
      }
      const next: LoadedState = {
        live: new Map(state.live).set(pack.id, { ...candidate, publishSeq: changeSeq }),
        versions: new Map(state.versions).set(epochKey(pack.id, pack.version), { digest, publishSeq: changeSeq, receipt: recorded }),
        packs: new Map(state.packs).set(epochKey(pack.id, pack.version), pack),
        owners,
        visibility: shown,
        pins: state.pins,
        classPointers: classPointersAfter(state.classPointers, prepared.value, changeSeq),
        takenDown: state.takenDown,
        pointers: new Map(state.pointers),
        paused: new Set(state.paused),
        persisted: new Set(state.persisted),
        lists: new Map(state.lists),
        held: [...state.held, ...restoredEpochs],
        generation: changeSeq,
      };
      for (const epoch of epochs) {
        next.persisted.add(epochKey(epoch.campaignId, epoch.campaignVersion));
        next.lists.set(epochKey(epoch.campaignId, epoch.resolutionId), epoch.campaignVersion);
      }
      for (const pointer of pointers) {
        next.pointers.set(pointer.campaignId, { state: pointer.state, campaignVersion: pointer.campaignVersion, changeSeq });
      }
      const built = buildSnapshot(context, next);
      state = next;
      // The lock was lost while this change was in flight: it is committed and activated, but the
      // snapshot stays paused everywhere until the lock is retaken and a reload succeeds.
      if (!suspended) snapshot = built;
    } catch (thrown) {
      pauseAfterFault(changed, changeSeq, { packId: pack.id, version: pack.version, cause: thrown });
      return ok(receipt(pack, changeSeq, false, answered));
    }

    return ok(receipt(pack, changeSeq, !suspended, answered));
  }

  /** The receipt a take-down answers: the campaigns whose pointer it wrote, by the state it left
   *  them in. A repeat reads the same rows, so it answers what the first did while no later change
   *  has moved one of them. */
  function takeDownReceipt(packId: string, changeSeq: number, live: boolean): TakeDownReceipt {
    const fellBack: string[] = [];
    const withdrawn: string[] = [];
    for (const [campaignId, pointer] of state.pointers) {
      if (pointer.changeSeq !== changeSeq) continue;
      (pointer.state === "live" ? fellBack : withdrawn).push(campaignId);
    }
    return { packId, changeSeq, live, fellBack: fellBack.sort(byString), withdrawn: withdrawn.sort(byString) };
  }

  async function takeDownNow(packId: string, actor: OwnerKey): Promise<Outcome<TakeDownReceipt, CatalogueRefusal>> {
    if (suspended) return err({ code: "storage_failure" });
    if (reloadOwed) {
      const reloaded = await reloadNow();
      if (!reloaded.ok) return err({ code: "storage_failure" });
    }
    // A built-in campaign has no pack row, so no take-down names it (invariant 146).
    if (!state.owners.has(packId)) return err({ code: "unknown_pack" });
    const down = state.takenDown.get(packId);
    if (down !== undefined) {
      const written = [...state.pointers].filter(([, pointer]) => pointer.changeSeq === down).map(([campaignId]) => campaignId);
      return ok(takeDownReceipt(packId, down, !suspended && written.every((campaignId) => !state.paused.has(campaignId))));
    }

    // The touched set (control flow §2): the campaigns the pack's current version carries and
    // attaches to, and those of every live pack whose closure includes any version of it.
    const before = lookupIn(state.packs, state.takenDown);
    const takenDown = new Map(state.takenDown).set(packId, Number.MAX_SAFE_INTEGER);
    const lookup = lookupIn(state.packs, takenDown);
    const current = state.live.get(packId);
    const touched = new Set<string>(current === undefined ? [] : reachedBy(current.pack));
    for (const entry of state.live.values()) {
      if (entry.packId === packId) continue;
      const reached = dependencyClosure(entry.pack, before);
      if ([...reached.packs, ...reached.missing].some((ref) => ref.id === packId)) {
        for (const campaignId of reachedBy(entry.pack)) touched.add(campaignId);
      }
    }
    const liveAfter = [...state.live.values()].filter((entry) => entry.packId !== packId);
    const audiences = audiencesOf(state.visibility, state.owners, takenDown);
    const prepared = prepare(touched, liveAfter, audiences, lookup, "withdraw");
    if (!prepared.ok) return prepared;
    const { epochs, pointers, classPointers, classPointerDeletes } = prepared.value;
    const changed = changedBy(touched, prepared.value);

    const outcome = await commitAndActivate(
      { kind: "take_down", actor, packId, epochs, pointers, classPointers, classPointerDeletes },
      prepared.value,
      changed,
      { packId, takeDown: true },
      (changeSeq) => {
        const live = new Map(state.live);
        live.delete(packId);
        return { live, takenDown: new Map(state.takenDown).set(packId, changeSeq) };
      },
    );
    if (!outcome.ok) return outcome;
    const { changeSeq, activated } = outcome.value;
    const fellBack = pointers.filter((pointer) => pointer.state === "live").map((pointer) => pointer.campaignId).sort(byString);
    const withdrawn = pointers.filter((pointer) => pointer.state === "withdrawn").map((pointer) => pointer.campaignId).sort(byString);
    return ok({ packId, changeSeq, live: activated, fellBack, withdrawn });
  }

  /**
   * One prepared change committed and then activated, as a publish is (invariant 141); no epoch
   * leaves the archive or the store (invariant 144). `activated` is false when the change committed
   * and this process does not serve it.
   */
  async function commitAndActivate(
    change: CatalogueChange,
    prepared: Prepared,
    changed: ReadonlySet<string>,
    detail: Record<string, unknown>,
    overrides: (changeSeq: number) => Partial<Pick<LoadedState, "live" | "visibility" | "takenDown" | "pins">>,
  ): Promise<Outcome<{ readonly changeSeq: number; readonly activated: boolean }, CatalogueRefusal>> {
    const { epochs, pointers } = prepared;
    let committed: Awaited<ReturnType<CatalogueStore["commit"]>>;
    try {
      committed = await context.store.commit(change);
    } catch (thrown) {
      // A commit that threw may or may not have reached the database: its outcome is unknown.
      committed = err({ kind: "outcome_unknown" });
      console.error("[game-service] a catalogue commit threw", thrown);
    }
    if (!committed.ok) {
      if (committed.error.kind !== "outcome_unknown") return err({ code: "storage_failure" });
      pauseAfterFault(changed, snapshot.generation, { ...detail, cause: "outcome_unknown" });
      return err({ code: "outcome_unknown" });
    }
    const changeSeq = committed.value.changeSeq;
    try {
      const restoredEpochs: StoredEpoch[] = [];
      for (const epoch of epochs) {
        if (context.archive.stored(epoch.campaignId, epoch.campaignVersion) !== undefined) continue;
        const restored = context.archive.restore(asStored(epoch.stored));
        if (restored.outcome !== "restored") {
          pauseAfterFault(changed, changeSeq, { ...detail, epoch: restored.ref, outcome: restored.outcome });
          return ok({ changeSeq, activated: false });
        }
        restoredEpochs.push(asStored(epoch.stored));
      }
      const next: LoadedState = {
        ...state,
        ...overrides(changeSeq),
        classPointers: classPointersAfter(state.classPointers, prepared, changeSeq),
        pointers: new Map(state.pointers),
        paused: new Set(state.paused),
        persisted: new Set(state.persisted),
        lists: new Map(state.lists),
        held: [...state.held, ...restoredEpochs],
        generation: changeSeq,
      };
      for (const epoch of epochs) {
        next.persisted.add(epochKey(epoch.campaignId, epoch.campaignVersion));
        next.lists.set(epochKey(epoch.campaignId, epoch.resolutionId), epoch.campaignVersion);
      }
      for (const pointer of pointers) {
        next.pointers.set(pointer.campaignId, { state: pointer.state, campaignVersion: pointer.campaignVersion, changeSeq });
      }
      const built = buildSnapshot(context, next);
      state = next;
      // The lock was lost while this change was in flight: it is committed and activated, but the
      // served snapshot stays paused until a reload.
      if (!suspended) snapshot = built;
    } catch (thrown) {
      pauseAfterFault(changed, changeSeq, { ...detail, cause: thrown });
      return ok({ changeSeq, activated: false });
    }
    return ok({ changeSeq, activated: !suspended });
  }

  /** The campaigns that were live for some account before a change and are not after it. */
  function lostBy(
    campaigns: ReadonlySet<string>,
    before: ViewerClasses,
    after: ViewerClasses,
    prepared: Prepared,
  ): ReadonlySet<string> {
    const pointersAfter = new Map<string, Pick<NewPointer, "state">>(state.pointers);
    for (const pointer of prepared.pointers) pointersAfter.set(pointer.campaignId, pointer);
    const rowsAfter = classPointersAfter(state.classPointers, prepared, Number.MAX_SAFE_INTEGER);
    const liveFor = (
      classId: ClassId | undefined,
      campaignId: string,
      base: ReadonlyMap<string, Pick<NewPointer, "state">>,
      rows: ReadonlyMap<string, ClassPointer>,
    ): boolean => {
      const row = (classId === undefined ? undefined : rows.get(epochKey(classId, campaignId))) ?? base.get(campaignId);
      return row === undefined ? context.builtIn.campaigns.has(campaignId) : row.state === "live";
    };
    // Every account some class names, and `undefined` for one no class names.
    const accounts: (OwnerKey | undefined)[] = [undefined];
    for (const classes of [before, after]) for (const id of classes.classes) accounts.push(...classes.members(id));
    const lost = new Set<string>();
    for (const account of accounts) {
      const was = account === undefined ? undefined : before.classOf(account);
      const is = account === undefined ? undefined : after.classOf(account);
      for (const campaignId of campaigns) {
        if (liveFor(was, campaignId, state.pointers, state.classPointers) && !liveFor(is, campaignId, pointersAfter, rowsAfter)) {
          lost.add(campaignId);
        }
      }
    }
    return lost;
  }

  /**
   * Who a refused narrowing may name (invariants 176, 197). A class is disclosable when the publisher
   * sees every restricted pack in it: only such a class contributes recipients, the base marker or
   * engine errors. Every other invalid class is a count.
   */
  function conflictOf(
    failures: ReadonlyMap<ClassId | "base", readonly ValidationError[]>,
    publisher: OwnerKey,
    recipients: readonly OwnerKey[],
    audiences: readonly PackAudience[],
  ): CatalogueRefusal {
    const classes = classesOf(audiences);
    const visible = visibilityTo(audiences, classes);
    const mine = visible(classes.classOf(publisher));
    const disclosable = (key: ClassId | "base"): boolean =>
      key === "base" || audiences.every((audience) => !visible(key)(audience.packId) || mine(audience.packId));
    const affected: (OwnerKey | "every_other_member")[] = recipients.filter((recipient) => {
      const key = classes.classOf(recipient) ?? "base";
      return !sameOwner(recipient, publisher) && failures.has(key) && disclosable(key);
    });
    if (failures.has("base")) affected.push("every_other_member");
    const shown = [...failures].filter(([key]) => disclosable(key));
    return {
      code: "visibility_conflict",
      affected,
      errors: shown.flatMap(([, errors]) => errors),
      hiddenCount: failures.size - shown.length,
    };
  }

  /** Control flow §3: `version` pins (or rolls back to) a held version; `null` returns to the latest
   *  publish. Validated for every class as a publish is, and no precedence moves (invariant 172). */
  async function pinNow(
    packId: string,
    publisher: OwnerKey,
    version: string | null,
  ): Promise<Outcome<PinReceipt, CatalogueRefusal>> {
    if (suspended) return err({ code: "storage_failure" });
    if (reloadOwed) {
      const reloaded = await reloadNow();
      if (!reloaded.ok) return err({ code: "storage_failure" });
    }
    const owner = state.owners.get(packId);
    if (owner === undefined || !sameOwner(owner, publisher)) return err({ code: "unknown_pack" });
    if (state.takenDown.has(packId)) return err({ code: "pack_taken_down" });
    const current = state.live.get(packId);
    if (current === undefined) return err({ code: "unknown_pack" });
    const latest = [...state.versions]
      .map(([key, stored]) => ({ key: JSON.parse(key) as [string, string], stored }))
      .filter(({ key }) => key[0] === packId)
      .sort((a, b) => b.stored.publishSeq - a.stored.publishSeq)[0];
    const target = version ?? latest?.key[1];
    const pack = target === undefined ? undefined : state.packs.get(epochKey(packId, target));
    if (target === undefined || pack === undefined) return err({ code: "unknown_version" });

    const lookup = lookupIn(state.packs, state.takenDown);
    const closure = dependencyClosure(pack, lookup);
    if (closure.missing.length > 0) return err({ code: "dependency_unavailable", missing: closure.missing });
    const touched = new Set<string>([...reachedBy(current.pack), ...reachedBy(pack)]);
    const candidate: LivePackVersion = { ...current, version: target, pack };
    const liveAfter = [...[...state.live.values()].filter((entry) => entry.packId !== packId), candidate];
    const audiences = audiencesOf(state.visibility, state.owners, state.takenDown);
    const failures = new Map<ClassId | "base", ValidationError[]>();
    const prepared = prepare(touched, liveAfter, audiences, lookup, "refuse", publisher, failures);
    if (!prepared.ok) {
      if (failures.size === 0) return prepared;
      const own = classesOf(audiences).classOf(publisher) ?? "base";
      return err({ code: "resolution_invalid", errors: failures.get(own) ?? [], hiddenCount: failures.size - (failures.has(own) ? 1 : 0) });
    }
    const pins = new Map(state.pins);
    if (version === null) pins.delete(packId);
    else pins.set(packId, version);

    const { epochs, pointers, classPointers, classPointerDeletes } = prepared.value;
    const kind = version === null ? "unpin" : "pin";
    const outcome = await commitAndActivate(
      { kind, actor: publisher, packId, version, epochs, pointers, classPointers, classPointerDeletes },
      prepared.value,
      changedBy(touched, prepared.value),
      { packId, kind },
      () => ({ pins, live: new Map(state.live).set(packId, candidate) }),
    );
    if (!outcome.ok) return outcome;
    return ok({ packId, version, changeSeq: outcome.value.changeSeq, live: outcome.value.activated });
  }

  /** Control flow §2: a widening is prepared like a publish, and a narrowing is refused when any
   *  excluded class's resolution would not validate (invariant 177). Precedence never moves. */
  async function setVisibilityNow(
    packId: string,
    publisher: OwnerKey,
    visibility: Visibility,
  ): Promise<Outcome<VisibilityReceipt, CatalogueRefusal>> {
    if (suspended) return err({ code: "storage_failure" });
    if (reloadOwed) {
      const reloaded = await reloadNow();
      if (!reloaded.ok) return err({ code: "storage_failure" });
    }
    const owner = state.owners.get(packId);
    if (owner === undefined || !sameOwner(owner, publisher)) return err({ code: "unknown_pack" });
    if (state.takenDown.has(packId)) return err({ code: "pack_taken_down" });
    const previous = state.visibility.get(packId) ?? { kind: "public" };

    const lookup = lookupIn(state.packs, state.takenDown);
    const current = state.live.get(packId);
    const touched = new Set<string>(current === undefined ? [] : reachedBy(current.pack));
    for (const entry of state.live.values()) {
      if (entry.packId === packId) continue;
      const reached = dependencyClosure(entry.pack, lookup);
      if ([...reached.packs, ...reached.missing].some((ref) => ref.id === packId)) {
        for (const campaignId of reachedBy(entry.pack)) touched.add(campaignId);
      }
    }
    const liveAfter = [...state.live.values()];
    const shown = new Map(state.visibility).set(packId, visibility);
    const before = audiencesOf(state.visibility, state.owners, state.takenDown);
    const audiences = audiencesOf(shown, state.owners, state.takenDown);
    const failures = new Map<ClassId | "base", ValidationError[]>();
    const prepared = prepare(touched, liveAfter, audiences, lookup, "refuse", publisher, failures);
    if (!prepared.ok) {
      if (failures.size === 0) return prepared;
      const classes = classesOf(audiences);
      const visible = visibilityTo(audiences, classes);
      const excluded = [...failures.keys()].some((key) => !visible(key === "base" ? undefined : key)(packId));
      if (narrows(previous, visibility) && excluded) {
        const named = [previous, visibility].flatMap((held) => (held.kind === "shared" ? held.named : []));
        const recipients = [...new Map(named.map((o) => [JSON.stringify([o.issuer, o.subject]), o])).values()];
        return err(conflictOf(failures, publisher, recipients, audiences));
      }
      const own = classes.classOf(publisher) ?? "base";
      return err({ code: "resolution_invalid", errors: failures.get(own) ?? [], hiddenCount: failures.size - (failures.has(own) ? 1 : 0) });
    }
    const changed = changedBy(touched, prepared.value);
    const lost = lostBy(changed, classesOf(before), classesOf(audiences), prepared.value);
    // Only campaigns reached by a pack the publisher sees are theirs to hear of (invariant 197).
    const classes = classesOf(audiences);
    const sees = visibilityTo(audiences, classes)(classes.classOf(publisher));
    const known = new Set(liveAfter.filter((entry) => sees(entry.packId)).flatMap((entry) => reachedBy(entry.pack)));

    const { epochs, pointers, classPointers, classPointerDeletes } = prepared.value;
    const outcome = await commitAndActivate(
      { kind: "visibility", actor: publisher, packId, visibility, epochs, pointers, classPointers, classPointerDeletes },
      prepared.value,
      changed,
      { packId, visibility: true },
      () => ({ visibility: shown }),
    );
    if (!outcome.ok) return outcome;
    const { changeSeq, activated } = outcome.value;
    return ok({ packId, changeSeq, live: activated, withdrawnFor: [...lost].filter((id) => known.has(id)).sort(byString) });
  }

  async function publicationStateNow(
    publisher: OwnerKey,
    packId: string,
    version: string,
    digest: string,
  ): Promise<PublicationState> {
    // An owed reload means the state may trail the store: an outcome is unknown until it succeeds.
    if (suspended || (reloadOwed && !(await reloadNow()).ok)) return "unknown";
    const owner = state.owners.get(packId);
    const stored = state.versions.get(epochKey(packId, version));
    if (owner === undefined || !sameOwner(owner, publisher) || stored === undefined || stored.digest !== digest) {
      return "not_committed";
    }
    if (state.takenDown.has(packId)) return "taken_down";
    const pinned = state.pins.get(packId);
    if (pinned !== undefined && pinned !== version) return "held";
    const current = state.live.get(packId);
    if (current === undefined) return "activation_pending";
    if (current.version !== version) return "superseded";
    const live = campaignIds(current.pack).every((campaignId) => snapshot.statusFor(publisher, campaignId)?.state === "live");
    return live ? "live" : "activation_pending";
  }

  return {
    snapshot: () => snapshot,
    eligibleLive: (viewer) => eligibleFor(state, viewer),
    eligibleToReport: (packId, viewer) =>
      state.takenDown.has(packId) ? inAudience(state, packId, viewer) : eligibleFor(state, viewer).some((entry) => entry.packId === packId),
    channel,
    channelFor: (held, viewer) => ({ current: (scope) => held.pointedFor(viewer, scope.campaignId) }),
    archive: context.archive,
    publish: (submission) => inLane(() => publishNow(submission)),
    // A new pack is private. A revision supplies no visibility: the stored one stands.
    publishAuthored: (submission, expected) =>
      inLane(() =>
        publishNow(expected === undefined ? { ...submission, visibility: { kind: "private" } } : submission, { expected }),
      ),
    authoredPacks: (publisher) =>
      inLane(async (): Promise<Outcome<readonly AuthoredPack[], StoreError>> => {
        const rows = await context.store.loadAll();
        if (!rows.ok) return rows;
        const visibility = await context.store.loadVisibility();
        if (!visibility.ok) return visibility;
        return ok(listAuthored(rows.value, visibility.value, publisher));
      }),
    replayOf(publisher, packId, version, digest) {
      const owner = state.owners.get(packId);
      const pack = state.packs.get(epochKey(packId, version));
      return owner !== undefined && sameOwner(owner, publisher) && pack !== undefined ? storedReceipt(pack, digest) : undefined;
    },
    publicationState: (publisher, packId, version, digest) =>
      inLane(() => publicationStateNow(publisher, packId, version, digest)),
    takeDown: (packId, actor) => inLane(() => takeDownNow(packId, actor)),
    setVisibility: (packId, publisher, visibility) => inLane(() => setVisibilityNow(packId, publisher, visibility)),
    pin: (packId, publisher, version) => inLane(() => pinNow(packId, publisher, version)),
    unpin: (packId, publisher) => inLane(() => pinNow(packId, publisher, null)),
    knows: (packId, version) =>
      state.owners.has(packId) && (version === null || state.versions.has(epochKey(packId, version))),
    reload: () => inLane(reloadNow),
    async ownerListing(): Promise<Outcome<OwnerListing, StoreError>> {
      const rows = await context.store.loadAll();
      if (!rows.ok) return rows;
      const visibility = await context.store.loadVisibility();
      if (!visibility.ok) return visibility;
      return ok(listForOwner(rows.value, visibility.value, context.builtIn, snapshot));
    },
    async ownListing(publisher: OwnerKey): Promise<Outcome<readonly OwnPackRecord[], StoreError>> {
      const rows = await context.store.loadAll();
      if (!rows.ok) return rows;
      const visibility = await context.store.loadVisibility();
      if (!visibility.ok) return visibility;
      return ok(listOwn(rows.value, visibility.value, publisher));
    },
    close(): void {
      closed = true;
      if (reloadTimer !== undefined) clearTimeout(reloadTimer);
      reloadTimer = undefined;
    },
    suspend(): void {
      if (suspended) return;
      console.error("[game-service] the single-instance lock was lost; every campaign is paused until it is retaken and a reload succeeds");
      suspended = true;
      snapshot = pausedEverywhere(snapshot);
      reloadOwed = true;
      if (reloadTimer !== undefined) clearTimeout(reloadTimer);
      reloadTimer = undefined;
    },
    resume(): Promise<Outcome<void, StoreError>> {
      suspended = false;
      reloadDelay = backoff.initialMs;
      return inLane(reloadNow);
    },
  };
}

function receipt(pack: ContentPack, publishSeq: number, live: boolean, touched: ReadonlySet<string>): PublishReceipt {
  return { packId: pack.id, version: pack.version, publishSeq, live, replayed: false, campaigns: [...touched].sort() };
}

function errorsOf(errors: readonly ValidationError[] | undefined): readonly ValidationError[] {
  return errors ?? [];
}

// ------------------------------------------------------------------------------------ the start gate

/** 1 to 200 printable ASCII characters (`20-contract.md`, "Game surface"). */
const IDEMPOTENCY_KEY = /^[ -~]{1,200}$/;

/**
 * The start gate (invariants 150–154). The guard rides into the adapter's first write, where the
 * quota check and the ledger row commit with the session row; a refusal is read back off the guard,
 * never off the thrown message. Anything else thrown is the engine's to classify.
 *
 * The snapshot is the one the request read at entry, and the one `open`'s session layer is built
 * over (invariant 178); omitted, the gate reads it once here.
 *
 * A key already in the owner's ledger (invariant 152) answers that session's id and current scene
 * through `resumeSession`, which reads and writes nothing; under another campaign it is refused.
 * The gate looks the key up before the engine is called, and the adapter re-reads it under the
 * owner's lock, so a retry racing its original replays rather than counting twice.
 */
export function startGate(
  activation: Activation,
  storage: OwnerScopedStorage,
  store: CatalogueStore,
  entry?: CatalogueSnapshot,
): CreateSessionGate {
  return {
    async createSession(
      owner: OwnerKey,
      config: JsonValue,
      open: (persistence: SessionPersistence) => SessionStore,
      idempotencyKey?: string,
    ): Promise<StartOutcome> {
      if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(idempotencyKey)) {
        return { kind: "refused", refusal: { code: "idempotency_key_malformed", status: 400 } };
      }
      const requested = typeof config === "object" && config !== null && !Array.isArray(config) ? (config as { readonly campaignId?: unknown }).campaignId : undefined;
      const campaignId = typeof requested === "string" ? requested : "";
      // A paused campaign is refused, and a withdrawn one (G4 S8), before the engine is called
      // (invariant 143).
      const status = (entry ?? activation.snapshot()).statusFor(owner, campaignId);
      if (status?.state === "paused") {
        return { kind: "refused", refusal: { code: "content_paused", status: 503 } };
      }
      if (status?.state === "withdrawn") {
        return { kind: "refused", refusal: { code: "campaign_withdrawn", status: 410 } };
      }
      const replay = async (sessionId: string, heldCampaign: string): Promise<StartOutcome> => {
        if (heldCampaign !== campaignId) {
          return { kind: "refused", refusal: { code: "idempotency_key_reused", status: 409 } };
        }
        const scene: unknown = await open(storage.persistence(owner)).resumeSession(sessionId);
        return { kind: "started", value: { sessionId, scene } };
      };
      if (idempotencyKey !== undefined) {
        const held = await store.findStart(owner, idempotencyKey);
        // The ledger cannot be read, so whether this is a retry cannot be known: nothing is written.
        if (!held.ok) return { kind: "refused", refusal: { code: "quota_unavailable", status: 503 } };
        if (held.value !== undefined) return replay(held.value.sessionId, held.value.campaignId);
      }
      const guard: StartGuard = { owner, campaignId, idempotencyKey, refusal: undefined };
      try {
        const value: unknown = await open(storage.persistence(owner, guard)).createSession(config as never);
        return { kind: "started", value };
      } catch (thrown) {
        const refusal = guard.refusal;
        if (refusal?.kind === "duplicate") return replay(refusal.sessionId, refusal.campaignId);
        if (refusal?.kind === "limit_reached") {
          const seconds = Math.ceil((refusal.resetsAt.getTime() - Date.now()) / 1000);
          return { kind: "refused", refusal: { code: "session_limit_reached", status: 403, retryAfterSeconds: Math.max(1, seconds) } };
        }
        if (refusal?.kind === "quota_unavailable") {
          return { kind: "refused", refusal: { code: "quota_unavailable", status: 503 } };
        }
        throw thrown;
      }
    },
  };
}
