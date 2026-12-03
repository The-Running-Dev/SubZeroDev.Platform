/**
 * The live check for S14.2–S14.4 (`design/g3/30-slices.md`), run by the owner after a deploy of
 * game-api. Two synthetic members, each a software passkey kept by
 * `workloads/identity-provider/tests/support/smoke-member.ts`, sign in through game-cli; then:
 *
 *   S14.2  the edge's /health/deployed revision equals the revision label of the game-service
 *          container it fronts, so both run one commit
 *   S14.3  member A starts a game, acts on it and reads it back through the edge; member B is
 *          refused A's session with 404 unknown_session, exactly as for an id that never existed
 *   S14.4  game-service, reached directly on its own network, refuses a request with no assertion
 *          and a request carrying A's member token with 401 assertion_refused
 *
 *   npx tsx scripts/live-smoke.ts --member-a FILE --member-b FILE
 *       [--edge https://game-api.subzerodev.com] [--docker-host ssh://user@host] [--project game-api]
 *
 * S14.4 runs a throwaway container from game-service's own image on the network game-service
 * listens on, read-only and with no capabilities, through `docker` (against `--docker-host` when
 * given). The member token reaches that container through the environment, never a command line.
 *
 * It prints a JSON report with no token in it and exits 0 only if every check passed. The session it
 * starts stays in game-service under member A, like any member's game.
 */
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { WORLD_GRAPH_MVP_CAMPAIGN_ID } from "@the-running-dev/game-engine";

const SMOKE_MEMBER = fileURLToPath(new URL("../../identity-provider/tests/support/smoke-member.ts", import.meta.url));
const CALL_TOOL = "/mcp/call-tool";
const REVISION_LABEL = "org.opencontainers.image.revision";
/** game-service's network to Postgres. The other one it joins is where the edge reaches it. */
const DATA_NETWORK = "game-api-data";
const SERVICE_PORT = 8080;

export interface Issued {
  issuer: string;
  subject: string;
  access_token: string;
}

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Deps {
  fetch: typeof fetch;
  /** A member access token, from a smoke member's store. */
  token(store: string): Promise<Issued>;
  /** Runs `docker` with these arguments; `env` is added to its environment. */
  docker(args: readonly string[], env?: Readonly<Record<string, string>>): Promise<Ran>;
}

export interface Options {
  edge: string;
  memberA: string;
  memberB: string;
  project: string;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface Report {
  ok: boolean;
  edge: { url: string; revision: string | null };
  gameService: { container: string | null; image: string | null; network: string | null; revision: string | null };
  members: { a: string | null; b: string | null };
  sessionId: string | null;
  checks: Check[];
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

const parse = (text: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return { text: text.slice(0, 200) };
  }
};

/** An answer as the report shows it: enough of the body to see what came back, not a whole scene. */
const shown = (a: Answer): string => {
  const body = JSON.stringify(a.body);
  return `${a.status} ${body.length > 300 ? `${body.slice(0, 300)}…` : body}`;
};

/** The probe the throwaway container runs: one tool call to game-service, answered as JSON. */
const PROBE = `
const token = process.env.SMOKE_TOKEN;
const r = await fetch(process.env.SMOKE_URL, {
  method: "POST",
  headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
  body: JSON.stringify({ name: "get_scene", arguments: { sessionId: process.env.SMOKE_SESSION } }),
});
process.stdout.write(JSON.stringify({ status: r.status, body: await r.text() }));
`;

export async function smoke(o: Options, d: Deps): Promise<Report> {
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail: string): boolean => {
    checks.push({ name, ok, detail });
    return ok;
  };
  const report: Report = {
    ok: false,
    edge: { url: o.edge, revision: null },
    gameService: { container: null, image: null, network: null, revision: null },
    members: { a: null, b: null },
    sessionId: null,
    checks,
  };
  const finish = (): Report => ({ ...report, ok: checks.length > 0 && checks.every((c) => c.ok) });

