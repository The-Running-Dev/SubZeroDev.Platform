/**
 * Composition — the engine, the content registry, the store provider (in-memory or durable), and
 * the engine-version assertion that decides whether any of it is built at all.
 *
 * `compose` owns that assertion, which is why it takes the contract: it uses nothing else from it.
 * A mismatch returns `EngineVersionMismatch` and no store is built, so the listener never binds.
 *
 * `compose` returns successfully even when a durable store is unreachable at startup (`20-contract.md`,
 * "Composition — workload"): the process comes up reporting not ready rather than refusing to start,
 * and this module retries the connection in the background from then on. The very first attempt is
 * still awaited here, bounded by `connectTimeoutMs`, so the listener does not bind until it settles
 * one way or the other — only the *retries* after that first attempt are pure background work.
 * `StoreUnavailable` is a readiness condition, never a `CompositionError` — the `CompositionError`
 * variants are the ones no retry can fix.
 */
import {
  buildContentRegistry,
  buildWorldGraphMvpCampaign,
  createContentArchive,
  createCountingIds,
  createEngine,
  createInMemoryProfileStore,
  createSessionLayer,
  ENGINE_VERSION,
  SESSION_PERSISTENCE_CONFLICT,
  simulationKind,
  storyGraphKind,
  worldGraphKind,
} from "@the-running-dev/game-engine";
import type {
  Clock,
  ContentRegistry,
  KindRegistry,
  ProfileStore,
  RecordIdSource,
  SessionPersistence,
  SessionStore,
  StoredSaveRecord,
  StoredSessionRecord,
} from "@the-running-dev/game-engine";
import type { ContractPackage } from "@subzerodev/service-contract";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { canonicalEncode } from "./canonical.js";
import { bootActivation, startGate } from "./catalogue.js";
import { startImportSchedule } from "./import.js";
import type { ImportSchedule } from "./import.js";
import { createInMemoryCatalogueStore } from "./catalogue-store.js";
import { acquireInstanceLock, instanceLockWaitMs, tryInstanceLock } from "./instance-lock.js";
import type { InstanceLock } from "./instance-lock.js";
import type { InMemoryCatalogueStore } from "./catalogue-store.js";
import { migrateToHead } from "./migrations.js";
import { corruptProfileResult, openDurableStore, profileWriteFailedResult } from "./store.js";
import { DEFAULT_LIFECYCLE_BOUNDS, err, ok } from "./types.js";
import type {
  AccountSaveEntry,
  AccountStore,
  Activation,
  CatalogueSnapshot,
  BootFailure,
  CatalogueStore,
  ComposedWorkload,
  CompositionError,
  DeterminismDump,
  DurableStore,
  LifecycleProbe,
  MigrationError,
  Outcome,
  OwnedLifecycleProbe,
  OwnerKey,
  OwnerScopedStorage,
  ProbeResult,
  ReplayDeterminismProfile,
  RequestPorts,
  SemanticVersion,
  StartGuard,
  StorageProfile,
  StoreError,
  StoreProvider,
  StoreSerializationHandle,
  StoreSerializationSnapshot,
  WorkloadConfiguration,
} from "./types.js";

/** Ascending by code unit — the same rule `canonicalEncode` applies to object members, restated
 *  here so the live snapshot and the dump read back from disk agree on order (S5 compares them). */
function byId(a: { readonly id: string }, b: { readonly id: string }): number {
  return byIdString(a.id, b.id);
}

function byIdString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `SaveRecordStore.delete`'s own brand (engine `04-core.md` §7.4), on the identical footing as
 *  the durable adapter's `saveDeleteConflictError` (`store.ts`) — the in-memory configuration's
 *  conditional delete must raise it the same way, or `deleteSave`'s own `concurrent_modification`
 *  detection could never fire against this storage profile. */
function saveDeleteConflictError(): Error {
  const error = new Error("in-memory save delete: savedAt mismatch");
  Object.defineProperty(error, "name", { value: SESSION_PERSISTENCE_CONFLICT, enumerable: false });
  return error;
}

/** `SessionRecordStore.delete`'s brand, on the same footing as `saveDeleteConflictError`. */
function sessionDeleteConflictError(): Error {
  const error = new Error("in-memory session delete: revision mismatch");
  Object.defineProperty(error, "name", { value: SESSION_PERSISTENCE_CONFLICT, enumerable: false });
  return error;
}

/** `KindRegistry` is a plain record keyed by kind id; kinds are engine-owned and are not ports. */
function kinds(): KindRegistry {
  return {
    [storyGraphKind.id]: storyGraphKind,
    [simulationKind.id]: simulationKind,
    [worldGraphKind.id]: worldGraphKind,
  } as KindRegistry;
}

/** An entry held beside its owner, never inside the record: the record and its blob are what a
 *  caller and the serialization handle see, and neither carries the owner (invariant 113). */
interface Owned<T> {
  readonly owner: OwnerKey;
  readonly record: T;
  /** When this id was first written, ISO 8601 — the in-memory counterpart of `row_created_at`, kept
   *  across a re-put exactly as the durable upsert keeps it (S3.10). */
  readonly rowCreatedAt: string;
}

/** The in-memory profile has no expiry of its own; an entry carries the production save lifetime so
 *  the account listing has the same shape under either storage profile. */
function inMemoryAccountEntry(entry: Owned<StoredSaveRecord>): AccountSaveEntry {
  return {
    saveId: entry.record.saveId,
    campaignId: entry.record.campaignId,
    profileId: entry.record.profileId ?? null,
    savedAtSeq: entry.record.savedAtSeq,
    savedAt: entry.rowCreatedAt,
    expiresAt: new Date(Date.parse(entry.rowCreatedAt) + DEFAULT_LIFECYCLE_BOUNDS.saveTtlSeconds * 1000).toISOString(),
  };
}

