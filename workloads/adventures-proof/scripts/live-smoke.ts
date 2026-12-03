/**
 * The live check for S12.2 (`design/g3/30-slices.md`), run by the owner against the public API after a
 * deploy of the edge or of Adventures. Through `https://adventures-api.subzerodev.com` it:
 *
 *   - records the edge's revision (`/health/deployed`, answered by the edge itself) and Adventures'
 *     revision (`/readyz`, answered by Adventures through it);
 *   - proves the edge forwards a path nobody registered, so Fastify's own route-not-found answer is
 *     what "this route does not exist in Adventures" looks like through it;
 *   - starts a guest session, as a browser does, and reads it back without a second guest;
 *   - makes a cross-origin write from the site's origin and has a foreign origin refused;
 *   - starts sign-in and has the issuer's redirect, the state cookie and a stateless callback
 *     come back as Adventures sends them;
 *   - calls every one of Adventures' API routes (`ROUTES`), each answered by Adventures itself:
 *     not a 5xx, not the edge's 429 and not Fastify's route-not-found.
 *
 * Every call acts as one throwaway guest and nothing else. Writes go to that guest's own session,
 * to ids that do not exist, or to routes that refuse a guest (admin, members, the publisher's
 * secret), so no other player's data can be touched; the guest signs out last. The guest and its
 * session stay in Adventures' database like any visitor's.
 *
 * A sign-in made before cutover still being recognised after it is the owner's to see in their own
 * browser; nothing here holds a member's session.
 *
 *   npx tsx scripts/live-smoke.ts [--api https://adventures-api.subzerodev.com]
 *       [--site https://adventures.subzerodev.com] [--provider members] [--gap-ms 1100]
 *
 * Calls are spaced by `--gap-ms`, keeping the run under the edge's default budget of 60 requests a
 * minute per client. It prints a JSON report with no cookie in it and exits 0 only if every check
 * passed.
 */
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

export const SESSION_COOKIE = "sza_session";
export const STATE_COOKIE = "sza_oauth_state";
const FOREIGN_ORIGIN = "https://foreign.example";

export interface Deps {
  fetch: typeof fetch;
  pause(ms: number): Promise<void>;
  uuid(): string;
}

