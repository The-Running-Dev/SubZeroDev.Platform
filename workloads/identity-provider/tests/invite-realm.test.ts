/**
 * One invitation service per realm (design/academy-realm-plan.md, F2): `INVITE_REALM` takes `members`
 * or `academy`, a journal record of another realm, instance or kind is refused, and two services do
 * not interfere. Against the local stand-in for the admin API; no Keycloak needed.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { INVITE_REALMS, InviteService, inviteRealm, inviteServer } from "../src/invite-service.ts";
import type { InviteRealm } from "../src/invite-service.ts";
import { Journal } from "../src/journal.ts";
import type { OperationRecord } from "../src/journal.ts";
import { loadDefinition } from "../src/realm.ts";
import { standIn } from "./support/stand-in.ts";
import type { StandIn } from "./support/stand-in.ts";

const EMAIL = "ada@example.test";
const KEY = "request-0001";

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

async function keycloak(): Promise<StandIn> {
  const s = await standIn();
  cleanups.push(() => s.close());
  return s;
}

function state(): string {
  const dir = mkdtempSync(join(tmpdir(), "idp-realm-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const service = (s: StandIn, realm: InviteRealm, dir: string, dailyLimit?: number): InviteService =>
  new InviteService(s.admin({ client: { realm, id: "invite-service", secret: "client-secret" } }), new Journal(dir), loadDefinition({}, realm), dailyLimit ? { dailyLimit } : {});

const accounts = (s: StandIn, realm: string): string[] => (s.realms.get(realm) ?? []).map((u) => u.email);

describe("INVITE_REALM", () => {
  it("is members when absent, and members or academy when given", () => {
    expect(inviteRealm(undefined)).toBe("members");
    for (const realm of INVITE_REALMS) expect(inviteRealm(realm)).toBe(realm);
  });

  it.each(["operators", "", "Academy", "master", "members "])("refuses %j", (value) => {
    expect(() => inviteRealm(value)).toThrow(/INVITE_REALM takes members or academy/);
  });

  it.each(["operators", ""])("stops the process for %j", (value) => {
    const run = spawnSync(process.execPath, ["src/invites.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { PATH: process.env["PATH"], INVITE_REALM: value, INVITE_CLIENT_SECRET: "x", INVITE_API_SECRET: "x".repeat(32), IDP_STATE_DIR: state(), PORT: "0" },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/INVITE_REALM takes/);
  });
});

describe("a service and its realm", () => {
  it("an academy service creates academy accounts only", async () => {
    const s = await keycloak();
    expect(await service(s, "academy", state()).start(KEY, EMAIL)).toMatchObject({ state: "invited" });
    expect(accounts(s, "academy")).toEqual([EMAIL]);
    expect(accounts(s, "members")).toEqual([]);
    expect(s.tokenGrants.every((g) => g === "academy client_credentials invite-service")).toBe(true);
  });

  it("keeps the same key in the two services apart, and counts their daily limits apart", async () => {
    const s = await keycloak();
    const members = service(s, "members", state(), 1);
    const academy = service(s, "academy", state(), 1);
    const a = await academy.start(KEY, EMAIL);
    await expect(academy.start("request-0002", "two@example.test")).rejects.toMatchObject({ status: 429 });
    const m = await members.start(KEY, EMAIL);
    expect(m).toMatchObject({ state: "invited" });
    expect(m.operation).not.toBe(a.operation);
    expect([accounts(s, "members"), accounts(s, "academy")]).toEqual([[EMAIL], [EMAIL]]);
  });

  it("refuses the other service's caller secret", async () => {
    const s = await keycloak();
    const secrets = { members: "m".repeat(32), academy: "a".repeat(32) };
    for (const realm of INVITE_REALMS) {
      const server = inviteServer(service(s, realm, state()), secrets[realm]);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
      const other = secrets[realm === "members" ? "academy" : "members"];
      const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/invites/${KEY}`, { headers: { authorization: `Bearer ${other}` } });
      expect(answer.status).toBe(401);
    }
  });
});

describe("a journal record that is not the service's own", () => {
  const foreign: [string, Partial<OperationRecord>][] = [
    ["another realm", { realm: "members" }],
    ["another instance", { instance: "https://elsewhere.example.test" }],
    ["another kind", { kind: "reset" }],
  ];

  /** An academy service with one invitation, and that invitation's record. */
  async function invited(): Promise<{ s: StandIn; dir: string; running: InviteService; journal: Journal; record: OperationRecord }> {
    const s = await keycloak();
    const dir = state();
    const running = service(s, "academy", dir);
    const { operation } = await running.start(KEY, EMAIL);
    const journal = new Journal(dir);
    return { s, dir, running, journal, record: journal.read(operation) };
  }

  it.each(foreign)("of %s stops the service at start", async (_label, patch) => {
    const { s, dir, journal, record } = await invited();
    journal.write({ ...record, ...patch });
    expect(() => service(s, "academy", dir)).toThrow(/this service invites into realm academy/);
  });

  it.each(foreign)("of %s is refused when loaded, and nothing is sent", async (_label, patch) => {
    const { s, running, journal, record } = await invited();
    journal.write({ ...record, ...patch });
    const before = [s.requests.length, s.mailed.length];
    for (const call of [() => running.start(KEY, EMAIL), () => running.resend(KEY), () => running.status(KEY)]) {
      await expect(call()).rejects.toMatchObject({ status: 409, code: "foreign_record" });
    }
    expect([s.requests.length, s.mailed.length]).toEqual(before);
  });
});
