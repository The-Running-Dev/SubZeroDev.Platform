/**
 * What `invite` leaves behind when a request fails partway, in both realms. The create and the
 * email are two admin requests that each commit on their own, so a failure between or inside them
 * cannot be rolled back: the account `invite` made keeps its id (the subject every consumer knows),
 * and the answer says how far the invitation got instead of deleting the account to make the
 * failure look clean. Runs against a local stand-in for the admin API; no Keycloak needed.
 *
 * The stand-in can fail each request before it takes effect, or take effect and then lose the
 * answer (the socket is closed before a response is written), which is what a timeout, a dropped
 * connection or a crash after submission looks like to the caller.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { KeycloakAdmin } from "../src/admin.ts";
import { invite } from "../src/members.ts";
import { REALMS, loadDefinition } from "../src/realm.ts";
import type { RealmName } from "../src/realm.ts";

type CreateFault = "none" | "conflict" | "lost-after-commit" | "error-after-commit" | "no-location" | "foreign-location";
type MailFault = "none" | "rejected" | "error" | "lost-after-accept";

interface StandIn {
  kc: KeycloakAdmin;
  /** Accounts by realm, as the stand-in holds them now. */
  users: Map<string, { id: string; username: string; email: string }[]>;
  /** Every admin request, as `METHOD path`. */
  requests: string[];
  /** Ids an enrolment email was accepted for (whether or not the answer reached the caller). */
  mailed: string[];
}

let close: (() => void) | undefined;
afterEach(() => close?.());

const body = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let s = "";
    req.on("data", (c: Buffer) => (s += c.toString()));
    req.on("end", () => resolve(s));
  });

/** Drops the connection without an answer: the request took effect, the caller never hears. */
const lose = (res: ServerResponse): void => void res.socket?.destroy();

async function standIn(faults: { create?: CreateFault; mail?: MailFault } = {}): Promise<StandIn> {
  const users = new Map<string, { id: string; username: string; email: string }[]>();
  const requests: string[] = [];
  const mailed: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://stand-in");
    if (url.pathname === "/realms/master/protocol/openid-connect/token")
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "t" }));
    requests.push(`${req.method} ${url.pathname}`);
    const m = url.pathname.match(/^\/admin\/realms\/([^/]+)\/users(?:\/([^/]+))?(\/execute-actions-email)?$/);
    if (!m) return void res.writeHead(404).end();
    const realm = decodeURIComponent(m[1]!);
    const list = users.get(realm) ?? [];
    users.set(realm, list);
    const [, , id, mail] = m;
    if (req.method === "GET" && !id) {
      const username = url.searchParams.get("username");
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(list.filter((u) => u.username === username)));
    }
    if (req.method === "POST" && !id) {
      const { username, email } = JSON.parse(await body(req)) as { username: string; email: string };
      if (faults.create === "conflict" || list.some((u) => u.username === username))
        return void res.writeHead(409, { "content-type": "application/json" }).end('{"errorMessage":"User exists with same username"}');
      const user = { id: randomUUID(), username, email };
      list.push(user);
      const location = `http://${req.headers.host}/admin/realms/${m[1]}/users/${user.id}`;
      switch (faults.create) {
        case "lost-after-commit":
          return lose(res);
        case "error-after-commit":
          return void res.writeHead(502).end("bad gateway");
        case "no-location":
          return void res.writeHead(201).end();
        case "foreign-location":
          return void res.writeHead(201, { location: `http://${req.headers.host}/admin/realms/elsewhere/users/${user.id}` }).end();
        default:
          return void res.writeHead(201, { location }).end();
      }
    }
    const user = list.find((u) => u.id === id);
    if (!user) return void res.writeHead(404).end('{"error":"User not found"}');
    if (req.method === "PUT" && mail) {
      await body(req);
      if (faults.mail === "rejected") return void res.writeHead(400, { "content-type": "application/json" }).end('{"errorMessage":"User is disabled"}');
      if (faults.mail === "error") return void res.writeHead(500, { "content-type": "application/json" }).end('{"errorMessage":"Failed to send execute actions email"}');
      mailed.push(user.id);
      if (faults.mail === "lost-after-accept") return lose(res);
      return void res.writeHead(204).end();
    }
    if (req.method === "DELETE" && !mail) {
      list.splice(list.indexOf(user), 1);
      return void res.writeHead(204).end();
    }
    res.writeHead(405).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  close = () => server.close();
  const kc = new KeycloakAdmin({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, username: "u", password: "p" });
  return { kc, users, requests, mailed };
}