export interface Options {
  api: string;
  site: string;
  provider: string;
  gapMs: number;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface Probe {
  route: string;
  called: string;
  status: number;
  answeredByAdventures: boolean;
}

export interface Report {
  ok: boolean;
  api: string;
  revisions: { edge: string | null; adventures: string | null };
  guestSessionId: string | null;
  routes: Probe[];
  /** Routes Adventures itself answered with a 5xx: its behaviour, recorded, not the edge's verdict. */
  adventuresFaults: string[];
  checks: Check[];
}

/**
 * Adventures' routes at the deployed revision, each with the call that reaches it as the guest.
 * `{session}` is the guest's own session, `{campaign}` a campaign it may start, `{missing}` an id
 * that exists nowhere. Each write is safe as the guest: its own session, a missing id, an invalid
 * body, or a route that refuses a guest outright.
 */
export interface RouteProbe {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  route: string;
  path: string;
  body?: unknown;
  /** The refusal a guest must get: a write it may not make. */
  refused?: true;
}

export const ROUTES: readonly RouteProbe[] = [
  { method: "GET", route: "/livez", path: "/livez" },
  { method: "GET", route: "/readyz", path: "/readyz" },
  { method: "GET", route: "/healthz", path: "/healthz" },
  { method: "GET", route: "/api/campaigns", path: "/api/campaigns" },
  { method: "GET", route: "/api/me", path: "/api/me" },
  { method: "GET", route: "/api/saves", path: "/api/saves" },
  { method: "DELETE", route: "/api/saves/:saveId", path: "/api/saves/{missing}", body: { expectedSavedAt: "1970-01-01T00:00:00.000Z" } },
  { method: "POST", route: "/api/saves/:saveId/load", path: "/api/saves/{missing}/load", body: {} },
  { method: "POST", route: "/api/sessions/:id/resume", path: "/api/sessions/{session}/resume", body: {} },
  { method: "GET", route: "/api/sessions/:id/scene", path: "/api/sessions/{session}/scene" },
  { method: "GET", route: "/api/sessions/:id/view", path: "/api/sessions/{session}/view" },
  { method: "GET", route: "/api/sessions/:id/strings", path: "/api/sessions/{session}/strings" },
  { method: "POST", route: "/api/sessions/:id/actions/preview", path: "/api/sessions/{session}/actions/preview", body: {} },
  { method: "POST", route: "/api/sessions/:id/actions", path: "/api/sessions/{session}/actions", body: {} },
  { method: "POST", route: "/api/sessions/:id/save", path: "/api/sessions/{session}/save", body: {} },
  { method: "POST", route: "/api/sessions/:id/branch", path: "/api/sessions/{session}/branch", body: {} },
  { method: "GET", route: "/api/sessions/:id/replay", path: "/api/sessions/{session}/replay" },
  { method: "POST", route: "/api/sessions/:id/replay/verify", path: "/api/sessions/{session}/replay/verify", body: {} },
  { method: "POST", route: "/api/sessions/:id/capture", path: "/api/sessions/{missing}/capture", body: {} },
  { method: "GET", route: "/api/captures/consent", path: "/api/captures/consent" },
  { method: "POST", route: "/api/captures/consent", path: "/api/captures/consent", body: {} },
  { method: "GET", route: "/api/captures", path: "/api/captures" },
  { method: "DELETE", route: "/api/captures", path: "/api/captures" },
  { method: "GET", route: "/api/captures/:id", path: "/api/captures/{missing}" },
  { method: "DELETE", route: "/api/captures/:id", path: "/api/captures/{missing}" },
  { method: "GET", route: "/api/badges", path: "/api/badges" },
  { method: "GET", route: "/api/progress", path: "/api/progress" },
  { method: "GET", route: "/api/ranking", path: "/api/ranking" },
  { method: "GET", route: "/api/stats", path: "/api/stats" },
  { method: "GET", route: "/api/profile/settings", path: "/api/profile/settings" },
  { method: "POST", route: "/api/profile/visibility", path: "/api/profile/visibility", body: { public: false } },
  { method: "GET", route: "/api/profile/:slug", path: "/api/profile/{missing}" },
  { method: "GET", route: "/api/content/mine", path: "/api/content/mine" },
  { method: "POST", route: "/api/content", path: "/api/content", body: {} },
  { method: "PATCH", route: "/api/content/:id", path: "/api/content/{missing}", body: {} },
  { method: "POST", route: "/api/content/:id/publish", path: "/api/content/{missing}/publish", body: {} },
  { method: "DELETE", route: "/api/content/:id", path: "/api/content/{missing}" },
  { method: "POST", route: "/api/content/refresh", path: "/api/content/refresh", body: {}, refused: true },
  { method: "GET", route: "/api/discussions", path: "/api/discussions" },
  { method: "GET", route: "/api/discussions/:id", path: "/api/discussions/{missing}" },
  { method: "POST", route: "/api/discussions", path: "/api/discussions", body: {}, refused: true },
  { method: "POST", route: "/api/offline/download/:campaignId", path: "/api/offline/download/{missing}", body: {} },
  { method: "POST", route: "/api/offline/sync", path: "/api/offline/sync", body: {} },
  { method: "GET", route: "/api/offline/archive", path: "/api/offline/archive" },
  { method: "POST", route: "/api/transfer/create", path: "/api/transfer/create", body: {} },
  { method: "POST", route: "/api/transfer/redeem", path: "/api/transfer/redeem", body: {} },
  { method: "GET", route: "/api/admin/content/status", path: "/api/admin/content/status", refused: true },
  { method: "POST", route: "/api/admin/content/refresh", path: "/api/admin/content/refresh", body: {}, refused: true },
  { method: "POST", route: "/api/admin/content/sources", path: "/api/admin/content/sources", body: {}, refused: true },
  { method: "DELETE", route: "/api/admin/content/sources/:id", path: "/api/admin/content/sources/{missing}", refused: true },
  { method: "GET", route: "/api/admin/content/submissions", path: "/api/admin/content/submissions", refused: true },
  { method: "POST", route: "/api/admin/content/submissions/:id/approve", path: "/api/admin/content/submissions/{missing}/approve", body: {}, refused: true },
  { method: "POST", route: "/api/admin/content/submissions/:id/reject", path: "/api/admin/content/submissions/{missing}/reject", body: {}, refused: true },
  { method: "POST", route: "/api/admin/players/role", path: "/api/admin/players/role", body: {}, refused: true },
  { method: "GET", route: "/api/admin/captures", path: "/api/admin/captures", refused: true },
  { method: "POST", route: "/api/admin/captures", path: "/api/admin/captures", body: {}, refused: true },
];

/** Routes the dedicated checks reach, so `ROUTES` and these together are all 60. */
export const CHECKED_ROUTES = [
  "POST /api/sessions",
  "GET /api/auth/:provider/start",
  "GET /api/auth/:provider/callback",
  "POST /api/auth/logout",
] as const;

interface Answer {
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
}

const parse = (text: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: Array.isArray(v) ? `[${v.length}]` : v };
  } catch {
    return { text: text.slice(0, 200) };
  }
};

