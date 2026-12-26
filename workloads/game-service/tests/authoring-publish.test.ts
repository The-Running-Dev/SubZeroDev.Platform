/**
 * AI authoring S3 (`design/ai-authoring/30-slices.md`): the authoring routes check a pack, publish it
 * as a new private pack, and say what became of a publication (scenarios A9 and A10).
 */
import {
  buildContentRegistry,
  buildWorldGraphMvpCampaign,
  createContentArchive,
  simulationKind,
  storyGraphKind,
  worldGraphKind,
} from "@the-running-dev/game-engine";
import type { ContentArchive, KindRegistry } from "@the-running-dev/game-engine";
import { generateKeyPairSync } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { bootActivation, decodePack } from "../src/catalogue.js";
import { createInMemoryCatalogueStore } from "../src/catalogue-store.js";
import { createCheckPool, DEFAULT_CHECK_LIMITS } from "../src/check/pool.js";
import { createCheckServer } from "../src/check/server.js";
import { startWorkload } from "../src/lifecycle.js";
import { IMPLICIT_TENANT_ID } from "../src/store.js";
import { err } from "../src/types.js";
import type { Activation, HandoffSettings, OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
import { overridePack, storyHostPack } from "./fixtures/packs.js";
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

function asAuthoring(base: string, path: string, pack: unknown, owner: OwnerKey = MEMBER) {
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
  return send(base, "POST", path, assertion, { pack });
}

const check = (base: string, pack: unknown, owner?: OwnerKey) => asAuthoring(base, "/authoring/check", pack, owner);
const publish = (base: string, pack: unknown, owner?: OwnerKey) => asAuthoring(base, "/authoring/publish", pack, owner);
const stateOf = async (base: string, pack: unknown, owner?: OwnerKey) =>
  (await asAuthoring(base, "/authoring/publication", pack, owner)).body.state as string;

const campaignIds = async (base: string, owner: OwnerKey): Promise<string> =>
  JSON.stringify((await asMember(base, owner, "POST", "/v1/list-campaigns", {})).body);

const durable = async (): Promise<StorageProfile> => {
  schema = await createTestSchema();
  return { kind: "durable", store: configurationFor(schema.schema) };
};

describe.each([
  ["in-memory", async (): Promise<StorageProfile> => ({ kind: "in-memory" })],
  ["durable", durable],
])("publishing through authoring (%s)", (_name, storage) => {
  it("checks, publishes a private pack, and replays the first receipt", async () => {
    const base = await start(await storage());
    expect(await check(base, authored())).toStrictEqual({ status: 200, body: { passed: true, findings: [] } });
    expect(await stateOf(base, authored())).toBe("not_committed");

    const first = await publish(base, authored());
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ packId: id(1), live: true, replayed: false, campaigns: [id(2)] });
    const again = await publish(base, authored());
    expect(again).toStrictEqual({ status: 200, body: { ...first.body, replayed: true } });
    expect(await stateOf(base, authored())).toBe("live");

    const own = (await asMember(base, MEMBER, "GET", "/account/packs")).body;
    expect(JSON.stringify(own)).toContain('"kind":"private"');
    expect(own.packs[0].versions).toHaveLength(1);
    expect(await campaignIds(base, MEMBER)).toContain(id(2));
    expect(await campaignIds(base, OTHER)).not.toContain(id(2));
  });
});

describe("what a publish refuses", () => {
  it("ids outside the reserved format, without saying whether they exist", async () => {
    const base = await start();
    const pack = { ...authored(), id: "story-host-pack" };
    expect((await publish(base, pack)).body).toMatchObject({ code: "id_not_reserved", ids: ["story-host-pack"] });
    expect((await check(base, pack)).body).toStrictEqual({
      passed: false,
      findings: [{ code: "id_not_reserved", detail: "story-host-pack" }],
    });
  });

  it("a pack that fails its checks, publishing nothing", async () => {
    const base = await start();
    const answer = await publish(base, { ...authored(), strings: {} });
    expect(answer.status).toBe(422);
    expect(answer.body.code).toBe("pack_check_failed");
    expect((await asMember(base, MEMBER, "GET", "/account/packs")).body.packs).toStrictEqual([]);
  });

  it("another version of the member's own pack, another's pack id, and a campaign id already seen", async () => {
    const base = await start();
    expect((await publish(base, authored())).status).toBe(201);
    expect((await publish(base, authored({ version: "1.0.1" }))).body.code).toBe("version_conflict");
    expect((await publish(base, authored(), OTHER)).body.code).toBe("pack_id_taken");
    expect((await publish(base, authored({ pack: 3 }))).body.code).toBe("campaign_id_taken");
    // Another member sees none of it, so the same campaign id is theirs to use.
    expect((await publish(base, authored({ pack: 4 }), OTHER)).status).toBe(201);
  });

  it("a suspended account", async () => {
    const base = await start();
    const suspended = await asMember(base, TEST_CATALOGUE_OWNER, "PUT", "/account/owner/accounts/suspension", {
      ...MEMBER,
      suspended: true,
    });
    expect(suspended.status).toBe(204);
    expect(await publish(base, authored())).toMatchObject({ status: 403, body: { code: "publishing_suspended" } });
  });

  it("answers check_busy with no check workload, and still replays", async () => {
    const base = await start({ kind: "in-memory" }, null);
    expect(await check(base, authored())).toMatchObject({ status: 503, body: { code: "check_busy" } });
    expect(await publish(base, authored())).toMatchObject({ status: 503, body: { code: "check_busy" } });
  });

  it("replays a committed publish when the check workload has gone", async () => {
    const base = await start();
    expect((await publish(base, authored())).status).toBe(201);
    checkServer.closeAllConnections();
    await new Promise<void>((resolve) => checkServer.close(() => resolve()));
    expect(await publish(base, authored())).toMatchObject({ status: 200, body: { replayed: true } });
  });

  it("a request that is not exactly one pack, or is too large", async () => {
    const base = await start();
    expect((await publish(base, "pack")).body.code).toBe("request_malformed");
    expect((await publish(base, { ...authored(), note: "x".repeat(1_100_000) })).body.code).toBe("pack_too_large");
  });

  it("is unrouted for a member", async () => {
    const base = await start();
    const unrouted = await asMember(base, MEMBER, "POST", "/authoring/no-such-operation", {});
    const answer = await asMember(base, MEMBER, "POST", "/authoring/publish", { pack: authored() });
    expect(answer.status).toBe(unrouted.status);
    expect(answer.body.code).toBe(unrouted.body.code);
  });
});

