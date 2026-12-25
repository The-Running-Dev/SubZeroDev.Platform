/**
 * Store — the pool, the SQL, the compare-and-swap, expiry evaluation, the tenant constant, and
 * blob-to-column mapping (`design/g2/10-design.md`, "Module boundaries — the Node workload").
 *
 * Store imports the engine's *type* declarations and never its runtime (invariant 58, S3.14): every
 * import from `@the-running-dev/game-engine` below is `import type`. The conflict brand's spelling
 * is therefore this module's own literal, duplicated rather than imported as a value — the design's
 * own point in choosing a duck-typed `name` brand is that it survives exactly this kind of
 * duplicated copy (`20-contract.md`, "The brand is the `name` property and nothing else").
 */
import { Pool, types as pgTypes } from "pg";
import type { CustomTypesConfig, PoolClient, PoolConfig } from "pg";
import type {
  KindProfileRecord,
  PackRef,
  ProfileLoadResult,
  ProfileSaveResult,
  ProfileStore,
  SessionInitialization,
  SessionPersistence,
  SessionPersistenceConflict,
  StoredSaveRecord,
  StoredSessionRecord,
} from "@the-running-dev/game-engine";
import { pgErrorCode, quoteIdentifier } from "./migrations.js";
import { err, ok } from "./types.js";
import type {
  AccountSaveEntry,
  AccountStore,
  CatalogueChange,
  CatalogueRows,
  CatalogueStore,
  SharingCode,
  StoredPublishReceipt,
  Visibility,
  VisibilityRows,
  CommitFailure,
  CommittedChange,
  DatabaseInstant,
  DurableStore,
  DurableStoreConfiguration,
  EngineInstant,
  GuardedWriteOutcome,
  ImportRecord,
  ImportReport,
  JsonValue,
  LifecycleProbe,
  LedgerEntry,
  LimitOverride,
  Limits,
  LifecycleState,
  NewReport,
  Outcome,
  OwnedLifecycleProbe,
  OwnerKey,
  VersionLabel,
  OwnerScopedStorage,
  ProfileAchievementRow,
  ReportEntry,
  ProfileKindDataRow,
  ProfileRow,
  ProfileTerminalRow,
  ProjectionAudience,
  ReadVersionMap,
  SaveRow,
  SemanticVersion,
  SessionRow,
  SessionRowVersion,
  StartGuard,
  StoreError,
  StoreSerializationHandle,
  StoreSerializationSnapshot,
  SweepResult,
  TenantId,
} from "./types.js";
import { newSharingCode, SHARING_CODE_ATTEMPTS, sortedVisibility } from "./visibility.js";

// int8 (`bigint` in Postgres, OID 20) columns default to a JS `string` in `pg`, to avoid silent
// precision loss for values a JS `number` cannot represent exactly. `session.version` is exactly
// such a column, and the contract requires the actual runtime type to be `bigint` (S3.17) — a
// `string` that merely looks numeric would still compare equal on a round trip while making
// arithmetic on it a concatenation. Scoped to this store's own `Pool` via `pg`'s per-instance
// `types` option, rather than `pgTypes.setTypeParser` — that call mutates the process-wide
// `pg-types` registry, which would silently reparse OID 20 for every other `pg.Pool`/`Client` in
// the process too. Exported so test support applies the identical override to its own raw pools
// instead of depending on `store.ts` having already run a global side effect first.
export const BIGINT_VERSION_TYPES: CustomTypesConfig = {
  getTypeParser: (oid, format) => (oid === 20 ? (value: string) => BigInt(value) : pgTypes.getTypeParser(oid, format)),
};

/** `TenantId` is non-empty and, in G2, is one value — the store supplies this constant to every
 *  statement (invariant 51); nothing resolves it and no request carries one. */
export const IMPLICIT_TENANT_ID = "implicit-tenant" as TenantId;

/** The engine's own brand spelling (`SESSION_PERSISTENCE_CONFLICT` in the engine package),
 *  duplicated here rather than imported as a value — see the module comment. */
const CONFLICT_BRAND = "SessionPersistenceConflict" as const;

/** The degraded-read result `openDurableStore`'s own `profiles.load` returns for a connectivity or
 *  shape failure, and the one `compose.ts`'s `unavailableProfiles()` returns while no durable store
 *  has connected yet — exported so both sites construct it from one definition. */
export function corruptProfileResult(profileId: string): ProfileLoadResult {
  return {
    profile: { formatVersion: 3, profileId, achievements: [], terminals: [], kindData: [] },
    warnings: [{ code: "profile_corrupt", profileId }],
  };
}

/** Same reasoning as `corruptProfileResult` above, for a write failure. */
export function profileWriteFailedResult(profileId: string): ProfileSaveResult {
  return { ok: false, warnings: [{ code: "profile_write_failed", profileId }] };
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function sessionDeleteConflictError(): SessionPersistenceConflict {
  const error = new Error("durable session delete: revision mismatch");
  Object.defineProperty(error, "name", { value: CONFLICT_BRAND, enumerable: false });
  return error as unknown as SessionPersistenceConflict;
}

/** `"insert"` context is what lets a primary-key collision (`23505`) classify as `IdCollision`
 *  rather than an ordinary `StatementFailed` — the distinction the S3.12 caller depends on.
 *
 *  `statement`, when supplied, is attached to a `StatementFailed` classification and to that one
 *  only — the other classifications name a condition rather than a statement, and a connect that
 *  was refused has no statement to name. Supplied by the sweep, whose log line is the whole of its
 *  observability (`10-design.md`, "The sweep fails"); the serving-path callers leave it off,
 *  because there the operation already identifies the statement. */
export function classifyStoreError(error: unknown, context: "insert" | "other", statement?: string): StoreError {
  const code = pgErrorCode(error);
  if (context === "insert" && code === "23505") return { code: "IdCollision" };
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "ETIMEDOUT" || code === "EHOSTUNREACH") {
    return { code: "Unreachable" };
  }
  if (error instanceof Error && /connection.*(terminated|closed)/i.test(error.message)) {
    return { code: "Unreachable" };
  }
  // `pg-pool` throws a plain `Error` with no `.code` when a connection acquisition exceeds
  // `connectionTimeoutMillis` (`pg-pool/index.js`, `'timeout exceeded when trying to connect'`) —
  // the contract classifies this as `PoolExhausted`, retryable, distinct from `StatementFailed`.
  if (error instanceof Error && /timeout exceeded when trying to connect/i.test(error.message)) {
    return { code: "PoolExhausted" };
  }
  return statement === undefined ? { code: "StatementFailed" } : { code: "StatementFailed", statement };
}

/** The minimal shape `writeSessionRow` needs from a connection — `pg.Pool` and `pg.PoolClient`
 *  both satisfy it structurally. Exported so a test can wrap a real pool with one that injects a
 *  fault into a specific statement (S3.6's re-read failure) without reimplementing the driver. */
