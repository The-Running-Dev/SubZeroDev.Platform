/**
 * G4 S10 — a member reports a pack to the owner (`design/g4/30-slices.md`, S10).
 * `POST /account/packs/{packId}/reports` records a report and answers its id (S10.1); the same
 * member reporting the same pack and version again answers the first id (S10.2, invariant 159); a
 * blank or overlong text is `report_malformed` and a pack — or version — that never existed is
 * `unknown_pack` (S10.3); and no report changes any pack, pointer, limit or suspension (S10.4).
 * `GET /account/owner/reports` lists them for the owner; to anyone else it is unrouted (S7.3,
 * `catalogue-owner.test.ts`).
 */
import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import type { OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN, newCampaignPack } from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, TEST_CATALOGUE, TEST_CATALOGUE_OWNER, TEST_HANDOFF } from "./support/handoff.js";

const MEMBERS_ISSUER = "https://members.test";
const MEMBER_A: OwnerKey = { issuer: MEMBERS_ISSUER, subject: "member-a-5c19" };
const PLAYER: OwnerKey = { issuer: MEMBERS_ISSUER, subject: "player-e83a" };
const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const PACK = "new-campaign-pack";
const REPORTS = "/account/owner/reports";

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

async function start(storage: StorageProfile): Promise<string> {
  const started = await startWorkload({
    listen: { host: "127.0.0.1", port: 0 },
    determinism: { kind: "default" },
    otlpEndpoint: null,
    handoff: TEST_HANDOFF,
    catalogue: TEST_CATALOGUE,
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
const reportPath = (packId: string): string => `/account/packs/${encodeURIComponent(packId)}/reports`;
const report = (base: string, reporter: OwnerKey, packId: string, body: unknown): Promise<Answer> =>
  call(base, reporter, "POST", reportPath(packId), body);

interface Listed {
  readonly reportId: string;
  readonly packId: string;
  readonly version: string | null;
  readonly reporter: OwnerKey;
  readonly text: string;
  readonly reportedAt: string;
}

async function listed(base: string): Promise<Listed[]> {
  const answer = await call(base, TEST_CATALOGUE_OWNER, "GET", REPORTS);
  expect(answer.status, answer.text).toBe(200);
  const body = json(answer);
  expect(Object.keys(body)).toEqual(["reports"]);
  return body["reports"] as Listed[];
}

async function published(base: string): Promise<void> {
  const answer = await call(base, MEMBER_A, "POST", "/account/packs", newCampaignPack());
  expect(answer.status, answer.text).toBe(201);
}

function expectRefused(answer: Answer, status: number, code: string): void {
  expect(answer.status, answer.text).toBe(status);
  expect(json(answer)).toEqual({ code, correlation: expect.any(String) });
}

async function rows(sql: string): Promise<Record<string, unknown>[]> {
  if (schema === undefined) throw new Error("no durable schema");
  const raw = await RawSchemaClient.connect(schema.schema);
  try {
    return (await raw.query(sql)).rows as Record<string, unknown>[];
  } finally {
    await raw.close();
  }
}

/** Every G4 row a report must leave alone (S10.4), table by table. */
async function catalogueRows(): Promise<Record<string, unknown>> {
  const tables = ["pack", "pack_version", "catalogue_change", "content_epoch", "campaign_pointer", "account_limit", "publishing_suspension"];
  const out: Record<string, unknown> = {};
  for (const table of tables) out[table] = await rows(`select * from ${table} order by 1, 2, 3`);
  return out;
}

// ---------------------------------------------------------------------------------------------

describe.each(STORAGES)("G4 S10 on $name storage", ({ name, storage }) => {
  it("S10.1: a report answers 201 with its id, and the owner's list shows it", async () => {
    const base = await start(await storage());
    await published(base);

    const before = Date.now();
    const first = await report(base, PLAYER, PACK, { version: "1.0.0", text: "Spoils the twist in the first scene." });
    const second = await report(base, PLAYER, PACK, { text: "The whole pack, not one version." });
    const after = Date.now();
    expect(first.status, first.text).toBe(201);
    expect(second.status, second.text).toBe(201);
    expect(Object.keys(json(first))).toEqual(["reportId"]);
    const firstId = json(first)["reportId"] as string;
    const secondId = json(second)["reportId"] as string;
    expect(firstId).toMatch(/\S/);
    expect(secondId).not.toBe(firstId);

    // Oldest first; two reports in one millisecond fall back to id order, so the order is not pinned here.
    const reports = await listed(base);
    expect(reports).toHaveLength(2);
    expect(reports).toEqual(expect.arrayContaining([
      { reportId: firstId, packId: PACK, version: "1.0.0", reporter: PLAYER, text: "Spoils the twist in the first scene.", reportedAt: expect.any(String) },
      { reportId: secondId, packId: PACK, version: null, reporter: PLAYER, text: "The whole pack, not one version.", reportedAt: expect.any(String) },
    ]));
    for (const entry of reports) {
      const at = Date.parse(entry.reportedAt);
      expect(new Date(at).toISOString()).toBe(entry.reportedAt);
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(after);
    }
    if (name === "durable") expect(await rows("select count(*)::int as n from pack_report")).toEqual([{ n: 2 }]);
  });

  it("S10.1: a taken-down pack can still be reported, and the publisher can report their own", async () => {
    const base = await start(await storage());
    await published(base);
    const taken = await call(base, TEST_CATALOGUE_OWNER, "POST", `/account/owner/packs/${PACK}/take-down`);
    expect(taken.status, taken.text).toBe(200);
    expect((await report(base, PLAYER, PACK, { text: "Still worth knowing." })).status).toBe(201);
    expect((await report(base, MEMBER_A, PACK, { text: "My own pack." })).status).toBe(201);
    const reporters = (await listed(base)).map((entry) => entry.reporter);
    expect(reporters).toHaveLength(2);
    expect(reporters).toEqual(expect.arrayContaining([PLAYER, MEMBER_A]));
  });

  it("S10.2: the same member, pack and version again answers 200 with the first id; the list shows one", async () => {
    const base = await start(await storage());
    await published(base);
    const first = await report(base, PLAYER, PACK, { version: "1.0.0", text: "First words." });
    expect(first.status).toBe(201);
    const firstId = json(first)["reportId"];
    const [firstEntry] = await listed(base);

    const repeat = await report(base, PLAYER, PACK, { version: "1.0.0", text: "Different words this time." });
    expect(repeat.status, repeat.text).toBe(200);
    expect(json(repeat)).toEqual({ reportId: firstId });
    // The first report stands: its text and time are not overwritten.
    expect(await listed(base)).toEqual([firstEntry]);

    // Another member is a report of their own.
    expect((await report(base, MEMBER_A, PACK, { version: "1.0.0", text: "Me too." })).status).toBe(201);
    expect(await listed(base)).toHaveLength(2);
    if (name === "durable") expect(await rows("select count(*)::int as n from pack_report")).toEqual([{ n: 2 }]);
  });

  it("S10.3: a blank, overlong or malformed body is report_malformed and writes nothing", async () => {
    const base = await start(await storage());
    await published(base);
    const malformed: readonly unknown[] = [
      { text: "" },
      { text: "   \n\t" },
      { text: "x".repeat(2001) },
      { text: "\u{1F4A5}".repeat(2001) },
      {},
      { version: "1.0.0" },
      { text: 7 },
      { text: null },
      { text: "fine", version: 1 },
      { text: "fine", version: null },
      { text: "fine", reason: "spam" },
      ["fine"],
      "\"fine\"",
      "null",
      "{not json",
      "",
    ];
    for (const body of malformed) {
      expectRefused(await report(base, PLAYER, PACK, body), 400, "report_malformed");
    }
    // A malformed body to an unknown pack is still malformed: the body is read first.
    expectRefused(await report(base, PLAYER, "no-such-pack", { text: "" }), 400, "report_malformed");
    expect(await listed(base)).toEqual([]);

    // The bounds themselves are accepted: 2000 characters, counted as characters.
    expect((await report(base, PLAYER, PACK, { text: "\u{1F4A5}".repeat(2000) })).status).toBe(201);
    expect((await report(base, MEMBER_A, PACK, { text: "x" })).status).toBe(201);
  });

  it("S10.3: an unknown pack, or a version the pack never had, is unknown_pack", async () => {
    const base = await start(await storage());
    await published(base);
    expectRefused(await report(base, PLAYER, "no-such-pack", { text: "Where is it?" }), 404, "unknown_pack");
    expectRefused(await report(base, PLAYER, PACK, { version: "9.9.9", text: "Wrong version." }), 404, "unknown_pack");
    // A built-in campaign has no pack row.
    expectRefused(await report(base, PLAYER, BUILT_IN_CAMPAIGN, { text: "The built-in." }), 404, "unknown_pack");
    expect(await listed(base)).toEqual([]);
  });

  it("S10.3: other methods on the report route are an unknown operation", async () => {
    const base = await start(await storage());
    await published(base);
    for (const method of ["GET", "PUT", "DELETE"]) {
      const answer = await call(base, PLAYER, method, reportPath(PACK));
      expect(answer.status, method).not.toBe(201);
      expect(json(answer)["code"]).toBe("unknown_operation");
    }
    const ownerPost = await call(base, TEST_CATALOGUE_OWNER, "POST", REPORTS, {});
    expect(json(ownerPost)["code"]).toBe("unknown_operation");
  });

  it("S10.4: no report changes any pack, pointer, limit or suspension", async () => {
    const base = await start(await storage());
    await published(base);
    const limited = await call(base, TEST_CATALOGUE_OWNER, "PUT", "/account/owner/accounts/limits", { ...MEMBER_A, packsLive: 3, sessionsPerMonth: null });
    expect(limited.status).toBe(204);
    const suspended = await call(base, TEST_CATALOGUE_OWNER, "PUT", "/account/owner/accounts/suspension", { ...PLAYER, suspended: true });
    expect(suspended.status).toBe(204);

    const listingBefore = (await call(base, TEST_CATALOGUE_OWNER, "GET", "/account/owner/packs")).text;
    const rowsBefore = name === "durable" ? await catalogueRows() : undefined;

    for (let i = 0; i < 3; i += 1) {
      expect((await report(base, PLAYER, PACK, { version: "1.0.0", text: `Report ${i}` })).status).toBe(i === 0 ? 201 : 200);
    }
    expect((await report(base, MEMBER_A, PACK, { text: "Mine." })).status).toBe(201);

    expect((await call(base, TEST_CATALOGUE_OWNER, "GET", "/account/owner/packs")).text).toBe(listingBefore);
    if (name === "durable") expect(await catalogueRows()).toEqual(rowsBefore);
    // The reported pack still serves.
    expect((await call(base, MEMBER_A, "POST", "/v1/create-session", { campaignId: "member-campaign" })).status).toBe(200);
  });
});
