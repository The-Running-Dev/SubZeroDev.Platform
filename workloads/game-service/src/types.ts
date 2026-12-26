/**
 * The workload's own declarations. Every signature here is `design/g1/20-contract.md`'s, transcribed
 * rather than invented — the contract package owns the artifact's types and re-exports them, so
 * this file declares only what the workload adds on its own side of the boundary.
 */
import type {
  CanonicalJson,
  CorrelationId,
  HttpStatus,
  JsonObject,
  JsonSchemaDocument,
  JsonValue,
  McpToolName,
  OperationId,
  Outcome,
  SchemaRef,
  WireErrorCode,
  WireVersion,
} from "@subzerodev/service-contract";
import type { EngineErrorCode, SemanticVersion } from "@subzerodev/service-contract";
import type { KeyObject } from "node:crypto";
import type {
  ContentPack,
  PackRef,
  ProfileStore,
  SessionInitialization,
  SessionPersistence,
  SessionStore,
  StoredSessionRecord,
  ValidationError,
} from "@the-running-dev/game-engine";
export type { ProfileStore, SessionPersistence };
export type { SessionStore };

export type {
  CanonicalJson,
  CorrelationId,
  HttpStatus,
  JsonObject,
  JsonSchemaDocument,
  JsonValue,
  McpToolName,
  OperationId,
  Outcome,
  SchemaRef,
  SemanticVersion,
  WireErrorCode,
  WireVersion,
};

/**
 * Produced by request-schema validation and by nothing else — the one type Dispatch accepts, which
 * is what makes "the engine is never reached on a malformed payload" structural.
 *
 * `20-contract.md` declares it among the contract package's types, but the published package does
 * not export it (noted as a finding against S2 rather than fixed here — it is outside this slice).
 * Declaring it beside its only producer keeps the workload honest in the meantime.
 */
export type ValidatedArguments = JsonObject & { readonly __brand: "ValidatedArguments" };

export function ok<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value };
}

export function err<E>(error: E): { readonly ok: false; readonly error: E } {
  return { ok: false, error };
}

// ---------------------------------------------------------------------------- configuration

export interface ListenEndpoint {
  readonly host: string;
  readonly port: number;
}

export interface DefaultDeterminismProfile {
  readonly kind: "default";
}

export interface ReplayDeterminismProfile {
  readonly kind: "replay";
  readonly fixedInstant: string;
  readonly dumpPath: string;
}

export type DeterminismProfile = DefaultDeterminismProfile | ReplayDeterminismProfile;

export interface WorkloadConfiguration {
  readonly listen: ListenEndpoint;
  readonly determinism: DeterminismProfile;
  readonly otlpEndpoint: string | null;
  readonly storage: StorageProfile;
  readonly handoff: HandoffSettings;
  /** The authoring service's trust set (`design/ai-authoring/20-contract.md`). Absent, no assertion
   *  can carry the `authoring` authority. It shares no key, key id or issuer with `handoff`. */
  readonly authoringHandoff?: HandoffSettings;
  /** The check workload's address. Absent, every authoring check and publish answers `check_busy`. */
  readonly checkUrl?: string;
  /** G4 (`design/g4/20-contract.md`, "Start gate, owner authorization and import"). Invariant 164: the
   *  process does not start without the default limits and the owner principal. */
  readonly catalogue: CatalogueSettings;
}

// ---------------------------------------------------------------------------- the handoff (G3)

/** `design/g3/20-contract.md`, "game-service (TypeScript)". A principal id is issuer plus subject. */
export interface OwnerKey {
  readonly issuer: string;
  readonly subject: string;
}

export interface HandoffSettings {
  readonly issuer: string;
  readonly audience: string;
  /** By key id. Several are accepted at once, which is the whole of key rotation in G3. */
  readonly keys: ReadonlyMap<string, KeyObject>;
  readonly clockToleranceSeconds: number;
  /** `exp − iat` above this is `lifetime_exceeded`. */
  readonly maxLifetimeSeconds: number;
}

/** Which trust set verified the signature. Never read from a claim. */
export type Authority = "member" | "authoring";

export interface Principal {
  readonly owner: OwnerKey;
  readonly authority: Authority;
}

export interface IncomingRequestLine {
  readonly method: string;
  /** Exactly as received. */
  readonly pathAndQuery: string;
  /** The `SubZeroDev-Principal-Assertion` value. */
  readonly assertion: string | undefined;
}

export type HandoffRefusal =
  | "missing"
  | "malformed"
  | "unknown_key"
  | "bad_signature"
  | "wrong_algorithm"
  | "wrong_issuer"
  | "wrong_audience"
  | "expired"
  | "not_yet_valid"
  | "lifetime_exceeded"
  | "request_mismatch"
  | "unsupported_kind"
  | "empty_owner"
  | "wrong_tenant";

// ---------------------------------------------------------------------------- request context

export interface RequestContext {
  readonly operation: OperationId;
  readonly wireVersion: WireVersion;
  readonly inboundTraceParent: string | null;
  readonly correlation: CorrelationId;
}

// ---------------------------------------------------------------------------- dispatch

export type DispatchOutcome =
  | { readonly kind: "result"; readonly value: JsonValue }
  | { readonly kind: "error"; readonly code: EngineErrorCode }
  /** G4: a host refusal the start gate answered, outside the engine's error mapping (invariant 162). */
  | { readonly kind: "refused"; readonly refusal: HostRefusal };

export interface Dispatcher {
  /** `idempotencyKey` reaches only `create-session`'s start gate, and only the HTTP surface passes
   *  one (G4 invariant 152). */
  invoke(operation: OperationId, args: ValidatedArguments, idempotencyKey?: string): Promise<DispatchOutcome>;
}

// ---------------------------------------------------------------------------- serialization handle

export interface StoredBlob {
  readonly id: string;
  readonly blob: string;
}

export interface StoreSerializationSnapshot {
  readonly sessions: readonly StoredBlob[];
  readonly saves: readonly StoredBlob[];
}

export interface StoreSerializationHandle {
  snapshot(): Promise<StoreSerializationSnapshot>;
}

// A type alias (not an interface) so it picks up TypeScript's implicit index signature and is
// structurally assignable to `JsonValue` with no cast at the one call site that encodes it.
export type DeterminismDump = {
  readonly sessions: Readonly<Record<string, string>>;
  readonly saves: Readonly<Record<string, string>>;
};

// ---------------------------------------------------------------------------- store: identifiers and constrained values

/**
 * `20-contract.md`, "Workload — the store's own identifiers and constrained values". Not exported
 * by the contract package (same footing as `ValidatedArguments` above) — declared here beside
 * their only owner, Store.
 */
export type TenantId = string & { readonly __brand: "TenantId" };
export type EngineInstant = string & { readonly __brand: "EngineInstant" };
export type DatabaseInstant = Date & { readonly __brand: "DatabaseInstant" };
export type SessionRowVersion = bigint & { readonly __brand: "SessionRowVersion" };
export type SchemaName = string & { readonly __brand: "SchemaName" };

/**
 * The engine's own `"player" | "ai"` union (`core/projection/types.ts`), not re-exported from the
 * package's public entry point at `0.8.0` — derived by indexed access from `StoredSessionRecord`,
 * which is exported, so this stays a binding to the engine's type rather than a re-declared copy.
 */
export type ProjectionAudience = StoredSessionRecord["audience"];

// ---------------------------------------------------------------------------- store: durable rows

/**
 * `20-contract.md`, "Workload — the durable rows". Every row type here is Store's own internal
 * shape; none crosses the port — the adapter maps a row to a `StoredSessionRecord` or
 * `StoredSaveRecord`, which carry engine-owned members only (invariant 48).
 */
export interface SessionRow {
  readonly tenantId: TenantId;
  readonly sessionId: string;
  readonly blob: string;
  readonly audience: ProjectionAudience;
  readonly attemptCounter: number;
  readonly replayCompatible: boolean;
  readonly engineCreatedAt: EngineInstant;
  readonly engineUpdatedAt: EngineInstant;
  readonly profileId: string | null;
  readonly version: SessionRowVersion;
  /** The engine's own compare-and-swap field (`StoredSessionRecord.revision`, engine `0.12.0`),
   *  stored beside `version` rather than replacing it: `version` is this store's guard, `revision`
   *  is the engine's, and a write must satisfy both. */
  readonly revision: number;
  /** `null` is *absent*, not `{}` — the engine distinguishes an unknown initialization from a
   *  known-empty one. */
  readonly initialization: SessionInitialization | null;
  readonly engineVersion: SemanticVersion;
  readonly rowCreatedAt: DatabaseInstant;
  readonly rowUpdatedAt: DatabaseInstant;
  readonly expiresAt: DatabaseInstant;
}

