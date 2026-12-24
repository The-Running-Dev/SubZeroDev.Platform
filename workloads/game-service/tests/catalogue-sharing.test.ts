/**
 * G5 S3 — a pack shared with named players changes only their play (`design/30-slices.md`, S3).
 */
import { afterEach, describe, expect, it } from "vitest";

import { startWorkload } from "../src/lifecycle.js";
import type { OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN, BUILT_IN_CASH, newCampaignPack, OVERRIDE_CASH, overridePack } from "./fixtures/packs.js";
import type { PackBody } from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, TEST_CATALOGUE, TEST_CATALOGUE_OWNER, TEST_HANDOFF } from "./support/handoff.js";

const ISSUER = "https://members.test";
const A: OwnerKey = { issuer: ISSUER, subject: "publisher-a" };
const B: OwnerKey = { issuer: ISSUER, subject: "named-b" };
const C: OwnerKey = { issuer: ISSUER, subject: "unnamed-c" };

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

async function raw(): Promise<RawSchemaClient> {
  const client = await RawSchemaClient.connect(schema!.schema);
  clients.push(client);
  return client;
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
  return { status: response.status, text, body: text === "" ? {} : JSON.parse(text) };
}

const codeOf = async (base: string, owner: OwnerKey): Promise<string> =>
  (await call(base, owner, "PUT", "/account/sharing-code")).body.sharingCode as string;

const pathOf = (pack: PackBody): string => `/account/packs/${pack.id}/versions/${pack.version}`;
const put = (base: string, owner: OwnerKey, pack: PackBody, visibility?: unknown) =>
  call(base, owner, "PUT", pathOf(pack), { pack, ...(visibility === undefined ? {} : { visibility }) });
const shared = (...recipientCodes: string[]) => ({ kind: "shared", recipientCodes });

/** A fresh start's answer, as text: the opening scene prints the starting cash. */
async function played(base: string, viewer: OwnerKey, campaignId: string = BUILT_IN_CAMPAIGN) {
  const started = await call(base, viewer, "POST", "/v1/create-session", { campaignId });
  const scene =
    started.status === 200 && started.body.sessionId !== undefined
      ? await call(base, viewer, "POST", "/v1/get-scene", { sessionId: started.body.sessionId })
      : undefined;
  return { sessionId: started.body.sessionId as string, text: `${started.text}${scene?.text ?? ""}`, scene: scene?.body };
}

async function cash(base: string, viewer: OwnerKey): Promise<"override" | "built-in"> {
  const { text } = await played(base, viewer);
  expect(text.includes(OVERRIDE_CASH) || text.includes(BUILT_IN_CASH), text).toBe(true);
  return text.includes(OVERRIDE_CASH) ? "override" : "built-in";
}

async function everyone(base: string): Promise<string[]> {
  return [await cash(base, A), await cash(base, B), await cash(base, C), await cash(base, TEST_CATALOGUE_OWNER)];
}

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durable },
];

