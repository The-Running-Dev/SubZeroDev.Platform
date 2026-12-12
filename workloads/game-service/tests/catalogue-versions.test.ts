/**
 * G4 S4 — pack versions, pack ownership and the live-pack limit (`design/g4/30-slices.md`, S4). A
 * version once published means one thing forever (invariant 133), a pack id stays with the account
 * that first published it (134), the latest publish provides a campaign (136), and an account holds
 * no more live packs than its limit (149).
 */
import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import type { CatalogueSettings, OwnerKey, StorageProfile, WorkloadConfiguration, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN, newCampaignPack, OVERRIDE_CASH, overridePack } from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, TEST_CATALOGUE, TEST_HANDOFF } from "./support/handoff.js";

const OWNER_A: OwnerKey = { issuer: "https://issuer-a.test", subject: "member-a-4e17" };
const OWNER_B: OwnerKey = { issuer: "https://issuer-b.test", subject: "member-b-0c92" };

let workloads: WorkloadProcess[] = [];
let schema: TestSchema | undefined;

afterEach(async () => {
  for (const running of workloads) await running.shutdown();
  workloads = [];
  await schema?.drop();
  schema = undefined;
});

function configuration(storage: StorageProfile, catalogue: Partial<CatalogueSettings> = {}): WorkloadConfiguration {
  return {
    listen: { host: "127.0.0.1", port: 0 },
    determinism: { kind: "default" },
    otlpEndpoint: null,
    handoff: TEST_HANDOFF,
    catalogue: { ...TEST_CATALOGUE, ...catalogue },
    storage,
  };
}

async function durableStorage(): Promise<StorageProfile> {
  schema = await createTestSchema();
  return { kind: "durable", store: configurationFor(schema.schema) };
}

async function start(storage: StorageProfile, catalogue: Partial<CatalogueSettings> = {}): Promise<string> {
  const started = await startWorkload(configuration(storage, catalogue));
  if (!started.ok) throw new Error(`startWorkload failed: ${JSON.stringify(started.error)}`);
  workloads.push(started.value);
  return `http://127.0.0.1:${started.value.listening.port}`;
}

interface Answer {
  readonly status: number;
  readonly text: string;
}

async function send(base: string, owner: OwnerKey, path: string, body: string): Promise<Answer> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", [ASSERTION_HEADER]: assertionFor("POST", path, owner) },
    body,
  });
  return { status: response.status, text: await response.text() };
}

const call = (base: string, owner: OwnerKey, operation: string, body: unknown): Promise<Answer> =>
  send(base, owner, `/v1/${operation}`, JSON.stringify(body));

const upload = (base: string, owner: OwnerKey, pack: unknown): Promise<Answer> =>
  send(base, owner, "/account/packs", JSON.stringify(pack));

function json(answer: Answer): Record<string, unknown> {
  return JSON.parse(answer.text) as Record<string, unknown>;
}

async function startSession(base: string, owner: OwnerKey, campaignId: string = BUILT_IN_CAMPAIGN): Promise<Answer> {
  return call(base, owner, "create-session", { campaignId });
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

async function count(table: string): Promise<number> {
  const [row] = await rows(`select count(*)::int as n from ${table}`);
  return row!["n"] as number;
}

/** The change sequence's state: unchanged exactly when no number was taken. */
async function sequenceState(): Promise<Record<string, unknown>> {
  const [row] = await rows("select last_value::text as last_value, is_called from catalogue_change_seq");
  return row!;
}

/** Every `pack_version` row, every column, keyed `[packId, version]`. */
async function versionRows(): Promise<Map<string, Record<string, unknown>>> {
  const all = await rows("select * from pack_version order by change_seq");
  return new Map(all.map((row) => [JSON.stringify([row["pack_id"], row["version"]]), row] as const));
}

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durableStorage },
];

/** A second campaign version's starting cash, as its opening scene prints it. */
const SECOND_CASH_CENTS = 5500;
const SECOND_CASH = "cash 55.00";
const THIRD_CASH_CENTS = 6600;
const THIRD_CASH = "cash 66.00";

