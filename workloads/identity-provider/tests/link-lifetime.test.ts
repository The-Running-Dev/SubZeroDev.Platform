/**
 * An enrolment link stops working after the decided lifetime, 24 hours (decided 2026-12-03, S19).
 * `LINK_LIFESPAN_SECONDS` in `src/members.ts` owns it: every link the CLI sends asks for it (the
 * stand-in suites refuse a link request without it, S19.2), and `loadDefinition` makes it each realm's
 * lifetime for links an administrator sends, so `check` compares it like any realm setting (S19.1).
 *
 * Against the disposable Keycloak, the realm is set to a short lifetime for the length of this file and
 * put back by `configure`: a link that follows the realm's lifetime enrols inside it and is refused
 * after it, while a link the CLI sent in the same window carries its own 24 hours and still enrols
 * (S19.3). The files run one at a time (`vitest.config.ts`), so no other suite sees the short realm.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { KeycloakAdmin } from "../src/admin.ts";
import { Journal } from "../src/journal.ts";
import { ENROLMENT_ACTIONS, LINK_LIFESPAN_SECONDS } from "../src/members.ts";
import { REALMS, check, configure, loadDefinition } from "../src/realm.ts";
import { invite } from "../src/reset.ts";
import { Authenticator } from "./support/authenticator.ts";
import { addressOf, decode, describeWalk, environment, followLink, removeMembers, takeLink } from "./support/members.ts";
import type { Environment, Walk } from "./support/members.ts";

const SETTING = "actionTokenGeneratedByAdminLifespan";
/** Long enough for one enrolment walk, short enough to wait out. */
const SHORT = 20;

describe("the decided link lifetime", () => {
  it.each(REALMS)("S19.1: is the %s realm's lifetime for links an administrator sends, 24 hours", (name) => {
    expect(LINK_LIFESPAN_SECONDS).toBe(24 * 60 * 60);
    expect(loadDefinition({}, name).realm[SETTING]).toBe(LINK_LIFESPAN_SECONDS);
  });
});

const e = environment();
const PREFIX = `t19-${Date.now().toString(36)}`;

/** The action token a link carries, decoded. */
const token = (link: string): { iat: number; exp: number; sub: string } => {
  const p = decode(new URL(link).searchParams.get("key")!).payload;
  return { iat: Number(p["iat"]), exp: Number(p["exp"]), sub: String(p["sub"]) };
};

describe.skipIf(!e)("an enrolment link against Keycloak", () => {
  const env = e as Environment;
  const realmPath = `/realms/${env?.realm}`;
  const setLifetime = (seconds: number) => env.kc.call("PUT", realmPath, { [SETTING]: seconds });

  /** An account sent a link that names no lifetime, so the realm's own applies, as from the admin console. */
  async function consoleLink(name: string): Promise<{ id: string; link: string }> {
    const username = `${PREFIX}-${name}`;
    const id = KeycloakAdmin.createdId((await env.kc.call("POST", `${realmPath}/users`, { username, email: addressOf(username), enabled: true })).location);
    await env.kc.call("PUT", `${realmPath}/users/${id}/execute-actions-email`, [...ENROLMENT_ACTIONS]);
    return { id, link: await takeLink(addressOf(username)) };
  }

  const enrolled = (w: Walk): void => expect(w.enrolled, describeWalk(w)).toBe(true);
  const refused = (w: Walk): void => {
    expect(w.enrolled, describeWalk(w)).toBe(false);
    expect(w.trail.some((p) => p.startsWith("login-webauthn-register")), describeWalk(w)).toBe(false);
  };

  beforeAll(async () => {
    await configure(env.kc, env.def);
  });

  afterAll(async () => {
    try {
      await configure(env.kc, env.def);
    } finally {
      await removeMembers(env, PREFIX);
    }
  });

  it("S19.1: check names a realm whose lifetime differs, and passes once configure has run", async () => {
    expect(await check(env.kc, env.def)).toEqual([]);
    expect((await env.kc.get<Record<string, unknown>>(realmPath))[SETTING]).toBe(LINK_LIFESPAN_SECONDS);
    await setLifetime(SHORT);
    try {
      expect(await check(env.kc, env.def)).toContain(`realm setting ${SETTING} is ${SHORT}, not ${LINK_LIFESPAN_SECONDS}`);
    } finally {
      await configure(env.kc, env.def);
    }
    expect(await check(env.kc, env.def)).toEqual([]);
  });

  it("S19.3: a link enrols inside its lifetime and is refused after it; the CLI's link keeps its 24 hours", async () => {
    await setLifetime(SHORT);
    try {
      const inside = await consoleLink("inside");
      const after = await consoleLink("after");
      const username = `${PREFIX}-cli`;
      const invited = await invite(env.kc, new Journal(mkdtempSync(join(tmpdir(), "idp-lifetime-"))), env.def, username, addressOf(username));
      expect(invited.mail.at(-1)?.submission).toBe("acknowledged");
      const cli = await takeLink(addressOf(username));

      for (const { link } of [inside, after]) expect(token(link).exp - token(link).iat).toBe(SHORT);
      expect(token(cli).exp - token(cli).iat).toBe(LINK_LIFESPAN_SECONDS);

      enrolled(await followLink(env, inside.link, new Authenticator(env.base)));

      const expires = token(after.link).exp * 1000;
      await new Promise((r) => setTimeout(r, Math.max(0, expires - Date.now()) + 2_000));
      refused(await followLink(env, after.link, new Authenticator(env.base)));
      expect(await env.kc.get<unknown[]>(`${realmPath}/users/${after.id}/credentials`)).toEqual([]);

      enrolled(await followLink(env, cli, new Authenticator(env.base)));
    } finally {
      await configure(env.kc, env.def);
    }
  });
});