export interface Queryable {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

/** One per request, and it dies with the request. No database access at all — a plain `Map` —
 *  so it is directly testable in isolation (S3.17's `bigint` assertion needs no live connection). */
export function createReadVersionMap(): ReadVersionMap {
  const versions = new Map<string, SessionRowVersion>();
  return {
    observed: (sessionId) => versions.get(sessionId),
    record: (sessionId, version) => {
      versions.set(sessionId, version);
    },
    advance: (sessionId, version) => {
      versions.set(sessionId, version);
    },
  };
}

/** Carries which of the two write-side classifications produced the throw — additional to, and
 *  inert for, the engine's own `SessionPersistenceConflict` shape, which only ever inspects `name`.
 *  Exported so this slice's own tests can distinguish S3.2 (`conflict`) from S3.3 (`expired`)
 *  without a second throw shape. */
export interface DurableWriteConflict extends SessionPersistenceConflict {
  readonly outcome: "conflict" | "expired";
}

function conflictError(outcome: "conflict" | "expired"): DurableWriteConflict {
  const error = new Error(`durable session write: ${outcome}`);
  Object.defineProperty(error, "name", { value: CONFLICT_BRAND, enumerable: false });
  Object.defineProperty(error, "outcome", { value: outcome, enumerable: false });
  return error as unknown as DurableWriteConflict;
}

/** `saves.delete`'s own brand (engine `04-core.md` §7.4: "signals it the way §7.2 already
 *  established — by branding `SessionPersistenceConflict`"). No `outcome` member —
 *  `deleteSave`'s only two adapter-level outcomes are "removed" and "removed nothing", and the
 *  engine's own `isPersistenceConflict` inspects `name` alone. */
function saveDeleteConflictError(): SessionPersistenceConflict {
  const error = new Error("durable save delete: savedAt mismatch");
  Object.defineProperty(error, "name", { value: CONFLICT_BRAND, enumerable: false });
  return error as unknown as SessionPersistenceConflict;
}

// ---------------------------------------------------------------------------- statement builders
//
// Pure: text and parameters only, no I/O. Exported so `tenant_id`'s presence in every statement
// (invariant 51, S3.9) is asserted by inspecting the generated SQL directly, not inferred from
// query results. The owner (G3 invariant 112) is asserted the same way: every statement a request
// reaches carries `owner_issuer`/`owner_subject` predicates as its last two parameters, and every
// insert stamps them. `sweepStatements` alone stays ownerless — the sweep is process maintenance,
// never a request's statement.

export interface Statement {
  readonly text: string;
  readonly values: readonly unknown[];
}

export function sessionSelectStatement(tenantId: TenantId, owner: OwnerKey, sessionId: string): Statement {
  return {
    text:
      "select tenant_id, session_id, blob, audience, attempt_counter, replay_compatible, " +
      "engine_created_at, engine_updated_at, profile_id, version, revision, initialization, engine_version, " +
      "row_created_at, row_updated_at, expires_at " +
      "from session where tenant_id = $1 and session_id = $2 and expires_at > now() " +
      "and owner_issuer = $3 and owner_subject = $4",
    values: [tenantId, sessionId, owner.issuer, owner.subject],
  };
}

export interface SessionRowInput {
  readonly sessionId: string;
  readonly blob: string;
  readonly audience: ProjectionAudience;
  readonly attemptCounter: number;
  readonly replayCompatible: boolean;
  readonly engineCreatedAt: EngineInstant;
  readonly engineUpdatedAt: EngineInstant;
  readonly profileId: string | null;
  /** The engine's `StoredSessionRecord.revision`, carried through as the record states it. */
  readonly revision: number;
  /** `SessionInitialization` as JSON text; `null` is *absent* (see `SessionRow.initialization`). */
  readonly initialization: string | null;
}

export function sessionInsertStatement(
  tenantId: TenantId,
  owner: OwnerKey,
  row: SessionRowInput,
  engineVersion: SemanticVersion,
  sessionIdleTtlSeconds: number,
): Statement {
  return {
    text:
      "insert into session (tenant_id, session_id, blob, audience, attempt_counter, replay_compatible, " +
      "engine_created_at, engine_updated_at, profile_id, version, engine_version, row_updated_at, expires_at, " +
      "revision, initialization, owner_issuer, owner_subject) " +
      "values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, $10, now(), now() + make_interval(secs => $11), $12, $13, $14, $15)",
    values: [
      tenantId,
      row.sessionId,
      row.blob,
      row.audience,
      row.attemptCounter,
      row.replayCompatible,
      row.engineCreatedAt,
      row.engineUpdatedAt,
      row.profileId,
      engineVersion,
      sessionIdleTtlSeconds,
      row.revision,
      row.initialization,
      owner.issuer,
      owner.subject,
    ],
  };
}

/** `engine_created_at` is absent from the `set` list deliberately — it is the engine's `Clock`
 *  output at creation and never changes after (only `sessionInsertStatement` writes it).
 *
 *  Two guards, both in the one predicate: `version = $11` is this store's own compare-and-swap
 *  against the request's read, and `revision = $12 - 1` is the engine's (`04-core.md` §7.2: an
 *  adapter that detects concurrent writers accepts a `put` for an existing id only when the stored
 *  `revision` is `record.revision - 1`). Either failing affects zero rows, and `writeSessionRow`'s
 *  zero-rows re-read classifies it — a live row whose `version` still matches can only have failed
 *  the revision guard, which is a `conflict` exactly as a moved `version` is. */
export function sessionGuardedUpdateStatement(
  tenantId: TenantId,
  owner: OwnerKey,
  row: SessionRowInput,
  engineVersion: SemanticVersion,
  sessionIdleTtlSeconds: number,
  observedVersion: SessionRowVersion,
): Statement {
  return {
    text:
      "update session set blob = $3, audience = $4, attempt_counter = $5, replay_compatible = $6, " +
      "engine_updated_at = $7, profile_id = $8, engine_version = $9, version = version + 1, " +
      "revision = $12, initialization = $13, " +
      "row_updated_at = now(), expires_at = now() + make_interval(secs => $10) " +
      "where tenant_id = $1 and session_id = $2 and version = $11 and revision = $12 - 1 and expires_at > now() " +
      "and owner_issuer = $14 and owner_subject = $15",
    values: [
      tenantId,
      row.sessionId,
      row.blob,
      row.audience,
      row.attemptCounter,
      row.replayCompatible,
      row.engineUpdatedAt,
      row.profileId,
      engineVersion,
      sessionIdleTtlSeconds,
      observedVersion,
      row.revision,
      row.initialization,
      owner.issuer,
      owner.subject,
    ],
  };
}

export function sessionReclassifyStatement(tenantId: TenantId, owner: OwnerKey, sessionId: string): Statement {
  return {
    text:
      "select version, expires_at > now() as live from session " +
      "where tenant_id = $1 and session_id = $2 and owner_issuer = $3 and owner_subject = $4",
    values: [tenantId, sessionId, owner.issuer, owner.subject],
  };
}

export function saveSelectStatement(tenantId: TenantId, owner: OwnerKey, saveId: string): Statement {
  return {
    text:
      "select tenant_id, save_id, campaign_id, blob, saved_at, saved_at_seq, audience, profile_id, " +
      "initialization, engine_version, row_created_at, expires_at " +
      "from save where tenant_id = $1 and save_id = $2 and expires_at > now() " +
      "and owner_issuer = $3 and owner_subject = $4",
    values: [tenantId, saveId, owner.issuer, owner.subject],
  };
}

/** §7.4. Every record `saves.listByProfile` holds for one profile — the store (never the
 *  adapter) sorts by `savedAt` descending then `saveId` ascending, so this carries no `order by`. */
export function saveListByProfileStatement(tenantId: TenantId, owner: OwnerKey, profileId: string): Statement {
  return {
    text:
      "select tenant_id, save_id, campaign_id, blob, saved_at, saved_at_seq, audience, profile_id, " +
      "initialization, engine_version, row_created_at, expires_at " +
      "from save where tenant_id = $1 and profile_id = $2 and expires_at > now() " +
      "and owner_issuer = $3 and owner_subject = $4",
    values: [tenantId, profileId, owner.issuer, owner.subject],
  };
}

export interface SaveRowInput {
  readonly saveId: string;
  readonly campaignId: string;
  readonly blob: string;
  readonly savedAt: EngineInstant;
  readonly savedAtSeq: number;
  readonly audience: ProjectionAudience;
  readonly profileId: string | null;
  /** `SessionInitialization` as JSON text; `null` is *absent*. */
  readonly initialization: string | null;
}

/** An upsert, not a bare insert: `saves.put` is a re-put-safe port method. Every host column
 *  (`expires_at`, `engine_version`) is recomputed from `excluded` on conflict; `row_created_at`
 *  stays out of the `set` list, so a re-put never overwrites the original creation stamp (S3.10).
 *  The owner is stamped on insert and is never in the `set` list; the `where` lets the update apply
 *  only to the same owner's row, so a conflict on another owner's save id affects zero rows, which
 *  `saves.put` reports as `IdCollision` (invariant 115: no foreign row is read or overwritten). */
export function saveUpsertStatement(
  tenantId: TenantId,
  owner: OwnerKey,
  row: SaveRowInput,
  engineVersion: SemanticVersion,
  saveTtlSeconds: number,
): Statement {
  return {
    text:
      "insert into save (tenant_id, save_id, campaign_id, blob, saved_at, saved_at_seq, audience, profile_id, " +
      "engine_version, expires_at, initialization, owner_issuer, owner_subject) " +
      "values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10), $11, $12, $13) " +
      "on conflict (tenant_id, save_id) do update set " +
      "campaign_id = excluded.campaign_id, blob = excluded.blob, saved_at = excluded.saved_at, " +
      "saved_at_seq = excluded.saved_at_seq, audience = excluded.audience, profile_id = excluded.profile_id, " +
      "initialization = excluded.initialization, " +
      "engine_version = excluded.engine_version, expires_at = excluded.expires_at " +
      "where save.owner_issuer = excluded.owner_issuer and save.owner_subject = excluded.owner_subject",
    values: [
      tenantId,
      row.saveId,
      row.campaignId,
      row.blob,
      row.savedAt,
      row.savedAtSeq,
      row.audience,
      row.profileId,
      engineVersion,
      saveTtlSeconds,
      row.initialization,
      owner.issuer,
      owner.subject,
    ],
  };
}

/** Conditional (engine `04-core.md` §7.4): removes `saveId` only while its stored `saved_at`
 *  still equals `expectedSavedAt`. Carries no `expires_at` predicate, the same as the
 *  unconditional delete this replaces — an expired-but-not-yet-swept row is still a real row a
 *  caller who observed its `savedAt` may delete. */
export function saveDeleteStatement(
  tenantId: TenantId,
  owner: OwnerKey,
  saveId: string,
  expectedSavedAt: EngineInstant,
): Statement {
  return {
    text:
      "delete from save where tenant_id = $1 and save_id = $2 and saved_at = $3 " +
      "and owner_issuer = $4 and owner_subject = $5",
    values: [tenantId, saveId, expectedSavedAt, owner.issuer, owner.subject],
  };
}

/** Conditional (engine `04-core.md` §7.4): removes `sessionId` only while its stored `revision`
 *  still equals `expectedRevision`. Carries no `expires_at` predicate, as `saveDeleteStatement`
 *  carries none. */
export function sessionDeleteStatement(
  tenantId: TenantId,
  owner: OwnerKey,
  sessionId: string,
  expectedRevision: number,
): Statement {
  return {
    text:
      "delete from session where tenant_id = $1 and session_id = $2 and revision = $3 " +
      "and owner_issuer = $4 and owner_subject = $5",
    values: [tenantId, sessionId, expectedRevision, owner.issuer, owner.subject],
  };
}

/** Existence only, deliberately not a `saved_at` re-check — see `saves.delete`'s own comment for
 *  why zero rows affected by the conditional delete above always means "still exists but the
 *  precondition failed" whenever this reports one. */
export function saveExistsStatement(tenantId: TenantId, owner: OwnerKey, saveId: string): Statement {
  return {
    text: "select 1 from save where tenant_id = $1 and save_id = $2 and owner_issuer = $3 and owner_subject = $4",
    values: [tenantId, saveId, owner.issuer, owner.subject],
  };
}

export function sessionLifecycleStatement(tenantId: TenantId, owner: OwnerKey, sessionId: string): Statement {
  return {
    text:
      "select expires_at > now() as live from session " +
      "where tenant_id = $1 and session_id = $2 and owner_issuer = $3 and owner_subject = $4",
    values: [tenantId, sessionId, owner.issuer, owner.subject],
  };
}

export function saveLifecycleStatement(tenantId: TenantId, owner: OwnerKey, saveId: string): Statement {
  return {
    text:
      "select expires_at > now() as live from save " +
      "where tenant_id = $1 and save_id = $2 and owner_issuer = $3 and owner_subject = $4",
    values: [tenantId, saveId, owner.issuer, owner.subject],
  };
}

export function sweepStatements(
  tenantId: TenantId,
  retentionHorizonSeconds: number,
): { readonly sessions: Statement; readonly saves: Statement } {
  return {
    sessions: {
      text: "delete from session where tenant_id = $1 and expires_at < now() - make_interval(secs => $2)",
      values: [tenantId, retentionHorizonSeconds],
    },
    saves: {
      text: "delete from save where tenant_id = $1 and expires_at < now() - make_interval(secs => $2)",
      values: [tenantId, retentionHorizonSeconds],
    },
  };
}

/** The account surface's listing (`design/g3/20-contract.md`, "Account surface"): every live save the
 *  owner holds, across every profile. It selects the six projected columns and no others, so a blob
 *  is never read, let alone returned. Newest first, ties broken by id in byte order, so the answer
 *  does not depend on the database image's locale. */
export function accountSavesStatement(tenantId: TenantId, owner: OwnerKey): Statement {
  return {
    text:
      "select save_id, campaign_id, profile_id, saved_at_seq, row_created_at, expires_at " +
      "from save where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3 and expires_at > now() " +
      'order by row_created_at desc, save_id collate "C"',
    values: [tenantId, owner.issuer, owner.subject],
  };
}

/** Every table that holds a row of an owner, children before parents. `profile_terminal` and
 *  `profile_kind_data` are owned tables as much as the four the contract's deletion text names: left
 *  behind they would be a player's progress that survives the deletion of their account. */
const OWNED_TABLES = [
  "profile_achievement",
  "profile_terminal",
  "profile_kind_data",
  "profile",
  "save",
  "session",
] as const;

/** One owner's rows in the tenant, all of them — expired and unswept ones included, since an
 *  account's deletion is not bounded by what the lifecycle still serves — and no other owner's. */
export function accountDeleteStatements(tenantId: TenantId, owner: OwnerKey): readonly Statement[] {
  return OWNED_TABLES.map((table) => ({
    text: `delete from ${table} where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3`,
    values: [tenantId, owner.issuer, owner.subject],
  }));
}

// ---------------------------------------------------------------------------- row mapping

interface RawSessionRow {
  readonly tenant_id: string;
  readonly session_id: string;
  readonly blob: string;
  readonly audience: string;
  readonly attempt_counter: number;
  readonly replay_compatible: boolean;
  readonly engine_created_at: string;
  readonly engine_updated_at: string;
  readonly profile_id: string | null;
  readonly version: bigint;
  readonly revision: number;
  readonly initialization: string | null;
  readonly engine_version: string;
  readonly row_created_at: Date;
  readonly row_updated_at: Date;
  readonly expires_at: Date;
}

/** `initialization` is JSON text, so a value can be a `string` and still not be a
 *  `SessionInitialization` — parsed and checked here, returning `undefined` for anything that is
 *  not a plain object, so the column checkers below can name it rather than let `JSON.parse` throw
 *  out of the mapping. `kindProfileData` is `unknown` to the engine, so nothing inside is checked. */
function parseInitialization(text: string): SessionInitialization | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as SessionInitialization)
    : undefined;
}

function isValidInitializationColumn(value: unknown): boolean {
  return value === null || (typeof value === "string" && parseInitialization(value) !== undefined);
}

function initializationColumn(initialization: SessionInitialization | undefined): string | null {
  return initialization === undefined ? null : JSON.stringify(initialization);
}

