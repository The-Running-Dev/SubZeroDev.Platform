/**
 * The owner reset as a resumable operation (decided 2026-11-30), in both realms, against a local
 * stand-in for the admin API; no Keycloak needed. A reset is several admin requests that each commit
 * on their own, so the coordinator journals each step before it takes it, and a later command in a
 * new process continues from the journal. These tests stop it at every durable boundary — a crash
 * after a checkpoint, a checkpoint write that fails after its effect, an answer lost after the request
 * took effect — and then continue from a fresh journal and a fresh admin client, as a new process
 * would, and hold it to the same end: the subject kept, every old credential, session and grant gone,
 * the account enabled again only after that was read back, and never a destructive step after an
 * enrolment email could have gone out.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { UncertainRequestError } from "../src/admin.ts";
import { Journal, JournalError, LockedError } from "../src/journal.ts";
import { LINK_LIFESPAN_SECONDS } from "../src/members.ts";
import type { ResetRecord } from "../src/journal.ts";
import { REALMS, loadDefinition } from "../src/realm.ts";
import type { RealmName } from "../src/realm.ts";
import { ResetRefused, reset, resend, resume, status } from "../src/reset.ts";
import { addMember, reenrol, standIn } from "./support/stand-in.ts";
import type { Account, StandIn } from "./support/stand-in.ts";

const WORKLOAD = fileURLToPath(new URL("..", import.meta.url));

class Crash extends Error {}

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

async function setup(): Promise<{ s: StandIn; dir: string }> {
  const s = await standIn();
  const dir = mkdtempSync(join(tmpdir(), "idp-state-"));
  cleanups.push(() => s.close(), () => rmSync(dir, { recursive: true, force: true }));
  return { s, dir };
}

/** The only operation in the journal (a crashed command never told anyone its id). */
const onlyOperation = (dir: string): string => {
  const ids = readdirSync(join(dir, "operations")).filter((n) => n.endsWith(".json"));
  expect(ids).toHaveLength(1);
  return ids[0]!.slice(0, -".json".length);
};

const mutating = (s: StandIn): string[] => s.requests.filter((r) => !r.startsWith("GET"));
const lastMail = (r: ResetRecord) => r.mail.at(-1)?.submission;

/** The end every interrupted reset must reach: subject kept, nothing old left, enabled, one link acknowledged. */
function expectSecuredAndMailed(s: StandIn, account: Account, old: string[], r: ResetRecord): void {
  expect(r.user).toBe(account.id);
  expect(r.phase).toBe("mail");
  expect(lastMail(r)).toBe("acknowledged");
  expect(account.credentials.filter((c) => old.includes(c.id))).toEqual([]);
  expect(account.consents).toEqual([]);
  expect(account.sessions).toBe(0);
  expect(account.enabled).toBe(true);
  expect(s.mailed.length).toBeGreaterThanOrEqual(1);
  expect(s.mailed.every((id) => id === account.id)).toBe(true);
  // Nothing was enabled or mailed before the revocation was complete.
  const firstEnable = s.requests.findIndex((q) => q.endsWith("enabled=true"));
  const lastRevoke = s.requests.reduce((at, q, i) => (q.startsWith("DELETE") || q.endsWith("/logout") ? i : at), -1);
  const firstMail = s.requests.findIndex((q) => q.endsWith("/execute-actions-email"));
  expect(firstEnable).toBeGreaterThan(lastRevoke);
  expect(firstMail).toBeGreaterThan(firstEnable);
}

/** Continues an interrupted reset as a new process would; resends once when the first link's fate is unknown. */
async function finish(s: StandIn, dir: string, realm: RealmName): Promise<ResetRecord> {
  const id = onlyOperation(dir);
  let r = await resume(s.admin(), new Journal(dir), id, { realm });
  if (lastMail(r) !== "acknowledged") {
    expect(["sending", "unknown"]).toContain(lastMail(r));
    r = await resend(s.admin(), new Journal(dir), id, { realm });
  }
  return r;
}

