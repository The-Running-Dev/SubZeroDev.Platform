/**
 * A local stand-in for the parts of Keycloak's admin API the owner reset uses, so its failure
 * behaviour can be tested at every request without a Keycloak. Each realm holds its own accounts;
 * an account has credentials, client grants and a count of sessions.
 *
 * A fault matches a request by method and path and fires a number of times. It can fail the request
 * before it takes effect, or let it take effect and then lose the answer (the socket is closed before
 * a response is written: a timeout, a dropped connection, a crash after submission), or answer a
 * server error after taking effect, or answer 404 while leaving the thing in place, or answer success
 * without taking effect (what a read-back sees when something changed between the request and it),
 * or take effect and never answer at all (a Keycloak that stops responding mid-request), or refuse
 * it (400) with nothing done. A create (`POST /users`) can also succeed without a Location, or with one
 * that names another realm's user.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { KeycloakAdmin } from "../../src/admin.ts";
import type { AdminConnection } from "../../src/admin.ts";
import { LINK_LIFESPAN_SECONDS } from "../../src/members.ts";

export interface Account {
  id: string;
  username: string;
  email: string;
  enabled: boolean;
  credentials: { id: string; type: string }[];
  consents: string[];
  sessions: number;
}

export interface Fault {
  method: string;
  /**
   * Matched against the path after `/admin/realms/REALM/users/ID` (e.g. `/logout`, `/credentials/`, or
   * `` for the account itself); a create (`POST /users`) is matched as ``.
   */
  path: RegExp;
  kind: "error-before" | "refused" | "lost-after" | "hang-after" | "error-after" | "not-found-kept" | "ignored" | "no-location" | "foreign-location";
  /** Narrows the match to requests whose logged line passes (e.g. a user update with `enabled=true`). */
  when?: (line: string) => boolean;
  /** How many matching requests it fires on; default 1. */
  times?: number;
}

export interface StandIn {
  url: string;
  /** A new admin client on the stand-in: a fresh one is what a new process would make. */
  admin(options?: Pick<AdminConnection, "requestTimeoutMs" | "readRetries" | "retryBaseMs" | "client">): KeycloakAdmin;
  realms: Map<string, Account[]>;
  /** Every admin request as `METHOD /realms/...` (for a user update, with `enabled=` appended). */
  requests: string[];
  /** Account ids an enrolment email was accepted for, whether or not the answer reached the caller. */
  mailed: string[];
  /** The `lifespan` each enrolment-email request asked for, in order (null when it named none). */
  linkLifespans: (string | null)[];
  faults: Fault[];
  /** Every token request as `REALM GRANT_TYPE CLIENT_ID`. */
  tokenGrants: string[];
  /** The token the stand-in hands out; no record may contain it. */
  token: string;
  close(): Promise<void>;
}

const body = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let s = "";
    req.on("data", (c: Buffer) => (s += c.toString()));
    req.on("end", () => resolve(s));
  });

const json = (res: ServerResponse, status: number, value: unknown): void => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

