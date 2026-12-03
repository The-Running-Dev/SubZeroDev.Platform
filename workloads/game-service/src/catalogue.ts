/**
 * The catalogue's activation and the start gate (G4, `design/20-contract.md`, "Catalogue,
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
  BootFailure,
  CampaignResolution,
  CampaignStatus,
  CatalogueRefusal,
  CatalogueSnapshot,
  CatalogueStore,
  CreateSessionGate,
  JsonValue,
  LivePackVersion,
  NewEpoch,
  NewPointer,
  Outcome,
  OwnerKey,
  OwnerScopedStorage,
  PackSubmission,
  PublishReceipt,
  StartGuard,
  StartOutcome,
} from "./types.js";

// ------------------------------------------------------------------------------------ the pack wire form

/** What `POST /account/packs` reads: a pack whose campaigns are portable campaign bodies and whose
 *  strings are one record (`design/90-decisions.md`, "The pack's wire form"). */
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
  const { id, version, kindId, dependsOn, campaigns, strings } = body;
  if (!nonEmptyString(id) || !nonEmptyString(version) || !nonEmptyString(kindId)) return undefined;
  if (!Array.isArray(dependsOn) || !Array.isArray(campaigns) || !isRecord(strings)) return undefined;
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
  } as ContentPack;
  return { pack, body: body as JsonValue, digest: canonicalDigest(body) };
}

// ------------------------------------------------------------------------------------ the resolver

function campaignIds(pack: ContentPack): readonly string[] {
  return pack.campaigns.map((built) => built.campaign.id);
}

/**
 * S1's resolver: providers only. A campaign is provided by the live pack version with the highest
 * publish sequence that carries it; failing that, by the built-in (invariant 146); failing both, it
 * is withdrawn. Dependencies and attachments arrive with S6.
 */
export function resolveCatalogue(
  live: readonly LivePackVersion[],
  builtIn: ContentRegistry,
  touched: ReadonlySet<string>,
): ReadonlyMap<string, CampaignResolution | "withdrawn"> {
  const resolved = new Map<string, CampaignResolution | "withdrawn">();
  for (const campaignId of touched) {
    let provider: LivePackVersion | undefined;
    for (const candidate of live) {
      if (!campaignIds(candidate.pack).includes(campaignId)) continue;
      if (provider === undefined || candidate.publishSeq > provider.publishSeq) provider = candidate;
    }
    if (provider !== undefined) {
      const ref = { id: provider.packId, version: provider.version };
      resolved.set(campaignId, { campaignId, packs: [ref], provider: ref });
    } else if (builtIn.campaigns.has(campaignId)) {
      resolved.set(campaignId, { campaignId, packs: [], provider: "built-in" });
    } else {
      resolved.set(campaignId, "withdrawn");
    }
  }
  return resolved;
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
  return { ...pack, campaigns: pack.campaigns.filter((built) => built.campaign.id === campaignId) };
}

/**
 * Boot (invariant 145): every stored epoch restored in change order into `archive`, then the
 * pointers. `archive` is the one the engine was composed over; omitted, boot makes its own. A boot
 * that fails partway may run again over the same archive: an epoch already held at the same digest
 * is skipped.
 */
export async function bootActivation(
  store: CatalogueStore,
  builtIn: ContentRegistry,
  kinds: KindRegistry,
  archive: ContentArchive = createContentArchive({ kinds, initial: builtIn }),
): Promise<Outcome<Activation, BootFailure>> {
  const loaded = await store.loadAll();
  if (!loaded.ok) return err({ kind: "storage_failure" });
  const rows = loaded.value;

  /** The latest live version of each pack. */
  const live = new Map<string, LivePackVersion>();
  const pointers = new Map<string, Pointer>();
  const paused = new Set<string>();
  /** Epoch keys with a `content_epoch` row, so a pointer never names one without it. */
  const persisted = new Set<string>();
  /** Every epoch restored beyond the built-in, in order: what a scratch archive starts from. */
  const held: StoredEpoch[] = [];
  let generation = 0;

  const owners = new Map(rows.packs.map((row) => [row.packId, row] as const));
  const latest = new Map<string, (typeof rows.versions)[number]>();
  for (const version of rows.versions) {
    generation = Math.max(generation, version.changeSeq);
    const current = latest.get(version.packId);
    if (current === undefined || version.changeSeq > current.changeSeq) latest.set(version.packId, version);
  }
  for (const [packId, version] of latest) {
    const owner = owners.get(packId);
    if (owner === undefined || owner.takenDownSeq !== null) continue;
    const decoded = decodePack(version.body);
    if (decoded === undefined) {
      console.error("[game-service] a stored pack version no longer decodes; it is not live", { packId, version: version.version });
      continue;
    }
    live.set(packId, { packId, version: version.version, publishSeq: version.changeSeq, pack: decoded.pack, owner: owner.owner });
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
      if (!builtInHolds(builtIn, epoch.campaignId, epoch.campaignVersion)) held.push(holding);
      continue;
    }
    const restored = archive.restore(asStored(epoch.stored));
    if (restored.outcome === "integrity_failure") {
      return err({ kind: "integrity_failure", campaignId: epoch.campaignId, campaignVersion: epoch.campaignVersion });
    }
    persisted.add(key);
    if (restored.outcome === "unsupported") {
      console.error("[game-service] a stored epoch is not supported by this engine; its campaign is paused", restored.ref);
      paused.add(epoch.campaignId);
      continue;
    }
    held.push(asStored(epoch.stored));
  }

  for (const pointer of rows.pointers) {
    generation = Math.max(generation, pointer.changeSeq);
    pointers.set(pointer.campaignId, { state: pointer.state, campaignVersion: pointer.campaignVersion, changeSeq: pointer.changeSeq });
  }

  return ok(createActivation({ store, builtIn, kinds, archive, live, pointers, paused, persisted, held, generation }));
}

