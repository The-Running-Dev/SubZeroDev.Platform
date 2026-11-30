/**
 * `end-sessions` (R1, decided 2026-11-30): after a dump is restored, every session and refresh token
 * the dump brought back is ended, offline ones included, and the member signs in again with the
 * passkey they still hold. Synthetic members only; test secrets only.
 */
import { afterAll, describe, expect, it } from "vitest";

import { endSessions } from "../src/sessions.ts";
import { decode, describeWalk, enrol, environment, removeMembers, walk } from "./support/members.ts";
import type { Environment } from "./support/members.ts";

const e = environment();
const PREFIX = `t5s-${Date.now().toString(36)}`;

const refresh = async (env: Environment, token: string): Promise<number> =>
  (
    await fetch(`${env.issuer}/protocol/openid-connect/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: "game-cli" }),
    })
  ).status;

describe.skipIf(!e)("ending every session after a restore", () => {
  const env = e as Environment;

  afterAll(async () => {
    await removeMembers(env, PREFIX);
  });

  it("refuses every refresh token issued before it, online and offline, and the member signs in again", async () => {
    const member = await enrol(env, `${PREFIX}-m`);
    const online = await walk(env, "game-cli", member.username, { passkey: member.passkey });
    const offline = await walk(env, "game-cli", member.username, { passkey: member.passkey, extra: { scope: "openid offline_access" } });
    expect(online.tokens?.refresh_token, describeWalk(online)).toBeDefined();
    expect(decode(offline.tokens!.refresh_token!).payload["typ"]).toBe("Offline");
    // A token issued in the same second as notBefore is still accepted, so the clock moves on first.
    await new Promise((r) => setTimeout(r, 1100));

    const ended = await endSessions(env.kc, env.realm);
    expect(ended.realm).toBe(env.realm);
    expect(ended.notBefore).toBeGreaterThan(decode(offline.tokens!.refresh_token!).payload["iat"] as number);
    expect(ended.remaining.active).toBe(0);

    expect(await refresh(env, online.tokens!.refresh_token!)).toBe(400);
    expect(await refresh(env, offline.tokens!.refresh_token!)).toBe(400);

    await new Promise((r) => setTimeout(r, 1100));
    const again = await walk(env, "game-cli", member.username, { passkey: member.passkey });
    expect(again.tokens, describeWalk(again)).toBeDefined();
    expect(await refresh(env, again.tokens!.refresh_token!)).toBe(200);
  });
});