describe.each(STORAGES)("G5 S3 on $name storage", ({ storage }) => {
  it("S3.1: a pack shared with B is played by B and its publisher, and by nobody else", async () => {
    const base = await start(await storage());
    const answer = await put(base, A, overridePack(), shared(await codeOf(base, B)));
    expect(answer.status, answer.text).toBe(201);
    expect(await everyone(base)).toEqual(["override", "override", "built-in", "built-in"]);
  });

  it("S3.2 and S3.3: private reaches its publisher alone, public and unlisted reach everyone", async () => {
    const base = await start(await storage());
    expect((await put(base, A, overridePack(), { kind: "private" })).status).toBe(201);
    expect(await everyone(base)).toEqual(["override", "built-in", "built-in", "built-in"]);

    for (const kind of ["public", "unlisted"]) {
      const pack = newCampaignPack({ id: `${kind}-pack`, campaignId: `${kind}-campaign` });
      expect((await put(base, B, pack, { kind })).status).toBe(201);
      for (const viewer of [A, B, C]) {
        expect((await call(base, viewer, "POST", "/v1/create-session", { campaignId: `${kind}-campaign` })).status).toBe(200);
      }
    }
  });

  it("S3.7: every unusable visibility answers the same refusal and writes nothing", async () => {
    const base = await start(await storage());
    const code = await codeOf(base, B);
    const unissued = `share_${"0".repeat(32)}`;
    const bad: unknown[] = [
      undefined,
      { kind: "friends" },
      shared(),
      shared(...Array.from({ length: 201 }, (_, i) => `share_${i.toString(16).padStart(32, "0")}`)),
      shared(code, code),
      shared("share_nope"),
      shared(unissued),
      shared(code, unissued),
      { kind: "shared", named: [B] },
      { kind: "shared", recipientCodes: [code], issuer: ISSUER },
      { kind: "public", recipientCodes: [code] },
    ];
    const answers = [];
    for (const visibility of bad) answers.push(await put(base, A, overridePack(), visibility));
    for (const answer of answers) {
      expect(answer.status, answer.text).toBe(400);
      expect({ ...answer.body, correlation: null }).toEqual({ ...answers[0]!.body, correlation: null });
    }
    expect(answers[0]!.text).toContain("visibility_malformed");
    expect(await everyone(base)).toEqual(["built-in", "built-in", "built-in", "built-in"]);
  });

  it("S3.7: 200 distinct issued codes are accepted", async () => {
    const base = await start(await storage());
    const codes: string[] = [];
    for (let i = 0; i < 200; i++) codes.push(await codeOf(base, { issuer: ISSUER, subject: `recipient-${i}` }));
    const answer = await put(base, A, overridePack(), shared(...codes));
    expect(answer.status, answer.text).toBe(201);
  });

  it("S3.8 and S3.11: a replay answers the first receipt and changes no audience", async () => {
    const base = await start(await storage());
    const code = await codeOf(base, B);
    const first = await put(base, A, overridePack(), shared(code));
    expect(first.status, first.text).toBe(201);
    expect(first.body.campaigns).toEqual([BUILT_IN_CAMPAIGN]);
    expect(first.text).not.toContain("share_");
    expect(first.text).not.toContain(B.subject);

    for (const visibility of [{ kind: "public" }, { kind: "private" }, undefined]) {
      const again = await put(base, A, overridePack(), visibility);
      expect(again.status, again.text).toBe(200);
      expect(again.body).toEqual({ ...first.body, replayed: true });
    }
    expect(await everyone(base)).toEqual(["override", "override", "built-in", "built-in"]);

    const changed = await put(base, A, overridePack({ startingCashCents: 8800 }), shared(code));
    expect(changed.text).toContain("version_exists");
  });

  it("S3.8: POST /account/packs still publishes a new pack as public", async () => {
    const base = await start(await storage());
    expect((await call(base, A, "POST", "/account/packs", overridePack())).status).toBe(201);
    expect(await everyone(base)).toEqual(["override", "override", "override", "override"]);
  });

  it("S3.11: neither another account nor a suspended publisher can test codes", async () => {
    const base = await start(await storage());
    expect((await put(base, A, overridePack(), { kind: "private" })).status).toBe(201);
    const guess = shared(`share_${"0".repeat(32)}`);
    const taken = await put(base, B, overridePack(), guess);
    expect(taken.text).toContain("pack_id_taken");

    const path = "/account/owner/accounts/suspension";
    expect((await call(base, TEST_CATALOGUE_OWNER, "PUT", path, { ...C, suspended: true })).status).toBeLessThan(300);
    const suspended = await put(base, C, newCampaignPack(), guess);
    expect(suspended.text).toContain("publishing_suspended");
  });

  it("S3.9: a private pack counts against packs_live", async () => {
    const base = await start(await storage());
    const path = "/account/owner/accounts/limits";
    const limited = await call(base, TEST_CATALOGUE_OWNER, "PUT", path, { ...A, packsLive: 1, sessionsPerMonth: null });
    expect(limited.status, limited.text).toBeLessThan(300);
    expect((await put(base, A, overridePack(), { kind: "private" })).status).toBe(201);
    expect((await put(base, A, newCampaignPack(), { kind: "private" })).text).toContain("pack_limit_reached");
  });
});