  const callTool = async (name: string, args: unknown, token: string): Promise<Answer> => {
    const r = await d.fetch(`${o.edge}${CALL_TOOL}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ name, arguments: args }),
    });
    return { status: r.status, body: parse(await r.text()) };
  };

  // S14.2, the edge's half.
  const deployed = await d.fetch(`${o.edge}/health/deployed`);
  const health = parse(await deployed.text());
  const revision = typeof health["revision"] === "string" ? health["revision"] : null;
  report.edge.revision = revision;
  check("edge reports a deployed revision", deployed.status === 200 && revision !== null, `${deployed.status} ${JSON.stringify(health)}`);

  // Two members of one realm.
  const a = await d.token(o.memberA);
  const b = await d.token(o.memberB);
  report.members = { a: a.subject, b: b.subject };
  if (!check("two distinct members of one realm", a.issuer === b.issuer && a.subject !== b.subject, `a ${a.issuer} ${a.subject}; b ${b.issuer} ${b.subject}`)) {
    return finish();
  }

  // S14.3: A plays.
  const started = await callTool("start_game", { campaignId: WORLD_GRAPH_MVP_CAMPAIGN_ID }, a.access_token);
  const sessionId = typeof started.body["sessionId"] === "string" ? started.body["sessionId"] : null;
  report.sessionId = sessionId;
  if (!check("member A starts a game", started.status === 200 && sessionId !== null, shown(started)) || sessionId === null) {
    return finish();
  }
  const acted = await callTool("choose", { sessionId, actionId: "advance_ticks", params: { ticks: 1 } }, a.access_token);
  check("member A acts on it", acted.status === 200, shown(acted));
  const read = await callTool("get_scene", { sessionId }, a.access_token);
  check("member A reads it back", read.status === 200, shown(read));

  // S14.3: B is refused A's session, as if it did not exist.
  for (const [name, args] of [
    ["get_scene", { sessionId }],
    ["choose", { sessionId, actionId: "advance_ticks", params: { ticks: 1 } }],
  ] as const) {
    const foreign = await callTool(name, args, b.access_token);
    check(`member B's ${name} on A's session is 404 unknown_session`, foreign.status === 404 && foreign.body["code"] === "unknown_session", shown(foreign));
  }

  // S14.2, game-service's half, and where S14.4 reaches it.
  const listed = await d.docker([
    "ps",
    "--filter", `label=com.docker.compose.project=${o.project}`,
    "--filter", "label=com.docker.compose.service=game-service",
    "--format", "{{.ID}}",
  ]);
  const ids = listed.stdout.split(/\s+/).filter(Boolean);
  if (!check("one running game-service container", listed.code === 0 && ids.length === 1, listed.code === 0 ? `${ids.length} found` : listed.stderr.trim())) {
    return finish();
  }
  const inspected = await d.docker(["inspect", ids[0]!]);
  const container = (JSON.parse(inspected.code === 0 ? inspected.stdout : "[]") as Inspected[])[0];
  if (!check("game-service container inspected", container !== undefined, inspected.stderr.trim())) return finish();
  const labelled = container!.Config?.Labels?.[REVISION_LABEL] ?? null;
  const network = Object.keys(container!.NetworkSettings?.Networks ?? {}).find((n) => n !== DATA_NETWORK) ?? null;
  report.gameService = { container: container!.Id ?? null, image: container!.Image ?? null, network, revision: labelled };
  check("game-service runs the edge's revision", revision !== null && labelled === revision, `edge ${revision}; game-service ${labelled}`);

  // S14.4: nothing but the edge gets in.
  if (!check("game-service has a network besides its database's", network !== null && report.gameService.image !== null, JSON.stringify(Object.keys(container!.NetworkSettings?.Networks ?? {})))) {
    return finish();
  }
  for (const [label, token] of [["no assertion", undefined], ["member A's token and no assertion", a.access_token]] as const) {
    const env: Record<string, string> = { SMOKE_URL: `http://game-service:${SERVICE_PORT}${CALL_TOOL}`, SMOKE_SESSION: sessionId };
    if (token) env["SMOKE_TOKEN"] = token;
    const ran = await d.docker(
      [
        "run", "--rm", "--network", network!, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
        ...Object.keys(env).flatMap((k) => ["-e", k]),
        "--entrypoint", "node", report.gameService.image!, "--input-type=module", "-e", PROBE,
      ],
      env,
    );
    let direct: Answer | null = null;
    if (ran.code === 0) {
      const raw = parse(ran.stdout);
      direct = { status: Number(raw["status"]), body: parse(String(raw["body"] ?? "")) };
    }
    check(
      `game-service reached directly with ${label} is 401 assertion_refused`,
      direct !== null && direct.status === 401 && direct.body["code"] === "assertion_refused",
      direct ? shown(direct) : `probe exited ${ran.code}: ${ran.stderr.trim().slice(0, 300)}`,
    );
  }

  return finish();
}

interface Inspected {
  Id?: string;
  Image?: string;
  Config?: { Labels?: Record<string, string> };
  NetworkSettings?: { Networks?: Record<string, unknown> };
}

// ---------------------------------------------------------------- running it

function run(file: string, args: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(file, [...args], { env: { ...process.env, ...env }, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export function liveDeps(dockerHost: string | undefined): Deps {
  return {
    fetch,
    async token(store) {
      const r = await run(process.execPath, [SMOKE_MEMBER, "token", "--store", store]);
      if (r.code !== 0) throw new Error(`smoke member ${store}: ${r.stderr.trim()}`);
      return JSON.parse(r.stdout) as Issued;
    },
    docker: (args, env) => run("docker", dockerHost ? ["-H", dockerHost, ...args] : args, env),
  };
}

const USAGE =
  "usage: npx tsx scripts/live-smoke.ts --member-a FILE --member-b FILE [--edge URL] [--docker-host HOST] [--project NAME]";

async function main(args: readonly string[]): Promise<number> {
  const value = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    const v = at >= 0 ? args[at + 1] : undefined;
    return v && !v.startsWith("--") ? v : undefined;
  };
  const memberA = value("--member-a");
  const memberB = value("--member-b");
  if (!memberA || !memberB) throw new Error(USAGE);
  const report = await smoke(
    {
      edge: (value("--edge") ?? "https://game-api.subzerodev.com").replace(/\/+$/, ""),
      memberA,
      memberB,
      project: value("--project") ?? "game-api",
    },
    liveDeps(value("--docker-host")),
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
