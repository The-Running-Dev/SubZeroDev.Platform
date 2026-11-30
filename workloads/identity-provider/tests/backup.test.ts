/**
 * Slice 4 proof: `backup` writes a pg_dump of the member database with a sidecar that describes it,
 * outside the repository, without overwriting, and leaves nothing behind when the dump fails. The
 * dump restores into a scratch database that holds the members it was taken with.
 *
 * The off-host pull: `--docker-host` aims every docker command (the container lookup, the dump and
 * the database's clock) at the named engine, and the sidecar's times are the earlier start and the
 * later finish of the operator's clock and the database's, so a skew widens the replay window.
 *
 * The guard tests run anywhere. The dump and restore tests need the compose stack and skip without
 * it, like the other suites (and fail under CI). The SSH leg itself is not exercised here: the
 * `--docker-host` proof uses the local engine's own endpoint.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { backup, composeClock, composeDb, composeDumpCommand, docker, dockerTarget, insideRepository, metaPath } from "../src/backup.ts";
import type { BackupMeta } from "../src/backup.ts";
import { enrol, environment, removeMembers } from "./support/members.ts";
import type { Environment, Member } from "./support/members.ts";

const e = environment();
const PREFIX = `t4b-${Date.now().toString(36)}`;
const dir = mkdtempSync(join(tmpdir(), "idp-backup-"));
const node = (script: string) => [process.execPath, "-e", script];

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const WORKLOAD = fileURLToPath(new URL("..", import.meta.url));
/** Nothing listens here, so a docker command aimed at it fails instead of reaching the local engine. */
const NOWHERE = "tcp://127.0.0.1:9";
const cli = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ["src/cli.ts", "backup", ...args], { cwd: WORKLOAD, encoding: "utf8", env: { ...process.env, IDP_DOCKER_HOST: "", ...env } });
/** A clock that answers `readings` in turn. */
const readings = (...values: number[]) => { let i = 0; return () => values[i++]!; };

describe("backup guards", () => {
  it("refuses a path inside the repository, even one that does not exist yet", async () => {
    const inRepo = fileURLToPath(new URL("../never/members.dump", import.meta.url));
    expect(insideRepository(inRepo)).toBe(true);
    expect(insideRepository(join(dir, "members.dump"))).toBe(false);
    await expect(backup(inRepo, node("process.stdout.write('x')"))).rejects.toThrow(/inside the repository/);
    expect(existsSync(inRepo)).toBe(false);
  });

  it("never overwrites a dump or its sidecar", async () => {
    const out = join(dir, "once.dump");
    await backup(out, node("process.stdout.write('first')"));
    await expect(backup(out, node("process.stdout.write('second')"))).rejects.toThrow(/already exists/);
    expect(readFileSync(out, "utf8")).toBe("first");
    rmSync(metaPath(out));
    await expect(backup(out, node("process.stdout.write('second')"))).rejects.toThrow(/EEXIST/);
    expect(readFileSync(out, "utf8")).toBe("first");
  });

  it("a failed or empty dump leaves neither file behind", async () => {
    for (const [name, script] of [["fails", "process.stdout.write('partial'); process.exit(3)"], ["empty", ""]] as const) {
      const out = join(dir, `${name}.dump`);
      await expect(backup(out, node(script))).rejects.toThrow(/no backup was written/);
      expect(existsSync(out), name).toBe(false);
      expect(existsSync(metaPath(out)), name).toBe(false);
    }
    const missing = join(dir, "missing.dump");
    await expect(backup(missing, ["no-such-dump-command-on-path"])).rejects.toThrow(/no backup was written/);
    expect(existsSync(missing)).toBe(false);
  });
});

