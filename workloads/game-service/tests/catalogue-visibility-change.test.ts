/**
 * G5 S5 — a member changes who can see a pack (`design/30-slices.md`, S5).
 */
import { afterEach, describe, expect, it } from "vitest";

import { decodePack } from "../src/catalogue.js";
import { compose } from "../src/compose.js";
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
import { contract } from "./support/harness.js";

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
const change = (base: string, owner: OwnerKey, packId: string, visibility: unknown) =>
  call(base, owner, "PUT", `/account/packs/${packId}/visibility`, { visibility });
const shared = (...recipientCodes: string[]) => ({ kind: "shared", recipientCodes });
const PRIVATE = { kind: "private" };
const PUBLIC = { kind: "public" };

async function published(base: string, owner: OwnerKey, pack: PackBody, visibility: unknown): Promise<void> {
  const answer = await put(base, owner, pack, visibility);
  expect(answer.status, answer.text).toBe(201);
}

async function changed(base: string, owner: OwnerKey, packId: string, visibility: unknown) {
  const answer = await change(base, owner, packId, visibility);
  expect(answer.status, answer.text).toBe(200);
  return answer.body as { packId: string; changeSeq: number; live: boolean; withdrawnFor: string[] };
}

const startOf = (base: string, viewer: OwnerKey, campaignId: string = BUILT_IN_CAMPAIGN) =>
  call(base, viewer, "POST", "/v1/create-session", { campaignId });

async function opening(base: string, viewer: OwnerKey): Promise<string> {
  const started = await startOf(base, viewer);
  expect(started.status, started.text).toBe(200);
  const scene = await call(base, viewer, "POST", "/v1/get-scene", { sessionId: started.body.sessionId });
  return `${started.text}${scene.text}`;
}

/** A host that alone has a `bonus` ending, which an attachment can leave by. */
function bonusHost(): PackBody {
  const host = storyHostPack({ id: "bonus-host" });
  const content = JSON.parse(JSON.stringify(host.campaigns[0]!["content"])) as {
    nodes: Record<string, { choices?: Record<string, string>[] }>;
  };
  content.nodes["bonus"] = JSON.parse(JSON.stringify(content.nodes["end"]));
  content.nodes["start"]!.choices!.push({ id: "aside", labelKey: `${STORY_HOST}.leave`, goto: "bonus" });
  return { ...host, campaigns: [{ ...host.campaigns[0], content }] };
}

/** Valid only over `bonusHost`. */
const needsBonus = () => attachmentPack({ id: "needs-bonus", choiceId: "detour", hostExitNodeId: "bonus" });

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durable },
];

