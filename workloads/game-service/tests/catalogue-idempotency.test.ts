/**
 * G4 S5 — a retried start counts once (`design/g4/30-slices.md`, S5). An HTTP `create-session` that
 * carries an `Idempotency-Key` answers a retry with the first session instead of starting another,
 * so a network retry never spends the player's month twice (invariant 152). MCP takes no key.
 */
import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import type { CatalogueSettings, OwnerKey, StorageProfile, WorkloadConfiguration, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN, newCampaignPack } from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, TEST_CATALOGUE, TEST_HANDOFF } from "./support/handoff.js";

const OWNER_A: OwnerKey = { issuer: "https://issuer-a.test", subject: "member-a-7d31" };
const OWNER_B: OwnerKey = { issuer: "https://issuer-b.test", subject: "member-b-2f88" };
const KEY = "start-2026-12-04-0001";

let workloads: WorkloadProcess[] = [];
let schema: TestSchema | undefined;

afterEach(async () => {
  for (const running of workloads) await running.shutdown();
  workloads = [];
  await schema?.drop();
  schema = undefined;
});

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

async function start(storage: StorageProfile, sessionsPerMonth = 25): Promise<string> {
  const started = await startWorkload(configuration(storage, { defaults: { packsLive: 25, sessionsPerMonth } }));
  if (!started.ok) throw new Error(`startWorkload failed: ${JSON.stringify(started.error)}`);
  workloads.push(started.value);
  return `http://127.0.0.1:${started.value.listening.port}`;
}

interface Answer {
  readonly status: number;
  readonly text: string;
}

async function send(base: string, owner: OwnerKey, path: string, body: unknown, key?: string): Promise<Answer> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [ASSERTION_HEADER]: assertionFor("POST", path, owner),
      ...(key === undefined ? {} : { "idempotency-key": key }),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

const call = (base: string, owner: OwnerKey, operation: string, body: unknown, key?: string): Promise<Answer> =>
  send(base, owner, `/v1/${operation}`, body, key);

const tool = (base: string, owner: OwnerKey, name: string, args: unknown, key?: string): Promise<Answer> =>
  send(base, owner, "/mcp/call-tool", { name, arguments: args }, key);

const startSession = (base: string, owner: OwnerKey, key?: string, campaignId: string = BUILT_IN_CAMPAIGN): Promise<Answer> =>
  call(base, owner, "create-session", { campaignId }, key);

function json(answer: Answer): Record<string, unknown> {
  return JSON.parse(answer.text) as Record<string, unknown>;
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

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durableStorage },
];

describe.each(STORAGES)("S5.1 — a retry answers the first session and counts once ($name)", ({ name, storage }) => {
  it("answers the same session id and its current scene, writes nothing, and spends one start", async () => {
    const base = await start(await storage(), 2);
    const first = await startSession(base, OWNER_A, KEY);
    expect(first.status, first.text).toBe(200);
    const sessionId = json(first)["sessionId"] as string;
    const acted = await call(base, OWNER_A, "submit-action", { sessionId, actionId: "advance_ticks", params: { ticks: 1 } });
    expect(acted.status, acted.text).toBe(200);

    const before = name === "durable" ? { sessions: await rows("select * from session"), ledger: await count("session_start") } : undefined;
    const retry = await startSession(base, OWNER_A, KEY);
    expect(retry.status, retry.text).toBe(200);
    expect(json(retry)["sessionId"]).toBe(sessionId);
    const resumed = await call(base, OWNER_A, "resume-session", { sessionId });
    expect(resumed.status, resumed.text).toBe(200);
    expect(json(retry)["scene"]).toEqual(json(resumed));
    expect(json(retry)["scene"]).not.toEqual(json(first)["scene"]);
    if (before !== undefined) {
      expect(await rows("select * from session")).toEqual(before.sessions);
      expect(await count("session_start")).toBe(before.ledger);
    }

    // The limit is two: the replay spent nothing, so one fresh start remains.
    expect((await startSession(base, OWNER_A)).status).toBe(200);
    const refused = await startSession(base, OWNER_A);
    expect(refused.status, refused.text).toBe(403);
    // At the limit a retry still answers the first session.
    const late = await startSession(base, OWNER_A, KEY);
    expect(late.status, late.text).toBe(200);
    expect(json(late)["sessionId"]).toBe(sessionId);
  });
});

