/**
 * G5 S4 — dependencies and invalid resolutions respect the audience (`design/30-slices.md`, S4).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const validations = vi.hoisted(() => ({ count: 0 }));
vi.mock("@the-running-dev/game-engine", async (original) => {
  const engine = await original<typeof import("@the-running-dev/game-engine")>();
  return {
    ...engine,
    buildValidatedPackRegistry: (...args: Parameters<typeof engine.buildValidatedPackRegistry>) => {
      validations.count += 1;
      return engine.buildValidatedPackRegistry(...args);
    },
  };
});

import { startWorkload } from "../src/lifecycle.js";
import type { OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import {
  attachmentPack,
  BUILT_IN_CAMPAIGN,
  libraryPack,
  newCampaignPack,
  overridePack,
  STORY_HOST,
  storyHostPack,
} from "./fixtures/packs.js";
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
const shared = (...recipientCodes: string[]) => ({ kind: "shared", recipientCodes });
const PRIVATE = { kind: "private" };
const PUBLIC = { kind: "public" };

async function published(base: string, owner: OwnerKey, pack: PackBody, visibility: unknown): Promise<void> {
  const answer = await put(base, owner, pack, visibility);
  expect(answer.status, answer.text).toBe(201);
}

const startOf = (base: string, viewer: OwnerKey, campaignId: string) =>
  call(base, viewer, "POST", "/v1/create-session", { campaignId });

async function opening(base: string, viewer: OwnerKey, campaignId: string = BUILT_IN_CAMPAIGN): Promise<string> {
  const started = await startOf(base, viewer, campaignId);
  expect(started.status, started.text).toBe(200);
  const scene = await call(base, viewer, "POST", "/v1/get-scene", { sessionId: started.body.sessionId });
  return `${started.text}${scene.text}`;
}

const refusal = (answer: { body: Record<string, unknown> }) => ({ ...answer.body, correlation: null });
const on = (ref: PackBody) => [{ id: ref.id, version: ref.version }];
/** An attachment that collides with any other naming the same choice. */
const clash = (id: string) => attachmentPack({ id, choiceId: "detour" });

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durable },
];

