/**
 * What `invite` leaves behind when a request fails partway, in both realms. The create and the
 * email are two admin requests that each commit on their own, so a failure between or inside them
 * cannot be rolled back: the account `invite` made keeps its id (the subject every consumer knows),
 * and the operation's record says how far the invitation got instead of deleting the account to make
 * the failure look clean. Runs against the local stand-in for the admin API; no Keycloak needed.
 *
 * The stand-in can fail each request before it takes effect, or take effect and then lose the
 * answer (the socket is closed before a response is written), which is what a timeout, a dropped
 * connection or a crash after submission looks like to the caller.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Journal } from "../src/journal.ts";
import { LINK_LIFESPAN_SECONDS } from "../src/members.ts";
import type { ResetRecord } from "../src/journal.ts";
import { REALMS, loadDefinition } from "../src/realm.ts";
import type { RealmName } from "../src/realm.ts";
import { ResetRefused, invite } from "../src/reset.ts";
import { standIn } from "./support/stand-in.ts";
import type { Fault, StandIn } from "./support/stand-in.ts";

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

async function setup(...faults: Fault[]): Promise<{ s: StandIn; journal: Journal }> {
  const s = await standIn();
  const dir = mkdtempSync(join(tmpdir(), "idp-state-"));
  cleanups.push(() => s.close(), () => rmSync(dir, { recursive: true, force: true }));
  s.faults.push(...faults);
  return { s, journal: new Journal(dir) };
}

const MAIL = /^\/execute-actions-email$/;
const deletes = (s: StandIn): string[] => s.requests.filter((r) => /^DELETE \/realms\/[^/]+\/users\/[^/]+$/.test(r));
const held = (s: StandIn, realm: string): string[] => (s.realms.get(realm) ?? []).map((u) => u.id);
const lastMail = (r: ResetRecord) => r.mail.at(-1)?.submission;

describe.each(REALMS)("invite in the %s realm", (name: RealmName) => {
  const def = loadDefinition({}, name);
  const realm = def.realm.realm;
  const username = "invitee";
  const email = "invitee@identity-provider.test";

  // The four safety assertions: the subject `invite` created survives a definite and an uncertain
  // email failure, in each realm.
  it("keeps the account and its id when Keycloak refuses the email", async () => {
    const { s, journal } = await setup({ method: "PUT", path: MAIL, kind: "refused" });
    const r = await invite(s.admin(), journal, def, username, email);
    expect(r.phase).toBe("mail");
    expect(lastMail(r)).toBe("rejected");
    expect(held(s, realm)).toEqual([r.user]);
    expect(deletes(s)).toEqual([]);
    expect(s.mailed).toEqual([]);
  });

  it("keeps the account and its id when the email's answer is lost after Keycloak accepted it", async () => {
    const { s, journal } = await setup({ method: "PUT", path: MAIL, kind: "lost-after" });
    const r = await invite(s.admin(), journal, def, username, email);
    expect(r.phase).toBe("mail");
    expect(lastMail(r)).toBe("unknown");
    expect(held(s, realm)).toEqual([r.user]);
    // The link went out and still names this subject.
    expect(s.mailed).toEqual([r.user]);
    expect(deletes(s)).toEqual([]);
  });

  it("S19.2: asks for the decided lifetime, 24 hours, on the link it sends", async () => {
    const { s, journal } = await setup();
    const r = await invite(s.admin(), journal, def, username, email);
    expect(lastMail(r)).toBe("acknowledged");
    expect(LINK_LIFESPAN_SECONDS).toBe(24 * 60 * 60);
    expect(s.linkLifespans).toEqual([String(LINK_LIFESPAN_SECONDS)]);
  });

  it("answers acknowledged, not delivered, when Keycloak accepts the email", async () => {
    const { s, journal } = await setup();
    const r = await invite(s.admin(), journal, def, username, email);
    expect(r).toMatchObject({ kind: "invite", phase: "mail", user: held(s, realm)[0] });
    expect(lastMail(r)).toBe("acknowledged");
    expect(s.mailed).toEqual([r.user]);
  });

  it("calls a server error on the email unknown, not refused: it may have been sent", async () => {
    const { s, journal } = await setup({ method: "PUT", path: MAIL, kind: "error-before" });
    const r = await invite(s.admin(), journal, def, username, email);
    expect(r.phase).toBe("mail");
    expect(lastMail(r)).toBe("unknown");
    expect(held(s, realm)).toHaveLength(1);
    expect(deletes(s)).toEqual([]);
  });

  for (const kind of ["lost-after", "error-after", "no-location", "foreign-location"] as const) {
    it(`leaves the operation at create, and neither deletes, adopts nor mails an account, when the create answer is ${kind}`, async () => {
      const { s, journal } = await setup({ method: "POST", path: /^$/, kind });
      await expect(invite(s.admin(), journal, def, username, email)).rejects.toThrow();
      const [r] = journal.list();
      expect(r).toMatchObject({ kind: "invite", phase: "create", user: "" });
      // The account the create made is still there, and nothing was sent to it.
      expect(held(s, realm)).toHaveLength(1);
      expect(s.mailed).toEqual([]);
      expect(deletes(s)).toEqual([]);
      expect(s.requests.filter((q) => q.startsWith("PUT"))).toEqual([]);
    });
  }

  it("stops, creating nothing, when Keycloak refuses the create", async () => {
    const { s, journal } = await setup({ method: "POST", path: /^$/, kind: "refused" });
    const r = await invite(s.admin(), journal, def, username, email);
    expect(r.phase).toBe("stopped");
    expect(r.stop).toMatch(/refused the create \(400/);
    expect(held(s, realm)).toEqual([]);
    expect(s.mailed).toEqual([]);
  });

  it("refuses a username whose earlier invitation is waiting on its email, and names that operation", async () => {
    const { s, journal } = await setup({ method: "PUT", path: MAIL, kind: "refused" });
    const first = await invite(s.admin(), journal, def, username, email);
    const again = invite(s.admin(), journal, def, username, email);
    await expect(again).rejects.toThrow(ResetRefused);
    await expect(invite(s.admin(), journal, def, username, email)).rejects.toThrow(first.id);
    expect(held(s, realm)).toHaveLength(1);
  });

  it("refuses a username that exists, and a username or address that will not do, before writing anything", async () => {
    const { s, journal } = await setup();
    await invite(s.admin(), journal, def, username, email);
    const { s: s2, journal: j2 } = await setup();
    s2.realms.set(realm, [...(s.realms.get(realm) ?? [])]);
    await expect(invite(s2.admin(), j2, def, username, email)).rejects.toThrow(/already exists/);
    await expect(invite(s2.admin(), j2, def, "Upper", email)).rejects.toThrow(/username/);
    await expect(invite(s2.admin(), j2, def, "other", "not-an-address")).rejects.toThrow(/not an email address/);
    expect(j2.list()).toEqual([]);
    expect(s2.requests.filter((q) => !q.startsWith("GET"))).toEqual([]);
  });
});
