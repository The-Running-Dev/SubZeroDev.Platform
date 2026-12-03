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
  ProfileStore,
  SessionInitialization,
  SessionPersistence,
  SessionStore,
  StoredSessionRecord,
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
  | "empty_owner";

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
  | { readonly kind: "error"; readonly code: EngineErrorCode };

export interface Dispatcher {
  invoke(operation: OperationId, args: ValidatedArguments): Promise<DispatchOutcome>;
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
  persistence(owner: OwnerKey): SessionPersistence;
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
}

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
  readonly status: HttpStatus;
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
  | { readonly kind: "error"; readonly error: WireErrorBody };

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
  readiness(): Promise<ProbeResult>;
  close(): Promise<void>;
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
  | { readonly code: "StorageConfigurationInvalid"; readonly setting: string };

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
