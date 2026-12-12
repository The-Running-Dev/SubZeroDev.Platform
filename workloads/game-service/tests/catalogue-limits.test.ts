/**
 * G4 S9 — the owner sets one account's limits and stops it publishing (`design/g4/30-slices.md`, S9).
 * `PUT /account/owner/accounts/suspension` refuses the account's uploads and nothing else (S9.1,
 * S9.2, invariant 156); `PUT /account/owner/accounts/limits` overrides either limit for the next
 * upload or fresh start, and both members `null` deletes the override (S9.3, S9.4); a malformed body
 * is `request_malformed` (S9.5); and deleting an account leaves every G4 row (S9.6, invariant 163).
 */
import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import type { CatalogueSettings, OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN, newCampaignPack, overridePack } from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, TEST_CATALOGUE, TEST_CATALOGUE_OWNER, TEST_HANDOFF } from "./support/handoff.js";

const MEMBERS_ISSUER = "https://members.test";
const MEMBER_A: OwnerKey = { issuer: MEMBERS_ISSUER, subject: "member-a-5c19" };
const PLAYER: OwnerKey = { issuer: MEMBERS_ISSUER, subject: "player-e83a" };
const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const SUSPENSION = "/account/owner/accounts/suspension";
const LIMITS = "/account/owner/accounts/limits";

let workloads: WorkloadProcess[] = [];
let schema: TestSchema | undefined;

afterEach(async () => {
  for (const running of workloads) await running.shutdown();
  workloads = [];
  await schema?.drop();
  schema = undefined;
});

async function durableStorage(): Promise<StorageProfile> {
  schema = await createTestSchema();
  return { kind: "durable", store: configurationFor(schema.schema) };
}

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durableStorage },
];

async function start(storage: StorageProfile, catalogue: CatalogueSettings = TEST_CATALOGUE): Promise<string> {
  const started = await startWorkload({
    listen: { host: "127.0.0.1", port: 0 },
    determinism: { kind: "default" },
    otlpEndpoint: null,
    handoff: TEST_HANDOFF,
    catalogue,
    storage,
  });
  if (!started.ok) throw new Error(`startWorkload failed: ${JSON.stringify(started.error)}`);
  workloads.push(started.value);
  return `http://127.0.0.1:${started.value.listening.port}`;
}

interface Answer {
  readonly status: number;
  readonly text: string;
}

/** `body` is sent as given when it is a string, so a test can send what is not JSON. */
async function call(base: string, principal: OwnerKey, method: string, path: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { [ASSERTION_HEADER]: assertionFor(method, path, principal), traceparent: TRACEPARENT };
  if (body !== undefined) headers["content-type"] = "application/json";
  const sent = body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) };
  const response = await fetch(`${base}${path}`, { method, headers, ...sent });
  return { status: response.status, text: await response.text() };
}

const json = (answer: Answer): Record<string, unknown> => JSON.parse(answer.text) as Record<string, unknown>;
const upload = (base: string, publisher: OwnerKey, pack: unknown): Promise<Answer> => call(base, publisher, "POST", "/account/packs", pack);
const fresh = (base: string, player: OwnerKey, campaignId = BUILT_IN_CAMPAIGN): Promise<Answer> =>
  call(base, player, "POST", "/v1/create-session", { campaignId });

async function suspend(base: string, account: OwnerKey, suspended: boolean): Promise<void> {
  const answer = await call(base, TEST_CATALOGUE_OWNER, "PUT", SUSPENSION, { ...account, suspended });
  expect(answer.status, answer.text).toBe(204);
  expect(answer.text).toBe("");
}

async function limit(base: string, account: OwnerKey, packsLive: number | null, sessionsPerMonth: number | null): Promise<void> {
  const answer = await call(base, TEST_CATALOGUE_OWNER, "PUT", LIMITS, { ...account, packsLive, sessionsPerMonth });
  expect(answer.status, answer.text).toBe(204);
  expect(answer.text).toBe("");
}

