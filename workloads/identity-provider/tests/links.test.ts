/**
 * What an enrolment link does after another link, after use, and after a reset (S18). These tests pin
 * what Keycloak does; they decide nothing. The behaviour was observed on the image pinned in
 * `docker-compose.yml` (quay.io/keycloak/keycloak:26.8.1@sha256:3f3c5f8e…), and a Keycloak upgrade
 * that changes any of it fails here. The README records each one beside that digest.
 *
 * Whether a second link may be sent while the first is unspent is the owner's to decide (2026-11-30,
 * "Not settled here"). How long a link lives was decided as 24 hours (S19) and is pinned in
 * `link-lifetime.test.ts`. Nothing here changes either.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { Journal } from "../src/journal.ts";
import { invite, reset, resend } from "../src/reset.ts";
import { Authenticator } from "./support/authenticator.ts";
import { addressOf, credentials, decode, describeWalk, environment, followLink, removeMembers, takeLink, walk } from "./support/members.ts";
import type { Environment, Walk } from "./support/members.ts";

const e = environment();
const PREFIX = `t18-${Date.now().toString(36)}`;

const freshJournal = (): Journal => new Journal(mkdtempSync(join(tmpdir(), "idp-links-")));

/** The action token a link carries, decoded: who it is for and when it was issued. */
const token = (link: string): Record<string, unknown> => decode(new URL(link).searchParams.get("key")!).payload;

describe.skipIf(!e)("what an enrolment link does after another link, after use, and after a reset", () => {
  const env = e as Environment;
  const types = async (id: string): Promise<string[]> => (await credentials(env, id)).map((c) => c.type).sort();
  const refused = (w: Walk): void => {
    expect(w.enrolled, describeWalk(w)).toBe(false);
    expect(w.trail.some((p) => p.startsWith("login-webauthn-register")), describeWalk(w)).toBe(false);
    expect(w.status, describeWalk(w)).toMatch(/login-error/);
  };

  /** An invited account with two unspent links: the invitation, then one `resend`, in that order. */
  async function twoLinks(name: string): Promise<{ id: string; username: string; first: string; second: string }> {
    const username = `${PREFIX}-${name}`;
    const journal = freshJournal();
    const invited = await invite(env.kc, journal, env.def, username, addressOf(username));
    expect(invited.mail.at(-1)?.submission).toBe("acknowledged");
    const again = await resend(env.kc, journal, invited.id);
    expect(again.mail.at(-1)?.submission).toBe("acknowledged");
    const first = await takeLink(addressOf(username));
    const second = await takeLink(addressOf(username));
    return { id: invited.user, username, first, second };
  }

  afterAll(async () => {
    await removeMembers(env, PREFIX);
  });

  it("S18.4: two messages to one address are both readable, oldest first, as two different links to the same account", async () => {
    const { id, first, second } = await twoLinks("read");
    expect(first).not.toBe(second);
    expect(token(first)["sub"]).toBe(id);
    expect(token(second)["sub"]).toBe(id);
    expect(Number(token(first)["iat"])).toBeLessThanOrEqual(Number(token(second)["iat"]));
    expect(token(first)["jti"] ?? first).not.toBe(token(second)["jti"] ?? second);
  });

  it.each([
    ["the first link sent", "first"],
    ["the second link sent", "second"],
  ] as const)("S18.1: with two links unspent, %s enrols, and the other still works afterwards: it adds a second passkey to the enrolled account", async (_, which) => {
    const links = await twoLinks(`two-${which}`);
    const [used, other] = which === "first" ? [links.first, links.second] : [links.second, links.first];

    const one = new Authenticator(env.base);
    const w = await followLink(env, used, one);
    expect(w.enrolled, describeWalk(w)).toBe(true);
    expect(await types(links.id)).toEqual(["recovery-authn-codes", "webauthn-passwordless"]);

    // Observed on 26.8.1: the other link is not spent by the first. Followed after enrolment it asks
    // for a passkey and codes again, registers a second passkey beside the first and replaces the codes.
    const two = new Authenticator(env.base);
    const x = await followLink(env, other, two);
    expect(x.enrolled, describeWalk(x)).toBe(true);
    expect(x.trail.some((p) => p.startsWith("login-webauthn-register")), describeWalk(x)).toBe(true);
    expect(await types(links.id)).toEqual(["recovery-authn-codes", "webauthn-passwordless", "webauthn-passwordless"]);

    // Both passkeys sign in as the same account.
    for (const passkey of [one, two]) {
      const s = await walk(env, "game-cli", links.username, { passkey });
      expect(s.tokens, describeWalk(s)).toBeDefined();
      expect(decode(s.tokens!.access_token).payload["sub"]).toBe(links.id);
    }
  });

  it("S18.2: a link followed again after it completed enrolment is refused, and registers nothing", async () => {
    const { id, first, second } = await twoLinks("spent");
    expect((await followLink(env, first, new Authenticator(env.base))).enrolled).toBe(true);
    const before = await types(id);

    const again = await followLink(env, first, new Authenticator(env.base));
    refused(again);
    // Observed on 26.8.1: a 400 error page, "Action expired. Please continue with login now."
    expect(again.last?.status).toBe(400);
    expect(again.last?.body).toMatch(/Action expired/);
    expect(await types(id)).toEqual(before);

    // The other link, once used, is refused the same way.
    expect((await followLink(env, second, new Authenticator(env.base))).enrolled).toBe(true);
    refused(await followLink(env, second, new Authenticator(env.base)));
  });

  it("S18.3 (finding): an invitation link sent before a reset is accepted after the reset re-enables the account, and enrols whoever follows it", async () => {
    const { id, username, first, second } = await twoLinks("reset");
    const member = new Authenticator(env.base);
    expect((await followLink(env, second, member)).enrolled).toBe(true);

    const done = await reset(env.kc, freshJournal(), env.def, username);
    expect(done.user).toBe(id);
    expect(done.phase).toBe("mail");
    expect(done.mail.at(-1)?.submission).toBe("acknowledged");
    expect(await types(id)).toEqual([]);
    const resetLink = await takeLink(addressOf(username));
    expect(resetLink).not.toBe(first);

    // Observed on 26.8.1: the reset disables, clears and re-enables the account, and the invitation
    // link, unspent and issued before all of it, still enrols. The reset does not stop it (S18.3 says
    // the slice records this and reports it; it changes nothing).
    const holder = new Authenticator(env.base);
    const stale = await followLink(env, first, holder);
    expect(stale.enrolled, describeWalk(stale)).toBe(true);
    expect(await types(id)).toEqual(["recovery-authn-codes", "webauthn-passwordless"]);
    const s = await walk(env, "game-cli", username, { passkey: holder });
    expect(s.tokens, describeWalk(s)).toBeDefined();
    expect(decode(s.tokens!.access_token).payload["sub"]).toBe(id);

    // The member's passkey from before the reset stays refused.
    const old = await walk(env, "game-cli", username, { passkey: member });
    expect(old.tokens, describeWalk(old)).toBeUndefined();
  });
});
