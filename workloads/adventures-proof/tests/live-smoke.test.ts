/**
 * The S12.2 live check's verdicts (`scripts/live-smoke.ts`), against a fake public API: it passes a
 * deployment where the edge carries everything to Adventures, and fails each way that can go wrong.
 * The live run itself is the owner's (deploy/adventures-edge/README.md).
 */
import { describe, expect, it } from "vitest";

import { CHECKED_ROUTES, ROUTES, SESSION_COOKIE, STATE_COOKIE, smoke } from "../scripts/live-smoke.js";
import type { Deps, Options } from "../scripts/live-smoke.js";

const OPTIONS: Options = { api: "https://api.example.test", site: "https://site.example.test", provider: "supabase", gapMs: 1100 };
const ISSUER = "https://issuer.example.test/auth/v1/oauth/authorize";
const EDGE_REVISION = "e".repeat(40);
const ADVENTURES_REVISION = "a".repeat(40);
const GUEST = "guest-token-must-not-be-reported";

interface World {
  /** The edge's answer for a path, before Adventures sees it; null forwards it. */
  edge: (method: string, path: string) => Response | null;
  /** Adventures' route table, by `METHOD /route`; a route not here answers route-not-found. */
  routes: Set<string>;
  stateCookie: string;
  foreignAllowed: boolean;
  remintOnMe: boolean;
  /** Overrides Adventures' answer for one route. */
  override: (route: string) => Response | null;
}

const ALL_ROUTES = [...ROUTES.map((r) => `${r.method} ${r.route}`), ...CHECKED_ROUTES];

const healthy = (): World => ({
  edge: () => null,
  routes: new Set(ALL_ROUTES),
  stateCookie: `${STATE_COOKIE}=s; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax`,
  foreignAllowed: false,
  remintOnMe: false,
  override: () => null,
});

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const notFound = (method: string, path: string): Response => json(404, { message: `Route ${method}:${path} not found`, error: "Not Found", statusCode: 404 });
const pattern = (route: string): RegExp => new RegExp(`^${route.replace(/:[A-Za-z]+/g, "[^/]+")}$`);

function fake(w: World): { deps: Deps; calls: { method: string; path: string; cookie: string | null }[]; pauses: number[] } {
  const calls: { method: string; path: string; cookie: string | null }[] = [];
  const pauses: number[] = [];
  const fetchFake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({ method, path: url.pathname, cookie: headers.get("cookie") });
    const intercepted = w.edge(method, url.pathname);
    if (intercepted) return intercepted;
    if (url.pathname === "/health/deployed") return json(200, { revision: EDGE_REVISION, status: "Healthy" });

    const origin = headers.get("origin");
    const cors: Record<string, string> = origin === OPTIONS.site ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true" } : {};
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (method !== "GET" && origin && origin !== OPTIONS.site && !w.foreignAllowed) {
      return json(403, { error: { operation: "origin_check", code: "forbidden_origin" } });
    }
    const route = ALL_ROUTES.find((r) => {
      const [m, p] = r.split(" ") as [string, string];
      return m === method && pattern(p).test(url.pathname) && w.routes.has(r);
    });
    if (!route) return notFound(method, url.pathname);
    const overridden = w.override(route);
    if (overridden) return overridden;
    const signedIn = (headers.get("cookie") ?? "").includes(`${SESSION_COOKIE}=${GUEST}`);
    switch (route) {
      case "GET /readyz":
        return json(200, { ok: true, revision: ADVENTURES_REVISION });
      case "GET /api/campaigns":
        return json(200, { campaigns: [{ campaignId: "closed", available: false }, { campaignId: "open" }] });
      case "POST /api/sessions":
        return json(200, { sessionId: "session-1" }, { ...cors, "set-cookie": `${SESSION_COOKIE}=${GUEST}; Path=/; HttpOnly; Secure; SameSite=Lax` });
      case "GET /api/me":
        return json(200, { kind: signedIn ? "guest" : "none" }, w.remintOnMe ? { "set-cookie": `${SESSION_COOKIE}=another; Path=/` } : {});
      case "GET /api/auth/:provider/start":
        return new Response(null, {
          status: 302,
          headers: {
            location: `${ISSUER}?redirect_uri=${encodeURIComponent(`${OPTIONS.api}/api/auth/supabase/callback`)}&response_type=code&state=s`,
            "set-cookie": w.stateCookie,
          },
        });
      case "GET /api/auth/:provider/callback":
        return new Response(null, { status: 302, headers: { location: `${OPTIONS.site}/?auth_error=invalid_oauth_state` } });
      case "POST /api/auth/logout":
        return json(200, { ok: true }, { "set-cookie": `${SESSION_COOKIE}=; Max-Age=0; Path=/` });
    }
    if (route.includes("/admin/") || route === "POST /api/discussions") return json(403, { error: { operation: "admin", code: "forbidden" } });
    if (route === "POST /api/content/refresh") return json(401, { error: { operation: "content_refresh", code: "unauthorized" } });
    if (url.pathname.includes("00000000-0000-4000-8000-000000000000")) return json(404, { error: { operation: "x", code: "not_found" } });
    return json(200, { ok: true }, cors);
  };
  return {
    deps: { fetch: fetchFake as typeof fetch, pause: async (ms) => void pauses.push(ms), uuid: () => "00000000-0000-4000-8000-000000000000" },
    calls,
    pauses,
  };
}

