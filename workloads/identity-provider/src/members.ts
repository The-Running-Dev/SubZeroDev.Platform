/**
 * Enrolment and the owner reset (decided 2026-11-27), for either realm: a member of `members` and an
 * operator of `operators` are enrolled and reset the same way. Both are operator commands through the
 * admin API; neither is reachable from the sign-in flow, which still refuses a username with no
 * credential.
 *
 * `invite` creates the account with the address the link goes to, and has Keycloak email that
 * address an action link. The link registers a passkey and then recovery codes; the account holds no
 * credential until the member follows it. The create and the email are separate admin requests and
 * cannot be undone together, so `invite` never deletes what it made: when the email fails or its
 * answer is lost, the account and its id stay, and the answer says how far the invitation got (see
 * `Invitation`). An accepted email is only accepted for sending; nothing here learns whether it
 * reached the inbox. `reset` is the way back when the recovery codes are gone
 * too: it removes every credential, ends every session and offline token, and sends the same link to
 * the same account, so the member keeps their subject (the `sub` the edge and game-service know).
 *
 * The address is admin-only (see the realm's user profile): no member can see or change it and no
 * token carries it. The link lasts Keycloak's default for admin-sent action links; that lifetime is
 * not decided.
 */
import { AdminError, KeycloakAdmin, UncertainRequestError } from "./admin.ts";
import type { RealmDefinition } from "./realm.ts";

/** What the link asks for, in the order the member meets it. */
export const ENROLMENT_ACTIONS = ["webauthn-register-passwordless", "CONFIGURE_RECOVERY_AUTHN_CODES"] as const;

const enc = encodeURIComponent;
const USERNAME = /^[a-z0-9][a-z0-9._-]{1,62}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface User { id: string; username: string; email?: string }

/** The member with exactly this username, or undefined. */
export async function findMember(kc: KeycloakAdmin, realm: string, username: string): Promise<User | undefined> {
  return (await kc.get<User[]>(`/realms/${enc(realm)}/users?username=${enc(username)}&exact=true`)).find((u) => u.username === username);
}

const linkPath = (realm: string, id: string): string => `/realms/${enc(realm)}/users/${enc(id)}/execute-actions-email`;

async function sendLink(kc: KeycloakAdmin, realm: string, id: string): Promise<void> {
  await kc.call("PUT", linkPath(realm, id), [...ENROLMENT_ACTIONS]);
}

/**
 * How far an invitation got.
 *
 * - `phase: "mail"`: the account exists with this `id`, and the enrolment email was
 *   - `acknowledged`: Keycloak accepted it for sending (not proof it was delivered);
 *   - `rejected`: refused before it was sent (Keycloak answered 4xx), so no link is out;
 *   - `unknown`: Keycloak failed or the answer was lost after the request went out, so a link may
 *     be out and name this account;
 *   - `not-attempted`: the request was never sent (the admin token could not be had).
 * - `phase: "create"`: the create request went out and its answer was lost, was not 2xx-or-4xx, or
 *   did not name the new account. An account may exist under the username; it has no id here, and
 *   nothing was mailed to it, deleted or taken over.
 */
export type Invitation =
  | { phase: "mail"; id: string; submission: "acknowledged" }
  | { phase: "mail"; id: string; submission: "rejected" | "unknown" | "not-attempted"; cause: string }
  | { phase: "create"; submission: "not-attempted"; cause: string };

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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
 * Creates the member and emails the enrolment link. Throws when nothing was created: a bad username
 * or address, an existing username, a create Keycloak refused (4xx), or no admin token. Otherwise
 * answers how far it got, and never deletes the account it made.
 */
export async function invite(kc: KeycloakAdmin, def: RealmDefinition, username: string, email: string): Promise<Invitation> {
  const realm = def.realm.realm;
  if (!USERNAME.test(username)) throw new Error(`username ${JSON.stringify(username)} must be 2-63 lowercase letters, digits, '.', '_' or '-'`);
  if (!EMAIL.test(email)) throw new Error(`${JSON.stringify(email)} is not an email address`);
  if (await findMember(kc, realm, username)) throw new Error(`${username} already exists in realm ${realm}; \`reset\` sends a new link to an existing account`);
  const usersPath = `/realms/${enc(realm)}/users`;
  let location: string | null;
  try {
    location = (await kc.call("POST", usersPath, { username, email, enabled: true })).location;
  } catch (e) {
    const sent = e instanceof UncertainRequestError || (e instanceof AdminError && e.path === usersPath && e.status >= 500);
    if (!sent) throw e;
    return { phase: "create", submission: "not-attempted", cause: message(e) };
  }
  const id = createdUser(kc, realm, location);
  if (!id) return { phase: "create", submission: "not-attempted", cause: `Keycloak created ${username} without a Location naming a user of ${realm} (${JSON.stringify(location)})` };
  try {
    await sendLink(kc, realm, id);
    return { phase: "mail", id, submission: "acknowledged" };
  } catch (e) {
    const path = linkPath(realm, id);
    const submission =
      e instanceof AdminError && e.path === path ? (e.status >= 400 && e.status < 500 ? "rejected" : "unknown")
      : e instanceof UncertainRequestError && e.path === path ? "unknown"
      : "not-attempted";
    return { phase: "mail", id, submission, cause: message(e) };
  }
}

/**
 * Removes every credential of the member, ends their sessions and offline tokens, and emails a new
 * enrolment link. The account, and so its subject, is kept. Answers what it removed.
 */
export async function reset(kc: KeycloakAdmin, def: RealmDefinition, username: string): Promise<{ id: string; credentials: number; clients: string[] }> {
  const realm = def.realm.realm;
  const user = await findMember(kc, realm, username);
  if (!user) throw new Error(`${username} does not exist in realm ${realm}`);
  if (!user.email) throw new Error(`${username} in realm ${realm} has no address to send the link to`);
  const base = `/realms/${enc(realm)}/users/${user.id}`;
  const credentials = await kc.get<{ id: string }[]>(`${base}/credentials`);
  for (const c of credentials) await kc.call("DELETE", `${base}/credentials/${c.id}`);
  // Logout ends the sessions and refuses refresh tokens issued before it; revoking each client's
  // grant ends the offline sessions, which a logout leaves in place.
  await kc.call("POST", `${base}/logout`);
  const grants = await kc.get<{ clientId: string }[]>(`${base}/consents`);
  for (const g of grants) await kc.call("DELETE", `${base}/consents/${enc(g.clientId)}`);
  await sendLink(kc, realm, user.id);
  return { id: user.id, credentials: credentials.length, clients: grants.map((g) => g.clientId) };
}
