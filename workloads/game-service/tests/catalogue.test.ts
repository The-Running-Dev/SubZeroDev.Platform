/**
 * G4 S1 — the catalogue goes live from an upload and every fresh start is metered. A member uploads
 * a pack over `POST /account/packs`; the activation publishes it and the next start plays it. Each
 * fresh start writes one `session_start` row in the same transaction as the session, and the
 * (N+1)th start in a UTC month is refused with nothing written (`design/g4/30-slices.md`, S1).
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import { catalogueSettingsFromEnv } from "../src/types.js";
import type { CatalogueSettings, OwnerKey, StorageProfile, WorkloadConfiguration, WorkloadProcess } from "../src/types.js";
import { configurationFor, connectionFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import {
  BUILT_IN_CAMPAIGN,
  BUILT_IN_CASH,
  invalidPack,
  newCampaignPack,
  OVERRIDE_CASH,
  overridePack,
} from "./fixtures/packs.js";
import {
  ASSERTION_HEADER,
  assertionFor,
  catalogueEnvironment,
  handoffEnvironment,
  TEST_CATALOGUE,
  TEST_HANDOFF,
} from "./support/handoff.js";

const OWNER_A: OwnerKey = { issuer: "https://issuer-a.test", subject: "member-a-51c0" };
const OWNER_B: OwnerKey = { issuer: "https://issuer-b.test", subject: "member-b-93ad" };

let workloads: WorkloadProcess[] = [];
let schema: TestSchema | undefined;

afterEach(async () => {
  for (const running of workloads) await running.shutdown();
  workloads = [];
  await schema?.drop();
  schema = undefined;
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function configuration(storage: StorageProfile, catalogue: Partial<CatalogueSettings> = {}): WorkloadConfiguration {
  return {
    listen: { host: "127.0.0.1", port: 0 },
    determinism: { kind: "default" },
    otlpEndpoint: null,
    handoff: TEST_HANDOFF,
    catalogue: { ...TEST_CATALOGUE, ...catalogue },
    storage,
  };
}

async function durableStorage(): Promise<StorageProfile> {
  schema = await createTestSchema();
  return { kind: "durable", store: configurationFor(schema.schema) };
}

interface Started {
  readonly base: string;
  readonly process: WorkloadProcess;
}

async function start(storage: StorageProfile, catalogue: Partial<CatalogueSettings> = {}): Promise<Started> {
  const started = await startWorkload(configuration(storage, catalogue));
  if (!started.ok) throw new Error(`startWorkload failed: ${JSON.stringify(started.error)}`);
  workloads.push(started.value);
  return { base: `http://127.0.0.1:${started.value.listening.port}`, process: started.value };
}

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly headers: Headers;
}

async function send(base: string, owner: OwnerKey, method: string, path: string, body?: string): Promise<Answer> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", [ASSERTION_HEADER]: assertionFor(method, path, owner) },
    ...(body === undefined ? {} : { body }),
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

const call = (base: string, owner: OwnerKey, operation: string, body: unknown): Promise<Answer> =>
  send(base, owner, "POST", `/v1/${operation}`, JSON.stringify(body));

const tool = (base: string, owner: OwnerKey, name: string, args: unknown): Promise<Answer> =>
  send(base, owner, "POST", "/mcp/call-tool", JSON.stringify({ name, arguments: args }));

const upload = (base: string, owner: OwnerKey, pack: unknown): Promise<Answer> =>
  send(base, owner, "POST", "/account/packs", typeof pack === "string" ? pack : JSON.stringify(pack));

function json(answer: Answer): Record<string, unknown> {
  return JSON.parse(answer.text) as Record<string, unknown>;
}

async function campaignIds(base: string, owner: OwnerKey): Promise<string[]> {
  const listed = await call(base, owner, "list-campaigns", {});
  expect(listed.status).toBe(200);
  return (json(listed)["campaigns"] as { campaignId: string }[]).map((entry) => entry.campaignId).sort();
}

async function startSession(base: string, owner: OwnerKey, campaignId: string = BUILT_IN_CAMPAIGN): Promise<Answer> {
  return call(base, owner, "create-session", { campaignId });
}

async function rows(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  if (schema === undefined) throw new Error("no durable schema");
  const raw = await RawSchemaClient.connect(schema.schema);
  try {
    return (await raw.query(sql, params)).rows as Record<string, unknown>[];
  } finally {
    await raw.close();
  }
}

async function count(table: string): Promise<number> {
  const [row] = await rows(`select count(*)::int as n from ${table}`);
  return row!["n"] as number;
}

/** Whole seconds from now to the next UTC month, as `Retry-After` carries it. */
function secondsToNextUtcMonth(now: Date = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return Math.ceil((next - now.getTime()) / 1000);
}

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durableStorage },
];