function sameOwner(a: OwnerKey, b: OwnerKey): boolean {
  return a.issuer === b.issuer && a.subject === b.subject;
}

/** A per-owner cache key. JSON, not a joined string, so no issuer/subject pair can spell another. */
function ownerCacheKey(owner: OwnerKey): string {
  return JSON.stringify([owner.issuer, owner.subject]);
}

/** The durable store's own refusal shape for an id another owner holds (`store.ts`): a plain
 *  `Error` whose cause is `IdCollision`, so both targets fail such a write identically. */
function idCollisionError(): Error {
  return new Error("in-memory write refused: id held by another owner", { cause: { code: "IdCollision" } });
}

/** Map-backed and total — the in-memory configuration has no database, and `storage_failure` is
 *  consequently declared and unreachable. The maps are also what the serialization handle reads,
 *  which is why persistence is supplied explicitly rather than left to the engine's own default.
 *
 *  Owner-scoped on the durable store's terms: another owner's entry reads as absent, is never
 *  listed, is never deleted, and is never overwritten (invariant 115). No lifecycle probe here
 *  keeps a row past expiry, so every id classifies `absent`. */
function inMemoryStorage(catalogue: InMemoryCatalogueStore): {
  storage: OwnerScopedStorage;
  sessions: Map<string, Owned<StoredSessionRecord>>;
  saves: Map<string, Owned<StoredSaveRecord>>;
} {
  const sessions = new Map<string, Owned<StoredSessionRecord>>();
  const saves = new Map<string, Owned<StoredSaveRecord>>();
  const profileStores = new Map<string, ProfileStore>();

  /** With a guard, the first write of a new session is the guarded start (invariant 150): the
   *  ledger checks and records in the same synchronous step as the insert. Only the first write
   *  is guarded (invariant 151); every later write of the same record is an ordinary put. */
  function persistence(owner: OwnerKey, guard?: StartGuard): SessionPersistence {
    let guardPending = guard !== undefined;
    const mine = <T>(entry: Owned<T> | undefined): T | undefined =>
      entry !== undefined && sameOwner(entry.owner, owner) ? entry.record : undefined;
    return {
      sessions: {
        get: async (sessionId) => mine(sessions.get(sessionId)),
        put: async (record) => {
          const held = sessions.get(record.sessionId);
          if (held !== undefined && !sameOwner(held.owner, owner)) throw idCollisionError();
          const write = (): void => {
            sessions.set(record.sessionId, { owner, record, rowCreatedAt: held?.rowCreatedAt ?? new Date().toISOString() });
          };
          if (guard !== undefined && guardPending && held === undefined) {
            guardPending = false;
            catalogue.ledger.start(guard, record.sessionId, catalogue.limitsNow(guard.owner).sessionsPerMonth, write);
            return;
          }
          write();
        },
        // Another owner's record reads as absent, and an absent record refuses (engine §7.4).
        delete: async (sessionId, expectedRevision) => {
          if (mine(sessions.get(sessionId))?.revision !== expectedRevision) throw sessionDeleteConflictError();
          sessions.delete(sessionId);
        },
      },
      saves: {
        get: async (saveId) => mine(saves.get(saveId)),
        put: async (record) => {
          const held = saves.get(record.saveId);
          if (held !== undefined && !sameOwner(held.owner, owner)) throw idCollisionError();
          saves.set(record.saveId, { owner, record, rowCreatedAt: held?.rowCreatedAt ?? new Date().toISOString() });
        },
        listByProfile: async (profileId) =>
          [...saves.values()]
            .filter((entry) => sameOwner(entry.owner, owner) && entry.record.profileId === profileId)
            .map((entry) => entry.record),
        delete: async (saveId, expectedSavedAt) => {
          const record = mine(saves.get(saveId));
          if (record === undefined) return;
          if (record.savedAt !== expectedSavedAt) throw saveDeleteConflictError();
          saves.delete(saveId);
        },
      },
    };
  }

  function profiles(owner: OwnerKey): ProfileStore {
    const key = ownerCacheKey(owner);
    const existing = profileStores.get(key);
    if (existing !== undefined) return existing;
    const created = createInMemoryProfileStore();
    profileStores.set(key, created);
    return created;
  }

  /** Synchronous end to end, so it is trivially all-or-nothing: no await separates one removal from
   *  the next. The owner's profile store is forgotten rather than emptied; the request layer that
   *  captured it is dropped by `compose`'s provider, so nothing reaches the old one again. */
  function account(owner: OwnerKey): AccountStore {
    return {
      listSaves: async () =>
        ok(
          [...saves.values()]
            .filter((entry) => sameOwner(entry.owner, owner))
            .map(inMemoryAccountEntry)
            .sort((a, b) => (a.savedAt !== b.savedAt ? (a.savedAt < b.savedAt ? 1 : -1) : byIdString(a.saveId, b.saveId))),
        ),
      deleteAll: async () => {
        for (const [id, entry] of sessions) if (sameOwner(entry.owner, owner)) sessions.delete(id);
        for (const [id, entry] of saves) if (sameOwner(entry.owner, owner)) saves.delete(id);
        profileStores.delete(ownerCacheKey(owner));
        return ok(undefined);
      },
    };
  }

  // The no-op probe: every id classifies `absent`, so `unknown_session`/`unknown_save` pass
  // through Dispatch verbatim and Dispatch carries no branch on which store was composed
  // (`20-contract.md`, "Composition — workload").
  const lifecycle: OwnedLifecycleProbe = {
    session: async () => ok("absent"),
    save: async () => ok("absent"),
  };

  return { storage: { persistence, profiles, lifecycle, account }, sessions, saves };
}