describe.each(STORAGES)("S4.1 — the same bytes again answer the original receipt ($name)", ({ name, storage }) => {
  it("answers 200 replayed, writes no row and takes no sequence number", async () => {
    const base = await start(await storage());
    const first = await upload(base, OWNER_A, newCampaignPack());
    expect(first.status, first.text).toBe(201);
    const original = json(first);

    const before = name === "durable" ? { versions: await count("pack_version"), changes: await count("catalogue_change"), seq: await sequenceState() } : undefined;
    const again = await upload(base, OWNER_A, newCampaignPack());
    expect(again.status, again.text).toBe(200);
    expect(json(again)).toEqual({ ...original, replayed: true });
    if (before !== undefined) {
      expect(await count("pack_version")).toBe(before.versions);
      expect(await count("catalogue_change")).toBe(before.changes);
      expect(await sequenceState()).toEqual(before.seq);
    }

    // The next publish takes the very next number: the replay took none.
    const next = await upload(base, OWNER_A, newCampaignPack({ id: "second-pack", campaignId: "second-campaign" }));
    expect(next.status, next.text).toBe(201);
    expect(json(next)["publishSeq"]).toBe((original["publishSeq"] as number) + 1);
  });

  it("an earlier version's bytes replay after a later version is published", async () => {
    const base = await start(await storage());
    const first = await upload(base, OWNER_A, overridePack());
    expect(first.status, first.text).toBe(201);
    const later = await upload(base, OWNER_A, overridePack({ version: "2.0.0", campaignVersion: "1.2.0", startingCashCents: SECOND_CASH_CENTS }));
    expect(later.status, later.text).toBe(201);

    const again = await upload(base, OWNER_A, overridePack());
    expect(again.status, again.text).toBe(200);
    expect(json(again)["replayed"]).toBe(true);
    expect(json(again)["publishSeq"]).toBe(json(first)["publishSeq"]);
    // The replay changes nothing: the later version still serves.
    const started = await startSession(base, OWNER_B);
    expect(started.text).toContain(SECOND_CASH);
  });
});

describe.each(STORAGES)("S4.2 — another digest under a held version is refused ($name)", ({ name, storage }) => {
  it("answers 409 version_exists and writes nothing", async () => {
    const base = await start(await storage());
    expect((await upload(base, OWNER_A, overridePack())).status).toBe(201);
    const before = name === "durable" ? await sequenceState() : undefined;

    const refused = await upload(base, OWNER_A, overridePack({ startingCashCents: SECOND_CASH_CENTS }));
    expect(refused.status, refused.text).toBe(409);
    expect(json(refused)["code"]).toBe("version_exists");
    if (before !== undefined) {
      expect(await sequenceState()).toEqual(before);
      expect(await count("pack_version")).toBe(1);
    }
    const started = await startSession(base, OWNER_B);
    expect(started.text).toContain(OVERRIDE_CASH);
  });
});

describe.each(STORAGES)("S4.3 — another account's pack id is refused ($name)", ({ name, storage }) => {
  it("answers 409 pack_id_taken for a new version and for the owner's own bytes", async () => {
    const base = await start(await storage());
    expect((await upload(base, OWNER_A, overridePack())).status).toBe(201);

    const newVersion = await upload(base, OWNER_B, overridePack({ version: "2.0.0", campaignVersion: "1.2.0", startingCashCents: SECOND_CASH_CENTS }));
    expect(newVersion.status, newVersion.text).toBe(409);
    expect(json(newVersion)["code"]).toBe("pack_id_taken");
    // The same bytes from another account are not a replay: its receipt is the publisher's.
    const sameBytes = await upload(base, OWNER_B, overridePack());
    expect(sameBytes.status, sameBytes.text).toBe(409);
    expect(json(sameBytes)["code"]).toBe("pack_id_taken");

    if (name === "durable") {
      expect(await count("pack_version")).toBe(1);
      expect(await rows("select owner_issuer, owner_subject from pack")).toEqual([
        { owner_issuer: OWNER_A.issuer, owner_subject: OWNER_A.subject },
      ]);
    }
    expect((await startSession(base, OWNER_B)).text).toContain(OVERRIDE_CASH);
  });
});

