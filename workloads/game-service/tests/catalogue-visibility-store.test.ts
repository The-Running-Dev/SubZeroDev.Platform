/**
 * G5 S2 — visibility is stored, every existing pack is public, and a principal can obtain its own
 * sharing code (`design/30-slices.md`, S2).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { classesOf } from "../src/catalogue.js";
import { createInMemoryCatalogueStore } from "../src/catalogue-store.js";
import { startWorkload } from "../src/lifecycle.js";
import { migrateToHead } from "../src/migrations.js";
import { createDurableCatalogueStore, IMPLICIT_TENANT_ID } from "../src/store.js";
import type { CatalogueStore, OwnerKey, StorageProfile, TenantId, WorkloadProcess } from "../src/types.js";
import { newSharingCode } from "../src/visibility.js";
import { configurationFor, createTestSchema, openTestPool, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN, newCampaignPack, overridePack } from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, TEST_CATALOGUE, TEST_CATALOGUE_OWNER, TEST_HANDOFF } from "./support/handoff.js";

const MEMBER_A: OwnerKey = { issuer: "https://issuer-a.test", subject: "same-subject-1f0c" };
/** A's subject under another issuer: a different account. */
const MEMBER_B: OwnerKey = { issuer: "https://issuer-b.test", subject: "same-subject-1f0c" };
const LIMITS = { packsLive: 10, sessionsPerMonth: 100 };
const CODE = /^share_[0-9a-f]{32}$/;

let workloads: WorkloadProcess[] = [];
let schema: TestSchema | undefined;
let closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const running of workloads) await running.shutdown();
  workloads = [];
  for (const close of closers) await close();
  closers = [];
  await schema?.drop();
  schema = undefined;
});

async function durable(): Promise<StorageProfile> {
  schema ??= await createTestSchema();
  return { kind: "durable", store: configurationFor(schema.schema) };
}

async function raw(): Promise<RawSchemaClient> {
  const client = await RawSchemaClient.connect(schema!.schema);
  closers.push(() => client.close());
  return client;
}

const boot = (storage: StorageProfile) =>
  startWorkload({
    listen: { host: "127.0.0.1", port: 0 },
    determinism: { kind: "default" },
    otlpEndpoint: null,
    handoff: TEST_HANDOFF,
    catalogue: TEST_CATALOGUE,
    storage,
  });

async function start(storage: StorageProfile): Promise<string> {
  const started = await boot(storage);
  if (!started.ok) throw new Error(`startWorkload failed: ${JSON.stringify(started.error)}`);
  workloads.push(started.value);
  return `http://127.0.0.1:${started.value.listening.port}`;
}

async function stopAll(): Promise<void> {
  for (const running of workloads) await running.shutdown();
  workloads = [];
}

async function call(base: string, owner: OwnerKey, method: string, path: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", [ASSERTION_HEADER]: assertionFor(method, path, owner) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, cache: response.headers.get("cache-control"), body: text === "" ? {} : JSON.parse(text) };
}

const codeOf = async (base: string, owner: OwnerKey): Promise<string> => {
  const answer = await call(base, owner, "PUT", "/account/sharing-code");
  expect(answer.status).toBe(200);
  return answer.body.sharingCode as string;
};

/** Every row of the tables the migration must not touch, as the database serialises it. */
async function digest(client: RawSchemaClient): Promise<Record<string, string[]>> {
  const found: Record<string, string[]> = {};
  for (const table of ["pack", "pack_version", "content_epoch", "campaign_pointer", "session_start", "session", "save", "profile"]) {
    const { rows } = await client.query<{ r: string }>(`select (to_jsonb(t) - 'receipt')::text as r from ${table} t order by 1`);
    found[table] = rows.map((row) => row.r);
  }
  return found;
}

/** Puts a G5 database back into G4's shape, so the G5 migration runs over real G4 rows. */
async function backToG4(client: RawSchemaClient): Promise<void> {
  for (const table of ["class_pointer", "version_label", "pack_pin", "pack_audience", "pack_visibility", "account_sharing_code"]) {
    await client.query(`drop table ${table}`);
  }
  await client.query("alter table catalogue_change drop constraint catalogue_change_kind_check");
  await client.query("alter table catalogue_change add constraint catalogue_change_kind_check check (kind in ('publish', 'take_down'))");
  await client.query("alter table pack_version drop column receipt");
  await client.query("delete from pgmigrations where name like '%g5-%'");
}