function builtInHolds(builtIn: ContentRegistry, campaignId: string, campaignVersion: string): boolean {
  return builtIn.campaigns.get(campaignId)?.version === campaignVersion;
}

interface ActivationState {
  readonly store: CatalogueStore;
  readonly builtIn: ContentRegistry;
  readonly kinds: KindRegistry;
  readonly archive: ContentArchive;
  readonly live: Map<string, LivePackVersion>;
  readonly pointers: Map<string, Pointer>;
  readonly paused: Set<string>;
  readonly persisted: Set<string>;
  readonly held: StoredEpoch[];
  generation: number;
}

function buildSnapshot(state: ActivationState): CatalogueSnapshot {
  const campaigns = new Map<string, Campaign>(state.builtIn.campaigns);
  const strings = new Map<LocKey, string>(state.builtIn.strings);
  const provenance = new Map(state.builtIn.provenance ?? []);
  const ordered = [...state.pointers.entries()].sort((a, b) => a[1].changeSeq - b[1].changeSeq);
  for (const [campaignId, pointer] of ordered) {
    if (pointer.state === "withdrawn" || pointer.campaignVersion === null || state.paused.has(campaignId)) {
      campaigns.delete(campaignId);
      continue;
    }
    const registry = state.archive.resolve(campaignId, pointer.campaignVersion);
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
  const registry: ContentRegistry = { campaigns, strings, provenance };
  const pointers = new Map(state.pointers);
  const paused = new Set(state.paused);
  const builtIn = state.builtIn;
  return {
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
  };
}

function createActivation(state: ActivationState): Activation {
  let snapshot = buildSnapshot(state);
  // The one lane (invariant 140): each publish starts after the previous one settles.
  let lane: Promise<unknown> = Promise.resolve();

  const channel: ContentChannel = {
    current(scope) {
      if (state.paused.has(scope.campaignId)) return undefined;
      const pointer = state.pointers.get(scope.campaignId);
      return pointer?.state === "live" && pointer.campaignVersion !== null ? pointer.campaignVersion : undefined;
    },
  };

  async function publishNow(submission: PackSubmission): Promise<Outcome<PublishReceipt, CatalogueRefusal>> {
    const { pack } = submission;
    const previous = state.live.get(pack.id);
    const touched = new Set<string>([...campaignIds(pack), ...(previous ? campaignIds(previous.pack) : [])]);
    const candidate: LivePackVersion = {
      packId: pack.id,
      version: pack.version,
      publishSeq: Number.MAX_SAFE_INTEGER,
      pack,
      owner: submission.publisher,
    };
    const liveAfter = [...[...state.live.values()].filter((entry) => entry.packId !== pack.id), candidate];
    const resolved = resolveCatalogue(liveAfter, state.builtIn, touched);

    // Validated in a scratch archive holding everything the live one does (invariant 135): a held
    // key republished with other content is refused here, before anything is written (invariant 133).
    const scratch = createContentArchive({ kinds: state.kinds, initial: state.builtIn });
    for (const stored of state.held) {
      if (scratch.stored(stored.form.campaign.id, stored.form.campaign.version) === undefined) scratch.restore(stored);
    }

    const epochs: NewEpoch[] = [];
    const pointers: NewPointer[] = [];
    const addEpoch = (epoch: NewEpoch): void => {
      if (state.persisted.has(epochKey(epoch.campaignId, epoch.campaignVersion))) return;
      if (epochs.some((e) => e.campaignId === epoch.campaignId && e.campaignVersion === epoch.campaignVersion)) return;
      epochs.push(epoch);
    };

    for (const campaignId of [...touched].sort()) {
      const resolution = resolved.get(campaignId);
      if (resolution === undefined || resolution === "withdrawn") {
        pointers.push({ campaignId, state: "withdrawn", campaignVersion: null });
        continue;
      }
      if (resolution.provider === "built-in") {
        const version = state.builtIn.campaigns.get(campaignId)?.version;
        const stored = version === undefined ? undefined : state.archive.stored(campaignId, version);
        if (version === undefined || stored === undefined) {
          pointers.push({ campaignId, state: "withdrawn", campaignVersion: null });
          continue;
        }
        addEpoch({
          campaignId,
          campaignVersion: version,
          digest: stored.digest,
          stored: toJson(stored),
          resolutionId: state.builtIn.resolution ?? computeResolutionId([]),
          packs: [],
        });
        pointers.push({ campaignId, state: "live", campaignVersion: version });
        continue;
      }
      const provider = resolution.provider;
      const source = liveAfter.find((entry) => entry.packId === provider.id && entry.version === provider.version);
      if (source === undefined) {
        pointers.push({ campaignId, state: "withdrawn", campaignVersion: null });
        continue;
      }
      const single = packFor(source.pack, campaignId);
      const built = buildValidatedPackRegistry([single], state.kinds);
      if (!built.ok || built.value === undefined) return err({ code: "pack_invalid", errors: errorsOf(built.errors) });
      const published = scratch.publish(built.value);
      if (!published.ok) return err({ code: "pack_invalid", errors: errorsOf(published.errors) });
      const version = built.value.campaigns.get(campaignId)?.version;
      const stored = version === undefined ? undefined : scratch.stored(campaignId, version);
      if (version === undefined || stored === undefined) {
        return err({ code: "pack_invalid", errors: [{ code: "campaign_missing", messageKey: "campaign_missing", path: campaignId } as ValidationError] });
      }
      addEpoch({
        campaignId,
        campaignVersion: version,
        digest: stored.digest,
        stored: toJson(stored),
        resolutionId: built.value.resolution ?? computeResolutionId([single]),
        packs: resolution.packs,
      });
      pointers.push({ campaignId, state: "live", campaignVersion: version });
    }

    const committed = await state.store.commit({
      kind: "publish",
      actor: submission.publisher,
      packId: pack.id,
      version: pack.version,
      digest: canonicalDigest(submission.body),
      body: submission.body,
      source: submission.source,
      epochs,
      pointers,
    });
    if (!committed.ok) {
      return err({ code: committed.error.kind === "outcome_unknown" ? "outcome_unknown" : "storage_failure" });
    }
    const changeSeq = committed.value.changeSeq;

    // Held before any pointer names it (invariant 141).
    let live = true;
    for (const epoch of epochs) {
      state.persisted.add(epochKey(epoch.campaignId, epoch.campaignVersion));
      if (state.archive.stored(epoch.campaignId, epoch.campaignVersion) !== undefined) continue;
      const restored = state.archive.restore(asStored(epoch.stored));
      if (restored.outcome !== "restored") {
        console.error("[game-service] a committed epoch did not restore; its campaign is paused", restored.ref);
        state.paused.add(epoch.campaignId);
        live = false;
        continue;
      }
      state.held.push(asStored(epoch.stored));
    }
    state.live.set(pack.id, { ...candidate, publishSeq: changeSeq });
    for (const pointer of pointers) {
      state.pointers.set(pointer.campaignId, { state: pointer.state, campaignVersion: pointer.campaignVersion, changeSeq });
    }
    state.generation = changeSeq;
    snapshot = buildSnapshot(state);

    return ok({
      packId: pack.id,
      version: pack.version,
      publishSeq: changeSeq,
      live,
      replayed: false,
      campaigns: [...touched].sort(),
    });
  }

  return {
    snapshot: () => snapshot,
    channel,
    archive: state.archive,
    publish(submission) {
      const run = lane.then(() => publishNow(submission));
      lane = run.catch(() => undefined);
      return run;
    },
  };
}

function errorsOf(errors: readonly ValidationError[] | undefined): readonly ValidationError[] {
  return errors ?? [];
}

// ------------------------------------------------------------------------------------ the start gate

/**
 * The start gate (invariants 150–154). The guard rides into the adapter's first write, where the
 * quota check and the ledger row commit with the session row; a refusal is read back off the guard,
 * never off the thrown message. Anything else thrown is the engine's to classify.
 */
export function startGate(activation: Activation, storage: OwnerScopedStorage, store: CatalogueStore): CreateSessionGate {
  void activation;
  void store;
  return {
    async createSession(
      owner: OwnerKey,
      config: JsonValue,
      open: (persistence: SessionPersistence) => SessionStore,
    ): Promise<StartOutcome> {
      const requested = typeof config === "object" && config !== null && !Array.isArray(config) ? (config as { readonly campaignId?: unknown }).campaignId : undefined;
      const campaignId = typeof requested === "string" ? requested : "";
      const guard: StartGuard = { owner, campaignId, idempotencyKey: undefined, refusal: undefined };
      try {
        const value: unknown = await open(storage.persistence(owner, guard)).createSession(config as never);
        return { kind: "started", value };
      } catch (thrown) {
        const refusal = guard.refusal;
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