// ---------------------------------------------------------------------------------------------
// S1.1 — the default limits and the owner principal are required settings.
// ---------------------------------------------------------------------------------------------

const REQUIRED = [
  "GAME_SERVICE_DEFAULT_PACKS_LIVE",
  "GAME_SERVICE_DEFAULT_SESSIONS_PER_MONTH",
  "GAME_SERVICE_OWNER_ISSUER",
  "GAME_SERVICE_OWNER_SUBJECT",
] as const;

describe("S1.1 — startup without a default limit or the owner principal names the missing setting", () => {
  it.each(REQUIRED)("catalogueSettingsFromEnv refuses without %s", (setting) => {
    const env: Record<string, string | undefined> = { ...catalogueEnvironment() };
    delete env[setting];
    const settings = catalogueSettingsFromEnv(env);
    expect(settings.ok).toBe(false);
    if (!settings.ok) expect(settings.error.setting).toBe(setting);
  });

  it("refuses a limit that is not a whole number, and reads the full set", () => {
    const malformed = catalogueSettingsFromEnv({ ...catalogueEnvironment(), GAME_SERVICE_DEFAULT_PACKS_LIVE: "lots" });
    expect(malformed.ok).toBe(false);
    const read = catalogueSettingsFromEnv(catalogueEnvironment());
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.value.defaults).toEqual(TEST_CATALOGUE.defaults);
  });

  it("main.ts exits non-zero naming the setting", { timeout: 30_000 }, async () => {
    const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
    const mainEntry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const env: Record<string, string> = { ...(process.env as Record<string, string>), ...handoffEnvironment() };
    delete env["GAME_SERVICE_DEFAULT_SESSIONS_PER_MONTH"];
    env["GAME_SERVICE_PORT"] = "0";
    const child = spawn(process.execPath, [tsxCli, mainEntry], { cwd: fileURLToPath(new URL("..", import.meta.url)), env });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const code = await Promise.race([
      new Promise<number | null>((resolve) => child.once("exit", (exit) => resolve(exit))),
      sleep(25_000).then(() => "timed-out" as const),
    ]);
    if (code === "timed-out") child.kill();
    expect(code).not.toBe("timed-out");
    expect(code).not.toBe(0);
    expect(stderr).toContain("GAME_SERVICE_DEFAULT_SESSIONS_PER_MONTH");
  });
});

// ---------------------------------------------------------------------------------------------
// S1.2, S1.3, S1.5, S1.6 — publishing over the upload route.
// ---------------------------------------------------------------------------------------------

describe.each(STORAGES)("S1.2 — an upload goes live and a fresh start plays it ($name)", ({ storage }) => {
  it("answers 201 live with the campaign listed, and the new campaign starts", async () => {
    const { base } = await start(await storage());
    const uploaded = await upload(base, OWNER_A, newCampaignPack());
    expect(uploaded.status, uploaded.text).toBe(201);
    const receipt = json(uploaded);
    expect(receipt["live"]).toBe(true);
    expect(receipt["campaigns"]).toEqual(["member-campaign"]);

    expect(await campaignIds(base, OWNER_B)).toContain("member-campaign");
    const started = await startSession(base, OWNER_A, "member-campaign");
    expect(started.status, started.text).toBe(200);
  });
});