export interface SaveRow {
  readonly tenantId: TenantId;
  readonly saveId: string;
  readonly campaignId: string;
  readonly blob: string;
  readonly savedAt: EngineInstant;
  readonly savedAtSeq: number;
  readonly audience: ProjectionAudience;
  readonly profileId: string | null;
  readonly initialization: SessionInitialization | null;
  readonly engineVersion: SemanticVersion;
  readonly rowCreatedAt: DatabaseInstant;
  readonly expiresAt: DatabaseInstant;
}

export interface ProfileRow {
  readonly tenantId: TenantId;
  readonly profileId: string;
  readonly formatVersion: number;
  readonly rowCreatedAt: DatabaseInstant;
  readonly rowUpdatedAt: DatabaseInstant;
}

export interface ProfileAchievementRow {
  readonly tenantId: TenantId;
  readonly profileId: string;
  readonly campaignId: string;
  readonly achievementId: string;
  readonly rowCreatedAt: DatabaseInstant;
}

/** `profile_terminal`'s own row — the cross-session half of campaign progress (04 §7.1, §7.3),
 *  stored the same way `profile_achievement` is and for the same reason: the store's own mirror
 *  of `PlayerProfile.terminals`, never crossed with the achievement rows in one query (join
 *  explosion — see `store.ts`'s `profiles.load`). */
export interface ProfileTerminalRow {
  readonly tenantId: TenantId;
  readonly profileId: string;
  readonly campaignId: string;
  readonly terminalId: string;
  readonly rowCreatedAt: DatabaseInstant;
}

/** `profile_kind_data`'s own row — `PlayerProfile.kindData` (engine `0.12.0`, profile
 *  `formatVersion: 3`), one row per `(profile, kindId)`. `data` is the record's opaque `data` as
 *  JSON text: a record for a kind this build does not register round-trips uninterpreted. */
export interface ProfileKindDataRow {
  readonly tenantId: TenantId;
  readonly profileId: string;
  readonly kindId: string;
  readonly dataVersion: number;
  readonly data: string;
  readonly rowCreatedAt: DatabaseInstant;
  readonly rowUpdatedAt: DatabaseInstant;
}

// ---------------------------------------------------------------------------- store: the guarded write and lifecycle

export type GuardedWriteOutcome = "applied" | "conflict" | "expired";

export type LifecycleState = "live" | "expired" | "absent";

/** The probe one request sees: already bound to that request's owner by `ownershipDecorator`, so
 *  Dispatch classifies without ever holding a principal (invariant 111). */
export interface LifecycleProbe {
  session(sessionId: string): Promise<Outcome<LifecycleState, StoreError>>;
  save(saveId: string): Promise<Outcome<LifecycleState, StoreError>>;
}

/** `design/g3/20-contract.md`, "game-service (TypeScript)". Process-lived (G2 invariant 69); a row of
 *  another owner answers `absent`, exactly as an unknown id does (invariant 115). */
export interface OwnedLifecycleProbe {
  session(owner: OwnerKey, sessionId: string): Promise<Outcome<LifecycleState, StoreError>>;
  save(owner: OwnerKey, saveId: string): Promise<Outcome<LifecycleState, StoreError>>;
}

/** `design/g3/20-contract.md`, "Account surface". One entry per live save, and nothing else of it: no
 *  blob, no scene and no engine field (invariant 118, *no hosted endpoint returns engine state*). */
export interface AccountSaveEntry {
  readonly saveId: string;
  readonly campaignId: string;
  readonly profileId: string | null;
  readonly savedAtSeq: number;
  /** `row_created_at`, ISO 8601. */
  readonly savedAt: string;
  /** ISO 8601. */
  readonly expiresAt: string;
}

/** `design/g3/20-contract.md`, "game-service (TypeScript)". Bound to one owner. Not a port the engine
 *  sees: it reaches the account surface alone (invariant 118). */
export interface AccountStore {
  /** Every live save the owner holds, across every profile. */
  listSaves(): Promise<Outcome<readonly AccountSaveEntry[], StoreError>>;
  /** Every row the owner holds, in one transaction (invariant 120): all of it or none of it. */
  deleteAll(): Promise<Outcome<void, StoreError>>;
}

/** `design/g3/20-contract.md`, "game-service (TypeScript)". Every member takes the owner, and nothing
 *  that reaches a record or a blob carries it (invariant 113). */
export interface OwnerScopedStorage {
  /** G4 amends it (`design/g4/20-contract.md`): with a `guard`, the first write of a new session runs
   *  the quota check and writes the ledger row in the same transaction (invariant 150). */
  persistence(owner: OwnerKey, guard?: StartGuard): SessionPersistence;
  profiles(owner: OwnerKey): ProfileStore;
  readonly lifecycle: OwnedLifecycleProbe;
  account(owner: OwnerKey): AccountStore;
}

/** What one request is composed from: the decorated seam plus the session layer over it. */
export interface RequestPorts {
  readonly persistence: SessionPersistence;
  readonly profiles: ProfileStore;
  readonly lifecycle: LifecycleProbe;
  readonly store: SessionStore;
  /** G4: `create-session` through the start gate, bound to this request's owner. Dispatch calls it
   *  instead of `store.createSession` and never holds the owner itself (invariant 111). */
  readonly start?: (config: JsonValue, idempotencyKey?: string) => Promise<StartOutcome>;
}

// ---------------------------------------------------------------------------- store: the per-request read-version seam

/** One per request, and it dies with the request (`20-contract.md`, "the store provider and the
 *  per-request seam"). `StoreProvider` itself is S4's — Composition's, not Store's. */
export interface ReadVersionMap {
  observed(sessionId: string): SessionRowVersion | undefined;
  record(sessionId: string, version: SessionRowVersion): void;
  advance(sessionId: string, version: SessionRowVersion): void;
}

/**
 * `20-contract.md`, "Workload — the store provider and the per-request seam". One method, and the
 * two configurations differ only in what it returns: the durable configuration constructs a fresh
 * persistence adapter with an empty `ReadVersionMap` and composes a session layer over it on every
 * call; the in-memory configuration returns G1's single long-lived layer every time. A cache that
 * cannot outlive one request is what makes the compare-and-swap the only concurrency mechanism in
 * the system — a caller is never handed a store that lasts.
 *
 * G3: the owner is the verified assertion's, and the only one there is (invariant 111). Every port
 * the result carries is already scoped to it.
 */
export interface StoreProvider {
  forRequest(owner: OwnerKey): RequestPorts;
  /** The account surface's store, bound to the same verified owner and to nothing the engine sees. */
  forAccount(owner: OwnerKey): AccountStore;
}

// ---------------------------------------------------------------------------- store: configuration

export interface StoreConnection {
  readonly connectionString: string;
  readonly poolSize: number;
  readonly connectTimeoutMs: number;
  readonly schema: SchemaName | null;
}

export interface LifecycleBounds {
  readonly sessionIdleTtlSeconds: number;
  readonly saveTtlSeconds: number;
  readonly retentionHorizonSeconds: number;
  readonly sweepIntervalSeconds: number;
  readonly sweepStatementTimeoutMs: number;
}

/** The production defaults — 30 days, 365 days, 30 days — and the one set of bounds every
 *  `DurableStoreConfiguration` in this codebase is built from, proof and test runs included, so
 *  a run is never bound by its own TTLs without also being the values `main.ts`'s durable profile
 *  ships. Comfortably clear of `ASSUMED_FORWARD_TIMEOUT_SECONDS` for the `retentionHorizonSeconds`
 *  check `compose()` performs (`compose.ts`). The retention horizon deliberately does not equal
 *  the save TTL (`design/g2/90-decisions.md`, "The retention horizon default no longer equals the
 *  save TTL") — retention is how long a swept-past row's id
 *  stops being distinguishable from one that never existed, not how long a save is kept. */
export const DEFAULT_LIFECYCLE_BOUNDS: LifecycleBounds = {
  sessionIdleTtlSeconds: 2_592_000,
  saveTtlSeconds: 31_536_000,
  retentionHorizonSeconds: 2_592_000,
  sweepIntervalSeconds: 3600,
  sweepStatementTimeoutMs: 5000,
};