/** S13.1: a `select` succeeding is not itself proof the row is usable — a column whose SQL type
 *  was widened after the migration ran can hold a value the declared TypeScript type cannot. This
 *  is checked once, here, rather than trusted at each of `sessions.get`'s two call sites (the
 *  direct read and the row this module hands back to the engine), and named by column rather than
 *  reported as one opaque failure, per `StoreError.RowUndeserializable`'s contract. */
function firstInvalidSessionColumn(raw: Record<string, unknown>): string | null {
  if (typeof raw["tenant_id"] !== "string") return "tenant_id";
  if (typeof raw["session_id"] !== "string") return "session_id";
  if (typeof raw["blob"] !== "string") return "blob";
  if (typeof raw["audience"] !== "string") return "audience";
  if (typeof raw["attempt_counter"] !== "number") return "attempt_counter";
  if (typeof raw["replay_compatible"] !== "boolean") return "replay_compatible";
  if (typeof raw["engine_created_at"] !== "string") return "engine_created_at";
  if (typeof raw["engine_updated_at"] !== "string") return "engine_updated_at";
  if (raw["profile_id"] !== null && typeof raw["profile_id"] !== "string") return "profile_id";
  if (typeof raw["version"] !== "bigint") return "version";
  if (typeof raw["revision"] !== "number") return "revision";
  if (!isValidInitializationColumn(raw["initialization"])) return "initialization";
  if (typeof raw["engine_version"] !== "string") return "engine_version";
  if (!(raw["row_created_at"] instanceof Date)) return "row_created_at";
  if (!(raw["row_updated_at"] instanceof Date)) return "row_updated_at";
  if (!(raw["expires_at"] instanceof Date)) return "expires_at";
  return null;
}

/** Same reasoning as `firstInvalidSessionColumn`, and scoped the same way — to every column
 *  `saveSelectStatement` returns, not merely to the subset `toStoredSaveRecord` maps. `save`'s
 *  guarded-write-free shape (no `version`) means this is the only place a malformed `save` row can
 *  be caught (S13.2), so a selected host column widened out from under its declared type would
 *  otherwise reach no check at all; and the two checkers covering different fractions of their own
 *  selects would read as an oversight rather than a choice.
 *
 *  `tenant_id` and `expires_at` are checked here for the same reason their session counterparts
 *  are, and with the same caveat: the statement's own `tenant_id = $1` and `expires_at > now()`
 *  predicates would fail the query before a widened value could reach this function, so those two
 *  lines are a backstop against a later statement that drops a predicate, not a branch any current
 *  query can take. */
function firstInvalidSaveColumn(raw: Record<string, unknown>): string | null {
  if (typeof raw["tenant_id"] !== "string") return "tenant_id";
  if (typeof raw["save_id"] !== "string") return "save_id";
  if (typeof raw["campaign_id"] !== "string") return "campaign_id";
  if (typeof raw["blob"] !== "string") return "blob";
  if (typeof raw["saved_at"] !== "string") return "saved_at";
  if (typeof raw["saved_at_seq"] !== "number") return "saved_at_seq";
  if (typeof raw["audience"] !== "string") return "audience";
  if (raw["profile_id"] !== null && typeof raw["profile_id"] !== "string") return "profile_id";
  if (!isValidInitializationColumn(raw["initialization"])) return "initialization";
  if (typeof raw["engine_version"] !== "string") return "engine_version";
  if (!(raw["row_created_at"] instanceof Date)) return "row_created_at";
  if (!(raw["expires_at"] instanceof Date)) return "expires_at";
  return null;
}

/** The six columns `accountSavesStatement` returns, checked before the projection is built — the same
 *  discipline as the save read above, so a widened column is `RowUndeserializable` rather than a
 *  malformed entry on the wire. */
function firstInvalidAccountSaveColumn(raw: Record<string, unknown>): string | null {
  if (typeof raw["save_id"] !== "string") return "save_id";
  if (typeof raw["campaign_id"] !== "string") return "campaign_id";
  if (raw["profile_id"] !== null && typeof raw["profile_id"] !== "string") return "profile_id";
  if (typeof raw["saved_at_seq"] !== "number") return "saved_at_seq";
  if (!(raw["row_created_at"] instanceof Date)) return "row_created_at";
  if (!(raw["expires_at"] instanceof Date)) return "expires_at";
  return null;
}

function toSessionRow(raw: RawSessionRow): SessionRow {
  return {
    tenantId: raw.tenant_id as TenantId,
    sessionId: raw.session_id,
    blob: raw.blob,
    audience: raw.audience as ProjectionAudience,
    attemptCounter: raw.attempt_counter,
    replayCompatible: raw.replay_compatible,
    engineCreatedAt: raw.engine_created_at as EngineInstant,
    engineUpdatedAt: raw.engine_updated_at as EngineInstant,
    profileId: raw.profile_id,
    version: raw.version as SessionRowVersion,
    revision: raw.revision,
    initialization: raw.initialization === null ? null : (parseInitialization(raw.initialization) ?? null),
    engineVersion: raw.engine_version as SemanticVersion,
    rowCreatedAt: raw.row_created_at as DatabaseInstant,
    rowUpdatedAt: raw.row_updated_at as DatabaseInstant,
    expiresAt: raw.expires_at as DatabaseInstant,
  };
}

/** `profileId: null` on the row maps to an *absent* `profileId` key on the record, never a member
 *  holding `undefined` (invariant 48; `20-contract.md`, "the durable rows"). `initialization`
 *  follows the same rule. */
function toStoredSessionRecord(row: SessionRow): StoredSessionRecord {
  return {
    sessionId: row.sessionId,
    blob: row.blob,
    audience: row.audience,
    attemptCounter: row.attemptCounter,
    replayCompatible: row.replayCompatible,
    createdAt: row.engineCreatedAt,
    updatedAt: row.engineUpdatedAt,
    revision: row.revision,
    ...(row.profileId !== null ? { profileId: row.profileId } : {}),
    ...(row.initialization !== null ? { initialization: row.initialization } : {}),
  };
}

interface RawSaveRow {
  readonly tenant_id: string;
  readonly save_id: string;
  readonly campaign_id: string;
  readonly blob: string;
  readonly saved_at: string;
  readonly saved_at_seq: number;
  readonly audience: string;
  readonly profile_id: string | null;
  readonly initialization: string | null;
  readonly engine_version: string;
  readonly row_created_at: Date;
  readonly expires_at: Date;
}

/** Every column `saveSelectStatement` returns, not merely the subset the engine record carries —
 *  the same raw → row → record path `sessions.get` takes, so the two reads have one shape rather
 *  than two. `firstInvalidSaveColumn` has already checked all eleven, which is what makes the casts
 *  below assertions about a validated row rather than hopes about an unvalidated one. */
function toSaveRow(raw: RawSaveRow): SaveRow {
  return {
    tenantId: raw.tenant_id as TenantId,
    saveId: raw.save_id,
    campaignId: raw.campaign_id,
    blob: raw.blob,
    savedAt: raw.saved_at as EngineInstant,
    savedAtSeq: raw.saved_at_seq,
    audience: raw.audience as ProjectionAudience,
    profileId: raw.profile_id,
    initialization: raw.initialization === null ? null : (parseInitialization(raw.initialization) ?? null),
    engineVersion: raw.engine_version as SemanticVersion,
    rowCreatedAt: raw.row_created_at as DatabaseInstant,
    expiresAt: raw.expires_at as DatabaseInstant,
  };
}

/** `profiles.load`'s own `profile` row — the achievement and terminal halves are separate queries
 *  (see `RawProfileAchievementRow`/`RawProfileTerminalRow` below), not a joined one: a single query
 *  joining `profile_achievement` and `profile_terminal` would cross-product one profile's
 *  achievements with its terminals, which is not what either mirror means. */
interface RawProfileRow {
  readonly tenant_id: string;
  readonly profile_id: string;
  readonly format_version: number;
  readonly row_created_at: Date;
  readonly row_updated_at: Date;
}

/** Same reasoning as `firstInvalidSessionColumn`, and the same caveat: `tenant_id` and `profile_id`
 *  are the statement's own predicates, so those two lines are a backstop against a later statement
 *  that drops one, not a branch any current query can take. */
function firstInvalidProfileColumn(raw: Record<string, unknown>): string | null {
  if (typeof raw["tenant_id"] !== "string") return "tenant_id";
  if (typeof raw["profile_id"] !== "string") return "profile_id";
  if (typeof raw["format_version"] !== "number") return "format_version";
  if (!(raw["row_created_at"] instanceof Date)) return "row_created_at";
  if (!(raw["row_updated_at"] instanceof Date)) return "row_updated_at";
  return null;
}

interface RawProfileAchievementRow {
  readonly tenant_id: string;
  readonly profile_id: string;
  readonly campaign_id: string;
  readonly achievement_id: string;
  readonly row_created_at: Date;
}

/** Every column `profile_achievement`'s own select returns — a dedicated query now, with no left
 *  join to leave `null` when a profile has none, so every field here is checked unconditionally. */
function firstInvalidProfileAchievementColumn(raw: Record<string, unknown>): string | null {
  if (typeof raw["campaign_id"] !== "string") return "campaign_id";
  if (typeof raw["achievement_id"] !== "string") return "achievement_id";
  if (!(raw["row_created_at"] instanceof Date)) return "row_created_at";
  return null;
}

interface RawProfileTerminalRow {
  readonly tenant_id: string;
  readonly profile_id: string;
  readonly campaign_id: string;
  readonly terminal_id: string;
  readonly row_created_at: Date;
}

/** `profile_terminal`'s own select — same shape and same reasoning as
 *  `firstInvalidProfileAchievementColumn` above. */
function firstInvalidProfileTerminalColumn(raw: Record<string, unknown>): string | null {
  if (typeof raw["campaign_id"] !== "string") return "campaign_id";
  if (typeof raw["terminal_id"] !== "string") return "terminal_id";
  if (!(raw["row_created_at"] instanceof Date)) return "row_created_at";
  return null;
}

interface RawProfileKindDataRow {
  readonly tenant_id: string;
  readonly profile_id: string;
  readonly kind_id: string;
  readonly data_version: number;
  readonly data: string;
  readonly row_created_at: Date;
  readonly row_updated_at: Date;
}

/** `profile_kind_data`'s own select — same shape and same reasoning as the two mirrors above, plus
 *  one check they do not need: `data` is JSON text, and text that does not parse is as unreadable
 *  as a widened column. */
function firstInvalidProfileKindDataColumn(raw: Record<string, unknown>): string | null {
  if (typeof raw["kind_id"] !== "string") return "kind_id";
  if (typeof raw["data_version"] !== "number") return "data_version";
  if (typeof raw["data"] !== "string") return "data";
  try {
    JSON.parse(raw["data"]);
  } catch {
    return "data";
  }
  if (!(raw["row_created_at"] instanceof Date)) return "row_created_at";
  if (!(raw["row_updated_at"] instanceof Date)) return "row_updated_at";
  return null;
}

function toProfileRow(raw: RawProfileRow): ProfileRow {
  return {
    tenantId: raw.tenant_id as TenantId,
    profileId: raw.profile_id,
    formatVersion: raw.format_version,
    rowCreatedAt: raw.row_created_at as DatabaseInstant,
    rowUpdatedAt: raw.row_updated_at as DatabaseInstant,
  };
}

function toProfileAchievementRow(raw: RawProfileAchievementRow): ProfileAchievementRow {
  return {
    tenantId: raw.tenant_id as TenantId,
    profileId: raw.profile_id,
    campaignId: raw.campaign_id,
    achievementId: raw.achievement_id,
    rowCreatedAt: raw.row_created_at as DatabaseInstant,
  };
}