describe.each(STORAGES)("S1.3 — an override of the built-in plays from the next start ($name)", ({ name, storage }) => {
  it("the next start plays the pack's version, and a session started before keeps playing", async () => {
    const { base } = await start(await storage());
    const before = await startSession(base, OWNER_A);
    expect(before.status).toBe(200);
    expect(before.text).toContain(BUILT_IN_CASH);
    const earlier = json(before)["sessionId"] as string;

    const uploaded = await upload(base, OWNER_A, overridePack());
    expect(uploaded.status, uploaded.text).toBe(201);
    expect(json(uploaded)["campaigns"]).toEqual([BUILT_IN_CAMPAIGN]);

    const after = await startSession(base, OWNER_B);
    expect(after.status).toBe(200);
    expect(after.text).toContain(OVERRIDE_CASH);

    const acted = await call(base, OWNER_A, "submit-action", {
      sessionId: earlier,
      actionId: "advance_ticks",
      params: { ticks: 1 },
    });
    expect(acted.status, acted.text).toBe(200);

    if (name === "durable") {
      // The epoch's version is the engine's content address, not the pack's own version string.
      const epochs = await rows(
        "select campaign_version, digest, resolution_id, packs, stored from content_epoch where campaign_id = $1",
        [BUILT_IN_CAMPAIGN],
      );
      expect(epochs).toHaveLength(1);
      const epoch = epochs[0]!;
      expect(typeof epoch["campaign_version"]).toBe("string");
      expect(typeof epoch["digest"]).toBe("string");
      expect(typeof epoch["resolution_id"]).toBe("string");
      expect(epoch["packs"]).toEqual([{ id: "override-pack", version: "1.0.0" }]);
      expect(epoch["stored"]).not.toBeNull();
      const pointers = await rows("select state, campaign_version from campaign_pointer where campaign_id = $1", [
        BUILT_IN_CAMPAIGN,
      ]);
      expect(pointers).toEqual([{ state: "live", campaign_version: epoch["campaign_version"] }]);
    }
  });
});

describe.each(STORAGES)("S1.5 — a refused pack changes nothing ($name)", ({ name, storage }) => {
  it("answers 422 pack_invalid with errors, takes no sequence number and keeps the content serving", async () => {
    const { base } = await start(await storage());
    const first = await upload(base, OWNER_A, newCampaignPack({ id: "first-pack", campaignId: "first-campaign" }));
    expect(first.status, first.text).toBe(201);
    const firstSeq = json(first)["publishSeq"] as number;
    const listed = await campaignIds(base, OWNER_A);
    const tables = ["pack", "pack_version", "content_epoch", "campaign_pointer", "catalogue_change"];
    const before = name === "durable" ? await Promise.all(tables.map(count)) : [];

    const refused = await upload(base, OWNER_A, invalidPack());
    expect(refused.status, refused.text).toBe(422);
    const body = json(refused);
    expect(body["code"]).toBe("pack_invalid");
    expect(Array.isArray(body["errors"])).toBe(true);
    expect((body["errors"] as unknown[]).length).toBeGreaterThan(0);

    if (name === "durable") expect(await Promise.all(tables.map(count))).toEqual(before);
    expect(await campaignIds(base, OWNER_A)).toEqual(listed);
    expect((await startSession(base, OWNER_A, "first-campaign")).status).toBe(200);

    const second = await upload(base, OWNER_A, newCampaignPack({ id: "second-pack", campaignId: "second-campaign" }));
    expect(second.status, second.text).toBe(201);
    expect(json(second)["publishSeq"]).toBe(firstSeq + 1);
  });
});

describe.each(STORAGES)("S1.6 — a body that is not a pack, or over the cap ($name)", ({ storage }) => {
  it("answers 400 pack_malformed for non-JSON and for JSON that is not a pack", async () => {
    const { base } = await start(await storage());
    for (const body of ["{not json", "{}", "[]", JSON.stringify({ id: "x", version: "1.0.0" })]) {
      const answer = await upload(base, OWNER_A, body);
      expect(answer.status, body).toBe(400);
      expect(json(answer)["code"]).toBe("pack_malformed");
    }
  });

  it("answers 413 pack_too_large without parsing an over-cap body", async () => {
    const { base } = await start(await storage(), { uploadMaxBytes: 64 });
    // Not JSON either: a parse would answer 400, so 413 shows the cap was met first.
    const answer = await upload(base, OWNER_A, `{${"x".repeat(200)}`);
    expect(answer.status).toBe(413);
    expect(json(answer)["code"]).toBe("pack_too_large");
  });
});