describe("S2.1 and S2.3 — the migration over G4 data", () => {
  it("adds one public row per pack, changes no existing row, and serves every pack as before", async () => {
    const storage = await durable();
    let base = await start(storage);
    expect((await call(base, MEMBER_A, "POST", "/account/packs", overridePack())).status).toBe(201);
    expect((await call(base, MEMBER_B, "POST", "/account/packs", newCampaignPack())).status).toBe(201);
    const session = await call(base, MEMBER_A, "POST", "/v1/create-session", { campaignId: BUILT_IN_CAMPAIGN });
    expect(session.status).toBe(200);
    const sessionId = session.body.sessionId as string;
    const saved = await call(base, MEMBER_A, "POST", "/v1/save-game", { sessionId });
    const scene = (await call(base, MEMBER_A, "POST", "/v1/get-scene", { sessionId })).body;
    await stopAll();

    const client = await raw();
    await backToG4(client);
    const before = await digest(client);
    expect((await migrateToHead(schema!.connection)).ok).toBe(true);
    expect(await digest(client)).toEqual(before);
    const { rows } = await client.query("select pack_id, kind from pack_visibility order by pack_id");
    expect(rows).toEqual([
      { pack_id: "new-campaign-pack", kind: "public" },
      { pack_id: "override-pack", kind: "public" },
    ]);
    for (const table of ["class_pointer", "account_sharing_code"]) {
      expect((await client.query(`select 1 from ${table}`)).rowCount, table).toBe(0);
    }

    base = await start(storage);
    expect((await call(base, MEMBER_A, "POST", "/v1/get-scene", { sessionId })).body).toEqual(scene);
    expect((await call(base, MEMBER_A, "POST", "/v1/load-game", { saveId: saved.body.saveId })).status).toBe(200);
    for (const campaignId of [BUILT_IN_CAMPAIGN, "member-campaign"]) {
      expect((await call(base, TEST_CATALOGUE_OWNER, "POST", "/v1/create-session", { campaignId })).status).toBe(200);
    }
  });

  it("S2.2: creates the schema on an empty database, and the change kinds are widened", async () => {
    await durable();
    const client = await raw();
    let seq = 0;
    const insert = (kind: string) =>
      client.query(
        "insert into catalogue_change (tenant_id, change_seq, kind, pack_id, actor_issuer, actor_subject, committed_at) " +
          "values ('t', $1, $2, 'p', 'i', 's', now())",
        [(seq += 1), kind],
      );
    for (const kind of ["publish", "take_down", "visibility", "pin", "unpin", "deprecation"]) await insert(kind);
    await expect(insert("rename")).rejects.toThrow(/catalogue_change_kind_check/);
  });
});

describe("S2.4 — a boot over rows that contradict each other fails naming them", () => {
  it("names a pack with no visibility row", async () => {
    const storage = await durable();
    const base = await start(storage);
    await call(base, MEMBER_A, "POST", "/account/packs", overridePack());
    await stopAll();
    await (await raw()).query("delete from pack_visibility where pack_id = 'override-pack'");

    const started = await boot(storage);
    expect(started.ok).toBe(false);
    expect(JSON.stringify(started)).toContain("CatalogueVisibilityMissing");
    expect(JSON.stringify(started)).toContain("override-pack");
  });

  it("names a class pointer the audience rows do not produce", async () => {
    const storage = await durable();
    await start(storage);
    await stopAll();
    await (await raw()).query(
      "insert into class_pointer (tenant_id, class_id, campaign_id, state, change_seq) values ($1, 'no-such-class', 'c', 'withdrawn', 1)",
      [IMPLICIT_TENANT_ID],
    );

    const started = await boot(storage);
    expect(started.ok).toBe(false);
    expect(JSON.stringify(started)).toContain("CatalogueClassUnknown");
    expect(JSON.stringify(started)).toContain("no-such-class");
  });
});

