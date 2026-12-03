/**
 * A reset racing what a member already has under way (S20): a passkey registration open in their
 * browser, and offline refreshes sent as the grants are revoked. These run against the real Keycloak
 * on the image pinned in `docker-compose.yml` (quay.io/keycloak/keycloak:26.8.1@sha256:3f3c5f8e…); the
 * README records what each race does there.
 *
 * S20.1 is a finding, not a guarantee (decided 2026-12-03): a registration opened before the reset
 * completes after it and signs in, as S18.3's link from before a reset does. Stopping it is the
 * owner's open question about links that outlive a reset (2026-11-30, "Not settled here"); nothing
 * here changes the reset to stop it.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { Journal } from "../src/journal.ts";
import { invite, reset, status } from "../src/reset.ts";
import { Authenticator } from "./support/authenticator.ts";
import { addressOf, credentials, decode, describeWalk, enrol, environment, followLink, removeMembers, takeLink, walk } from "./support/members.ts";
import type { Environment } from "./support/members.ts";
import { UserAgent, formById, hiddenFields, pageId, scriptField } from "./support/user-agent.ts";
import type { Answer } from "./support/user-agent.ts";

const e = environment();
const PREFIX = `t20-${Date.now().toString(36)}`;

const freshJournal = (): Journal => new Journal(mkdtempSync(join(tmpdir(), "idp-races-")));

describe.skipIf(!e)("a reset racing a registration and a refresh already under way", () => {
  const env = e as Environment;
  const types = async (id: string): Promise<string[]> => (await credentials(env, id)).map((c) => c.type).sort();

  const refresh = async (token: string): Promise<{ status: number; token?: string }> => {
    const r = await fetch(`${env.issuer}/protocol/openid-connect/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: "game-cli" }),
    });
    return r.status === 200 ? { status: 200, token: ((await r.json()) as { refresh_token: string }).refresh_token } : { status: r.status };
  };

  /** Follows a link as far as the passkey registration page, and stops there with it open. */
  async function pauseAtRegistration(link: string): Promise<{ agent: UserAgent; page: Answer }> {
    const agent = new UserAgent(env.base);
    let page = await agent.open(link);
    for (let i = 0; i < 4 && pageId(page) !== "login-webauthn-register"; i++) {
      const proceed = page.body.match(/href="([^"]*\/login-actions\/action-token\?[^"]*)"/)?.[1];
      if (!proceed) break;
      page = await agent.open(new URL(proceed.replaceAll("&amp;", "&"), env.base).toString());
    }
    expect(pageId(page)).toBe("login-webauthn-register");
    return { agent, page };
  }

  /** Submits the open registration page with this authenticator, then confirms the codes it is shown. */
  async function completeRegistration(agent: UserAgent, page: Answer, key: Authenticator): Promise<{ trail: string[]; updated: boolean }> {
    let r = await agent.submit(formById(page, "register")!, key.create(scriptField(page, "challenge")!, scriptField(page, "rpId")!, scriptField(page, "userid")!));
    const trail: string[] = [];
    for (let i = 0; i < 4 && r.status === 200; i++) {
      trail.push(pageId(r));
      if (pageId(r) !== "login-login-recovery-authn-code-config") break;
      r = await agent.submit(formById(r, "kc-recovery-codes-settings-form")!, { ...hiddenFields(r), kcRecoveryCodesConfirmationCheck: "on" });
    }
    return { trail, updated: r.status === 200 && /Your account has been updated/.test(r.body) };
  }

  afterAll(async () => {
    await removeMembers(env, PREFIX);
  });

  it.each([
    ["an invited member who has not enrolled", "invitee"],
    ["an enrolled member holding a second link", "enrolled"],
  ] as const)("S20.1 (finding): %s pauses at passkey registration, the reset runs to the end, and the registration then completes and signs in", async (_, who) => {
    const username = `${PREFIX}-${who}`;
    const invited = await invite(env.kc, freshJournal(), env.def, username, addressOf(username));
    let link = await takeLink(addressOf(username));
    let before: Authenticator | undefined;
    if (who === "enrolled") {
      before = new Authenticator(env.base);
      expect((await followLink(env, link, before)).enrolled).toBe(true);
      await env.kc.call("PUT", `/realms/${env.realm}/users/${invited.user}/execute-actions-email`, ["webauthn-register-passwordless", "CONFIGURE_RECOVERY_AUTHN_CODES"]);
      link = await takeLink(addressOf(username));
    }
    const open = await pauseAtRegistration(link);

    const journal = freshJournal();
    const done = await reset(env.kc, journal, env.def, username);
    expect(done.phase).toBe("mail");
    expect(done.secured).toBeDefined();
    expect(done.mail.at(-1)?.submission).toBe("acknowledged");
    expect(await types(invited.user)).toEqual([]);
    await takeLink(addressOf(username)); // the reset's own link, unused here

    // Observed on 26.8.1: the registration opened before the reset is accepted after it, goes on to
    // the recovery codes, and ends on "Your account has been updated."
    const racing = new Authenticator(env.base);
    const finished = await completeRegistration(open.agent, open.page, racing);
    expect(finished.updated, finished.trail.join(" > ")).toBe(true);
    expect(await types(invited.user)).toEqual(["recovery-authn-codes", "webauthn-passwordless"]);
    const s = await walk(env, "game-cli", username, { passkey: racing });
    expect(s.tokens, describeWalk(s)).toBeDefined();
    expect(decode(s.tokens!.access_token).payload["sub"]).toBe(invited.user);

    // The reset cannot tell this enrolment from one through its own link: it reads as complete.
    const seen = await status(env.kc, journal, done.id);
    expect(seen.observed).toMatchObject({ account: "present", enabled: true, enrolment: "complete" });

    // A passkey from before the reset stays refused.
    if (before) expect((await walk(env, "game-cli", username, { passkey: before })).tokens).toBeUndefined();
  });

  it("S20.2: refreshes sent while the reset revokes the grants are refused once it is complete, with every token they returned", async () => {
    const member = await enrol(env, `${PREFIX}-refresh`);

    // The realm rotates refresh tokens and allows no reuse, and Keycloak ends an offline session whose
    // token is presented twice. So each racer holds an offline session of its own and only ever sends
    // the token it was last given: a racer that shared a token would end the session itself, and the
    // test would pass with the reset doing nothing.
    const sessions = async (n: number): Promise<string[]> => {
      const opened: string[] = [];
      for (let i = 0; i < n; i++) {
        const w = await walk(env, "game-cli", member.username, { passkey: member.passkey, extra: { scope: "openid offline_access" } });
        const token = w.tokens?.refresh_token;
        expect(token, describeWalk(w)).toBeDefined();
        expect(decode(token!).payload["typ"]).toBe("Offline");
        opened.push(token!);
      }
      return opened;
    };
    const chained = await sessions(4);
    const waiting = await sessions(4);

    const held: string[] = [...chained, ...waiting];
    const answers: number[] = [];
    const send = async (token: string): Promise<string | undefined> => {
      const r = await refresh(token);
      answers.push(r.status);
      if (r.token) held.push(r.token);
      return r.token;
    };

    // Every session is live before the reset: one refresh each, all accepted.
    for (let i = 0; i < chained.length; i++) chained[i] = (await send(chained[i]!))!;
    for (let i = 0; i < waiting.length; i++) waiting[i] = (await send(waiting[i]!))!;
    expect(answers).toEqual(Array(8).fill(200));
    answers.length = 0;

    // Four sessions refresh in a loop from before the reset starts until it ends, each following its
    // own token and stopping at the first refusal. The other four each send one refresh, all at once,
    // as the record reaches revoke, the step that ends the sessions and removes the grants.
    let running = true;
    const chain = async (start: string): Promise<void> => {
      let token: string | undefined = start;
      while (running && token) token = await send(token);
    };
    const chains = chained.map(chain);
    const burst: Promise<unknown>[] = [];
    const done = await reset(env.kc, freshJournal(), env.def, member.username, {
      checkpoint: (r) => {
        if (r.phase === "revoke" && !burst.length) burst.push(...waiting.map(send));
      },
    });
    running = false;
    await Promise.all([...chains, ...burst]);
    expect(done.phase).toBe("mail");
    expect(burst).toHaveLength(4);
    expect(answers.length).toBeGreaterThan(4);

    // Once the reset is complete, no token any session was ever given refreshes: not the originals,
    // not those returned before the reset, and not those returned while it ran. Newest first: an
    // older token presented first would be a reuse, and would end its session before the newest
    // token, the one that could still work, was tried.
    for (const token of [...held].reverse()) expect((await refresh(token)).status).toBe(400);
    await takeLink(addressOf(member.username));
  });
});
