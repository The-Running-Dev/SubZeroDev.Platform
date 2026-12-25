/**
 * G5 S7 — a member pins, rolls back and unpins a version (`design/30-slices.md`, S7).
 */
import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import type { OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { attachmentPack, BUILT_IN_CAMPAIGN, overridePack, STORY_HOST, storyHostPack } from "./fixtures/packs.js";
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

const PUBLIC = { kind: "public" };
const pin = (base: string, owner: OwnerKey, packId: string, version: string) =>
  call(base, owner, "PUT", `/account/packs/${packId}/pin`, { version });
const unpin = (base: string, owner: OwnerKey, packId: string) => call(base, owner, "DELETE", `/account/packs/${packId}/pin`);

/** Version `n` of pack `id` overrides the built-in with `n`000 starting cents, so a start says which
 *  version it played. */
const version = (n: number, id = "p") =>
  overridePack({ id, version: `${n}.0.0`, campaignVersion: `1.${n}.0`, startingCashCents: n * 1000 + (id === "q" ? 100 : 0) });

async function cash(base: string): Promise<string> {
  return /cash [0-9]+\.[0-9]{2}/.exec(await opening(base, C))![0];
}

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durable },
];

describe.each(STORAGES)("G5 S7 on $name storage", ({ storage }) => {
  it("S7.1 and S7.2: a pin holds the current version until it is moved or removed", async () => {
    const base = await start(await storage());
    await published(base, A, version(1), PUBLIC);
    await published(base, A, version(2), PUBLIC);
    expect(await cash(base)).toBe("cash 20.00");

    const pinned = await pin(base, A, "p", "1.0.0");
    expect(pinned.status, pinned.text).toBe(200);
    expect(pinned.body).toMatchObject({ packId: "p", version: "1.0.0", live: true });
    expect(await cash(base)).toBe("cash 10.00");

    await published(base, A, version(3), PUBLIC);
    expect(await cash(base)).toBe("cash 10.00");

    const released = await unpin(base, A, "p");
    expect(released.body).toMatchObject({ version: null, live: true });
    expect(released.body.changeSeq).toBeGreaterThan(pinned.body.changeSeq);
    expect(await cash(base)).toBe("cash 30.00");
  });

  it("S7.3: a pin never changes which pack wins; a publish does", async () => {
    const base = await start(await storage());
    await published(base, A, version(1), PUBLIC);
    await published(base, B, version(5, "q"), PUBLIC);
    expect(await cash(base)).toBe("cash 51.00");
    expect((await pin(base, A, "p", "1.0.0")).status).toBe(200);
    expect(await cash(base)).toBe("cash 51.00");
    expect((await unpin(base, A, "p")).status).toBe(200);
    expect(await cash(base)).toBe("cash 51.00");
    await published(base, A, version(2), PUBLIC);
    expect(await cash(base)).toBe("cash 20.00");
  });

  it("S7.4: unknown versions, foreign packs and suspended publishers are refused", async () => {
    const base = await start(await storage());
    await published(base, A, version(1), PUBLIC);
    expect((await pin(base, A, "p", "9.0.0")).body.code).toBe("unknown_version");
    expect((await pin(base, B, "p", "1.0.0")).body.code).toBe("unknown_pack");
    expect((await unpin(base, B, "p")).body.code).toBe("unknown_pack");
    const path = "/account/owner/accounts/suspension";
    expect((await call(base, TEST_CATALOGUE_OWNER, "PUT", path, { ...A, suspended: true })).status).toBeLessThan(300);
    expect((await pin(base, A, "p", "1.0.0")).body.code).toBe("publishing_suspended");
    expect((await unpin(base, A, "p")).body.code).toBe("publishing_suspended");
  });

  it("S7.5: a pin that would leave a class invalid moves nothing", async () => {
    const base = await start(await storage());
    const plain = storyHostPack({ id: "host" });
    const content = JSON.parse(JSON.stringify(plain.campaigns[0]!["content"])) as {
      nodes: Record<string, { choices?: Record<string, string>[] }>;
    };
    content.nodes["bonus"] = JSON.parse(JSON.stringify(content.nodes["end"]));
    content.nodes["start"]!.choices!.push({ id: "aside", labelKey: `${STORY_HOST}.leave`, goto: "bonus" });
    const bonus = { ...plain, version: "2.0.0", campaigns: [{ ...plain.campaigns[0], version: "1.1.0", content }] };
    await published(base, A, plain, PUBLIC);
    await published(base, A, bonus, PUBLIC);
    await published(base, A, attachmentPack({ id: "needs-bonus", choiceId: "detour", hostExitNodeId: "bonus" }), PUBLIC);
    const refused = await pin(base, A, "host", "1.0.0");
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body).toMatchObject({ code: "resolution_invalid", hiddenCount: 0 });
    expect((await startOf(base, C, STORY_HOST)).status).toBe(200);
  });
});

describe("G5 S7 on the database", () => {
  it("S7.6 and S7.7: a pin adds no version, counts no pack, survives a restart and passes the lane in order", async () => {
    const storage = await durable();
    let base = await start(storage);
    await published(base, A, version(1), PUBLIC);
    await published(base, A, version(2), PUBLIC);
    const client = await RawSchemaClient.connect(schema!.schema);
    clients.push(client);
    const count = async () => (await client.query("select 1 from pack_version")).rowCount;
    const before = await count();
    const limit = { ...A, packsLive: 1, sessionsPerMonth: null };
    expect((await call(base, TEST_CATALOGUE_OWNER, "PUT", "/account/owner/accounts/limits", limit)).status).toBeLessThan(300);

    const [pinned, later] = await Promise.all([pin(base, A, "p", "1.0.0"), put(base, A, version(3), PUBLIC)]);
    expect([pinned.status, later.status]).toEqual([200, 201]);
    expect(pinned.body.changeSeq).not.toBe(later.body.publishSeq);
    expect(await count()).toBe(before! + 1);
    expect(await cash(base)).toBe("cash 10.00");
    const kinds = await client.query<{ kind: string }>("select kind from catalogue_change where kind in ('pin', 'unpin')");
    expect(kinds.rows).toEqual([{ kind: "pin" }]);

    for (const running of workloads) await running.shutdown();
    workloads = [];
    base = await start(storage);
    expect(await cash(base)).toBe("cash 10.00");
  });
});