describe("the off-host pull", () => {
  it("aims docker at the named engine, and at the local one only when none is named", () => {
    expect(docker({ host: "ssh://op@vps" }, "ps", "-q")).toEqual(["docker", "-H", "ssh://op@vps", "ps", "-q"]);
    expect(docker({}, "ps")).toEqual(["docker", "ps"]);
    expect(composeDumpCommand("c0", { host: "ssh://op@vps" }).slice(0, 5)).toEqual(["docker", "-H", "ssh://op@vps", "exec", "-i"]);
    expect(composeDumpCommand("c0", {})).not.toContain("-H");
    expect(dockerTarget({ IDP_DOCKER_HOST: "ssh://op@vps" })).toEqual({ host: "ssh://op@vps" });
    expect(dockerTarget({ IDP_DOCKER_HOST: "" })).toEqual({ host: undefined });
  });

  it("takes the earlier start and the later finish of the operator's clock and the database's", async () => {
    const db = readings(9_000, 19_000);
    const slow = await backup(join(dir, "db-behind.dump"), node("process.stdout.write('x')"), readings(10_000, 20_000), async () => db());
    expect([slow.startedAtMs, slow.finishedAtMs]).toEqual([9_000, 20_000]);
    const ahead = readings(11_000, 21_000);
    const fast = await backup(join(dir, "db-ahead.dump"), node("process.stdout.write('x')"), readings(10_000, 20_000), async () => ahead());
    expect([fast.startedAtMs, fast.finishedAtMs]).toEqual([10_000, 21_000]);
    expect(JSON.parse(readFileSync(metaPath(join(dir, "db-ahead.dump")), "utf8"))).toEqual(fast);
  });

  it("a database clock that cannot be read, before or after the dump, leaves neither file behind", async () => {
    for (const failOn of [0, 1]) {
      const out = join(dir, `clock-${failOn}.dump`);
      let calls = 0;
      const clock = async () => { if (calls++ === failOn) throw new Error("could not read the database's clock: refused"); return Date.now(); };
      await expect(backup(out, node("process.stdout.write('x')"), Date.now, clock)).rejects.toThrow(/no backup was written: could not read the database's clock/);
      expect(existsSync(out), `fails on reading ${failOn}`).toBe(false);
      expect(existsSync(metaPath(out)), `fails on reading ${failOn}`).toBe(false);
    }
  });

  it("the command fails on an engine it cannot reach and writes nothing, even with a local stack running", () => {
    const out = join(dir, "nowhere.dump");
    for (const r of [cli(["--out", out, "--docker-host", NOWHERE]), cli(["--out", out], { IDP_DOCKER_HOST: NOWHERE })]) {
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stderr).toContain(`no running db container in compose project ${process.env["IDP_COMPOSE_PROJECT"] ?? "identity-provider"} on ${NOWHERE}`);
    }
    expect(existsSync(out)).toBe(false);
    expect(existsSync(metaPath(out))).toBe(false);
  });

  it("refuses --docker-host without a value, and with a command after --", () => {
    const out = join(dir, "refused.dump");
    expect(cli(["--out", out, "--docker-host"]).status).toBe(2);
    const both = cli(["--out", out, "--docker-host", NOWHERE, "--", process.execPath, "-e", "process.stdout.write('x')"]);
    expect(both.status).toBe(2);
    expect(both.stderr).toContain("cannot apply to it");
    expect(cli(["--out", out, "--", process.execPath, "-e", "process.stdout.write('x')"], { IDP_DOCKER_HOST: NOWHERE }).status).toBe(2);
    expect(existsSync(out)).toBe(false);
  });
});

