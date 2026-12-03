/**
 * An enrolment link used across its own expiry (#431). These run against the real Keycloak on the
 * image pinned in `docker-compose.yml` (quay.io/keycloak/keycloak:26.8.1@sha256:3f3c5f8e…), for an
 * invitation and for an owner reset, in both realms; the README records what each does there.
 *
 * A link the CLI sends lasts 24 hours (S19). Waiting out a day is not a test, so each link here is
 * sent the way the CLI sends one but with a lifespan of a few seconds: the action token is the same
 * apart from its `exp`. The CLI's own 24-hour link for the operation is read from the mailbox and
 * left unused.
 *
 * Both are findings, not decisions (#431):
 * - Opened before expiry, proceeded after: the link is checked again at "Perform the following
 *   action(s)" and refused with "Action expired. Please start again."; nothing is registered.
 * - Opened as far as passkey registration before expiry, submitted after: the passkey is stored, the
 *   recovery codes step that follows is refused (400), and the account is left with a passkey and no
 *   codes. The operation reads that as a partial enrolment and stops for the owner; `resend` sends
 *   nothing. Whether the passkey alone signs in is recorded per realm below. The owner kept that stop
 *   (decided 2026-12-03): they decide per account, and a new `reset` removes the passkey.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { Journal } from "../src/journal.ts";
import { ENROLMENT_ACTIONS } from "../src/members.ts";
import type { RealmName } from "../src/realm.ts";
import { invite, reset, resend } from "../src/reset.ts";
import { Authenticator } from "./support/authenticator.ts";
import { addressOf, clientSecret, completeRegistration, credentials, decode, describeWalk, enrol, environment, openToRegistration, proceedLink, removeMembers, takeLink, walk } from "./support/members.ts";
import type { Environment, Walk } from "./support/members.ts";
import { UserAgent, feedback, pageId } from "./support/user-agent.ts";
import type { Answer } from "./support/user-agent.ts";

/** Long enough to send and open every link below, short enough to wait out. */
const SHORT = 15;
const PREFIX = `t431-${Date.now().toString(36)}`;
const KINDS = ["invite", "reset"] as const;
type Kind = (typeof KINDS)[number];
type ResetRecord = Awaited<ReturnType<typeof invite>>;

const realms = (["members", "operators"] as RealmName[]).map((name) => [name, environment(process.env, name)] as const);