describe.each(STORAGES)("S4.4 — a new version of a live pack serves new starts ($name)", ({ name, storage }) => {
  it("new starts play the new version; the earlier row and epoch stay and its game keeps playing", async () => {
    const base = await start(await storage());
    expect((await upload(base, OWNER_A, overridePack())).status).toBe(201);
    const earlier = await startSession(base, OWNER_A);
    expect(earlier.text).toContain(OVERRIDE_CASH);
    const earlierId = json(earlier)["sessionId"] as string;

    const second = await upload(base, OWNER_A, overridePack({ version: "2.0.0", campaignVersion: "1.2.0", startingCashCents: SECOND_CASH_CENTS }));
    expect(second.status, second.text).toBe(201);
    expect(json(second)["campaigns"]).toEqual([BUILT_IN_CAMPAIGN]);
    expect((await startSession(base, OWNER_B)).text).toContain(SECOND_CASH);

    const acted = await call(base, OWNER_A, "submit-action", { sessionId: earlierId, actionId: "advance_ticks", params: { ticks: 1 } });
    expect(acted.status, acted.text).toBe(200);

    if (name === "durable") {
      expect((await rows("select version from pack_version order by change_seq")).map((row) => row["version"])).toEqual(["1.0.0", "2.0.0"]);
      expect(await rows("select campaign_version from content_epoch where campaign_id = $1", [BUILT_IN_CAMPAIGN])).toHaveLength(2);
    }
  });
});

describe.each(STORAGES)("S4.5 — the later publish provides a campaign two packs carry ($name)", ({ storage }) => {
  it("new starts play the later publish, and a new version of the earlier pack takes it back", async () => {
    const base = await start(await storage());
    expect((await upload(base, OWNER_A, overridePack({ id: "pack-a" }))).status).toBe(201);
    expect((await startSession(base, OWNER_B)).text).toContain(OVERRIDE_CASH);

    const b = await upload(base, OWNER_B, overridePack({ id: "pack-b", campaignVersion: "1.2.0", startingCashCents: SECOND_CASH_CENTS }));
    expect(b.status, b.text).toBe(201);
    expect((await startSession(base, OWNER_A)).text).toContain(SECOND_CASH);

    const a2 = await upload(base, OWNER_A, overridePack({ id: "pack-a", version: "2.0.0", campaignVersion: "1.3.0", startingCashCents: THIRD_CASH_CENTS }));
    expect(a2.status, a2.text).toBe(201);
    expect((await startSession(base, OWNER_B)).text).toContain(THIRD_CASH);
  });
});

describe.each(STORAGES)("S4.6 — an account holds no more live packs than its limit ($name)", ({ name, storage }) => {
  it("refuses the (N+1)th live pack with the limit, and accepts a new version of a live one", async () => {
    const base = await start(await storage(), { defaults: { ...TEST_CATALOGUE.defaults, packsLive: 2 } });
    expect((await upload(base, OWNER_A, newCampaignPack({ id: "one", campaignId: "campaign-one" }))).status).toBe(201);
    expect((await upload(base, OWNER_A, newCampaignPack({ id: "two", campaignId: "campaign-two" }))).status).toBe(201);
    const before = name === "durable" ? await sequenceState() : undefined;

    const refused = await upload(base, OWNER_A, newCampaignPack({ id: "three", campaignId: "campaign-three" }));
    expect(refused.status, refused.text).toBe(403);
    expect(json(refused)["code"]).toBe("pack_limit_reached");
    expect(json(refused)["limit"]).toBe(2);
    if (before !== undefined) {
      expect(await sequenceState()).toEqual(before);
      expect(await rows("select pack_id from pack where pack_id = 'three'")).toEqual([]);
    }

    const newVersion = await upload(base, OWNER_A, newCampaignPack({ id: "one", version: "2.0.0", campaignId: "campaign-one" }));
    expect(newVersion.status, newVersion.text).toBe(201);
    // The limit is the publisher's own: another account still publishes.
    expect((await upload(base, OWNER_B, newCampaignPack({ id: "four", campaignId: "campaign-four" }))).status).toBe(201);
  });
});