export async function standIn(): Promise<StandIn> {
  const realms = new Map<string, Account[]>();
  const requests: string[] = [];
  const mailed: string[] = [];
  const linkLifespans: (string | null)[] = [];
  const faults: Fault[] = [];
  const token = `stand-in-admin-token-${randomUUID()}`;
  const tokenGrants: string[] = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://stand-in");
    const grant = url.pathname.match(/^\/realms\/([^/]+)\/protocol\/openid-connect\/token$/);
    if (grant) {
      const form = new URLSearchParams(await body(req));
      tokenGrants.push(`${decodeURIComponent(grant[1]!)} ${form.get("grant_type")} ${form.get("client_id")}`);
      return json(res, 200, { access_token: token });
    }
    const text = await body(req);
    const m = url.pathname.match(/^\/admin\/realms\/([^/]+)\/users(?:\/([^/]+)(.*))?$/);
    if (!m) return void res.writeHead(404).end();
    const realm = decodeURIComponent(m[1]!);
    const list = realms.get(realm) ?? [];
    realms.set(realm, list);
    const id = m[2] ? decodeURIComponent(m[2]) : undefined;
    const rest = m[3] ?? "";
    let line = `${req.method} /realms/${realm}/users${id ? `/${id}${rest}` : ""}`;
    if (req.method === "PUT" && id && rest === "") line += ` enabled=${(JSON.parse(text) as { enabled?: boolean }).enabled}`;
    requests.push(line);
    if (rest === "/execute-actions-email") linkLifespans.push(url.searchParams.get("lifespan"));

    const fault = faults.find((f) => f.method === req.method && f.path.test(rest) && (f.when?.(line) ?? true) && (f.times ?? 1) > 0);
    if (fault) fault.times = (fault.times ?? 1) - 1;
    if (fault?.kind === "error-before") return json(res, 500, { error: "stand-in failure before the request took effect" });
    if (fault?.kind === "refused") return json(res, 400, { errorMessage: "stand-in refusal, nothing done" });

    if (!id) {
      if (req.method === "GET") {
        const username = url.searchParams.get("username");
        return json(res, 200, list.filter((u) => u.username === username).map(({ id, username, email, enabled }) => ({ id, username, email, enabled })));
      }
      if (req.method !== "POST") return void res.writeHead(405).end();
      const rep = JSON.parse(text) as { username: string; email: string; enabled?: boolean };
      if (list.some((u) => u.username === rep.username)) return json(res, 409, { errorMessage: "User exists with same username" });
      // Keycloak keeps an address in lower case.
      const created: Account = { id: randomUUID(), username: rep.username, email: rep.email.toLowerCase(), enabled: rep.enabled ?? false, credentials: [], consents: [], sessions: 0 };
      list.push(created);
      if (fault?.kind === "lost-after") return void res.socket?.destroy();
      if (fault?.kind === "hang-after") return;
      if (fault?.kind === "error-after") return void res.writeHead(502).end("bad gateway");
      const host = `http://${req.headers.host}/admin/realms`;
      if (fault?.kind === "no-location") return void res.writeHead(201).end();
      if (fault?.kind === "foreign-location") return void res.writeHead(201, { location: `${host}/elsewhere/users/${created.id}` }).end();
      return void res.writeHead(201, { location: `${host}/${encodeURIComponent(realm)}/users/${created.id}` }).end();
    }

    const user = list.find((u) => u.id === id);
    if (!user) return json(res, 404, { error: "User not found" });
    if (fault?.kind === "not-found-kept") return json(res, 404, { error: "stand-in 404 that left the thing in place" });
    if (fault?.kind === "ignored") return void res.writeHead(204).end();

    let status = 204;
    let answer: unknown;
    const sub = rest.match(/^\/(credentials|consents)\/(.+)$/);
    if (req.method === "GET" && rest === "") {
      status = 200;
      answer = { id: user.id, username: user.username, email: user.email, enabled: user.enabled, emailVerified: false, attributes: {} };
    } else if (req.method === "PUT" && rest === "") {
      const rep = JSON.parse(text) as { enabled?: boolean; email?: string; username?: string };
      if (typeof rep.enabled === "boolean") user.enabled = rep.enabled;
      if (rep.email !== undefined) user.email = rep.email;
    } else if (req.method === "POST" && rest === "/logout") {
      user.sessions = 0;
    } else if (req.method === "GET" && rest === "/sessions") {
      status = 200;
      answer = Array.from({ length: user.sessions }, (_, i) => ({ id: `s${i}` }));
    } else if (req.method === "GET" && rest === "/consents") {
      status = 200;
      answer = user.consents.map((clientId) => ({ clientId }));
    } else if (req.method === "GET" && rest === "/credentials") {
      status = 200;
      answer = user.credentials;
    } else if (req.method === "DELETE" && sub) {
      const key = decodeURIComponent(sub[2]!);
      if (sub[1] === "credentials") {
        const at = user.credentials.findIndex((c) => c.id === key);
        if (at < 0) return json(res, 404, { error: "Credential not found" });
        user.credentials.splice(at, 1);
      } else {
        const at = user.consents.indexOf(key);
        if (at < 0) return json(res, 404, { error: "Consent nor offline token not found" });
        user.consents.splice(at, 1);
      }
    } else if (req.method === "PUT" && rest === "/execute-actions-email") {
      // Keycloak refuses to email a disabled account.
      if (!user.enabled) return json(res, 400, { errorMessage: "User is disabled" });
      // S19.2: every link the CLI sends asks for the decided lifetime; one that does not is refused here,
      // so every suite that mails through the stand-in proves it.
      if (url.searchParams.get("lifespan") !== String(LINK_LIFESPAN_SECONDS)) {
        return json(res, 400, { errorMessage: `stand-in: lifespan is ${url.searchParams.get("lifespan")}, not ${LINK_LIFESPAN_SECONDS}` });
      }
      mailed.push(user.id);
    } else {
      return void res.writeHead(405).end();
    }
    if (fault?.kind === "lost-after") return void res.socket?.destroy();
    if (fault?.kind === "hang-after") return;
    if (fault?.kind === "error-after") return void res.writeHead(502).end("bad gateway");
    if (answer === undefined) return void res.writeHead(status).end();
    return json(res, status, answer);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    admin: (options = {}) => new KeycloakAdmin({ baseUrl: url, username: "u", password: "p", ...options }),
    realms,
    requests,
    mailed,
    linkLifespans,
    faults,
    token,
    tokenGrants,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        // A request left hanging would otherwise hold the server open.
        server.closeAllConnections();
      }),
  };
}

/** Adds an enrolled account: a passkey and recovery codes, a grant to game-cli with an offline token, two sessions. */
export function addMember(s: StandIn, realm: string, username: string, enabled = true): Account {
  const account: Account = {
    id: randomUUID(),
    username,
    email: `${username}@identity-provider.test`,
    enabled,
    credentials: [
      { id: randomUUID(), type: "webauthn-passwordless" },
      { id: randomUUID(), type: "recovery-authn-codes" },
    ],
    consents: ["game-cli"],
    sessions: 2,
  };
  const list = s.realms.get(realm) ?? [];
  list.push(account);
  s.realms.set(realm, list);
  return account;
}

/** What following the link does: new credentials of these types, and a session. */
export function reenrol(account: Account, types: readonly string[] = ["webauthn-passwordless", "recovery-authn-codes"]): string[] {
  const added = types.map((type) => ({ id: randomUUID(), type }));
  account.credentials.push(...added);
  account.sessions += 1;
  return added.map((c) => c.id);
}
