/**
 * The live smoke check's verdicts (`scripts/live-smoke.ts`), against a fake edge and a fake docker:
 * it passes a deployment that behaves as S14.2–S14.4 require, and fails each way one can go wrong.
 * The live run itself is the owner's, after a deploy (deploy/game-api/README.md).
 */
import { describe, expect, it } from "vitest";

import { smoke } from "../scripts/live-smoke.js";
import type { Deps, Issued, Ran } from "../scripts/live-smoke.js";

const REVISION = "0123456789abcdef0123456789abcdef01234567";
const ISSUER = "https://id.example.test/realms/members";
const A: Issued = { issuer: ISSUER, subject: "subject-a", access_token: "token-a" };
const B: Issued = { issuer: ISSUER, subject: "subject-b", access_token: "token-b" };
const OPTIONS = { edge: "https://game-api.example.test", memberA: "/stores/a.json", memberB: "/stores/b.json", project: "game-api" };

interface World {
  edgeRevision: string | null;
  serviceRevision: string;
  /** What B's foreign read answers; the right answer is 404 unknown_session. */
  foreign: (sessionId: string) => [number, Record<string, unknown>];
  /** What game-service answers when reached directly; the right answer is 401 assertion_refused. */
  direct: (token: string | undefined) => [number, Record<string, unknown>];
  members: Record<string, Issued>;
}

const healthy = (): World => ({
  edgeRevision: REVISION,
  serviceRevision: REVISION,
  foreign: () => [404, { code: "unknown_session", correlation: "c" }],
  direct: () => [401, { code: "assertion_refused", correlation: "c" }],
  members: { [OPTIONS.memberA]: A, [OPTIONS.memberB]: B },
});

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Fake {
  deps: Deps;
  dockerCalls: { args: readonly string[]; env: Readonly<Record<string, string>> | undefined }[];
}