/** Fastify's answer for a path no route matches, as it comes back through the edge. */
export const isRouteNotFound = (a: { status: number; body: Record<string, unknown> }): boolean =>
  a.status === 404 && typeof a.body["message"] === "string" && /^Route [A-Z]+:\S+ not found$/.test(a.body["message"]);

/** Adventures' own refusal, `{error:{operation,code}}`. */
export const isAdventuresError = (body: Record<string, unknown>): boolean => {
  const e = body["error"];
  return !!e && typeof e === "object" && typeof (e as Record<string, unknown>)["operation"] === "string" && typeof (e as Record<string, unknown>)["code"] === "string";
};

/** The edge's own answer, `{code,correlation}` (game-edge `Endpoints.WriteEdgeErrorAsync`). */
export const isEdgeError = (body: Record<string, unknown>): boolean =>
  typeof body["code"] === "string" && typeof body["correlation"] === "string" && body["error"] === undefined;

/**
 * Adventures answered: not the edge's own error, not the edge's budget, not a missing route, and a
 * 5xx only when Adventures itself sent it. Which route Adventures answers with a 5xx is its own
 * behaviour, reported but not the edge's to pass or fail.
 */
export const answeredByAdventures = (a: { status: number; body: Record<string, unknown> }): boolean =>
  a.status !== 429 && !isRouteNotFound(a) && !isEdgeError(a.body) && (a.status < 500 || isAdventuresError(a.body));

/** An Adventures refusal, `{error:{operation,code}}`, as the report shows it. Never a whole body. */
const refusal = (a: Answer): string => {
  const e = a.body["error"];
  if (e && typeof e === "object") {
    const { operation, code } = e as Record<string, unknown>;
    return `${a.status} ${String(operation)}/${String(code)}`;
  }
  return `${a.status}`;
};

const errorCode = (a: Answer): string | null => {
  const e = a.body["error"];
  return e && typeof e === "object" && typeof (e as Record<string, unknown>)["code"] === "string" ? ((e as Record<string, unknown>)["code"] as string) : null;
};

interface SetCookie {
  name: string;
  value: string;
  attributes: string[];
}

const readSetCookies = (headers: Headers): SetCookie[] =>
  headers.getSetCookie().map((line) => {
    const [pair = "", ...attributes] = line.split(";").map((s) => s.trim());
    const at = pair.indexOf("=");
    return { name: pair.slice(0, at), value: pair.slice(at + 1), attributes: attributes.map((a) => a.toLowerCase()) };
  });

const expired = (c: SetCookie): boolean =>
  c.value === "" ||
  c.attributes.includes("max-age=0") ||
  c.attributes.some((a) => a.startsWith("expires=") && Date.parse(a.slice("expires=".length)) <= Date.now());

