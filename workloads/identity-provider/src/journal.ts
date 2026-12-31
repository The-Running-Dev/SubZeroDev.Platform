/**
 * The durable record of an owner operation on one account (decided 2026-11-30): an owner reset, or an
 * invitation (S16). Each is several admin requests that each commit on their own, so the coordinator
 * in `reset.ts` writes what it is about to do here before it does it, and a later command — in another
 * process, after a crash — continues from the record instead of from memory.
 *
 * The journal lives in a state directory the owner names (`--state DIR` or `IDP_STATE_DIR`), outside
 * the repository, one JSON file per operation. A record is replaced atomically (written beside, flushed,
 * renamed over, directory flushed where the platform allows), files are 0600 and directories 0700
 * (Windows ignores the modes). A record holds the account's UUID, salted fingerprints of its username
 * and address, the phase, and what was observed and removed; never a token, passkey, code, password or
 * action link. An invitation's record is written before its create request, so until Keycloak names
 * the new account its UUID is empty. A record written before invitations were journalled has no
 * `kind` and is read as a reset.
 *
 * One command at a time per account: a lock file per instance + realm + key, taken with an exclusive
 * create. A reset's key is the account's UUID. A new invitation holds its username's key while it
 * checks for pending operations and runs, and every command on an invitation holds the operation's
 * own key as well, since the account may not be known yet. A lock left by a process on this host that
 * is no longer running is broken; any other held lock refuses the command. This serializes commands that share one state directory, on one
 * machine. It does not serialize a second state directory, another laptop, or the Admin Console.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";

import { insideRepository } from "./backup.ts";

/**
 * Where an operation stands. The order is the order it moves through: a reset starts at `disable`,
 * an invitation at `create` and goes straight to `mail` once the account exists.
 */
export const PHASES = ["create", "disable", "revoke", "enable", "mail", "completed", "stopped"] as const;
export type Phase = (typeof PHASES)[number];

/** Phases an operation is still working through; one of these blocks a new operation on the account. */
export const PENDING: readonly Phase[] = ["create", "disable", "revoke", "enable", "mail"];

export type OperationKind = "reset" | "invite";

/**
 * One enrolment email the operation asked Keycloak to send. `sending` is written before the request
 * and stays when the outcome was never recorded, which means the same as `unknown`.
 */
export interface MailAttempt {
  at: string;
  submission: "sending" | "acknowledged" | "rejected" | "unknown" | "not-attempted";
  cause?: string;
}

export interface OperationRecord {
  version: 1;
  id: string;
  kind: OperationKind;
  /**
   * Keycloak's base URL, the realm and the account's UUID: the operation acts on nothing else. An
   * invitation's `user` is empty until Keycloak has named the account it created.
   */
  instance: string;
  realm: string;
  user: string;
  /** Salted with the operation id, so the file does not hold the username or address. */
  usernameFingerprint: string;
  emailFingerprint: string;
  /** Whether the account was enabled before this operation disabled it (an invitation: true). */
  originallyEnabled: boolean;
  phase: Phase;
  started: string;
  updated: string;
  /** When the revocation postconditions were read back. */
  secured?: string;
  /** Every credential (id and type) and client grant this operation found on the account (an invitation: none). */
  found: { credentials: { id: string; type: string }[]; consents: string[] };
  mail: MailAttempt[];
  /** Why the operation stopped (phase `stopped`), and what the owner has to look at. */
  stop?: string;
  /** Things observed on the way that the owner should know (drift, retries). */
  notes: string[];
}

/** The name records had before invitations were journalled; a record of either kind. */
export type ResetRecord = OperationRecord;

/** The journal could not be read or trusted; nothing was done to any account. */
export class JournalError extends Error {}

/** Another command holds the account's lock. */
export class LockedError extends Error {}