/** Every method throws a plain `Error` — the same shape S1's engine catch converts to
 *  `storage_failure` for a session write, and the shape every other `SessionPersistence` failure
 *  in this workload already takes. Handed to `createSessionLayer` only while a durable store has
 *  never yet connected, so a request that lands in that window gets an honest failure rather than
 *  a silent, unannounced fall-back to an in-memory store nobody asked for. */
function unavailablePersistence(guard?: StartGuard): SessionPersistence {
  const fail = (): never => {
    throw new Error("durable store not yet connected");
  };
  return {
    sessions: {
      get: async () => fail(),
      put: async () => {
        // A fresh start that meets no store cannot read the limit: `quota_unavailable` (G4
        // invariant 154), and no session exists.
        if (guard !== undefined) guard.refusal = { kind: "quota_unavailable" };
        return fail();
      },
      delete: async () => fail(),
    },
    saves: { get: async () => fail(), put: async () => fail(), listByProfile: async () => fail(), delete: async () => fail() },
  };
}

/** Same footing as `unavailablePersistence` above, but `ProfileStore` has its own warning
 *  vocabulary rather than an exception channel — every read reports `profile_corrupt` and every
 *  write reports `profile_write_failed`, exactly as a durable store already does for its own
 *  failures. */
function unavailableProfiles(): ProfileStore {
  return {
    load: async (profileId: string) => corruptProfileResult(profileId),
    save: async (profile) => profileWriteFailedResult(profile.profileId),
  };
}

/** The engine exports no counting `RecordIdSource` (S1's out-of-scope) — the replay profile's is
 *  the workload's own, on the same terms as the engine's own `createCountingIds()`: independent
 *  counters, each from zero, no argument (invariant 12b). */
function createCountingRecordIds(): RecordIdSource {
  let sessionCounter = 0;
  let saveCounter = 0;
  return {
    newSessionId: () => `counting-session-id-${sessionCounter++}`,
    newSaveId: () => `counting-save-id-${saveCounter++}`,
  };
}

/** The composition seam S4.5 is asserted against directly: a `Clock` that reports `fixedInstant`
 *  on every call, for the whole run. */
export function createFixedClock(fixedInstant: string): Clock {
  return { now: () => fixedInstant };
}

function contentRegistry(): Outcome<ContentRegistry, CompositionError> {
  const campaign = buildWorldGraphMvpCampaign();
  if (!campaign.ok || !campaign.value) {
    return err({ code: "ContentRegistryInvalid", campaignId: "world-graph-mvp" });
  }
  const registry = buildContentRegistry([campaign.value]);
  if (!registry.ok || !registry.value) {
    return err({ code: "ContentRegistryInvalid", campaignId: "world-graph-mvp" });
  }
  return ok(registry.value);
}

/** No contract field names a bound for "any request's duration" — `GameEdgeOptions.ForwardTimeout`
 *  (`design/g2/20-contract.md`, "The edge — .NET") is the edge's own configured value, and it lives in
 *  a different repository and process; threading it through `WorkloadConfiguration` would need a
 *  signature the contract does not carry. This is a workload-owned constant, on the same footing
 *  as `migrations.ts`'s `LOCK_WAIT_TIMEOUT_MS` — chosen to exceed the edge's own configured value
 *  (10s in this repository's own hosted-edge test support) by a wide margin, so the production
 *  default (`retentionHorizonSeconds` of 30 days) validates and a deliberately short horizon is
 *  still caught before any connection is attempted (S4.6). Exported so a test can assert this still
 *  exceeds the real edge timeout used by `tests/support/hosted-edge.ts` — the one guard against this
 *  guess drifting out of sync with the edge's own configured value. */
export const ASSUMED_FORWARD_TIMEOUT_SECONDS = 60;

/** A boot that could not finish, as `compose` answers it. */
function bootCompositionError(failure: BootFailure): CompositionError {
  switch (failure.kind) {
    case "integrity_failure":
      return { code: "CatalogueIntegrity", campaignId: failure.campaignId, campaignVersion: failure.campaignVersion };
    case "visibility_missing":
      return { code: "CatalogueVisibilityMissing", packId: failure.packId };
    case "unknown_class":
      return { code: "CatalogueClassUnknown", classId: failure.classId };
    case "storage_failure":
      return { code: "CatalogueUnavailable" };
  }
}

/** The interval between background reconnection attempts while a durable store has not yet
 *  connected. Not named by the contract — "retries with backoff" (`20-contract.md`, "Composition
 *  — workload") describes the requirement, not a value; this is the workload's own choice. */
const DURABLE_RECONNECT_INTERVAL_MS = 5_000;

/** What `readiness()`'s structural `detail` (see `notReadyDetail` below) names for each
 *  `MigrationError` variant — pulled out as its own pure function so the mapping S12.6/S12.7 need
 *  ("naming the migration", "naming a lock timeout") is checkable without reproducing the real
 *  30-second lock bound or a real failing migration against a live database. */
export function migrationNotReadyDetail(error: MigrationError): string {
  if (error.code === "LockTimeout") return "migration lock timeout";
  if (error.code === "MigrationFailed") return `migration failed: ${error.migration}`;
  return "migration runner unreachable";
}

/** The same mapping as `migrationNotReadyDetail` above, for the store's own side of startup.
 *  `20-contract.md`'s `StoreError` table requires an `IsolationLevelUnsupported` store to report
 *  not-ready **naming the isolation level found** — a `read committed` misconfiguration is the one
 *  store condition no amount of waiting clears, and reporting it as "store unreachable" tells an
 *  operator to wait for a recovery that cannot come. Pure, for the same reason its migration
 *  counterpart is: the mapping is checkable without provoking each condition against a live
 *  database. */
