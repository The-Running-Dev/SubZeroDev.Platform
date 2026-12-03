/**
 * The operators realm (decided 2026-11-27): the people who run the platform are enrolled by
 * invitation into a realm of their own, sign in with a passkey or a recovery code and nothing else,
 * and reach the Dashboard through its own confidential client. Nothing crosses between the realms:
 * an operator is not a member, a member cannot sign in here, and no operators client is a game
 * client. The realm is configured by `npm run cli -- configure` with the members realm. Synthetic
 * accounts only; test secrets only.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Journal } from "../src/journal.ts";
import { findMember } from "../src/members.ts";
import { reset, resume } from "../src/reset.ts";
import { check, configure, publishedKeys } from "../src/realm.ts";
import { Authenticator } from "./support/authenticator.ts";
import { addressOf, clientSecret, credentials, decode, describeWalk, enrol, environment, followLink, removeMembers, takeLink, walk } from "./support/members.ts";
import type { Environment, Member } from "./support/members.ts";

const ops = environment(process.env, "operators");
const members = environment(process.env, "members");
const PREFIX = `t5-${Date.now().toString(36)}`;

describe.skipIf(!ops || !members)("the operators realm", () => {
  const env = ops as Environment;
  const membersEnv = members as Environment;
  const redirect = (env.def.clients.find((c) => c.clientId === "dashboard")!["redirectUris"] as string[])[0]!;
  const dashboard = async () => ({ secret: await clientSecret(env, "dashboard"), redirect });
  let operator: Member;

  beforeAll(async () => {
    operator = await enrol(env, `${PREFIX}-op`);
  });

  afterAll(async () => {
    await removeMembers(env, PREFIX);
    await removeMembers(membersEnv, PREFIX);
  });

  it("check passes on the configured realm", async () => {
    expect(await check(env.kc, env.def)).toEqual([]);
  });

  it("an invited operator signs in to the Dashboard with a passkey, on the operators issuer", async () => {
    const w = await walk(env, "dashboard", operator.username, { passkey: operator.passkey, client: await dashboard() });
    expect(w.tokens, describeWalk(w)).toBeDefined();
    const access = decode(w.tokens!.access_token);
    expect(access.header["alg"]).toBe("ES256");
    expect((await publishedKeys(env.base, env.realm)).map((k) => k.kid)).toContain(access.header["kid"]);
    expect((await publishedKeys(membersEnv.base, membersEnv.realm)).map((k) => k.kid)).not.toContain(access.header["kid"]);
    expect(access.payload["iss"]).toBe(env.issuer);
    expect(access.payload["azp"]).toBe("dashboard");
    expect(access.payload["sub"]).toBe(operator.id);
    expect(([] as unknown[]).concat(access.payload["aud"] ?? [])).not.toContain(membersEnv.def.gameAudience);

    // The Dashboard reads the ID token: its subject and issuer, and no address.
    expect(w.tokens!.id_token).toBeDefined();
    const id = decode(w.tokens!.id_token!).payload;
    expect(id["iss"]).toBe(env.issuer);
    expect(id["sub"]).toBe(operator.id);
    expect(id["email"]).toBeUndefined();
  });

  it("a recovery code signs the operator in, once", async () => {
    let used: string | undefined;
    const w = await walk(env, "dashboard", operator.username, { choose: /recovery/i, code: (n) => (used = operator.codes[n - 1]!), client: await dashboard() });
    expect(w.tokens, describeWalk(w)).toBeDefined();
    const again = await walk(env, "dashboard", operator.username, { choose: /recovery/i, code: () => used!, client: await dashboard() });
    expect(again.tokens, describeWalk(again)).toBeUndefined();
  });

  it("the Dashboard's code is refused without its secret", async () => {
    const w = await walk(env, "dashboard", operator.username, { passkey: operator.passkey, client: { secret: "not-the-secret", redirect } });
    expect(w.tokens, describeWalk(w)).toBeUndefined();
    expect(w.status).toMatch(/exchange 401/);
  });

  it("the Dashboard cannot ask for an offline session", async () => {
    const w = await walk(env, "dashboard", operator.username, {
      passkey: operator.passkey,
      client: await dashboard(),
      extra: { scope: "openid offline_access" },
    });
    expect(w.tokens, describeWalk(w)).toBeUndefined();
    expect(w.status).toMatch(/error=invalid_scope/);
  });

  it("nothing crosses between the realms", async () => {
    // An operator is not a member, and a member cannot sign in to the Dashboard.
    expect(await findMember(membersEnv.kc, membersEnv.realm, operator.username)).toBeUndefined();
    const member = await enrol(membersEnv, `${PREFIX}-member`);
    expect(await findMember(env.kc, env.realm, member.username)).toBeUndefined();
    const w = await walk(env, "dashboard", member.username, { passkey: member.passkey, client: await dashboard() });
    expect(w.tokens, describeWalk(w)).toBeUndefined();

    // An operator's passkey is not a member credential either.
    const asMember = await walk(membersEnv, "game-cli", operator.username, { passkey: operator.passkey });
    expect(asMember.tokens, describeWalk(asMember)).toBeUndefined();

    // No game client lives here, and the Dashboard's client does not live in members.
    expect(await env.kc.get(`/realms/${env.realm}/clients?clientId=game-cli`)).toEqual([]);
    expect(await membersEnv.kc.get(`/realms/${membersEnv.realm}/clients?clientId=dashboard`)).toEqual([]);
  });

  it("a passkey the operator does not hold is refused", async () => {
    const w = await walk(env, "dashboard", operator.username, { passkey: new Authenticator(env.base), client: await dashboard() });
    expect(w.tokens, describeWalk(w)).toBeUndefined();
  });

  it("the owner reset of an operator ends the Dashboard session and every credential, and re-enrolment keeps the subject and the client's rules (#433)", async () => {
    const op = await enrol(env, `${PREFIX}-reset`);
    const member = await enrol(membersEnv, `${PREFIX}-bystander`);
    const types = async (e: Environment, id: string): Promise<string[]> => (await credentials(e, id)).map((c) => c.type).sort();
    const inventory = async (e: Environment, id: string, what: "sessions" | "consents"): Promise<unknown[]> => e.kc.get<unknown[]>(`/realms/${e.realm}/users/${id}/${what}`);
    const refresh = async (e: Environment, clientId: string, token: string, secret?: string): Promise<{ status: number; token?: string }> => {
      const r = await fetch(`${e.issuer}/protocol/openid-connect/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: clientId, ...(secret ? { client_secret: secret } : {}) }),
      });
      return r.status === 200 ? { status: 200, token: ((await r.json()) as { refresh_token: string }).refresh_token } : { status: r.status };
    };

    // A Dashboard session, live before the reset, and a member signed in to a game in the other realm.
    const session = await walk(env, "dashboard", op.username, { passkey: op.passkey, client: await dashboard() });
    expect(session.tokens?.refresh_token, describeWalk(session)).toBeDefined();
    const { secret } = await dashboard();
    const before = await refresh(env, "dashboard", session.tokens!.refresh_token!, secret);
    expect(before.status).toBe(200);
    expect(await inventory(env, op.id, "sessions")).not.toEqual([]);
    // The Dashboard asks no consent and is refused offline access, so an operator holds no grant: the
    // reset finds none to remove, and the grant inventory below is empty before and after it.
    expect(await inventory(env, op.id, "consents")).toEqual([]);
    const game = await walk(membersEnv, "game-cli", member.username, { passkey: member.passkey });
    expect(game.tokens?.refresh_token, describeWalk(game)).toBeDefined();
    const memberTypes = await types(membersEnv, member.id);

    const journal = new Journal(mkdtempSync(join(tmpdir(), "idp-operator-reset-")));
    const done = await reset(env.kc, journal, env.def, op.username);
    expect(done.user).toBe(op.id);
    expect(done.phase).toBe("mail");
    expect(done.secured).toBeDefined();
    expect(done.mail.at(-1)?.submission).toBe("acknowledged");
    expect(done.found.credentials).toHaveLength(2);
    expect(done.found.consents).toEqual([]);

    // Before re-enrolment: no credential, no session and no grant is left, and nothing the operator
    // held before the reset is accepted: not the refresh token, not the passkey, not a recovery code.
    expect(await credentials(env, op.id)).toEqual([]);
    expect(await inventory(env, op.id, "sessions")).toEqual([]);
    expect(await inventory(env, op.id, "consents")).toEqual([]);
    expect((await refresh(env, "dashboard", before.token!, secret)).status).toBe(400);
    expect((await refresh(env, "dashboard", session.tokens!.refresh_token!, secret)).status).toBe(400);
    const old = await walk(env, "dashboard", op.username, { passkey: op.passkey, client: await dashboard() });
    expect(old.tokens, describeWalk(old)).toBeUndefined();
    const oldCode = await walk(env, "dashboard", op.username, { choose: /recovery/i, code: (n) => op.codes[n - 1]!, client: await dashboard() });
    expect(oldCode.tokens, describeWalk(oldCode)).toBeUndefined();

    // The members realm is untouched: the member's credentials, session and refresh are as they were,
    // and the operator is still no member.
    expect(await types(membersEnv, member.id)).toEqual(memberTypes);
    expect(await inventory(membersEnv, member.id, "sessions")).not.toEqual([]);
    expect((await refresh(membersEnv, "game-cli", game.tokens!.refresh_token!)).status).toBe(200);
    expect(await findMember(membersEnv.kc, membersEnv.realm, op.username)).toBeUndefined();

    // Re-enrolment by the reset's link: a new passkey and codes on the same account.
    const passkey = new Authenticator(env.base);
    const w = await followLink(env, await takeLink(addressOf(op.username)), passkey);
    expect(w.enrolled, describeWalk(w)).toBe(true);
    expect(await types(env, op.id)).toEqual(["recovery-authn-codes", "webauthn-passwordless"]);
    expect((await resume(env.kc, journal, done.id)).phase).toBe("completed");

    // The Dashboard signs the operator in on the same issuer and subject, and its rules still hold.
    const back = await walk(env, "dashboard", op.username, { passkey, client: await dashboard() });
    expect(back.tokens, describeWalk(back)).toBeDefined();
    const access = decode(back.tokens!.access_token).payload;
    expect(access["iss"]).toBe(env.issuer);
    expect(access["sub"]).toBe(op.id);
    expect(access["azp"]).toBe("dashboard");
    const id = decode(back.tokens!.id_token!).payload;
    expect(id["iss"]).toBe(env.issuer);
    expect(id["sub"]).toBe(op.id);
    const wrong = await walk(env, "dashboard", op.username, { passkey, client: { secret: "not-the-secret", redirect } });
    expect(wrong.tokens, describeWalk(wrong)).toBeUndefined();
    expect(wrong.status).toMatch(/exchange 401/);
    const offline = await walk(env, "dashboard", op.username, { passkey, client: await dashboard(), extra: { scope: "openid offline_access" } });
    expect(offline.tokens, describeWalk(offline)).toBeUndefined();
    expect(offline.status).toMatch(/error=invalid_scope/);
  });

  it("check names a brokered identity provider", async () => {
    const path = `/realms/${env.realm}/identity-provider/instances`;
    try {
      await env.kc.call("POST", path, {
        alias: `${PREFIX}-github`,
        providerId: "github",
        enabled: true,
        config: { clientId: "test-only", clientSecret: "test-only" },
      });
      const problems = await check(env.kc, env.def);
      expect(problems.some((p) => p.includes(`identity provider ${PREFIX}-github`)), problems.join("\n")).toBe(true);
    } finally {
      await env.kc.call("DELETE", `${path}/${PREFIX}-github`);
    }
    expect(await check(env.kc, env.def)).toEqual([]);
  });

  it("check names a drifted token lifetime, and configure puts it back", async () => {
    try {
      await env.kc.call("PUT", `/realms/${env.realm}`, { accessTokenLifespan: 3600 });
      const problems = await check(env.kc, env.def);
      expect(problems.some((p) => p.includes("accessTokenLifespan")), problems.join("\n")).toBe(true);
    } finally {
      await configure(env.kc, env.def);
    }
    expect(await check(env.kc, env.def)).toEqual([]);
  });
});