/** Lock keys that cannot collide with an account UUID. */
export const lockKey = {
  username: (username: string): string => `username\0${username}`,
  operation: (id: string): string => `operation\0${id}`,
};

export const fingerprint = (operation: string, value: string): string => createHash("sha256").update(`${operation}\0${value}`).digest("hex");

const now = (): string => new Date().toISOString();

const ID = /^r-[0-9a-f]{24}$/;

function isRecord(v: unknown): v is OperationRecord {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  const strings = ["id", "instance", "realm", "usernameFingerprint", "emailFingerprint", "started", "updated"];
  // Only an invitation whose account Keycloak never named (still at create, or stopped there) may have
  // no account; a reset always has one.
  const user = typeof r["user"] === "string" && ((r["user"] as string).length > 0 || (r["kind"] === "invite" && (r["phase"] === "create" || r["phase"] === "stopped")));
  return (
    r["version"] === 1 &&
    (r["kind"] === "reset" || r["kind"] === "invite") &&
    strings.every((k) => typeof r[k] === "string" && (r[k] as string).length > 0) &&
    user &&
    typeof r["originallyEnabled"] === "boolean" &&
    PHASES.includes(r["phase"] as Phase) &&
    typeof r["found"] === "object" &&
    r["found"] !== null &&
    Array.isArray((r["found"] as Record<string, unknown>)["credentials"]) &&
    Array.isArray((r["found"] as Record<string, unknown>)["consents"]) &&
    Array.isArray(r["mail"]) &&
    Array.isArray(r["notes"])
  );
}

/** Test seams: a write that fails before it lands, as a full disk or a crash would. */
export interface JournalFaults {
  /** Called before every record write; throwing makes the write fail with nothing replaced. */
  beforeWrite?: (record: ResetRecord) => void;
  /** Called once a lock is held, before the work it guards reads anything. */
  locked?: () => void;
}

export class Journal {
  readonly dir: string;
  private readonly faults: JournalFaults;
  private guard: ((record: OperationRecord) => void) | undefined;

