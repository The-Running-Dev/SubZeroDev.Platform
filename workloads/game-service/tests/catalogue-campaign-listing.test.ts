/**
 * G5 S11 — members browse campaigns, and an unlisted-only campaign stays startable
 * (`design/30-slices.md`, S11).
 */
import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import type { OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN, overridePack, STORY_HOST, storyHostPack } from "./fixtures/packs.js";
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
const listing = (base: string, viewer: OwnerKey, query = "") =>
  call(base, viewer, "GET", `/account/catalogue/campaigns${query}`);
const idsFor = async (base: string, viewer: OwnerKey, query = "") =>
  (await listing(base, viewer, query)).body.campaigns.map((entry: { campaignId: string }) => entry.campaignId) as string[];

const takeDown = (base: string, packId: string) =>
  call(base, TEST_CATALOGUE_OWNER, "POST", `/account/owner/packs/${packId}/take-down`, undefined);

/** What `list-campaigns` names for the viewer, over HTTP. */
async function listedIds(base: string, viewer: OwnerKey): Promise<string> {
  const listed = await call(base, viewer, "POST", "/v1/list-campaigns", {});
  expect(listed.status, listed.text).toBe(200);
  return listed.text;
}

const story = (id = "pack-story") => storyHostPack({ id });

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durable },
];

describe.each(STORAGES)("G5 S11 on $name storage", ({ storage }) => {
  it("S11.1, S11.3 and S11.6: the campaigns a member can play, titled, as list-campaigns names them", async () => {
    const base = await start(await storage());
    await published(base, A, story(), { kind: "shared", recipientCodes: [await codeOf(base, B)] });
    const mine = await listing(base, B);
    expect(mine.status, mine.text).toBe(200);
    for (const entry of mine.body.campaigns) {
      expect(Object.keys(entry).sort()).toEqual(["campaignId", "title"]);
      expect(await listedIds(base, B)).toContain(entry.campaignId);
    }
    expect(await idsFor(base, B)).toEqual([BUILT_IN_CAMPAIGN, STORY_HOST].sort());
    expect(await idsFor(base, C)).toEqual([BUILT_IN_CAMPAIGN]);
    expect(await listedIds(base, C)).not.toContain(STORY_HOST);
    const title = mine.body.campaigns.find((entry: { campaignId: string }) => entry.campaignId === STORY_HOST).title as string;
    expect(await idsFor(base, B, `?q=${encodeURIComponent(title.toUpperCase())}`)).toContain(STORY_HOST);
    expect(await idsFor(base, C, `?q=${encodeURIComponent(title)}`)).not.toContain(STORY_HOST);
    expect((await listing(base, B, `?q=${"x".repeat(201)}`)).body.code).toBe("request_malformed");
  });

  it("S11.2 and S11.4: an unlisted-only campaign is listed nowhere and starts; a taken-down one is gone", async () => {
    const base = await start(await storage());
    await published(base, A, story(), { kind: "unlisted" });
    for (const viewer of [A, C]) {
      expect(await idsFor(base, viewer)).toEqual([BUILT_IN_CAMPAIGN]);
      expect(await listedIds(base, viewer)).not.toContain(STORY_HOST);
      const mcp = await call(base, viewer, "POST", "/mcp/call-tool", { name: "list_campaigns", arguments: {} });
      expect(mcp.status, mcp.text).toBe(200);
      expect(mcp.text).not.toContain(STORY_HOST);
      expect((await startOf(base, viewer, STORY_HOST)).status).toBe(200);
    }
    const path = "/account/packs/pack-story/visibility";
    expect((await call(base, A, "PUT", path, { visibility: PUBLIC })).status).toBe(200);
    expect(await idsFor(base, C)).toContain(STORY_HOST);
    expect((await call(base, A, "PUT", path, { visibility: { kind: "unlisted" } })).status).toBe(200);
    expect(await idsFor(base, C)).not.toContain(STORY_HOST);
    expect((await takeDown(base, "pack-story")).status).toBeLessThan(300);
    expect((await startOf(base, C, STORY_HOST)).status).not.toBe(200);
    expect(await idsFor(base, C)).toEqual([BUILT_IN_CAMPAIGN]);
  });

  it("S11.5: an unlisted override hides the built-in campaign it provides, which stays startable", async () => {
    const base = await start(await storage());
    await published(base, A, version(1), { kind: "unlisted" });
    expect(await idsFor(base, C)).not.toContain(BUILT_IN_CAMPAIGN);
    expect(await listedIds(base, C)).not.toContain(BUILT_IN_CAMPAIGN);
    expect((await startOf(base, C)).status).toBe(200);
  });
});

describe("G5 S11 on the database", () => {
  it("S11.2: an unlisted-only campaign stays hidden after a restart, and each start counts once", async () => {
    const storage = await durable();
    let base = await start(storage);
    await published(base, A, story(), { kind: "unlisted" });
    for (const running of workloads) await running.shutdown();
    workloads = [];
    base = await start(storage);
    expect(await idsFor(base, C)).toEqual([BUILT_IN_CAMPAIGN]);
    expect((await startOf(base, C, STORY_HOST)).status).toBe(200);
    const client = await RawSchemaClient.connect(schema!.schema);
    clients.push(client);
    expect((await client.query("select 1 from session_start")).rowCount).toBe(1);
  });
});
