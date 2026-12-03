/**
 * Email failures against a real SMTP conversation (S17). The realm's mail setting is pointed at the
 * test relay (`tests/support/smtp-relay.ts`, started by `tests/smtp-relay.compose.yml`) for this suite
 * only, and put back with `configure` when it ends. The relay sits in front of the compose mail
 * catcher and can refuse a message, or take it, hand it on and close the connection without replying.
 *
 * What Keycloak 26.8.1 does with either fault (observed 2026-12-03): it answers the admin request with
 * the same 500 and the same text, and the SMTP reply reaches only its server log. A refusal sent
 * nothing and a dropped reply delivered a link, and the CLI cannot tell them apart, so both are
 * recorded `unknown`. Calling the refusal `rejected` would call the dropped reply `rejected` too: "no
 * link went out" while one sits in the inbox. `rejected` stays for Keycloak's own 4xx answers, which
 * come before any SMTP (`tests/invite-outcomes.test.ts`).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Journal } from "../src/journal.ts";
import type { ResetRecord } from "../src/journal.ts";
import { check, configure } from "../src/realm.ts";
import { invite, reset, resend } from "../src/reset.ts";
import { addressOf, credentials, decode, enrol, environment, removeMembers } from "./support/members.ts";
import type { Environment } from "./support/members.ts";

type Mode = "pass" | "reject" | "drop";
interface RelayLog { mode: Mode; sessions: number; rejected: number; relayed: number; dropped: number; failed: number }

const e = environment();
const PREFIX = `t17-${Date.now().toString(36)}`;
/** The relay's control port, from the test runner. */
const control = (process.env["IDP_SMTP_RELAY_API"] ?? "http://127.0.0.1:8026").replace(/\/+$/, "");
/** The relay as Keycloak reaches it, on the compose network. */
const relayHost = process.env["IDP_SMTP_RELAY_HOST"] ?? "relay";
const relayPort = process.env["IDP_SMTP_RELAY_PORT"] ?? "2525";
const mailApi = (process.env["IDP_MAIL_API"] ?? "http://localhost:8025").replace(/\/+$/, "");

const relayUp = e ? await fetch(`${control}/ready`).then((r) => r.ok, () => false) : false;
if (e && !relayUp && process.env["CI"]) throw new Error(`CI run without the SMTP relay at ${control}: the mail-fault proof cannot be skipped in CI`);

async function mode(m: Mode): Promise<void> {
  const r = await fetch(`${control}/mode`, { method: "PUT", body: JSON.stringify({ mode: m }) });
  if (!r.ok) throw new Error(`the relay refused mode ${m}: ${r.status} ${await r.text()}`);
}
const relayLog = async (): Promise<RelayLog> => (await fetch(`${control}/log`)).json() as Promise<RelayLog>;

/** Ids of every message the catcher holds for this address. */
async function messagesTo(address: string): Promise<string[]> {
  const found = (await (await fetch(`${mailApi}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`)).json()) as { messages: { ID: string }[] };
  return found.messages.map((m) => m.ID);
}

/** The account an action link is for: the subject of its action token. */
async function linkSubject(id: string): Promise<string> {
  const text = ((await (await fetch(`${mailApi}/api/v1/message/${id}`)).json()) as { Text: string }).Text;
  const link = text.match(/https?:\/\/\S*\/login-actions\/action-token\?\S+/)?.[0];
  if (!link) throw new Error(`message ${id} holds no action link`);
  return String(decode(new URL(link).searchParams.get("key")!).payload["sub"]);
}