function toProfileTerminalRow(raw: RawProfileTerminalRow): ProfileTerminalRow {
  return {
    tenantId: raw.tenant_id as TenantId,
    profileId: raw.profile_id,
    campaignId: raw.campaign_id,
    terminalId: raw.terminal_id,
    rowCreatedAt: raw.row_created_at as DatabaseInstant,
  };
}

function toProfileKindDataRow(raw: RawProfileKindDataRow): ProfileKindDataRow {
  return {
    tenantId: raw.tenant_id as TenantId,
    profileId: raw.profile_id,
    kindId: raw.kind_id,
    dataVersion: raw.data_version,
    data: raw.data,
    rowCreatedAt: raw.row_created_at as DatabaseInstant,
    rowUpdatedAt: raw.row_updated_at as DatabaseInstant,
  };
}

/** The engine's own `kindData` order (`upsertKindProfileData`): by `kindId`, compared with `<` —
 *  code-unit order, not a locale collation, so the database's own ordering is not used. */
function compareKindId(a: KindProfileRecord, b: KindProfileRecord): number {
  return a.kindId < b.kindId ? -1 : a.kindId > b.kindId ? 1 : 0;
}

/** Host columns stop here (invariant 48): `tenantId`, `engineVersion`, `rowCreatedAt` and
 *  `expiresAt` are on `SaveRow` and on no `StoredSaveRecord`. `profileId: null` maps to an *absent*
 *  key, never a member holding `undefined` — the same rule `toStoredSessionRecord` applies. */
function toStoredSaveRecord(row: SaveRow): StoredSaveRecord {
  return {
    saveId: row.saveId,
    campaignId: row.campaignId,
    blob: row.blob,
    savedAt: row.savedAt,
    savedAtSeq: row.savedAtSeq,
    audience: row.audience,
    ...(row.profileId !== null ? { profileId: row.profileId } : {}),
    ...(row.initialization !== null ? { initialization: row.initialization } : {}),
  };
}

// ---------------------------------------------------------------------------- the guarded write

/** The compare-and-swap itself (`20-contract.md`, "the guarded write and the lifecycle
 *  classification"). Exported — not part of `DurableStore` — so the three-way classification is
 *  directly testable without going through the engine-facing `SessionPersistence.put`, whose own
 *  signature has no channel to return one on. */
export async function writeSessionRow(
  pool: Queryable,
  tenantId: TenantId,
  owner: OwnerKey,
  engineVersion: SemanticVersion,
  sessionIdleTtlSeconds: number,
  readWritePauseMs: number,
  versions: ReadVersionMap,
  row: SessionRowInput,
): Promise<Outcome<GuardedWriteOutcome, StoreError>> {
  const observed = versions.observed(row.sessionId);

  if (observed === undefined) {
    const statement = sessionInsertStatement(tenantId, owner, row, engineVersion, sessionIdleTtlSeconds);
    try {
      await pool.query(statement.text, statement.values as unknown[]);
    } catch (error) {
      return err(classifyStoreError(error, "insert"));
    }
    versions.record(row.sessionId, 1n as SessionRowVersion);
    return ok("applied");
  }

  // The perturbation seam (`readWritePauseMs`, default `0`): a configured pause between this
  // write's originating read and the guarded statement below, which is what makes the contention
  // races S6/S7 assert deterministic rather than merely likely.
  await sleep(readWritePauseMs);

  const statement = sessionGuardedUpdateStatement(tenantId, owner, row, engineVersion, sessionIdleTtlSeconds, observed);
  let affected: number;
  try {
    const result = await pool.query(statement.text, statement.values as unknown[]);
    affected = result.rowCount ?? 0;
  } catch (error) {
    return err(classifyStoreError(error, "other"));
  }

  if (affected === 1) {
    versions.advance(row.sessionId, (observed + 1n) as SessionRowVersion);
    return ok("applied");
  }

  // Zero rows affected: never assumed, classified by a re-read. A re-read that itself fails is
  // `conflict`, never surfaced as a `StoreError` (S3.6) — zero rows has already established the one
  // fact the caller acts on.
  try {
    const reclassify = sessionReclassifyStatement(tenantId, owner, row.sessionId);
    const { rows } = await pool.query(reclassify.text, reclassify.values as unknown[]);
    if (rows.length === 0) return ok("conflict");
    const current = rows[0] as { version: bigint; live: boolean };
    if (current.version !== observed) return ok("conflict");
    return ok(current.live ? "conflict" : "expired");
  } catch {
    return ok("conflict");
  }
}

// ---------------------------------------------------------------------------- the guarded start (G4)

/** The defaults with the account's override applied, member by member (`account_limit`; a `null`
 *  column keeps the default). Throws what the query throws — each caller classifies it. */
export async function readLimits(q: Queryable, tenantId: TenantId, defaults: Limits, owner: OwnerKey): Promise<Limits> {
  const { rows } = await q.query<{ packs_live: number | null; sessions_per_month: number | null }>(
    "select packs_live, sessions_per_month from account_limit " +
      "where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3",
    [tenantId, owner.issuer, owner.subject],
  );
  const row = rows[0];
  return {
    packsLive: row?.packs_live ?? defaults.packsLive,
    sessionsPerMonth: row?.sessions_per_month ?? defaults.sessionsPerMonth,
  };
}

/** One advisory-lock key per account: the owner pair as JSON, so no two distinct pairs share a
 *  text before hashing. */
function ownerLockKey(owner: OwnerKey): string {
  return JSON.stringify([owner.issuer, owner.subject]);
}

/** The month and the next month's start, both from the database clock in UTC (invariant 153). */
const START_MONTH_SQL =
  "select date_trunc('month', now() at time zone 'utc')::date::text as month, " +
  "((date_trunc('month', now() at time zone 'utc') + interval '1 month') at time zone 'utc') as resets_at";

/** The first write of a new session under a start guard (invariant 150): the quota check, the
 *  session row and the ledger row commit in one transaction under a per-account transaction
 *  advisory lock, so two starts at the limit cannot both pass. A refusal is recorded on the guard
 *  before the error returns; the gate answers from the guard (decision log, "The quota check runs
 *  in the session adapter's first write"). Any failure before the check completes is
 *  `quota_unavailable` (invariant 154); a failed session or ledger insert rolls both back and is
 *  an ordinary `StoreError`, which the engine answers `storage_failure`. */
export async function guardedSessionInsert(
  pool: Pool,
  tenantId: TenantId,
  owner: OwnerKey,
  engineVersion: SemanticVersion,
  sessionIdleTtlSeconds: number,
  defaults: Limits,
  guard: StartGuard,
  row: SessionRowInput,
): Promise<Outcome<void, StoreError>> {
  let client: PoolClient | undefined;
  let checked = false;
  try {
    client = await pool.connect();
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [ownerLockKey(owner)]);
    // The key's re-read under the owner's lock (invariant 152): a concurrent retry that committed
    // first is replayed, not counted again. The unique index is the backstop, never the answer.
    if (guard.idempotencyKey !== undefined) {
      const held = await client.query<{ session_id: string; campaign_id: string }>(
        "select session_id, campaign_id from session_start " +
          "where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3 and idempotency_key = $4",
        [tenantId, owner.issuer, owner.subject, guard.idempotencyKey],
      );
      const taken = held.rows[0];
      if (taken !== undefined) {
        checked = true;
        guard.refusal = { kind: "duplicate", sessionId: taken.session_id, campaignId: taken.campaign_id };
        await client.query("rollback").catch(() => {});
        return err({ code: "StatementFailed", statement: "idempotency_key_taken" });
      }
    }
    const clock = await client.query<{ month: string; resets_at: Date }>(START_MONTH_SQL);
    const { month, resets_at: resetsAt } = clock.rows[0] as { month: string; resets_at: Date };
    const limits = await readLimits(client, tenantId, defaults, owner);
    const counted = await client.query<{ n: number }>(
      "select count(*)::int as n from session_start " +
        "where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3 and month = $4::date",
      [tenantId, owner.issuer, owner.subject, month],
    );
    const used = Number(counted.rows[0]?.n ?? 0);
    checked = true;
    if (used >= limits.sessionsPerMonth) {
      guard.refusal = { kind: "limit_reached", limit: limits.sessionsPerMonth, resetsAt: new Date(resetsAt) };
      await client.query("rollback").catch(() => {});
      return err({ code: "StatementFailed", statement: "session_limit_reached" });
    }
    const insert = sessionInsertStatement(tenantId, owner, row, engineVersion, sessionIdleTtlSeconds);
    try {
      await client.query(insert.text, insert.values as unknown[]);
    } catch (error) {
      await client.query("rollback").catch(() => {});
      return err(classifyStoreError(error, "insert"));
    }
    await client.query(
      "insert into session_start (tenant_id, session_id, owner_issuer, owner_subject, campaign_id, month, " +
        "idempotency_key, started_at) values ($1, $2, $3, $4, $5, $6::date, $7, now())",
      [tenantId, row.sessionId, owner.issuer, owner.subject, guard.campaignId, month, guard.idempotencyKey ?? null],
    );
    await client.query("commit");
    return ok(undefined);
  } catch (error) {
    if (client) await client.query("rollback").catch(() => {});
    if (!checked) guard.refusal = { kind: "quota_unavailable" };
    return err(classifyStoreError(error, "other"));
  } finally {
    client?.release();
  }
}

// ---------------------------------------------------------------------------- the catalogue store (G4)

/** A failure where the statement may have reached the server and its effect is unknown. */
function connectionLost(error: unknown): boolean {
  const code = classifyStoreError(error, "other").code;
  return code === "Unreachable";
}

/** The durable `CatalogueStore` (`design/g4/20-contract.md`, "Persisted schemas"). Every change is one
 *  transaction under one `catalogue_change_seq` value (invariants 136, 139). `loadAll` returns the
 *  epochs in change order, the order boot restores them in (invariant 145). */
