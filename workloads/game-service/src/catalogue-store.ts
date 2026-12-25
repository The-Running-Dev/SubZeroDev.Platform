/**
 * The in-memory catalogue store and start ledger (G4, `design/20-contract.md`, "Catalogue,
 * activation and the start gate"). The durable pair lives in `store.ts`, beside the pool it shares.
 *
 * Both are total: the in-memory configuration has no database, so `quota_unavailable` and
 * `outcome_unknown` are declared and unreachable here, as `storage_failure` already is for the
 * in-memory session maps.
 */
import { err, ok } from "./types.js";
import { newSharingCode, SHARING_CODE_ATTEMPTS, sortedVisibility } from "./visibility.js";
import type {
  CatalogueChange,
  CatalogueRows,
  CatalogueStore,
  ClassPointer,
  CommitFailure,
  CommittedChange,
  EpochRow,
  ImportRecord,
  LedgerEntry,
  Limits,
  LimitOverride,
  NewReport,
  Outcome,
  OwnerKey,
  PackPin,
  PackRow,
  PackVersionRow,
  PointerRow,
  ReportEntry,
  SharingCode,
  StartGuard,
  StoreError,
  VersionLabel,
  Visibility,
  VisibilityRows,
} from "./types.js";

function ownerKey(owner: OwnerKey): string {
  return JSON.stringify([owner.issuer, owner.subject]);
}

/** The process clock's UTC month, `YYYY-MM-01`, and the instant the next one starts. The durable
 *  store reads the database clock instead (invariant 153); the in-memory store has no other. */
export function utcMonth(now: Date): { readonly month: string; readonly resetsAt: Date } {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    month: `${String(year).padStart(4, "0")}-${String(month + 1).padStart(2, "0")}-01`,
    resetsAt: new Date(Date.UTC(year, month + 1, 1)),
  };
}

export interface InMemoryLedger {
  /**
   * The guarded first write (invariant 150), synchronous end to end so no other start interleaves
   * between the check and the insert: checks the owner's count this month against `limit`, then
   * runs `insert` and appends the ledger entry. At the limit it records the refusal on the guard
   * and throws, and nothing is written. A throw from `insert` appends nothing.
   */
  start(guard: StartGuard, sessionId: string, limit: number, insert: () => void): void;
  /** The entry a fresh start under `idempotencyKey` appended for `owner`, if any (invariant 152). */
  find(owner: OwnerKey, idempotencyKey: string): LedgerEntry | undefined;
  count(owner: OwnerKey): number;
  /** The starts in the ledger's current UTC month: what the gate counts (invariant 186). */
  countThisMonth(owner: OwnerKey): number;
  entries(owner: OwnerKey): readonly LedgerEntry[];
}

export function createInMemoryLedger(clock: () => Date = () => new Date()): InMemoryLedger {
  const byOwner = new Map<string, LedgerEntry[]>();
  const byKey = new Map<string, LedgerEntry>();
  const keyOf = (owner: OwnerKey, idempotencyKey: string): string => JSON.stringify([owner.issuer, owner.subject, idempotencyKey]);
  const listFor = (owner: OwnerKey): LedgerEntry[] => {
    const key = ownerKey(owner);
    let list = byOwner.get(key);
    if (list === undefined) {
      list = [];
      byOwner.set(key, list);
    }
    return list;
  };
  return {
    start(guard, sessionId, limit, insert) {
      const now = clock();
      const { month, resetsAt } = utcMonth(now);
      const list = listFor(guard.owner);
      // A key already taken replays its start, as the durable store's re-read under the lock does.
      const held = guard.idempotencyKey === undefined ? undefined : byKey.get(keyOf(guard.owner, guard.idempotencyKey));
      if (held !== undefined) {
        guard.refusal = { kind: "duplicate", sessionId: held.sessionId, campaignId: held.campaignId };
        throw new Error("in-memory session start refused", { cause: { code: "StatementFailed", statement: "idempotency_key_taken" } });
      }
      const used = list.filter((entry) => entry.month === month).length;
      if (used >= limit) {
        guard.refusal = { kind: "limit_reached", limit, resetsAt };
        throw new Error("in-memory session start refused", { cause: { code: "StatementFailed", statement: "session_limit_reached" } });
      }
      insert();
      const entry: LedgerEntry = { sessionId, campaignId: guard.campaignId, month, startedAt: now };
      list.push(entry);
      if (guard.idempotencyKey !== undefined) byKey.set(keyOf(guard.owner, guard.idempotencyKey), entry);
    },
    find: (owner, idempotencyKey) => byKey.get(keyOf(owner, idempotencyKey)),
    count: (owner) => byOwner.get(ownerKey(owner))?.length ?? 0,
    countThisMonth(owner) {
      const { month } = utcMonth(clock());
      return byOwner.get(ownerKey(owner))?.filter((entry) => entry.month === month).length ?? 0;
    },
    entries: (owner) => [...(byOwner.get(ownerKey(owner)) ?? [])],
  };
}

