/**
 * G5 S8 — a member sees their usage against their limits (`design/30-slices.md`, S8).
 */
import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import { createInMemoryLedger } from "../src/catalogue-store.js";
import type { OwnerKey, StartGuard, StorageProfile, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN, overridePack } from "./fixtures/packs.js";
import type { PackBody } from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, TEST_CATALOGUE, TEST_CATALOGUE_OWNER, TEST_HANDOFF } from "./support/handoff.js";

const ISSUER = "https://members.test";
const A: OwnerKey = { issuer: ISSUER, subject: "publisher-a" };
const B: OwnerKey = { issuer: ISSUER, subject: "named-b" };
const C: OwnerKey = { issuer: ISSUER, subject: "member-c" };
const D: OwnerKey = { issuer: ISSUER, subject: "publisher-d" };

let workloads: WorkloadProcess[] = [];
let schema: TestSchema | undefined;
let clients: RawSchemaClient[] = [];

afterEach(async () => {
  for (const running of workloads) await running.shutdown();
  workloads = [];
  for (const client of clients) await client.close();
  clients = [];
  await schema?.drop();
  schema = undefined;
});

async function durable(): Promise<StorageProfile> {
  schema ??= await createTestSchema();
  return { kind: "durable", store: configurationFor(schema.schema) };
}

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

async function call(base: string, owner: OwnerKey, method: string, path: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", [ASSERTION_HEADER]: assertionFor(method, path, owner) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, text, body: text === "" ? {} : JSON.parse(text) };
}

const PUBLIC = { kind: "public" };
async function published(base: string, owner: OwnerKey, pack: PackBody, visibility: unknown): Promise<void> {
  const path = `/account/packs/${pack.id}/versions/${pack.version}`;
  const answer = await call(base, owner, "PUT", path, { pack, visibility });
  expect(answer.status, answer.text).toBe(201);
}
const usage = (base: string, owner: OwnerKey, query = "") => call(base, owner, "GET", `/account/usage${query}`);
const startOf = (base: string, viewer: OwnerKey, key?: string) => startWith(base, viewer, key);

async function startWith(base: string, viewer: OwnerKey, key?: string) {
  const response = await fetch(`${base}/v1/create-session`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [ASSERTION_HEADER]: assertionFor("POST", "/v1/create-session", viewer),
      ...(key === undefined ? {} : { "idempotency-key": key }),
    },
    body: JSON.stringify({ campaignId: BUILT_IN_CAMPAIGN }),
  });
  return { status: response.status, text: await response.text() };
}

const setLimits = async (base: string, account: OwnerKey, packsLive: number | null, sessionsPerMonth: number | null) => {
  const path = "/account/owner/accounts/limits";
  const set = await call(base, TEST_CATALOGUE_OWNER, "PUT", path, { ...account, packsLive, sessionsPerMonth });
  expect(set.status, set.text).toBeLessThan(300);
};

const nextMonth = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
};

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durable },
];

describe.each(STORAGES)("G5 S8 on $name storage", ({ storage }) => {
  it("S8.1, S8.3 and S8.4: the caller's own figures against the effective limits", async () => {
    const base = await start(await storage());
    for (const id of ["p", "q", "r"]) {
      await published(base, A, overridePack({ id, version: "1.0.0", campaignVersion: "1.1.0", startingCashCents: 100 }), PUBLIC);
    }
    for (let i = 0; i < 2; i += 1) expect((await startOf(base, A)).status).toBe(200);
    expect((await startOf(base, B)).status).toBe(200);
    await setLimits(base, A, 25, 300);

    const mine = await usage(base, A);
    expect(mine.status, mine.text).toBe(200);
    expect(mine.body).toEqual({
      packsLive: { used: 3, limit: 25 },
      sessionsThisMonth: { used: 2, limit: 300, resetsAt: nextMonth() },
    });
    expect((await usage(base, B, `?issuer=${A.issuer}&subject=${A.subject}`)).body.sessionsThisMonth.used).toBe(1);

    const down = await call(base, TEST_CATALOGUE_OWNER, "POST", "/account/owner/packs/p/take-down", undefined);
    expect(down.status, down.text).toBeLessThan(300);
    expect((await usage(base, A)).body.packsLive.used).toBe(2);
  });

  it("S8.6: a refused start reads as used equal to limit, and a retried key counts once", async () => {
    const base = await start(await storage());
    await setLimits(base, A, null, 2);
    expect((await startOf(base, A, "one")).status).toBe(200);
    expect((await startOf(base, A, "one")).status).toBe(200);
    expect((await usage(base, A)).body.sessionsThisMonth.used).toBe(1);
    expect((await startOf(base, A, "two")).status).toBe(200);
    expect((await startOf(base, A, "three")).status).not.toBe(200);
    expect((await usage(base, A)).body.sessionsThisMonth).toMatchObject({ used: 2, limit: 2 });
  });
});

describe("G5 S8 month rule and failures", () => {
  it("S8.2: a start in a month's last second counts in that month and not the next", () => {
    let now = new Date("2026-01-31T23:59:59Z");
    const ledger = createInMemoryLedger(() => now);
    ledger.start({ owner: A, campaignId: BUILT_IN_CAMPAIGN } as StartGuard, "s1", 10, () => {});
    expect(ledger.countThisMonth(A)).toBe(1);
    now = new Date("2026-02-01T00:00:00Z");
    expect(ledger.countThisMonth(A)).toBe(0);
  });

  it("S8.2 and S8.5: the database counts this month's rows only, and an unreadable store is never zero", async () => {
    const base = await start(await durable());
    expect((await startOf(base, A)).status).toBe(200);
    const client = await RawSchemaClient.connect(schema!.schema);
    clients.push(client);
    await client.query(
      "insert into session_start (tenant_id, session_id, owner_issuer, owner_subject, campaign_id, month, started_at) " +
        "select tenant_id, session_id || '-old', owner_issuer, owner_subject, campaign_id, month - interval '1 month', " +
        "started_at - interval '1 month' from session_start",
    );
    expect((await usage(base, A)).body.sessionsThisMonth.used).toBe(1);

    await client.query("alter table session_start rename to session_start_gone");
    const refused = await usage(base, A);
    expect(refused.status, refused.text).toBe(503);
    expect(refused.body.code).toBe("storage_failure");
  });
});