describe.each(["in-memory", "durable"] as const)("S2.5 and S2.6 — visibility on the %s store", (kind) => {
  it("stores a new pack public, leaves a new version's visibility alone, and shows it to the owner", async () => {
    const storage: StorageProfile = kind === "durable" ? await durable() : { kind: "in-memory" };
    const base = await start(storage);
    await call(base, MEMBER_A, "POST", "/account/packs", overridePack());
    if (kind === "durable") await (await raw()).query("update pack_visibility set kind = 'unlisted'");
    await call(base, MEMBER_A, "POST", "/account/packs", overridePack({ version: "1.1.0", campaignVersion: "1.2.0" }));

    const listed = await call(base, TEST_CATALOGUE_OWNER, "GET", "/account/owner/packs");
    expect(listed.body.packs).toEqual([
      expect.objectContaining({
        packId: "override-pack",
        visibility: { kind: kind === "durable" ? "unlisted" : "public" },
        pinnedVersion: null,
      }),
    ]);
  });
});

/** The two stores over one tenant, each drawing codes from `draw`. */
async function stores(draw: () => string = newSharingCode): Promise<{ memory: CatalogueStore; postgres: CatalogueStore; elsewhere: CatalogueStore }> {
  await durable();
  const pool = openTestPool(schema!.schema);
  closers.push(() => pool.end());
  return {
    memory: createInMemoryCatalogueStore(LIMITS, draw),
    postgres: createDurableCatalogueStore(pool, IMPLICIT_TENANT_ID, LIMITS, draw),
    elsewhere: createDurableCatalogueStore(pool, "another-tenant" as TenantId, LIMITS),
  };
}

function value<T>(outcome: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  return outcome.value;
}

describe("S2.7 — both stores answer the same visibility rows", () => {
  it("after the same writes", async () => {
    const { memory, postgres } = await stores();
    for (const store of [memory, postgres]) {
      for (const [packId, actor] of [["b-pack", MEMBER_B], ["a-pack", MEMBER_A]] as const) {
        value(
          (await store.commit({
            kind: "publish", actor, packId, version: "1.0.0", digest: "d", body: {}, source: "upload", epochs: [], pointers: [],
          })) as never,
        );
      }
      value((await store.commit({ kind: "take_down", actor: TEST_CATALOGUE_OWNER, packId: "b-pack", epochs: [], pointers: [] })) as never);
    }
    const expected = value(await memory.loadVisibility());
    expect(value(await postgres.loadVisibility())).toEqual(expected);
    expect(expected.audiences.map((a) => [a.packId, a.visibility.kind, a.takenDown])).toEqual([
      ["a-pack", "public", false],
      ["b-pack", "public", true],
    ]);
  });
});

describe("S2.8 — PUT /account/sharing-code", () => {
  it("refuses an unverified call and answers only the caller's own code, the same every time", async () => {
    const storage = await durable();
    let base = await start(storage);
    expect((await fetch(`${base}/account/sharing-code`, { method: "PUT" })).status).toBe(401);

    const logged = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    const answers = await Promise.all(Array.from({ length: 8 }, () => call(base, MEMBER_A, "PUT", "/account/sharing-code")));
    const code = answers[0]!.body.sharingCode as string;
    expect(code).toMatch(CODE);
    for (const answer of answers) expect(answer).toEqual({ status: 200, cache: "no-store", body: { sharingCode: code } });

    // A named target selects nothing.
    expect((await call(base, MEMBER_B, "PUT", "/account/sharing-code", MEMBER_A)).body.sharingCode).not.toBe(code);
    expect((await call(base, MEMBER_A, "GET", "/account/sharing-code")).body.code).toBe("unknown_operation");

    await call(base, TEST_CATALOGUE_OWNER, "PUT", "/account/owner/accounts/suspension", { ...MEMBER_A, suspended: true });
    expect(await codeOf(base, MEMBER_A)).toBe(code);
    expect(await codeOf(base, TEST_CATALOGUE_OWNER)).toMatch(CODE);
    expect(JSON.stringify(logged.map((spy) => spy.mock.calls))).not.toContain("share_");
    for (const spy of logged) spy.mockRestore();

    await stopAll();
    base = await start(storage);
    expect(await codeOf(base, MEMBER_A)).toBe(code);
  });
});