describe.each(REALMS)("the owner reset in the %s realm", (name: RealmName) => {
  const def = loadDefinition({}, name);
  const realm = def.realm.realm;

  it("S19.2: the reset's link and a resend each ask for the decided lifetime", async () => {
    const { s, dir } = await setup();
    addMember(s, realm, "member");
    const r = await reset(s.admin(), new Journal(dir), def, "member");
    await resend(s.admin(), new Journal(dir), r.id, { realm });
    expect(s.mailed).toHaveLength(2);
    expect(s.linkLifespans).toEqual([String(LINK_LIFESPAN_SECONDS), String(LINK_LIFESPAN_SECONDS)]);
  });

  it("disables, revokes, reads back, re-enables and then mails, in that order", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    const old = account.credentials.map((c) => c.id);
    const r = await reset(s.admin(), new Journal(dir), def, "member");
    expectSecuredAndMailed(s, account, old, r);
    expect(s.mailed).toEqual([account.id]);
    expect(r.found.credentials.map((c) => c.id).sort()).toEqual([...old].sort());
    expect(r.found.consents).toEqual(["game-cli"]);
    expect(r.secured).toBeDefined();
    expect(mutating(s)[0]).toMatch(/enabled=false$/);
  });

  it("does nothing to the account when the first journal write fails", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    const journal = new Journal(dir, { beforeWrite: () => { throw new Error("disk full"); } });
    await expect(reset(s.admin(), journal, def, "member")).rejects.toThrow(/disk full/);
    expect(mutating(s)).toEqual([]);
    expect(account.credentials).toHaveLength(2);
    expect(account.enabled).toBe(true);
  });

  // How many records a clean reset writes; every one of them is a boundary to crash at.
  const writesOfACleanRun = async (): Promise<number> => {
    const { s, dir } = await setup();
    addMember(s, realm, "member");
    let n = 0;
    await reset(s.admin(), new Journal(dir, { beforeWrite: () => void n++ }), def, "member");
    return n;
  };

  it("finishes from the journal in a fresh process after a crash just after any checkpoint", async () => {
    const total = await writesOfACleanRun();
    expect(total).toBeGreaterThanOrEqual(6);
    for (let k = 1; k <= total; k++) {
      const { s, dir } = await setup();
      const account = addMember(s, realm, "member");
      const old = account.credentials.map((c) => c.id);
      let n = 0;
      const crashed = reset(s.admin(), new Journal(dir), def, "member", {
        checkpoint: () => {
          if (++n === k) throw new Crash(`crash after checkpoint ${k}`);
        },
      });
      await expect(crashed, `checkpoint ${k}`).rejects.toThrow(Crash);
      // A crash before the revocation finished leaves the account disabled.
      if (s.requests.some((q) => q.endsWith("enabled=false")) && !s.requests.some((q) => q.endsWith("enabled=true"))) expect(account.enabled, `checkpoint ${k}`).toBe(false);
      expectSecuredAndMailed(s, account, old, await finish(s, dir, name));
      expect(s.mailed.length, `checkpoint ${k}`).toBeLessThanOrEqual(2);
    }
  });

  it("finishes in a fresh process when a checkpoint write fails after its effect took place", async () => {
    const total = await writesOfACleanRun();
    for (let k = 2; k <= total; k++) {
      const { s, dir } = await setup();
      const account = addMember(s, realm, "member");
      const old = account.credentials.map((c) => c.id);
      let n = 0;
      const journal = new Journal(dir, {
        beforeWrite: () => {
          if (++n === k) throw new Error(`write ${k} failed`);
        },
      });
      await expect(reset(s.admin(), journal, def, "member"), `write ${k}`).rejects.toThrow(`write ${k} failed`);
      expectSecuredAndMailed(s, account, old, await finish(s, dir, name));
    }
  });

  for (const [what, method, path, when] of [
    ["the disable", "PUT", /^$/, (l: string) => l.endsWith("enabled=false")],
    ["the logout", "POST", /^\/logout$/, undefined],
    ["a grant revocation", "DELETE", /^\/consents\//, undefined],
    ["a credential removal", "DELETE", /^\/credentials\//, undefined],
    ["the re-enable", "PUT", /^$/, (l: string) => l.endsWith("enabled=true")],
  ] as const) {
    it(`finishes after the answer to ${what} is lost once it took effect`, async () => {
      const { s, dir } = await setup();
      const account = addMember(s, realm, "member");
      const old = account.credentials.map((c) => c.id);
      s.faults.push({ method, path, kind: "lost-after", ...(when ? { when } : {}) });
      await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow(/no complete answer/);
      expectSecuredAndMailed(s, account, old, await finish(s, dir, name));
      expect(s.mailed).toEqual([account.id]);
    });
  }

  it("records the email as unknown when its answer is lost, and resume does not send it again", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    s.faults.push({ method: "PUT", path: /^\/execute-actions-email$/, kind: "lost-after" });
    const r = await reset(s.admin(), new Journal(dir), def, "member");
    expect(lastMail(r)).toBe("unknown");
    expect(s.mailed).toEqual([account.id]);
    const again = await resume(s.admin(), new Journal(dir), r.id, { realm: name });
    expect(lastMail(again)).toBe("unknown");
    expect(s.mailed).toEqual([account.id]);
  });

  // S15.3: a Keycloak that takes a change and then stops answering. The deadline ends the command, the
  // change was sent once, and the record says its outcome is unknown. Resume looks at the account
  // before it acts, so it does not send the disable or the removal again; it repeats the logout,
  // which revocation always starts with and which ends nothing more the second time.
  const DEADLINE = 300;
  for (const [what, method, path, when, resumeRepeats] of [
    ["the disable", "PUT", /^$/, (l: string) => l.endsWith("enabled=false"), false],
    ["the logout", "POST", /^\/logout$/, undefined, true],
    ["a credential removal", "DELETE", /^\/credentials\//, undefined, false],
  ] as const) {
    it(`records ${what} as unknown when Keycloak stops answering, sends it once, and resume finishes`, async () => {
      const { s, dir } = await setup();
      const account = addMember(s, realm, "member");
      const old = account.credentials.map((c) => c.id);
      s.faults.push({ method, path, kind: "hang-after", ...(when ? { when } : {}) });
      const started = Date.now();
      await expect(reset(s.admin({ requestTimeoutMs: DEADLINE }), new Journal(dir), def, "member")).rejects.toThrow(UncertainRequestError);
      expect(Date.now() - started).toBeLessThan(DEADLINE + 1000);
      const hung = s.requests.find((q) => q.startsWith(`${method} `) && path.test(q.split(`/users/${account.id}`)[1]!.split(" ")[0]!) && (when?.(q) ?? true))!;
      expect(s.requests.filter((q) => q === hung)).toHaveLength(1);
      const record = new Journal(dir).read(onlyOperation(dir));
      expect(record.phase).not.toBe("stopped");
      expect(record.notes.join("\n")).toMatch(/whether it took effect is unknown/);
      expectSecuredAndMailed(s, account, old, await finish(s, dir, name));
      if (!resumeRepeats) expect(s.requests.filter((q) => q === hung)).toHaveLength(1);
      expect(s.mailed).toEqual([account.id]);
    });
  }

  it("records the email as unknown when Keycloak stops answering it, and resume does not send it again", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    s.faults.push({ method: "PUT", path: /^\/execute-actions-email$/, kind: "hang-after" });
    const started = Date.now();
    const r = await reset(s.admin({ requestTimeoutMs: DEADLINE }), new Journal(dir), def, "member");
    expect(Date.now() - started).toBeLessThan(DEADLINE + 1000);
    expect(lastMail(r)).toBe("unknown");
    const again = await resume(s.admin(), new Journal(dir), r.id, { realm: name });
    expect(lastMail(again)).toBe("unknown");
    expect(s.mailed).toEqual([account.id]);
    expect(s.requests.filter((q) => q.endsWith("/execute-actions-email"))).toHaveLength(1);
  });

  it("calls a server error on the email unknown; resend sends a new link and removes nothing", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    s.faults.push({ method: "PUT", path: /^\/execute-actions-email$/, kind: "error-before" });
    const r = await reset(s.admin(), new Journal(dir), def, "member");
    expect(lastMail(r)).toBe("unknown"); // a 500 may have been sent
    const before = mutating(s).length;
    const again = await resend(s.admin(), new Journal(dir), r.id, { realm: name });
    expect(lastMail(again)).toBe("acknowledged");
    expect(again.mail).toHaveLength(2);
    expect(mutating(s).slice(before)).toEqual([`PUT /realms/${realm}/users/${account.id}/execute-actions-email`]);
  });

  it("leaves the replacement credentials and sessions alone when resumed or resent after re-enrolment", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    const r = await reset(s.admin(), new Journal(dir), def, "member");
    const replacement = reenrol(account);
    const before = mutating(s).length;
    const resumed = await resume(s.admin(), new Journal(dir), r.id, { realm: name });
    expect(resumed.phase).toBe("completed");
    await expect(resend(s.admin(), new Journal(dir), r.id, { realm: name })).rejects.toThrow(ResetRefused);
    expect(mutating(s).slice(before)).toEqual([]);
    expect(account.credentials.map((c) => c.id)).toEqual(replacement);
    expect(account.sessions).toBe(1);
    expect(s.mailed).toEqual([account.id]);
  });

  it("stops for the owner on a partial enrolment, without resending or removing anything", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    const r = await reset(s.admin(), new Journal(dir), def, "member");
    reenrol(account, ["webauthn-passwordless"]);
    const before = mutating(s).length;
    const resent = await resend(s.admin(), new Journal(dir), r.id, { realm: name });
    expect(resent.phase).toBe("stopped");
    expect(resent.stop).toMatch(/partial/);
    expect(mutating(s).slice(before)).toEqual([]);
    expect(account.credentials).toHaveLength(1);
  });

  it("stops instead of sending when the account's address changed since the reset began", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    s.faults.push({ method: "PUT", path: /^\/execute-actions-email$/, kind: "error-before" });
    const r = await reset(s.admin(), new Journal(dir), def, "member");
    account.email = "someone-else@identity-provider.test";
    const resent = await resend(s.admin(), new Journal(dir), r.id, { realm: name });
    expect(resent.phase).toBe("stopped");
    expect(resent.stop).toMatch(/address/);
    expect(s.mailed).toEqual([]);
  });

  it("does not undo a suspension made after the account was re-enabled", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    const r = await reset(s.admin(), new Journal(dir), def, "member");
    account.enabled = false;
    const before = mutating(s).length;
    const resent = await resend(s.admin(), new Journal(dir), r.id, { realm: name });
    expect(resent.phase).toBe("stopped");
    expect(resent.stop).toMatch(/disabled/);
    expect(mutating(s).slice(before)).toEqual([]);
    expect(account.enabled).toBe(false);
  });

  it("disables again an account someone re-enabled while its revocation was unfinished", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    const old = account.credentials.map((c) => c.id);
    s.faults.push({ method: "POST", path: /^\/logout$/, kind: "error-before" });
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow(/answered 500/);
    account.enabled = true;
    const r = await finish(s, dir, name);
    expectSecuredAndMailed(s, account, old, r);
    expect(r.notes.join("\n")).toMatch(/enabled/);
    expect(s.requests.filter((q) => q.endsWith("enabled=false"))).toHaveLength(2);
  });

  it("refuses an account that is already disabled, and changes nothing", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member", false);
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow(/disabled/);
    expect(mutating(s)).toEqual([]);
    expect(account.credentials).toHaveLength(2);
    expect(readdirSync(join(dir, "operations"))).toEqual([]);
  });

  it("refuses a member that does not exist", async () => {
    const { s, dir } = await setup();
    await expect(reset(s.admin(), new Journal(dir), def, "nobody")).rejects.toThrow(/does not exist/);
  });

  it("refuses a new reset while one is unfinished, naming it", async () => {
    const { s, dir } = await setup();
    addMember(s, realm, "member");
    s.faults.push({ method: "POST", path: /^\/logout$/, kind: "error-before" });
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow();
    const id = onlyOperation(dir);
    const before = mutating(s).length;
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow(new RegExp(`resume ${id}`));
    expect(mutating(s).slice(before)).toEqual([]);
  });

  it("refuses a new reset while the last one's link is unanswered, and allows one once it was used", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    const first = await reset(s.admin(), new Journal(dir), def, "member");
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow(new RegExp(`resend ${first.id}`));
    reenrol(account);
    const second = await reset(s.admin(), new Journal(dir), def, "member");
    expect(second.id).not.toBe(first.id);
    expect(new Journal(dir).read(first.id).phase).toBe("completed");
    expect(account.credentials).toEqual([]);
  });

  it("does not take a 404 to a credential removal as removed while the credential is still listed", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    s.faults.push({ method: "DELETE", path: /^\/credentials\//, kind: "not-found-kept" });
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow(/answered 404 to DELETE .*credentials.*still on the account/);
    expect(account.credentials.length).toBeGreaterThan(0);
    expect(account.enabled).toBe(false);
    expect(s.mailed).toEqual([]);
  });

  it("does not re-enable or mail until the revocation reads back complete, however the requests were answered", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    const old = account.credentials.map((c) => c.id);
    s.faults.push({ method: "POST", path: /^\/logout$/, kind: "ignored" });
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow(/did not hold: 2 session/);
    const id = onlyOperation(dir);
    expect(new Journal(dir).read(id).phase).toBe("revoke");
    expect(new Journal(dir).read(id).secured).toBeUndefined();
    expect(account.enabled).toBe(false);
    expect(s.mailed).toEqual([]);
    expectSecuredAndMailed(s, account, old, await finish(s, dir, name));
  });

  it("stops, and does not call a 404 success, when the account itself is gone", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    s.faults.push({ method: "POST", path: /^\/logout$/, kind: "error-before" });
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow();
    const list = s.realms.get(realm)!;
    list.splice(list.indexOf(account), 1);
    addMember(s, realm, "member"); // the same username, another account: never adopted
    const r = await resume(s.admin(), new Journal(dir), onlyOperation(dir), { realm: name });
    expect(r.phase).toBe("stopped");
    expect(r.stop).toMatch(/no longer exists/);
    expect(s.mailed).toEqual([]);
    expect(s.realms.get(realm)![0]!.credentials).toHaveLength(2);
  });

  it("touches nothing and changes no record when the journal record is unreadable", async () => {
    const { s, dir } = await setup();
    addMember(s, realm, "member");
    addMember(s, realm, "other");
    s.faults.push({ method: "POST", path: /^\/logout$/, kind: "error-before" });
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow();
    const id = onlyOperation(dir);
    const file = join(dir, "operations", `${id}.json`);
    writeFileSync(file, "{ torn");
    const before = mutating(s).length;
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name })).rejects.toThrow(JournalError);
    await expect(reset(s.admin(), new Journal(dir), def, "other")).rejects.toThrow(JournalError);
    expect(mutating(s).slice(before)).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("{ torn");
  });

  it("refuses to start over on an account left disabled by a reset whose journal was lost", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    s.faults.push({ method: "POST", path: /^\/logout$/, kind: "error-before" });
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow();
    const id = onlyOperation(dir);
    rmSync(dir, { recursive: true, force: true });
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name })).rejects.toThrow(/no operation/);
    const before = mutating(s).length;
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow(/disabled/);
    expect(mutating(s).slice(before)).toEqual([]);
    expect(account.enabled).toBe(false);
  });

  it("keeps no address, username or token in the journal", async () => {
    const { s, dir } = await setup();
    addMember(s, realm, "distinctive-member");
    const r = await reset(s.admin(), new Journal(dir), def, "distinctive-member");
    const text = readFileSync(join(dir, "operations", `${r.id}.json`), "utf8");
    expect(text).not.toContain("distinctive-member");
    expect(text).not.toContain("identity-provider.test");
    expect(text).not.toContain(s.token);
    if (process.platform !== "win32") expect(statSync(join(dir, "operations", `${r.id}.json`)).mode & 0o777).toBe(0o600);
  });

  it("refuses while another command holds the account, and breaks a lock its dead holder left", async () => {
    const { s, dir } = await setup();
    const account = addMember(s, realm, "member");
    const journal = new Journal(dir);
    await journal.withLock(s.url, realm, account.id, async () => {
      await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow(LockedError);
    });
    expect(mutating(s)).toEqual([]);
    // A lock from a process on this host that is no longer running.
    const { hostname } = await import("node:os");
    const { createHash } = await import("node:crypto");
    const key = createHash("sha256").update(`${s.url}\0${realm}\0${account.id}`).digest("hex");
    writeFileSync(join(dir, "locks", `${key}.lock`), JSON.stringify({ pid: 2 ** 22 + 12345, host: hostname(), at: "then" }));
    expect((await reset(s.admin(), new Journal(dir), def, "member")).phase).toBe("mail");
  });
});