export function storeNotReadyDetail(error: StoreError): string {
  switch (error.code) {
    case "IsolationLevelUnsupported":
      return `store isolation level ${error.isolationLevel}, not read committed`;
    case "PoolExhausted":
      return "store connection pool exhausted";
    case "IdCollision":
    case "RowUndeserializable":
    case "StatementFailed":
      return "store statement failed";
    default:
      return "store unreachable";
  }
}

function validateStorageConfiguration(storage: StorageProfile): Outcome<void, CompositionError> {
  if (storage.kind === "in-memory") return ok(undefined);
  const { connection, bounds } = storage.store;

  // A leading `/` is `pg`'s own Unix-domain-socket form (`pg-connection-string`'s `parse()`
  // special-cases it before ever reaching a `URL`) and is never itself a valid absolute URL, so
  // `new URL(...)` would reject a connection string the driver accepts. Every other form is
  // URL-shaped, and that syntactic check is what `new URL(...)` below still validates.
  if (!connection.connectionString.startsWith("/")) {
    try {
      // eslint-disable-next-line no-new -- syntactic validity only; nothing here connects.
      new URL(connection.connectionString);
    } catch {
      return err({ code: "StorageConfigurationInvalid", setting: "storage.store.connection.connectionString" });
    }
  }
  if (!Number.isInteger(connection.poolSize) || connection.poolSize <= 0) {
    return err({ code: "StorageConfigurationInvalid", setting: "storage.store.connection.poolSize" });
  }
  if (bounds.retentionHorizonSeconds <= ASSUMED_FORWARD_TIMEOUT_SECONDS) {
    return err({ code: "StorageConfigurationInvalid", setting: "storage.store.bounds.retentionHorizonSeconds" });
  }
  return ok(undefined);
}

/**
 * S13.8/S13.9 — the seam `SessionPersistence`, `ProfileStore` and `LifecycleProbe` are composed
 * behind (`20-contract.md`: "the lifecycle probe is composed behind the same seam `SessionPersistence`
 * and `ProfileStore` are"; invariant 74). Every one of the three ports this workload builds, for both
 * storage profiles, passes through this one function on its way to a caller, so G3's
 * `ownershipDecorator` — the one decorator composition passes — wraps all three by construction
 * rather than by remembering to extend a two-port wrapper to a third. Exported so S13.8/S13.9 can assert the structural claim directly, with a
 * counting decorator standing in for G3's real one, without needing `compose()`'s own fixed
 * signature to grow a parameter the contract does not carry.
 */
export interface StorageSeam {
  readonly persistence: SessionPersistence;
  readonly profiles: ProfileStore;
  readonly lifecycle: LifecycleProbe;
}

export type StorageDecorator = (seam: StorageSeam) => StorageSeam;

export const IDENTITY_STORAGE_DECORATOR: StorageDecorator = (seam) => seam;

export function composeStorageSeam(seam: StorageSeam, decorate: StorageDecorator = IDENTITY_STORAGE_DECORATOR): StorageSeam {
  return decorate(seam);
}

/** What `ownershipDecorator` is applied to: every port refuses, so a seam composed without an owner
 *  reaches no storage at all. */
export const UNBOUND_SEAM: StorageSeam = {
  persistence: unavailablePersistence(),
  profiles: unavailableProfiles(),
  lifecycle: {
    session: async () => err({ code: "Unreachable" }),
    save: async () => err({ code: "Unreachable" }),
  },
};

/** `design/g3/20-contract.md`, "game-service (TypeScript)". The only place an owner enters the store
 *  (invariant 111): every port on the seam it returns is `storage`'s, bound to `owner`. The lifecycle
 *  member delegates to the process-lived probe on every call rather than rebuilding it (invariant
 *  116). */
export function ownershipDecorator(storage: OwnerScopedStorage, owner: OwnerKey): StorageDecorator {
  return () => ({
    persistence: storage.persistence(owner),
    profiles: storage.profiles(owner),
    lifecycle: {
      session: (sessionId: string) => storage.lifecycle.session(owner, sessionId),
      save: (saveId: string) => storage.lifecycle.save(owner, saveId),
    },
  });
}

/** `design/g3/20-contract.md`: the account surface's counterpart of `ownershipDecorator` — the same
 *  owner, bound once, on the one port the request seam does not carry. */
export function ownedAccount(storage: OwnerScopedStorage, owner: OwnerKey): AccountStore {
  return storage.account(owner);
}

/** What an account operation meets while the durable store is not connected. */
function unavailableAccount(): AccountStore {
  return {
    listSaves: async () => err({ code: "Unreachable" }),
    deleteAll: async () => err({ code: "Unreachable" }),
  };
}