describe("what became of a publication", () => {
  it("is nobody else's to ask, and follows the member's later changes", async () => {
    const base = await start();
    await publish(base, authored());
    expect(await stateOf(base, authored(), OTHER)).toBe("not_committed");
    expect(await stateOf(base, { ...authored(), strings: {} })).toBe("not_committed");

    const newer = { ...authored({ version: "1.0.1" }), dependsOn: [] };
    expect((await asMember(base, MEMBER, "POST", "/account/packs", newer)).status).toBe(201);
    expect(await stateOf(base, authored())).toBe("superseded");

    const pinned = await asMember(base, MEMBER, "PUT", `/account/packs/${id(1)}/pin`, { version: "1.0.0" });
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    expect(await stateOf(base, authored())).toBe("live");
    expect(await stateOf(base, authored({ version: "1.0.1" }))).toBe("held");

    const taken = await asMember(base, TEST_CATALOGUE_OWNER, "POST", `/account/owner/packs/${id(1)}/take-down`);
    expect(taken.status).toBe(200);
    expect(await stateOf(base, authored())).toBe("taken_down");
  });
});

describe("committed is not the same as live", () => {
  const kinds = {
    [storyGraphKind.id]: storyGraphKind,
    [simulationKind.id]: simulationKind,
    [worldGraphKind.id]: worldGraphKind,
  } as KindRegistry;

  const activations: Activation[] = [];
  afterEach(() => {
    for (const activation of activations.splice(0)) activation.close();
  });

  async function rig() {
    const built = buildWorldGraphMvpCampaign();
    const registry = buildContentRegistry([built.value!]).value!;
    const inner = createInMemoryCatalogueStore(TEST_CATALOGUE.defaults);
    const faults = { restore: false, outcome: false, load: false };
    const store = {
      ...inner,
      commit: async (change: Parameters<typeof inner.commit>[0]) => {
        const committed = await inner.commit(change);
        return faults.outcome ? err({ kind: "outcome_unknown" as const }) : committed;
      },
      loadAll: async () => (faults.load ? err({ code: "Unreachable" as const }) : inner.loadAll()),
    };
    const live = createContentArchive({ kinds, initial: registry });
    const archive = new Proxy(live, {
      get(target, property, receiver) {
        if (property === "restore") {
          return (...args: Parameters<ContentArchive["restore"]>) => {
            if (faults.restore) throw new Error("restore failed");
            return target.restore(...args);
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const booted = await bootActivation(store, registry, kinds, archive, { reloadBackoff: { initialMs: 60_000, maxMs: 60_000 } });
    if (!booted.ok) throw new Error(`boot failed: ${JSON.stringify(booted.error)}`);
    activations.push(booted.value);
    const world = overridePack({ id: "world-pack" });
    const pack = decodePack({ ...world, campaigns: [{ ...world.campaigns[0], id: "world-new" }] })!;
    const submission = { publisher: MEMBER, pack: pack.pack, body: pack.body, source: "upload" as const };
    const state = () => booted.value.publicationState(MEMBER, "world-pack", "1.0.0", pack.digest);
    return { activation: booted.value, faults, submission, state };
  }

  it("activation that fails after the commit is pending, then live after a reload (A9)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { activation, faults, submission, state } = await rig();
    faults.restore = true;
    const published = await activation.publishAuthored(submission);
    expect(published).toMatchObject({ ok: true, value: { live: false } });
    faults.load = true;
    expect(await state()).toBe("unknown");
    faults.load = false;
    faults.restore = false;
    expect(await state()).toBe("live");
  });

  it("a lost commit outcome is unknown until the store can be read (A10)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { activation, faults, submission, state } = await rig();
    faults.outcome = true;
    faults.load = true;
    expect(await activation.publishAuthored(submission)).toStrictEqual({ ok: false, error: { code: "outcome_unknown" } });
    expect(await state()).toBe("unknown");
    faults.load = false;
    faults.outcome = false;
    expect(await state()).toBe("live");
    expect(await activation.publishAuthored(submission)).toMatchObject({ ok: true, value: { replayed: true } });
  });
});
