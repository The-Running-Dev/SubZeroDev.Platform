/**
 * The invitation service (decided 2026-12-20) against the local stand-in for the admin API; no
 * Keycloak needed. What it adds to the `invite` operation is checked here: the caller's key makes a
 * retry continue one invitation instead of starting another, the username comes from the address
 * with a number when it is taken, a lost answer never turns into a second email without `resend`, the
 * bearer secret and the daily cap hold, and the state directory holds no address, username or secret.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { INVITE_REALMS, InviteService, inviteServer, usernameCandidates } from "../src/invite-service.ts";
import type { InviteRealm } from "../src/invite-service.ts";
import { Journal } from "../src/journal.ts";
import { loadDefinition } from "../src/realm.ts";
import { addMember, reenrol, standIn } from "./support/stand-in.ts";
import type { StandIn } from "./support/stand-in.ts";

const SECRET = "s".repeat(16) + "-invite-service-test-secret";
const EMAIL = "Ada.Lovelace+games@Example.test";

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

async function setup(realm: InviteRealm, options: { dailyLimit?: number; now?: () => number } = {}): Promise<{ s: StandIn; dir: string; service: InviteService; call: (method: string, path: string, body?: unknown, secret?: string) => Promise<{ status: number; body: Record<string, unknown> }> }> {
  const s = await standIn();
  const dir = mkdtempSync(join(tmpdir(), "idp-invites-"));
  const kc = s.admin({ client: { realm, id: "invite-service", secret: "client-secret" } });
  const service = new InviteService(kc, new Journal(dir), loadDefinition({}, realm), options);
  const server = inviteServer(service, SECRET);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanups.push(
    () => s.close(),
    () => new Promise<void>((r) => server.close(() => r())),
    () => rmSync(dir, { recursive: true, force: true }),
  );
  const call = async (method: string, path: string, body?: unknown, secret = SECRET) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { s, dir, service, call };
}

const creates = (s: StandIn): string[] => s.requests.filter((q) => /^POST \/realms\/[^/]+\/users$/.test(q));

describe("usernameCandidates", () => {
  it("takes the local part, lower case, without its +tag, then numbered", () => {
    const c = usernameCandidates(EMAIL);
    expect(c[0]).toBe("ada.lovelace");
    expect(c[1]).toBe("ada.lovelace2");
    expect(c.at(-1)).toBe("ada.lovelace99");
    expect(c).toHaveLength(99);
  });

  it("makes every candidate a username the realm accepts", () => {
    for (const email of ["Ünïcode Näme@x.test", "-._x@x.test", "a@x.test", "@x.test", `${"long".repeat(30)}@x.test`, "o'brien@x.test"])
      for (const u of usernameCandidates(email)) expect(u, email).toMatch(/^[a-z0-9][a-z0-9._-]{1,62}$/);
  });
});

describe.each(INVITE_REALMS)("the invitation service in the %s realm", (realm) => {
  const start = (options: Parameters<typeof setup>[1] = {}) => setup(realm, options);
  const accounts = (s: StandIn) => s.realms.get(realm) ?? [];

  /** The service a new process would make on the same state directory. */
  const restarted = (s: StandIn, dir: string, options: Parameters<typeof setup>[1] = {}) =>
    new InviteService(s.admin({ client: { realm, id: "invite-service", secret: "client-secret" } }), new Journal(dir), loadDefinition({}, realm), options);

  it("after a restart, resumes a create that failed, and keeps its realm", async () => {
    const { s, dir, call } = await start();
    s.faults.push({ method: "POST", path: /^$/, kind: "error-before" });
    const failed = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    const again = await restarted(s, dir).start("request-0001", EMAIL);
    expect(again).toMatchObject({ operation: failed.body["operation"], state: "invited" });
    expect([accounts(s).length, s.mailed.length]).toEqual([1, 1]);
    expect([...s.realms.entries()].filter(([name, list]) => name !== realm && list.length)).toEqual([]);
  });

  it("after a restart, sends no second email for a lost answer until resend, and remembers the quota", async () => {
    const { s, dir, call } = await start({ dailyLimit: 1 });
    s.faults.push({ method: "PUT", path: /^\/execute-actions-email$/, kind: "lost-after" });
    await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    const service = restarted(s, dir, { dailyLimit: 1 });
    expect(await service.start("request-0001", EMAIL)).toMatchObject({ state: "unknown" });
    await expect(service.start("request-0001", "someone@else.test")).rejects.toMatchObject({ status: 409, code: "key_reused" });
    await expect(service.start("request-0002", "two@example.test")).rejects.toMatchObject({ status: 429 });
    expect(s.mailed).toHaveLength(1);
    expect(await service.resend("request-0001")).toMatchObject({ state: "invited" });
    expect([accounts(s).length, s.mailed.length]).toEqual([1, 2]);
  });

  it("signs in as its service account, creates the account under the derived username and sends one email", async () => {
    const { s, call } = await start();
    const r = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ requestId: "request-0001", state: "invited", username: "ada.lovelace" });
    expect(accounts(s).map((u) => [u.username, u.email])).toEqual([["ada.lovelace", "ada.lovelace+games@example.test"]]);
    expect(s.mailed).toHaveLength(1);
    expect(s.tokenGrants.every((g) => g === `${realm} client_credentials invite-service`)).toBe(true);
  });

  it("adds a number when the username is taken", async () => {
    const { s, call } = await start();
    addMember(s, realm, "ada.lovelace");
    addMember(s, realm, "ada.lovelace2");
    const r = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    expect(r.body).toMatchObject({ state: "invited", username: "ada.lovelace3" });
  });

  it("answers a second POST with the same key from the record: one account, one email", async () => {
    const { s, call } = await start();
    const first = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    const again = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ operation: first.body["operation"], state: "invited" });
    expect(creates(s)).toHaveLength(1);
    expect(s.mailed).toHaveLength(1);
  });

  it("runs overlapping POSTs with one key one after the other: one account, one email", async () => {
    const { s, call } = await start();
    const both = await Promise.all([1, 2].map(() => call("POST", "/invites", { requestId: "request-0001", email: EMAIL })));
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(both[0]!.body["operation"]).toBe(both[1]!.body["operation"]);
    expect(creates(s)).toHaveLength(1);
    expect(s.mailed).toHaveLength(1);
  });

  it("refuses a key reused with another address, and does nothing", async () => {
    const { s, call } = await start();
    await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    const r = await call("POST", "/invites", { requestId: "request-0001", email: "someone@else.test" });
    expect(r).toMatchObject({ status: 409, body: { error: "key_reused" } });
    expect(creates(s)).toHaveLength(1);
  });

  it("finishes a create whose answer was lost when the same key comes again", async () => {
    const { s, call } = await start();
    s.faults.push({ method: "POST", path: /^$/, kind: "lost-after" });
    const lost = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    expect(lost.body).toMatchObject({ state: "unknown" });
    expect(s.mailed).toHaveLength(0);
    const again = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    // The account the lost create made has the username and address. The operation names it and adopts
    // nothing until the owner confirms it (README, "Creation unknown"): no second create, no email.
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ operation: lost.body["operation"], state: "unknown" });
    expect(String(again.body["detail"])).toContain(accounts(s)[0]!.id);
    expect(creates(s)).toHaveLength(1);
    expect(accounts(s)).toHaveLength(1);
    expect(s.mailed).toHaveLength(0);
  });

  it("creates the account again when a create failed before it took effect and the same key comes again", async () => {
    const { s, call } = await start();
    s.faults.push({ method: "POST", path: /^$/, kind: "error-before" });
    const failed = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    expect(failed.body).toMatchObject({ state: "unknown" });
    expect(accounts(s)).toHaveLength(0);
    const again = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    expect(again.body).toMatchObject({ operation: failed.body["operation"], state: "invited", username: "ada.lovelace" });
    expect(accounts(s)).toHaveLength(1);
    expect(s.mailed).toHaveLength(1);
  });

  it("asks again for an email Keycloak refused, when the same key comes again", async () => {
    const { s, call } = await start();
    s.faults.push({ method: "PUT", path: /^\/execute-actions-email$/, kind: "refused" });
    const refused = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    expect(refused.body).toMatchObject({ state: "unsent" });
    expect(s.mailed).toHaveLength(0);
    const again = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    expect(again.body).toMatchObject({ state: "invited" });
    expect(creates(s)).toHaveLength(1);
    expect(s.mailed).toHaveLength(1);
  });

  it("sends no second email on a retry after a lost email answer; resend does", async () => {
    const { s, call } = await start();
    s.faults.push({ method: "PUT", path: /^\/execute-actions-email$/, kind: "lost-after" });
    const lost = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    expect(lost.body).toMatchObject({ state: "unknown" });
    expect(s.mailed).toHaveLength(1);
    await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    expect(s.mailed).toHaveLength(1);
    const resent = await call("POST", "/invites/request-0001/resend");
    expect(resent.body).toMatchObject({ state: "invited" });
    expect(s.mailed).toHaveLength(2);
  });

  it("reports enrolment once the member has followed the link and a resend looks", async () => {
    const { s, call } = await start();
    await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    reenrol(accounts(s)[0]!);
    const r = await call("POST", "/invites/request-0001/resend");
    expect(r.body).toMatchObject({ state: "enrolled" });
    expect(s.mailed).toHaveLength(1);
    expect((await call("GET", "/invites/request-0001")).body).toMatchObject({ state: "enrolled" });
  });

  it("refuses a caller without the secret, and touches nothing", async () => {
    const { s, call } = await start();
    for (const secret of ["", "wrong", SECRET.slice(0, -1), `${SECRET}x`]) {
      const r = await call("POST", "/invites", { requestId: "request-0001", email: EMAIL }, secret);
      expect(r.status, secret).toBe(401);
    }
    expect(s.requests).toHaveLength(0);
    expect(s.tokenGrants).toHaveLength(0);
  });

  it("refuses a short secret at start", () => {
    expect(() => inviteServer({} as InviteService, "x".repeat(31))).toThrow(/at least 32/);
  });

  it("refuses a malformed request id or address before anything is written", async () => {
    const { s, call, dir } = await start();
    expect((await call("POST", "/invites", { requestId: "short", email: EMAIL })).status).toBe(400);
    expect((await call("POST", "/invites", { requestId: "request-0001", email: "not-an-address" })).status).toBe(400);
    expect((await call("POST", "/invites", { requestId: 1, email: EMAIL })).status).toBe(400);
    expect(s.requests).toHaveLength(0);
    expect(readdirSync(join(dir, "operations"))).toHaveLength(0);
  });

  it("stops starting invitations at the daily limit, and keeps answering the ones already started", async () => {
    // From the real clock: the journal stamps each record with it, so a fixed date would stop
    // counting once the wall clock passed it.
    let now = Date.now();
    const { s, call } = await start({ dailyLimit: 2, now: () => now });
    expect((await call("POST", "/invites", { requestId: "request-0001", email: "one@x.test" })).status).toBe(200);
    expect((await call("POST", "/invites", { requestId: "request-0002", email: "two@x.test" })).status).toBe(200);
    expect(await call("POST", "/invites", { requestId: "request-0003", email: "three@x.test" })).toMatchObject({ status: 429, body: { error: "daily_limit" } });
    expect((await call("POST", "/invites", { requestId: "request-0001", email: "one@x.test" })).status).toBe(200);
    expect(creates(s)).toHaveLength(2);
    now += 86_400_000 + 60_000;
    expect((await call("POST", "/invites", { requestId: "request-0003", email: "three@x.test" })).status).toBe(200);
  });

  it("answers 404 for a key it has not seen", async () => {
    const { call } = await start();
    expect((await call("GET", "/invites/request-0404")).status).toBe(404);
    expect((await call("POST", "/invites/request-0404/resend")).status).toBe(404);
  });

  it("keeps no address, username, key or secret in the state directory", async () => {
    const { dir, call, s } = await start();
    await call("POST", "/invites", { requestId: "request-0001", email: EMAIL });
    const files = ["operations", "invite-keys"].flatMap((d) => readdirSync(join(dir, d)).map((n) => readFileSync(join(dir, d, n), "utf8")));
    expect(files.length).toBeGreaterThan(1);
    for (const text of files) for (const secret of ["ada.lovelace", "example.test", "request-0001", SECRET, s.token]) expect(text).not.toContain(secret);
  });
});