describe.each(STORAGES)("G5 S5 on $name storage", ({ storage }) => {
  it("S5.1: private to public reaches every account on its next start", async () => {
    const base = await start(await storage());
    await published(base, A, overridePack(), PRIVATE);
    expect(await opening(base, B)).toContain("cash 20.00");
    const receipt = await changed(base, A, "override-pack", PUBLIC);
    expect(receipt).toMatchObject({ packId: "override-pack", live: true, withdrawnFor: [] });
    for (const viewer of [B, C]) expect(await opening(base, viewer)).toContain("cash 77.00");
  });

  it("S5.2: a narrowing that stays valid commits, and a game in progress carries on", async () => {
    const base = await start(await storage());
    await published(base, A, overridePack(), PUBLIC);
    const running = (await startOf(base, C)).body.sessionId as string;
    const save = await call(base, C, "POST", "/v1/save-game", { sessionId: running });
    await changed(base, A, "override-pack", shared(await codeOf(base, B)));
    expect(await opening(base, C)).toContain("cash 20.00");
    expect(await opening(base, B)).toContain("cash 77.00");
    const acted = await call(base, C, "POST", "/v1/submit-action", {
      sessionId: running,
      actionId: "advance_ticks",
      params: { ticks: 1 },
    });
    expect(acted.status, acted.text).toBe(200);
    const loaded = await call(base, C, "POST", "/v1/load-game", { saveId: save.body.saveId });
    expect(loaded.status, loaded.text).toBe(200);
  });

  it("S5.3: a narrowing that breaks everyone else is refused and changes nothing", async () => {
    const base = await start(await storage());
    await published(base, D, storyHostPack(), PUBLIC);
    await published(base, A, bonusHost(), PUBLIC);
    await published(base, A, needsBonus(), PUBLIC);
    const answer = await change(base, A, "bonus-host", PRIVATE);
    expect(answer.status, answer.text).toBe(409);
    expect(answer.body).toMatchObject({ code: "visibility_conflict", affected: ["every_other_member"], hiddenCount: 0 });
    expect(answer.body.errors).not.toHaveLength(0);
    expect((await startOf(base, C, STORY_HOST)).status).toBe(200);
  });

  it("S5.3: the conflict names an excluded recipient by the code they were named with", async () => {
    const base = await start(await storage());
    const [b, c] = [await codeOf(base, B), await codeOf(base, C)];
    await published(base, D, storyHostPack(), PUBLIC);
    await published(base, A, bonusHost(), shared(b, c));
    await published(base, A, needsBonus(), shared(b, c));
    const answer = await change(base, A, "bonus-host", shared(b));
    expect(answer.status, answer.text).toBe(409);
    expect(answer.body).toMatchObject({ code: "visibility_conflict", affected: [c], hiddenCount: 0 });
    expect(answer.text).not.toContain(C.subject);
  });

  it("S5.3: a class the publisher cannot see into is only a count", async () => {
    const base = await start(await storage());
    const [b, c, d] = [await codeOf(base, B), await codeOf(base, C), await codeOf(base, D)];
    await published(base, TEST_CATALOGUE_OWNER, storyHostPack(), PUBLIC);
    await published(base, A, bonusHost(), shared(b, c, d));
    await published(base, D, needsBonus(), shared(c));
    const answer = await change(base, A, "bonus-host", shared(b, d));
    expect(answer.status, answer.text).toBe(409);
    expect(answer.body).toMatchObject({ affected: [], errors: [], hiddenCount: 1 });
    for (const secret of ["needs-bonus", c, C.subject, D.subject]) expect(answer.text).not.toContain(secret);
  });

  it("S5.4: a narrowing that withdraws a campaign is not a conflict", async () => {
    const base = await start(await storage());
    await published(base, A, newCampaignPack(), PUBLIC);
    const receipt = await changed(base, A, "new-campaign-pack", PRIVATE);
    expect(receipt.withdrawnFor).toEqual(["member-campaign"]);
    const refused = await startOf(base, B, "member-campaign");
    expect(refused.text).toContain("campaign_withdrawn");
    expect((await call(base, B, "POST", "/v1/list-campaigns", {})).text).not.toContain("member-campaign");
    expect((await startOf(base, A, "member-campaign")).status).toBe(200);
  });

  it("S5.8: a campaign only another account saw is withdrawn without being named", async () => {
    const base = await start(await storage());
    const library = libraryPack({ id: "library" });
    await published(base, A, library, shared(await codeOf(base, B)));
    await published(base, B, storyHostPack({ dependsOn: [{ id: "library", version: "1.0.0" }] }), PRIVATE);
    expect((await startOf(base, B, STORY_HOST)).status).toBe(200);
    const receipt = await change(base, A, "library", PRIVATE);
    expect(receipt.status, receipt.text).toBe(200);
    expect(receipt.text).not.toContain(STORY_HOST);
    expect((await startOf(base, B, STORY_HOST)).status).not.toBe(200);
  });

  it("S5.5: foreign, unknown, malformed and suspended changes are refused", async () => {
    const base = await start(await storage());
    await published(base, A, overridePack(), PRIVATE);
    const guess = shared(`share_${"0".repeat(32)}`);
    const foreign = await change(base, B, "override-pack", guess);
    const unknown = await change(base, B, "no-such-pack", guess);
    expect([foreign.status, unknown.status]).toEqual([404, 404]);
    expect({ ...foreign.body, correlation: null }).toEqual({ ...unknown.body, correlation: null });
    for (const bad of [{ kind: "friends" }, shared(), guess, { kind: "shared", named: [B] }]) {
      const answer = await change(base, A, "override-pack", bad);
      expect(answer.status, answer.text).toBe(400);
      expect(answer.body.code).toBe("visibility_malformed");
    }
    expect(await opening(base, B)).toContain("cash 20.00");
    const path = "/account/owner/accounts/suspension";
    expect((await call(base, TEST_CATALOGUE_OWNER, "PUT", path, { ...A, suspended: true })).status).toBeLessThan(300);
    expect((await change(base, A, "override-pack", PUBLIC)).text).toContain("publishing_suspended");
  });
});