describe("binding an operation to its instance and realm", () => {
  it("refuses to continue an operation against another realm or another Keycloak", async () => {
    const { s, dir } = await setup();
    const ops = loadDefinition({}, "operators");
    const operator = addMember(s, ops.realm.realm, "person");
    const member = addMember(s, loadDefinition({}, "members").realm.realm, "person");
    s.faults.push({ method: "POST", path: /^\/logout$/, kind: "error-before" });
    await expect(reset(s.admin(), new Journal(dir), ops, "person")).rejects.toThrow();
    const id = onlyOperation(dir);
    const before = s.requests.length;
    await expect(resume(s.admin(), new Journal(dir), id, { realm: "members" })).rejects.toThrow(ResetRefused);
    const elsewhere = await standIn();
    cleanups.push(() => elsewhere.close());
    await expect(resume(elsewhere.admin(), new Journal(dir), id)).rejects.toThrow(/instance/);
    expect(s.requests.length).toBe(before);
    // Continued where it belongs, it never touches the members realm.
    await resume(s.admin(), new Journal(dir), id);
    expect(s.requests.filter((q) => q.includes("/realms/members/"))).toEqual([]);
    expect(member.credentials).toHaveLength(2);
    expect(operator.credentials).toEqual([]);
  });

  it("status reads the record and the account and changes neither", async () => {
    const { s, dir } = await setup();
    const def = loadDefinition({}, "members");
    const account = addMember(s, def.realm.realm, "member");
    const r = await reset(s.admin(), new Journal(dir), def, "member");
    reenrol(account);
    const before = mutating(s).length;
    const seen = await status(s.admin(), new Journal(dir), r.id);
    expect(seen.record.phase).toBe("mail");
    expect(seen.observed).toMatchObject({ account: "present", enrolment: "complete" });
    expect(mutating(s).slice(before)).toEqual([]);
    expect(new Journal(dir).read(r.id).phase).toBe("mail");
  });
});

