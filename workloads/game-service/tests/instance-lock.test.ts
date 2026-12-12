/**
 * G4 S3 — one instance serves a catalogue (invariant 161, `design/g4/30-slices.md`, S3). Startup takes
 * a session-scoped Postgres advisory lock keyed by the schema; a second process that cannot take it
 * within its bounded wait does not start; and a process whose lock connection drops pauses every
 * campaign until the lock is retaken and a reload succeeds.
 *
 * S3.1 spawns `main.ts` itself as the refused process, because the refusal is the operator's entry
 * point's behaviour. Every process that has to be stopped again runs `harness-entrypoint.ts` over the
 * same `GAME_SERVICE_*` environment (the lock is enforced there too unless the harness's shared-store
 * flag is set, which nothing here sets): it shuts down over a stdin byte, where a signal on Windows
 * would kill `tsx`'s relay and orphan the process that holds the lock.
 */
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import type { OwnerKey, WorkloadProcess } from "../src/types.js";
import { configurationFor, connectionFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN } from "./fixtures/packs.js";
import { freePort } from "./support/free-port.js";
import { ASSERTION_HEADER, assertionFor, catalogueEnvironment, handoffEnvironment, TEST_CATALOGUE, TEST_HANDOFF } from "./support/handoff.js";

const OWNER: OwnerKey = { issuer: "https://issuer-a.test", subject: "member-a-61c3" };
const TSX_CLI = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const MAIN_ENTRY = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const HARNESS_ENTRY = fileURLToPath(new URL("../src/harness-entrypoint.ts", import.meta.url));
const WORKLOAD_ROOT = fileURLToPath(new URL("..", import.meta.url));
const LOCK_NAMESPACE = "subzerodev.game-service.instance";

interface Spawned {
  readonly child: ChildProcessWithoutNullStreams;
  readonly base: string;
  stdout: string;
  stderr: string;
}

let schema: TestSchema | undefined;
let spawned: Spawned[] = [];
let workloads: WorkloadProcess[] = [];

afterEach(async () => {
  for (const process of spawned) await stopSpawned(process);
  spawned = [];
  for (const running of workloads) await running.shutdown();
  workloads = [];
  await schema?.drop();
  schema = undefined;
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function exited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<number | null | "timed-out"> {
  if (exited(child)) return Promise.resolve(child.exitCode);
  return Promise.race([
    new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code))),
    sleep(timeoutMs).then(() => "timed-out" as const),
  ]);
}

async function spawnService(entry: string, extra: Record<string, string> = {}): Promise<Spawned> {
  if (schema === undefined) throw new Error("no durable schema");
  const port = await freePort();
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...handoffEnvironment(),
    ...catalogueEnvironment(),
    GAME_SERVICE_HOST: "127.0.0.1",
    GAME_SERVICE_PORT: String(port),
    GAME_SERVICE_STORAGE: "durable",
    GAME_SERVICE_DB_CONNECTION_STRING: connectionFor(schema.schema).connectionString,
    GAME_SERVICE_DB_SCHEMA: String(schema.schema),
    ...extra,
  };
  delete env["GAME_SERVICE_HARNESS_SHARED_STORE"];
  const child = spawn(process.execPath, [TSX_CLI, entry], { cwd: WORKLOAD_ROOT, env });
  const process_: Spawned = { child, base: `http://127.0.0.1:${port}`, stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => {
    process_.stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    process_.stderr += chunk.toString();
  });
  spawned.push(process_);
  return process_;
}

async function stopSpawned(process_: Spawned): Promise<void> {
  if (exited(process_.child)) return;
  process_.child.stdin.write("shutdown\n");
  if ((await waitForExit(process_.child, 15_000)) === "timed-out") process_.child.kill("SIGKILL");
}

async function readyz(base: string): Promise<{ status: number; text: string } | undefined> {
  try {
    const response = await fetch(`${base}/readyz`);
    return { status: response.status, text: await response.text() };
  } catch {
    return undefined;
  }
}

async function untilReady(base: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await readyz(base))?.status === 200) return true;
    await sleep(250);
  }
  return false;
}

async function send(base: string, path: string, body: unknown): Promise<{ status: number; text: string }> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", [ASSERTION_HEADER]: assertionFor("POST", path, OWNER) },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

async function listed(base: string): Promise<string[]> {
  const answered = await send(base, "/v1/list-campaigns", {});
  expect(answered.status, answered.text).toBe(200);
  return (JSON.parse(answered.text) as { campaigns: { campaignId: string }[] }).campaigns.map((entry) => entry.campaignId);
}

/** The backend that holds this schema's single-instance lock, found by the lock's two keys. */
async function lockHolder(): Promise<number | undefined> {
  if (schema === undefined) throw new Error("no durable schema");
  const raw = await RawSchemaClient.connect(schema.schema);
  try {
    const answered = await raw.query(
      `select pid from pg_locks
        where locktype = 'advisory' and objsubid = 2 and granted
          and classid::bigint = (hashtext($1)::bigint + 4294967296) % 4294967296
          and objid::bigint = (hashtext($2)::bigint + 4294967296) % 4294967296`,
      [LOCK_NAMESPACE, String(schema.schema)],
    );
    const row = answered.rows[0] as { pid: number } | undefined;
    return row?.pid;
  } finally {
    await raw.close();
  }
}

