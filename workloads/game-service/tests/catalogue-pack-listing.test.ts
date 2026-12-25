/**
 * G5 S10 — members browse and search the packs listing (`design/30-slices.md`, S10).
 */
import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import type { OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN, libraryPack, overridePack, STORY_HOST, storyHostPack } from "./fixtures/packs.js";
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
const listing = (base: string, viewer: OwnerKey, query = "") => call(base, viewer, "GET", `/account/catalogue/packs${query}`);
const label = (base: string, owner: OwnerKey, packId: string, v: string, body: unknown) =>
  call(base, owner, "PUT", `/account/packs/${packId}/versions/${v}/deprecation`, body);
const takeDown = (base: string, packId: string) =>
  call(base, TEST_CATALOGUE_OWNER, "POST", `/account/owner/packs/${packId}/take-down`, undefined);
const idsFor = async (base: string, viewer: OwnerKey, query = "") =>
  (await listing(base, viewer, query)).body.packs.map((pack: { packId: string }) => pack.packId);

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durable },
];

describe.each(STORAGES)("G5 S10 on $name storage", ({ storage }) => {
  it("S10.1 to S10.3: each member lists what they may play, and never an unlisted or taken-down pack", async () => {
    const base = await start(await storage());
    await published(base, A, version(1, "open"), PUBLIC);
    await published(base, A, version(1, "mine"), { kind: "private" });
    await published(base, A, version(1, "shared-b"), { kind: "shared", recipientCodes: [await codeOf(base, B)] });
    await published(base, A, version(1, "hidden"), { kind: "unlisted" });
    await published(base, A, version(1, "gone"), PUBLIC);
    expect((await takeDown(base, "gone")).status).toBeLessThan(300);

    expect(await idsFor(base, A)).toEqual(["mine", "open", "shared-b"]);
    expect(await idsFor(base, B)).toEqual(["open", "shared-b"]);
    expect(await idsFor(base, C)).toEqual(["open"]);
    expect((await call(base, A, "GET", "/account/packs")).body.packs.map((p: { packId: string }) => p.packId)).toContain("hidden");

    expect((await label(base, A, "open", "1.0.0", { deprecated: true })).status).toBe(204);
    expect((await call(base, A, "PUT", "/account/packs/open/pin", { version: "1.0.0" })).status).toBe(200);
    expect((await listing(base, C)).body.packs).toEqual([
      { packId: "open", title: "open", currentVersion: "1.0.0", pinned: true, deprecated: true, visibility: "public" },
    ]);
    for (const identity of [A.subject, A.issuer, await codeOf(base, A)]) {
      expect(await idsFor(base, C, `?q=${encodeURIComponent(identity)}`)).toEqual([]);
    }
  });

  it("S10.1: a pack is not listed to a member who cannot see its dependency, or once it is gone", async () => {
    const base = await start(await storage());
    const [b, c] = [await codeOf(base, B), await codeOf(base, C)];
    const library = libraryPack({ id: "library" });
    await published(base, A, library, { kind: "shared", recipientCodes: [c] });
    const dependent = storyHostPack({ id: STORY_HOST, dependsOn: [{ id: library.id, version: library.version }] });
    await published(base, A, dependent, { kind: "shared", recipientCodes: [b, c] });
    expect(await idsFor(base, B)).toEqual([]);
    expect(await idsFor(base, C)).toEqual(["library", dependent.id].sort());
    expect((await takeDown(base, "library")).status).toBeLessThan(300);
    expect(await idsFor(base, C)).toEqual([]);
  });

  it("S10.4: the query is a case-insensitive substring of the title, at most 200 characters", async () => {
    const base = await start(await storage());
    await published(base, A, version(1, "harbor-night"), PUBLIC);
    await published(base, A, version(1, "secret"), { kind: "private" });
    expect(await idsFor(base, C, "?q=BOR-N")).toEqual(["harbor-night"]);
    expect(await idsFor(base, C, "?q=")).toEqual(["harbor-night"]);
    expect(await idsFor(base, C, "?q=secret")).toEqual([]);
    expect(await idsFor(base, C, `?q=${"x".repeat(200)}`)).toEqual([]);
    const long = await listing(base, C, `?q=${"x".repeat(201)}`);
    expect([long.status, long.body.code]).toEqual([400, "request_malformed"]);
  });
});

describe("G5 S10 on the database", () => {
  it("S10.5: an unreadable store is a failure", async () => {
    const base = await start(await durable());
    const client = await RawSchemaClient.connect(schema!.schema);
    clients.push(client);
    await client.query("alter table pack_visibility rename to pack_visibility_gone");
    const refused = await listing(base, C);
    expect([refused.status, refused.body.code]).toEqual([503, "storage_failure"]);
  });
});
