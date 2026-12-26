/**
 * AI authoring S4 (`design/ai-authoring/30-slices.md`): authoring revises the member's own pack and
 * plays it (scenarios A4, A5, A6, A13 and A16).
 */
import { generateKeyPairSync } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCheckPool, DEFAULT_CHECK_LIMITS } from "../src/check/pool.js";
import { createCheckServer } from "../src/check/server.js";
import { startWorkload } from "../src/lifecycle.js";
import { IMPLICIT_TENANT_ID } from "../src/store.js";
import type { HandoffSettings, OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
import { attachmentPack, libraryPack, storyHostPack } from "./fixtures/packs.js";
import { configurationFor, createTestSchema } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import {
  ASSERTION_HEADER,
  assertionFor,
  claimsFor,
  signCompact,
  TEST_CATALOGUE,
  TEST_CATALOGUE_OWNER,
  TEST_HANDOFF,
} from "./support/handoff.js";

const MEMBER: OwnerKey = { issuer: "https://issuer.test", subject: "author-1" };
const OTHER: OwnerKey = { issuer: "https://issuer.test", subject: "author-2" };

const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const AUTHORING: HandoffSettings = {
  issuer: "https://authoring.test/handoff",
  audience: "game-service.authoring.test",
  keys: new Map([["authoring-key", pair.publicKey]]),
  clockToleranceSeconds: 30,
  maxLifetimeSeconds: 60,
};

const id = (n: number): string => `ai-${n.toString(16).padStart(32, "0")}`;

/** A story pack as authoring writes one, its ids in the reserved format. */
function authored(options: { pack?: number; campaign?: number; version?: string } = {}): Record<string, unknown> {
  const { dependsOn: _dependsOn, ...pack } = structuredClone(storyHostPack()) as unknown as Record<string, any>;
  pack["id"] = id(options.pack ?? 1);
  pack["version"] = options.version ?? "1.0.0";
  pack["campaigns"][0].id = id(options.campaign ?? 2);
  return pack;
}

let checkServer: Server;
let checkUrl: string;
let workload: WorkloadProcess | undefined;
let schema: TestSchema | undefined;

beforeEach(async () => {
  checkServer = createCheckServer(createCheckPool(DEFAULT_CHECK_LIMITS));
  await new Promise<void>((resolve) => checkServer.listen(0, "127.0.0.1", resolve));
  checkUrl = `http://127.0.0.1:${(checkServer.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  checkServer.closeAllConnections();
  checkServer.close();
  await workload?.shutdown();
  workload = undefined;
  await schema?.drop();
  schema = undefined;
});

async function start(storage: StorageProfile = { kind: "in-memory" }, url: string | null = checkUrl): Promise<string> {
  const started = await startWorkload({
    listen: { host: "127.0.0.1", port: 0 },
    determinism: { kind: "default" },
    otlpEndpoint: null,
    handoff: TEST_HANDOFF,
    authoringHandoff: AUTHORING,
    catalogue: TEST_CATALOGUE,
    storage,
    ...(url === null ? {} : { checkUrl: url }),
  });
  if (!started.ok) throw new Error(`startWorkload failed: ${JSON.stringify(started.error)}`);
  workload = started.value;
  return `http://127.0.0.1:${started.value.listening.port}`;
}

async function send(base: string, method: string, path: string, assertion: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", [ASSERTION_HEADER]: assertion },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as any) };
}

const asMember = (base: string, owner: OwnerKey, method: string, path: string, body?: unknown) =>
  send(base, method, path, assertionFor(method, path, owner), body);

function asAuthoring(base: string, path: string, body: unknown, owner: OwnerKey = MEMBER) {
  const assertion = signCompact(
    { keyId: "authoring-key", privateKey: pair.privateKey },
    { alg: "ES256", kid: "authoring-key", typ: "szd-principal+jwt" },
    {
      ...claimsFor(owner, { method: "POST", pathAndQuery: path, assertion: undefined }, new Date(), {
        iss: AUTHORING.issuer,
        aud: AUTHORING.audience,
      }),
      tid: IMPLICIT_TENANT_ID,
    },
  );
  return send(base, "POST", path, assertion, body);
}

const publish = (base: string, pack: unknown, expectation?: unknown, owner?: OwnerKey) =>
  asAuthoring(base, "/authoring/publish", expectation === undefined ? { pack } : { pack, expect: expectation }, owner);
const read = (base: string, packId: string, version?: string, owner?: OwnerKey) =>
  asAuthoring(base, "/authoring/pack", version === undefined ? { packId } : { packId, version }, owner);

/** What a revision must expect, as the read route showed it. */
async function shown(base: string, packId: string) {
  const { revision, audience, pinnedVersion } = (await read(base, packId)).body;
  return { revision, audience, pinnedVersion };
}

/** A later version of `authored()`'s pack, its content different so the bytes are too. */
function revised(version: string, mark = version): Record<string, any> {
  const pack = authored({ version }) as Record<string, any>;
  pack["strings"]["revision.mark"] = mark;
  return pack;
}

function withCampaign(pack: Record<string, any>, campaign: number): Record<string, any> {
  pack["campaigns"].push({ ...structuredClone(pack["campaigns"][0]), id: id(campaign) });
  return pack;
}

const setVisibility = (base: string, packId: string, kind: string) =>
  asMember(base, MEMBER, "PUT", `/account/packs/${packId}/visibility`, { visibility: { kind } });
const pin = (base: string, packId: string, version: string) =>
  asMember(base, MEMBER, "PUT", `/account/packs/${packId}/pin`, { version });
const unpin = (base: string, packId: string) => asMember(base, MEMBER, "DELETE", `/account/packs/${packId}/pin`);
const ownPacks = async (base: string) => (await asMember(base, MEMBER, "GET", "/account/packs")).body;

async function publishFirst(base: string): Promise<void> {
  const first = await publish(base, authored());
  expect(first.status, JSON.stringify(first.body)).toBe(201);
}

const STORAGES: ReadonlyArray<readonly [string, () => Promise<StorageProfile>]> = [
  ["in memory", async () => ({ kind: "in-memory" })],
  [
    "durable",
    async () => {
      schema = await createTestSchema();
      return { kind: "durable", store: configurationFor(schema.schema) };
    },
  ],
];

describe.each(STORAGES)("authoring revises the member's own pack (%s)", (_name, storage) => {
  it("reads the latest publish, revises it, and lists it", async () => {
    const base = await start(await storage());
    await publishFirst(base);

    const before = await read(base, id(1));
    expect(before.body).toMatchObject({ version: "1.0.0", visibility: "private", pinnedVersion: null });
    expect(before.body.pack).not.toHaveProperty("dependsOn");

    const next = await publish(base, withCampaign(revised("1.1.0"), 3), await shown(base, id(1)));
    expect(next.status, JSON.stringify(next.body)).toBe(201);
    expect(next.body).not.toHaveProperty("pinnedVersion");

    const listed = (await asAuthoring(base, "/authoring/packs", {})).body.packs;
    expect(listed).toMatchObject([{ packId: id(1), currentVersion: "1.1.0", supported: true, campaigns: [id(2), id(3)], titles: { [id(2)]: expect.any(String), [id(3)]: expect.any(String) } }]);
    expect((await read(base, id(1), "1.0.0")).body).toMatchObject({
      version: "1.0.0",
      latestVersion: "1.1.0",
      revision: listed[0].revision,
    });
  });

  it("A4: of two revisions from one base on a pinned pack one publishes, and an unpin in between is a change", async () => {
    const base = await start(await storage());
    await publishFirst(base);
    await publish(base, revised("2.0.0"), await shown(base, id(1)));
    expect((await pin(base, id(1), "1.0.0")).status).toBe(200);

    const from = await shown(base, id(1));
    const winner = await publish(base, revised("3.0.0", "first"), from);
    expect(winner.body).toMatchObject({ version: "3.0.0", pinnedVersion: "1.0.0" });
    // The same next version, as two revisions of one base usually name.
    expect((await publish(base, revised("3.0.0", "second"), from)).body.code).toBe("version_conflict");
    expect((await publish(base, revised("3.1.0", "second"), from)).body.code).toBe("version_conflict");

    const pinned = await shown(base, id(1));
    expect((await unpin(base, id(1))).status).toBe(200);
    expect((await publish(base, revised("4.0.0"), pinned)).body.code).toBe("state_changed");
  });

  it("A5: a visibility change is a change, and a re-read publishes under the new visibility", async () => {
    const base = await start(await storage());
    await publishFirst(base);
    const before = await shown(base, id(1));
    expect((await setVisibility(base, id(1), "public")).status).toBe(200);

    expect((await publish(base, revised("1.1.0"), before)).body.code).toBe("state_changed");
    expect((await ownPacks(base)).packs[0].versions).toHaveLength(1);

    const fresh = await shown(base, id(1));
    const removed = revised("1.1.0");
    removed["campaigns"][0].id = id(4);
    expect((await publish(base, removed, fresh)).body.code).toBe("campaign_removed");
    expect((await publish(base, revised("1.1.0"), fresh)).status).toBe(201);
    expect((await read(base, id(1))).body.visibility).toBe("public");
  });

  it("a campaign added to a public pack is one its players can start", async () => {
    const base = await start(await storage());
    await publishFirst(base);
    expect((await setVisibility(base, id(1), "public")).status).toBe(200);
    const startsFor = async () => (await asMember(base, OTHER, "POST", "/v1/create-session", { campaignId: id(3) })).status;
    expect(await startsFor()).not.toBe(200);

    const added = await publish(base, withCampaign(revised("1.1.0"), 3), await shown(base, id(1)));
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(await startsFor()).toBe(200);
  });

  it("A6: another member's pack answers as one that does not exist, and a new id must be reserved", async () => {
    const base = await start(await storage());
    await publishFirst(base);

    const theirs = await read(base, id(1), undefined, OTHER);
    const missing = await read(base, id(9), undefined, OTHER);
    expect([theirs.status, theirs.body.code]).toStrictEqual([404, "unknown_pack"]);
    expect([missing.status, missing.body.code]).toStrictEqual([404, "unknown_pack"]);

    const named = withCampaign(revised("1.1.0"), 3);
    named["campaigns"][1].id = "my-own-name";
    expect((await publish(base, named, await shown(base, id(1)))).body).toMatchObject({
      code: "id_not_reserved",
      ids: ["my-own-name"],
    });
  });

  it("revises a pack made by upload, keeping the ids it has", async () => {
    const base = await start(await storage());
    const uploaded = storyHostPack() as unknown as Record<string, any>;
    expect((await asMember(base, MEMBER, "POST", "/account/packs", uploaded)).status).toBe(201);
    const from = await read(base, uploaded["id"]);
    expect(from.status, JSON.stringify(from.body)).toBe(200);

    const next = { ...from.body.pack, version: "9.0.0" };
    const checked = await asAuthoring(base, "/authoring/check", { pack: next });
    expect(checked.body.findings).toStrictEqual([]);
    const published = await publish(base, next, await shown(base, uploaded["id"]));
    expect(published.status, JSON.stringify(published.body)).toBe(201);
  });

  it.each([
    [
      "dependsOn",
      libraryPack({ id: "library" }),
      { ...libraryPack({ id: "carrying" }), dependsOn: [{ id: "library", version: "1.0.0" }] },
    ],
    ["attachments", storyHostPack(), attachmentPack({ id: "carrying", choiceId: "detour" })],
    ["experimentGate", undefined, { ...libraryPack({ id: "carrying" }), experimentGate: { experimentId: "e", variant: "v" } }],
  ])("A13: a pack with %s is not revised, and stays as stored", async (member, needed, carrying) => {
    const base = await start(await storage());
    await publishFirst(base);
    for (const pack of needed === undefined ? [] : [needed]) {
      expect((await asMember(base, MEMBER, "POST", "/account/packs", pack)).status).toBe(201);
    }
    const uploaded = await asMember(base, MEMBER, "POST", "/account/packs", carrying);
    expect(uploaded.status, `${member}: ${JSON.stringify(uploaded.body)}`).toBe(201);
    expect((await setVisibility(base, "carrying", "private")).status).toBe(200);
    const before = await ownPacks(base);

    expect((await read(base, "carrying")).body.code).toBe("unsupported_pack");
    // A revision that expects exactly what is there is still refused, in the lane.
    const attempt = { ...authored(), id: "carrying", version: "9.0.0" };
    const from = { ...(await shown(base, id(1))), revision: uploaded.body.publishSeq };
    expect((await publish(base, attempt, from)).body.code).toBe("unsupported_pack");
    expect(await ownPacks(base)).toStrictEqual(before);
  });
});

describe("authoring plays the member's own campaigns, and nothing else", () => {
  const published = async () => {
    const base = await start();
    await publishFirst(base);
    return base;
  };
  const play = (base: string, operation: string, body: unknown, owner?: OwnerKey) =>
    asAuthoring(base, `/v1/${operation}`, body, owner);
  const answer = (sent: { status: number; body: any }) => [sent.status, sent.body.code];
  const builtIn = async (base: string): Promise<string> =>
    (await asMember(base, MEMBER, "POST", "/v1/list-campaigns", {})).body.campaigns.find(
      (entry: { campaignId: string }) => entry.campaignId !== id(2),
    ).campaignId;

  it("starts, reads and resumes a session of its own campaign", async () => {
    const base = await published();
    const started = await play(base, "create-session", { campaignId: id(2) });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    const { sessionId } = started.body;
    for (const operation of ["get-scene", "get-view", "resume-session"]) {
      expect((await play(base, operation, { sessionId })).status, operation).toBe(200);
    }
  });

  it("is unrouted for a campaign no pack of the member's provides, and another member's session", async () => {
    const base = await published();
    const campaignId = await builtIn(base);
    expect(answer(await play(base, "create-session", { campaignId }))).toStrictEqual([404, "unknown_operation"]);
    expect(answer(await play(base, "create-session", { campaignId: id(2) }, OTHER))).toStrictEqual([404, "unknown_operation"]);

    const session = (await asMember(base, MEMBER, "POST", "/v1/create-session", { campaignId })).body;
    expect(answer(await play(base, "get-view", { sessionId: session.sessionId }))).toStrictEqual([404, "unknown_operation"]);

    const own = (await play(base, "create-session", { campaignId: id(2) })).body;
    expect((await play(base, "get-view", { sessionId: own.sessionId }, OTHER)).body.code).toBe("unknown_session");
  });

  it("A16: a session started before a revision answers the same after it", async () => {
    const base = await published();
    const { sessionId } = (await play(base, "create-session", { campaignId: id(2) })).body;
    const before = (await play(base, "get-view", { sessionId })).body;

    expect((await publish(base, revised("2.0.0"), await shown(base, id(1)))).status).toBe(201);
    expect((await play(base, "get-view", { sessionId })).body).toStrictEqual(before);
    expect((await ownPacks(base)).packs[0].versions).toHaveLength(2);
  });
});