const failed = (report: Awaited<ReturnType<typeof smoke>>): string[] => report.checks.filter((c) => !c.ok).map((c) => c.name);

describe("S12.2 live smoke", () => {
  it("covers each of Adventures' 60 routes once, between the route probes and the dedicated checks", () => {
    expect(new Set(ALL_ROUTES).size).toBe(ALL_ROUTES.length);
    expect(ALL_ROUTES).toHaveLength(60);
  });

  it("passes a deployment where the edge carries every route to Adventures", async () => {
    const { deps, calls, pauses } = fake(healthy());
    const report = await smoke(OPTIONS, deps);
    expect(failed(report)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.revisions).toEqual({ edge: EDGE_REVISION, adventures: ADVENTURES_REVISION });
    expect(report.guestSessionId).toBe("session-1");
    expect(new Set(report.routes.map((r) => r.route))).toEqual(new Set(ALL_ROUTES));
    expect(JSON.stringify(report)).not.toContain(GUEST);
    // One guest throughout, and the edge's budget respected between every call.
    expect(calls.filter((c) => c.path === "/api/sessions" && c.method === "POST")).toHaveLength(1);
    expect(pauses).toHaveLength(calls.length - 1);
    expect(pauses.every((ms) => ms === OPTIONS.gapMs)).toBe(true);
    expect(calls.at(-1)?.path).toBe("/api/auth/logout");
  });

  it("fails when the edge cannot reach Adventures for a route", async () => {
    const w = healthy();
    w.edge = (method, path) => (method === "GET" && path === "/api/ranking" ? json(502, { status: "Unhealthy" }) : null);
    const report = await smoke(OPTIONS, fake(w).deps);
    expect(report.ok).toBe(false);
    expect(failed(report)).toContain("GET /api/ranking is answered by Adventures");
  });

  it("fails when the edge spends its budget before Adventures answers", async () => {
    const w = healthy();
    w.edge = (_, path) => (path === "/api/stats" ? json(429, {}, { "retry-after": "60" }) : null);
    expect(failed(await smoke(OPTIONS, fake(w).deps))).toContain("GET /api/stats is answered by Adventures");
  });

  it("fails when the edge cannot reach Adventures and answers for it", async () => {
    const w = healthy();
    w.edge = (_, path) => (path === "/api/progress" ? json(503, { code: "workload_unreachable", correlation: "c" }) : null);
    expect(failed(await smoke(OPTIONS, fake(w).deps))).toContain("GET /api/progress is answered by Adventures");
  });

  it("records, without failing, a route Adventures itself answers with a 5xx", async () => {
    const w = healthy();
    w.override = (route) => (route === "POST /api/content/refresh" ? json(503, { error: { operation: "content_refresh", code: "not_configured" } }) : null);
    const report = await smoke(OPTIONS, fake(w).deps);
    expect(failed(report)).toEqual([]);
    expect(report.adventuresFaults).toEqual(["POST /api/content/refresh 503"]);
  });

  it("fails when a route comes back as route-not-found", async () => {
    const w = healthy();
    w.routes.delete("GET /api/badges");
    expect(failed(await smoke(OPTIONS, fake(w).deps))).toContain("GET /api/badges is answered by Adventures");
  });

  it("fails when a guest is let through a refused write", async () => {
    const w = healthy();
    w.override = (route) => (route === "POST /api/admin/players/role" ? json(200, { ok: true }) : null);
    expect(failed(await smoke(OPTIONS, fake(w).deps))).toContain("POST /api/admin/players/role refuses a guest");
  });

  it("fails when the edge answers a path Adventures does not have", async () => {
    const w = healthy();
    w.edge = (_, path) => (path.startsWith("/api/s12-smoke-") ? json(404, {}) : null);
    expect(failed(await smoke(OPTIONS, fake(w).deps))).toContain("a path Adventures has no route for comes back as Fastify's route-not-found");
  });

  it("fails when a foreign origin's write is accepted", async () => {
    const w = healthy();
    w.foreignAllowed = true;
    expect(failed(await smoke(OPTIONS, fake(w).deps))).toContain("a write from a foreign origin is refused origin_check/forbidden_origin");
  });

  it("fails when the guest is minted again on its next call", async () => {
    const w = healthy();
    w.remintOnMe = true;
    expect(failed(await smoke(OPTIONS, fake(w).deps))).toContain("the guest is recognised on its next call, without a second guest");
  });

  it("fails when the sign-in state cookie is readable by scripts", async () => {
    const w = healthy();
    w.stateCookie = `${STATE_COOKIE}=s; Max-Age=600; Path=/; Secure; SameSite=Lax`;
    expect(failed(await smoke(OPTIONS, fake(w).deps))).toContain("sign-in keeps its state in an HttpOnly, SameSite=Lax, Secure cookie");
  });

  it("fails when both revisions are the edge's", async () => {
    const w = healthy();
    w.override = (route) => (route === "GET /readyz" ? json(200, { ok: true, revision: EDGE_REVISION }) : null);
    expect(failed(await smoke(OPTIONS, fake(w).deps))).toContain("Adventures reports its revision through the edge");
  });
});