describe.each(realms)("a link used across its expiry in the %s realm", (name, e) => {
  const env = e as Environment;
  const users = `/realms/${env?.realm}/users`;
  const journal = new Journal(mkdtempSync(join(tmpdir(), "idp-near-expiry-")));
  const types = async (id: string): Promise<string[]> => (await credentials(env, id)).map((c) => c.type).sort();
  const expiry = (link: string): number => Number(decode(new URL(link).searchParams.get("key")!).payload["exp"]);

  /** Sign-in with a passkey alone, through the realm's own browser client. */
  const signIn = async (username: string, passkey: Authenticator): Promise<Walk> =>
    name === "members"
      ? walk(env, "game-cli", username, { passkey })
      : walk(env, "dashboard", username, {
          passkey,
          client: { secret: await clientSecret(env, "dashboard"), redirect: (env.def.clients.find((c) => c.clientId === "dashboard")!["redirectUris"] as string[])[0]! },
        });

  /** An operation waiting in `mail`, its own 24-hour link read and left unused. */
  async function operation(kind: Kind, who: string): Promise<{ record: ResetRecord; username: string }> {
    let record: ResetRecord;
    let username: string;
    if (kind === "invite") {
      username = `${PREFIX}-${name}-${who}`;
      record = await invite(env.kc, journal, env.def, username, addressOf(username));
    } else {
      username = (await enrol(env, `${PREFIX}-${name}-${who}`)).username;
      record = await reset(env.kc, journal, env.def, username);
    }
    expect(record.phase).toBe("mail");
    expect(record.mail.at(-1)?.submission).toBe("acknowledged");
    await takeLink(addressOf(username));
    expect(await types(record.user)).toEqual([]);
    return { record, username };
  }

  /** One more link for the same actions, sent as the CLI sends one but lasting SHORT seconds. */
  async function shortLink(record: ResetRecord, username: string): Promise<string> {
    await env.kc.call("PUT", `${users}/${record.user}/execute-actions-email?lifespan=${SHORT}`, [...ENROLMENT_ACTIONS]);
    return takeLink(addressOf(username));
  }

  const waiting = async (address: string): Promise<number> => {
    const api = (process.env["IDP_MAIL_API"] ?? "http://localhost:8025").replace(/\/+$/, "");
    return ((await (await fetch(`${api}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`)).json()) as { messages: unknown[] }).messages.length;
  };

  afterAll(async () => {
    if (e) await removeMembers(env, PREFIX);
  });

  it.skipIf(!e)("#431 (finding): opened before expiry and continued after, a link is refused at proceed, and a registration already open stores its passkey and stops at the codes", async () => {
    // Every operation first: enrolling for a reset is slow, and none of it may eat into SHORT.
    const ops = new Map<string, { record: ResetRecord; username: string }>();
    for (const kind of KINDS) for (const at of ["info", "register"]) ops.set(`${kind}-${at}`, await operation(kind, `${kind}-${at}`));

    // Then the short links, each opened as far as its pause before any can expire.
    const atInfo = new Map<Kind, { agent: UserAgent; page: Answer }>();
    const atRegister = new Map<Kind, { agent: UserAgent; page: Answer }>();
    let last = 0;
    for (const kind of KINDS) {
      const i = ops.get(`${kind}-info`)!;
      const link = await shortLink(i.record, i.username);
      const agent = new UserAgent(env.base);
      const page = await agent.open(link);
      expect(pageId(page)).toBe("login-info");
      atInfo.set(kind, { agent, page });
      last = Math.max(last, expiry(link));

      const r = ops.get(`${kind}-register`)!;
      const registration = await shortLink(r.record, r.username);
      atRegister.set(kind, await openToRegistration(env, registration));
      last = Math.max(last, expiry(registration));
    }
    expect(Date.now(), "every link was opened inside its lifetime").toBeLessThan(last * 1000 - 2_000);
    await new Promise((r) => setTimeout(r, Math.max(0, last * 1000 - Date.now()) + 2_000));

    for (const kind of KINDS) {
      // Opened at "Perform the following action(s)": proceeding checks the token again.
      const info = atInfo.get(kind)!;
      const i = ops.get(`${kind}-info`)!;
      const refused = await info.agent.open(proceedLink(env, info.page)!);
      expect(pageId(refused), kind).toBe("login-login-username");
      expect(feedback(refused), kind).toBe("Action expired. Please start again.");
      expect(await types(i.record.user), kind).toEqual([]);

      // Opened at passkey registration: the passkey is taken, the codes are not.
      const open = atRegister.get(kind)!;
      const r = ops.get(`${kind}-register`)!;
      const key = new Authenticator(env.base);
      const finished = await completeRegistration(open.agent, open.page, key);
      expect(finished.trail, kind).toEqual(["login-login-recovery-authn-code-config"]);
      expect(finished.updated, kind).toBe(false);
      expect(finished.last.status, kind).toBe(400);
      expect(await types(r.record.user), kind).toEqual(["webauthn-passwordless"]);

      // The operation stops for the owner and sends nothing more.
      const before = await waiting(addressOf(r.username));
      const again = await resend(env.kc, journal, r.record.id, { realm: env.realm });
      expect(again.phase, kind).toBe("stopped");
      expect(again.stop, kind).toMatch(/^partial enrolment/);
      expect(again.mail.length, kind).toBe(r.record.mail.length);
      expect(await waiting(addressOf(r.username)), kind).toBe(before);

      // Recorded as found: whether the passkey alone signs in.
      const s = await signIn(r.username, key);
      expect(s.tokens, `${kind}: ${describeWalk(s)}`).toBeDefined();
      expect(decode(s.tokens!.access_token).payload["sub"], kind).toBe(r.record.user);

      // The owner's call (decided 2026-12-03): a stopped operation does not block a new reset, which
      // removes the passkey and sends one new link.
      const followUp = await reset(env.kc, journal, env.def, r.username);
      expect(followUp.phase, kind).toBe("mail");
      expect(followUp.mail.at(-1)?.submission, kind).toBe("acknowledged");
      expect(await types(r.record.user), kind).toEqual([]);
      const refusedKey = await signIn(r.username, key);
      expect(refusedKey.tokens, `${kind}: ${describeWalk(refusedKey)}`).toBeUndefined();
    }
  });
});
