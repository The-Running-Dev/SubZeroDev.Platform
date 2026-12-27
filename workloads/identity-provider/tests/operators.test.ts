/**
 * The operators realm (decided 2026-11-27): the people who run the platform are enrolled by
 * invitation into a realm of their own, sign in with a passkey or a recovery code and nothing else,
 * and reach the Dashboard through its own confidential client. Nothing crosses between the realms:
 * an operator is not a member and a member cannot sign in here. One operators client, game-owner,
 * carries the game audience (decided 2026-12-04), so the owner signs in to game-service with the
 * operator's passkey; no other operators client does. One client, n8n, has a service account (decided
 * 2026-12-23) and reads the Dashboard's MCP endpoint with no operator present. The realm is configured by `npm run cli -- configure` with the members realm. Synthetic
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

  it.each(["licensing", "workflows", "chat"])("an invited operator signs in to the %s server with a passkey: the operators issuer, the operator's subject, openid only and no address", async (client) => {
    const serverRedirect = (env.def.clients.find((c) => c.clientId === client)!["redirectUris"] as string[])[0]!;
    expect(serverRedirect).toBe(`https://${client}.subzerodev.com/${client === "chat" ? "oauth2" : "sign-in"}/callback`);
    const secret = await clientSecret(env, client);
    const w = await walk(env, client, operator.username, { passkey: operator.passkey, client: { secret, redirect: serverRedirect } });
    expect(w.tokens, describeWalk(w)).toBeDefined();
    const id = decode(w.tokens!.id_token!).payload;
    expect(id["iss"]).toBe(env.issuer);
    expect(id["sub"]).toBe(operator.id);
    expect(id["email"]).toBeUndefined();
    const access = decode(w.tokens!.access_token).payload;
    expect(access["azp"]).toBe(client);
    expect(([] as unknown[]).concat(access["aud"] ?? [])).not.toContain(membersEnv.def.gameAudience);
    expect(String(access["scope"] ?? "").split(" ")).not.toContain("dashboard:read");
  });

  it.each(["licensing", "workflows", "chat"])("the %s client is refused without its secret, an offline session, a foreign redirect and the Dashboard's scope", async (client) => {
    const serverRedirect = (env.def.clients.find((c) => c.clientId === client)!["redirectUris"] as string[])[0]!;
    const secret = await clientSecret(env, client);
    const wrong = await walk(env, client, operator.username, { passkey: operator.passkey, client: { secret: "not-the-secret", redirect: serverRedirect } });
    expect(wrong.tokens, describeWalk(wrong)).toBeUndefined();
    expect(wrong.status).toMatch(/exchange 401/);
    const offline = await walk(env, client, operator.username, { passkey: operator.passkey, client: { secret, redirect: serverRedirect }, extra: { scope: "openid offline_access" } });
    expect(offline.tokens, describeWalk(offline)).toBeUndefined();
    expect(offline.status).toMatch(/error=invalid_scope/);
    const mcp = await walk(env, client, operator.username, { passkey: operator.passkey, client: { secret, redirect: serverRedirect }, extra: { scope: "openid dashboard:read" } });
    expect(mcp.tokens, describeWalk(mcp)).toBeUndefined();
    expect(mcp.status).toMatch(/error=invalid_scope/);
    const elsewhere = await walk(env, client, operator.username, { passkey: operator.passkey, client: { secret, redirect: serverRedirect.replace(".subzerodev.com", ".example.test") } });
    expect(elsewhere.tokens, describeWalk(elsewhere)).toBeUndefined();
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

    // Members' game client does not live here, and the Dashboard's client does not live in members.
    expect(await env.kc.get(`/realms/${env.realm}/clients?clientId=game-cli`)).toEqual([]);
    expect(await membersEnv.kc.get(`/realms/${membersEnv.realm}/clients?clientId=dashboard`)).toEqual([]);
  });

  it("the owner signs in to game-service through game-owner, the one operators client with the game audience", async () => {
    const w = await walk(env, "game-owner", operator.username, { passkey: operator.passkey });
    expect(w.tokens, describeWalk(w)).toBeDefined();
    const access = decode(w.tokens!.access_token);
    expect(access.header["alg"]).toBe("ES256");
    expect(access.payload["iss"]).toBe(env.issuer);
    expect(access.payload["azp"]).toBe("game-owner");
    expect(access.payload["sub"]).toBe(operator.id);
    // The same audience members' game-cli carries: game-service accepts both issuers under one audience.
    expect(env.def.gameAudience).toBe(membersEnv.def.gameAudience);
    expect(([] as unknown[]).concat(access.payload["aud"] ?? [])).toContain(env.def.gameAudience);

    // No offline session, and a member's passkey does not sign in here.
    const offline = await walk(env, "game-owner", operator.username, { passkey: operator.passkey, extra: { scope: "openid offline_access" } });
    expect(offline.tokens, describeWalk(offline)).toBeUndefined();
    expect(offline.status).toMatch(/error=invalid_scope/);
    const member = await enrol(membersEnv, `${PREFIX}-owner-member`);
    const asOwner = await walk(env, "game-owner", member.username, { passkey: member.passkey });
    expect(asOwner.tokens, describeWalk(asOwner)).toBeUndefined();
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

  // ------------------------------------------------------------ assistant clients (decided 2026-12-03)

  describe("assistants sign in for the Dashboard's MCP endpoint", () => {
    const SCOPE = "dashboard:read";
    let audience: string;
    beforeAll(() => {
      audience = env.def.clientScopes!.find((s) => s.name === SCOPE)!.protocolMappers!.find((m) => m.protocolMapper === "oidc-audience-mapper")!.config["included.custom.audience"]!;
    });
    const assistant = (clientId: string) => ({ redirect: (env.def.clients.find((c) => c.clientId === clientId)!["redirectUris"] as string[])[0]! });
    const audOf = (payload: Record<string, unknown>): unknown[] => ([] as unknown[]).concat(payload["aud"] ?? []);
    const scopesOf = (payload: Record<string, unknown>): string[] => String(payload["scope"] ?? "").split(" ");
    const refresh = async (clientId: string, token: string): Promise<{ status: number; token?: string; body: string }> => {
      const r = await fetch(`${env.issuer}/protocol/openid-connect/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: clientId }),
      });
      const body = await r.text();
      return r.status === 200 ? { status: 200, token: (JSON.parse(body) as { refresh_token: string }).refresh_token, body } : { status: r.status, body };
    };

    it.each(["claude", "chatgpt", "codex"])("the owner's passkey and consent give %s a token the Dashboard accepts: its issuer, the MCP audience, dashboard:read and the owner", async (clientId) => {
      const w = await walk(env, clientId, operator.username, { passkey: operator.passkey, consent: "accept", client: assistant(clientId), extra: { scope: `openid ${SCOPE}` } });
      expect(w.tokens, describeWalk(w)).toBeDefined();
      expect(w.trail).toContain("login-login-oauth-grant");
      const access = decode(w.tokens!.access_token);
      // The checks the Dashboard makes on every call.
      expect(access.header["alg"]).toBe("ES256");
      expect((await publishedKeys(env.base, env.realm)).map((k) => k.kid)).toContain(access.header["kid"]);
      expect(access.payload["iss"]).toBe(env.issuer);
      expect(audOf(access.payload)).toContain(audience);
      expect(scopesOf(access.payload)).toContain(SCOPE);
      expect(access.payload["sub"]).toBe(operator.id);
      expect(access.payload["exp"]).toBeGreaterThan(Date.now() / 1000);
      expect(access.payload["azp"]).toBe(clientId);
      expect(audOf(access.payload)).not.toContain(membersEnv.def.gameAudience);
      // The audience is the access token's alone; the refresh token belongs to the SSO session.
      expect(audOf(decode(w.tokens!.id_token!).payload)).not.toContain(audience);
      expect(decode(w.tokens!.refresh_token!).payload["typ"]).toBe("Refresh");
      // The consent is a stored grant the owner reset removes.
      const consents = await env.kc.get<{ clientId: string; grantedClientScopes: string[] }[]>(`/realms/${env.realm}/users/${operator.id}/consents`);
      expect(consents.find((c) => c.clientId === clientId)?.grantedClientScopes).toContain(SCOPE);
    });

    it("codex's port-less loopback registration matches the callback Codex listens on at any port", async () => {
      for (const redirect of ["http://127.0.0.1:4411/callback", "http://127.0.0.1:53682/callback"]) {
        const w = await walk(env, "codex", operator.username, { passkey: operator.passkey, consent: "accept", client: { redirect }, extra: { scope: `openid ${SCOPE}` } });
        expect(w.tokens, describeWalk(w)).toBeDefined();
        expect(audOf(decode(w.tokens!.access_token).payload)).toContain(audience);
      }
      const elsewhere = await walk(env, "codex", operator.username, { passkey: operator.passkey, consent: "accept", client: { redirect: "http://127.0.0.1:4411/other" }, extra: { scope: `openid ${SCOPE}` } });
      expect(elsewhere.tokens, describeWalk(elsewhere)).toBeUndefined();
    });

    it("without dashboard:read an assistant's token carries no MCP audience", async () => {
      const w = await walk(env, "claude", operator.username, { passkey: operator.passkey, consent: "accept", client: assistant("claude") });
      expect(w.tokens, describeWalk(w)).toBeDefined();
      const access = decode(w.tokens!.access_token).payload;
      expect(audOf(access)).not.toContain(audience);
      expect(scopesOf(access)).not.toContain(SCOPE);
    });

    it("a declined consent issues no code", async () => {
      const op = await enrol(env, `${PREFIX}-decline`);
      const w = await walk(env, "chatgpt", op.username, { passkey: op.passkey, consent: "decline", client: assistant("chatgpt"), extra: { scope: `openid ${SCOPE}` } });
      expect(w.tokens, describeWalk(w)).toBeUndefined();
      expect(w.status).toMatch(/error=access_denied/);
      expect(await env.kc.get(`/realms/${env.realm}/users/${op.id}/consents`)).toEqual([]);
    });

    it("the Dashboard's own client cannot get the MCP audience", async () => {
      const asked = await walk(env, "dashboard", operator.username, { passkey: operator.passkey, client: await dashboard(), extra: { scope: `openid ${SCOPE}` } });
      expect(asked.tokens, describeWalk(asked)).toBeUndefined();
      expect(asked.status).toMatch(/error=invalid_scope/);
      const plain = await walk(env, "dashboard", operator.username, { passkey: operator.passkey, client: await dashboard() });
      expect(plain.tokens, describeWalk(plain)).toBeDefined();
      expect(audOf(decode(plain.tokens!.access_token).payload)).not.toContain(audience);
    });

    it.each(["claude", "chatgpt", "codex"])("%s cannot ask for an offline session, and its code needs the S256 verifier", async (clientId) => {
      const offline = await walk(env, clientId, operator.username, { passkey: operator.passkey, consent: "accept", client: assistant(clientId), extra: { scope: `openid ${SCOPE} offline_access` } });
      expect(offline.tokens, describeWalk(offline)).toBeUndefined();
      expect(offline.status).toMatch(/error=invalid_scope/);
      const plain = await walk(env, clientId, operator.username, { passkey: operator.passkey, consent: "accept", client: assistant(clientId), extra: { code_challenge: "not-hashed-with-s256", code_challenge_method: "plain" } });
      expect(plain.tokens, describeWalk(plain)).toBeUndefined();
      expect(plain.status).toMatch(/error=invalid_request/);
    });

    it("discovery answers without credentials and advertises no offline scope", async () => {
      for (const doc of ["openid-configuration", "oauth-authorization-server"]) {
        const r = await fetch(`${env.issuer}/.well-known/${doc}`);
        expect(r.status, doc).toBe(200);
        const meta = (await r.json()) as Record<string, unknown>;
        expect(meta["issuer"]).toBe(env.issuer);
        expect(meta["scopes_supported"]).toContain(SCOPE);
        expect(meta["scopes_supported"]).not.toContain("offline_access");
        expect(meta["code_challenge_methods_supported"]).toContain("S256");
        expect(meta["authorization_response_iss_parameter_supported"]).toBe(true);
      }
    });

    it("a revoked session ends the connector: the rotated refresh token is refused", async () => {
      const w = await walk(env, "claude", operator.username, { passkey: operator.passkey, consent: "accept", client: assistant("claude"), extra: { scope: `openid ${SCOPE}` } });
      expect(w.tokens?.refresh_token, describeWalk(w)).toBeDefined();
      const rotated = await refresh("claude", w.tokens!.refresh_token!);
      expect(rotated.status, rotated.body).toBe(200);
      expect(rotated.token).not.toBe(w.tokens!.refresh_token);
      await env.kc.call("DELETE", `/realms/${env.realm}/sessions/${String(decode(w.tokens!.access_token).payload["sid"])}`);
      expect((await refresh("claude", rotated.token!)).status).toBe(400);
    });

    it("the owner reset removes an assistant's consent and ends its connector", async () => {
      const op = await enrol(env, `${PREFIX}-assistant-reset`);
      const w = await walk(env, "chatgpt", op.username, { passkey: op.passkey, consent: "accept", client: assistant("chatgpt"), extra: { scope: `openid ${SCOPE}` } });
      expect(w.tokens?.refresh_token, describeWalk(w)).toBeDefined();
      const done = await reset(env.kc, new Journal(mkdtempSync(join(tmpdir(), "idp-assistant-reset-"))), env.def, op.username);
      expect(done.found.consents).toEqual(["chatgpt"]);
      expect(await env.kc.get(`/realms/${env.realm}/users/${op.id}/consents`)).toEqual([]);
      expect((await refresh("chatgpt", w.tokens!.refresh_token!)).status).toBe(400);
      await takeLink(addressOf(op.username));
    });

    it("check names an MCP audience on another client, and configure takes it off", async () => {
      const id = (await env.kc.get<{ id: string }[]>(`/realms/${env.realm}/clients?clientId=dashboard`))[0]!.id;
      try {
        await env.kc.call("POST", `/realms/${env.realm}/clients/${id}/protocol-mappers/models`, {
          name: "smuggled-mcp-audience",
          protocol: "openid-connect",
          protocolMapper: "oidc-audience-mapper",
          config: { "included.custom.audience": audience, "access.token.claim": "true", "id.token.claim": "false" },
        });
        const problems = await check(env.kc, env.def);
        expect(problems.some((p) => p.includes(`client dashboard adds ${audience}`)), problems.join("\n")).toBe(true);
      } finally {
        await configure(env.kc, env.def);
      }
      expect(await check(env.kc, env.def)).toEqual([]);
    });

    it("check names an assistant client that allows a password grant, and configure puts it back", async () => {
      const id = (await env.kc.get<{ id: string }[]>(`/realms/${env.realm}/clients?clientId=claude`))[0]!.id;
      try {
        await env.kc.call("PUT", `/realms/${env.realm}/clients/${id}`, { directAccessGrantsEnabled: true });
        const problems = await check(env.kc, env.def);
        expect(problems.some((p) => p.includes("client claude directAccessGrantsEnabled")), problems.join("\n")).toBe(true);
      } finally {
        await configure(env.kc, env.def);
      }
      expect(await check(env.kc, env.def)).toEqual([]);
    });
  });

  // ------------------------------------------------------------ the n8n service account (decided 2026-12-23)

  describe("n8n reads the Dashboard's MCP endpoint as its own service account", () => {
    const SCOPE = "dashboard:read";
    const clients = `/realms/operators/clients`;
    const audOf = (payload: Record<string, unknown>): unknown[] => ([] as unknown[]).concat(payload["aud"] ?? []);
    const clientOf = async (clientId: string) => (await env.kc.get<Record<string, unknown> & { id: string }>(`${clients}/${(await env.kc.get<{ id: string }[]>(`${clients}?clientId=${clientId}`))[0]!.id}`));
    const accountOf = (id: string) => env.kc.get<{ id: string; username: string }>(`${clients}/${id}/service-account-user`);
    const token = async (form: Record<string, string>, secret?: string): Promise<{ status: number; body: Record<string, unknown> }> => {
      const r = await fetch(`${env.issuer}/protocol/openid-connect/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: "n8n", client_secret: secret ?? (await clientSecret(env, "n8n")), ...form }),
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    /** Breaks the realm, expects `check` to name it, and expects `configure` to repair what it broke. */
    const drift = async (breakIt: () => Promise<unknown>, named: string) => {
      try {
        await breakIt();
        const problems = await check(env.kc, env.def);
        expect(problems.some((p) => p.includes(named)), problems.join("\n")).toBe(true);
      } finally {
        await configure(env.kc, env.def);
      }
      expect(await check(env.kc, env.def)).toEqual([]);
    };

    it("client credentials with dashboard:read give a five-minute ES256 token for the MCP audience alone, and no refresh token", async () => {
      const audience = env.def.clientScopes!.find((s) => s.name === SCOPE)!.protocolMappers![0]!.config["included.custom.audience"]!;
      const { status, body } = await token({ grant_type: "client_credentials", scope: SCOPE });
      expect(status, JSON.stringify(body["error"])).toBe(200);
      expect(body["refresh_token"]).toBeUndefined();
      expect(body["expires_in"]).toBe(300);
      const { header, payload } = decode(String(body["access_token"]));
      expect(header["alg"]).toBe("ES256");
      expect((await publishedKeys(env.base, env.realm)).map((k) => k.kid)).toContain(header["kid"]);
      expect(payload["iss"]).toBe(env.issuer);
      expect(audOf(payload)).toEqual([audience]);
      expect(String(payload["scope"]).split(" ")).toContain(SCOPE);
      expect(Number(payload["exp"]) - Number(payload["iat"])).toBe(300);
      expect(payload["azp"]).toBe("n8n");
      // The subject the Dashboard admits: the service account's own id, and no operator's.
      expect(payload["sub"]).toBe((await accountOf((await clientOf("n8n")).id)).id);
      expect(payload["sub"]).not.toBe(operator.id);
      expect(payload["realm_access"]).toBeUndefined();
      expect(payload["resource_access"]).toBeUndefined();
    });

    it("without dashboard:read its token names no audience, so never the MCP or the game one", async () => {
      const { status, body } = await token({ grant_type: "client_credentials" });
      expect(status).toBe(200);
      expect(audOf(decode(String(body["access_token"])).payload)).toEqual([]);
    });

    it("is refused a wrong secret and an offline session", async () => {
      expect((await token({ grant_type: "client_credentials", scope: SCOPE }, "not-the-secret")).status).toBe(401);
      const offline = await token({ grant_type: "client_credentials", scope: `${SCOPE} offline_access` });
      expect(offline.status).toBe(400);
      expect(offline.body["error"]).toBe("invalid_scope");
    });

    it("cannot use the browser, implicit, password, device or CIBA flow", async () => {
      for (const response_type of ["code", "token"]) {
        const q = new URLSearchParams({ client_id: "n8n", response_type, redirect_uri: redirect, scope: "openid", nonce: "n" });
        const r = await fetch(`${env.issuer}/protocol/openid-connect/auth?${q}`, { redirect: "manual" });
        expect(r.status, response_type).toBe(400);
        expect(r.headers.get("location"), response_type).toBeNull();
      }
      const password = await token({ grant_type: "password", username: operator.username, password: "test-only" });
      expect(password.status).toBe(400);
      expect(password.body["error"]).toBe("unauthorized_client");
      const secret = await clientSecret(env, "n8n");
      for (const [path, error] of [["auth/device", "unauthorized_client"], ["ext/ciba/auth", "invalid_grant"]] as const) {
        const r = await fetch(`${env.issuer}/protocol/openid-connect/${path}`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: "n8n", client_secret: secret, scope: "openid", login_hint: operator.username }),
        });
        expect(r.status, path).toBeGreaterThanOrEqual(400);
        const body = (await r.json()) as Record<string, unknown>;
        expect(body["error"], path).toBe(error);
        expect(String(body["error_description"]), path).toMatch(/client.*not allowed/i);
      }
    });

    it("is the only defined client with a service account, and check names one enabled on another", async () => {
      expect(env.def.clients.filter((c) => c["serviceAccountsEnabled"] !== false).map((c) => c.clientId)).toEqual(["n8n"]);
      const { id } = await clientOf("licensing");
      await drift(() => env.kc.call("PUT", `${clients}/${id}`, { serviceAccountsEnabled: true }), "client licensing serviceAccountsEnabled is true");
    });

    it("check names another client that holds dashboard:read, and configure takes it off", async () => {
      const { id } = await clientOf("licensing");
      const scope = (await env.kc.get<{ id: string; name: string }[]>(`/realms/${env.realm}/client-scopes`)).find((s) => s.name === SCOPE)!;
      await drift(() => env.kc.call("PUT", `${clients}/${id}/optional-client-scopes/${scope.id}`), "licensing (optional)");
    });

    it("check names a realm or client role on its service account, and configure takes it off", async () => {
      const { id } = await clientOf("n8n");
      const roles = `/realms/${env.realm}/users/${(await accountOf(id)).id}/role-mappings`;
      expect(await env.kc.get(roles)).toEqual({});
      const realmRole = await env.kc.get<{ id: string; name: string }>(`/realms/${env.realm}/roles/default-roles-${env.realm}`);
      await drift(() => env.kc.call("POST", `${roles}/realm`, [realmRole]), `service account holds roles [default-roles-${env.realm}]`);
      const management = await clientOf("realm-management");
      const viewUsers = await env.kc.get<{ id: string; name: string }>(`${clients}/${management.id}/roles/view-users`);
      await drift(() => env.kc.call("POST", `${roles}/clients/${management.id}`, [viewUsers]), "service account holds roles [realm-management/view-users]");
      await drift(() => env.kc.call("POST", `${clients}/${id}/scope-mappings/clients/${management.id}`, [viewUsers]), "has roles [realm-management/view-users] in scope");
      expect(await env.kc.get(roles)).toEqual({});
    });

    it("configure creates it whole: a second run changes nothing, its secret and subject included", async () => {
      await env.kc.call("DELETE", `${clients}/${(await clientOf("n8n")).id}`);
      const state = async () => {
        const client = await clientOf("n8n");
        const account = await accountOf(client.id);
        return { client, account, roles: await env.kc.get(`/realms/${env.realm}/users/${account.id}/role-mappings`) };
      };
      await configure(env.kc, env.def);
      const first = await state();
      expect(first.client["defaultClientScopes"]).toEqual(["basic"]);
      expect(first.client["optionalClientScopes"]).toEqual([SCOPE]);
      expect(first.roles).toEqual({});
      await configure(env.kc, env.def);
      // Compared as a boolean, so a failure does not print the secret.
      expect(JSON.stringify(await state()) === JSON.stringify(first)).toBe(true);
    });
  });
});