const deletes = (s: StandIn): string[] => s.requests.filter((r) => r.startsWith("DELETE"));
const held = (s: StandIn, realm: string): string[] => (s.users.get(realm) ?? []).map((u) => u.id);

describe.each(REALMS)("invite in the %s realm", (name: RealmName) => {
  const def = loadDefinition({}, name);
  const realm = def.realm.realm;
  const username = "invitee";
  const email = "invitee@identity-provider.test";

  // The four safety assertions: the subject `invite` created survives a definite and an uncertain
  // email failure, in each realm.
  it("keeps the account and its id when Keycloak refuses the email", async () => {
    const s = await standIn({ mail: "rejected" });
    const result = await invite(s.kc, def, username, email);
    expect(result).toMatchObject({ phase: "mail", submission: "rejected" });
    const id = result.phase === "mail" ? result.id : undefined;
    expect(held(s, realm)).toEqual([id]);
    expect(deletes(s)).toEqual([]);
    expect(s.mailed).toEqual([]);
  });

  it("keeps the account and its id when the email's answer is lost after Keycloak accepted it", async () => {
    const s = await standIn({ mail: "lost-after-accept" });
    const result = await invite(s.kc, def, username, email);
    expect(result).toMatchObject({ phase: "mail", submission: "unknown" });
    const id = result.phase === "mail" ? result.id : undefined;
    expect(held(s, realm)).toEqual([id]);
    // The link went out and still names this subject.
    expect(s.mailed).toEqual([id]);
    expect(deletes(s)).toEqual([]);
  });

  it("answers acknowledged, not delivered, when Keycloak accepts the email", async () => {
    const s = await standIn();
    const result = await invite(s.kc, def, username, email);
    expect(result).toEqual({ phase: "mail", id: held(s, realm)[0], submission: "acknowledged" });
    expect(s.mailed).toEqual([held(s, realm)[0]]);
  });

  it("calls a server error on the email unknown, not refused: it may have been sent", async () => {
    const s = await standIn({ mail: "error" });
    const result = await invite(s.kc, def, username, email);
    expect(result).toMatchObject({ phase: "mail", submission: "unknown" });
    expect(held(s, realm)).toHaveLength(1);
    expect(deletes(s)).toEqual([]);
  });

  for (const fault of ["lost-after-commit", "error-after-commit", "no-location", "foreign-location"] as const) {
    it(`reports the creation as unknown, and neither deletes, adopts nor mails an account, when the create answer is ${fault}`, async () => {
      const s = await standIn({ create: fault });
      const result = await invite(s.kc, def, username, email);
      expect(result).toMatchObject({ phase: "create", submission: "not-attempted" });
      expect(result).not.toHaveProperty("id");
      // The account the create made is still there, and nothing was sent to it.
      expect(held(s, realm)).toHaveLength(1);
      expect(s.mailed).toEqual([]);
      expect(deletes(s)).toEqual([]);
      expect(s.requests.filter((r) => r.startsWith("PUT"))).toEqual([]);
    });
  }

  it("throws, creating nothing, when Keycloak refuses the create", async () => {
    const s = await standIn({ create: "conflict" });
    await expect(invite(s.kc, def, username, email)).rejects.toThrow(/answered 409/);
    expect(held(s, realm)).toEqual([]);
    expect(s.mailed).toEqual([]);
  });

  it("still refuses to invite a username whose earlier invitation is waiting on its email", async () => {
    const s = await standIn({ mail: "rejected" });
    await invite(s.kc, def, username, email);
    await expect(invite(s.kc, def, username, email)).rejects.toThrow(/already exists/);
    expect(held(s, realm)).toHaveLength(1);
  });
});
