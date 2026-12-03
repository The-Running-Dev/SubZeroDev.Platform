/**
 * The invitation as a resumable operation (S16), in both realms, against a local stand-in for the
 * admin API; no Keycloak needed. An invitation is a create and an email, two admin requests that each
 * commit on their own, so the coordinator writes its record before the create and the account's id
 * once Keycloak names it, and a later command in a new process continues from the record. These
 * tests stop it at every durable boundary — a crash after a checkpoint, a checkpoint write that fails
 * after its effect, a create whose answer is lost — and continue from a fresh journal and a fresh
 * admin client, as a new process would. The end is the uninterrupted run's: one account, its id in
 * the record, one email acknowledged for it. An account whose creation was never confirmed is
 * reported and never adopted until the owner names it, and nothing deletes an account.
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
import { Journal, LockedError, fingerprint, lockKey } from "../src/journal.ts";
import type { ResetRecord } from "../src/journal.ts";
import { REALMS, loadDefinition } from "../src/realm.ts";
import type { RealmName } from "../src/realm.ts";
import { ResetRefused, invite, reset, resend, resume, status } from "../src/reset.ts";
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

const USERNAME = "invitee";
const EMAIL = "Invitee@Identity-Provider.test";
const WHO = { username: USERNAME, email: EMAIL };

/** The only operation in the journal (a crashed command never told anyone its id). */
const onlyOperation = (dir: string): string => {
  const ids = readdirSync(join(dir, "operations")).filter((n) => n.endsWith(".json"));
  expect(ids).toHaveLength(1);
  return ids[0]!.slice(0, -".json".length);
};

const CREATE = /^POST \/realms\/[^/]+\/users$/;
const creates = (s: StandIn): string[] => s.requests.filter((q) => CREATE.test(q));
const deletes = (s: StandIn): string[] => s.requests.filter((q) => q.startsWith("DELETE"));
const mutating = (s: StandIn): string[] => s.requests.filter((r) => !r.startsWith("GET"));
const accounts = (s: StandIn, realm: string): Account[] => s.realms.get(realm) ?? [];
const lastMail = (r: ResetRecord) => r.mail.at(-1)?.submission;

/** The account id `resume` reported under the invitation's username, from its refusal. */
const reported = (e: unknown): string => {
  expect(e).toBeInstanceOf(ResetRefused);
  const id = /--account ([0-9a-f-]{36})/.exec((e as Error).message)?.[1];
  expect(id, (e as Error).message).toBeDefined();
  return id!;
};

/** The end every interrupted invitation must reach: one account, named in the record, one email acknowledged for it. */
function expectInvited(s: StandIn, realm: string, r: ResetRecord): void {
  expect(r).toMatchObject({ kind: "invite", phase: "mail" });
  expect(lastMail(r)).toBe("acknowledged");
  const held = accounts(s, realm);
  expect(held.map((a) => a.id)).toEqual([r.user]);
  expect(held[0]).toMatchObject({ username: USERNAME, email: EMAIL.toLowerCase(), enabled: true, credentials: [] });
  expect(s.mailed.length).toBeGreaterThanOrEqual(1);
  expect(s.mailed.every((id) => id === r.user)).toBe(true);
  expect(deletes(s)).toEqual([]);
}

/**
 * Continues an interrupted invitation as a new process would: at create, with the username and
 * address given again, and with the account `resume` reported when it found one; then resends once
 * when the first email's fate is unknown, since `resume` never sends a second.
 */
async function finish(s: StandIn, dir: string, realm: RealmName): Promise<ResetRecord> {
  const id = onlyOperation(dir);
  let r: ResetRecord;
  if (new Journal(dir).read(id).phase === "create") {
    try {
      r = await resume(s.admin(), new Journal(dir), id, { realm, ...WHO });
    } catch (e) {
      r = await resume(s.admin(), new Journal(dir), id, { realm, account: reported(e) });
    }
  } else r = await resume(s.admin(), new Journal(dir), id, { realm });
  if (lastMail(r) !== "acknowledged") {
    expect(["sending", "unknown"]).toContain(lastMail(r));
    r = await resend(s.admin(), new Journal(dir), id, { realm });
  }
  return r;
}