/** The stated, un-tuned pool size and connect timeout every `StoreConnection` this workload
 *  builds uses — the proof harness's own run-scoped schemas (`harness.ts`'s `createRunSchema`),
 *  the fresh-clone migration entry point (`scripts/migrate.ts`), and the durable process entry
 *  point (`main.ts`) alike. One number moved here, once, rather than duplicated at each of those
 *  three module boundaries — `design/g2/90-decisions.md`, "`DEFAULT_STORE_POOL_SIZE`/
 *  `DEFAULT_STORE_CONNECT_TIMEOUT_MS` move from `harness.ts` to `types.ts`": `scripts/migrate.ts`
 *  reaching into the proof harness for these was the dependency direction that contradicted
 *  "nothing depends on a harness". */
export const DEFAULT_STORE_POOL_SIZE = 5;
export const DEFAULT_STORE_CONNECT_TIMEOUT_MS = 5000;

export interface DurableStoreConfiguration {
  readonly connection: StoreConnection;
  readonly bounds: LifecycleBounds;
  readonly readWritePauseMs: number;
  /** G4 invariant 161. Omitted, the lock is enforced with the default wait. */
  readonly instanceLock?: InstanceLockPolicy;
}

/** `enforced` is every operator's process. `waived` exists for the proofs that run two processes
 *  over one store on purpose (G2's two-instance contention, its concurrent migration): no entry
 *  point an operator runs can select it. */
export type InstanceLockPolicy =
  | { readonly kind: "enforced"; readonly waitMs?: number }
  | { readonly kind: "waived" };

/** `20-contract.md`, "Workload — configuration". The discriminated union that makes "the in-memory
 *  configuration reaches no database" a type-level fact — no code path holds an in-memory profile
 *  with a connection string. */
export type StorageProfile =
  | { readonly kind: "in-memory" }
  | { readonly kind: "durable"; readonly store: DurableStoreConfiguration };

/** `GAME_SERVICE_DETERMINISM=replay` plus both companion variables selects the replay profile;
 *  anything else — unset, any other value, or either companion variable missing — is the default
 *  profile. Read the same way by both process entry points this workload has, `main.ts` and
 *  `harness-entrypoint.ts`, for the reason `durableStorageProfileFromEnv` below is: one reader per
 *  profile, not one per entry point. Without it the replay profile S4 delivers would be reachable
 *  only from a programmatic `startWorkload` caller, never from a process an operator starts. */
export function determinismProfileFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): DeterminismProfile {
  if (env["GAME_SERVICE_DETERMINISM"] !== "replay") {
    return { kind: "default" };
  }
  const fixedInstant = env["GAME_SERVICE_FIXED_INSTANT"];
  const dumpPath = env["GAME_SERVICE_DUMP_PATH"];
  if (!fixedInstant || !dumpPath) {
    return { kind: "default" };
  }
  return { kind: "replay", fixedInstant, dumpPath };
}

/** `GAME_SERVICE_STORAGE=durable` plus its companion variables, read the same way by every
 *  process entry point this workload has — `main.ts`'s own process and the proof harness's own
 *  entry point (`harness-entrypoint.ts`) alike — so the env var names and the `StorageProfile`
 *  they build live in one place rather than two independently-maintained copies.
 *  `requireSchema` is the one difference between those two callers: a real operator's durable
 *  process defaults a missing schema to `public`, while the proof harness's own discipline (S8) is
 *  that a schema is never implicit, because the isolation a per-run schema gives every proof
 *  depends on one always being named.
 *
 *  `GAME_SERVICE_READ_WRITE_PAUSE_MS` is the perturbation seam, and it defaults to `0` — including
 *  when it is set to anything that is not a non-negative integer, so a typo cannot arm a
 *  diagnostic. It is readable here rather than only from a programmatic caller because S7's two
 *  instances are now real child processes and the pause is the only thing that tells them apart
 *  (`design/g2/90-decisions.md`, 2026-08-21, "The two-instance proof spawns real processes"); this is
 *  the same shape `GAME_SERVICE_DETERMINISM` already takes, and invariant 87 — the seam is inert at
 *  `0`, and `0` is what every configuration but a perturbed harness's carries — is unchanged by it. */
export function durableStorageProfileFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly requireSchema: boolean },
): Outcome<StorageProfile, { readonly setting: string }> {
  if (env["GAME_SERVICE_STORAGE"] !== "durable") {
    return ok({ kind: "in-memory" });
  }
  const connectionString = env["GAME_SERVICE_DB_CONNECTION_STRING"];
  if (!connectionString) {
    return err({ setting: "GAME_SERVICE_DB_CONNECTION_STRING" });
  }
  const schema = env["GAME_SERVICE_DB_SCHEMA"];
  if (options.requireSchema && !schema) {
    return err({ setting: "GAME_SERVICE_DB_SCHEMA" });
  }
  const pause = Number.parseInt(env["GAME_SERVICE_READ_WRITE_PAUSE_MS"] ?? "", 10);
  let lockWaitMs: number | undefined;
  const rawLockWait = env["GAME_SERVICE_INSTANCE_LOCK_WAIT_MS"];
  if (rawLockWait !== undefined) {
    if (!/^\d+$/.test(rawLockWait.trim())) return err({ setting: "GAME_SERVICE_INSTANCE_LOCK_WAIT_MS" });
    lockWaitMs = Number(rawLockWait.trim());
  }
  return ok({
    kind: "durable",
    store: {
      connection: {
        connectionString,
        poolSize: DEFAULT_STORE_POOL_SIZE,
        connectTimeoutMs: DEFAULT_STORE_CONNECT_TIMEOUT_MS,
        schema: schema ? (schema as unknown as SchemaName) : null,
      },
      bounds: DEFAULT_LIFECYCLE_BOUNDS,
      readWritePauseMs: Number.isInteger(pause) && pause >= 0 ? pause : 0,
      instanceLock: lockWaitMs === undefined ? { kind: "enforced" } : { kind: "enforced", waitMs: lockWaitMs },
    },
  });
}

// ---------------------------------------------------------------------------- store: the sweep

export interface SweepResult {
  readonly sessionsRemoved: number;
  readonly savesRemoved: number;
}

// ---------------------------------------------------------------------------- store & migrations: error types

/**
 * `20-contract.md`, "Store — `StoreError`". The contract states this as a table of variants, not a
 * type declaration — the shape here follows this file's existing discriminated-union idiom (see
 * `CompositionError`, `StartupError`, below), naming each variant's extra field the same way those
 * do ("naming the setting", "naming the migration" become a field carrying that name).
 */
export type StoreError =
  | { readonly code: "Unreachable" }
  | { readonly code: "PoolExhausted" }
  | { readonly code: "IsolationLevelUnsupported"; readonly isolationLevel: string }
  // `statement` is the same shape `RowUndeserializable.column` takes and exists for the same
  // reason — a log line an operator can act on. Optional because only the sweep is required to
  // name it (`10-design.md`, "The sweep fails": the one condition no readiness check and no
  // request can surface, so the log line is the whole of its observability); every serving-path
  // caller answers `storage_failure` at `503` and the statement is implied by the operation.
  | { readonly code: "StatementFailed"; readonly statement?: string }
  | { readonly code: "IdCollision" }
  | { readonly code: "RowUndeserializable"; readonly column: string };

/** `20-contract.md`, "Migrations — `MigrationError`". Same footing as `StoreError` above. */
export type MigrationError =
  | { readonly code: "Unreachable" }
  | { readonly code: "LockTimeout" }
  | { readonly code: "MigrationFailed"; readonly migration: string };

// ---------------------------------------------------------------------------- store: the public surface

/**
 * `20-contract.md`, "Store — workload". `storage.persistence(owner)` is the only per-request member —
 * the pool, the schema, the probe and the serialization handle are all process-lived. Store imports
 * the engine's *type* declarations and never its runtime (invariant 58).
 */