/** The messages that reached the address since `before`, waiting briefly for at least one. */
async function newSince(address: string, before: string[]): Promise<string[]> {
  for (let i = 0; i < 25; i++) {
    const fresh = (await messagesTo(address)).filter((id) => !before.includes(id));
    if (fresh.length) {
      // A second message would arrive with the first; give it the same chance before counting.
      await new Promise((r) => setTimeout(r, 500));
      return (await messagesTo(address)).filter((id) => !before.includes(id));
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return [];
}

const freshJournal = (): Journal => new Journal(mkdtempSync(join(tmpdir(), "idp-mail-faults-")));

describe.skipIf(!e || !relayUp)("email failures against a real SMTP conversation", () => {
  const env = e as Environment;
  const account = (id: string): Promise<{ id: string; username: string }> => env.kc.get(`/realms/${env.realm}/users/${id}`);

  /**
   * After a fault: the email is recorded `unknown` with Keycloak's 500, the account is the one the
   * operation names, and `resend` with the relay healthy puts exactly one new link to that account in
   * the catcher. Nothing is deleted.
   */
  async function faultThenResend(journal: Journal, record: ResetRecord, address: string, username: string): Promise<void> {
    expect(record.phase).toBe("mail");
    expect(record.mail).toHaveLength(1);
    expect(record.mail[0]?.submission).toBe("unknown");
    expect(record.mail[0]?.cause).toMatch(/answered 500/);
    const id = record.user;
    expect(await account(id)).toMatchObject({ id, username });

    await mode("pass");
    const before = await messagesTo(address);
    const again = await resend(env.kc, journal, record.id);
    expect(again.user).toBe(id);
    expect(again.mail).toHaveLength(2);
    expect(again.mail.at(-1)?.submission).toBe("acknowledged");
    expect((await relayLog()).relayed).toBe(1);
    const fresh = await newSince(address, before);
    expect(fresh).toHaveLength(1);
    expect(await linkSubject(fresh[0]!)).toBe(id);
    expect(await account(id)).toMatchObject({ id, username });
  }

  beforeAll(async () => {
    const smtp = env.def.realm["smtpServer"] as Record<string, string>;
    await env.kc.call("PUT", `/realms/${env.realm}`, { smtpServer: { ...smtp, host: relayHost, port: relayPort } });
    await mode("pass");
  });

  afterAll(async () => {
    await mode("pass").catch(() => undefined);
    await configure(env.kc, env.def);
    await removeMembers(env, PREFIX);
  });

  it("invite: a refusal before the message is accepted is recorded unknown, nothing reaches the catcher, and resend sends one new link", async () => {
    const username = `${PREFIX}-inv-reject`;
    const address = addressOf(username);
    await mode("reject");
    const journal = freshJournal();
    const invited = await invite(env.kc, journal, env.def, username, address);
    const log = await relayLog();
    expect(log.rejected).toBeGreaterThan(0);
    expect(log.relayed + log.dropped).toBe(0);
    expect(await messagesTo(address)).toEqual([]);
    await faultThenResend(journal, invited, address, username);
  });

  it("invite: a message taken and then dropped without a reply is recorded unknown, though it was delivered, and resend sends one new link", async () => {
    const username = `${PREFIX}-inv-drop`;
    const address = addressOf(username);
    await mode("drop");
    const journal = freshJournal();
    const invited = await invite(env.kc, journal, env.def, username, address);
    expect((await relayLog()).dropped).toBe(1);
    // The reason `unknown` is the only safe answer: this link is live in the inbox.
    const delivered = await newSince(address, []);
    expect(delivered).toHaveLength(1);
    expect(await linkSubject(delivered[0]!)).toBe(invited.user);
    await faultThenResend(journal, invited, address, username);
  });

  it("reset: a refusal is recorded unknown after the credentials are gone, nothing reaches the catcher, and resend sends one new link", async () => {
    await mode("pass");
    const member = await enrol(env, `${PREFIX}-rst-reject`);
    const address = addressOf(member.username);
    const before = await messagesTo(address);
    await mode("reject");
    const journal = freshJournal();
    const done = await reset(env.kc, journal, env.def, member.username);
    expect(done.user).toBe(member.id);
    expect(await credentials(env, member.id)).toEqual([]);
    const log = await relayLog();
    expect(log.rejected).toBeGreaterThan(0);
    expect(log.relayed + log.dropped).toBe(0);
    expect(await messagesTo(address)).toEqual(before);
    await faultThenResend(journal, done, address, member.username);
  });

  it("reset: a message taken and then dropped is recorded unknown, though it was delivered, and resend sends one new link", async () => {
    await mode("pass");
    const member = await enrol(env, `${PREFIX}-rst-drop`);
    const address = addressOf(member.username);
    await mode("drop");
    const journal = freshJournal();
    const before = await messagesTo(address);
    const done = await reset(env.kc, journal, env.def, member.username);
    expect(done.user).toBe(member.id);
    expect(await credentials(env, member.id)).toEqual([]);
    expect((await relayLog()).dropped).toBe(1);
    const delivered = await newSince(address, before);
    expect(delivered).toHaveLength(1);
    expect(await linkSubject(delivered[0]!)).toBe(member.id);
    await faultThenResend(journal, done, address, member.username);
  });

  it("the realm's mail setting points at the relay only inside this suite: configure puts it back and check is clean", async () => {
    await configure(env.kc, env.def);
    expect(await check(env.kc, env.def)).toEqual([]);
    const smtp = (await env.kc.get<{ smtpServer: Record<string, string> }>(`/realms/${env.realm}`)).smtpServer;
    expect(smtp["host"]).not.toBe(relayHost);
  });
});
