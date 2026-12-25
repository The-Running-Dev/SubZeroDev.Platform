/**
 * G5 S12 — a member reports only a pack they can see (`design/30-slices.md`, S12).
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
const report = (base: string, reporter: OwnerKey, packId: string) =>
  call(base, reporter, "POST", `/account/packs/${packId}/reports`, { text: "broken" });
const ownerGet = async (base: string, path: string) => (await call(base, TEST_CATALOGUE_OWNER, "GET", path)).body;

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durable },
];

describe.each(STORAGES)("G5 S12 on $name storage", ({ storage }) => {
  it("S12.1 to S12.3: a visible or unlisted pack is reportable, and every other answers alike", async () => {
    const base = await start(await storage());
    await published(base, A, version(1, "shared-b"), { kind: "shared", recipientCodes: [await codeOf(base, B)] });
    await published(base, A, version(1, "mine"), { kind: "private" });
    await published(base, A, version(1, "hidden"), { kind: "unlisted" });

    expect((await report(base, B, "shared-b")).status).toBe(201);
    const refused = [];
    for (const packId of ["shared-b", "mine", "nothing"]) {
      const answer = await report(base, C, packId);
      const { correlation: _, ...body } = answer.body as Record<string, unknown>;
      refused.push([answer.status, body]);
    }
    expect(refused[0]).toEqual([404, { code: "unknown_pack" }]);
    expect(refused[1]).toEqual(refused[0]);
    expect(refused[2]).toEqual(refused[0]);
    expect((await report(base, C, "hidden")).status).toBe(201);

    const reports = await ownerGet(base, "/account/owner/reports");
    expect(JSON.stringify(reports)).toContain("shared-b");
  });

  it("S12.4 and S12.5: the owner lists every pack with its visibility, and a report changes nothing", async () => {
    const base = await start(await storage());
    await published(base, A, version(1, "mine"), { kind: "private" });
    await published(base, A, version(1, "open"), PUBLIC);
    const before = await ownerGet(base, "/account/owner/packs");
    expect(before.packs.map((p: { packId: string; visibility: { kind: string } }) => [p.packId, p.visibility.kind])).toEqual([
      ["mine", "private"],
      ["open", "public"],
    ]);
    const usage = (await call(base, A, "GET", "/account/usage")).body;
    expect((await report(base, B, "open")).status).toBe(201);
    expect(await ownerGet(base, "/account/owner/packs")).toEqual(before);
    expect((await call(base, A, "GET", "/account/usage")).body).toEqual(usage);
    expect((await put(base, A, version(2, "open"), PUBLIC)).status).toBe(201);
  });
});