function fake(w: World): Fake {
  const owners = new Map<string, string>();
  const dockerCalls: Fake["dockerCalls"] = [];
  const fetchFake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.endsWith("/health/deployed")) return json(w.edgeRevision ? 200 : 503, { revision: w.edgeRevision, status: w.edgeRevision ? "Healthy" : "Unhealthy" });
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    const { name, arguments: args } = JSON.parse(String(init?.body)) as { name: string; arguments: { sessionId?: string } };
    if (name === "start_game") {
      const id = `session-${owners.size + 1}`;
      owners.set(id, token);
      return json(200, { sessionId: id });
    }
    const owner = owners.get(args.sessionId ?? "");
    if (owner === token) return json(200, { sessionId: args.sessionId });
    const [status, body] = w.foreign(args.sessionId ?? "");
    return json(status, body);
  };
  const docker = async (args: readonly string[], env?: Readonly<Record<string, string>>): Promise<Ran> => {
    dockerCalls.push({ args, env });
    if (args[0] === "ps") return { code: 0, stdout: "abc123\n", stderr: "" };
    if (args[0] === "inspect") {
      return {
        code: 0,
        stdout: JSON.stringify([
          {
            Id: "abc123full",
            Image: "sha256:feedface",
            Config: { Labels: { "org.opencontainers.image.revision": w.serviceRevision, "com.docker.compose.service": "game-service" } },
            NetworkSettings: { Networks: { "game-api-data": {}, game_api_default: {} } },
          },
        ]),
        stderr: "",
      };
    }
    if (args[0] === "run") {
      const [status, body] = w.direct(env?.["SMOKE_TOKEN"]);
      return { code: 0, stdout: JSON.stringify({ status, body: JSON.stringify(body) }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected docker ${args[0]}` };
  };
  return {
    deps: {
      fetch: fetchFake as typeof fetch,
      token: async (store) => {
        const m = w.members[store];
        if (!m) throw new Error(`no member at ${store}`);
        return m;
      },
      docker,
    },
    dockerCalls,
  };
}

const failed = (r: Awaited<ReturnType<typeof smoke>>): string[] => r.checks.filter((c) => !c.ok).map((c) => c.name);

describe("live smoke check", () => {
  it("passes a deployment that behaves as S14.2–S14.4 require", async () => {
    const f = fake(healthy());
    const r = await smoke(OPTIONS, f.deps);
    expect(failed(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.edge.revision).toBe(REVISION);
    expect(r.gameService).toEqual({ container: "abc123full", image: "sha256:feedface", network: "game_api_default", revision: REVISION });
    expect(r.checks.map((c) => c.name)).toEqual([
      "edge reports a deployed revision",
      "two distinct members of one realm",
      "member A starts a game",
      "member A acts on it",
      "member A reads it back",
      "member B's get_scene on A's session is 404 unknown_session",
      "member B's choose on A's session is 404 unknown_session",
      "one running game-service container",
      "game-service container inspected",
      "game-service runs the edge's revision",
      "game-service has a network besides its database's",
      "game-service reached directly with no assertion is 401 assertion_refused",
      "game-service reached directly with member A's token and no assertion is 401 assertion_refused",
    ]);
  });

  it("keeps tokens out of the report and off docker's command line", async () => {
    const f = fake(healthy());
    const r = await smoke(OPTIONS, f.deps);
    const text = JSON.stringify(r);
    expect(text).not.toContain(A.access_token);
    expect(text).not.toContain(B.access_token);
    for (const call of f.dockerCalls) expect(call.args.join(" ")).not.toContain(A.access_token);
    const probes = f.dockerCalls.filter((c) => c.args[0] === "run");
    expect(probes.map((p) => p.env?.["SMOKE_TOKEN"])).toEqual([undefined, A.access_token]);
    for (const p of probes) expect(p.args).toEqual(expect.arrayContaining(["--network", "game_api_default", "--read-only", "--cap-drop", "ALL", "sha256:feedface"]));
  });

  it("fails when member B can read A's session", async () => {
    const r = await smoke(OPTIONS, fake({ ...healthy(), foreign: (id) => [200, { sessionId: id }] }).deps);
    expect(r.ok).toBe(false);
    expect(failed(r)).toEqual([
      "member B's get_scene on A's session is 404 unknown_session",
      "member B's choose on A's session is 404 unknown_session",
    ]);
  });

  it("fails when B is refused with some other code", async () => {
    const r = await smoke(OPTIONS, fake({ ...healthy(), foreign: () => [403, { code: "forbidden" }] }).deps);
    expect(r.ok).toBe(false);
    expect(failed(r)).toHaveLength(2);
  });

  it("fails when game-service answers a direct request", async () => {
    const r = await smoke(OPTIONS, fake({ ...healthy(), direct: (t) => (t ? [200, { scene: {} }] : [401, { code: "assertion_refused" }]) }).deps);
    expect(r.ok).toBe(false);
    expect(failed(r)).toEqual(["game-service reached directly with member A's token and no assertion is 401 assertion_refused"]);
  });

  it("fails when the edge and game-service run different commits", async () => {
    const r = await smoke(OPTIONS, fake({ ...healthy(), serviceRevision: "f".repeat(40) }).deps);
    expect(r.ok).toBe(false);
    expect(failed(r)).toEqual(["game-service runs the edge's revision"]);
  });

  it("fails when the edge reports no revision", async () => {
    const r = await smoke(OPTIONS, fake({ ...healthy(), edgeRevision: null }).deps);
    expect(r.ok).toBe(false);
    expect(failed(r)).toEqual(["edge reports a deployed revision", "game-service runs the edge's revision"]);
  });

  it("stops when both stores hold the same member", async () => {
    const w = healthy();
    const r = await smoke(OPTIONS, fake({ ...w, members: { [OPTIONS.memberA]: A, [OPTIONS.memberB]: A } }).deps);
    expect(r.ok).toBe(false);
    expect(failed(r)).toEqual(["two distinct members of one realm"]);
    expect(r.sessionId).toBeNull();
  });
});
