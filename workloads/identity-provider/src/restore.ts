/**
 * Puts a dump written by `backup` back into the compose database: the owner-only restore (R1,
 * decided 2026-11-30). It replays nothing. Whatever the dump brings back that was removed after it
 * was taken (a passkey, a used recovery code, a session) is undone by the steps around it in the
 * README: `end-sessions`, then the owner by hand. Before anyone other than the owner has enrolled,
 * that is safe; after, the restore is identity-restore's.
 *
 * Before anything is sent, the dump is checked against its sidecar (`bytes` and `sha256`), and the
 * stack's Keycloak must be stopped: Keycloak caches the realm, so a database changed under a running
 * Keycloak serves the old realm until it restarts, and its open connections would hold the locks
 * `pg_restore --clean` needs. The dump streams to `pg_restore` in the `db` container on standard
 * input, so nothing is written on the host, and `--single-transaction` makes the restore all or
 * nothing: a failure leaves the database as it was.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { docker, dockerTarget, metaPath } from "./backup.ts";
import type { BackupMeta, DockerTarget } from "./backup.ts";

/** The dump's sidecar, after the dump has been read and found to match it. */
export async function verifiedDump(file: string): Promise<BackupMeta> {
  const dump = resolve(file);
  if (!existsSync(dump)) throw new Error(`${dump} does not exist`);
  if (!existsSync(metaPath(dump))) throw new Error(`${metaPath(dump)} does not exist; restore takes only a dump that backup wrote`);
  const meta = JSON.parse(readFileSync(metaPath(dump), "utf8")) as Partial<BackupMeta>;
  if (typeof meta.sha256 !== "string" || !Number.isSafeInteger(meta.bytes) || !Number.isSafeInteger(meta.startedAtMs) || !Number.isSafeInteger(meta.finishedAtMs)) {
    throw new Error(`${metaPath(dump)} is not a backup sidecar`);
  }
  const bytes = statSync(dump).size;
  if (bytes !== meta.bytes) throw new Error(`${dump} is ${bytes} bytes; its sidecar says ${meta.bytes}`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(dump)) hash.update(chunk as Buffer);
  const sha256 = hash.digest("hex");
  if (sha256 !== meta.sha256) throw new Error(`${dump} has sha256 ${sha256}; its sidecar says ${meta.sha256}`);
  return meta as BackupMeta;
}

/** The ids of the running containers of `service` in compose project `project`. */
export function running(project: string, service: string, target: DockerTarget = dockerTarget()): string[] {
  const [program, ...args] = docker(target, "ps", "-q", "--filter", `label=com.docker.compose.project=${project}`, "--filter", `label=com.docker.compose.service=${service}`);
  const ps = spawnSync(program!, args, { encoding: "utf8" });
  if (ps.status !== 0) throw new Error(`could not list the containers of compose project ${project}: ${ps.stderr?.trim() || `exit ${ps.status}`}`);
  return ps.stdout.trim().split(/\s+/).filter(Boolean);
}

/** The restore command for the compose database: pg_restore inside its `db` container, reading standard input. */
export const composeRestoreCommand = (container: string, target: DockerTarget = dockerTarget()): string[] =>
  docker(target, "exec", "-i", container, "pg_restore", "--clean", "--if-exists", "--single-transaction", "--username=keycloak", "--dbname=keycloak");

/**
 * Verifies `file`, then streams it to `command`'s standard input. `keycloakRunning` is asked after
 * the dump is verified and before anything is sent; when it answers true, nothing is sent.
 */
export async function restore(file: string, command: readonly string[], keycloakRunning: () => boolean): Promise<BackupMeta> {
  const meta = await verifiedDump(file);
  if (keycloakRunning()) throw new Error("Keycloak is running; stop it before restoring, and start it after (nothing was restored)");
  const [program, ...args] = command;
  if (!program) throw new Error("no restore command");
  const failure = await new Promise<string | undefined>((done) => {
    const child = spawn(program, args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => { stderr = (stderr + c.toString("utf8")).slice(-2000); });
    child.on("error", (e) => done(e.message));
    child.on("close", (code) => done(code === 0 ? undefined : `exited with ${code}: ${stderr.trim()}`));
    child.stdin.on("error", () => { /* the exit code reports it */ });
    createReadStream(resolve(file)).pipe(child.stdin);
  });
  if (failure) throw new Error(`the restore command failed, and with --single-transaction the database is as it was: ${failure}`);
  return meta;
}