describe("S4.7 — an unreadable live count refuses the upload", () => {
  it("answers 503 storage_failure and commits nothing", async () => {
    const base = await start(await durableStorage());
    const before = await sequenceState();
    // The count reads `pack`; the limits read `account_limit` and are left readable.
    await rows("alter table pack rename to pack_hidden");
    const refused = await upload(base, OWNER_A, newCampaignPack());
    await rows("alter table pack_hidden rename to pack");
    expect(refused.status, refused.text).toBe(503);
    expect(json(refused)["code"]).toBe("storage_failure");
    expect(await sequenceState()).toEqual(before);
    expect(await count("pack")).toBe(0);
    expect(await count("pack_version")).toBe(0);
    expect(await count("catalogue_change")).toBe(0);

    // Nothing is left owed: the same upload succeeds once the count reads again.
    const retried = await upload(base, OWNER_A, newCampaignPack());
    expect(retried.status, retried.text).toBe(201);
  });
});

describe("S4.8 — change_seq strictly increases and no pack_version row changes", () => {
  it("holds across every upload outcome S4.1–S4.6 exercise", { timeout: 30_000 }, async () => {
    const base = await start(await durableStorage(), { defaults: { ...TEST_CATALOGUE.defaults, packsLive: 2 } });
    const steps: ReadonlyArray<{ owner: OwnerKey; pack: unknown; status: number }> = [
      { owner: OWNER_A, pack: overridePack({ id: "pack-a" }), status: 201 },
      { owner: OWNER_A, pack: overridePack({ id: "pack-a" }), status: 200 },
      { owner: OWNER_A, pack: overridePack({ id: "pack-a", startingCashCents: SECOND_CASH_CENTS }), status: 409 },
      { owner: OWNER_B, pack: overridePack({ id: "pack-a", version: "9.0.0", campaignVersion: "1.9.0" }), status: 409 },
      { owner: OWNER_B, pack: overridePack({ id: "pack-b", campaignVersion: "1.2.0", startingCashCents: SECOND_CASH_CENTS }), status: 201 },
      { owner: OWNER_A, pack: overridePack({ id: "pack-a", version: "2.0.0", campaignVersion: "1.3.0", startingCashCents: THIRD_CASH_CENTS }), status: 201 },
      { owner: OWNER_A, pack: newCampaignPack({ id: "pack-c", campaignId: "campaign-c" }), status: 201 },
      { owner: OWNER_A, pack: newCampaignPack({ id: "pack-d", campaignId: "campaign-d" }), status: 403 },
      { owner: OWNER_A, pack: newCampaignPack({ id: "pack-c", version: "2.0.0", campaignId: "campaign-c" }), status: 201 },
    ];

    let seen = new Map<string, Record<string, unknown>>();
    let lastSeq = 0;
    for (const step of steps) {
      const answered = await upload(base, step.owner, step.pack);
      expect(answered.status, answered.text).toBe(step.status);
      if (step.status === 201) {
        const seq = json(answered)["publishSeq"] as number;
        expect(seq).toBeGreaterThan(lastSeq);
        lastSeq = seq;
      }
      const now = await versionRows();
      for (const [key, row] of seen) expect(now.get(key), key).toEqual(row);
      seen = now;
    }

    const changes = (await rows("select change_seq::int as seq from catalogue_change order by committed_at, change_seq")).map((row) => row["seq"] as number);
    expect(changes).toHaveLength(5);
    for (let i = 1; i < changes.length; i += 1) expect(changes[i]).toBeGreaterThan(changes[i - 1]!);
  });
});
