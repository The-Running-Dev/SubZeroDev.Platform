/**
 * A backup of the member database: `pg_dump -Fc` of Keycloak's PostgreSQL, and beside it
 * `<dump>.meta.json` holding `startedAtMs`, `finishedAtMs`, `sha256` and `bytes`.
 *
 * The sidecar is the format the identity-restore workload reads (`BackupMeta` and `verifiedMeta` in
 * `workloads/identity-restore/src`). Its restore replays recorded events from `startedAtMs`,
 * so `startedAtMs` is read before the dump command starts and can never be later than the snapshot
 * pg_dump takes.
 *
 * The dump can come from another machine's Docker (`--docker-host`, for the stack on the VPS), so the
 * operator's clock is not the clock Keycloak stamps its events with. For the compose database the
 * database's own clock is read too, before the dump and after it: `startedAtMs` is the earlier of the
 * two readings taken before, and `finishedAtMs` the later of the two taken after. A skew either way
 * then widens the replay window instead of opening a gap in it. Keycloak and its database run on one
 * host and share its clock.
 *
 * The dump is a secret. It holds the realm's private signing keys, client secrets and every member's
 * credentials. So `backup` writes only outside the repository, never overwrites a file, creates the
 * dump and the sidecar with mode 0600 (Windows ignores the mode), and never prints the dump.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, realpathSync, unlinkSync, writeSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface BackupMeta {
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly sha256: string;
  readonly bytes: number;
}

export const metaPath = (dump: string): string => `${dump}.meta.json`;

const REPOSITORY = resolve(fileURLToPath(new URL("../../../", import.meta.url)));

/** True when `path`, or the nearest directory of it that exists, lies inside this repository. */
export function insideRepository(path: string): boolean {
  let at = resolve(path);
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  const real = existsSync(at) ? realpathSync(at) : at;
  const tail = relative(resolve(at), resolve(path));
  const rel = relative(realpathSync(REPOSITORY), resolve(real, tail));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The Docker engine the compose database runs on: `host` is passed to every `docker` command as `-H`
 * (`ssh://user@vps` for the deployed stack), and absent means the local engine (or `DOCKER_HOST`).
 */
export interface DockerTarget {
  readonly host?: string | undefined;
}

export const dockerTarget = (env: NodeJS.ProcessEnv = process.env): DockerTarget => ({ host: env["IDP_DOCKER_HOST"] || undefined });

/** `docker` and its arguments, aimed at `target`. */
export const docker = (target: DockerTarget, ...args: string[]): string[] =>
  ["docker", ...(target.host ? ["-H", target.host] : []), ...args];

/** The id of the running `db` container in compose project `project`. */
export function composeDb(project = process.env["IDP_COMPOSE_PROJECT"] ?? "identity-provider", target: DockerTarget = dockerTarget()): string {
  const [program, ...args] = docker(target, "ps", "-q", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.service=db");
  const ps = spawnSync(program!, args, { encoding: "utf8" });
  const id = ps.stdout?.trim().split(/\s+/)[0];
  const where = target.host ? ` on ${target.host}` : "";
  if (ps.status !== 0 || !id) throw new Error(`no running db container in compose project ${project}${where}${ps.stderr ? `: ${ps.stderr.trim()}` : ""}`);
  return id;
}

/** The dump command for the compose database: pg_dump inside its `db` container. */
export const composeDumpCommand = (container = composeDb(), target: DockerTarget = dockerTarget()): string[] =>
  docker(target, "exec", "-i", container, "pg_dump", "--format=custom", "--username=keycloak", "--dbname=keycloak");

/** Reads the compose database's clock, in epoch milliseconds, through the same Docker engine as the dump. */
export const composeClock = (container: string, target: DockerTarget = dockerTarget()) => async (): Promise<number> => {
  const [program, ...args] = docker(target, "exec", "-i", container, "psql", "--username=keycloak", "--dbname=keycloak", "-tAX", "-v", "ON_ERROR_STOP=1",
    "-c", "select floor(extract(epoch from clock_timestamp()) * 1000)::bigint");
  const r = await new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const child = spawn(program!, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { err = (err + c.toString("utf8")).slice(-2000); });
    child.on("error", (e) => done({ code: null, out, err: e.message }));
    child.on("close", (code) => done({ code, out, err }));
  });
  const ms = Number(r.out.trim());
  if (r.code !== 0 || !/^\d+$/.test(r.out.trim()) || !Number.isSafeInteger(ms)) throw new Error(`could not read the database's clock: ${r.err.trim() || `it answered ${JSON.stringify(r.out.trim())}`}`);
  return ms;
};

/**
 * Runs `command`, writes its stdout to `out`, and only when the command succeeds writes the sidecar.
 * A failed command leaves neither file behind. `clock`, when given, is the database's clock: it is
 * read before and after the dump, and a failed reading fails the backup the same way.
 */
export async function backup(out: string, command: readonly string[], now: () => number = Date.now, clock?: () => Promise<number>): Promise<BackupMeta> {
  const dump = resolve(out);
  if (insideRepository(dump)) throw new Error(`refusing to write a backup inside the repository (${dump}): a dump holds the realm's private keys and every member's credentials`);
  if (existsSync(metaPath(dump))) throw new Error(`${metaPath(dump)} already exists; backup never overwrites`);
  const [program, ...args] = command;
  if (!program) throw new Error("no dump command");

  const fd = openSync(dump, "wx", 0o600); // throws when the dump already exists
  const hash = createHash("sha256");
  let bytes = 0;
  const fail = (why: string): never => {
    closeSync(fd);
    unlinkSync(dump);
    throw new Error(`no backup was written: ${why}`);
  };
  let startedAtMs = now();
  if (clock) {
    try { startedAtMs = Math.min(startedAtMs, await clock()); }
    catch (e) { fail((e as Error).message); }
  }
  const failure = await new Promise<string | undefined>((done) => {
    const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      hash.update(chunk);
      bytes += chunk.length;
      for (let off = 0; off < chunk.length;) off += writeSync(fd, chunk, off);
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-2000); });
    child.on("error", (e) => done(e.message));
    child.on("close", (code) => done(code === 0 ? undefined : `exited with ${code}: ${stderr.trim()}`));
  });
  if (failure || bytes === 0) fail(`the dump command failed: ${failure ?? "it wrote nothing"}`);
  let finishedAtMs = now();
  if (clock) {
    try { finishedAtMs = Math.max(finishedAtMs, await clock()); }
    catch (e) { fail((e as Error).message); }
  }
  closeSync(fd);
  const meta: BackupMeta = { startedAtMs, finishedAtMs, sha256: hash.digest("hex"), bytes };
  const mfd = openSync(metaPath(dump), "wx", 0o600);
  writeSync(mfd, JSON.stringify(meta, null, 2) + "\n");
  closeSync(mfd);
  return meta;
}