  /** Opens (creating if needed) the state directory. Refuses one inside the repository. */
  constructor(dir: string, faults: JournalFaults = {}) {
    this.dir = resolve(dir);
    this.faults = faults;
    if (insideRepository(this.dir)) throw new JournalError(`refusing a state directory inside the repository (${this.dir}): operation records belong with the owner's machine state, not the checkout`);
    for (const d of [this.dir, this.operations, this.locks]) mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  /**
   * This journal, refusing through `guard` every record it reads, whoever reads it and however late:
   * a caller that may act on only some records cannot come by another. Writes are unchanged.
   */
  restricted(guard: (record: OperationRecord) => void): Journal {
    const view = new Journal(this.dir, this.faults);
    view.guard = guard;
    return view;
  }

  private get operations(): string {
    return join(this.dir, "operations");
  }

  private get locks(): string {
    return join(this.dir, "locks");
  }

  static newId(): string {
    return `r-${randomBytes(12).toString("hex")}`;
  }

  private path(id: string): string {
    if (!ID.test(id)) throw new JournalError(`${JSON.stringify(id)} is not an operation id`);
    return join(this.operations, `${id}.json`);
  }

  /** Flushes a directory's entries. Windows cannot open a directory for this; there the rename is all there is. */
  private static flushDir(dir: string): void {
    let fd: number;
    try {
      fd = openSync(dir, "r");
    } catch (e) {
      if (process.platform === "win32") return;
      throw e;
    }
    try {
      fsyncSync(fd);
    } catch (e) {
      if (process.platform !== "win32") throw e;
    } finally {
      closeSync(fd);
    }
  }

  /** Writes the record durably, replacing any earlier version, and answers it. Throws when it did not land. */
  write(record: ResetRecord): ResetRecord {
    const r: ResetRecord = { ...record, updated: now() };
    this.faults.beforeWrite?.(r);
    const target = this.path(r.id);
    const temp = `${target}.${process.pid}.tmp`;
    const fd = openSync(temp, "w", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(r, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
    Journal.flushDir(this.operations);
    return r;
  }

  /** A new operation's first record. Fails, before anything else happens, when it cannot be written. */
  create(record: ResetRecord): ResetRecord {
    if (existsSync(this.path(record.id))) throw new JournalError(`operation ${record.id} already exists`);
    return this.write(record);
  }

  /** The operation's record, or undefined when the journal holds none by that id. */
  find(id: string): ResetRecord | undefined {
    const path = this.path(id);
    if (!existsSync(path)) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      throw new JournalError(`the record of operation ${id} (${path}) cannot be read: ${e instanceof Error ? e.message : String(e)}; nothing was done, and the file is left as it is`);
    }
    // A record written before invitations were journalled has no kind; it is a reset.
    if (parsed && typeof parsed === "object" && !("kind" in parsed)) parsed = { ...parsed, kind: "reset" };
    if (!isRecord(parsed) || parsed.id !== id) throw new JournalError(`the record of operation ${id} (${path}) is not an operation record this version understands; nothing was done, and the file is left as it is`);
    this.guard?.(parsed);
    return parsed;
  }

  read(id: string): ResetRecord {
    const r = this.find(id);
    if (!r) throw new JournalError(`no operation ${id} in ${this.dir}`);
    return r;
  }

  /** Every record in the journal, oldest first. Throws when any cannot be read. */
  list(): ResetRecord[] {
    return readdirSync(this.operations)
      .filter((name) => name.endsWith(".json"))
      .map((name) => this.read(name.slice(0, -".json".length)))
      .sort((a, b) => a.started.localeCompare(b.started));
  }

  /**
   * Every record still pending on this account. Throws when any record in the journal cannot be read:
   * an unreadable record may be the pending operation, so nothing new starts until the owner has
   * looked at it.
   */
  pending(instance: string, realm: string, user: string): ResetRecord[] {
    return this.pendingFor(instance, realm, { user });
  }

  /**
   * Every record still pending on the account with this UUID or this username (matched through the
   * record's fingerprint, so an invitation whose account is not yet known is found by its username).
   * Throws, as `pending` does, when any record cannot be read.
   */
  pendingFor(instance: string, realm: string, account: { user?: string; username?: string }): OperationRecord[] {
    return this.list().filter(
      (r) =>
        r.instance === instance &&
        r.realm === realm &&
        PENDING.includes(r.phase) &&
        ((account.user !== undefined && r.user !== "" && r.user === account.user) ||
          (account.username !== undefined && fingerprint(r.id, account.username) === r.usernameFingerprint)),
    );
  }

  /** Runs `work` holding the lock on this key (an account's UUID, or a key `lockKey` makes). */
  async withLock<T>(instance: string, realm: string, user: string, work: () => Promise<T>): Promise<T> {
    const key = createHash("sha256").update(`${instance}\0${realm}\0${user}`).digest("hex");
    const path = join(this.locks, `${key}.lock`);
    const take = (): number => openSync(path, "wx", 0o600);
    let fd: number;
    try {
      fd = take();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let holder: { pid?: number; host?: string; at?: string } = {};
      try {
        holder = JSON.parse(readFileSync(path, "utf8")) as typeof holder;
      } catch {
        // An empty or torn lock file: the holder crashed while taking it, or is taking it now.
      }
      if (holder.host === hostname() && typeof holder.pid === "number" && !alive(holder.pid)) {
        unlinkSync(path);
        fd = take();
      } else {
        throw new LockedError(
          `another command holds this account (pid ${holder.pid ?? "?"} on ${holder.host ?? "?"} since ${holder.at ?? "?"}); wait for it, or, once certain no command is running, remove ${path}`,
        );
      }
    }
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), at: now() }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      this.faults.locked?.();
      return await work();
    } finally {
      unlinkSync(path);
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