describe.each(REALMS)("the invitation in the %s realm", (name: RealmName) => {
  const def = loadDefinition({}, name);
  const realm = def.realm.realm;

  it("writes its record before the create, and never the username, address, token or link", async () => {
    const { s, dir } = await setup();
    const seen: string[] = [];
    const r = await invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL, {
      started: () => expect(creates(s)).toEqual([]),
      checkpoint: (rec) => void seen.push(readFileSync(join(dir, "operations", `${rec.id}.json`), "utf8")),
    });
    expectInvited(s, realm, r);
    expect(s.mailed).toEqual([r.user]);
    expect(creates(s)).toHaveLength(1);
    // The first checkpoint is the record as it stood before the create: no account yet.
    expect(JSON.parse(seen[0]!)).toMatchObject({ kind: "invite", phase: "create", user: "" });
    expect(seen.length).toBeGreaterThanOrEqual(4);
    for (const text of seen) {
      expect(text).not.toMatch(new RegExp(USERNAME, "i"));
      expect(text).not.toMatch(/identity-provider\.test/i);
      expect(text).not.toContain(s.token);
      expect(text).not.toMatch(/execute-actions|key=|token=/);
    }
    expect(r.usernameFingerprint).toBe(fingerprint(r.id, USERNAME));
    expect(r.emailFingerprint).toBe(fingerprint(r.id, EMAIL.toLowerCase()));
    if (process.platform !== "win32") expect(statSync(join(dir, "operations", `${r.id}.json`)).mode & 0o777).toBe(0o600);
  });

  it("does nothing to Keycloak when the first record cannot be written", async () => {
    const { s, dir } = await setup();
    const journal = new Journal(dir, { beforeWrite: () => { throw new Error("disk full"); } });
    await expect(invite(s.admin(), journal, def, USERNAME, EMAIL)).rejects.toThrow(/disk full/);
    expect(mutating(s)).toEqual([]);
    expect(accounts(s, realm)).toEqual([]);
  });

  // How many records a clean invitation writes; every one of them is a boundary to crash at.
  const writesOfACleanRun = async (): Promise<number> => {
    const { s, dir } = await setup();
    let n = 0;
    await invite(s.admin(), new Journal(dir, { beforeWrite: () => void n++ }), def, USERNAME, EMAIL);
    return n;
  };

  // S16.3: before the create (checkpoint 1), after the create is answered (2), before the email (3),
  // and after it (4).
  it("finishes from the journal in a fresh process after a crash just after any checkpoint, with one account", async () => {
    const total = await writesOfACleanRun();
    expect(total).toBe(4);
    for (let k = 1; k <= total; k++) {
      const { s, dir } = await setup();
      let n = 0;
      const crashed = invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL, {
        checkpoint: () => {
          if (++n === k) throw new Crash(`crash after checkpoint ${k}`);
        },
      });
      await expect(crashed, `checkpoint ${k}`).rejects.toThrow(Crash);
      const first = accounts(s, realm)[0]?.id;
      const r = await finish(s, dir, name);
      expectInvited(s, realm, r);
      if (first) expect(r.user, `checkpoint ${k}`).toBe(first);
      expect(creates(s), `checkpoint ${k}`).toHaveLength(1);
      expect(s.mailed.length, `checkpoint ${k}`).toBeLessThanOrEqual(1);
    }
  });

  it("finishes in a fresh process when a checkpoint write fails after its effect took place", async () => {
    const total = await writesOfACleanRun();
    for (let k = 2; k <= total; k++) {
      const { s, dir } = await setup();
      let n = 0;
      const journal = new Journal(dir, {
        beforeWrite: () => {
          if (++n === k) throw new Error(`write ${k} failed`);
        },
      });
      await expect(invite(s.admin(), journal, def, USERNAME, EMAIL), `write ${k}`).rejects.toThrow(`write ${k} failed`);
      const first = accounts(s, realm)[0]!.id;
      const r = await finish(s, dir, name);
      expectInvited(s, realm, r);
      expect(r.user, `write ${k}`).toBe(first);
      expect(creates(s), `write ${k}`).toHaveLength(1);
    }
  });

  // S16.3 "after the create with no answer", and S16.4. S16.8: without the record written before the
  // create, there is nothing to resume here.
  it("reports, and does not adopt, the account a create whose answer was lost made; --account continues with it", async () => {
    const { s, dir } = await setup();
    s.faults.push({ method: "POST", path: /^$/, kind: "lost-after" });
    await expect(invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow(UncertainRequestError);
    const id = onlyOperation(dir);
    const made = accounts(s, realm)[0]!;
    expect(new Journal(dir).read(id)).toMatchObject({ kind: "invite", phase: "create", user: "" });
    expect(new Journal(dir).read(id).notes.join("\n")).toMatch(/whether it took effect is unknown/);

    const before = mutating(s).length;
    let refusal: unknown;
    await resume(s.admin(), new Journal(dir), id, { realm: name, ...WHO }).catch((e: unknown) => (refusal = e));
    expect(reported(refusal)).toBe(made.id);
    expect(mutating(s).slice(before)).toEqual([]);
    const record = new Journal(dir).read(id);
    expect(record).toMatchObject({ phase: "create", user: "" });
    expect(record.notes.join("\n")).toMatch(new RegExp(`found account ${made.id}.*not adopted`));
    // Asking again without naming it still adopts nothing.
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name, ...WHO })).rejects.toThrow(ResetRefused);

    const r = await resume(s.admin(), new Journal(dir), id, { realm: name, account: made.id });
    expectInvited(s, realm, r);
    expect(r.user).toBe(made.id);
    expect(r.notes.join("\n")).toMatch(/confirmed by the owner/);
    expect(s.mailed).toEqual([made.id]);
    expect(creates(s)).toHaveLength(1);
  });

  const DEADLINE = 300;
  it("sends the create once when Keycloak stops answering it, and resume finishes with the account it made", async () => {
    const { s, dir } = await setup();
    s.faults.push({ method: "POST", path: /^$/, kind: "hang-after" });
    const started = Date.now();
    await expect(invite(s.admin({ requestTimeoutMs: DEADLINE }), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow(UncertainRequestError);
    expect(Date.now() - started).toBeLessThan(DEADLINE + 1000);
    expect(creates(s)).toHaveLength(1);
    const made = accounts(s, realm)[0]!;
    const r = await finish(s, dir, name);
    expectInvited(s, realm, r);
    expect(r.user).toBe(made.id);
    expect(creates(s)).toHaveLength(1);
  });

  it("creates on resume when the create failed before it took effect", async () => {
    const { s, dir } = await setup();
    s.faults.push({ method: "POST", path: /^$/, kind: "error-before" });
    await expect(invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow(/answered 500/);
    expect(accounts(s, realm)).toEqual([]);
    const r = await finish(s, dir, name);
    expectInvited(s, realm, r);
    expect(creates(s)).toHaveLength(2);
  });

  it("refuses a resume at create without the username and address, or with others", async () => {
    const { s, dir } = await setup();
    s.faults.push({ method: "POST", path: /^$/, kind: "error-before" });
    await expect(invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow();
    const id = onlyOperation(dir);
    const before = mutating(s).length;
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name })).rejects.toThrow(/--username USERNAME --email ADDRESS/);
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name, username: USERNAME })).rejects.toThrow(/both --username and --email/);
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name, username: "someone-else", email: EMAIL })).rejects.toThrow(/not the ones/);
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name, username: USERNAME, email: "other@identity-provider.test" })).rejects.toThrow(/not the ones/);
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name, ...WHO, account: "x" })).rejects.toThrow(/not both/);
    expect(mutating(s).slice(before)).toEqual([]);
    expect(new Journal(dir).read(id).phase).toBe("create");
  });

  // S16.4: an account is taken as the invitation's only when the owner names it and its username and
  // address match the record.
  it("refuses an --account that does not exist, or whose username or address is not the invitation's", async () => {
    const { s, dir } = await setup();
    s.faults.push({ method: "POST", path: /^$/, kind: "lost-after" });
    await expect(invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow();
    const id = onlyOperation(dir);
    const other = addMember(s, realm, "someone-else");
    const sameName = { ...addMember(s, realm, "unused"), username: USERNAME };
    accounts(s, realm).splice(accounts(s, realm).length - 1, 1, sameName);
    const before = mutating(s).length;
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name, account: "00000000-0000-4000-8000-000000000000" })).rejects.toThrow(/there is no account/);
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name, account: other.id })).rejects.toThrow(/nothing was adopted/);
    // The invitation's username, another address.
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name, account: sameName.id })).rejects.toThrow(/nothing was adopted/);
    expect(mutating(s).slice(before)).toEqual([]);
    expect(new Journal(dir).read(id)).toMatchObject({ phase: "create", user: "" });
    expect(other.credentials).toHaveLength(2);
    expect(deletes(s)).toEqual([]);
  });

  it("stops, adopting, creating and sending nothing, when the username was taken with another address", async () => {
    const { s, dir } = await setup();
    s.faults.push({ method: "POST", path: /^$/, kind: "error-before" });
    await expect(invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow();
    const id = onlyOperation(dir);
    const squatter = addMember(s, realm, USERNAME);
    squatter.email = "elsewhere@identity-provider.test";
    const before = mutating(s).length;
    const r = await resume(s.admin(), new Journal(dir), id, { realm: name, ...WHO });
    expect(r.phase).toBe("stopped");
    expect(r.stop).toMatch(new RegExp(`another address \\(${squatter.id}\\)`));
    expect(r.stop).not.toMatch(/elsewhere/);
    expect(mutating(s).slice(before)).toEqual([]);
    expect(s.mailed).toEqual([]);
    expect(accounts(s, realm)).toHaveLength(1);
    await expect(resume(s.admin(), new Journal(dir), id, { realm: name })).resolves.toMatchObject({ phase: "stopped" });
    expect(mutating(s).slice(before)).toEqual([]);
  });

  it("takes --username, --email and --account only for an invitation that has not learnt its account", async () => {
    const { s, dir } = await setup();
    const invited = await invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL);
    const member = addMember(s, realm, "member");
    const { s: s2, dir: dir2 } = await setup();
    s2.realms.set(realm, [member]);
    s2.faults.push({ method: "POST", path: /^\/logout$/, kind: "error-before" });
    await expect(reset(s2.admin(), new Journal(dir2), def, "member")).rejects.toThrow();
    const resetId = onlyOperation(dir2);
    await expect(resume(s.admin(), new Journal(dir), invited.id, { realm: name, account: invited.user })).rejects.toThrow(/only for resuming an invitation/);
    await expect(resume(s2.admin(), new Journal(dir2), resetId, { realm: name, ...WHO })).rejects.toThrow(/only for resuming an invitation/);
    await expect(resend(s.admin(), new Journal(dir), invited.id, { realm: name, account: invited.user })).rejects.toThrow(/only for resuming an invitation/);
  });

  // S16.5
  it("refuses a new invitation while an invitation or a reset of that username is pending, naming it", async () => {
    const { s, dir } = await setup();
    s.faults.push({ method: "POST", path: /^$/, kind: "error-before" });
    await expect(invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow();
    const pending = onlyOperation(dir);
    const before = mutating(s).length;
    await expect(invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow(pending);
    await expect(invite(s.admin(), new Journal(dir), def, USERNAME, "another@identity-provider.test")).rejects.toThrow(ResetRefused);
    expect(mutating(s).slice(before)).toEqual([]);

    const { s: s2, dir: dir2 } = await setup();
    addMember(s2, realm, "member");
    s2.faults.push({ method: "POST", path: /^\/logout$/, kind: "error-before" });
    await expect(reset(s2.admin(), new Journal(dir2), def, "member")).rejects.toThrow();
    const resetId = onlyOperation(dir2);
    const before2 = mutating(s2).length;
    await expect(invite(s2.admin(), new Journal(dir2), def, "member", "member@identity-provider.test")).rejects.toThrow(resetId);
    expect(mutating(s2).slice(before2)).toEqual([]);
  });

  it("refuses a reset of the account an unfinished invitation may have made, naming the invitation", async () => {
    const { s, dir } = await setup();
    s.faults.push({ method: "POST", path: /^$/, kind: "lost-after" });
    await expect(invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow();
    const pending = onlyOperation(dir);
    const before = mutating(s).length;
    await expect(reset(s.admin(), new Journal(dir), def, USERNAME)).rejects.toThrow(new RegExp(`invitation .*${pending}.*unfinished at create`));
    expect(mutating(s).slice(before)).toEqual([]);
  });

  it("refuses an invitation of a username whose earlier invitation is waiting on enrolment", async () => {
    const { s, dir } = await setup();
    const first = await invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL);
    await expect(invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow(first.id);
    expect(creates(s)).toHaveLength(1);
  });

  // S16.6
  it("resends one email to the same account, and completes once the member enrolled", async () => {
    const { s, dir } = await setup();
    const r = await invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL);
    const again = await resend(s.admin(), new Journal(dir), r.id, { realm: name });
    expect(again.user).toBe(r.user);
    expect(again.mail.map((a) => a.submission)).toEqual(["acknowledged", "acknowledged"]);
    expect(s.mailed).toEqual([r.user, r.user]);
    expect(creates(s)).toHaveLength(1);
    reenrol(accounts(s, realm)[0]!);
    const seen = await status(s.admin(), new Journal(dir), r.id);
    expect(seen.observed).toMatchObject({ account: "present", enrolment: "complete" });
    const done = await resend(s.admin(), new Journal(dir), r.id, { realm: name });
    expect(done.phase).toBe("completed");
    expect(s.mailed).toHaveLength(2);
  });

  it("refuses while another command holds the invitation or its username", async () => {
    const { s, dir } = await setup();
    const journal = new Journal(dir);
    await journal.withLock(s.url, realm, lockKey.username(USERNAME), async () => {
      await expect(invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow(LockedError);
    });
    expect(mutating(s)).toEqual([]);
    s.faults.push({ method: "POST", path: /^$/, kind: "error-before" });
    await expect(invite(s.admin(), new Journal(dir), def, USERNAME, EMAIL)).rejects.toThrow();
    const id = onlyOperation(dir);
    await journal.withLock(s.url, realm, lockKey.operation(id), async () => {
      await expect(resume(s.admin(), new Journal(dir), id, { realm: name, ...WHO })).rejects.toThrow(LockedError);
    });
    expect(accounts(s, realm)).toEqual([]);
    expectInvited(s, realm, await finish(s, dir, name));
  });
});

// S16.7: a record written by the reset of S14/S15, which has no kind.
describe("a reset record written before invitations were journalled", () => {
  it("is still read by status, resume and resend, as a reset", async () => {
    const { s, dir } = await setup();
    const def = loadDefinition({}, "members");
    const account = addMember(s, def.realm.realm, "member");
    s.faults.push({ method: "POST", path: /^\/logout$/, kind: "error-before" });
    await expect(reset(s.admin(), new Journal(dir), def, "member")).rejects.toThrow();
    const id = onlyOperation(dir);
    const file = join(dir, "operations", `${id}.json`);
    const { kind, ...old } = JSON.parse(readFileSync(file, "utf8")) as ResetRecord;
    expect(kind).toBe("reset");
    writeFileSync(file, `${JSON.stringify(old, null, 2)}\n`);

    expect((await status(s.admin(), new Journal(dir), id)).record).toMatchObject({ kind: "reset", phase: "revoke" });
    const r = await resume(s.admin(), new Journal(dir), id, { realm: "members" });
    expect(r).toMatchObject({ kind: "reset", phase: "mail", user: account.id });
    expect(lastMail(r)).toBe("acknowledged");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ kind: "reset" });
    const again = await resend(s.admin(), new Journal(dir), id, { realm: "members" });
    expect(again.mail).toHaveLength(2);
    expect(s.mailed).toEqual([account.id, account.id]);
  });
});