function expectRefused(answer: Answer, status: number, code: string): void {
  expect(answer.status, answer.text).toBe(status);
  const body = json(answer);
  expect(body["code"]).toBe(code);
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

async function countOf(table: string, owner?: OwnerKey): Promise<number> {
  const [row] = owner === undefined
    ? await rows(`select count(*)::int as n from ${table}`)
    : await rows(`select count(*)::int as n from ${table} where owner_issuer = $1 and owner_subject = $2`, [owner.issuer, owner.subject]);
  return Number(row!["n"]);
}

// ---------------------------------------------------------------------------------------------

describe.each(STORAGES)("G4 S9 on $name storage", ({ name, storage }) => {
  it("S9.1: a suspended account's upload is refused; its live pack serves and its starts count", async () => {
    const base = await start(await storage());
    expect((await upload(base, MEMBER_A, newCampaignPack())).status).toBe(201);
    await suspend(base, MEMBER_A, true);
    const versionsBefore = name === "durable" ? await countOf("pack_version") : 0;

    const refused = await upload(base, MEMBER_A, newCampaignPack({ version: "1.1.0" }));
    expectRefused(refused, 403, "publishing_suspended");
    expect(Object.keys(json(refused)).sort()).toEqual(["code", "correlation"]);
    expectRefused(await upload(base, MEMBER_A, overridePack()), 403, "publishing_suspended");
    // A repeat suspension is the same row.
    await suspend(base, MEMBER_A, true);

    // Its live pack keeps serving, to anyone, and its own fresh starts are allowed and counted.
    expect((await fresh(base, PLAYER, "member-campaign")).status).toBe(200);
    const startsBefore = name === "durable" ? await countOf("session_start", MEMBER_A) : 0;
    expect((await fresh(base, MEMBER_A, "member-campaign")).status).toBe(200);
    if (name === "durable") {
      expect(await countOf("session_start", MEMBER_A)).toBe(startsBefore + 1);
      expect(await countOf("pack_version")).toBe(versionsBefore);
      expect(await countOf("publishing_suspension")).toBe(1);
    }
  });

  it("S9.1: a suspension does not stop the account playing up to its limit, nor past it", async () => {
    const base = await start(await storage(), { ...TEST_CATALOGUE, defaults: { packsLive: 25, sessionsPerMonth: 1 } });
    await suspend(base, MEMBER_A, true);
    expect((await fresh(base, MEMBER_A)).status).toBe(200);
    expectRefused(await fresh(base, MEMBER_A), 403, "session_limit_reached");
  });

  it("S9.2: lifting the suspension lets the account upload again", async () => {
    const base = await start(await storage());
    await suspend(base, MEMBER_A, true);
    expectRefused(await upload(base, MEMBER_A, newCampaignPack()), 403, "publishing_suspended");
    await suspend(base, MEMBER_A, false);
    // A repeat lift is a no-op.
    await suspend(base, MEMBER_A, false);
    expect((await upload(base, MEMBER_A, newCampaignPack())).status).toBe(201);
    if (name === "durable") expect(await countOf("publishing_suspension")).toBe(0);
  });

  it("S9.3: a sessions_per_month override applies to the next fresh start; both null deletes it", async () => {
    const base = await start(await storage());
    await limit(base, MEMBER_A, null, 1);
    if (name === "durable") {
      expect(await rows("select packs_live, sessions_per_month from account_limit")).toEqual([{ packs_live: null, sessions_per_month: 1 }]);
    }
    expect((await fresh(base, MEMBER_A)).status).toBe(200);
    expectRefused(await fresh(base, MEMBER_A), 403, "session_limit_reached");
    // Another account keeps the default.
    expect((await fresh(base, PLAYER)).status).toBe(200);

    await limit(base, MEMBER_A, null, 2);
    expect((await fresh(base, MEMBER_A)).status).toBe(200);
    expectRefused(await fresh(base, MEMBER_A), 403, "session_limit_reached");

    await limit(base, MEMBER_A, null, null);
    if (name === "durable") expect(await countOf("account_limit")).toBe(0);
    expect((await fresh(base, MEMBER_A)).status).toBe(200);
  });

  it("S9.4: a packs_live override applies to the next upload, the owner's own included", async () => {
    const base = await start(await storage());
    await limit(base, MEMBER_A, 1, null);
    expect((await upload(base, MEMBER_A, newCampaignPack())).status).toBe(201);
    const over = await upload(base, MEMBER_A, newCampaignPack({ id: "second-pack", campaignId: "second-campaign" }));
    expectRefused(over, 403, "pack_limit_reached");
    expect(json(over)["limit"]).toBe(1);
    // A new version of a live pack does not raise the count (invariant 149).
    expect((await upload(base, MEMBER_A, newCampaignPack({ version: "1.1.0" }))).status).toBe(201);

    await limit(base, MEMBER_A, 2, null);
    expect((await upload(base, MEMBER_A, newCampaignPack({ id: "second-pack", campaignId: "second-campaign" }))).status).toBe(201);

    await limit(base, TEST_CATALOGUE_OWNER, 0, null);
    const ownerOver = await upload(base, TEST_CATALOGUE_OWNER, overridePack());
    expectRefused(ownerOver, 403, "pack_limit_reached");
    expect(json(ownerOver)["limit"]).toBe(0);
    // The override's null member keeps the default.
    expect((await fresh(base, TEST_CATALOGUE_OWNER)).status).toBe(200);
  });

  it("S9.5: a malformed body is request_malformed and writes nothing", async () => {
    const base = await start(await storage());
    const malformed: ReadonlyArray<{ path: string; body: unknown }> = [
      { path: LIMITS, body: { ...MEMBER_A, packsLive: -1, sessionsPerMonth: null } },
      { path: LIMITS, body: { ...MEMBER_A, packsLive: null, sessionsPerMonth: -5 } },
      { path: LIMITS, body: { ...MEMBER_A, packsLive: 1.5, sessionsPerMonth: null } },
      { path: LIMITS, body: { ...MEMBER_A, packsLive: "3", sessionsPerMonth: null } },
      { path: LIMITS, body: { ...MEMBER_A, packsLive: 2_147_483_648, sessionsPerMonth: null } },
      { path: LIMITS, body: { subject: MEMBER_A.subject, packsLive: 1, sessionsPerMonth: null } },
      { path: LIMITS, body: { issuer: MEMBER_A.issuer, packsLive: 1, sessionsPerMonth: null } },
      { path: LIMITS, body: { ...MEMBER_A, subject: "", packsLive: 1, sessionsPerMonth: null } },
      { path: LIMITS, body: { ...MEMBER_A, packsLive: 1 } },
      { path: LIMITS, body: { ...MEMBER_A, packsLive: 1, sessionsPerMonth: null, plan: "gold" } },
      { path: LIMITS, body: "{not json" },
      { path: LIMITS, body: [MEMBER_A] },
      { path: SUSPENSION, body: { ...MEMBER_A, suspended: "yes" } },
      { path: SUSPENSION, body: { subject: MEMBER_A.subject, suspended: true } },
      { path: SUSPENSION, body: { issuer: MEMBER_A.issuer, suspended: true } },
      { path: SUSPENSION, body: { ...MEMBER_A } },
      { path: SUSPENSION, body: { ...MEMBER_A, suspended: true, reason: "spam" } },
      { path: SUSPENSION, body: "" },
    ];
    for (const { path, body } of malformed) {
      const answer = await call(base, TEST_CATALOGUE_OWNER, "PUT", path, body);
      expect({ path, body, status: answer.status, code: json(answer)["code"] }).toEqual({ path, body, status: 400, code: "request_malformed" });
      expect(Object.keys(json(answer)).sort()).toEqual(["code", "correlation"]);
    }
    // Nothing was written: the account still publishes and plays at the defaults.
    expect((await upload(base, MEMBER_A, newCampaignPack())).status).toBe(201);
    if (name === "durable") {
      expect(await countOf("account_limit")).toBe(0);
      expect(await countOf("publishing_suspension")).toBe(0);
    }
  });

  it("S9.5: the owner's other methods on these routes are an unknown operation", async () => {
    const base = await start(await storage());
    for (const [method, path] of [["GET", SUSPENSION], ["POST", LIMITS], ["DELETE", SUSPENSION]] as const) {
      const answer = await call(base, TEST_CATALOGUE_OWNER, method, path);
      expect(answer.status, `${method} ${path}`).not.toBe(204);
      expect(json(answer)["code"]).toBe("unknown_operation");
    }
  });

  it("S9.6: deleting an account leaves every G4 row; its pack serves and its ledger counts", async () => {
    const base = await start(await storage(), { ...TEST_CATALOGUE, defaults: { packsLive: 25, sessionsPerMonth: 2 } });
    expect((await upload(base, MEMBER_A, newCampaignPack())).status).toBe(201);
    const started = await fresh(base, MEMBER_A, "member-campaign");
    expect(started.status).toBe(200);
    const sessionId = json(started)["sessionId"] as string;
    expect((await call(base, MEMBER_A, "POST", "/v1/save-game", { sessionId })).status).toBe(200);
    expect((await fresh(base, MEMBER_A)).status).toBe(200);
    await limit(base, MEMBER_A, 3, null);
    await suspend(base, MEMBER_A, true);
    const g4Tables = ["pack", "pack_version", "content_epoch", "campaign_pointer", "catalogue_change", "account_limit", "publishing_suspension"];
    const before = name === "durable" ? await Promise.all(g4Tables.map((table) => countOf(table))) : [];
    if (name === "durable") expect(await countOf("session_start", MEMBER_A)).toBe(2);

    const deleted = await call(base, MEMBER_A, "DELETE", "/account");
    expect(deleted.status, deleted.text).toBe(204);

    const saves = await call(base, MEMBER_A, "GET", "/account/saves");
    expect(json(saves)["saves"]).toEqual([]);
    // Its pack keeps serving to everyone else.
    expect((await fresh(base, PLAYER, "member-campaign")).status).toBe(200);
    // Its two starts this month still count: a third is refused.
    expectRefused(await fresh(base, MEMBER_A), 403, "session_limit_reached");
    // Its suspension stands.
    expectRefused(await upload(base, MEMBER_A, overridePack()), 403, "publishing_suspended");
    if (name === "durable") {
      expect(await Promise.all(g4Tables.map((table) => countOf(table)))).toEqual(before);
      expect(await countOf("session_start", MEMBER_A)).toBe(2);
      for (const table of ["session", "save", "profile"]) expect(await countOf(table, MEMBER_A)).toBe(0);
    }
  });
});