export interface InMemoryCatalogueStore extends CatalogueStore {
  readonly ledger: InMemoryLedger;
  /** `limits` without the promise, for the synchronous guarded write. */
  limitsNow(owner: OwnerKey): Limits;
  setOverrideNow(owner: OwnerKey, override: LimitOverride): void;
}

export function createInMemoryCatalogueStore(defaults: Limits, drawCode: () => SharingCode = newSharingCode): InMemoryCatalogueStore {
  const packs = new Map<string, PackRow>();
  const versions: PackVersionRow[] = [];
  const epochs: EpochRow[] = [];
  const pointers = new Map<string, PointerRow>();
  const overrides = new Map<string, LimitOverride>();
  const suspensions = new Set<string>();
  const reports: ReportEntry[] = [];
  /** The first report per reporter, pack and version (`pack_report_once_per_reporter`). */
  const firstReports = new Map<string, ReportEntry>();
  const importRecords = new Map<string, ImportRecord>();
  let sequence = 0;
  const visibility = new Map<string, Visibility>();
  const pins: PackPin[] = [];
  const labels: VersionLabel[] = [];
  const classPointers: ClassPointer[] = [];
  const codes = new Map<string, { readonly account: OwnerKey; readonly code: SharingCode }>();
  const accountsByCode = new Map<SharingCode, OwnerKey>();

  const limitsNow = (owner: OwnerKey): Limits => {
    const override = overrides.get(ownerKey(owner));
    return {
      packsLive: override?.packsLive ?? defaults.packsLive,
      sessionsPerMonth: override?.sessionsPerMonth ?? defaults.sessionsPerMonth,
    };
  };

  const setOverrideNow = (owner: OwnerKey, override: LimitOverride): void => {
    if (override.packsLive === null && override.sessionsPerMonth === null) overrides.delete(ownerKey(owner));
    else overrides.set(ownerKey(owner), override);
  };

  const ledger = createInMemoryLedger();

  /** A change's epochs and pointers, under its sequence. */
  const record = (change: CatalogueChange, changeSeq: number): void => {
    for (const epoch of change.epochs) {
      epochs.push({ ...epoch, stored: structuredClone(epoch.stored), packs: [...epoch.packs], changeSeq });
    }
    for (const pointer of change.pointers) {
      pointers.set(pointer.campaignId, { ...pointer, changeSeq });
    }
    for (const gone of [...(change.classPointerDeletes ?? []), ...(change.classPointers ?? [])]) {
      const i = classPointers.findIndex((row) => row.classId === gone.classId && row.campaignId === gone.campaignId);
      if (i >= 0) classPointers.splice(i, 1);
    }
    for (const pointer of change.classPointers ?? []) classPointers.push({ ...pointer, changeSeq });
  };

  return {
    ledger,
    limitsNow,
    setOverrideNow,

    async setOverride(account: OwnerKey, override: LimitOverride): Promise<Outcome<void, StoreError>> {
      setOverrideNow(account, override);
      return ok(undefined);
    },

    async suspended(account: OwnerKey): Promise<Outcome<boolean, StoreError>> {
      return ok(suspensions.has(ownerKey(account)));
    },

    async setSuspended(account: OwnerKey, suspended: boolean): Promise<Outcome<void, StoreError>> {
      if (suspended) suspensions.add(ownerKey(account));
      else suspensions.delete(ownerKey(account));
      return ok(undefined);
    },

    async addReport(report: NewReport): Promise<Outcome<ReportEntry, StoreError>> {
      const key = `${ownerKey(report.reporter)} ${report.packId} ${report.version ?? ""}`;
      const first = firstReports.get(key);
      if (first !== undefined) return ok(first);
      const entry: ReportEntry = {
        reportId: report.reportId,
        packId: report.packId,
        version: report.version,
        reporter: { issuer: report.reporter.issuer, subject: report.reporter.subject },
        text: report.text,
        reportedAt: report.reportedAt.toISOString(),
      };
      firstReports.set(key, entry);
      reports.push(entry);
      return ok(entry);
    },

    async listReports(): Promise<Outcome<readonly ReportEntry[], StoreError>> {
      return ok([...reports]);
    },

    async importRecord(source: string): Promise<Outcome<ImportRecord | undefined, StoreError>> {
      const held = importRecords.get(source);
      return ok(held === undefined ? undefined : structuredClone(held));
    },

    async writeImportRecord(record: ImportRecord): Promise<Outcome<void, StoreError>> {
      importRecords.set(record.source, structuredClone(record));
      return ok(undefined);
    },

    async loadAll(): Promise<Outcome<CatalogueRows, StoreError>> {
      return ok({
        packs: [...packs.values()],
        versions: [...versions],
        epochs: [...epochs],
        pointers: [...pointers.values()],
      });
    },

    /** Synchronous after its first line, so the change is all-or-nothing as the durable
     *  transaction is. Only the constraints a publish or a take-down can meet are checked. */
    async commit(change: CatalogueChange): Promise<Outcome<CommittedChange, CommitFailure>> {
      const held = packs.get(change.packId);
      if (change.epochs.some((e) => epochs.some((h) => h.campaignId === e.campaignId && h.campaignVersion === e.campaignVersion))) {
        return err({ kind: "refused", error: { code: "IdCollision" } });
      }
      if (change.kind === "take_down") {
        // The owner takes down any member's pack; only a pack row not already taken down is marked.
        if (held === undefined || held.takenDownSeq !== null) return err({ kind: "refused", error: { code: "IdCollision" } });
        sequence += 1;
        const changeSeq = sequence;
        const committedAt = new Date();
        packs.set(change.packId, { ...held, takenDownSeq: changeSeq, takenDownAt: committedAt });
        record(change, changeSeq);
        return ok({ changeSeq, committedAt });
      }
      if (change.kind === "visibility") {
        if (held === undefined || ownerKey(held.owner) !== ownerKey(change.actor) || held.takenDownSeq !== null) {
          return err({ kind: "refused", error: { code: "IdCollision" } });
        }
        sequence += 1;
        visibility.set(change.packId, structuredClone(change.visibility));
        record(change, sequence);
        return ok({ changeSeq: sequence, committedAt: new Date() });
      }
      // Take-down and visibility have answered, so this is a pin or an unpin.
      if (change.kind !== "publish") {
        if (held === undefined || ownerKey(held.owner) !== ownerKey(change.actor) || held.takenDownSeq !== null) {
          return err({ kind: "refused", error: { code: "IdCollision" } });
        }
        sequence += 1;
        const i = pins.findIndex((pin) => pin.packId === change.packId);
        if (i >= 0) pins.splice(i, 1);
        if (change.version !== null) pins.push({ packId: change.packId, version: change.version });
        record(change, sequence);
        return ok({ changeSeq: sequence, committedAt: new Date() });
      }
      // A taken-down pack accepts no version (invariant 147).
      if (held !== undefined && (ownerKey(held.owner) !== ownerKey(change.actor) || held.takenDownSeq !== null)) {
        return err({ kind: "refused", error: { code: "IdCollision" } });
      }
      if (versions.some((row) => row.packId === change.packId && row.version === change.version)) {
        return err({ kind: "refused", error: { code: "IdCollision" } });
      }
      sequence += 1;
      const changeSeq = sequence;
      const committedAt = new Date();
      if (held === undefined) {
        packs.set(change.packId, { packId: change.packId, owner: change.actor, takenDownSeq: null, takenDownAt: null });
        // A new pack is public unless it says otherwise; a new version leaves visibility alone.
        visibility.set(change.packId, structuredClone(change.visibility ?? { kind: "public" }));
      }
      versions.push({
        packId: change.packId,
        version: change.version,
        changeSeq,
        digest: change.digest,
        body: structuredClone(change.body),
        source: change.source,
        publishedAt: committedAt,
        ...(change.receipt === undefined ? {} : { receipt: structuredClone(change.receipt) }),
      });
      record(change, changeSeq);
      return ok({ changeSeq, committedAt });
    },

    async liveCount(publisher: OwnerKey): Promise<Outcome<number, StoreError>> {
      const key = ownerKey(publisher);
      let live = 0;
      for (const row of packs.values()) if (row.takenDownSeq === null && ownerKey(row.owner) === key) live += 1;
      return ok(live);
    },

    async setLabel(label: VersionLabel): Promise<Outcome<number, StoreError>> {
      sequence += 1;
      const i = labels.findIndex((held) => held.packId === label.packId && held.version === label.version);
      if (i >= 0) labels.splice(i, 1);
      labels.push({ ...label });
      return ok(sequence);
    },

    async startsThisMonth(account: OwnerKey): Promise<Outcome<number, StoreError>> {
      return ok(ledger.countThisMonth(account));
    },

    async limits(account: OwnerKey): Promise<Outcome<Limits, StoreError>> {
      return ok(limitsNow(account));
    },

    async findStart(owner: OwnerKey, idempotencyKey: string): Promise<Outcome<LedgerEntry | undefined, StoreError>> {
      return ok(ledger.find(owner, idempotencyKey));
    },

    async loadVisibility(): Promise<Outcome<VisibilityRows, StoreError>> {
      const audiences = [...packs.values()].flatMap((pack) => {
        const held = visibility.get(pack.packId);
        return held === undefined
          ? []
          : [{ packId: pack.packId, publisher: pack.owner, visibility: held, takenDown: pack.takenDownSeq !== null }];
      });
      return ok(sortedVisibility({ audiences, pins, labels, classPointers }));
    },

    /** Synchronous end to end, so two calls for one account cannot draw two codes. */
    async getOrCreateSharingCode(account: OwnerKey): Promise<Outcome<SharingCode, StoreError>> {
      const key = ownerKey(account);
      const held = codes.get(key);
      if (held !== undefined) return ok(held.code);
      for (let attempt = 0; attempt < SHARING_CODE_ATTEMPTS; attempt += 1) {
        const code = drawCode();
        if (accountsByCode.has(code)) continue;
        const owner = { issuer: account.issuer, subject: account.subject };
        codes.set(key, { account: owner, code });
        accountsByCode.set(code, owner);
        return ok(code);
      }
      return err({ code: "IdCollision" });
    },

    async resolveSharingCodes(wanted: readonly SharingCode[]): Promise<Outcome<readonly OwnerKey[] | undefined, StoreError>> {
      const accounts: OwnerKey[] = [];
      for (const code of wanted) {
        const account = accountsByCode.get(code);
        if (account === undefined) return ok(undefined);
        accounts.push(account);
      }
      return ok(accounts);
    },

    async sharingCodesFor(accounts: readonly OwnerKey[]): Promise<Outcome<readonly (SharingCode | undefined)[], StoreError>> {
      return ok(accounts.map((account) => codes.get(ownerKey(account))?.code));
    },
  };
}