describe.skipIf(!e)("backup of the compose member database (slice 4)", () => {
  const env = e as Environment;
  const scratch = `restore_${randomBytes(4).toString("hex")}`;
  const out = join(dir, "members.dump");
  let member: Member;
  let meta: BackupMeta;
  let before: number;
  let container: string;

  const psql = (db: string, sql: string) => spawnSync("docker", ["exec", "-i", container, "psql", "-U", "keycloak", "-d", db, "-tA", "-c", sql], { encoding: "utf8" });

  beforeAll(async () => {
    container = composeDb();
    member = await enrol(env, `${PREFIX}-m`);
    before = Date.now();
    meta = await backup(out, composeDumpCommand(container));
  });

  afterAll(async () => {
    spawnSync("docker", ["exec", "-i", container, "dropdb", "-U", "keycloak", "--if-exists", scratch]);
    await removeMembers(env, PREFIX);
  });

  it("writes a custom-format dump and a sidecar that describes it exactly", () => {
    const head = Buffer.alloc(5);
    const fd = openSync(out, "r");
    readSync(fd, head, 0, 5, 0);
    closeSync(fd);
    expect(head.toString("latin1")).toBe("PGDMP");
    const sidecar = JSON.parse(readFileSync(metaPath(out), "utf8")) as Record<string, unknown>;
    expect(Object.keys(sidecar).sort()).toEqual(["bytes", "finishedAtMs", "sha256", "startedAtMs"]);
    expect(sidecar).toEqual(meta);
    expect(meta.sha256).toBe(sha256(out));
    expect(meta.bytes).toBe(readFileSync(out).length);
    expect(meta.startedAtMs).toBeGreaterThanOrEqual(before);
    expect(meta.finishedAtMs).toBeGreaterThanOrEqual(meta.startedAtMs);
  });

  it("reads the stack through --docker-host and dates the dump by the database's clock as well", () => {
    const endpoint = spawnSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { encoding: "utf8" }).stdout.trim();
    expect(endpoint).not.toBe("");
    const pulled = join(dir, "pulled.dump");
    const project = process.env["IDP_COMPOSE_PROJECT"] ?? "identity-provider";
    const r = cli(["--out", pulled, "--docker-host", endpoint]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`of compose project ${project} on ${endpoint}`);
    const sidecar = JSON.parse(readFileSync(metaPath(pulled), "utf8")) as BackupMeta;
    expect(sidecar.sha256).toBe(sha256(pulled));
    expect(readFileSync(pulled).subarray(0, 5).toString("latin1")).toBe("PGDMP");
    expect(sidecar.finishedAtMs).toBeGreaterThanOrEqual(sidecar.startedAtMs);
  });

  it("sends the dump and the clock reading to the named engine, not the local one", async () => {
    const out = join(dir, "elsewhere.dump");
    await expect(backup(out, composeDumpCommand(container, { host: NOWHERE }))).rejects.toThrow(/no backup was written/);
    expect(existsSync(out)).toBe(false);
    await expect(composeClock(container, { host: NOWHERE })()).rejects.toThrow(/could not read the database's clock/);
    const local = await composeClock(container, {})();
    expect(Math.abs(local - Date.now())).toBeLessThan(60_000);
  });

  it("restores into a scratch database holding the member and the realm's signing keys", () => {
    expect(spawnSync("docker", ["exec", "-i", container, "createdb", "-U", "keycloak", scratch]).status).toBe(0);
    const restored = spawnSync("docker", ["exec", "-i", container, "pg_restore", "--no-owner", "--exit-on-error", "-U", "keycloak", "-d", scratch], { input: readFileSync(out) });
    expect(restored.status, restored.stderr?.toString()).toBe(0);
    const user = psql(scratch, `select count(*) from user_entity u join realm r on r.id = u.realm_id where r.name = '${env.realm}' and u.username = '${member.username}'`);
    expect(user.stdout.trim(), user.stderr).toBe("1");
    const creds = psql(scratch, `select string_agg(type, ',' order by type) from credential where user_id = '${member.id}'`);
    expect(creds.stdout.trim(), creds.stderr).toBe("recovery-authn-codes,webauthn-passwordless");
    const keys = psql(scratch, `select count(*) from component c join realm r on r.id = c.realm_id where r.name = '${env.realm}' and c.provider_type = 'org.keycloak.keys.KeyProvider'`);
    expect(Number(keys.stdout.trim()), keys.stderr).toBeGreaterThan(0);
  });
});