export async function compose(
  configuration: WorkloadConfiguration,
  contract: ContractPackage,
): Promise<Outcome<ComposedWorkload, CompositionError>> {
  // Invariant 11 — the resolved engine package's version equals the contract's recorded one, or
  // the process does not start. Asserted first: nothing below is worth building otherwise.
  if ((contract.engineVersion as string) !== ENGINE_VERSION) {
    return err({
      code: "EngineVersionMismatch",
      contractEngineVersion: contract.engineVersion as string,
      resolvedEngineVersion: ENGINE_VERSION,
    });
  }

  const validated = validateStorageConfiguration(configuration.storage);
  if (!validated.ok) return validated;

  const registry = contentRegistry();
  if (!registry.ok) return registry;

  // The default profile supplies neither `ids` nor `recordIds` nor `clock`, so the engine's own
  // minting and the real wall clock apply unchanged (invariant 12a). The replay profile supplies
  // all three, each a counting or fixed source on the same terms as the engine's own fixture.
  const replay = configuration.determinism.kind === "replay" ? configuration.determinism : null;

  // The live archive every epoch the process can play is held in (G4): created before the engine,
  // which resolves every session's content through it, and filled by the catalogue's boot.
  const kindRegistry = kinds();
  const builtIn = registry.value;
  const liveArchive = createContentArchive({ kinds: kindRegistry, initial: registry.value });

  const engine = createEngine({
    kinds: kindRegistry,
    registry: registry.value,
    archive: liveArchive,
    ...(replay ? { ids: createCountingIds() } : {}),
  });

  // Built once, not per `forRequest()`. The counters are the whole point of a counting
  // `RecordIdSource`: minting one per request (or per owner) would restart them at zero, so a second
  // created session under the replay profile would be handed `counting-session-id-0` again.
  const replaySources = replay
    ? { clock: createFixedClock(replay.fixedInstant), recordIds: createCountingRecordIds() }
    : null;

  /** One request's ports: the unbound seam decorated with its owner, the session layer over it
   *  built from one read of the catalogue's snapshot and the owner as viewer (invariants 178, 180),
   *  and a fresh start through the start gate. `list-campaigns` alone is served from the listed
   *  registry. Without an activation (a durable store not yet booted) the built-in registry serves. */
  const requestPorts = (
    storage: OwnerScopedStorage,
    owner: OwnerKey,
    activation: Activation | undefined,
    catalogueStore: CatalogueStore | undefined,
    snapshot: CatalogueSnapshot | undefined = activation?.snapshot(),
  ): RequestPorts => {
    const seam = composeStorageSeam(UNBOUND_SEAM, ownershipDecorator(storage, owner));
    const startable = snapshot?.startableRegistry(owner) ?? registry.value;
    const listed = snapshot?.listedRegistry(owner) ?? registry.value;
    const content = activation && snapshot ? activation.channelFor(snapshot, owner) : undefined;
    const layer = (persistence: typeof seam.persistence, served: ContentRegistry = startable): SessionStore =>
      createSessionLayer({
        engine,
        registry: served,
        ...(content ? { content } : {}),
        persistence,
        profiles: seam.profiles,
        ...(replaySources ?? {}),
      });
    const startableStore = layer(seam.persistence);
    // Every operation reaches the store by its own method, so `list-campaigns` is told apart here.
    const store: SessionStore =
      listed === startable
        ? startableStore
        : { ...startableStore, listCampaigns: layer(seam.persistence, listed).listCampaigns };
    if (activation === undefined || catalogueStore === undefined) {
      // Not booted: the limit cannot be read, so a fresh start is refused `quota_unavailable`
      // and no session is written (invariant 154).
      return { ...seam, store, start: async () => ({ kind: "refused", refusal: { code: "quota_unavailable", status: 503 } }) };
    }
    const gate = startGate(activation, storage, catalogueStore, snapshot);
    return { ...seam, store, start: (config, idempotencyKey) => gate.createSession(owner, config, layer, idempotencyKey) };
  };

  if (configuration.storage.kind === "in-memory") {
    const catalogueStore = createInMemoryCatalogueStore(configuration.catalogue.defaults);
    const memory = inMemoryStorage(catalogueStore);
    const booted = await bootActivation(catalogueStore, registry.value, kindRegistry, liveArchive);
    if (!booted.ok) return err(bootCompositionError(booted.error));
    const activation = booted.value;
    // G4 S11: the import runs once after boot and then on its interval.
    const importSettings = configuration.catalogue.import;
    const importSchedule =
      importSettings === undefined
        ? null
        : startImportSchedule({
            settings: importSettings,
            owner: configuration.catalogue.owner,
            ready: () => ({ activation, store: catalogueStore }),
          });
    importSchedule?.trigger();

    // S13.9: the in-memory configuration's no-op probe is composed behind the same seam as its
    // persistence and profiles, so invariant 74 is not a durable-only property. One long-lived layer
    // per owner, as G1 had one for everybody (S4.2) — rebuilt when the catalogue's snapshot
    // is swapped, so a publish reaches the next request without a restart (G4 S1.2).
    const layers = new Map<string, { readonly snapshot: CatalogueSnapshot; readonly ports: RequestPorts }>();
    const stores: StoreProvider = {
      forRequest(owner: OwnerKey): RequestPorts {
        const key = ownerCacheKey(owner);
        // Keyed by the snapshot itself: a pause swaps the snapshot without a new change sequence.
        const snapshot = activation.snapshot();
        const existing = layers.get(key);
        if (existing !== undefined && existing.snapshot === snapshot) return existing.ports;
        const created = requestPorts(memory.storage, owner, activation, catalogueStore, snapshot);
        layers.set(key, { snapshot, ports: created });
        return created;
      },
      // The session layer caches live sessions, so a deleted account's layer goes with its rows;
      // the next request composes a fresh one over the emptied storage.
      forAccount(owner: OwnerKey): AccountStore {
        const account = ownedAccount(memory.storage, owner);
        return {
          listSaves: () => account.listSaves(),
          async deleteAll() {
            const deleted = await account.deleteAll();
            if (deleted.ok) layers.delete(ownerCacheKey(owner));
            return deleted;
          },
        };
      },
    };
    const lifecycle = memory.storage.lifecycle;

    const serialization: StoreSerializationHandle = {
      async snapshot(): Promise<StoreSerializationSnapshot> {
        return {
          sessions: [...memory.sessions.values()].map(({ record }) => ({ id: record.sessionId, blob: record.blob })).sort(byId),
          saves: [...memory.saves.values()].map(({ record }) => ({ id: record.saveId, blob: record.blob })).sort(byId),
        };
      },
    };

    return ok({
      stores,
      lifecycle,
      serialization,
      catalogue: { activation: () => activation, store: () => catalogueStore, settings: configuration.catalogue },
      async readiness(): Promise<ProbeResult> {
        return { status: "healthy" };
      },
      async close(): Promise<void> {
        // The timers under this profile are the import's interval and a reload a fault scheduled.
        await importSchedule?.stop();
        activation.close();
      },
    });
  }

  const storeConfig = configuration.storage.store;

  let durableStore: DurableStore | null = null;
  // Set once the catalogue has booted over `durableStore`; never unset.
  let activation: Activation | undefined;
  // The first boot's integrity failure, which fails composition rather than readiness.
  let bootIntegrity: BootFailure | null = null;
  let closed = false;
  let reconnectHandle: ReturnType<typeof setTimeout> | null = null;
  let sweepHandle: ReturnType<typeof setTimeout> | null = null;
  // Set only while a reconnect retry (never the first, awaited attempt) is in flight, so `close()`
  // can wait for it instead of returning while a stray connect is still running underneath it.
  let connecting: Promise<void> | null = null;
  // What `readiness()` reports as `ProbeResult.detail` while `durableStore` is still null — which
  // of "the lock is held past its bound", "a migration's SQL failed" (naming which one) or a store
  // condition is current (`design/g2/30-slices.md`, S12.6/S12.7). A migration *still running* is not
  // among them and cannot be: the listener binds only once the first startup attempt settles, and
  // that attempt runs the migration inside itself (`20-contract.md`, "Workload — readiness").
  let notReadyDetail: string | null = null;
  // Once `migrateToHead` has succeeded once for this `compose()` call, the schema is at head and
  // every later retry (a store-connect failure, never a migration one) skips straight to
  // `openDurableStore` instead of paying a second full migration-runner invocation — including its
  // own connect and `node-pg-migrate`'s advisory-lock acquisition — for a schema already migrated.
  let migratedOnce = false;
  // Consecutive migration failures back this call's retry off — `node-pg-migrate`'s advisory lock
  // is one id for the whole database, not scoped per schema, so a schema whose migration keeps
  // failing must not keep re-requesting that lock every `DURABLE_RECONNECT_INTERVAL_MS` forever; a
  // healthy, unrelated schema's own migration attempt can otherwise queue behind it and time out.
  let migrationFailureStreak = 0;
  const MAX_RECONNECT_INTERVAL_MS = 60_000;
  // G4 invariant 161. `null` while not held: before the first ask, after a loss, or when waived.
  const lockEnforced = storeConfig.instanceLock?.kind !== "waived";
  const lockWaitMs = instanceLockWaitMs(storeConfig.instanceLock);
  let instanceLock: InstanceLock | null = null;
  // The first, awaited attempt found the lock held for the whole wait: composition fails.
  let lockRefused = false;
  let retakeHandle: ReturnType<typeof setTimeout> | null = null;
  let retakeDelayMs = DURABLE_RECONNECT_INTERVAL_MS;
  // G4 S11: runs only against a booted catalogue whose lock this process holds; triggered once each
  // time the catalogue boots, then on its interval.
  const importSettings = configuration.catalogue.import;
  const importSchedule: ImportSchedule | null =
    importSettings === undefined
      ? null
      : startImportSchedule({
          settings: importSettings,
          owner: configuration.catalogue.owner,
          ready: () =>
            closed || activation === undefined || durableStore === null || (lockEnforced && instanceLock === null)
              ? undefined
              : { activation, store: durableStore.catalogue },
        });

  /** The lock's connection ended: every campaign pauses, and the lock is asked for again with
   *  backoff. Once it is held, a reload in the lane makes the campaigns live again (invariant 161). */
  function lockLost(): void {
    if (closed) return;
    instanceLock = null;
    console.error("[game-service] the single-instance lock's connection ended; every campaign is paused");
    activation?.suspend();
    retakeDelayMs = DURABLE_RECONNECT_INTERVAL_MS;
    scheduleRetake();
  }

  async function releaseLock(): Promise<void> {
    const held = instanceLock;
    instanceLock = null;
    await held?.release();
  }

  function holdLock(lock: InstanceLock): void {
    instanceLock = lock;
    lock.onLost(lockLost);
  }

  function scheduleRetake(): void {
    if (closed || retakeHandle !== null) return;
    const delayMs = retakeDelayMs;
    retakeDelayMs = Math.min(retakeDelayMs * 2, MAX_RECONNECT_INTERVAL_MS);
    retakeHandle = setTimeout(() => {
      retakeHandle = null;
      void (async () => {
        if (closed || instanceLock !== null) return;
        const taken = await tryInstanceLock(storeConfig.connection);
        if (closed) {
          if (taken.ok) await taken.value.release();
          return;
        }
        if (!taken.ok) {
          scheduleRetake();
          return;
        }
        holdLock(taken.value);
        console.error("[game-service] the single-instance lock is held again; reloading the catalogue");
        const resumed = await activation?.resume();
        if (resumed !== undefined && !resumed.ok) {
          console.error("[game-service] the reload after retaking the lock failed; campaigns stay paused and the reload retries", resumed.error);
        }
      })();
    }, delayMs);
  }

  function scheduleReconnect(delayMs: number): void {
    reconnectHandle = setTimeout(() => {
      connecting = attemptConnect().finally(() => {
        connecting = null;
      });
    }, delayMs);
  }

  /** `migrateToHead` runs before the first connection attempt, every attempt until it succeeds —
   *  the durable branch's own startup order (`design/g2/30-slices.md`, S12): "no separate migration
   *  command is run first". A migration failure and a connection failure share one backoff loop,
   *  the same way `compose()` already retried a bare connection failure before this — the two are
   *  just two reasons the same retry exists for. */
  async function attemptConnect(first = false): Promise<void> {
    // Startup takes the single-instance lock before anything else touches the schema (G4 boot step 1).
    if (lockEnforced && instanceLock === null && activation === undefined) {
      const taken = await acquireInstanceLock(storeConfig.connection, lockWaitMs, () => closed);
      if (closed) {
        if (taken.ok) await taken.value.release();
        return;
      }
      if (!taken.ok) {
        if (taken.error.kind === "busy") {
          if (first) {
            lockRefused = true;
            console.error(`[game-service] another process held the single-instance lock for ${String(lockWaitMs)} ms; not starting`);
            return;
          }
          notReadyDetail = "instance_lock_held";
          console.error("[game-service] another process holds the single-instance lock; retrying");
        } else {
          notReadyDetail = storeNotReadyDetail({ code: "Unreachable" });
          console.error("[game-service] the single-instance lock could not be asked for", taken.error.detail);
        }
        scheduleReconnect(DURABLE_RECONNECT_INTERVAL_MS);
        return;
      }
      holdLock(taken.value);
    }
    if (!migratedOnce) {
      const migrated = await migrateToHead(storeConfig.connection);
      if (closed) return;
      if (!migrated.ok) {
        migrationFailureStreak += 1;
        notReadyDetail = migrationNotReadyDetail(migrated.error);
        console.error("[game-service] startup migration attempt failed", migrated.error);
        const delayMs = Math.min(
          DURABLE_RECONNECT_INTERVAL_MS * 2 ** (migrationFailureStreak - 1),
          MAX_RECONNECT_INTERVAL_MS,
        );
        scheduleReconnect(delayMs);
        return;
      }
      migratedOnce = true;
      migrationFailureStreak = 0;
    }

    const opened = await openDurableStore(storeConfig, ENGINE_VERSION as SemanticVersion, configuration.catalogue.defaults);
    if (closed) {
      // `close()` ran while this attempt was in flight — a store that connected after the fact
      // must not be left dangling. Guarded the same way the sweep tick's own failure is: a rejection
      // here must not become an unhandled rejection this attempt was never awaited into.
      if (opened.ok) {
        try {
          await opened.value.close();
        } catch (closeError) {
          console.error("[game-service] closing a store that connected after shutdown failed", closeError);
        }
      }
      return;
    }
    if (opened.ok) {
      // Boot restores every stored epoch before the store is exposed, so readiness answers
      // unhealthy until the campaigns are live again (G4 invariant 145, S1.4).
      const booted = await bootActivation(opened.value.catalogue, builtIn, kindRegistry, liveArchive);
      if (closed || !booted.ok) {
        try {
          await opened.value.close();
        } catch (closeError) {
          console.error("[game-service] closing a store whose catalogue did not boot failed", closeError);
        }
        if (closed || booted.ok) return;
        if (booted.error.kind !== "storage_failure") {
          // Rows that contradict each other cannot be fixed by a retry: the first attempt fails
          // composition; a later one leaves the service not ready, and says why.
          bootIntegrity ??= booted.error;
          notReadyDetail =
            booted.error.kind === "integrity_failure"
              ? `catalogue_integrity:${booted.error.campaignId}@${booted.error.campaignVersion}`
              : booted.error.kind === "visibility_missing"
                ? `catalogue_visibility_missing:${booted.error.packId}`
                : `catalogue_class_unknown:${booted.error.classId}`;
          console.error("[game-service] catalogue boot found rows it cannot serve", booted.error);
          return;
        }
        notReadyDetail = "catalogue_boot_failed";
        console.error("[game-service] catalogue boot could not read the catalogue", booted.error);
        scheduleReconnect(DURABLE_RECONNECT_INTERVAL_MS);
        return;
      }
      activation = booted.value;
      // The lock was lost between being taken and the boot finishing: serve nothing until retaken.
      if (lockEnforced && instanceLock === null) activation.suspend();
      durableStore = opened.value;
      notReadyDetail = null;
      importSchedule?.trigger();
      return;
    }
    notReadyDetail = storeNotReadyDetail(opened.error);
    console.error("[game-service] durable store connection attempt failed", opened.error);
    scheduleReconnect(DURABLE_RECONNECT_INTERVAL_MS);
  }

  // The one "is a durable store connected right now" branch `lifecycle.session`/`.save` and
  // `serialization.snapshot` each otherwise repeated on their own.
  function withDurableStore<T>(onUnavailable: () => T, fn: (store: DurableStore) => Promise<T>): Promise<T> {
    return durableStore ? fn(durableStore) : Promise.resolve(onUnavailable());
  }

  function scheduleSweep(): void {
    sweepHandle = setTimeout(() => {
      void (async () => {
        if (closed) return;
        // A sweep tick that fails is caught and logged; the next tick still runs on schedule
        // (S4.9) — never escaping this timer as an unhandled rejection.
        if (durableStore) {
          const result = await durableStore.sweepOnce();
          if (!result.ok) {
            console.error("[game-service] sweep tick failed", result.error);
          }
        }
        if (!closed) scheduleSweep();
      })();
    }, storeConfig.bounds.sweepIntervalSeconds * 1000);
  }

  await attemptConnect(true);
  if (lockRefused) {
    closed = true;
    if (reconnectHandle !== null) clearTimeout(reconnectHandle);
    return err({ code: "InstanceLockNotAcquired", waitedMs: lockWaitMs });
  }
  if (bootIntegrity !== null) {
    closed = true;
    if (reconnectHandle !== null) clearTimeout(reconnectHandle);
    if (retakeHandle !== null) clearTimeout(retakeHandle);
    await releaseLock();
    return err(bootCompositionError(bootIntegrity));
  }
  scheduleSweep();

  // Routes to whichever store is connected when a request is composed, so a store unreachable at
  // startup stops being permanent once the background reconnect succeeds. The probe is the one
  // process-lived object every request's bound probe delegates to (S13.8, invariant 116).
  const lifecycle: OwnedLifecycleProbe = {
    session: (owner: OwnerKey, sessionId: string) =>
      withDurableStore(
        () => err({ code: "Unreachable" }),
        (store) => store.storage.lifecycle.session(owner, sessionId),
      ),
    save: (owner: OwnerKey, saveId: string) =>
      withDurableStore(
        () => err({ code: "Unreachable" }),
        (store) => store.storage.lifecycle.save(owner, saveId),
      ),
  };
  const routedStorage: OwnerScopedStorage = {
    persistence: (owner, guard) => (durableStore ? durableStore.storage.persistence(owner, guard) : unavailablePersistence(guard)),
    profiles: (owner) => (durableStore ? durableStore.storage.profiles(owner) : unavailableProfiles()),
    lifecycle,
    account: (owner) => (durableStore ? durableStore.storage.account(owner) : unavailableAccount()),
  };

  const stores: StoreProvider = {
    forRequest: (owner: OwnerKey): RequestPorts =>
      requestPorts(routedStorage, owner, durableStore ? activation : undefined, durableStore?.catalogue),
    forAccount: (owner: OwnerKey): AccountStore => ownedAccount(routedStorage, owner),
  };

  const serialization: StoreSerializationHandle = {
    snapshot: () =>
      withDurableStore(
        () => {
          // Unlike `lifecycle`'s `Unreachable` and `unavailableProfiles`'s warnings, this port has
          // no error channel to report unavailability through (`snapshot()` always resolves) —
          // logged so an empty dump taken during an outage is not silently indistinguishable from a
          // genuinely empty store.
          console.error("[game-service] snapshot taken while the durable store is unavailable — returning empty");
          return { sessions: [], saves: [] };
        },
        (store) => store.serialization.snapshot(),
      ),
  };

  return ok({
    stores,
    lifecycle,
    serialization,
    catalogue: {
      activation: () => (durableStore ? activation : undefined),
      store: () => durableStore?.catalogue,
      settings: configuration.catalogue,
    },
    async readiness(): Promise<ProbeResult> {
      // Evaluates the store on every call rather than replaying a memoized startup outcome — a
      // latch here would leave the workload reporting ready through the exact outage the readiness
      // probe exists to surface (S4.4).
      if (!durableStore) {
        // `detail`, part of `ProbeResult`'s declared shape (`design/g2/20-contract.md`, "Workload —
        // readiness"), names which migration or lock condition is holding startup back
        // (S12.6/S12.7); omitted rather than `null` when there is none yet to report.
        return notReadyDetail ? { status: "unhealthy", detail: notReadyDetail } : { status: "unhealthy" };
      }
      // Every campaign is paused while the lock is not held (invariant 161): a process serving
      // nothing does not answer ready, so a deploy gate never takes it for the serving instance.
      if (lockEnforced && instanceLock === null) return { status: "unhealthy", detail: "instance_lock_lost" };
      const checked = await durableStore.check();
      if (checked.ok) return { status: "healthy" };
      // A store that connected and has since degraded names its condition through the same mapping
      // the startup path uses, rather than answering a bare `unhealthy` — `check()` already
      // classifies, and dropping that left `storeNotReadyDetail`'s `PoolExhausted`,
      // `StatementFailed`, `IdCollision` and `RowUndeserializable` branches reachable from nowhere.
      // **This is the only path that reaches `PoolExhausted`**: at startup the pool holds no
      // checked-out client, so `max` cannot be hit and a `connectTimeoutMs` expiry there is the
      // server not answering — which `openDurableStore` classifies `Unreachable`, correctly.
      return { status: "unhealthy", detail: storeNotReadyDetail(checked.error) };
    },
    async close(): Promise<void> {
      closed = true;
      if (reconnectHandle !== null) clearTimeout(reconnectHandle);
      if (sweepHandle !== null) clearTimeout(sweepHandle);
      // `clearTimeout` cannot abort a retry whose callback has already started running — wait for
      // it, so shutdown never returns while a stray `attemptConnect()` (and its own cleanup) is
      // still in flight underneath it.
      if (connecting) await connecting;
      if (retakeHandle !== null) clearTimeout(retakeHandle);
      await importSchedule?.stop();
      activation?.close();
      if (durableStore) await durableStore.close();
      // Released last, so no other process takes the catalogue while this one still serves it.
      await releaseLock();
    },
  });
}