export function createDurableCatalogueStore(
  pool: Pool,
  tenantId: TenantId,
  defaults: Limits,
  drawCode: () => SharingCode = newSharingCode,
): CatalogueStore {
  return {
    async loadVisibility(): Promise<Outcome<VisibilityRows, StoreError>> {
      let client: PoolClient | undefined;
      try {
        client = await pool.connect();
        // One transaction's view, so a change committing meanwhile is in every read or in none.
        await client.query("begin isolation level repeatable read read only");
        const kinds = await client.query<{ pack_id: string; kind: Visibility["kind"]; owner_issuer: string; owner_subject: string; taken_down: boolean }>(
          "select v.pack_id, v.kind, p.owner_issuer, p.owner_subject, p.taken_down_seq is not null as taken_down " +
            "from pack_visibility v join pack p on p.tenant_id = v.tenant_id and p.pack_id = v.pack_id where v.tenant_id = $1",
          [tenantId],
        );
        const named = await client.query<{ pack_id: string; member_issuer: string; member_subject: string }>(
          "select pack_id, member_issuer, member_subject from pack_audience where tenant_id = $1",
          [tenantId],
        );
        const pins = await client.query<{ pack_id: string; version: string }>(
          "select pack_id, version from pack_pin where tenant_id = $1",
          [tenantId],
        );
        const labels = await client.query<{ pack_id: string; version: string; deprecated: boolean; note: string | null }>(
          "select pack_id, version, deprecated, note from version_label where tenant_id = $1",
          [tenantId],
        );
        const pointers = await client.query<{ class_id: string; campaign_id: string; state: "live" | "withdrawn"; campaign_version: string | null; change_seq: bigint }>(
          "select class_id, campaign_id, state, campaign_version, change_seq from class_pointer where tenant_id = $1",
          [tenantId],
        );
        await client.query("commit");
        const namedIn = new Map<string, OwnerKey[]>();
        for (const row of named.rows) {
          const held = namedIn.get(row.pack_id) ?? [];
          held.push({ issuer: row.member_issuer, subject: row.member_subject });
          namedIn.set(row.pack_id, held);
        }
        return ok(
          sortedVisibility({
            audiences: kinds.rows.map((r) => ({
              packId: r.pack_id,
              publisher: { issuer: r.owner_issuer, subject: r.owner_subject },
              visibility: r.kind === "shared" ? { kind: r.kind, named: namedIn.get(r.pack_id) ?? [] } : { kind: r.kind },
              takenDown: r.taken_down,
            })),
            pins: pins.rows.map((r) => ({ packId: r.pack_id, version: r.version })),
            labels: labels.rows.map((r) => ({ packId: r.pack_id, version: r.version, deprecated: r.deprecated, note: r.note })),
            classPointers: pointers.rows.map((r) => ({
              classId: r.class_id,
              campaignId: r.campaign_id,
              state: r.state,
              campaignVersion: r.campaign_version,
              changeSeq: Number(r.change_seq),
            })),
          }),
        );
      } catch (error) {
        if (client) await client.query("rollback").catch(() => {});
        return err(classifyStoreError(error, "other"));
      } finally {
        client?.release();
      }
    },

    async getOrCreateSharingCode(account: OwnerKey): Promise<Outcome<SharingCode, StoreError>> {
      const held = (): Promise<{ rows: { code: string }[] }> =>
        pool.query<{ code: string }>(
          "select code from account_sharing_code where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3",
          [tenantId, account.issuer, account.subject],
        );
      try {
        const existing = (await held()).rows[0];
        if (existing !== undefined) return ok(existing.code);
        for (let attempt = 0; attempt < SHARING_CODE_ATTEMPTS; attempt += 1) {
          // Nothing is inserted when the account already has a code (a concurrent call won) or the
          // drawn code is another account's; the re-read tells the two apart.
          const inserted = await pool.query<{ code: string }>(
            "insert into account_sharing_code (tenant_id, owner_issuer, owner_subject, code) values ($1, $2, $3, $4) " +
              "on conflict do nothing returning code",
            [tenantId, account.issuer, account.subject, drawCode()],
          );
          const row = inserted.rows[0] ?? (await held()).rows[0];
          if (row !== undefined) return ok(row.code);
        }
        return err({ code: "IdCollision" });
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async resolveSharingCodes(codes: readonly SharingCode[]): Promise<Outcome<readonly OwnerKey[] | undefined, StoreError>> {
      try {
        const { rows } = await pool.query<{ code: string; owner_issuer: string; owner_subject: string }>(
          "select code, owner_issuer, owner_subject from account_sharing_code where tenant_id = $1 and code = any($2::text[])",
          [tenantId, [...codes]],
        );
        const byCode = new Map(rows.map((r) => [r.code, { issuer: r.owner_issuer, subject: r.owner_subject }] as const));
        const accounts: OwnerKey[] = [];
        for (const code of codes) {
          const account = byCode.get(code);
          if (account === undefined) return ok(undefined);
          accounts.push(account);
        }
        return ok(accounts);
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async sharingCodesFor(accounts: readonly OwnerKey[]): Promise<Outcome<readonly (SharingCode | undefined)[], StoreError>> {
      try {
        const { rows } = await pool.query<{ code: string; owner_issuer: string; owner_subject: string }>(
          "select code, owner_issuer, owner_subject from account_sharing_code where tenant_id = $1 " +
            "and (owner_issuer, owner_subject) in (select * from unnest($2::text[], $3::text[]))",
          [tenantId, accounts.map((a) => a.issuer), accounts.map((a) => a.subject)],
        );
        const byAccount = new Map(rows.map((r) => [JSON.stringify([r.owner_issuer, r.owner_subject]), r.code] as const));
        return ok(accounts.map((a) => byAccount.get(JSON.stringify([a.issuer, a.subject]))));
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async loadAll(): Promise<Outcome<CatalogueRows, StoreError>> {
      try {
        const [packs, versions, epochs, pointers] = await Promise.all([
          pool.query<{ pack_id: string; owner_issuer: string; owner_subject: string; taken_down_seq: bigint | null; taken_down_at: Date | null }>(
            "select pack_id, owner_issuer, owner_subject, taken_down_seq, taken_down_at from pack where tenant_id = $1",
            [tenantId],
          ),
          pool.query<{ pack_id: string; version: string; change_seq: bigint; digest: string; body: JsonValue; source: "upload" | "import"; published_at: Date; receipt: StoredPublishReceipt | null }>(
            "select pack_id, version, change_seq, digest, body, source, published_at, receipt from pack_version " +
              "where tenant_id = $1 order by change_seq",
            [tenantId],
          ),
          pool.query<{ campaign_id: string; campaign_version: string; digest: string; stored: JsonValue; resolution_id: string; packs: PackRef[]; change_seq: bigint }>(
            "select campaign_id, campaign_version, digest, stored, resolution_id, packs, change_seq from content_epoch " +
              "where tenant_id = $1 order by change_seq, campaign_id",
            [tenantId],
          ),
          pool.query<{ campaign_id: string; state: "live" | "withdrawn"; campaign_version: string | null; change_seq: bigint }>(
            "select campaign_id, state, campaign_version, change_seq from campaign_pointer where tenant_id = $1",
            [tenantId],
          ),
        ]);
        return ok({
          packs: packs.rows.map((r) => ({
            packId: r.pack_id,
            owner: { issuer: r.owner_issuer, subject: r.owner_subject },
            takenDownSeq: r.taken_down_seq === null ? null : Number(r.taken_down_seq),
            takenDownAt: r.taken_down_at,
          })),
          versions: versions.rows.map((r) => ({
            packId: r.pack_id,
            version: r.version,
            changeSeq: Number(r.change_seq),
            digest: r.digest,
            body: r.body,
            source: r.source,
            publishedAt: r.published_at,
            ...(r.receipt === null ? {} : { receipt: r.receipt }),
          })),
          epochs: epochs.rows.map((r) => ({
            campaignId: r.campaign_id,
            campaignVersion: r.campaign_version,
            digest: r.digest,
            stored: r.stored,
            resolutionId: r.resolution_id,
            packs: r.packs,
            changeSeq: Number(r.change_seq),
          })),
          pointers: pointers.rows.map((r) => ({
            campaignId: r.campaign_id,
            state: r.state,
            campaignVersion: r.campaign_version,
            changeSeq: Number(r.change_seq),
          })),
        });
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async commit(change: CatalogueChange): Promise<Outcome<CommittedChange, CommitFailure>> {
      let client: PoolClient | undefined;
      let committing = false;
      try {
        client = await pool.connect();
        const tx = client;
        await tx.query("begin");
        const seq = await tx.query<{ seq: bigint; at: Date }>(
          "select nextval('catalogue_change_seq') as seq, now() as at",
        );
        const changeSeq = Number(seq.rows[0]?.seq);
        const committedAt = seq.rows[0]?.at as Date;
        if (change.kind === "take_down") {
          // The owner takes down any member's pack; only a pack row not already taken down is marked.
          const marked = await tx.query(
            "update pack set taken_down_seq = $3, taken_down_at = $4 where tenant_id = $1 and pack_id = $2 and taken_down_seq is null",
            [tenantId, change.packId, changeSeq, committedAt],
          );
          if (marked.rowCount === 0) {
            await tx.query("rollback");
            return err({ kind: "refused", error: { code: "IdCollision" } });
          }
        } else if (change.kind === "visibility") {
          const updated = await tx.query(
            "update pack_visibility set kind = $3, change_seq = $4, set_at = now() where tenant_id = $1 and pack_id = $2 " +
              "and exists (select 1 from pack where tenant_id = $1 and pack_id = $2 and owner_issuer = $5 and owner_subject = $6 " +
              "and taken_down_seq is null)",
            [tenantId, change.packId, change.visibility.kind, changeSeq, change.actor.issuer, change.actor.subject],
          );
          if (updated.rowCount === 0) {
            await tx.query("rollback");
            return err({ kind: "refused", error: { code: "IdCollision" } });
          }
          await tx.query("delete from pack_audience where tenant_id = $1 and pack_id = $2", [tenantId, change.packId]);
          if (change.visibility.kind === "shared") {
            for (const member of change.visibility.named) {
              await tx.query(
                "insert into pack_audience (tenant_id, pack_id, member_issuer, member_subject) values ($1, $2, $3, $4) " +
                  "on conflict do nothing",
                [tenantId, change.packId, member.issuer, member.subject],
              );
            }
          }
        } else if (change.kind === "pin" || change.kind === "unpin") {
          const owned = await tx.query(
            "select 1 from pack where tenant_id = $1 and pack_id = $2 and owner_issuer = $3 and owner_subject = $4 and taken_down_seq is null",
            [tenantId, change.packId, change.actor.issuer, change.actor.subject],
          );
          if (owned.rowCount === 0) {
            await tx.query("rollback");
            return err({ kind: "refused", error: { code: "IdCollision" } });
          }
          await tx.query("delete from pack_pin where tenant_id = $1 and pack_id = $2", [tenantId, change.packId]);
          if (change.version !== null) {
            await tx.query("insert into pack_pin (tenant_id, pack_id, version, change_seq) values ($1, $2, $3, $4)", [
              tenantId,
              change.packId,
              change.version,
              changeSeq,
            ]);
          }
        } else if (change.kind === "publish") {
          const added = await tx.query(
            "insert into pack (tenant_id, pack_id, owner_issuer, owner_subject, created_at) " +
              "values ($1, $2, $3, $4, now()) on conflict do nothing",
            [tenantId, change.packId, change.actor.issuer, change.actor.subject],
          );
          // The activation refuses another account's pack id first (invariant 134), and a
          // taken-down one (invariant 147); this keeps a version from ever landing under either, as
          // the in-memory store does.
          const owned = await tx.query(
            "select 1 from pack where tenant_id = $1 and pack_id = $2 and owner_issuer = $3 and owner_subject = $4 and taken_down_seq is null",
            [tenantId, change.packId, change.actor.issuer, change.actor.subject],
          );
          if (owned.rowCount === 0) {
            await tx.query("rollback");
            return err({ kind: "refused", error: { code: "IdCollision" } });
          }
          // A new pack is public unless it says otherwise; a new version leaves visibility alone.
          if (added.rowCount === 1) {
            const visibility = change.visibility ?? { kind: "public" };
            await tx.query(
              "insert into pack_visibility (tenant_id, pack_id, kind, change_seq, set_at) values ($1, $2, $3, $4, now())",
              [tenantId, change.packId, visibility.kind, changeSeq],
            );
            if (visibility.kind === "shared") {
              for (const member of visibility.named) {
                await tx.query(
                  "insert into pack_audience (tenant_id, pack_id, member_issuer, member_subject) values ($1, $2, $3, $4) " +
                    "on conflict do nothing",
                  [tenantId, change.packId, member.issuer, member.subject],
                );
              }
            }
          }
          await tx.query(
            "insert into pack_version (tenant_id, pack_id, version, change_seq, digest, body, source, published_at, receipt) " +
              "values ($1, $2, $3, $4, $5, $6::jsonb, $7, now(), $8::jsonb)",
            [
              tenantId,
              change.packId,
              change.version,
              changeSeq,
              change.digest,
              JSON.stringify(change.body),
              change.source,
              change.receipt === undefined ? null : JSON.stringify(change.receipt),
            ],
          );
        }
        await tx.query(
          "insert into catalogue_change (tenant_id, change_seq, kind, pack_id, version, actor_issuer, actor_subject, committed_at) " +
            "values ($1, $2, $3, $4, $5, $6, $7, now())",
          [tenantId, changeSeq, change.kind, change.packId, "version" in change ? change.version : null, change.actor.issuer, change.actor.subject],
        );
        for (const epoch of change.epochs) {
          await tx.query(
            "insert into content_epoch (tenant_id, campaign_id, campaign_version, digest, stored, resolution_id, packs, change_seq, created_at) " +
              "values ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8, now())",
            [
              tenantId,
              epoch.campaignId,
              epoch.campaignVersion,
              epoch.digest,
              JSON.stringify(epoch.stored),
              epoch.resolutionId,
              JSON.stringify(epoch.packs),
              changeSeq,
            ],
          );
        }
        for (const pointer of change.pointers) {
          await tx.query(
            "insert into campaign_pointer (tenant_id, campaign_id, state, campaign_version, change_seq) values ($1, $2, $3, $4, $5) " +
              "on conflict (tenant_id, campaign_id) do update set state = excluded.state, " +
              "campaign_version = excluded.campaign_version, change_seq = excluded.change_seq",
            [tenantId, pointer.campaignId, pointer.state, pointer.campaignVersion, changeSeq],
          );
        }
        for (const gone of change.classPointerDeletes ?? []) {
          await tx.query("delete from class_pointer where tenant_id = $1 and class_id = $2 and campaign_id = $3", [
            tenantId,
            gone.classId,
            gone.campaignId,
          ]);
        }
        for (const pointer of change.classPointers ?? []) {
          await tx.query(
            "insert into class_pointer (tenant_id, class_id, campaign_id, state, campaign_version, change_seq) " +
              "values ($1, $2, $3, $4, $5, $6) on conflict (tenant_id, class_id, campaign_id) do update set " +
              "state = excluded.state, campaign_version = excluded.campaign_version, change_seq = excluded.change_seq",
            [tenantId, pointer.classId, pointer.campaignId, pointer.state, pointer.campaignVersion, changeSeq],
          );
        }
        committing = true;
        await tx.query("commit");
        return ok({ changeSeq, committedAt });
      } catch (error) {
        // A commit whose connection dropped may have committed: its outcome is unknown, and only a
        // reload can say (`design/g4/20-contract.md`, *Error semantics*, `outcome_unknown`).
        if (committing && connectionLost(error)) return err({ kind: "outcome_unknown" });
        if (client) await client.query("rollback").catch(() => {});
        return err({ kind: "refused", error: classifyStoreError(error, "other") });
      } finally {
        client?.release();
      }
    },

    async liveCount(publisher: OwnerKey): Promise<Outcome<number, StoreError>> {
      try {
        const { rows } = await pool.query<{ n: number }>(
          "select count(*)::int as n from pack " +
            "where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3 and taken_down_seq is null",
          [tenantId, publisher.issuer, publisher.subject],
        );
        return ok(rows[0]?.n ?? 0);
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async findStart(owner: OwnerKey, idempotencyKey: string): Promise<Outcome<LedgerEntry | undefined, StoreError>> {
      try {
        const { rows } = await pool.query<{ session_id: string; campaign_id: string; month: string; started_at: Date }>(
          "select session_id, campaign_id, month::text as month, started_at from session_start " +
            "where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3 and idempotency_key = $4",
          [tenantId, owner.issuer, owner.subject, idempotencyKey],
        );
        const row = rows[0];
        return ok(row === undefined ? undefined : { sessionId: row.session_id, campaignId: row.campaign_id, month: row.month, startedAt: row.started_at });
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async setLabel(label: VersionLabel, actor: OwnerKey): Promise<Outcome<number, StoreError>> {
      let client: PoolClient | undefined;
      try {
        client = await pool.connect();
        await client.query("begin");
        const seq = await client.query<{ seq: bigint }>("select nextval('catalogue_change_seq') as seq");
        const changeSeq = Number(seq.rows[0]?.seq);
        await client.query(
          "insert into catalogue_change (tenant_id, change_seq, kind, pack_id, version, actor_issuer, actor_subject, committed_at) " +
            "values ($1, $2, 'deprecation', $3, $4, $5, $6, now())",
          [tenantId, changeSeq, label.packId, label.version, actor.issuer, actor.subject],
        );
        await client.query(
          "insert into version_label (tenant_id, pack_id, version, deprecated, note, change_seq) values ($1, $2, $3, $4, $5, $6) " +
            "on conflict (tenant_id, pack_id, version) do update " +
            "set deprecated = excluded.deprecated, note = excluded.note, change_seq = excluded.change_seq",
          [tenantId, label.packId, label.version, label.deprecated, label.note, changeSeq],
        );
        await client.query("commit");
        return ok(changeSeq);
      } catch (error) {
        if (client) await client.query("rollback").catch(() => {});
        return err(classifyStoreError(error, "other"));
      } finally {
        client?.release();
      }
    },

    // The month is the database clock's, by the expression the start gate writes (invariant 186).
    async startsThisMonth(account: OwnerKey): Promise<Outcome<number, StoreError>> {
      try {
        const { rows } = await pool.query<{ n: number }>(
          "select count(*)::int as n from session_start " +
            "where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3 " +
            "and month = date_trunc('month', now() at time zone 'utc')::date",
          [tenantId, account.issuer, account.subject],
        );
        return ok(Number(rows[0]?.n ?? 0));
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async limits(account: OwnerKey): Promise<Outcome<Limits, StoreError>> {
      try {
        return ok(await readLimits(pool, tenantId, defaults, account));
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async setOverride(account: OwnerKey, override: LimitOverride): Promise<Outcome<void, StoreError>> {
      try {
        if (override.packsLive === null && override.sessionsPerMonth === null) {
          await pool.query(
            "delete from account_limit where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3",
            [tenantId, account.issuer, account.subject],
          );
        } else {
          await pool.query(
            "insert into account_limit (tenant_id, owner_issuer, owner_subject, packs_live, sessions_per_month, set_at) " +
              "values ($1, $2, $3, $4, $5, now()) " +
              "on conflict (tenant_id, owner_issuer, owner_subject) do update " +
              "set packs_live = excluded.packs_live, sessions_per_month = excluded.sessions_per_month, set_at = excluded.set_at",
            [tenantId, account.issuer, account.subject, override.packsLive, override.sessionsPerMonth],
          );
        }
        return ok(undefined);
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async suspended(account: OwnerKey): Promise<Outcome<boolean, StoreError>> {
      try {
        const { rows } = await pool.query(
          "select 1 from publishing_suspension where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3",
          [tenantId, account.issuer, account.subject],
        );
        return ok(rows.length > 0);
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async setSuspended(account: OwnerKey, suspended: boolean): Promise<Outcome<void, StoreError>> {
      try {
        await pool.query(
          suspended
            ? "insert into publishing_suspension (tenant_id, owner_issuer, owner_subject, suspended_at) values ($1, $2, $3, now()) " +
                "on conflict (tenant_id, owner_issuer, owner_subject) do nothing"
            : "delete from publishing_suspension where tenant_id = $1 and owner_issuer = $2 and owner_subject = $3",
          [tenantId, account.issuer, account.subject],
        );
        return ok(undefined);
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async addReport(report: NewReport): Promise<Outcome<ReportEntry, StoreError>> {
      try {
        // A repeat meets `pack_report_once_per_reporter` and inserts nothing; the first row answers.
        await pool.query(
          "insert into pack_report (tenant_id, report_id, pack_id, version, reporter_issuer, reporter_subject, text, reported_at) " +
            "values ($1, $2, $3, $4, $5, $6, $7, $8) " +
            "on conflict (tenant_id, reporter_issuer, reporter_subject, pack_id, coalesce(version, '')) do nothing",
          [tenantId, report.reportId, report.packId, report.version, report.reporter.issuer, report.reporter.subject, report.text, report.reportedAt],
        );
        const { rows } = await pool.query<ReportRow>(
          `select ${REPORT_COLUMNS} from pack_report where tenant_id = $1 and reporter_issuer = $2 and reporter_subject = $3 ` +
            "and pack_id = $4 and coalesce(version, '') = coalesce($5::text, '')",
          [tenantId, report.reporter.issuer, report.reporter.subject, report.packId, report.version],
        );
        const first = rows[0];
        if (first === undefined) return err({ code: "StatementFailed" });
        return ok(reportEntry(first));
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async listReports(): Promise<Outcome<readonly ReportEntry[], StoreError>> {
      try {
        const { rows } = await pool.query<ReportRow>(
          `select ${REPORT_COLUMNS} from pack_report where tenant_id = $1 order by reported_at, report_id`,
          [tenantId],
        );
        return ok(rows.map(reportEntry));
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async importRecord(source: string): Promise<Outcome<ImportRecord | undefined, StoreError>> {
      try {
        const { rows } = await pool.query<{ manifest_digest: string | null; checked_at: Date; outcome: ImportReport }>(
          "select manifest_digest, checked_at, outcome from content_import where tenant_id = $1 and source = $2",
          [tenantId, source],
        );
        const row = rows[0];
        if (row === undefined) return ok(undefined);
        return ok({ source, manifestDigest: row.manifest_digest, checkedAt: row.checked_at, outcome: row.outcome });
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },

    async writeImportRecord(record: ImportRecord): Promise<Outcome<void, StoreError>> {
      try {
        await pool.query(
          "insert into content_import (tenant_id, source, manifest_digest, checked_at, outcome) values ($1, $2, $3, $4, $5) " +
            "on conflict (tenant_id, source) do update set manifest_digest = excluded.manifest_digest, " +
            "checked_at = excluded.checked_at, outcome = excluded.outcome",
          [tenantId, record.source, record.manifestDigest, record.checkedAt, JSON.stringify(record.outcome)],
        );
        return ok(undefined);
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },
  };
}

const REPORT_COLUMNS = "report_id, pack_id, version, reporter_issuer, reporter_subject, text, reported_at";

interface ReportRow {
  readonly report_id: string;
  readonly pack_id: string;
  readonly version: string | null;
  readonly reporter_issuer: string;
  readonly reporter_subject: string;
  readonly text: string;
  readonly reported_at: Date;
}

const reportEntry = (row: ReportRow): ReportEntry => ({
  reportId: row.report_id,
  packId: row.pack_id,
  version: row.version,
  reporter: { issuer: row.reporter_issuer, subject: row.reporter_subject },
  text: row.text,
  reportedAt: row.reported_at.toISOString(),
});

// ---------------------------------------------------------------------------- openDurableStore

/** `defaults` are the configured default limits (invariant 164). Omitted, every limit is zero, so a
 *  guarded start refuses rather than meters nothing: only proofs that never start through the gate
 *  leave it out. */
export async function openDurableStore(
  configuration: DurableStoreConfiguration,
  engineVersion: SemanticVersion,
  defaults: Limits = { packsLive: 0, sessionsPerMonth: 0 },
): Promise<Outcome<DurableStore, StoreError>> {
  const schema = configuration.connection.schema;
  const poolConfig: PoolConfig = {
    connectionString: configuration.connection.connectionString,
    max: configuration.connection.poolSize,
    connectionTimeoutMillis: configuration.connection.connectTimeoutMs,
    types: BIGINT_VERSION_TYPES,
    ...(schema !== null
      ? { options: `-c search_path=${quoteIdentifier(schema as unknown as string)},public` }
      : {}),
  };
  const pool = new Pool(poolConfig);
  // Background errors on an idle client (the server restarting, a dropped connection) must not
  // crash the process — a request that then reaches into a broken pool surfaces its own
  // `Unreachable` classification instead.
  pool.on("error", () => {});

  let probe: PoolClient;
  try {
    probe = await pool.connect();
  } catch {
    await pool.end().catch(() => {});
    return err({ code: "Unreachable" });
  }

  // S3.13: asserted rather than inherited. At `repeatable read` or `serializable` the guarded
  // update raises a serialization failure instead of reporting zero rows, and every conflict would
  // arrive as `storage_failure` — the one criterion this mechanism exists to serve, defeated by
  // configuration. This is the first and, on failure, only statement issued.
  let isolationLevel: string;
  try {
    const { rows } = await probe.query<{ level: string }>(
      "select current_setting('transaction_isolation') as level",
    );
    isolationLevel = String(rows[0]?.level ?? "");
  } catch {
    probe.release();
    await pool.end().catch(() => {});
    return err({ code: "Unreachable" });
  }
  probe.release();

  if (isolationLevel.toLowerCase() !== "read committed") {
    await pool.end().catch(() => {});
    return err({ code: "IsolationLevelUnsupported", isolationLevel });
  }

  const tenantId = IMPLICIT_TENANT_ID;
  const { bounds, readWritePauseMs } = configuration;

  function persistence(owner: OwnerKey, guard?: StartGuard): SessionPersistence {
    const versions = createReadVersionMap();
    // Only create-session's first write is guarded (invariant 151), and only once.
    let guardPending = guard !== undefined;
    return {
      sessions: {
        get: async (sessionId: string): Promise<StoredSessionRecord | undefined> => {
          const statement = sessionSelectStatement(tenantId, owner, sessionId);
          let result;
          try {
            result = await pool.query(statement.text, statement.values as unknown[]);
          } catch (error) {
            throw new Error("durable session read failed", { cause: classifyStoreError(error, "other") });
          }
          if (result.rows.length === 0) return undefined;
          const rawRow = result.rows[0] as Record<string, unknown>;
          const invalidColumn = firstInvalidSessionColumn(rawRow);
          if (invalidColumn !== null) {
            throw new Error("durable session read failed", { cause: { code: "RowUndeserializable", column: invalidColumn } });
          }
          const row = toSessionRow(rawRow as unknown as RawSessionRow);
          versions.record(sessionId, row.version);
          return toStoredSessionRecord(row);
        },
        put: async (record: StoredSessionRecord): Promise<void> => {
          const input: SessionRowInput = {
            sessionId: record.sessionId,
            blob: record.blob,
            audience: record.audience,
            attemptCounter: record.attemptCounter,
            replayCompatible: record.replayCompatible,
            engineCreatedAt: record.createdAt as EngineInstant,
            engineUpdatedAt: record.updatedAt as EngineInstant,
            profileId: record.profileId ?? null,
            revision: record.revision,
            initialization: initializationColumn(record.initialization),
          };
          if (guard !== undefined && guardPending && versions.observed(record.sessionId) === undefined) {
            guardPending = false;
            const started = await guardedSessionInsert(
              pool,
              tenantId,
              owner,
              engineVersion,
              bounds.sessionIdleTtlSeconds,
              defaults,
              guard,
              input,
            );
            if (!started.ok) throw new Error("durable session start refused", { cause: started.error });
            versions.record(record.sessionId, 1n as SessionRowVersion);
            return;
          }
          const outcome = await writeSessionRow(
            pool,
            tenantId,
            owner,
            engineVersion,
            bounds.sessionIdleTtlSeconds,
            readWritePauseMs,
            versions,
            input,
          );
          if (!outcome.ok) {
            throw new Error("durable session write failed", { cause: outcome.error });
          }
          if (outcome.value !== "applied") {
            throw conflictError(outcome.value);
          }
        },
        // Unlike `saves.delete`, a session that is already gone refuses too (engine §7.4), so zero
        // rows needs no re-read.
        delete: async (sessionId: string, expectedRevision: number): Promise<void> => {
          const statement = sessionDeleteStatement(tenantId, owner, sessionId, expectedRevision);
          let affected: number;
          try {
            const result = await pool.query(statement.text, statement.values as unknown[]);
            affected = result.rowCount ?? 0;
          } catch (error) {
            throw new Error("durable session delete failed", { cause: classifyStoreError(error, "other") });
          }
          if (affected === 0) throw sessionDeleteConflictError();
        },
      },
      saves: {
        get: async (saveId: string): Promise<StoredSaveRecord | undefined> => {
          const statement = saveSelectStatement(tenantId, owner, saveId);
          let result;
          try {
            result = await pool.query(statement.text, statement.values as unknown[]);
          } catch (error) {
            throw new Error("durable save read failed", { cause: classifyStoreError(error, "other") });
          }
          if (result.rows.length === 0) return undefined;
          const rawRow = result.rows[0] as Record<string, unknown>;
          const invalidColumn = firstInvalidSaveColumn(rawRow);
          if (invalidColumn !== null) {
            throw new Error("durable save read failed", { cause: { code: "RowUndeserializable", column: invalidColumn } });
          }
          return toStoredSaveRecord(toSaveRow(rawRow as unknown as RawSaveRow));
        },
        put: async (record: StoredSaveRecord): Promise<void> => {
          const input: SaveRowInput = {
            saveId: record.saveId,
            campaignId: record.campaignId,
            blob: record.blob,
            savedAt: record.savedAt as EngineInstant,
            savedAtSeq: record.savedAtSeq,
            audience: record.audience,
            profileId: record.profileId ?? null,
            initialization: initializationColumn(record.initialization),
          };
          const statement = saveUpsertStatement(tenantId, owner, input, engineVersion, bounds.saveTtlSeconds);
          let affected: number;
          try {
            const result = await pool.query(statement.text, statement.values as unknown[]);
            affected = result.rowCount ?? 0;
          } catch (error) {
            throw new Error("durable save write failed", { cause: classifyStoreError(error, "other") });
          }
          // Zero rows is the owner guard refusing to overwrite another owner's save under the same
          // id: never a row this owner can be told exists (invariant 115).
          if (affected === 0) {
            throw new Error("durable save write failed", { cause: { code: "IdCollision" } });
          }
        },
        listByProfile: async (profileId: string): Promise<readonly StoredSaveRecord[]> => {
          const statement = saveListByProfileStatement(tenantId, owner, profileId);
          let result;
          try {
            result = await pool.query(statement.text, statement.values as unknown[]);
          } catch (error) {
            throw new Error("durable save list failed", { cause: classifyStoreError(error, "other") });
          }
          return result.rows.map((rawRow) => {
            const invalidColumn = firstInvalidSaveColumn(rawRow as Record<string, unknown>);
            if (invalidColumn !== null) {
              throw new Error("durable save list failed", { cause: { code: "RowUndeserializable", column: invalidColumn } });
            }
            return toStoredSaveRecord(toSaveRow(rawRow as unknown as RawSaveRow));
          });
        },
        // Conditional (engine `04-core.md` §7.4): `saveDeleteStatement`'s own `saved_at = $3`
        // predicate is the compare-and-delete. Zero rows affected is never assumed to be a
        // mismatch — the id may simply never have existed, which `checkSavesDelete` (S13.6)
        // requires stay a no-op — so a zero-rows result is reclassified by existence, the same
        // shape `writeSessionRow`'s own zero-rows re-read takes: still there (so the predicate
        // failed to match) throws the conflict brand; gone (or never was) returns normally.
        delete: async (saveId: string, expectedSavedAt: string): Promise<void> => {
          const statement = saveDeleteStatement(tenantId, owner, saveId, expectedSavedAt as EngineInstant);
          let affected: number;
          try {
            const result = await pool.query(statement.text, statement.values as unknown[]);
            affected = result.rowCount ?? 0;
          } catch (error) {
            throw new Error("durable save delete failed", { cause: classifyStoreError(error, "other") });
          }
          if (affected > 0) return;

          // A re-read that itself fails is classified the same way `writeSessionRow`'s own
          // zero-rows re-read is (S3.6): the conflict brand, never a `StoreError` — the delete's
          // zero rows has already established the one fact a caller acts on (something about the
          // precondition no longer held), and a broken re-read cannot un-establish it.
          try {
            const exists = saveExistsStatement(tenantId, owner, saveId);
            const { rows } = await pool.query(exists.text, exists.values as unknown[]);
            if (rows.length === 0) return;
          } catch {
            throw saveDeleteConflictError();
          }
          throw saveDeleteConflictError();
        },
      },
    };
  }

  function profiles(owner: OwnerKey): ProfileStore {
    return {
      async load(profileId: string) {
        // The `profile` row alone — not joined with either mirror below, so a profile with zero
        // achievements or zero terminals is zero rows from those queries, never a row of nulls to
        // filter back out. Every error on this read — including a connectivity failure, which the
        // port gives no channel to distinguish from a shape problem — folds into `profile_corrupt`,
        // per `20-contract.md`'s three-warning vocabulary for `load`.
        let profileRows;
        try {
          profileRows = await pool.query<RawProfileRow>(
            "select tenant_id, profile_id, format_version, row_created_at, row_updated_at " +
              "from profile where tenant_id = $1 and profile_id = $2 and owner_issuer = $3 and owner_subject = $4",
            [tenantId, profileId, owner.issuer, owner.subject],
          );
        } catch {
          return corruptProfileResult(profileId);
        }
        if (profileRows.rows.length === 0) {
          return {
            profile: { formatVersion: 3, profileId, achievements: [], terminals: [], kindData: [] },
            warnings: [{ code: "profile_missing", profileId }],
          };
        }
        // S13.3: `ProfileStore.load` has no error channel, so a column widened to hold a value its
        // declared type cannot is folded into `profile_corrupt` here rather than thrown as
        // `StoreError.RowUndeserializable` — that variant exists for ports (`sessions.get`,
        // `saves.get`) that do have one. Checked before the mapping below, so every cast in
        // `toProfileRow` is an assertion about a validated row.
        const firstRow = profileRows.rows[0];
        if (firstRow === undefined || firstInvalidProfileColumn(firstRow as unknown as Record<string, unknown>) !== null) {
          return corruptProfileResult(profileId);
        }

        const profileRow = toProfileRow(firstRow);
        // `formatVersion` migrates 1 → 3 and 2 → 3, and both migrations are total (engine `04-core.md`
        // §7.1: "no field is renamed, removed or re-typed"): a version-1 profile never had a
        // `profile_terminal` row, and neither a version-1 nor a version-2 profile ever had a
        // `profile_kind_data` row, so reading either back as `formatVersion: 3` with whatever the
        // queries below return (empty, for that profile) *is* the migration — nothing to transform.
        // `3` is accepted though this release never writes it (see `save`): reading it first is what
        // lets the next release write it. Any other stored value is a format this release cannot read,
        // and stays `profile_corrupt`.
        if (profileRow.formatVersion !== 1 && profileRow.formatVersion !== 2 && profileRow.formatVersion !== 3) {
          return corruptProfileResult(profileId);
        }

        // Three more queries, not one joined across them — see `RawProfileRow`'s own comment: a query
        // joining the mirrors would cross-product one profile's rows in each. Run together since none
        // depends on another.
        let achievementRows, terminalRows, kindDataRows;
        try {
          [achievementRows, terminalRows, kindDataRows] = await Promise.all([
            pool.query<RawProfileAchievementRow>(
              "select tenant_id, profile_id, campaign_id, achievement_id, row_created_at " +
                "from profile_achievement where tenant_id = $1 and profile_id = $2 and owner_issuer = $3 and owner_subject = $4",
              [tenantId, profileId, owner.issuer, owner.subject],
            ),
            pool.query<RawProfileTerminalRow>(
              "select tenant_id, profile_id, campaign_id, terminal_id, row_created_at " +
                "from profile_terminal where tenant_id = $1 and profile_id = $2 and owner_issuer = $3 and owner_subject = $4",
              [tenantId, profileId, owner.issuer, owner.subject],
            ),
            pool.query<RawProfileKindDataRow>(
              "select tenant_id, profile_id, kind_id, data_version, data, row_created_at, row_updated_at " +
                "from profile_kind_data where tenant_id = $1 and profile_id = $2 and owner_issuer = $3 and owner_subject = $4",
              [tenantId, profileId, owner.issuer, owner.subject],
            ),
          ]);
        } catch {
          return corruptProfileResult(profileId);
        }
        if (achievementRows.rows.some((row) => firstInvalidProfileAchievementColumn(row as unknown as Record<string, unknown>) !== null)) {
          return corruptProfileResult(profileId);
        }
        if (terminalRows.rows.some((row) => firstInvalidProfileTerminalColumn(row as unknown as Record<string, unknown>) !== null)) {
          return corruptProfileResult(profileId);
        }
        if (kindDataRows.rows.some((row) => firstInvalidProfileKindDataColumn(row as unknown as Record<string, unknown>) !== null)) {
          return corruptProfileResult(profileId);
        }

        const achievements = achievementRows.rows
          .map(toProfileAchievementRow)
          .map((row) => ({ campaignId: row.campaignId, achievementId: row.achievementId }));
        const terminals = terminalRows.rows
          .map(toProfileTerminalRow)
          .map((row) => ({ campaignId: row.campaignId, terminalId: row.terminalId }));
        const kindData = kindDataRows.rows
          .map(toProfileKindDataRow)
          .map((row): KindProfileRecord => ({ kindId: row.kindId, dataVersion: row.dataVersion, data: JSON.parse(row.data) as unknown }))
          .sort(compareKindId);
        return {
          profile: { formatVersion: 3, profileId, achievements, terminals, kindData },
          warnings: [],
        };
      },
      async save(profile) {
        try {
          // Stored as `2`, not `3`: this release is the read-support half of the two-step
          // (`design/g2/20-contract.md`, the `profile` table's *Migration story*). An instance still
          // on the previous release reads `1` and `2` only, so a `3` written here would read there as
          // `profile_corrupt` for the length of a rolling deploy. `kindData` lives in its own table,
          // which that release never queries, so `2` loses nothing — `load` above reads
          // `profile_kind_data` whatever the stored version. Writing `3` is the next release's step.
          await pool.query(
            "insert into profile (tenant_id, profile_id, format_version, row_updated_at, owner_issuer, owner_subject) " +
              "values ($1, $2, 2, now(), $3, $4) " +
              "on conflict (tenant_id, owner_issuer, owner_subject, profile_id) do update set format_version = 2, row_updated_at = now()",
            [tenantId, profile.profileId, owner.issuer, owner.subject],
          );
          // One batched insert via `unnest` per mirror, not one round trip per record.
          if (profile.achievements.length > 0) {
            await pool.query(
              "insert into profile_achievement (tenant_id, profile_id, campaign_id, achievement_id, owner_issuer, owner_subject) " +
                "select $1, $2, campaign_id, achievement_id, $5, $6 " +
                "from unnest($3::text[], $4::text[]) as achievement(campaign_id, achievement_id) " +
                "on conflict do nothing",
              [
                tenantId,
                profile.profileId,
                profile.achievements.map((achievement) => achievement.campaignId),
                profile.achievements.map((achievement) => achievement.achievementId),
                owner.issuer,
                owner.subject,
              ],
            );
          }
          if (profile.terminals.length > 0) {
            await pool.query(
              "insert into profile_terminal (tenant_id, profile_id, campaign_id, terminal_id, owner_issuer, owner_subject) " +
                "select $1, $2, campaign_id, terminal_id, $5, $6 " +
                "from unnest($3::text[], $4::text[]) as terminal(campaign_id, terminal_id) " +
                "on conflict do nothing",
              [
                tenantId,
                profile.profileId,
                profile.terminals.map((terminal) => terminal.campaignId),
                profile.terminals.map((terminal) => terminal.terminalId),
                owner.issuer,
                owner.subject,
              ],
            );
          }
          // Unlike the two mirrors above, a kind's record is *replaced*, not merely added: the engine
          // rewrites one kind's `data` per terminal (`upsertKindProfileData`), so the stored row takes
          // the saved value. Kinds the saved profile does not carry are kept, the same additive rule
          // the mirrors follow — the engine never removes a kind's record.
          if (profile.kindData.length > 0) {
            await pool.query(
              "insert into profile_kind_data (tenant_id, profile_id, kind_id, data_version, data, owner_issuer, owner_subject) " +
                "select $1, $2, kind_id, data_version, data, $6, $7 " +
                "from unnest($3::text[], $4::integer[], $5::text[]) as kind_data(kind_id, data_version, data) " +
                "on conflict (tenant_id, owner_issuer, owner_subject, profile_id, kind_id) do update set " +
                "data_version = excluded.data_version, data = excluded.data, row_updated_at = now()",
              [
                tenantId,
                profile.profileId,
                profile.kindData.map((record) => record.kindId),
                profile.kindData.map((record) => record.dataVersion),
                profile.kindData.map((record) => JSON.stringify(record.data)),
                owner.issuer,
                owner.subject,
              ],
            );
          }
          return { ok: true, warnings: [] };
        } catch {
          return profileWriteFailedResult(profile.profileId);
        }
      },
    };
  }

  // Process-lived (G2 invariant 69): one probe for the store's lifetime, told the owner on every
  // call rather than rebuilt per request (invariant 116).
  const lifecycle: OwnedLifecycleProbe = {
    async session(owner: OwnerKey, sessionId: string): Promise<Outcome<LifecycleState, StoreError>> {
      const statement = sessionLifecycleStatement(tenantId, owner, sessionId);
      try {
        const { rows } = await pool.query<{ live: boolean }>(statement.text, statement.values as unknown[]);
        if (rows.length === 0) return ok("absent");
        return ok(rows[0]?.live ? "live" : "expired");
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },
    async save(owner: OwnerKey, saveId: string): Promise<Outcome<LifecycleState, StoreError>> {
      const statement = saveLifecycleStatement(tenantId, owner, saveId);
      try {
        const { rows } = await pool.query<{ live: boolean }>(statement.text, statement.values as unknown[]);
        if (rows.length === 0) return ok("absent");
        return ok(rows[0]?.live ? "live" : "expired");
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },
  };

  function account(owner: OwnerKey): AccountStore {
    return {
      async listSaves(): Promise<Outcome<readonly AccountSaveEntry[], StoreError>> {
        const statement = accountSavesStatement(tenantId, owner);
        let result;
        try {
          result = await pool.query(statement.text, statement.values as unknown[]);
        } catch (error) {
          return err(classifyStoreError(error, "other"));
        }
        const entries: AccountSaveEntry[] = [];
        for (const row of result.rows as Record<string, unknown>[]) {
          const invalidColumn = firstInvalidAccountSaveColumn(row);
          if (invalidColumn !== null) return err({ code: "RowUndeserializable", column: invalidColumn });
          entries.push({
            saveId: row["save_id"] as string,
            campaignId: row["campaign_id"] as string,
            profileId: row["profile_id"] as string | null,
            savedAtSeq: row["saved_at_seq"] as number,
            savedAt: (row["row_created_at"] as Date).toISOString(),
            expiresAt: (row["expires_at"] as Date).toISOString(),
          });
        }
        return ok(entries);
      },
      // One transaction on one checked-out client (invariant 120): a failure at any statement rolls
      // every earlier one back, so the owner's rows are all there or all gone. The `finally` release
      // is what keeps a failed deletion from holding a connection past its own failure.
      async deleteAll(): Promise<Outcome<void, StoreError>> {
        const statements = accountDeleteStatements(tenantId, owner);
        let client: PoolClient | undefined;
        let inFlight = "connect";
        try {
          client = await pool.connect();
          inFlight = "begin";
          await client.query("begin");
          for (const statement of statements) {
            inFlight = statement.text;
            await client.query(statement.text, statement.values as unknown[]);
          }
          inFlight = "commit";
          await client.query("commit");
          return ok(undefined);
        } catch (error) {
          if (client) await client.query("rollback").catch(() => {});
          return err(classifyStoreError(error, "other", inFlight));
        } finally {
          client?.release();
        }
      },
    };
  }

  const serialization: StoreSerializationHandle = {
    async snapshot(): Promise<StoreSerializationSnapshot> {
      // `collate "C"` (invariant 83): ordering by a locale-aware collation would make the ordered
      // blob set depend on the database image's locale, which is exactly the failure mode that
      // would present as a byte-identity failure for the wrong reason.
      const [sessions, saves] = await Promise.all([
        pool.query<{ session_id: string; blob: string }>(
          'select session_id, blob from session where tenant_id = $1 order by session_id collate "C"',
          [tenantId],
        ),
        pool.query<{ save_id: string; blob: string }>(
          'select save_id, blob from save where tenant_id = $1 order by save_id collate "C"',
          [tenantId],
        ),
      ]);
      return {
        sessions: sessions.rows.map((row) => ({ id: row.session_id, blob: row.blob })),
        saves: saves.rows.map((row) => ({ id: row.save_id, blob: row.blob })),
      };
    },
  };

  const storage: OwnerScopedStorage = { persistence, profiles, lifecycle, account };

  return ok({
    storage,
    catalogue: createDurableCatalogueStore(pool, tenantId, defaults),
    serialization,
    async check(): Promise<Outcome<void, StoreError>> {
      try {
        await pool.query("select 1");
        return ok(undefined);
      } catch (error) {
        return err(classifyStoreError(error, "other"));
      }
    },
    async sweepOnce(): Promise<Outcome<SweepResult, StoreError>> {
      // S13.4/S13.5: run under `LifecycleBounds.sweepStatementTimeoutMs`, on one checked-out
      // client rather than `pool.query`'s own auto-acquire-per-call — a `set local` inside a
      // transaction is session state, so both deletes must share the connection it was set on.
      // The `finally` release is what keeps a timed-out tick from holding a connection past its
      // own failure — with the pool sized to one, a serving request right after must still succeed.
      const statements = sweepStatements(tenantId, bounds.retentionHorizonSeconds);
      // `pool.connect()` itself is inside the `try`: a connect failure (the store unreachable, the
      // exact condition this tick is most likely to hit) must classify and return, on the same
      // footing as every statement failure below — not escape uncaught, which would also silently
      // stop `compose.ts`'s recursive `scheduleSweep()` from ever being called again (S4.9,
      // invariant 63).
      let client: PoolClient | undefined;
      // Which step is in flight, so a failure names the statement rather than only its class —
      // the design gives this tick's log line the whole of the sweep's observability, and
      // "StatementFailed" alone does not say whether it was the session delete or the save one.
      let inFlight = "connect";
      try {
        client = await pool.connect();
        inFlight = "begin";
        await client.query("begin");
        inFlight = "set local statement_timeout";
        await client.query(`set local statement_timeout = ${Math.trunc(bounds.sweepStatementTimeoutMs)}`);
        inFlight = statements.sessions.text;
        const sessions = await client.query(statements.sessions.text, statements.sessions.values as unknown[]);
        inFlight = statements.saves.text;
        const saves = await client.query(statements.saves.text, statements.saves.values as unknown[]);
        inFlight = "commit";
        await client.query("commit");
        return ok({ sessionsRemoved: sessions.rowCount ?? 0, savesRemoved: saves.rowCount ?? 0 });
      } catch (error) {
        if (client) await client.query("rollback").catch(() => {});
        return err(classifyStoreError(error, "other", inFlight));
      } finally {
        client?.release();
      }
    },
    async close(): Promise<void> {
      await pool.end();
    },
  });
}
