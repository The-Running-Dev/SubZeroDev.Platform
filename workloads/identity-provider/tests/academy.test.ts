/**
 * The academy realm against a running Keycloak (design/academy-realm-plan.md, F1 to F4): its sign-in
 * and token, the closed client boundary `check` holds it to, that nothing crosses to the other realms,
 * the invitation service's readiness, and that a second `configure` changes no secret or key.
 * Synthetic accounts only; test secrets only.
 */
import { spawnSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { KeycloakAdmin } from "../src/admin.ts";
import { InviteService, inviteServer } from "../src/invite-service.ts";
import { Journal } from "../src/journal.ts";
import { check, configure, publishedKeys } from "../src/realm.ts";
import { addressOf, clientSecret, decode, describeWalk, enrol, environment, removeMembers, takeLink, walk } from "./support/members.ts";
import type { Environment, Member } from "./support/members.ts";

const academy = environment(process.env, "academy");
const members = environment(process.env, "members");
const operators = environment(process.env, "operators");
const PREFIX = `tac-${Date.now().toString(36)}`;
const REDIRECT = "http://127.0.0.1:53682/academy/callback";
const CALLER = "c".repeat(32);

describe.skipIf(!academy)("the academy realm", () => {
  const env = academy as Environment;
  const others = [members, operators] as Environment[];
  const path = "/realms/academy";
  let account: Member;

  const find = async (clientId: string, e: Environment = env): Promise<{ id: string }> =>
    (await e.kc.get<{ id: string }[]>(`/realms/${e.realm}/clients?clientId=${clientId}`))[0]!;
  const client = async () => ({ secret: await clientSecret(env, "academy"), redirect: REDIRECT });
  const serviceUser = async () => (await env.kc.get<{ id: string }>(`${path}/clients/${(await find("invite-service")).id}/service-account-user`)).id;

  beforeAll(async () => {
    for (const e of [env, ...others]) await configure(e.kc, e.def);
    account = await enrol(env, `${PREFIX}-a`);
  });

  afterAll(async () => {
    await removeMembers(env, PREFIX);
    await removeMembers(others[0]!, PREFIX);
  });

  it("passes its check", async () => {
    expect(await check(env.kc, env.def)).toEqual([]);
  });

  it("signs an account in with a passkey: its issuer, audience, signature and subject, and no address", async () => {
    const w = await walk(env, "academy", account.username, { passkey: account.passkey, client: await client() });
    expect(w.tokens, describeWalk(w)).toBeDefined();
    const keys = await publishedKeys(env.base, env.realm);
    for (const jwt of [w.tokens!.id_token!, w.tokens!.access_token]) {
      const { header, payload } = decode(jwt);
      const jwk = keys.find((k) => k.kid === header["kid"])!;
      const [h, p, signature] = jwt.split(".");
      expect(verify("sha256", Buffer.from(`${h}.${p}`), { key: createPublicKey({ key: jwk as never, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url"))).toBe(true);
      expect(header["alg"]).toBe("ES256");
      expect(payload["iss"]).toBe(env.issuer);
      expect(payload["sub"]).toBe(account.id);
      expect(payload["azp"]).toBe("academy");
      expect(payload["email"]).toBeUndefined();
      expect(JSON.stringify(payload)).not.toContain(addressOf(account.username));
    }
    expect(decode(w.tokens!.id_token!).payload["aud"]).toBe("academy");
  });

  it.each(["email", "profile", "offline_access"])("refuses a request for the %s scope", async (scope) => {
    const w = await walk(env, "academy", account.username, { passkey: account.passkey, client: await client(), extra: { scope: `openid ${scope}` } });
    expect(w.tokens, describeWalk(w)).toBeUndefined();
    expect(w.status).toMatch(/invalid_scope/);
  });

  it("knows no member, and the members realm knows no academy account", async () => {
    const member = await enrol(others[0]!, `${PREFIX}-m`);
    const here = await walk(env, "academy", member.username, { passkey: member.passkey, client: await client() });
    expect(here.tokens, describeWalk(here)).toBeUndefined();
    const adventures = (others[0]!.def.clients.find((c) => c.clientId === "adventures")!["redirectUris"] as string[])[0]!.replace("127.0.0.1", "127.0.0.1:53682");
    const there = await walk(others[0]!, "adventures", account.username, { passkey: account.passkey, client: { secret: await clientSecret(others[0]!, "adventures"), redirect: adventures } });
    expect(there.tokens, describeWalk(there)).toBeUndefined();
  });

  it("its invitation client's secret and token are no good in the other realms", async () => {
    const secret = await clientSecret(env, "invite-service");
    const own = new KeycloakAdmin({ baseUrl: env.base, client: { realm: "academy", id: "invite-service", secret } });
    expect((await own.raw("GET", `${path}/users?max=1`)).status).toBe(200);
    for (const e of others) expect((await own.raw("GET", `/realms/${e.realm}/users?max=1`)).status).toBeGreaterThanOrEqual(401);
    const asMembers = new KeycloakAdmin({ baseUrl: env.base, client: { realm: "members", id: "invite-service", secret } });
    await expect(asMembers.raw("GET", "/realms/members/users?max=1")).rejects.toThrow(/answered 401/);
    const membersSecret = await clientSecret(others[0]!, "invite-service");
    const asAcademy = new KeycloakAdmin({ baseUrl: env.base, client: { realm: "academy", id: "invite-service", secret: membersSecret } });
    await expect(asAcademy.raw("GET", `${path}/users?max=1`)).rejects.toThrow(/answered 401/);
  });

  describe("check names every way past its closed boundary", () => {
    /** Makes a change, expects `check` to name it, and undoes it. */
    async function drift(change: () => Promise<() => Promise<unknown>>, problem: RegExp): Promise<void> {
      const undo = await change();
      try {
        expect((await check(env.kc, env.def)).join("\n")).toMatch(problem);
      } finally {
        await undo();
      }
      expect(await check(env.kc, env.def)).toEqual([]);
    }

    const mapper = { name: "drift-mapper", protocol: "openid-connect", protocolMapper: "oidc-hardcoded-claim-mapper", consentRequired: false, config: { "claim.name": "drift", "claim.value": "x", "access.token.claim": "true" } };

    const added = async (at: string, body: unknown): Promise<() => Promise<unknown>> => {
      const id = KeycloakAdmin.createdId((await env.kc.call("POST", at, body)).location);
      return () => env.kc.call("DELETE", `${at}/${id}`);
    };

    it("a mapper on the client", async () => {
      const id = (await find("academy")).id;
      await drift(() => added(`${path}/clients/${id}/protocol-mappers/models`, mapper), /client academy has mapper drift-mapper/);
    });

    it("a mapper on the basic scope", async () => {
      const basic = (await env.kc.get<{ id: string; name: string }[]>(`${path}/client-scopes`)).find((s) => s.name === "basic")!;
      await drift(() => added(`${path}/client-scopes/${basic.id}/protocol-mappers/models`, mapper), /client scope basic has mapper drift-mapper/);
    });

    it.each(["default", "optional"])("a %s scope on the client", async (kind) => {
      const id = (await find("academy")).id;
      const email = (await env.kc.get<{ id: string; name: string }[]>(`${path}/client-scopes`)).find((s) => s.name === "email")!;
      await drift(async () => {
        await env.kc.call("PUT", `${path}/clients/${id}/${kind}-client-scopes/${email.id}`);
        return () => env.kc.call("DELETE", `${path}/clients/${id}/${kind}-client-scopes/${email.id}`);
      }, new RegExp(`client academy ${kind} scopes are \\[.*email`));
    });

    /** Changes the basic scope's `sub` mapper, expects `problem`, and puts it back. */
    const alterSub = async (change: (m: Record<string, unknown> & { config: Record<string, string> }) => unknown, problem: RegExp): Promise<void> => {
      const basic = (await env.kc.get<{ id: string; name: string }[]>(`${path}/client-scopes`)).find((s) => s.name === "basic")!;
      const at = `${path}/client-scopes/${basic.id}/protocol-mappers/models`;
      const was = (await env.kc.get<(Record<string, unknown> & { id: string; name: string; config: Record<string, string> })[]>(at)).find((m) => m.name === "sub")!;
      await drift(async () => {
        await env.kc.call("PUT", `${at}/${was.id}`, change(structuredClone(was)));
        return () => env.kc.call("PUT", `${at}/${was.id}`, was);
      }, problem);
    };

    it("an altered setting of an existing mapper", async () => {
      await alterSub((m) => ({ ...m, config: { ...m.config, "access.token.claim": "false" } }), /mapper sub access\.token\.claim is "false"/);
    });

    it("a setting added to an existing mapper", async () => {
      await alterSub((m) => ({ ...m, config: { ...m.config, "lightweight.claim": "true" } }), /mapper sub has lightweight\.claim set to "true"/);
    });

    // Keycloak 26.8.1 does not keep a change to a mapper's `consentRequired`; its type it does keep.
    it("a changed property of an existing mapper", async () => {
      await alterSub((m) => ({ ...m, protocolMapper: "oidc-full-name-mapper" }), /mapper sub is oidc-full-name-mapper, not oidc-sub-mapper/);
    });

    // So a listed role cannot be widened by composing another into it: Keycloak refuses even its admin.
    it("cannot have a role composed into one of the service account's own", async () => {
      const management = (await find("realm-management")).id;
      const listed = await env.kc.get<{ id: string }>(`${path}/clients/${management}/roles/view-users`);
      const other = await env.kc.get(`${path}/clients/${(await find("account")).id}/roles/view-profile`);
      expect((await env.kc.raw("POST", `${path}/roles-by-id/${listed.id}/composites`, [other])).status).toBe(403);
    });

    it("a further role in the service client's scope", async () => {
      const at = `${path}/clients/${(await find("invite-service")).id}/scope-mappings/realm`;
      const role = await env.kc.get(`${path}/roles/offline_access`);
      await drift(async () => {
        await env.kc.call("POST", at, [role]);
        return () => env.kc.call("DELETE", at, [role]);
      }, /client invite-service also has \[offline_access\] in scope/);
    });

    it("another client", async () => {
      await drift(() => added(`${path}/clients`, { clientId: "drift-client", protocol: "openid-connect" }), /client drift-client is neither in the definition nor built in/);
    });

    it.each([
      ["oauth2.device.authorization.grant.enabled", "true", /attribute oauth2\.device|has oauth2\.device/],
      ["post.logout.redirect.uris", "https://elsewhere.example.test/", /post\.logout\.redirect\.uris/],
    ])("%s set on the client", async (name, value, problem) => {
      const id = (await find("academy")).id;
      const set = async (v: string) => {
        const rep = await env.kc.get<{ attributes: Record<string, string> }>(`${path}/clients/${id}`);
        await env.kc.call("PUT", `${path}/clients/${id}`, { ...rep, attributes: { ...rep.attributes, [name]: v } });
      };
      await drift(async () => {
        await set(value);
        return () => set(name.startsWith("post") ? "" : "false");
      }, problem);
    });

    it("another redirect", async () => {
      const id = (await find("academy")).id;
      await drift(async () => {
        const rep = await env.kc.get<{ redirectUris: string[] }>(`${path}/clients/${id}`);
        await env.kc.call("PUT", `${path}/clients/${id}`, { ...rep, redirectUris: [...rep.redirectUris, "https://elsewhere.example.test/"] });
        return () => env.kc.call("PUT", `${path}/clients/${id}`, rep);
      }, /client academy redirectUris/);
    });

    it("a realm role on the service account", async () => {
      const user = await serviceUser();
      const role = await env.kc.get<{ id: string; name: string }>(`${path}/roles/offline_access`);
      await drift(async () => {
        await env.kc.call("POST", `${path}/users/${user}/role-mappings/realm`, [role]);
        return () => env.kc.call("DELETE", `${path}/users/${user}/role-mappings/realm`, [role]);
      }, /service account also holds \[offline_access\]/);
    });

    it("a further client role on the service account", async () => {
      const user = await serviceUser();
      const account = (await find("account")).id;
      const role = await env.kc.get(`${path}/clients/${account}/roles/view-profile`);
      await drift(async () => {
        await env.kc.call("POST", `${path}/users/${user}/role-mappings/clients/${account}`, [role]);
        return () => env.kc.call("DELETE", `${path}/users/${user}/role-mappings/clients/${account}`, [role]);
      }, /service account also holds \[account\/view-profile\]/);
    });

    it("a group on the service account", async () => {
      const user = await serviceUser();
      await drift(async () => {
        const group = KeycloakAdmin.createdId((await env.kc.call("POST", `${path}/groups`, { name: "drift-group" })).location);
        await env.kc.call("PUT", `${path}/users/${user}/groups/${group}`);
        return () => env.kc.call("DELETE", `${path}/groups/${group}`);
      }, /service account is in groups \[drift-group\]/);
    });

    it("a default role that reaches realm-management", async () => {
      const management = (await find("realm-management")).id;
      const role = await env.kc.get(`${path}/clients/${management}/roles/view-users`);
      const root = (await env.kc.get<{ defaultRole: { id: string } }>(path)).defaultRole.id;
      await drift(async () => {
        await env.kc.call("POST", `${path}/roles-by-id/${root}/composites`, [role]);
        return () => env.kc.call("DELETE", `${path}/roles-by-id/${root}/composites`, [role]);
      }, /default role default-roles-academy reaches realm-management roles \[.*view-users/);
    });
  });

  describe("the invitation service", () => {
    const serve = async (secret: string): Promise<{ service: InviteService; base: string; close: () => void }> => {
      const kc = new KeycloakAdmin({ baseUrl: env.base, client: { realm: "academy", id: "invite-service", secret } });
      const service = new InviteService(kc, new Journal(mkdtempSync(join(tmpdir(), "idp-academy-"))), env.def);
      const server = inviteServer(service, CALLER);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return { service, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => void server.close() };
    };
    const probe = async (secret: string): Promise<[number, number, unknown]> => {
      const s = await serve(secret);
      try {
        const ready = await fetch(`${s.base}/readyz`);
        return [(await fetch(`${s.base}/livez`)).status, ready.status, await ready.json()];
      } finally {
        s.close();
      }
    };

    it("is ready with its own secret, and live but not ready with a wrong or placeholder one", async () => {
      expect(await probe(await clientSecret(env, "invite-service"))).toEqual([200, 200, { ready: true }]);
      for (const secret of ["pending", "wrong-secret"]) expect(await probe(secret)).toEqual([200, 503, { ready: false }]);
    });

    // `manage-users` includes viewing, so losing `view-users` alone stops nothing; `check` names it.
    it("is not ready without manage-users", async () => {
      const name = "manage-users";
      const user = await serviceUser();
      const management = (await find("realm-management")).id;
      const role = await env.kc.get(`${path}/clients/${management}/roles/${name}`);
      const at = `${path}/users/${user}/role-mappings/clients/${management}`;
      await env.kc.call("DELETE", at, [role]);
      try {
        expect(await probe(await clientSecret(env, "invite-service"))).toEqual([200, 503, { ready: false }]);
      } finally {
        await env.kc.call("POST", at, [role]);
      }
    });

    it("invites into the academy realm, with the academy's name in the email", async () => {
      const s = await serve(await clientSecret(env, "invite-service"));
      try {
        const address = `${PREFIX}-invited@identity-provider.test`;
        expect(await s.service.start(`${PREFIX}-request`, address)).toMatchObject({ state: "invited", username: `${PREFIX}-invited` });
        expect(await takeLink(address)).toContain("/realms/academy/");
        for (const e of others) expect(await e.kc.get(`/realms/${e.realm}/users?email=${encodeURIComponent(address)}`)).toEqual([]);
      } finally {
        s.close();
      }
    });
  });

  describe("configure run again", () => {
    /** Everything of a realm that a `configure` of another must not touch, and that a rerun must keep. */
    async function snapshot(e: Environment): Promise<unknown> {
      const realm = `/realms/${e.realm}`;
      const clients = await e.kc.get<{ id: string; clientId: string; publicClient: boolean }[]>(`${realm}/clients`);
      const secrets = await Promise.all(
        clients.filter((c) => !c.publicClient && e.def.clients.some((d) => d.clientId === c.clientId)).map(async (c) => [c.clientId, (await e.kc.get<{ value?: string }>(`${realm}/clients/${c.id}/client-secret`)).value]),
      );
      return { settings: await e.kc.get(realm), ids: clients.map((c) => c.id).sort(), secrets: secrets.sort(), keys: (await publishedKeys(e.base, e.realm)).map((k) => k.kid).sort() };
    }

    it("changes no secret or key, in this realm or the others", async () => {
      const before = await Promise.all([env, ...others].map(snapshot));
      await configure(env.kc, env.def);
      expect(await Promise.all([env, ...others].map(snapshot))).toEqual(before);
    });

    it("leaves the academy alone when another realm is configured", async () => {
      const before = await snapshot(env);
      for (const e of others) await configure(e.kc, e.def);
      expect(await snapshot(env)).toEqual(before);
    });

    it("completes a run that was interrupted before the clients", async () => {
      await env.kc.call("DELETE", `${path}/clients/${(await find("invite-service")).id}`);
      await configure(env.kc, env.def);
      expect(await check(env.kc, env.def)).toEqual([]);
    });
  });

  it("end-sessions skips, and says so, a realm that does not exist yet", async () => {
    await env.kc.call("DELETE", path);
    try {
      const run = spawnSync(process.execPath, ["src/cli.ts", "end-sessions"], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: { ...process.env, KC_BASE_URL: env.base },
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("realm academy does not exist; skipped");
      expect(run.stdout).toContain("realm members: every token");
    } finally {
      await configure(env.kc, env.def);
    }
  });
});
