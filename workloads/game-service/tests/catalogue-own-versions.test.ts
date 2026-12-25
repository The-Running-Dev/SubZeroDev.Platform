/**
 * G5 S9 — a member sees and labels their own versions (`design/30-slices.md`, S9).
 */
import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import type { OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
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

const codeOf = async (base: string, owner: OwnerKey): Promise<string> =>
  (await call(base, owner, "PUT", "/account/sharing-code")).body.sharingCode as string;

const put = (base: string, owner: OwnerKey, pack: PackBody, visibility: unknown) =>
  call(base, owner, "PUT", `/account/packs/${pack.id}/versions/${pack.version}`, { pack, visibility });
async function published(base: string, owner: OwnerKey, pack: PackBody, visibility: unknown): Promise<void> {
  const answer = await put(base, owner, pack, visibility);
  expect(answer.status, answer.text).toBe(201);
}

const startOf = (base: string, viewer: OwnerKey, campaignId: string = BUILT_IN_CAMPAIGN) =>
  call(base, viewer, "POST", "/v1/create-session", { campaignId });

const PUBLIC = { kind: "public" };
const version = (n: number, id = "p") =>
  overridePack({ id, version: `${n}.0.0`, campaignVersion: `1.${n}.0`, startingCashCents: n * 1000 });
const own = (base: string, owner: OwnerKey) => call(base, owner, "GET", "/account/packs");
const label = (base: string, owner: OwnerKey, packId: string, v: string, body: unknown) =>
  call(base, owner, "PUT", `/account/packs/${packId}/versions/${v}/deprecation`, body);
const takeDown = (base: string, packId: string) =>
  call(base, TEST_CATALOGUE_OWNER, "POST", `/account/owner/packs/${packId}/take-down`, undefined);

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durable },
];

describe.each(STORAGES)("G5 S9 on $name storage", ({ storage }) => {
  it("S9.1, S9.2 and S9.7: the caller's own packs, their labels and their take-downs", async () => {
    const base = await start(await storage());
    await published(base, A, version(1), PUBLIC);
    await published(base, A, version(2), PUBLIC);
    await published(base, B, version(1, "q"), PUBLIC);
    expect((await call(base, A, "PUT", "/account/packs/p/pin", { version: "1.0.0" })).status).toBe(200);

    const note = "é".repeat(500);
    expect((await label(base, A, "p", "1.0.0", { deprecated: true, note })).status).toBe(204);
    for (const bad of [{ deprecated: true, note: `${note}x` }, { deprecated: "yes" }, { deprecated: true, extra: 1 }, {}]) {
      const refused = await label(base, A, "p", "1.0.0", bad);
      expect([refused.status, refused.body.code]).toEqual([400, "request_malformed"]);
    }
    const listed = await own(base, A);
    expect(listed.status, listed.text).toBe(200);
    expect(listed.body.packs).toEqual([
      {
        packId: "p",
        visibility: PUBLIC,
        currentVersion: "1.0.0",
        pinnedVersion: "1.0.0",
        takenDownAt: null,
        versions: [
          { version: "1.0.0", publishSeq: expect.any(Number), deprecated: true, note },
          { version: "2.0.0", publishSeq: expect.any(Number), deprecated: false, note: null },
        ],
      },
    ]);

    expect((await label(base, A, "p", "1.0.0", { deprecated: false })).status).toBe(204);
    expect((await own(base, A)).body.packs[0].versions[0]).toMatchObject({ deprecated: false, note: null });

    expect((await takeDown(base, "p")).status).toBeLessThan(300);
    expect((await own(base, A)).body.packs[0].takenDownAt).toEqual(expect.any(String));
  });

  it("S9.3: a deprecated current version is still played and can be pinned", async () => {
    const base = await start(await storage());
    await published(base, A, version(1), PUBLIC);
    const before = await startOf(base, C);
    expect((await label(base, A, "p", "1.0.0", { deprecated: true })).status).toBe(204);
    expect((await startOf(base, C)).status).toBe(200);
    const running = await call(base, C, "POST", "/v1/get-scene", { sessionId: before.body.sessionId });
    expect(running.status, running.text).toBe(200);
    expect((await call(base, A, "PUT", "/account/packs/p/pin", { version: "1.0.0" })).status).toBe(200);
  });

  it("S9.6: unknown versions and foreign packs are refused; suspension does not stop a label", async () => {
    const base = await start(await storage());
    await published(base, A, version(1), PUBLIC);
    expect((await label(base, A, "p", "9.0.0", { deprecated: true })).body.code).toBe("unknown_version");
    expect((await label(base, B, "p", "1.0.0", { deprecated: true })).body.code).toBe("unknown_pack");
    const path = "/account/owner/accounts/suspension";
    expect((await call(base, TEST_CATALOGUE_OWNER, "PUT", path, { ...A, suspended: true })).status).toBeLessThan(300);
    expect((await label(base, A, "p", "1.0.0", { deprecated: true })).status).toBe(204);
  });

  it("S9.8: a shared audience is listed as exactly the codes supplied", async () => {
    const base = await start(await storage());
    const codes = [await codeOf(base, B), await codeOf(base, C)].sort();
    await published(base, A, version(1), { kind: "shared", recipientCodes: codes });
    expect((await own(base, A)).body.packs[0].visibility).toEqual({ kind: "shared", recipientCodes: codes });
    expect((await own(base, B)).body.packs).toEqual([]);
  });
});

describe("G5 S9 on the database", () => {
  async function connect(): Promise<RawSchemaClient> {
    const client = await RawSchemaClient.connect(schema!.schema);
    clients.push(client);
    return client;
  }

  it("S9.4 and S9.5: a label moves nothing and completes while a change holds the lane", async () => {
    const base = await start(await durable());
    await published(base, A, version(1), PUBLIC);
    const client = await connect();
    const state = async () =>
      JSON.stringify(
        await Promise.all(
          ["campaign_pointer", "class_pointer", "content_epoch"].map(
            async (table) => (await client.query(`select * from ${table} order by change_seq, campaign_id`)).rows,
          ),
        ),
        (_, value: unknown) => (typeof value === "bigint" ? String(value) : value),
      );
    const before = await state();
    expect((await label(base, A, "p", "1.0.0", { deprecated: true })).status).toBe(204);
    expect(await state()).toBe(before);

    const holder = await connect();
    await holder.query("begin");
    await holder.query("lock table content_epoch in exclusive mode");
    let settled = false;
    const held = put(base, A, version(2), PUBLIC).then((answer) => ((settled = true), answer));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await label(base, A, "p", "1.0.0", { deprecated: false })).status).toBe(204);
    expect(settled).toBe(false);
    await holder.query("commit");
    expect((await held).status).toBe(201);

    const changes = await client.query<{ change_seq: bigint; kind: string }>("select change_seq, kind from catalogue_change order by change_seq");
    expect(changes.rows.map((row) => row.kind)).toEqual(["publish", "deprecation", "publish", "deprecation"]);
  });

  it("S9.8: after a restart the codes are the same, and an unreadable mapping is a failure", async () => {
    const storage = await durable();
    let base = await start(storage);
    const codes = [await codeOf(base, B)];
    await published(base, A, version(1), { kind: "shared", recipientCodes: codes });
    for (const running of workloads) await running.shutdown();
    workloads = [];
    base = await start(storage);
    expect((await own(base, A)).body.packs[0].visibility).toEqual({ kind: "shared", recipientCodes: codes });
    const client = await connect();
    await client.query("delete from account_sharing_code");
    const refused = await own(base, A);
    expect([refused.status, refused.body.code]).toEqual([503, "storage_failure"]);
  });
});