export interface DurableStore {
  readonly storage: OwnerScopedStorage;
  readonly catalogue: CatalogueStore;
  readonly serialization: StoreSerializationHandle;
  check(): Promise<Outcome<void, StoreError>>;
  sweepOnce(): Promise<Outcome<SweepResult, StoreError>>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------- probes and envelope

export type ProbeStatus = "healthy" | "unhealthy";

export interface ProbeResult {
  readonly status: ProbeStatus;
  // Present only while `status` is `"unhealthy"` on the durable branch's readiness probe, naming
  // the condition. Two moments reach it: before the store has ever connected, a lock held past its
  // bound, a failed migration, or a store unreachable or at the wrong isolation level
  // (`design/g2/30-slices.md`, S12.6/S12.7); after it has connected and since degraded, whatever
  // `check()` classified — the pool out of connections, or a statement that failed. A *running*
  // migration is not among them: the listener binds only after the first startup attempt settles,
  // and that attempt runs the migration, so no probe is served while one is in flight
  // (`20-contract.md`, "Workload — readiness").
  readonly detail?: string;
}

export interface ProbeSurface {
  liveness(): ProbeResult;
  /** Asynchronous from G2 on, and that is forced rather than chosen — it evaluates the store on
   *  each probe, so it reports whether the store is usable *now*, not whether it was usable once
   *  (`20-contract.md`, "Workload — readiness"). */
  readiness(): Promise<ProbeResult>;
}

export interface WireErrorBody {
  readonly code: WireErrorCode;
  readonly correlation: CorrelationId;
}

// ---------------------------------------------------------------------------- transport envelope

export type HttpHeaders = ReadonlyMap<string, string>;

export interface WireRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array;
}

export interface WireResponse {
  readonly status: HostStatus;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array;
}

export interface HttpSurface {
  handle(request: WireRequest): Promise<WireResponse>;
}

// ---------------------------------------------------------------------------- MCP surface

export interface McpToolDescriptor {
  readonly name: McpToolName;
  readonly inputSchema: JsonSchemaDocument;
}

export type McpToolOutcome =
  | { readonly kind: "result"; readonly value: CanonicalJson; readonly correlation: CorrelationId }
  | { readonly kind: "error"; readonly error: WireErrorBody }
  | { readonly kind: "refused"; readonly refusal: HostRefusal; readonly correlation: CorrelationId };

export interface McpSurface {
  listTools(): readonly McpToolDescriptor[];
  callTool(name: McpToolName, args: JsonValue, inboundTraceParent: string | null): Promise<McpToolOutcome>;
}

// ---------------------------------------------------------------------------- composition

export interface ComposedWorkload {
  readonly stores: StoreProvider;
  /** The process-lived probe every request's bound probe delegates to (invariant 116). */
  readonly lifecycle: OwnedLifecycleProbe;
  readonly serialization: StoreSerializationHandle;
  /** G4: the activation once boot has restored the catalogue, `undefined` until then. */
  readonly catalogue: ComposedCatalogue;
  readiness(): Promise<ProbeResult>;
  close(): Promise<void>;
}

export interface ComposedCatalogue {
  activation(): Activation | undefined;
  /** G4 S9: the catalogue store, for suspensions and limit overrides; `undefined` while the durable
   *  store is unavailable. */
  store(): CatalogueStore | undefined;
  readonly settings: CatalogueSettings;
}

export interface WorkloadProcess {
  readonly listening: ListenEndpoint;
  readonly probes: ProbeSurface;
  shutdown(): Promise<Outcome<void, ShutdownError>>;
}

// ---------------------------------------------------------------------------- error types

export type ContractLoadError =
  | { readonly code: "MalformedArtifact"; readonly member: string }
  | { readonly code: "UnsupportedContractVersion"; readonly found: string; readonly supported: string }
  | { readonly code: "UnmappedErrorCode"; readonly wireErrorCode: string };

export type CompositionError =
  | { readonly code: "EngineVersionMismatch"; readonly contractEngineVersion: string; readonly resolvedEngineVersion: string }
  | { readonly code: "ContentRegistryInvalid"; readonly campaignId: string }
  | { readonly code: "DumpWriteFailed"; readonly path: string }
  | { readonly code: "StorageConfigurationInvalid"; readonly setting: string }
  /** G4 invariant 145: a held epoch whose digest does not match fails the boot. */
  | { readonly code: "CatalogueIntegrity"; readonly campaignId: string; readonly campaignVersion: string }
  /** The in-memory catalogue's boot could not read its own rows: unreachable today, declared so
   *  the boot's `storage_failure` has a startup answer that is not a guess. */
  | { readonly code: "CatalogueUnavailable" }
  | { readonly code: "CatalogueVisibilityMissing"; readonly packId: string }
  | { readonly code: "CatalogueClassUnknown"; readonly classId: string }
  /** G4 invariant 161: another process held the single-instance lock for the whole bounded wait. */
  | { readonly code: "InstanceLockNotAcquired"; readonly waitedMs: number };

export type SurfaceBuildError =
  | { readonly code: "DuplicateRoute"; readonly first: string; readonly second: string }
  | { readonly code: "DuplicateToolName"; readonly first: string; readonly second: string }
  | { readonly code: "MissingSchema"; readonly operation: string; readonly reference: string }
  | { readonly code: "SchemaCompile"; readonly detail: string };

export type EncodingError =
  | { readonly code: "NonFiniteNumber"; readonly locator: string }
  | { readonly code: "UnsupportedValue"; readonly locator: string };

export type ValidationFailure = { readonly code: "SchemaViolation"; readonly detail: string };

export type StartupError =
  | { readonly code: "ConfigurationInvalid"; readonly setting: string }
  | { readonly code: "ContractLoad"; readonly cause: ContractLoadError }
  | { readonly code: "Composition"; readonly cause: CompositionError }
  | { readonly code: "SurfaceBuild"; readonly cause: SurfaceBuildError }
  | { readonly code: "ListenerBindFailed"; readonly endpoint: ListenEndpoint };

export type ShutdownError = { readonly code: "DumpWriteFailed"; readonly cause: CompositionError };

export type DumpReadError =
  | { readonly code: "DumpAbsent" }
  | { readonly code: "DumpMalformed" };

// ---------------------------------------------------------------------------- proof harness

/**
 * `20-contract.md`'s "Proof harness — fixture, transcript, comparisons" and "test scope" sections.
 * Not exported by the contract package (same footing as `ValidatedArguments` above), so declared
 * here beside the harness that is their only producer and consumer.
 */
export interface ReplayStep {
  readonly operation: OperationId;
  readonly arguments: JsonObject;
}

export interface ReplayFixture {
  readonly campaignId: string;
  readonly seed: string;
  readonly steps: readonly ReplayStep[];
}

export type Transcript = readonly CanonicalJson[];

export interface Divergence {
  readonly locator: string;
  readonly expected: string;
  readonly actual: string;
}

export interface ComparisonResult {
  readonly matched: boolean;
  readonly firstDivergence: Divergence | null;
}

export interface RunResult {
  readonly transcript: Transcript;
  readonly serialization: StoreSerializationSnapshot;
}

export interface HostedTarget {
  readonly baseAddress: string;
  /** The `SubZeroDev-Principal-Assertion` value for one request to this target. `src/` never
   *  mints one (invariant 124): the harness that built the target supplies it. */
  assertionFor(method: string, pathAndQuery: string): string;
  shutdown(): Promise<Outcome<void, ShutdownError>>;
  readDump(): Promise<Outcome<StoreSerializationSnapshot, DumpReadError>>;
}

export type ReplayError =
  | { readonly code: "CoverageIncomplete"; readonly onlyInFixture: readonly string[]; readonly onlyInTable: readonly string[] }
  | { readonly code: "UnknownOperationInFixture"; readonly step: number; readonly operation: string }
  | { readonly code: "StepFailed"; readonly step: number; readonly operation: string; readonly wireErrorCode: string }
  | { readonly code: "TransportFailure"; readonly detail: string }
  | { readonly code: "Composition"; readonly cause: CompositionError }
  | { readonly code: "Shutdown"; readonly cause: ShutdownError }
  | { readonly code: "DumpRead"; readonly cause: DumpReadError };

// ---------------------------------------------------------------------------- proof harness

export interface WorkloadInstance {
  readonly baseAddress: string;
  shutdown(): Promise<Outcome<void, HarnessError>>;
}

export interface TwoInstanceOptions {
  readonly connectionString: string;
  readonly schema: SchemaName;
  readonly readWritePauseMs: readonly [number, number];
  /** The handoff settings each spawned instance reads from its environment. The caller mints
   *  the assertions its own requests carry, with the matching test key (invariant 124). */
  readonly handoffEnvironment: Readonly<Record<string, string>>;
}