describe.each(STORAGES)("G5 S4 on $name storage", ({ storage }) => {
  it("S4.1: a dependency on another account's private pack answers as one not stored", async () => {
    const base = await start(await storage());
    const library = libraryPack({ id: "library" });
    const dependent = storyHostPack({ dependsOn: on(library) });
    const absent = await put(base, B, dependent, PUBLIC);
    expect(absent.status, absent.text).toBe(422);
    expect(absent.body.code).toBe("dependency_unavailable");

    await published(base, A, library, PRIVATE);
    const hidden = await put(base, B, dependent, PUBLIC);
    expect(hidden.status).toBe(422);
    expect(refusal(hidden)).toEqual(refusal(absent));
  });

  it("S4.1: a visible pack over a hidden one is refused without naming the hidden one", async () => {
    const base = await start(await storage());
    const library = libraryPack({ id: "secret-library" });
    await published(base, A, library, PRIVATE);
    const middle = storyHostPack({ id: "middle", dependsOn: on(library) });
    await published(base, A, middle, shared(await codeOf(base, B)));

    const top = { ...newCampaignPack({ id: "top" }), dependsOn: on(middle) };
    const answer = await put(base, B, top, PUBLIC);
    expect(answer.status, answer.text).toBe(422);
    expect(answer.body.code).toBe("dependency_unavailable");
    expect(answer.text).toContain("middle");
    expect(answer.text).not.toContain("secret-library");
  });

  it("S4.2: a viewer resolves a pack only when they see all it depends on", async () => {
    const base = await start(await storage());
    const [b, c] = [await codeOf(base, B), await codeOf(base, C)];
    const library = libraryPack({ id: "library" });
    await published(base, A, library, shared(c));
    await published(base, A, storyHostPack({ dependsOn: on(library) }), shared(b, c));
    for (const viewer of [A, C]) expect((await startOf(base, viewer, STORY_HOST)).status).toBe(200);
    expect((await startOf(base, B, STORY_HOST)).status).not.toBe(200);
  });

  it("S4.3 and S4.4: invalid for the caller's class answers the engine's errors", async () => {
    const base = await start(await storage());
    await published(base, D, storyHostPack(), PUBLIC);
    await published(base, A, clash("first"), PRIVATE);
    const answer = await put(base, A, clash("second"), PRIVATE);
    expect(answer.status, answer.text).toBe(422);
    expect(answer.body.code).toBe("resolution_invalid");
    expect(answer.body.details?.errors ?? answer.body.errors).not.toHaveLength(0);
    expect(answer.body.details?.hiddenCount ?? answer.body.hiddenCount).toBe(0);
  });

  it("S4.3 and S4.4: invalid for another class answers a count and nothing else", async () => {
    const base = await start(await storage());
    const b = await codeOf(base, B);
    await published(base, D, storyHostPack(), PUBLIC);
    await published(base, A, clash("first"), shared(b));
    const answer = await put(base, C, clash("second"), shared(b));
    expect(answer.status, answer.text).toBe(422);
    expect(answer.body.code).toBe("resolution_invalid");
    expect(answer.body.details?.errors ?? answer.body.errors).toEqual([]);
    expect(answer.body.details?.hiddenCount ?? answer.body.hiddenCount).toBe(1);
    for (const secret of ["first", A.subject, B.subject, "share_"]) expect(answer.text).not.toContain(secret);
  });

  it("S4.6: a take-down moves each class to what it may still see", async () => {
    const base = await start(await storage());
    await published(base, D, overridePack({ id: "everyones", startingCashCents: 8800, campaignVersion: "1.1.0" }), PUBLIC);
    await published(base, A, overridePack({ id: "shared-one", campaignVersion: "1.2.0" }), shared(await codeOf(base, B)));
    expect(await opening(base, B)).toContain("cash 77.00");
    expect(await opening(base, C)).toContain("cash 88.00");

    const path = "/account/owner/packs/shared-one/take-down";
    expect((await call(base, TEST_CATALOGUE_OWNER, "POST", path)).status).toBe(200);
    for (const viewer of [A, B, C]) expect(await opening(base, viewer)).toContain("cash 88.00");
  });

  it("S4.6: a campaign only the taken-down pack provided is withdrawn for its audience", async () => {
    const base = await start(await storage());
    await published(base, A, newCampaignPack(), shared(await codeOf(base, B)));
    expect((await startOf(base, B, "member-campaign")).status).toBe(200);
    const path = "/account/owner/packs/new-campaign-pack/take-down";
    expect((await call(base, TEST_CATALOGUE_OWNER, "POST", path)).status).toBe(200);
    expect((await startOf(base, B, "member-campaign")).status).not.toBe(200);
  });
});

describe("G5 S4 on the database", () => {
  it("S4.3: a refused publish writes no row", async () => {
    const base = await start(await durable());
    const b = await codeOf(base, B);
    await published(base, D, storyHostPack(), PUBLIC);
    await published(base, A, clash("first"), shared(b));
    const client = await RawSchemaClient.connect(schema!.schema);
    clients.push(client);
    const tables = ["pack", "pack_version", "pack_visibility", "pack_audience", "content_epoch", "campaign_pointer", "class_pointer", "catalogue_change"];
    const rows = async () => {
      const found: Record<string, unknown[]> = {};
      for (const table of tables) found[table] = (await client.query(`select t::text from ${table} t order by 1`)).rows;
      return found;
    };
    const before = await rows();
    expect((await put(base, C, clash("second"), shared(b))).status).toBe(422);
    expect(await rows()).toEqual(before);
  });

  it("S4.5: classes resolving one new list validate it once, and a held list is not validated again", async () => {
    const base = await start(await durable());
    const [b, c] = [await codeOf(base, B), await codeOf(base, C)];
    await published(base, A, newCampaignPack({ id: "for-c", campaignId: "c-campaign" }), shared(c));

    // B's class and A's both resolve b-campaign to the same one-pack list.
    validations.count = 0;
    await published(base, A, newCampaignPack({ id: "for-b", campaignId: "b-campaign" }), shared(b));
    expect(validations.count).toBe(1);

    // A new class over lists already held.
    validations.count = 0;
    await published(base, D, newCampaignPack({ id: "for-both", campaignId: "d-campaign" }), shared(b, c));
    expect(validations.count).toBe(1);
  });
});