describe("G5 S5 on the database", () => {
  it("S5.3 and S5.6: a refusal writes no row, and a change touches no epoch, session or live pack", async () => {
    const storage = await durable();
    let base = await start(storage);
    await published(base, D, storyHostPack(), PUBLIC);
    await published(base, A, bonusHost(), PUBLIC);
    await published(base, A, needsBonus(), PUBLIC);
    await published(base, A, overridePack(), PUBLIC);
    expect((await startOf(base, C)).status).toBe(200);
    const client = await RawSchemaClient.connect(schema!.schema);
    clients.push(client);
    const rows = async (tables: readonly string[]) => {
      const found: Record<string, unknown[]> = {};
      for (const table of tables) found[table] = (await client.query(`select t::text from ${table} t order by 1`)).rows;
      return found;
    };
    const everything = ["pack", "pack_version", "pack_visibility", "pack_audience", "content_epoch", "campaign_pointer", "class_pointer", "catalogue_change"];
    const before = await rows(everything);
    expect((await change(base, A, "bonus-host", PRIVATE)).status).toBe(409);
    expect(await rows(everything)).toEqual(before);

    const kept = ["pack", "pack_version", "session", "session_start"];
    const held = await rows(kept);
    const epochs = (await rows(["content_epoch"]))["content_epoch"]!;
    await changed(base, A, "override-pack", shared(await codeOf(base, B)));
    expect(await rows(kept)).toEqual(held);
    expect((await rows(["content_epoch"]))["content_epoch"]).toEqual(expect.arrayContaining(epochs));

    // The rows a change writes are the ones a boot accepts.
    for (const running of workloads) await running.shutdown();
    workloads = [];
    base = await start(storage);
    expect(await opening(base, B)).toContain("cash 77.00");
    expect(await opening(base, C)).toContain("cash 20.00");
  });
});

describe("G5 S5.7 — a start completes on the snapshot it read", () => {
  it("keeps its epoch when visibility changes after admission", async () => {
    const composed = await compose(
      {
        listen: { host: "127.0.0.1", port: 0 },
        determinism: { kind: "default" },
        otlpEndpoint: null,
        handoff: TEST_HANDOFF,
        catalogue: TEST_CATALOGUE,
        storage: { kind: "in-memory" },
      },
      contract,
    );
    if (!composed.ok) throw new Error(`compose failed: ${JSON.stringify(composed.error)}`);
    try {
      const activation = composed.value.catalogue.activation()!;
      const decoded = decodePack(overridePack())!;
      expect((await activation.publish({ publisher: A, pack: decoded.pack, body: decoded.body, source: "upload" })).ok).toBe(true);
      const override = activation.snapshot().pointedFor(C, BUILT_IN_CAMPAIGN)!;

      // The ledger lookup runs after the gate has admitted the start and before the engine is called.
      const store = composed.value.catalogue.store()!;
      const findStart = store.findStart.bind(store);
      store.findStart = async (owner, key) => {
        store.findStart = findStart;
        expect((await activation.setVisibility("override-pack", A, { kind: "private" })).ok).toBe(true);
        return findStart(owner, key);
      };
      const started = await composed.value.stores.forRequest(C).start!({ campaignId: BUILT_IN_CAMPAIGN }, "one-key");
      expect(started.kind).toBe("started");
      expect(activation.snapshot().pointedFor(C, BUILT_IN_CAMPAIGN)).not.toBe(override);
      const stored = await composed.value.serialization.snapshot();
      expect(JSON.stringify(stored.sessions)).toContain(override);
    } finally {
      await composed.value.close();
    }
  });
});