export type HarnessError =
  | { readonly code: "SchemaCreateFailed"; readonly detail: string }
  | { readonly code: "SchemaDropFailed"; readonly schema: SchemaName; readonly detail: string }
  | { readonly code: "InstanceSpawnFailed"; readonly instance: 0 | 1; readonly detail: string }
  | { readonly code: "InstanceShutdownFailed"; readonly instance: 0 | 1; readonly detail: string };

/** `20-contract.md`, "Proof harness — the durable replay, the two instances, the conformance
 *  suite". A pristine schema per run, created and dropped by the harness — the counting
 *  `RecordIdSource` mints `counting-session-id-0` on every run, so a second run against a dirty
 *  schema is a primary-key violation in the middle of the replay (S8.6). */
export interface RunSchema {
  readonly name: SchemaName;
  drop(): Promise<Outcome<void, HarnessError>>;
}

// ---------------------------------------------------------------------------- proof harness: port conformance

/**
 * `20-contract.md`, "Proof harness — `ConformanceTarget`, `runPortConformance`" (S9). One
 * assertion set (`runPortConformance`, `src/conformance.ts`) run against two of these — the
 * workload's own map-backed `persistence` paired with the engine's `createInMemoryProfileStore`,
 * and the durable store's own `persistence`/`profiles` — is what makes this a conformance suite
 * rather than a second copy of Store's own unit tests.
 *
 * The two seed methods exist because the two targets reach the same two degraded outcomes by
 * different mechanisms (a malformed raw entry against the in-memory profile store, a row with an
 * unrecognised `format_version` against the durable one) — `seedProfileWriteFailure` must break
 * the profile write and only the profile write (S9.4's committed-session-survives assertion
 * depends on that).
 *
 * G3 amends it (`design/g3/20-contract.md`, "Port conformance under two owners", invariant 122): the
 * target is owner-scoped storage, so the suite can run every assertion under each of two owners, and
 * both seed methods name the owner whose row they seed.
 */
export interface ConformanceTarget {
  readonly label: "in-memory" | "durable";
  readonly storage: OwnerScopedStorage;
  seedCorruptProfile(owner: OwnerKey, profileId: string): Promise<void>;
  seedProfileWriteFailure(owner: OwnerKey, profileId: string): Promise<void>;
  /** G4 (S1.12): the ledger rows `owner` holds, so the guarded write's suite can count them. */
  ledgerCount(owner: OwnerKey): Promise<number>;
  /** G4 (S1.12): sets `owner`'s monthly start limit, as an owner override would. */
  seedSessionLimit(owner: OwnerKey, sessionsPerMonth: number): Promise<void>;
}

/**
 * `20-contract.md`, "The harness — `HarnessError`, `ConformanceError`". Same footing as
 * `HarnessError` above — the contract states this as a table of variants, not a type
 * declaration, so field names follow this file's existing discriminated-union idiom.
 */
export type ConformanceError =
  | { readonly code: "MethodDiverged"; readonly method: string; readonly target: string; readonly detail: string }
  | { readonly code: "SeamUnavailable"; readonly method: string }
  | { readonly code: "CallerPropertyViolated"; readonly method: string; readonly observed: string };

// ---------------------------------------------------------------------------- G4: catalogue, publishing and metering

/**
 * `design/g4/20-contract.md`, "Catalogue, activation and the start gate (TypeScript)". Slices add the
 * members they deliver: S1 declares the publish path, boot and the start gate; take-down, pause,
 * overrides, suspension, reports and the import arrive with the slices that build them.
 */

/** The statuses the host answers beyond the contract package's own `HttpStatus` (G4's error table). */
export type HostStatus = HttpStatus | 201 | 403 | 410 | 413 | 422;

/** A refusal the host answers on the game surface in the two-member `{code, correlation}` envelope,
 *  as `assertion_refused` is (invariant 162). */
export interface HostRefusal {
  readonly code:
    | "session_limit_reached"
    | "quota_unavailable"
    | "content_paused"
    | "campaign_withdrawn"
    | "idempotency_key_malformed"
    | "idempotency_key_reused";
  readonly status: HostStatus;
  /** Whole seconds; written as `Retry-After`. */
  readonly retryAfterSeconds?: number;
}

/** What the start gate answers: the engine's own return value, or a host refusal. A throw that is
 *  not a refusal (a `SessionStoreError`) propagates to Dispatch's classification unchanged. */
export type StartOutcome =
  | { readonly kind: "started"; readonly value: unknown }
  | { readonly kind: "refused"; readonly refusal: HostRefusal };

/** `startGate`'s product. `open` composes a session layer over the persistence the gate hands it. */
export interface CreateSessionGate {
  /** `idempotencyKey` is the HTTP request's `Idempotency-Key` header as it arrived, unvalidated;
   *  MCP never passes one (invariant 152, "Game surface"). */
  createSession(
    owner: OwnerKey,
    config: JsonValue,
    open: (persistence: SessionPersistence) => SessionStore,
    idempotencyKey?: string,
  ): Promise<StartOutcome>;
}

export type LimitKind = "packs_live" | "sessions_per_month";

export interface Limits {
  readonly packsLive: number;
  readonly sessionsPerMonth: number;
}

export interface LimitOverride {
  readonly packsLive: number | null;
  readonly sessionsPerMonth: number | null;
}

export type StartRefusal =
  | { readonly kind: "limit_reached"; readonly limit: number; readonly resetsAt: Date }
  | { readonly kind: "duplicate"; readonly sessionId: string; readonly campaignId: string }
  | { readonly kind: "quota_unavailable" };

/** Passed to `persistence(owner, guard)`. The adapter records why it refused on `refusal` and
 *  throws; the gate answers from it, never from the thrown message (decision log, "The quota check
 *  runs in the session adapter's first write"). */
export interface StartGuard {
  readonly owner: OwnerKey;
  readonly campaignId: string;
  readonly idempotencyKey: string | undefined;
  refusal: StartRefusal | undefined;
}

export interface LedgerEntry {
  readonly sessionId: string;
  readonly campaignId: string;
  /** `YYYY-MM-01`, the database's UTC month (invariant 153). */
  readonly month: string;
  readonly startedAt: Date;
}

// The persisted rows, as `CatalogueStore` reads them back (`design/g4/20-contract.md`, "Persisted schemas").

export interface PackRow {
  readonly packId: string;
  readonly owner: OwnerKey;
  readonly takenDownSeq: number | null;
  readonly takenDownAt: Date | null;
}

export interface PackVersionRow {
  readonly packId: string;
  readonly version: string;
  readonly changeSeq: number;
  readonly digest: string;
  readonly body: JsonValue;
  readonly source: "upload" | "import";
  readonly publishedAt: Date;
  /** What the original publish answered; absent for a version published before it was recorded. */
  readonly receipt?: StoredPublishReceipt;
}

/** The part of a publish receipt the commit cannot derive again (invariant 197). */
export type StoredPublishReceipt = Pick<PublishReceipt, "live" | "campaigns">;

export interface EpochRow {
  readonly campaignId: string;
  readonly campaignVersion: string;
  readonly digest: string;
  /** The engine's `StoredEpoch`, as JSON. */
  readonly stored: JsonValue;
  readonly resolutionId: string;
  /** The ordered pack refs the epoch was built from (`[]` for the built-in provider). */
  readonly packs: readonly PackRef[];
  readonly changeSeq: number;
}

export interface PointerRow {
  readonly campaignId: string;
  readonly state: "live" | "withdrawn";
  readonly campaignVersion: string | null;
  readonly changeSeq: number;
}

export interface CatalogueRows {
  readonly packs: readonly PackRow[];
  readonly versions: readonly PackVersionRow[];
  /** In `changeSeq` order. */
  readonly epochs: readonly EpochRow[];
  readonly pointers: readonly PointerRow[];
}

export interface NewEpoch {
  readonly campaignId: string;
  readonly campaignVersion: string;
  readonly digest: string;
  readonly stored: JsonValue;
  readonly resolutionId: string;
  readonly packs: readonly PackRef[];
}

export interface NewPointer {
  readonly campaignId: string;
  readonly state: "live" | "withdrawn";
  readonly campaignVersion: string | null;
}

/** One catalogue change: everything it writes commits in one transaction under one sequence
 *  number (invariants 136, 139). */
export type CatalogueChange = PublishChange | TakeDownChange | VisibilityChange | PinChange;

/** G5 S7: the pack's one pin row, or its removal (`version: null`), with what it does to pointers. */
export interface PinChange extends ClassPointerChanges {
  readonly kind: "pin" | "unpin";
  readonly actor: OwnerKey;
  readonly packId: string;
  readonly version: string | null;
  readonly epochs: readonly NewEpoch[];
  readonly pointers: readonly NewPointer[];
}