describe("the invitation commands, in a new process each", () => {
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

  it("refuses invite without a state directory, and sends nothing", async () => {
    const { s } = await setup();
    const r = await cli(["invite", USERNAME, "--email", EMAIL], { KC_BASE_URL: s.url, KC_BOOTSTRAP_ADMIN_PASSWORD: randomBytes(12).toString("hex") });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/--state DIR|IDP_STATE_DIR/);
    expect(s.requests).toEqual([]);
  });

  it("starts an invitation whose create answer is lost, and finishes it from the journal with the account the owner names", async () => {
    const { s, dir } = await setup();
    const realm = loadDefinition({}, "members").realm.realm;
    const env = { KC_BASE_URL: s.url, KC_BOOTSTRAP_ADMIN_PASSWORD: randomBytes(12).toString("hex"), IDP_STATE_DIR: dir };
    s.faults.push({ method: "POST", path: /^$/, kind: "lost-after" });
    const first = await cli(["invite", USERNAME, "--email", EMAIL], env);
    expect(first.code, first.out).toBe(1);
    const id = onlyOperation(dir);
    expect(first.out).toContain(id);
    expect(first.out).toContain(`resume ${id} --username USERNAME --email ADDRESS`);
    const made = accounts(s, realm)[0]!;

    const listed = await cli(["status"], env);
    expect(listed.out).toMatch(new RegExp(`${id} invite create ${realm} \\(account not yet known\\)`));

    const looked = await cli(["resume", id, "--username", USERNAME, "--email", EMAIL], env);
    expect(looked.code, looked.out).toBe(1);
    expect(looked.out).toContain(`resume ${id} --account ${made.id}`);

    const second = await cli(["resume", id, "--account", made.id], env);
    expect(second.code, second.out).toBe(0);
    expect(second.out).toMatch(/acknowledged/);
    expectInvited(s, realm, new Journal(dir).read(id));
    expect(creates(s)).toHaveLength(1);

    const both = await cli(["status"], env);
    expect(both.out).toMatch(new RegExp(`${id} invite mail ${realm} ${made.id}`));
    for (const out of [first.out, listed.out, looked.out, second.out, both.out]) {
      expect(out).not.toMatch(/identity-provider\.test/i);
      expect(out).not.toContain(s.token);
    }
  });

  it("lists invitations beside resets", async () => {
    const { s, dir } = await setup();
    const realm = loadDefinition({}, "members").realm.realm;
    const member = addMember(s, realm, "member");
    const env = { KC_BASE_URL: s.url, KC_BOOTSTRAP_ADMIN_PASSWORD: randomBytes(12).toString("hex"), IDP_STATE_DIR: dir };
    expect((await cli(["reset", "member"], env)).code).toBe(0);
    const invited = await cli(["invite", USERNAME, "--email", EMAIL], env);
    expect(invited.code, invited.out).toBe(0);
    const listed = await cli(["status"], env);
    expect(listed.out).toMatch(new RegExp(` reset mail ${realm} ${member.id} `));
    expect(listed.out).toMatch(new RegExp(` invite mail ${realm} [0-9a-f-]{36} `));
  });
});
