/**
 * Ends every session in a realm: the step after a dump is restored (R1, decided 2026-11-30). A dump
 * brings back every session and refresh token that was live when it was taken, including ones the
 * owner had since signed out of or revoked. So, before the realm is used again, the realm's
 * `notBefore` is set to now, which makes Keycloak refuse any token issued before it (offline refresh
 * tokens included), and `logout-all` removes the sessions themselves.
 *
 * Members sign in again with a passkey or a recovery code. No credential, account or setting
 * changes. Run once per realm; it is safe to repeat.
 */
import type { KeycloakAdmin } from "./admin.ts";

export interface SessionsEnded {
  readonly realm: string;
  /** The realm's `notBefore` afterwards, in epoch seconds. */
  readonly notBefore: number;
  /** Online and offline sessions Keycloak still counts afterwards, summed over every client. */
  readonly remaining: { readonly active: number; readonly offline: number };
}

interface ClientSessionStats { active?: string | number; offline?: string | number }

export async function endSessions(kc: KeycloakAdmin, realm: string, now: () => number = Date.now): Promise<SessionsEnded> {
  const path = `/realms/${encodeURIComponent(realm)}`;
  const notBefore = Math.floor(now() / 1000);
  await kc.call("PUT", path, { realm, notBefore });
  await kc.call("POST", `${path}/logout-all`);
  const after = await kc.get<{ notBefore?: number }>(path);
  if ((after.notBefore ?? 0) < notBefore) throw new Error(`realm ${realm}'s notBefore is ${after.notBefore ?? 0} after setting it to ${notBefore}`);
  const stats = await kc.get<ClientSessionStats[]>(`${path}/client-session-stats`);
  const sum = (k: keyof ClientSessionStats) => stats.reduce((n, s) => n + Number(s[k] ?? 0), 0);
  return { realm, notBefore: after.notBefore!, remaining: { active: sum("active"), offline: sum("offline") } };
}
