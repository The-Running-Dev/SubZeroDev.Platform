/**
 * The in-memory catalogue store and start ledger (G4, `design/20-contract.md`, "Catalogue,
 * activation and the start gate"). The durable pair lives in `store.ts`, beside the pool it shares.
 *
 * Both are total: the in-memory configuration has no database, so `quota_unavailable` and
 * `outcome_unknown` are declared and unreachable here, as `storage_failure` already is for the
 * in-memory session maps.
 */
import { err, ok } from "./types.js";
import type {
  CatalogueChange,
  CatalogueRows,
  CatalogueStore,
  CommitFailure,
  CommittedChange,
  EpochRow,
  LedgerEntry,
  Limits,
  LimitOverride,
  Outcome,
  OwnerKey,
  PackRow,
  PackVersionRow,
  PointerRow,
  StartGuard,
  StoreError,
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
  count(owner: OwnerKey): number;
  entries(owner: OwnerKey): readonly LedgerEntry[];
}

export function createInMemoryLedger(clock: () => Date = () => new Date()): InMemoryLedger {
  const byOwner = new Map<string, LedgerEntry[]>();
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
      const used = list.filter((entry) => entry.month === month).length;
      if (used >= limit) {
        guard.refusal = { kind: "limit_reached", limit, resetsAt };
        throw new Error("in-memory session start refused", { cause: { code: "StatementFailed", statement: "session_limit_reached" } });
      }
      insert();
      list.push({ sessionId, campaignId: guard.campaignId, month, startedAt: now });
    },
    count: (owner) => byOwner.get(ownerKey(owner))?.length ?? 0,
    entries: (owner) => [...(byOwner.get(ownerKey(owner)) ?? [])],
  };
}

export interface InMemoryCatalogueStore extends CatalogueStore {
  readonly ledger: InMemoryLedger;
  /** `limits` without the promise, for the synchronous guarded write. */
  limitsNow(owner: OwnerKey): Limits;
  setOverrideNow(owner: OwnerKey, override: LimitOverride): void;
}

export function createInMemoryCatalogueStore(defaults: Limits): InMemoryCatalogueStore {
  const packs = new Map<string, PackRow>();
  const versions: PackVersionRow[] = [];
  const epochs: EpochRow[] = [];
  const pointers = new Map<string, PointerRow>();
  const overrides = new Map<string, LimitOverride>();
  let sequence = 0;

  const limitsNow = (owner: OwnerKey): Limits => {
    const override = overrides.get(ownerKey(owner));
    return {
      packsLive: override?.packsLive ?? defaults.packsLive,
      sessionsPerMonth: override?.sessionsPerMonth ?? defaults.sessionsPerMonth,
    };
  };

  return {
    ledger: createInMemoryLedger(),
    limitsNow,
    setOverrideNow(owner, override) {
      overrides.set(ownerKey(owner), override);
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
     *  transaction is. Only the constraints a publish can meet are checked. */
    async commit(change: CatalogueChange): Promise<Outcome<CommittedChange, CommitFailure>> {
      const held = packs.get(change.packId);
      if (held !== undefined && ownerKey(held.owner) !== ownerKey(change.actor)) {
        return err({ kind: "refused", error: { code: "IdCollision" } });
      }
      if (versions.some((row) => row.packId === change.packId && row.version === change.version)) {
        return err({ kind: "refused", error: { code: "IdCollision" } });
      }
      if (change.epochs.some((e) => epochs.some((h) => h.campaignId === e.campaignId && h.campaignVersion === e.campaignVersion))) {
        return err({ kind: "refused", error: { code: "IdCollision" } });
      }
      sequence += 1;
      const changeSeq = sequence;
      const committedAt = new Date();
      if (held === undefined) {
        packs.set(change.packId, { packId: change.packId, owner: change.actor, takenDownSeq: null, takenDownAt: null });
      }
      versions.push({
        packId: change.packId,
        version: change.version,
        changeSeq,
        digest: change.digest,
        body: structuredClone(change.body),
        source: change.source,
        publishedAt: committedAt,
      });
      for (const epoch of change.epochs) {
        epochs.push({ ...epoch, stored: structuredClone(epoch.stored), packs: [...epoch.packs], changeSeq });
      }
      for (const pointer of change.pointers) {
        pointers.set(pointer.campaignId, { ...pointer, changeSeq });
      }
      return ok({ changeSeq, committedAt });
    },

    async liveCount(publisher: OwnerKey): Promise<Outcome<number, StoreError>> {
      const key = ownerKey(publisher);
      let live = 0;
      for (const row of packs.values()) if (row.takenDownSeq === null && ownerKey(row.owner) === key) live += 1;
      return ok(live);
    },

    async limits(account: OwnerKey): Promise<Outcome<Limits, StoreError>> {
      return ok(limitsNow(account));
    },
  };
}