async function terminate(pid: number): Promise<void> {
  if (schema === undefined) throw new Error("no durable schema");
  const raw = await RawSchemaClient.connect(schema.schema);
  try {
    await raw.query("select pg_terminate_backend($1)", [pid]);
  } finally {
    await raw.close();
  }
}

describe("S3.1 — a second process cannot take the lock and does not start", () => {
  it("main.ts never listens, exits non-zero and names InstanceLockNotAcquired", { timeout: 90_000 }, async () => {
    schema = await createTestSchema();
    const first = await spawnService(HARNESS_ENTRY);
    expect(await untilReady(first.base, 40_000), `stdout: ${first.stdout}\nstderr: ${first.stderr}`).toBe(true);
    expect(await lockHolder()).toBeTypeOf("number");

    const second = await spawnService(MAIN_ENTRY, { GAME_SERVICE_INSTANCE_LOCK_WAIT_MS: "2000" });
    const code = await waitForExit(second.child, 40_000);
    expect(code, `stdout: ${second.stdout}\nstderr: ${second.stderr}`).not.toBe("timed-out");
    expect(code).not.toBe(0);
    expect(second.stdout).not.toContain("listening");
    expect(second.stderr).toContain("InstanceLockNotAcquired");
    expect(await readyz(second.base)).toBeUndefined();

    // The first process is untouched by the attempt.
    expect((await readyz(first.base))?.status).toBe(200);
    expect(await listed(first.base)).toContain(BUILT_IN_CAMPAIGN);
  });
});

describe("S3.2 — a waiting process takes over once the first stops", () => {
  it("serves after the first process stops inside its wait", { timeout: 120_000 }, async () => {
    schema = await createTestSchema();
    const first = await spawnService(HARNESS_ENTRY);
    expect(await untilReady(first.base, 40_000), `stdout: ${first.stdout}\nstderr: ${first.stderr}`).toBe(true);

    const second = await spawnService(HARNESS_ENTRY, { GAME_SERVICE_INSTANCE_LOCK_WAIT_MS: "45000" });
    // Long enough for the second to be asking: it must not listen while the first holds the lock.
    await sleep(4000);
    expect(second.stdout).not.toContain("listening");
    expect(exited(second.child)).toBe(false);

    await stopSpawned(first);
    expect(first.child.exitCode).toBe(0);

    expect(await untilReady(second.base, 45_000), `stdout: ${second.stdout}\nstderr: ${second.stderr}`).toBe(true);
    expect(await listed(second.base)).toContain(BUILT_IN_CAMPAIGN);
    const started = await send(second.base, "/v1/create-session", { campaignId: BUILT_IN_CAMPAIGN });
    expect(started.status, started.text).toBe(200);
  });
});

describe("S3.3 — a dropped lock connection pauses every campaign until retaken", () => {
  it("pauses on the drop and serves again after the retake and reload, with no restart", { timeout: 60_000 }, async () => {
    schema = await createTestSchema();
    const started = await startWorkload({
      listen: { host: "127.0.0.1", port: 0 },
      determinism: { kind: "default" },
      otlpEndpoint: null,
      handoff: TEST_HANDOFF,
      catalogue: TEST_CATALOGUE,
      storage: { kind: "durable", store: configurationFor(schema.schema) },
    });
    if (!started.ok) throw new Error(`startWorkload failed: ${JSON.stringify(started.error)}`);
    workloads.push(started.value);
    const base = `http://127.0.0.1:${started.value.listening.port}`;
    expect((await started.value.probes.readiness()).status).toBe("healthy");
    expect(await listed(base)).toContain(BUILT_IN_CAMPAIGN);

    const holder = await lockHolder();
    expect(holder).toBeTypeOf("number");
    await terminate(holder!);

    // The loss is seen through the lock connection's own `error`/`end`, not a poll.
    const pausedBy = Date.now() + 5000;
    let refused = await send(base, "/v1/create-session", { campaignId: BUILT_IN_CAMPAIGN });
    while (refused.status !== 503 && Date.now() < pausedBy) {
      await sleep(50);
      refused = await send(base, "/v1/create-session", { campaignId: BUILT_IN_CAMPAIGN });
    }
    expect(refused.status, refused.text).toBe(503);
    expect((JSON.parse(refused.text) as Record<string, unknown>)["code"]).toBe("content_paused");
    expect(await listed(base)).toEqual([]);
    const probe = await started.value.probes.readiness();
    expect(probe.status).toBe("unhealthy");
    expect(probe.detail).toBe("instance_lock_lost");

    // The retake backs off from 5 s; once held, a reload in the lane makes the campaigns live again.
    const liveBy = Date.now() + 30_000;
    let campaigns = await listed(base);
    while (!campaigns.includes(BUILT_IN_CAMPAIGN) && Date.now() < liveBy) {
      await sleep(250);
      campaigns = await listed(base);
    }
    expect(campaigns).toContain(BUILT_IN_CAMPAIGN);
    expect(await lockHolder()).toBeTypeOf("number");
    expect(await lockHolder()).not.toBe(holder);
    expect((await started.value.probes.readiness()).status).toBe("healthy");
    const resumed = await send(base, "/v1/create-session", { campaignId: BUILT_IN_CAMPAIGN });
    expect(resumed.status, resumed.text).toBe(200);
  });
});