export interface PinReceipt {
  readonly packId: string;
  /** `null` after an unpin. */
  readonly version: string | null;
  readonly changeSeq: number;
  readonly live: boolean;
}

/** G5 S5: a pack's visibility and audience rows, with what the change does to the pointers. */
export interface VisibilityChange extends ClassPointerChanges {
  readonly kind: "visibility";
  readonly actor: OwnerKey;
  readonly packId: string;
  readonly visibility: Visibility;
  readonly epochs: readonly NewEpoch[];
  readonly pointers: readonly NewPointer[];
}

/** `withdrawnFor` names only campaigns the publisher was entitled to know (invariant 197). */
export interface VisibilityReceipt {
  readonly packId: string;
  readonly changeSeq: number;
  readonly live: boolean;
  readonly withdrawnFor: readonly string[];
}

export interface PublishChange extends ClassPointerChanges {
  /** A new pack's visibility, `public` when omitted; ignored for a pack already stored. */
  readonly visibility?: Visibility;
  readonly receipt?: StoredPublishReceipt;
  readonly kind: "publish";
  readonly actor: OwnerKey;
  readonly packId: string;
  readonly version: string;
  readonly digest: string;
  readonly body: JsonValue;
  readonly source: "upload" | "import";
  /** Epochs not already held, in the order they are restored. */
  readonly epochs: readonly NewEpoch[];
  readonly pointers: readonly NewPointer[];
}

/** G4 S8: the pack is marked taken down, and the touched campaigns' new epochs and pointers are
 *  written, under one change sequence (invariants 136, 144). A pack already taken down, or not the
 *  actor's to take down, is the activation's to refuse before this is built. */
export interface TakeDownChange extends ClassPointerChanges {
  readonly kind: "take_down";
  readonly actor: OwnerKey;
  readonly packId: string;
  readonly epochs: readonly NewEpoch[];
  readonly pointers: readonly NewPointer[];
}

export interface CommittedChange {
  readonly changeSeq: number;
  readonly committedAt: Date;
}

/** `refused`: the transaction rolled back. `outcome_unknown`: the commit's result was lost. */
export type CommitFailure =
  | { readonly kind: "refused"; readonly error: StoreError }
  | { readonly kind: "outcome_unknown" };

/** S1's, S4's and S5's members; S8 adds the `take_down` change to `commit`, S9 `setOverride`, `suspended` and `setSuspended`,
 *  S10 `addReport` and `listReports`. Later slices add `importRecord` and `writeImportRecord`. */
export interface CatalogueStore {
  loadAll(): Promise<Outcome<CatalogueRows, StoreError>>;
  commit(change: CatalogueChange): Promise<Outcome<CommittedChange, CommitFailure>>;
  /** The publisher's packs that are not taken down (invariant 149): what its live-pack limit counts. */
  liveCount(publisher: OwnerKey): Promise<Outcome<number, StoreError>>;
  /** The defaults with the account's override applied, member by member. */
  limits(account: OwnerKey): Promise<Outcome<Limits, StoreError>>;
  /** The account's ledger rows in the current UTC month, by the start gate's rule (invariant 186). */
  startsThisMonth(account: OwnerKey): Promise<Outcome<number, StoreError>>;
  /** Writes a version's label under its own change sequence number, which it answers. It takes no
   *  lane: a label changes no resolution (invariant 173). */
  setLabel(label: VersionLabel, actor: OwnerKey): Promise<Outcome<number, StoreError>>;
  /** The owner's ledger entry under `idempotencyKey`, if a fresh start has taken it (invariant 152). */
  findStart(owner: OwnerKey, idempotencyKey: string): Promise<Outcome<LedgerEntry | undefined, StoreError>>;
  /** Writes the account's override; both members `null` deletes it, so the defaults apply (S9.3). */
  setOverride(account: OwnerKey, override: LimitOverride): Promise<Outcome<void, StoreError>>;
  /** Whether the account may not publish (invariant 156): play, live packs and versions are untouched. */
  suspended(account: OwnerKey): Promise<Outcome<boolean, StoreError>>;
  setSuspended(account: OwnerKey, suspended: boolean): Promise<Outcome<void, StoreError>>;
  /** Records the report, or answers the reporter's first report on the same pack and version
   *  (invariant 159): a repeat keeps the first entry's id, text and time. */
  addReport(report: NewReport): Promise<Outcome<ReportEntry, StoreError>>;
  /** Every report, oldest first; reports in the same instant in report-id order. */
  listReports(): Promise<Outcome<readonly ReportEntry[], StoreError>>;
  /** G4 S11: the source's import record, if an import has run against it. */
  importRecord(source: string): Promise<Outcome<ImportRecord | undefined, StoreError>>;
  /** Replaces the source's import record (one row per source). */
  writeImportRecord(record: ImportRecord): Promise<Outcome<void, StoreError>>;
  /** G5: every pack's audience, the pins, the labels and the class pointers. */
  loadVisibility(): Promise<Outcome<VisibilityRows, StoreError>>;
  /** The account's one code, issued on the first call and the same ever after (invariant 196). */
  getOrCreateSharingCode(account: OwnerKey): Promise<Outcome<SharingCode, StoreError>>;
  /** The accounts in input order; `undefined` when any code was never issued in this tenant. */
  resolveSharingCodes(codes: readonly SharingCode[]): Promise<Outcome<readonly OwnerKey[] | undefined, StoreError>>;
  /** Internal only: each account's code in input order, `undefined` where none was issued. */
  sharingCodesFor(accounts: readonly OwnerKey[]): Promise<Outcome<readonly (SharingCode | undefined)[], StoreError>>;
}

/** One live pack version as the resolver reads it. */
export interface LivePackVersion {
  readonly packId: string;
  readonly version: string;
  readonly publishSeq: number;
  readonly pack: ContentPack;
  readonly owner: OwnerKey;
}

export interface CampaignResolution {
  readonly campaignId: string;
  /** The ordered packs the campaign is built from; empty when the built-in provides it. */
  readonly packs: readonly PackRef[];
  readonly provider: PackRef | "built-in";
}

export type CampaignStatus =
  | { readonly state: "live"; readonly campaignVersion: string }
  | { readonly state: "withdrawn" }
  | { readonly state: "paused" };

export interface CatalogueSnapshot {
  readonly generation: number;
  status(campaignId: string): CampaignStatus | undefined;
  readonly registry: import("@the-running-dev/game-engine").ContentRegistry;
  /** G5: the same answers for one viewer. `status` and `registry` stay the base class's. */
  statusFor(viewer: OwnerKey, campaignId: string): ViewerStatus | undefined;
  /** Every campaign live for the viewer. */
  startableRegistry(viewer: OwnerKey): import("@the-running-dev/game-engine").ContentRegistry;
  /** What `list-campaigns` shows the viewer (invariant 182). */
  listedRegistry(viewer: OwnerKey): import("@the-running-dev/game-engine").ContentRegistry;
  /** Undefined is the base class. */
  classOf(viewer: OwnerKey): ClassId | undefined;
  /** The version the viewer's channel offers: undefined when no pointer names one, and for a paused
   *  or withdrawn campaign (invariant 179). */
  pointedFor(viewer: OwnerKey, campaignId: string): string | undefined;
}

/** A viewer class's id (invariant 169). */
export type ClassId = string;

export type ViewerStatus = CampaignStatus;

export type Visibility =
  | { readonly kind: "public" }
  | { readonly kind: "unlisted" }
  | { readonly kind: "private" }
  | { readonly kind: "shared"; readonly named: readonly OwnerKey[] };

/** `share_` + 32 lowercase hex: an address a member hands out, never a credential. */
export type SharingCode = string;

export interface SharingCodeBody {
  readonly sharingCode: SharingCode;
}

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

/** `OwnPackEntry` before the account surface renders its audience as sharing codes. */
export interface OwnPackRecord {
  readonly packId: string;
  readonly visibility: Visibility;
  readonly currentVersion: string;
  readonly pinnedVersion: string | null;
  readonly takenDownAt: string | null;
  readonly versions: readonly {
    readonly version: string;
    readonly publishSeq: number;
    readonly deprecated: boolean;
    readonly note: string | null;
  }[];
}

