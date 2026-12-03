/**
 * Enrolment and the owner reset (decided 2026-11-27), for either realm: a member of `members` and an
 * operator of `operators` are enrolled and reset the same way. Both are operator commands through the
 * admin API; neither is reachable from the sign-in flow, which still refuses a username with no
 * credential.
 *
 * An invitation creates the account with the address the link goes to, and has Keycloak email that
 * address an action link. The link registers a passkey and then recovery codes; the account holds no
 * credential until the member follows it. The create and the email are separate admin requests and
 * cannot be undone together, so the invitation is a journalled operation (`invite` in `reset.ts`,
 * S16): its record is written before the create, the account's id once Keycloak names it, and it never
 * deletes what it made. This file holds the requests both operations share. An accepted email is only
 * accepted for sending; nothing here learns whether it reached the inbox. The owner reset (`reset.ts`)
 * is the way back when the recovery codes are gone too: a journalled operation that removes every
 * credential, ends every session and offline token, and sends the same link to the same account, so
 * the member keeps their subject (the `sub` the edge and game-service know).
 *
 * The address is admin-only (see the realm's user profile): no member can see or change it and no
 * token carries it. The link lasts `LINK_LIFESPAN_SECONDS` (S19).
 */
import { AdminError, KeycloakAdmin, UncertainRequestError } from "./admin.ts";

/** What the link asks for, in the order the member meets it. */
export const ENROLMENT_ACTIONS = ["webauthn-register-passwordless", "CONFIGURE_RECOVERY_AUTHN_CODES"] as const;

const enc = encodeURIComponent;
const USERNAME = /^[a-z0-9][a-z0-9._-]{1,62}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface User { id: string; username: string; email?: string; enabled?: boolean }

/** The member with exactly this username, or undefined. */
export async function findMember(kc: KeycloakAdmin, realm: string, username: string): Promise<User | undefined> {
  return (await kc.get<User[]>(`/realms/${enc(realm)}/users?username=${enc(username)}&exact=true`)).find((u) => u.username === username);
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * How long an enrolment link lasts: 24 hours (decided 2026-12-03, S19). Every link the CLI sends asks
 * for it, and `loadDefinition` makes it each realm's lifetime for links an administrator sends, so a
 * link sent from the admin console lasts as long and `check` names a realm that differs. A member
 * whose link ran out gets a new one through `resend`.
 */
export const LINK_LIFESPAN_SECONDS = 86_400;

export const linkPath = (realm: string, id: string): string =>
  `/realms/${enc(realm)}/users/${enc(id)}/execute-actions-email?lifespan=${LINK_LIFESPAN_SECONDS}`;

/** Asks Keycloak to email the enrolment link, lasting `LINK_LIFESPAN_SECONDS`, to the account's address. */
export async function sendLink(kc: KeycloakAdmin, realm: string, id: string): Promise<void> {
  await kc.call("PUT", linkPath(realm, id), [...ENROLMENT_ACTIONS]);
}

/**
 * What a failed `sendLink` means: `rejected` when Keycloak refused it (4xx) so no link is out,
 * `unknown` when it failed or its answer was lost after the request went out, `not-attempted` when the
 * request never went out (the admin token could not be had).
 */
export function mailOutcome(e: unknown, path: string): { submission: "rejected" | "unknown" | "not-attempted"; cause: string } {
  const submission =
    e instanceof AdminError && e.path === path ? (e.status >= 400 && e.status < 500 ? "rejected" : "unknown")
    : e instanceof UncertainRequestError && e.path === path ? "unknown"
    : "not-attempted";
  return { submission, cause: message(e) };
}

/** The id a create's Location names, when it names a user of this realm; otherwise undefined. */
function createdUser(kc: KeycloakAdmin, realm: string, location: string | null): string | undefined {
  if (!location) return undefined;
  let path: string;
  try {
    path = new URL(location, kc.baseUrl).pathname;
  } catch {
    return undefined;
  }
  const suffix = `/admin/realms/${enc(realm)}/users/`;
  const at = path.lastIndexOf(suffix);
  if (at < 0) return undefined;
  const id = path.slice(at + suffix.length);
  return id && !id.includes("/") ? decodeURIComponent(id) : undefined;
}

/**
 * The username and address an invitation may use, the address as Keycloak keeps it (lower case), or a
 * thrown reason. Checked before anything is written or sent.
 */
export function invitee(username: string, email: string): { username: string; email: string } {
  if (!USERNAME.test(username)) throw new Error(`username ${JSON.stringify(username)} must be 2-63 lowercase letters, digits, '.', '_' or '-'`);
  if (!EMAIL.test(email)) throw new Error(`${JSON.stringify(email)} is not an email address`);
  return { username, email: email.toLowerCase() };
}

export const usersPath = (realm: string): string => `/realms/${enc(realm)}/users`;

/**
 * Sends the create request for an enabled account with no credential. Answers the new account's id,
 * or undefined when Keycloak answered success without a Location naming a user of this realm. Throws
 * what the request threw: an `AdminError` for an answer that was not 2xx, an `UncertainRequestError`
 * when the answer was lost.
 */
export async function createMember(kc: KeycloakAdmin, realm: string, username: string, email: string): Promise<string | undefined> {
  return createdUser(kc, realm, (await kc.call("POST", usersPath(realm), { username, email, enabled: true })).location);
}