describe("G5 S3 on the database", () => {
  it("S3.4, S3.5 and S3.8: class rows exist only where a class differs, and equal lists share an epoch", async () => {
    const base = await start(await durable());
    const forB = newCampaignPack({ id: "for-b", campaignId: "b-campaign" });
    const forC = newCampaignPack({ id: "for-c", campaignId: "c-campaign" });
    expect((await put(base, A, forB, shared(await codeOf(base, B)))).status).toBe(201);
    const client = await raw();
    expect((await client.query("select campaign_id from class_pointer")).rows).toEqual([{ campaign_id: "b-campaign" }]);
    expect((await put(base, A, forC, shared(await codeOf(base, C)))).status).toBe(201);

    // A sees both packs, B and C one each: A shares b-campaign's row content with B.
    const rows = await client.query<{ class_id: string; campaign_id: string; campaign_version: string }>(
      "select class_id, campaign_id, campaign_version from class_pointer order by campaign_id, class_id",
    );
    expect(rows.rows.map((row) => row.campaign_id)).toEqual(["b-campaign", "b-campaign", "c-campaign", "c-campaign"]);
    expect(rows.rows[0]!.campaign_version).toBe(rows.rows[1]!.campaign_version);
    expect((await client.query("select 1 from content_epoch where campaign_id = 'b-campaign'")).rowCount).toBe(1);
    expect((await client.query("select 1 from campaign_pointer where campaign_id <> $1", [BUILT_IN_CAMPAIGN])).rowCount).toBe(0);
    const stored = await client.query<{ t: string }>(
      "select (to_jsonb(v)::text) as t from pack_version v union all select to_jsonb(e)::text from content_epoch e",
    );
    expect(stored.rows.map((row) => row.t).join()).not.toContain("share_");
  });

  it("takes the class rows with a shared pack that is taken down", async () => {
    const base = await start(await durable());
    expect((await put(base, A, overridePack(), shared(await codeOf(base, B)))).status).toBe(201);
    const taken = await call(base, TEST_CATALOGUE_OWNER, "POST", "/account/owner/packs/override-pack/take-down");
    expect(taken.status, taken.text).toBeLessThan(300);
    expect((await (await raw()).query("select 1 from class_pointer")).rowCount).toBe(0);
    expect(await everyone(base)).toEqual(["built-in", "built-in", "built-in", "built-in"]);
  });

  it("S3.6 and S3.10: a restart resolves the same, and a session on shared content replays", async () => {
    const storage = await durable();
    let base = await start(storage);
    expect((await put(base, A, overridePack(), shared(await codeOf(base, B)))).status).toBe(201);
    const session = await played(base, B);
    const client = await raw();
    const classes = "select class_id, campaign_id, campaign_version from class_pointer order by 1, 2";
    const before = (await client.query(classes)).rows;
    await stopAll();

    base = await start(storage);
    expect(await everyone(base)).toEqual(["override", "override", "built-in", "built-in"]);
    expect((await client.query(classes)).rows).toEqual(before);
    expect((await call(base, B, "POST", "/v1/get-scene", { sessionId: session.sessionId })).body).toEqual(session.scene);
  });

  it("S3.7: a deleted account's code still names it, another tenant's does not, and an outage is a 503", async () => {
    const base = await start(await durable());
    const code = await codeOf(base, B);
    expect((await call(base, B, "DELETE", "/account")).status).toBeLessThan(300);
    expect((await put(base, A, overridePack(), shared(code))).status).toBe(201);

    const client = await raw();
    const foreign = `share_${"f".repeat(32)}`;
    await client.query(
      "insert into account_sharing_code (tenant_id, owner_issuer, owner_subject, code) values ('another', 'i', 's', $1)",
      [foreign],
    );
    expect((await put(base, A, newCampaignPack(), shared(foreign))).text).toContain("visibility_malformed");

    await client.query("alter table account_sharing_code rename to gone");
    const outage = await put(base, A, newCampaignPack(), shared(code));
    expect(outage.status, outage.text).toBe(503);
    expect(outage.text).toContain("storage_failure");
  });
});