/** One row of the packs listing. It names no account (invariant 183). */
export interface PackListing {
  readonly packId: string;
  readonly title: string;
  readonly currentVersion: string;
  readonly pinned: boolean;
  readonly deprecated: boolean;
  readonly visibility: "public" | "private" | "shared";
}

export interface CampaignListing {
  readonly campaignId: string;
  readonly title: string;
}

export interface Catalogue {
  campaigns(viewer: OwnerKey, query?: string): readonly CampaignListing[];
  packs(viewer: OwnerKey, query?: string): readonly PackListing[];
}

export interface VersionLabel {
  readonly packId: string;
  readonly version: string;
  readonly deprecated: boolean;
  readonly note: string | null;
}

export interface ClassPointer {
  readonly classId: ClassId;
  readonly campaignId: string;
  readonly state: "live" | "withdrawn";
  readonly campaignVersion: string | null;
  readonly changeSeq: number;
}

/** A class pointer a change writes; its sequence is the change's. */
export type NewClassPointer = Omit<ClassPointer, "changeSeq">;

/** What a change does to the class pointers, so that one exists exactly where a class differs from
 *  the base (invariant 174). */
export interface ClassPointerChanges {
  readonly classPointers?: readonly NewClassPointer[];
  readonly classPointerDeletes?: readonly { readonly classId: ClassId; readonly campaignId: string }[];
}

/** The visibility a member names: sharing codes, never account pairs (invariant 197). */
export type MemberVisibility =
  | { readonly kind: "public" }
  | { readonly kind: "unlisted" }
  | { readonly kind: "private" }
  | { readonly kind: "shared"; readonly recipientCodes: readonly SharingCode[] };

export interface VisibilityRows {
  readonly audiences: readonly PackAudience[];
  readonly pins: readonly PackPin[];
  readonly labels: readonly VersionLabel[];
  readonly classPointers: readonly ClassPointer[];
}

export interface ViewerClasses {
  classOf(viewer: OwnerKey): ClassId | undefined;
  readonly classes: ReadonlySet<ClassId>;
  members(id: ClassId): readonly OwnerKey[];
}

/** One pack as the owner's listing shows it (`20-contract.md`, "Owner routes"): its first
 *  publisher, its latest version, and when it was taken down, if it was. */
export interface OwnerPackEntry {
  readonly packId: string;
  readonly publisher: OwnerKey;
  readonly currentVersion: string;
  readonly publishSeq: number;
  readonly source: "upload" | "import";
  /** ISO 8601. */
  readonly takenDownAt: string | null;
  readonly visibility: Visibility;
  readonly pinnedVersion: string | null;
}

/** One campaign as the owner's listing shows it. `resolutionId` is `null` for the built-in at its
 *  initial version and for a withdrawn campaign: neither is served from a stored epoch. */
export interface OwnerCampaignEntry {
  readonly campaignId: string;
  readonly status: CampaignStatus;
  readonly resolutionId: string | null;
}

export interface OwnerListing {
  readonly packs: readonly OwnerPackEntry[];
  readonly campaigns: readonly OwnerCampaignEntry[];
}

/** A member's report as the route builds it: the id and time are the caller's, so a repeat is told
 *  apart by the id the store answers with. */
export interface NewReport {
  readonly reportId: string;
  readonly packId: string;
  readonly version: string | null;
  readonly reporter: OwnerKey;
  readonly text: string;
  readonly reportedAt: Date;
}

/** One report, as `GET /account/owner/reports` lists it (`20-contract.md`). */
export interface ReportEntry {
  readonly reportId: string;
  readonly packId: string;
  readonly version: string | null;
  readonly reporter: OwnerKey;
  readonly text: string;
  /** ISO 8601. */
  readonly reportedAt: string;
}

export interface PackSubmission {
  readonly publisher: OwnerKey;
  readonly pack: ContentPack;
  /** The pack's wire form, persisted as the version row's body. */
  readonly body: JsonValue;
  readonly source: "upload" | "import";
}

/** `design/ai-authoring/10-design.md`, "Committed is not the same as live". */
export type PublicationState =
  | "not_committed"
  | "live"
  | "held"
  | "activation_pending"
  | "superseded"
  | "taken_down"
  | "unknown";

export interface PublishReceipt {
  readonly packId: string;
  readonly version: string;
  readonly publishSeq: number;
  readonly live: boolean;
  readonly replayed: boolean;
  readonly campaigns: readonly string[];
}

/** G4 S8 (`20-contract.md`, "Owner routes"). `fellBack` names the touched campaigns the take-down
 *  moved to an earlier provider or the built-in; `withdrawn`, those it left with neither. */
export interface TakeDownReceipt {
  readonly packId: string;
  readonly changeSeq: number;
  readonly live: boolean;
  readonly fellBack: readonly string[];
  readonly withdrawn: readonly string[];
}

export type CatalogueRefusal =
  /** Engine-invalid for classes the publisher is not in: a count and nothing else (invariant 176). */
  | { readonly code: "resolution_invalid"; readonly errors: readonly import("@the-running-dev/game-engine").ValidationError[]; readonly hiddenCount: number }
  /** A narrowing that would leave an excluded member's resolution invalid (invariant 177). */
  | {
      readonly code: "visibility_conflict";
      readonly affected: readonly (OwnerKey | "every_other_member")[];
      readonly errors: readonly import("@the-running-dev/game-engine").ValidationError[];
      readonly hiddenCount: number;
    }
  | { readonly code: "unknown_version" }
  /** Authoring publishes only: the account may not publish, the pack already has a version, or a
   *  campaign id is one the publisher already sees. */
  | { readonly code: "publishing_suspended" | "version_conflict" | "campaign_id_taken" }
  /** An authored revision only: the pack is no longer as its author was shown it, holds content
   *  authoring cannot write, or the revision removes a campaign or adds one others would see. */
  | { readonly code: "state_changed" | "unsupported_pack" | "campaign_removed" | "campaign_added" }
  /** A supplied visibility that differs from the stored pack's: changing it is its own route. */
  | { readonly code: "visibility_malformed" }
  | { readonly code: "pack_invalid"; readonly errors: readonly ValidationError[] }
  | { readonly code: "dependency_unavailable"; readonly missing: readonly PackRef[] }
  | { readonly code: "version_exists" | "pack_id_taken" | "pack_taken_down" | "unknown_pack" }
  | { readonly code: "pack_limit_reached"; readonly limit: number }
  | { readonly code: "storage_failure" | "outcome_unknown" };

/** S1's members, S7's `ownerListing` and S8's `takeDown`, plus `archive` — the live archive the engine is composed over, which the contract
 *  leaves implicit (`design/g4/90-decisions.md`, "Activation exposes its live archive"). */
/** What a revision's author was shown: the latest publish sequence, a token of the visibility and
 *  the pin. */
export interface RevisionExpectation {
  readonly revision: number;
  readonly audience: string;
  readonly pinnedVersion: string | null;
}

/** One of the publisher's own packs as authoring reads it, its versions in publish order. */
export interface AuthoredPack {
  readonly packId: string;
  readonly visibility: Visibility;
  readonly pinnedVersion: string | null;
  readonly takenDown: boolean;
  readonly versions: readonly { readonly version: string; readonly publishSeq: number; readonly body: JsonValue }[];
}

