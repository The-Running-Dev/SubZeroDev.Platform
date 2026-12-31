/**
 * One invitation service per realm (design/academy-realm-plan.md, F2): `INVITE_REALM` takes `members`
 * or `academy`, a journal record of another realm, instance or kind is refused, and two services do
 * not interfere. Against the local stand-in for the admin API; no Keycloak needed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { INVITE_REALMS, InviteService, inviteRealm, inviteServer } from "../src/invite-service.ts";
import type { InviteRealm } from "../src/invite-service.ts";
import { Journal } from "../src/journal.ts";
import type { JournalFaults, OperationRecord } from "../src/journal.ts";
import { loadDefinition } from "../src/realm.ts";
import { invite, resume } from "../src/reset.ts";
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

const service = (s: StandIn, realm: InviteRealm, dir: string, dailyLimit?: number, faults: JournalFaults = {}): InviteService =>
  new InviteService(s.admin({ client: { realm, id: "invite-service", secret: "client-secret" } }), new Journal(dir, faults), loadDefinition({}, realm), dailyLimit ? { dailyLimit } : {});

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

/** Requests that change an account or send mail. */
const effects = (s: StandIn): string[] => s.requests.filter((q) => !q.startsWith("GET"));

describe("a record that changes under a running service", () => {
  const changes: [string, (r: OperationRecord) => Partial<OperationRecord>][] = [
    ["a same-realm reset", () => ({ kind: "reset", user: "00000000-0000-4000-8000-000000000000", phase: "disable" })],
    ["another realm's invitation", () => ({ realm: "members" })],
    ["another instance's invitation", () => ({ instance: "https://elsewhere.example.test" })],
  ];

  /**
   * An academy service over one unfinished invitation, whose record is replaced once the next
   * operation holds its lock: after the service looked it up, before the operation reads it again.
   */
  async function raced(fault: { method: string; path: RegExp; kind: "error-before" | "refused" }, change: (r: OperationRecord) => Partial<OperationRecord>) {
    const s = await keycloak();
    const dir = state();
    let armed: string | undefined;
    const running = service(s, "academy", dir, undefined, {
      locked: () => {
        if (!armed) return;
        const journal = new Journal(dir);
        const record = journal.read(armed);
        armed = undefined;
        journal.write({ ...record, ...change(record) });
      },
    });
    s.faults.push(fault);
    const { operation } = await running.start(KEY, EMAIL);
    armed = operation;
    return { s, running, before: effects(s).length, fired: () => armed === undefined };
  }

  it.each(changes)("to %s is refused before a resumed create", async (_label, change) => {
    const { s, running, before, fired } = await raced({ method: "POST", path: /^$/, kind: "error-before" }, change);
    await expect(running.start(KEY, EMAIL)).rejects.toMatchObject({ code: "foreign_record" });
    expect(fired()).toBe(true);
    expect([effects(s).length, s.mailed.length, accounts(s, "academy").length]).toEqual([before, 0, 0]);
  });

  it.each(changes)("to %s is refused before a resend", async (_label, change) => {
    const { s, running, before, fired } = await raced({ method: "PUT", path: /^\/execute-actions-email$/, kind: "refused" }, change);
    await expect(running.resend(KEY)).rejects.toMatchObject({ code: "foreign_record" });
    expect(fired()).toBe(true);
    expect([effects(s).length, s.mailed.length]).toEqual([before, 0]);
  });

  it("that is foreign and unrelated to the key stops every start and resend, before any request", async () => {
    const s = await keycloak();
    const dir = state();
    const running = service(s, "academy", dir);
    await running.start(KEY, EMAIL);
    const other = await running.start("request-0002", "two@example.test");
    const journal = new Journal(dir);
    journal.write({ ...journal.read(other.operation), realm: "members" });
    const before = [s.requests.length, s.mailed.length];
    for (const call of [() => running.start(KEY, EMAIL), () => running.resend(KEY), () => running.start("request-0003", "three@example.test")])
      await expect(call()).rejects.toMatchObject({ code: "foreign_record" });
    expect([s.requests.length, s.mailed.length]).toEqual(before);
  });

  it("leaves the owner's CLI free to resume on a journal of its own", async () => {
    const s = await keycloak();
    const journal = new Journal(state());
    s.faults.push({ method: "POST", path: /^$/, kind: "error-before" });
    let id = "";
    await expect(invite(s.admin(), journal, loadDefinition({}, "academy"), "ada", EMAIL, { started: (r) => void (id = r.id) })).rejects.toThrow();
    expect(await resume(s.admin(), journal, id, { username: "ada", email: EMAIL })).toMatchObject({ phase: "mail" });
  });
});

describe("the state directory's owner", () => {
  it("is named at the first start, so a second realm cannot share an empty volume", async () => {
    const s = await keycloak();
    const dir = state();
    service(s, "members", dir);
    expect(() => service(s, "academy", dir)).toThrow(/belongs to .*"members".*each service keeps its own/);
    expect(() => service(s, "members", dir)).not.toThrow();
  });

  it("is claimed on a members journal written before the marker, which stays readable", async () => {
    const s = await keycloak();
    const dir = state();
    const record = await invite(s.admin(), new Journal(dir), loadDefinition({}, "members"), "ada", EMAIL);
    expect(existsSync(join(dir, "owner.json"))).toBe(false);
    service(s, "members", dir);
    expect(existsSync(join(dir, "owner.json"))).toBe(true);
    expect(new Journal(dir).read(record.id)).toEqual(record);
  });

  it("refuses a marker it cannot match", async () => {
    const s = await keycloak();
    const dir = state();
    new Journal(dir);
    writeFileSync(join(dir, "owner.json"), "");
    expect(() => service(s, "members", dir)).toThrow(/belongs to/);
  });
});