/** Written under the replay profile only, at shutdown, before the listener stops accepting. The
 *  signature takes a `ReplayDeterminismProfile`, not a `DeterminismProfile` — it cannot be called
 *  with the default profile, which is how "with the default profile, nothing is written" is
 *  enforced by the type rather than left to a branch. */
export async function writeDeterminismDump(
  composed: ComposedWorkload,
  profile: ReplayDeterminismProfile,
): Promise<Outcome<void, CompositionError>> {
  const snapshot = await composed.serialization.snapshot();
  const dump: DeterminismDump = {
    sessions: Object.fromEntries(snapshot.sessions.map((blob) => [blob.id, blob.blob])),
    saves: Object.fromEntries(snapshot.saves.map((blob) => [blob.id, blob.blob])),
  };

  // `canonicalEncode` is what makes "keyed by id, in id order" a property of the encoding rather
  // than a step the writer must remember (`20-contract.md`, additions requiring a decision-log
  // entry, item 4).
  const encoded = canonicalEncode(dump);
  if (!encoded.ok) {
    return err({ code: "DumpWriteFailed", path: profile.dumpPath });
  }

  // Written to a temporary path first and renamed into place, so a write that fails partway
  // through never leaves an empty or partial file at `dumpPath` for a later reader to mistake for
  // an empty store (S4.6).
  const temporaryPath = `${profile.dumpPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temporaryPath, encoded.value, "utf8");
    renameSync(temporaryPath, profile.dumpPath);
  } catch {
    try {
      unlinkSync(temporaryPath);
    } catch {
      // Nothing was left to clean up — the write itself never landed.
    }
    return err({ code: "DumpWriteFailed", path: profile.dumpPath });
  }

  return ok(undefined);
}