// ---------------------------------------------------------------------------------------------
// S1.4 — restart and readiness.
// ---------------------------------------------------------------------------------------------

describe("S1.4 — the catalogue survives a restart, and readiness waits for boot", () => {
  it("lists the uploaded campaign after a restart, and answers 503 until boot finishes", { timeout: 40_000 }, async () => {
    const storage = await durableStorage();
    const first = await start(storage);
    expect((await upload(first.base, OWNER_A, newCampaignPack())).status).toBe(201);
    await first.process.shutdown();
    workloads = workloads.filter((running) => running !== first.process);

    const restarted = await start(storage);
    expect(await campaignIds(restarted.base, OWNER_A)).toContain("member-campaign");
    await restarted.process.shutdown();
    workloads = workloads.filter((running) => running !== restarted.process);

    // A boot that cannot read the catalogue leaves the service not ready, then ready on reconnect.
    await rows("alter table content_epoch rename to content_epoch_hidden");
    const blocked = await start(storage);
    const unready = await fetch(`${blocked.base}/readyz`);
    expect(unready.status).toBe(503);
    expect(await unready.text()).toContain("catalogue_boot_failed");

    await rows("alter table content_epoch_hidden rename to content_epoch");
    await sleep(7000);
    expect((await fetch(`${blocked.base}/readyz`)).status).toBe(200);
    expect(await campaignIds(blocked.base, OWNER_A)).toContain("member-campaign");
  });
});

// ---------------------------------------------------------------------------------------------
// S1.7–S1.11 — the start gate.
// ---------------------------------------------------------------------------------------------

describe("S1.7 — each fresh start writes exactly one ledger row", () => {
  it("one row per HTTP and MCP start, with the owner, campaign and database UTC month", async () => {
    const { base } = await start(await durableStorage());
    expect((await startSession(base, OWNER_A)).status).toBe(200);
    const mcp = await tool(base, OWNER_A, "start_game", { campaignId: BUILT_IN_CAMPAIGN });
    expect(mcp.status, mcp.text).toBe(200);

    const ledger = await rows(
      "select owner_issuer, owner_subject, campaign_id, " +
        "(month = (date_trunc('month', now() at time zone 'utc'))::date) as this_month from session_start",
    );
    expect(ledger).toHaveLength(2);
    for (const row of ledger) {
      expect(row).toEqual({
        owner_issuer: OWNER_A.issuer,
        owner_subject: OWNER_A.subject,
        campaign_id: BUILT_IN_CAMPAIGN,
        this_month: true,
      });
    }
    expect(await count("session")).toBe(2);
  });

  it("a failed ledger insert leaves no session row", async () => {
    const { base } = await start(await durableStorage());
    await rows("alter table session_start add constraint refuse_every_row check (false) not valid");
    const refused = await startSession(base, OWNER_A);
    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect(await count("session")).toBe(0);
    expect(await count("session_start")).toBe(0);
  });
});

describe.each(STORAGES)("S1.8 — the (N+1)th start in a month is refused ($name)", ({ name, storage }) => {
  it("answers 403 session_limit_reached with Retry-After, writes nothing, and another account still starts", async () => {
    const { base } = await start(await storage(), { defaults: { packsLive: 25, sessionsPerMonth: 2 } });
    expect((await upload(base, OWNER_A, newCampaignPack())).status).toBe(201);
    expect((await startSession(base, OWNER_A)).status).toBe(200);
    expect((await startSession(base, OWNER_A, "member-campaign")).status).toBe(200);
    const before = name === "durable" ? [await count("session"), await count("session_start")] : [];

    const refused = await startSession(base, OWNER_A);
    expect(refused.status, refused.text).toBe(403);
    const body = json(refused);
    expect(Object.keys(body).sort()).toEqual(["code", "correlation"]);
    expect(body["code"]).toBe("session_limit_reached");
    const retryAfter = Number(refused.headers.get("retry-after"));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(Math.abs(retryAfter - secondsToNextUtcMonth())).toBeLessThanOrEqual(120);

    const viaMcp = await tool(base, OWNER_A, "start_game", { campaignId: BUILT_IN_CAMPAIGN });
    expect(viaMcp.status, viaMcp.text).toBe(403);
    expect(json(viaMcp)["code"]).toBe("session_limit_reached");

    if (name === "durable") expect([await count("session"), await count("session_start")]).toEqual(before);

    const other = await startSession(base, OWNER_B, "member-campaign");
    expect(other.status, other.text).toBe(200);
  });
});