describe.each(STORAGES)("S5.2 — the same key with another campaign is refused ($name)", ({ name, storage }) => {
  it("answers 409 idempotency_key_reused and writes nothing", async () => {
    const base = await start(await storage());
    const uploaded = await fetch(`${base}/account/packs`, {
      method: "POST",
      headers: { "content-type": "application/json", [ASSERTION_HEADER]: assertionFor("POST", "/account/packs", OWNER_A) },
      body: JSON.stringify(newCampaignPack()),
    });
    expect(uploaded.status).toBe(201);
    expect((await startSession(base, OWNER_A, KEY)).status).toBe(200);
    const before = name === "durable" ? [await count("session"), await count("session_start")] : [];

    const reused = await startSession(base, OWNER_A, KEY, "member-campaign");
    expect(reused.status, reused.text).toBe(409);
    expect(json(reused)["code"]).toBe("idempotency_key_reused");
    if (name === "durable") expect([await count("session"), await count("session_start")]).toEqual(before);
  });
});

describe.each(STORAGES)("S5.3 — a malformed key is refused before anything else ($name)", ({ name, storage }) => {
  it.each([
    ["empty", ""],
    ["longer than 200 characters", "k".repeat(201)],
    ["not printable ASCII", "café"],
    ["a control character", "a\tb"],
  ])("answers 400 idempotency_key_malformed for a key that is %s", async (_label, key) => {
    const base = await start(await storage());
    const refused = await startSession(base, OWNER_A, key);
    expect(refused.status, refused.text).toBe(400);
    expect(json(refused)["code"]).toBe("idempotency_key_malformed");
    if (name === "durable") expect([await count("session"), await count("session_start")]).toEqual([0, 0]);
  });

  it("accepts a key of exactly 200 printable characters", async () => {
    const base = await start(await storage());
    expect((await startSession(base, OWNER_A, "~".repeat(200))).status).toBe(200);
  });
});

describe("S5.4 — a retry racing its original leaves one session", () => {
  it("writes one session and one ledger row, and both answers name it", { timeout: 30_000 }, async () => {
    const base = await start(await durableStorage());
    const answers = await Promise.all(Array.from({ length: 4 }, () => startSession(base, OWNER_A, KEY)));
    for (const answer of answers) expect(answer.status, answer.text).toBe(200);
    const ids = new Set(answers.map((answer) => json(answer)["sessionId"]));
    expect(ids.size).toBe(1);
    expect(await count("session")).toBe(1);
    expect(await count("session_start")).toBe(1);
    const [row] = await rows("select session_id, idempotency_key from session_start");
    expect(row).toEqual({ session_id: [...ids][0], idempotency_key: KEY });
  });
});

describe.each(STORAGES)("S5.5 — the same key from two accounts starts two sessions ($name)", ({ name, storage }) => {
  it("keys are scoped to the account", async () => {
    const base = await start(await storage());
    const a = await startSession(base, OWNER_A, KEY);
    const b = await startSession(base, OWNER_B, KEY);
    expect(a.status, a.text).toBe(200);
    expect(b.status, b.text).toBe(200);
    expect(json(a)["sessionId"]).not.toBe(json(b)["sessionId"]);
    if (name === "durable") expect(await count("session_start")).toBe(2);
  });
});

describe.each(STORAGES)("S5.6 — MCP takes no key, and no other operation reads it ($name)", ({ name, storage }) => {
  it("two identical MCP starts carrying the header count twice", async () => {
    const base = await start(await storage(), 2);
    const first = await tool(base, OWNER_A, "start_game", { campaignId: BUILT_IN_CAMPAIGN }, KEY);
    const second = await tool(base, OWNER_A, "start_game", { campaignId: BUILT_IN_CAMPAIGN }, KEY);
    expect(first.status, first.text).toBe(200);
    expect(second.status, second.text).toBe(200);
    expect(json(first)["sessionId"]).not.toBe(json(second)["sessionId"]);
    if (name === "durable") expect(await count("session_start")).toBe(2);
    const refused = await tool(base, OWNER_A, "start_game", { campaignId: BUILT_IN_CAMPAIGN }, KEY);
    expect(refused.status, refused.text).toBe(403);
  });

  it("a malformed key on MCP or on another HTTP operation is ignored", async () => {
    const base = await start(await storage());
    const viaMcp = await tool(base, OWNER_A, "start_game", { campaignId: BUILT_IN_CAMPAIGN }, "");
    expect(viaMcp.status, viaMcp.text).toBe(200);
    const sessionId = json(viaMcp)["sessionId"] as string;
    const resumed = await call(base, OWNER_A, "resume-session", { sessionId }, "");
    expect(resumed.status, resumed.text).toBe(200);
    const listed = await call(base, OWNER_A, "list-campaigns", {}, "k".repeat(500));
    expect(listed.status, listed.text).toBe(200);
  });
});