describe.each(["memory", "postgres"] as const)("S2.9 — codes in the %s store", (which) => {
  it("gives equal subjects under two issuers two codes, and resolves only exact codes in order", async () => {
    const all = await stores();
    const store = all[which];
    const a = value(await store.getOrCreateSharingCode(MEMBER_A));
    const b = value(await store.getOrCreateSharingCode(MEMBER_B));
    expect(a).not.toBe(b);
    expect(value(await store.resolveSharingCodes([b, a]))).toEqual([MEMBER_B, MEMBER_A]);
    expect(value(await store.resolveSharingCodes([a, newSharingCode()]))).toBeUndefined();
    expect(value(await store.resolveSharingCodes([a.toUpperCase()]))).toBeUndefined();
    expect(value(await store.sharingCodesFor([MEMBER_B, TEST_CATALOGUE_OWNER, MEMBER_A]))).toEqual([b, undefined, a]);
    if (which === "postgres") expect(value(await all.elsewhere.resolveSharingCodes([a]))).toBeUndefined();
  });

  it("draws again when a code is another account's, and never moves an issued one", async () => {
    const first = newSharingCode();
    const second = newSharingCode();
    const draws = [first, first, second];
    const store = (await stores(() => draws.shift() ?? second))[which];
    expect(value(await store.getOrCreateSharingCode(MEMBER_A))).toBe(first);
    expect(value(await store.getOrCreateSharingCode(MEMBER_B))).toBe(second);
    expect(value(await store.getOrCreateSharingCode(MEMBER_A))).toBe(first);
  });

  it("answers one code to concurrent first calls", async () => {
    const store = (await stores())[which];
    const codes = await Promise.all(Array.from({ length: 10 }, async () => value(await store.getOrCreateSharingCode(MEMBER_A))));
    expect(new Set(codes).size).toBe(1);
  });
});

describe("S2.10 — a code outlives the account's data, and an outage is a storage failure", () => {
  it("keeps the code through account deletion, and writes no catalogue change for issuing it", async () => {
    const storage = await durable();
    const base = await start(storage);
    const code = await codeOf(base, MEMBER_A);
    expect((await call(base, MEMBER_A, "DELETE", "/account")).status).toBe(204);
    expect(await codeOf(base, MEMBER_A)).toBe(code);
    const client = await raw();
    for (const table of ["catalogue_change", "content_epoch", "campaign_pointer", "session"]) {
      expect((await client.query(`select 1 from ${table}`)).rowCount, table).toBe(0);
    }

    await client.query("alter table account_sharing_code rename to gone");
    const failed = await call(base, MEMBER_A, "PUT", "/account/sharing-code");
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe("storage_failure");
    const pool = openTestPool(schema!.schema);
    closers.push(() => pool.end());
    const store = createDurableCatalogueStore(pool, IMPLICIT_TENANT_ID, LIMITS);
    expect((await store.resolveSharingCodes([code])).ok).toBe(false);
  });
});

describe("viewer classes (invariant 169)", () => {
  it("is empty while every live pack is public or unlisted, and groups accounts by their restricted packs", () => {
    const audience = (packId: string, visibility: Parameters<typeof classesOf>[0][number]["visibility"], takenDown = false) => ({
      packId, publisher: MEMBER_A, visibility, takenDown,
    });
    expect(classesOf([audience("p", { kind: "public" }), audience("u", { kind: "unlisted" })]).classes.size).toBe(0);
    expect(classesOf([audience("gone", { kind: "private" }, true)]).classes.size).toBe(0);
    const classes = classesOf([audience("s", { kind: "shared", named: [MEMBER_B] }), audience("x", { kind: "private" })]);
    expect(classes.classes.size).toBe(2);
    expect(classes.classOf(MEMBER_A)).not.toBe(classes.classOf(MEMBER_B));
    expect(classes.members(classes.classOf(MEMBER_B)!)).toEqual([MEMBER_B]);
    expect(classes.classOf(TEST_CATALOGUE_OWNER)).toBeUndefined();
  });
});