export interface Activation {
  snapshot(): CatalogueSnapshot;
  /** The current version of every live pack the viewer is eligible for, unlisted ones included
   *  (invariant 167): what the packs listing reads. */
  eligibleLive(viewer: OwnerKey): readonly LivePackVersion[];
  /** Whether the viewer may report `packId` (invariant 187). A taken-down pack stays reportable by
   *  its audience, as under G4. */
  eligibleToReport(packId: string, viewer: OwnerKey): boolean;
  readonly channel: import("@the-running-dev/game-engine").ContentChannel;
  /** G5: the channel of one request, closed over its snapshot and viewer (invariant 179). */
  channelFor(snapshot: CatalogueSnapshot, viewer: OwnerKey): import("@the-running-dev/game-engine").ContentChannel;
  readonly archive: import("@the-running-dev/game-engine").ResolutionArchive;
  publish(submission: PackSubmission & { readonly visibility?: Visibility }): Promise<Outcome<PublishReceipt, CatalogueRefusal>>;
  /** AI authoring: publishes a new private pack, refusing a suspended account, an existing pack and
   *  a campaign id the publisher sees, all in the lane. A replay answers the first receipt.
   *  With `expected` it revises the publisher's own pack instead, keeping its visibility and pin. */
  publishAuthored(submission: PackSubmission, expected?: RevisionExpectation): Promise<Outcome<PublishReceipt, CatalogueRefusal>>;
  /** The publisher's own packs with their stored bodies, read in the lane. */
  authoredPacks(publisher: OwnerKey): Promise<Outcome<readonly AuthoredPack[], StoreError>>;
  /** The first receipt of this exact content, if the publisher already committed it. */
  replayOf(publisher: OwnerKey, packId: string, version: string, digest: string): PublishReceipt | undefined;
  /** What became of one publication, from what is stored and what the snapshot serves. */
  publicationState(publisher: OwnerKey, packId: string, version: string, digest: string): Promise<PublicationState>;
  setVisibility(packId: string, publisher: OwnerKey, visibility: Visibility): Promise<Outcome<VisibilityReceipt, CatalogueRefusal>>;
  pin(packId: string, publisher: OwnerKey, version: string): Promise<Outcome<PinReceipt, CatalogueRefusal>>;
  unpin(packId: string, publisher: OwnerKey): Promise<Outcome<PinReceipt, CatalogueRefusal>>;
  /** Restores every stored epoch the archive lacks and rebuilds from the pointer rows, in the lane.
   *  A success clears every pause (invariant 142). */
  reload(): Promise<Outcome<void, StoreError>>;
  /** G4 S7: every pack and every campaign, for `GET /account/owner/packs`. Packs are read from the
   *  store; each campaign's status is the snapshot's, so the listing shows what is served. */
  ownerListing(): Promise<Outcome<OwnerListing, StoreError>>;
  /** G5 S9: the publisher's own packs, taken-down ones included, in pack id order. */
  ownListing(publisher: OwnerKey): Promise<Outcome<readonly OwnPackRecord[], StoreError>>;
  /** G4 S8: takes `packId` down, in the lane. A repeat answers the first receipt; a pack id with no
   *  pack row — a built-in campaign's included — is `unknown_pack`. */
  takeDown(packId: string, actor: OwnerKey): Promise<Outcome<TakeDownReceipt, CatalogueRefusal>>;
  /** G4 S10: whether `packId` has a pack row — taken down or not — and, when `version` is given,
   *  that version. A report naming anything else is `unknown_pack`. */
  knows(packId: string, version: string | null): boolean;
  /** Stops a scheduled reload; composition's `close()` calls it. */
  close(): void;
  /** The single-instance lock was lost: every campaign is paused, and no change is taken, until
   *  `resume()` (invariant 161). */
  suspend(): void;
  /** The lock is held again: reloads in the lane, and a success makes every campaign live again. A
   *  failed reload keeps the pauses and retries with the reload backoff. */
  resume(): Promise<Outcome<void, StoreError>>;
}

export type BootFailure =
  | { readonly kind: "integrity_failure"; readonly campaignId: string; readonly campaignVersion: string }
  | { readonly kind: "visibility_missing"; readonly packId: string }
  | { readonly kind: "unknown_class"; readonly classId: ClassId }
  | { readonly kind: "storage_failure" };

export interface ImportSettings {
  readonly source: string;
  /** https only (invariant 164). */
  readonly manifestUrl: URL;
  readonly intervalSeconds: number;
}

/** One manifest entry's outcome (G4 S11; `design/g4/90-decisions.md`, "Import outcomes and the import
 *  record"): what the lane answered, or why the entry never reached it. */
export type ImportOutcome =
  | { readonly code: "published" | "replayed"; readonly version: string; readonly publishSeq: number }
  | { readonly code: "digest_mismatch"; readonly expected: string; readonly actual: string }
  | { readonly code: "file_unreachable" | "file_malformed" }
  | CatalogueRefusal;

export interface ImportEntryOutcome {
  readonly packId: string;
  readonly outcome: ImportOutcome;
}

export interface ImportReport {
  /** The manifest's digest matched the record: nothing was fetched past it or published. */
  readonly unchanged: boolean;
  readonly entries: readonly ImportEntryOutcome[];
  /** Why the run stopped before any entry, if it did. Absent on a run that reached its entries. */
  readonly failure?: "source_unreachable" | "manifest_malformed" | "storage_failure";
}

/** The `content_import` row: one per source. `manifestDigest` is the digest last imported in full —
 *  kept at its previous value while an entry still has a retryable outcome, so the next interval
 *  tries again. `outcome` is the last run's report, with each entry's last outcome. */
export interface ImportRecord {
  readonly source: string;
  readonly manifestDigest: string | null;
  readonly checkedAt: Date;
  readonly outcome: ImportReport;
}

export interface CatalogueSettings {
  readonly defaults: Limits;
  readonly owner: OwnerKey;
  readonly uploadMaxBytes: number;
  readonly import: ImportSettings | undefined;
}

export const DEFAULT_UPLOAD_MAX_BYTES = 4_194_304;

/** Invariant 164: each of the four required settings is read here, and a missing or malformed one
 *  is named. Every process entry point reads them through this one function, as it does storage. */
export function catalogueSettingsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Outcome<CatalogueSettings, { readonly setting: string }> {
  const count = (setting: string): number | undefined => {
    const raw = env[setting];
    if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
    const value = Number(raw.trim());
    return Number.isSafeInteger(value) ? value : undefined;
  };
  const packsLive = count("GAME_SERVICE_DEFAULT_PACKS_LIVE");
  if (packsLive === undefined) return err({ setting: "GAME_SERVICE_DEFAULT_PACKS_LIVE" });
  const sessionsPerMonth = count("GAME_SERVICE_DEFAULT_SESSIONS_PER_MONTH");
  if (sessionsPerMonth === undefined) return err({ setting: "GAME_SERVICE_DEFAULT_SESSIONS_PER_MONTH" });
  const issuer = env["GAME_SERVICE_OWNER_ISSUER"]?.trim();
  if (!issuer) return err({ setting: "GAME_SERVICE_OWNER_ISSUER" });
  const subject = env["GAME_SERVICE_OWNER_SUBJECT"]?.trim();
  if (!subject) return err({ setting: "GAME_SERVICE_OWNER_SUBJECT" });
  let uploadMaxBytes = DEFAULT_UPLOAD_MAX_BYTES;
  if (env["GAME_SERVICE_UPLOAD_MAX_BYTES"] !== undefined) {
    const parsed = count("GAME_SERVICE_UPLOAD_MAX_BYTES");
    if (parsed === undefined || parsed === 0) return err({ setting: "GAME_SERVICE_UPLOAD_MAX_BYTES" });
    uploadMaxBytes = parsed;
  }
  const imported = importSettingsFromEnv(env);
  if (!imported.ok) return imported;
  return ok({
    defaults: { packsLive, sessionsPerMonth },
    owner: { issuer, subject },
    uploadMaxBytes,
    import: imported.value,
  });
}

/** G4 S11, invariant 164: the import is off unless `GAME_SERVICE_IMPORT_SOURCE` names a source;
 *  with one named, the manifest address (https only) and the interval are required. An address or
 *  interval with no source is refused too, rather than silently importing nothing. An empty value
 *  is unset, as the deployment's optional mappings pass one. */
function importSettingsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Outcome<ImportSettings | undefined, { readonly setting: string }> {
  const read = (setting: string): string | undefined => {
    const value = env[setting]?.trim();
    return value ? value : undefined;
  };
  const source = read("GAME_SERVICE_IMPORT_SOURCE");
  const address = read("GAME_SERVICE_IMPORT_MANIFEST_URL");
  const interval = read("GAME_SERVICE_IMPORT_INTERVAL_SECONDS");
  if (source === undefined) {
    return address === undefined && interval === undefined ? ok(undefined) : err({ setting: "GAME_SERVICE_IMPORT_SOURCE" });
  }
  let manifestUrl: URL;
  try {
    if (address === undefined) return err({ setting: "GAME_SERVICE_IMPORT_MANIFEST_URL" });
    manifestUrl = new URL(address);
  } catch {
    return err({ setting: "GAME_SERVICE_IMPORT_MANIFEST_URL" });
  }
  if (manifestUrl.protocol !== "https:") return err({ setting: "GAME_SERVICE_IMPORT_MANIFEST_URL" });
  const intervalSeconds = interval !== undefined && /^\d+$/.test(interval) ? Number(interval) : 0;
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 1) return err({ setting: "GAME_SERVICE_IMPORT_INTERVAL_SECONDS" });
  return ok({ source, manifestUrl, intervalSeconds });
}