export async function smoke(o: Options, d: Deps): Promise<Report> {
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail: string): boolean => {
    checks.push({ name, ok, detail });
    return ok;
  };
  const report: Report = { ok: false, api: o.api, revisions: { edge: null, adventures: null }, guestSessionId: null, routes: [], adventuresFaults: [], checks };
  const finish = (): Report => ({ ...report, ok: checks.length > 0 && checks.every((c) => c.ok) });

  const jar = new Map<string, string>();
  let calls = 0;
  const call = async (
    method: string,
    path: string,
    opts: { body?: unknown; origin?: string | null; cookies?: boolean; headers?: Record<string, string> } = {},
  ): Promise<Answer> => {
    if (calls++ > 0) await d.pause(o.gapMs);
    const headers: Record<string, string> = { accept: "application/json", ...opts.headers };
    const origin = opts.origin === undefined ? (method === "GET" || method === "HEAD" ? null : o.site) : opts.origin;
    if (origin) headers["origin"] = origin;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.cookies !== false && jar.size > 0) headers["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const r = await d.fetch(`${o.api}${path}`, {
      method,
      headers,
      redirect: "manual",
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    if (opts.cookies !== false) {
      for (const c of readSetCookies(r.headers)) {
        if (expired(c)) jar.delete(c.name);
        else jar.set(c.name, c.value);
      }
    }
    return { status: r.status, headers: r.headers, body: parse(await r.text()) };
  };

  // Two revisions on one host: the edge answers /health/deployed itself; /readyz is Adventures'.
  const deployed = await call("GET", "/health/deployed", { cookies: false });
  report.revisions.edge = typeof deployed.body["revision"] === "string" ? deployed.body["revision"] : null;
  check("the edge reports its deployed revision", deployed.status === 200 && report.revisions.edge !== null, `${deployed.status} ${report.revisions.edge}`);
  const ready = await call("GET", "/readyz", { cookies: false });
  report.revisions.adventures = typeof ready.body["revision"] === "string" ? ready.body["revision"] : null;
  check(
    "Adventures reports its revision through the edge",
    ready.status === 200 && report.revisions.adventures !== null && report.revisions.adventures !== report.revisions.edge,
    `${ready.status} ${report.revisions.adventures}`,
  );

  // The control: what a route Adventures does not have looks like through the edge.
  const nowhere = `/api/s12-smoke-${d.uuid()}`;
  const unknown = await call("GET", nowhere, { cookies: false });
  check("a path Adventures has no route for comes back as Fastify's route-not-found", isRouteNotFound(unknown), `${unknown.status} ${JSON.stringify(unknown.body)}`);

  // A guest session, as the site starts one.
  const campaigns = await call("GET", "/api/campaigns", { cookies: false });
  const list = Array.isArray((campaigns.body as { campaigns?: unknown })["campaigns"]) ? ((campaigns.body as { campaigns: unknown[] })["campaigns"]) : [];
  const campaign = list.find(
    (c): c is { campaignId: string } =>
      !!c && typeof c === "object" && typeof (c as { campaignId?: unknown }).campaignId === "string" && (c as { available?: unknown }).available !== false,
  );
  if (!check("the campaigns list has one a guest can start", campaigns.status === 200 && campaign !== undefined, `${campaigns.status}, ${list.length} campaigns`)) return finish();
  const started = await call("POST", "/api/sessions", { body: { campaignId: campaign!.campaignId } });
  const sessionId = typeof started.body["sessionId"] === "string" ? started.body["sessionId"] : null;
  report.guestSessionId = sessionId;
  report.routes.push({ route: "POST /api/sessions", called: "POST /api/sessions", status: started.status, answeredByAdventures: answeredByAdventures(started) });
  const minted = jar.get(SESSION_COOKIE);
  if (!check("a guest starts a session and is given a session cookie", started.status === 200 && sessionId !== null && minted !== undefined, refusal(started)) || sessionId === null) {
    return finish();
  }
  const me = await call("GET", "/api/me");
  check(
    "the guest is recognised on its next call, without a second guest",
    me.status === 200 && me.body["kind"] === "guest" && jar.get(SESSION_COOKIE) === minted,
    `${me.status} kind ${String(me.body["kind"])}, cookie ${jar.get(SESSION_COOKIE) === minted ? "kept" : "changed"}`,
  );
  const scene = await call("GET", `/api/sessions/${sessionId}/scene`);
  check("the guest reads its session back", scene.status === 200, refusal(scene));

  // A cross-origin write, as the site makes one, and one from anywhere else.
  const preflight = await call("OPTIONS", "/api/sessions", {
    origin: o.site,
    cookies: false,
    headers: { "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
  });
  check(
    "a preflight from the site is allowed with credentials",
    preflight.status < 300 && preflight.headers.get("access-control-allow-origin") === o.site && preflight.headers.get("access-control-allow-credentials") === "true",
    `${preflight.status} allow-origin ${preflight.headers.get("access-control-allow-origin")}, credentials ${preflight.headers.get("access-control-allow-credentials")}`,
  );
  const allowed = await call("POST", `/api/sessions/${sessionId}/save`, { body: {}, origin: o.site });
  check(
    "a write from the site's origin is accepted, and answered to that origin",
    allowed.status === 200 && allowed.headers.get("access-control-allow-origin") === o.site,
    `${refusal(allowed)}, allow-origin ${allowed.headers.get("access-control-allow-origin")}`,
  );
  const foreign = await call("POST", `/api/sessions/${sessionId}/save`, { body: {}, origin: FOREIGN_ORIGIN });
  check("a write from a foreign origin is refused origin_check/forbidden_origin", foreign.status === 403 && errorCode(foreign) === "forbidden_origin", refusal(foreign));

  // Sign-in: Adventures sends the browser to its issuer and keeps the state in a cookie.
  const start = await call("GET", `/api/auth/${o.provider}/start`);
  const location = start.headers.get("location");
  const to = location ? new URL(location, o.api) : null;
  const callback = `${o.api}/api/auth/${o.provider}/callback`;
  check(
    `sign-in through ${o.provider} redirects to its issuer, back to this host`,
    start.status === 302 &&
      to !== null &&
      to.origin !== new URL(o.api).origin &&
      to.origin !== new URL(o.site).origin &&
      to.searchParams.get("redirect_uri") === callback &&
      to.searchParams.get("response_type") === "code" &&
      !!to.searchParams.get("state"),
    `${start.status} ${to ? `${to.origin}${to.pathname}` : "no location"}, redirect_uri ${to?.searchParams.get("redirect_uri") ?? "none"}`,
  );
  report.routes.push({ route: "GET /api/auth/:provider/start", called: `GET /api/auth/${o.provider}/start`, status: start.status, answeredByAdventures: answeredByAdventures(start) });
  const state = readSetCookies(start.headers).find((c) => c.name === STATE_COOKIE);
  check(
    "sign-in keeps its state in an HttpOnly, SameSite=Lax, Secure cookie",
    state !== undefined && state.attributes.includes("httponly") && state.attributes.includes("samesite=lax") && state.attributes.includes("secure"),
    state ? state.attributes.filter((a) => !a.startsWith("expires=")).join("; ") : "no state cookie",
  );
  const stateless = await call("GET", `/api/auth/${o.provider}/callback`, { cookies: false });
  report.routes.push({ route: "GET /api/auth/:provider/callback", called: `GET /api/auth/${o.provider}/callback`, status: stateless.status, answeredByAdventures: answeredByAdventures(stateless) });
  const back = stateless.headers.get("location");
  check(
    "a callback with no code or state goes back to the site with invalid_oauth_state",
    stateless.status === 302 && !!back && back.startsWith(o.site) && back.includes("invalid_oauth_state"),
    `${stateless.status} ${back ?? "no location"}`,
  );

  // Every other route, as the guest.
  const missing = d.uuid();
  for (const r of ROUTES) {
    const path = r.path.replaceAll("{session}", sessionId).replaceAll("{missing}", missing).replaceAll("{campaign}", campaign!.campaignId);
    const a = await call(r.method, path, r.body === undefined ? {} : { body: r.body });
    const answered = answeredByAdventures(a);
    report.routes.push({ route: `${r.method} ${r.route}`, called: `${r.method} ${path.replace(missing, "{missing}")}`, status: a.status, answeredByAdventures: answered });
    if (!answered) check(`${r.method} ${r.route} is answered by Adventures`, false, `${a.status} ${JSON.stringify(a.body).slice(0, 200)}`);
    if (r.refused && a.status < 400) check(`${r.method} ${r.route} refuses a guest`, false, refusal(a));
  }
  // The guest signs out last.
  const out = await call("POST", "/api/auth/logout", { body: {} });
  check("the guest signs out", answeredByAdventures(out) && out.status < 400, refusal(out));
  report.routes.push({ route: "POST /api/auth/logout", called: "POST /api/auth/logout", status: out.status, answeredByAdventures: answeredByAdventures(out) });
  for (const p of report.routes) if (p.status >= 500 && p.answeredByAdventures) report.adventuresFaults.push(`${p.called} ${p.status}`);

  const all = ROUTES.length + CHECKED_ROUTES.length;
  const reached = new Set(report.routes.filter((p) => p.answeredByAdventures).map((p) => p.route)).size;
  check(`all ${all} of Adventures' routes are answered by Adventures`, reached === all, `${reached} of ${all}`);

  return finish();
}

// ---------------------------------------------------------------- running it

export const liveDeps: Deps = {
  fetch,
  pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  uuid: randomUUID,
};

const USAGE = "usage: npx tsx scripts/live-smoke.ts [--api URL] [--site URL] [--provider NAME] [--gap-ms N]";

async function main(args: readonly string[]): Promise<number> {
  const value = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    const v = at >= 0 ? args[at + 1] : undefined;
    return v && !v.startsWith("--") ? v : undefined;
  };
  const gap = Number(value("--gap-ms") ?? "1100");
  if (!Number.isFinite(gap) || gap < 0) throw new Error(USAGE);
  const report = await smoke(
    {
      api: (value("--api") ?? "https://adventures-api.subzerodev.com").replace(/\/+$/, ""),
      site: (value("--site") ?? "https://adventures.subzerodev.com").replace(/\/+$/, ""),
      provider: value("--provider") ?? "members",
      gapMs: gap,
    },
    liveDeps,
  );
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