describe("S1.9 — parallel starts at N−1 admit exactly one", () => {
  it("leaves exactly one more session and ledger row", { timeout: 30_000 }, async () => {
    const limit = 5;
    const { base } = await start(await durableStorage(), { defaults: { packsLive: 25, sessionsPerMonth: limit } });
    for (let index = 0; index < limit - 1; index += 1) {
      expect((await startSession(base, OWNER_A)).status).toBe(200);
    }
    const answers = await Promise.all(Array.from({ length: limit }, () => startSession(base, OWNER_A)));
    const statuses = answers.map((answer) => answer.status).sort();
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status === 403)).toHaveLength(limit - 1);
    expect(await count("session")).toBe(limit);
    expect(await count("session_start")).toBe(limit);
  });
});

describe.each(STORAGES)("S1.10 — continuing play is never metered ($name)", ({ name, storage }) => {
  it("load, branch, resume and act all answer 200 at the limit and write no ledger row", async () => {
    const { base } = await start(await storage(), { defaults: { packsLive: 25, sessionsPerMonth: 1 } });
    const created = await startSession(base, OWNER_A);
    expect(created.status).toBe(200);
    const sessionId = json(created)["sessionId"] as string;
    const acted = await call(base, OWNER_A, "submit-action", { sessionId, actionId: "advance_ticks", params: { ticks: 1 } });
    expect(acted.status).toBe(200);
    const saved = await call(base, OWNER_A, "save-game", { sessionId });
    expect(saved.status).toBe(200);
    const saveId = json(saved)["saveId"] as string;
    expect((await startSession(base, OWNER_A)).status).toBe(403);
    const ledgerBefore = name === "durable" ? await count("session_start") : 0;

    expect((await call(base, OWNER_A, "load-game", { saveId })).status).toBe(200);
    expect((await call(base, OWNER_A, "branch-session", { sessionId, atActionCount: 0 })).status).toBe(200);
    expect((await call(base, OWNER_A, "resume-session", { sessionId })).status).toBe(200);
    const again = await call(base, OWNER_A, "submit-action", { sessionId, actionId: "advance_ticks", params: { ticks: 1 } });
    expect(again.status).toBe(200);

    if (name === "durable") expect(await count("session_start")).toBe(ledgerBefore);
  });
});

describe("S1.11 — a start that cannot read its limit is refused as quota_unavailable", () => {
  it("answers 503 quota_unavailable and creates no session when the limit table is unreadable", async () => {
    const { base } = await start(await durableStorage());
    await rows("alter table account_limit rename to account_limit_hidden");
    const refused = await startSession(base, OWNER_A);
    expect(refused.status, refused.text).toBe(503);
    expect(json(refused)["code"]).toBe("quota_unavailable");
    await rows("alter table account_limit_hidden rename to account_limit");
    expect(await count("session")).toBe(0);
  });

  it("answers 503 quota_unavailable when the store is unreachable", { timeout: 20_000 }, async () => {
    const unreachable: StorageProfile = {
      kind: "durable",
      store: {
        ...configurationFor("s1_unreachable" as never),
        connection: {
          ...connectionFor("s1_unreachable" as never),
          connectionString: "postgresql://game_service:game_service@127.0.0.1:1/game_service",
          connectTimeoutMs: 500,
        },
      },
    };
    const { base } = await start(unreachable);
    const refused = await startSession(base, OWNER_A);
    expect(refused.status, refused.text).toBe(503);
    expect(json(refused)["code"]).toBe("quota_unavailable");
  });
});