describe("the commands, in a new process each", () => {
  const run = promisify(execFile);
  const cli = async (args: string[], env: Record<string, string>) => {
    try {
      const { stdout, stderr } = await run(process.execPath, ["src/cli.ts", ...args], { cwd: WORKLOAD, env: { PATH: process.env["PATH"] ?? "", SystemRoot: process.env["SystemRoot"] ?? "", ...env } });
      return { code: 0, out: stdout + stderr };
    } catch (e) {
      const x = e as { code: number; stdout: string; stderr: string };
      return { code: x.code, out: x.stdout + x.stderr };
    }
  };

  it("refuses invite, reset, status, resume and resend without a state directory", async () => {
    for (const args of [["invite", "member", "--email", "member@identity-provider.test"], ["reset", "member"], ["status"], ["resume", "r-0"], ["resend", "r-0"]]) {
      const r = await cli(args, { KC_BOOTSTRAP_ADMIN_PASSWORD: randomBytes(12).toString("hex") });
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.out).toMatch(/--state DIR|IDP_STATE_DIR/);
    }
  });

  it("starts a reset in one process and finishes it from the journal in another", async () => {
    const { s, dir } = await setup();
    const def = loadDefinition({}, "members");
    const account = addMember(s, def.realm.realm, "member");
    const old = account.credentials.map((c) => c.id);
    const env = { KC_BASE_URL: s.url, KC_BOOTSTRAP_ADMIN_PASSWORD: randomBytes(12).toString("hex"), IDP_STATE_DIR: dir };
    s.faults.push({ method: "DELETE", path: /^\/credentials\//, kind: "error-before" });
    const first = await cli(["reset", "member"], env);
    expect(first.code, first.out).toBe(1);
    const id = onlyOperation(dir);
    expect(first.out).toContain(id);
    expect(first.out).toContain(`resume ${id}`);
    expect(account.enabled).toBe(false);

    const shown = await cli(["status", id], env);
    expect(shown.code, shown.out).toBe(1);
    expect(shown.out).toMatch(/revoke/);

    const second = await cli(["resume", id], env);
    expect(second.code, second.out).toBe(0);
    expect(second.out).toMatch(/acknowledged/);
    expectSecuredAndMailed(s, account, old, new Journal(dir).read(id));
    for (const out of [first.out, shown.out, second.out]) {
      expect(out).not.toContain(account.email);
      expect(out).not.toContain(s.token);
    }

    reenrol(account);
    const resent = await cli(["resend", id], env);
    expect(resent.code, resent.out).toBe(0);
    expect(resent.out).toMatch(/acknowledged/); // the previous attempt, shown first
    expect(resent.out).toMatch(/completed|enrolled/);
    expect(s.mailed).toEqual([account.id]);
  });
});
