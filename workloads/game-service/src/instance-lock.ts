/**
 * G4's single-instance lock (invariant 161, `design/g4/10-design.md`, *Distribution*). Activation, the
 * snapshot and the import schedule are process state, so two game-service processes over one
 * catalogue would run two activation lanes. Boot takes a session-scoped Postgres advisory lock on a
 * connection of its own, and the process serves only while that connection holds it.
 *
 * The lock is keyed by the schema, because a schema is one catalogue: two proofs on two schemas
 * never contend. Its two-key form never meets `node-pg-migrate`'s one-key lock, which is the whole
 * database's.
 */
import { Client } from "pg";

import { err, ok } from "./types.js";
import type { InstanceLockPolicy, Outcome, StoreConnection } from "./types.js";

/** How long a starting process keeps asking for a lock another process holds before it gives up. */
export const DEFAULT_INSTANCE_LOCK_WAIT_MS = 30_000;
/** The pause between two asks inside that wait. */
export const INSTANCE_LOCK_RETRY_MS = 500;

const LOCK_NAMESPACE = "subzerodev.game-service.instance";

export interface InstanceLock {
  /** Called once, when the lock's connection ends for any reason other than `release()`. */
  onLost(listener: () => void): void;
  release(): Promise<void>;
}

export type InstanceLockFailure =
  /** Another process holds the lock. */
  | { readonly kind: "busy" }
  /** The lock's own connection could not be opened, or its statement failed. */
  | { readonly kind: "unreachable"; readonly detail: unknown };

/** One ask: holds the lock and returns its handle, or answers why not. A connection that did not
 *  end up holding the lock is closed before this returns. */
export async function tryInstanceLock(connection: StoreConnection): Promise<Outcome<InstanceLock, InstanceLockFailure>> {
  const client = new Client({
    connectionString: connection.connectionString,
    connectionTimeoutMillis: connection.connectTimeoutMs,
    keepAlive: true,
  });
  let released = false;
  let lost = false;
  const listeners: (() => void)[] = [];
  function markLost(): void {
    if (released || lost) return;
    lost = true;
    for (const listener of listeners) listener();
  }
  // A terminated backend arrives as an `error` on an idle client and then `end`; either is the loss.
  client.on("error", markLost);
  client.on("end", markLost);

  try {
    await client.connect();
    const answered = await client.query<{ held: boolean }>(
      "select pg_try_advisory_lock(hashtext($1), hashtext($2)) as held",
      [LOCK_NAMESPACE, String(connection.schema ?? "public")],
    );
    if (answered.rows[0]?.held === true) {
      return ok({
        onLost(listener: () => void): void {
          if (lost) listener();
          else listeners.push(listener);
        },
        async release(): Promise<void> {
          if (released) return;
          released = true;
          // Ending the session releases a session-scoped advisory lock.
          await client.end().catch(() => undefined);
        },
      });
    }
    released = true;
    await client.end().catch(() => undefined);
    return err({ kind: "busy" });
  } catch (thrown) {
    released = true;
    await client.end().catch(() => undefined);
    return err({ kind: "unreachable", detail: thrown });
  }
}

/** Asks until the lock is held or `waitMs` has passed since the first `busy` answer. An unreachable
 *  database answers at once: the caller's reconnect loop owns that wait, not this one. */
export async function acquireInstanceLock(
  connection: StoreConnection,
  waitMs: number,
  isClosed: () => boolean,
): Promise<Outcome<InstanceLock, InstanceLockFailure>> {
  const started = Date.now();
  for (;;) {
    const attempt = await tryInstanceLock(connection);
    if (attempt.ok || attempt.error.kind === "unreachable") return attempt;
    if (isClosed() || Date.now() - started >= waitMs) return attempt;
    await new Promise((resolve) => setTimeout(resolve, INSTANCE_LOCK_RETRY_MS));
  }
}

/** The wait an enforced policy names, or the default. */
export function instanceLockWaitMs(policy: InstanceLockPolicy | undefined): number {
  return policy?.kind === "enforced" && policy.waitMs !== undefined ? policy.waitMs : DEFAULT_INSTANCE_LOCK_WAIT_MS;
}
