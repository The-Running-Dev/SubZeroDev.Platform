/**
 * G4 S8 — the owner takes down any pack (`design/g4/30-slices.md`, S8). `POST
 * /account/owner/packs/{packId}/take-down` removes a live pack whoever published it: the campaigns it
 * provided fall back to the next provider or the built-in, or are withdrawn (S8.1, S8.2); games
 * already playing it keep going (S8.3, decision A); its dependents drop with it (S8.4); its id takes
 * no new version (S8.5); a repeat answers the first receipt (S8.6); and it stops counting toward its
 * publisher's live packs (S8.7).
 */
import {
  buildContentRegistry,
  buildWorldGraphMvpCampaign,
  createContentArchive,
  simulationKind,
  storyGraphKind,
  worldGraphKind,
} from "@the-running-dev/game-engine";
import type { ContentRegistry, KindRegistry } from "@the-running-dev/game-engine";
import { afterEach, describe, expect, it, vi } from "vitest";

import { bootActivation, decodePack, startGate } from "../src/catalogue.js";
import { createInMemoryCatalogueStore } from "../src/catalogue-store.js";
import { startWorkload } from "../src/lifecycle.js";
import type {
  Activation,
  CatalogueChange,
  CatalogueSettings,
  CatalogueStore,
  CommitFailure,
  CommittedChange,
  OwnerKey,
  OwnerScopedStorage,
  Outcome,
  PackSubmission,
  StorageProfile,
  WorkloadProcess,
} from "../src/types.js";
import { err } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import {
  BUILT_IN_CAMPAIGN,
  BUILT_IN_CASH,
  libraryPack,
  newCampaignPack,
  OVERRIDE_CASH,
  overridePack,
  STORY_HOST,
  storyHostPack,
} from "./fixtures/packs.js";
import type { PackBody } from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, TEST_CATALOGUE, TEST_CATALOGUE_OWNER, TEST_HANDOFF } from "./support/handoff.js";

const MEMBERS_ISSUER = "https://members.test";
const MEMBER_A: OwnerKey = { issuer: MEMBERS_ISSUER, subject: "member-a-41f8" };
const MEMBER_B: OwnerKey = { issuer: MEMBERS_ISSUER, subject: "member-b-c20e" };
const PLAYER: OwnerKey = { issuer: MEMBERS_ISSUER, subject: "player-0b77" };
const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
/** A second override's starting cash, so a start can tell which provider it played. */
const LATER_CASH_CENTS = 5500;
const LATER_CASH = "cash 55.00";

let workloads: WorkloadProcess[] = [];
let activations: Activation[] = [];
let schema: TestSchema | undefined;

afterEach(async () => {
  for (const activation of activations) activation.close();
  activations = [];
  for (const running of workloads) await running.shutdown();
  workloads = [];
  await schema?.drop();
  schema = undefined;
});

async function durableStorage(): Promise<StorageProfile> {
  schema = await createTestSchema();
  return { kind: "durable", store: configurationFor(schema.schema) };
}

const STORAGES: ReadonlyArray<{ name: string; storage: () => Promise<StorageProfile> }> = [
  { name: "in-memory", storage: async () => ({ kind: "in-memory" }) },
  { name: "durable", storage: durableStorage },
];

interface Running {
  readonly base: string;
  readonly process: WorkloadProcess;
}

async function start(storage: StorageProfile, catalogue: CatalogueSettings = TEST_CATALOGUE): Promise<Running> {
  const started = await startWorkload({
    listen: { host: "127.0.0.1", port: 0 },
    determinism: { kind: "default" },
    otlpEndpoint: null,
    handoff: TEST_HANDOFF,
    catalogue,
    storage,
  });
  if (!started.ok) throw new Error(`startWorkload failed: ${JSON.stringify(started.error)}`);
  workloads.push(started.value);
  return { base: `http://127.0.0.1:${started.value.listening.port}`, process: started.value };
}

/** Stops `running` and starts a new process over the same storage. */
async function restart(running: Running, storage: StorageProfile): Promise<string> {
  await running.process.shutdown();
  workloads = workloads.filter((process) => process !== running.process);
  return (await start(storage)).base;
}

interface Answer {
  readonly status: number;
  readonly text: string;
}

async function call(base: string, principal: OwnerKey, method: string, path: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { [ASSERTION_HEADER]: assertionFor(method, path, principal), traceparent: TRACEPARENT };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, text: await response.text() };
}

const json = (answer: Answer): Record<string, unknown> => JSON.parse(answer.text) as Record<string, unknown>;
const upload = (base: string, publisher: OwnerKey, pack: unknown): Promise<Answer> => call(base, publisher, "POST", "/account/packs", pack);
const play = (base: string, operation: string, body: unknown): Promise<Answer> => call(base, PLAYER, "POST", `/v1/${operation}`, body);
const takeDown = (base: string, packId: string, principal: OwnerKey = TEST_CATALOGUE_OWNER): Promise<Answer> =>
  call(base, principal, "POST", `/account/owner/packs/${encodeURIComponent(packId)}/take-down`);

async function publish(base: string, publisher: OwnerKey, pack: unknown): Promise<void> {
  const answer = await upload(base, publisher, pack);
  expect(answer.status, answer.text).toBe(201);
}

interface Receipt {
  readonly packId: string;
  readonly changeSeq: number;
  readonly live: boolean;
  readonly fellBack: readonly string[];
  readonly withdrawn: readonly string[];
}

async function takenDown(base: string, packId: string): Promise<Receipt> {
  const answer = await takeDown(base, packId);
  expect(answer.status, answer.text).toBe(200);
  return JSON.parse(answer.text) as Receipt;
}

/** A fresh start of `campaignId`, answered 200. */
async function fresh(base: string, campaignId: string): Promise<{ sessionId: string; text: string }> {
  const answer = await play(base, "create-session", { campaignId });
  expect(answer.status, answer.text).toBe(200);
  return { sessionId: json(answer)["sessionId"] as string, text: answer.text };
}

async function campaignIds(base: string): Promise<string[]> {
  const answer = await play(base, "list-campaigns", {});
  expect(answer.status, answer.text).toBe(200);
  return (json(answer)["campaigns"] as { campaignId: string }[]).map((entry) => entry.campaignId);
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

const epochRows = (): Promise<Record<string, unknown>[]> =>
  rows("select campaign_id, campaign_version, digest, change_seq from content_epoch order by change_seq, campaign_id");

async function pointerOf(campaignId: string): Promise<Record<string, unknown> | undefined> {
  const [row] = await rows("select state, campaign_version, change_seq from campaign_pointer where campaign_id = $1", [campaignId]);
  return row;
}

const ref = (id: string, version = "1.0.0"): { id: string; version: string } => ({ id, version });

// ---------------------------------------------------------------------------------------------

describe.each(STORAGES)("G4 S8 on $name storage", ({ name, storage }) => {
  it("S8.1: new starts play the earlier provider, reusing its stored epoch, then the built-in", async () => {
    const { base } = await start(await storage());
    await publish(base, MEMBER_A, overridePack({ id: "earlier-pack", campaignVersion: "1.1.0" }));
    const earlier = name === "durable" ? await pointerOf(BUILT_IN_CAMPAIGN) : undefined;
    await publish(base, MEMBER_B, overridePack({ id: "later-pack", campaignVersion: "1.2.0", startingCashCents: LATER_CASH_CENTS }));
    expect((await fresh(base, BUILT_IN_CAMPAIGN)).text).toContain(LATER_CASH);
    const before = name === "durable" ? await epochRows() : undefined;

    const receipt = await takenDown(base, "later-pack");
    expect(receipt).toMatchObject({ packId: "later-pack", live: true, fellBack: [BUILT_IN_CAMPAIGN], withdrawn: [] });
    expect((await fresh(base, BUILT_IN_CAMPAIGN)).text).toContain(OVERRIDE_CASH);
    if (before !== undefined) {
      // The earlier provider's resolution was stored when it was published: reused, not rewritten.
      expect(await epochRows()).toEqual(before);
      // The pointer moves back to the earlier provider's version (its content address).
      const pointer = await pointerOf(BUILT_IN_CAMPAIGN);
      expect(pointer).toMatchObject({ state: "live", campaign_version: earlier!["campaign_version"] });
      expect(Number(pointer!["change_seq"])).toBe(receipt.changeSeq);
    }

    const last = await takenDown(base, "earlier-pack");
    expect(last).toMatchObject({ fellBack: [BUILT_IN_CAMPAIGN], withdrawn: [] });
    expect((await fresh(base, BUILT_IN_CAMPAIGN)).text).toContain(BUILT_IN_CASH);
    expect(await campaignIds(base)).toContain(BUILT_IN_CAMPAIGN);
  });

  it("S8.2: the only provider of a campaign with no built-in withdraws it", async () => {
    const { base } = await start(await storage());
    await publish(base, MEMBER_A, newCampaignPack({ campaignId: "member-campaign" }));
    expect(await campaignIds(base)).toContain("member-campaign");

    const receipt = await takenDown(base, "new-campaign-pack");
    expect(receipt).toMatchObject({ packId: "new-campaign-pack", live: true, fellBack: [], withdrawn: ["member-campaign"] });

    const viaHttp = await play(base, "create-session", { campaignId: "member-campaign" });
    expect(viaHttp.status, viaHttp.text).toBe(410);
    expect(Object.keys(json(viaHttp)).sort()).toEqual(["code", "correlation"]);
    expect(json(viaHttp)["code"]).toBe("campaign_withdrawn");
    const viaMcp = await call(base, PLAYER, "POST", "/mcp/call-tool", { name: "start_game", arguments: { campaignId: "member-campaign" } });
    expect(viaMcp.status, viaMcp.text).toBe(410);
    expect(json(viaMcp)["code"]).toBe("campaign_withdrawn");
    expect(await campaignIds(base)).not.toContain("member-campaign");
    if (name === "durable") {
      expect(await rows("select count(*)::int as n from session_start where campaign_id = $1", ["member-campaign"])).toEqual([{ n: 0 }]);
    }
  });

  it("S8.3: a game started on the taken-down content keeps going, and its save loads", async () => {
    const profile = await storage();
    const running = await start(profile);
    await publish(running.base, MEMBER_A, newCampaignPack({ campaignId: "member-campaign" }));
    const { sessionId } = await fresh(running.base, "member-campaign");
    const saved = await play(running.base, "save-game", { sessionId });
    expect(saved.status, saved.text).toBe(200);
    const saveId = json(saved)["saveId"] as string;
    const before = name === "durable" ? await epochRows() : undefined;

    await takenDown(running.base, "new-campaign-pack");
    const acted = await play(running.base, "submit-action", { sessionId, actionId: "advance_ticks", params: { ticks: 1 } });
    expect(acted.status, acted.text).toBe(200);
    expect((await play(running.base, "load-game", { saveId })).status).toBe(200);
    if (before === undefined) return;

    expect(await epochRows()).toEqual(before);
    // The epoch outlives a restart too: the new process restores it, and the save still loads.
    const base = await restart(running, profile);
    const loaded = await play(base, "load-game", { saveId });
    expect(loaded.status, loaded.text).toBe(200);
    const again = await play(base, "submit-action", { sessionId, actionId: "advance_ticks", params: { ticks: 1 } });
    expect(again.status, again.text).toBe(200);
  });

  it("S8.4: a dependent drops with the taken-down pack, and a new upload cannot name it", async () => {
    const { base } = await start(await storage());
    await publish(base, MEMBER_B, libraryPack({ id: "lib" }));
    await publish(base, MEMBER_A, storyHostPack({ dependsOn: [ref("lib")] }));
    await fresh(base, STORY_HOST);

    const receipt = await takenDown(base, "lib");
    expect(receipt).toMatchObject({ fellBack: [], withdrawn: ["lib-campaign", STORY_HOST] });
    expect((await play(base, "create-session", { campaignId: STORY_HOST })).status).toBe(410);
    expect(await campaignIds(base)).not.toContain(STORY_HOST);

    const refused = await upload(base, MEMBER_A, storyHostPack({ id: "another-host", dependsOn: [ref("lib")] }));
    expect(refused.status, refused.text).toBe(422);
    expect(json(refused)).toMatchObject({ code: "dependency_unavailable", missing: [ref("lib")] });
  });

  it("S8.5: a new version under the taken-down id answers 409 pack_taken_down", async () => {
    const { base } = await start(await storage());
    await publish(base, MEMBER_A, overridePack({ version: "1.0.0" }));
    await takenDown(base, "override-pack");
    const before = name === "durable" ? await rows("select pack_id, version from pack_version order by change_seq") : undefined;

    // The id still belongs to its publisher (invariant 134): anyone else is refused that first.
    for (const [publisher, code] of [
      [MEMBER_A, "pack_taken_down"],
      [MEMBER_B, "pack_id_taken"],
    ] as const) {
      const refused = await upload(base, publisher, overridePack({ version: "1.1.0", campaignVersion: "1.3.0" }));
      expect(refused.status, refused.text).toBe(409);
      expect(json(refused)["code"]).toBe(code);
    }
    expect((await fresh(base, BUILT_IN_CAMPAIGN)).text).toContain(BUILT_IN_CASH);
    if (before !== undefined) expect(await rows("select pack_id, version from pack_version order by change_seq")).toEqual(before);
  });

  it("S8.6: a repeat answers the first receipt, across a restart; a built-in or unknown id is 404", async () => {
    const profile = await storage();
    const running = await start(profile);
    await publish(running.base, MEMBER_A, overridePack());
    await publish(running.base, MEMBER_B, newCampaignPack({ campaignId: "member-campaign" }));

    const first = await takeDown(running.base, "new-campaign-pack");
    expect(first.status, first.text).toBe(200);
    const repeat = await takeDown(running.base, "new-campaign-pack");
    expect(repeat).toEqual(first);
    if (name === "durable") {
      const base = await restart(running, profile);
      expect(await takeDown(base, "new-campaign-pack")).toEqual(first);
      for (const packId of [BUILT_IN_CAMPAIGN, "never-published"]) {
        const missing = await takeDown(base, packId);
        expect(missing.status, missing.text).toBe(404);
        expect(json(missing)["code"]).toBe("unknown_pack");
      }
      return;
    }
    for (const packId of [BUILT_IN_CAMPAIGN, "never-published"]) {
      const missing = await takeDown(running.base, packId);
      expect(missing.status, missing.text).toBe(404);
      expect(json(missing)["code"]).toBe("unknown_pack");
    }
  });

  it("S8.7: the taken-down pack no longer counts toward its publisher's live packs", async () => {
    const { base } = await start(await storage(), { ...TEST_CATALOGUE, defaults: { packsLive: 1, sessionsPerMonth: 100_000 } });
    await publish(base, MEMBER_A, overridePack());
    const over = await upload(base, MEMBER_A, newCampaignPack());
    expect(over.status, over.text).toBe(403);
    expect(json(over)["code"]).toBe("pack_limit_reached");

    await takenDown(base, "override-pack");
    await publish(base, MEMBER_A, newCampaignPack());
    const listed = await call(base, TEST_CATALOGUE_OWNER, "GET", "/account/owner/packs");
    const packs = (json(listed)["packs"] as { packId: string; takenDownAt: string | null }[]).map((pack) => [pack.packId, pack.takenDownAt !== null]);
    expect(packs).toEqual([
      ["new-campaign-pack", false],
      ["override-pack", true],
    ]);
  });

  it("the take-down route is the owner's: anyone else gets the unrouted answer, and GET is an unknown operation", async () => {
    const { base } = await start(await storage());
    await publish(base, MEMBER_A, overridePack());
    const unrouted = await call(base, MEMBER_A, "POST", "/account/nobody/packs/override-pack/take-down");
    expect(await takeDown(base, "override-pack", MEMBER_A)).toEqual(unrouted);
    const wrongMethod = await call(base, TEST_CATALOGUE_OWNER, "GET", "/account/owner/packs/override-pack/take-down");
    expect(json(wrongMethod)["code"]).toBe("unknown_operation");
    expect((await fresh(base, BUILT_IN_CAMPAIGN)).text).toContain(OVERRIDE_CASH);
  });
});

// ---------------------------------------------------------------------------------------------
// The activation directly: the channel and the gate (S8.2), and an unknown commit answer.
// ---------------------------------------------------------------------------------------------

function kinds(): KindRegistry {
  return {
    [storyGraphKind.id]: storyGraphKind,
    [simulationKind.id]: simulationKind,
    [worldGraphKind.id]: worldGraphKind,
  } as KindRegistry;
}

function builtIn(): ContentRegistry {
  const campaign = buildWorldGraphMvpCampaign();
  if (!campaign.ok || campaign.value === undefined) throw new Error("built-in campaign did not build");
  const registry = buildContentRegistry([campaign.value]);
  if (!registry.ok || registry.value === undefined) throw new Error("built-in registry did not build");
  return registry.value;
}

async function activate(faults: { unknown: boolean } = { unknown: false }): Promise<Activation> {
  const inner = createInMemoryCatalogueStore(TEST_CATALOGUE.defaults);
  const store: CatalogueStore = {
    loadAll: () => inner.loadAll(),
    limits: (account) => inner.limits(account),
    liveCount: (publisher) => inner.liveCount(publisher),
    startsThisMonth: (account) => inner.startsThisMonth(account),
    setLabel: (label, actor) => inner.setLabel(label, actor),
    findStart: (owner, idempotencyKey) => inner.findStart(owner, idempotencyKey),
    setOverride: (account, override) => inner.setOverride(account, override),
    suspended: (account) => inner.suspended(account),
    setSuspended: (account, suspended) => inner.setSuspended(account, suspended),
    addReport: (report) => inner.addReport(report),
    listReports: () => inner.listReports(),
    importRecord: (source) => inner.importRecord(source),
    writeImportRecord: (record) => inner.writeImportRecord(record),
    loadVisibility: () => inner.loadVisibility(),
    getOrCreateSharingCode: (account) => inner.getOrCreateSharingCode(account),
    resolveSharingCodes: (codes) => inner.resolveSharingCodes(codes),
    sharingCodesFor: (accounts) => inner.sharingCodesFor(accounts),
    async commit(change: CatalogueChange): Promise<Outcome<CommittedChange, CommitFailure>> {
      const committed = await inner.commit(change);
      return faults.unknown && change.kind === "take_down" ? err({ kind: "outcome_unknown" }) : committed;
    },
  };
  const registry = builtIn();
  const archive = createContentArchive({ kinds: kinds(), initial: registry });
  const booted = await bootActivation(store, registry, kinds(), archive, { reloadBackoff: { initialMs: 20, maxMs: 80 } });
  if (!booted.ok) throw new Error(`boot failed: ${JSON.stringify(booted.error)}`);
  activations.push(booted.value);
  return booted.value;
}

function submission(body: PackBody): PackSubmission {
  const decoded = decodePack(body);
  if (decoded === undefined) throw new Error("fixture did not decode");
  return { publisher: MEMBER_A, pack: decoded.pack, body: decoded.body, source: "upload" };
}

async function gateStart(activation: Activation, campaignId: string) {
  const open = vi.fn(() => ({ createSession: async () => ({ sessionId: "started" }) }));
  const storage = { persistence: () => ({}) } as unknown as OwnerScopedStorage;
  const outcome = await startGate(activation, storage, undefined as never).createSession(PLAYER, { campaignId }, open as never);
  return { outcome, engineCalled: open.mock.calls.length > 0 };
}

describe("G4 S8 through the activation", () => {
  it("S8.2: a withdrawn campaign's channel answers undefined, and the gate refuses before the engine", async () => {
    const activation = await activate();
    expect((await activation.publish(submission(newCampaignPack({ campaignId: "member-campaign" })))).ok).toBe(true);
    expect(activation.channel.current({ campaignId: "member-campaign" } as never)).toBeDefined();

    const receipt = await activation.takeDown("new-campaign-pack", TEST_CATALOGUE_OWNER);
    expect(receipt.ok && receipt.value.withdrawn).toEqual(["member-campaign"]);
    expect(activation.snapshot().status("member-campaign")).toEqual({ state: "withdrawn" });
    expect(activation.snapshot().registry.campaigns.has("member-campaign")).toBe(false);
    expect(activation.channel.current({ campaignId: "member-campaign" } as never)).toBeUndefined();

    const gated = await gateStart(activation, "member-campaign");
    expect(gated.engineCalled).toBe(false);
    expect(gated.outcome).toMatchObject({ kind: "refused", refusal: { code: "campaign_withdrawn", status: 410 } });
  });

  it("an unknown commit answer pauses the touched campaigns and answers outcome_unknown", async () => {
    const activation = await activate({ unknown: true });
    expect((await activation.publish(submission(newCampaignPack({ campaignId: "member-campaign" })))).ok).toBe(true);

    const answer = await activation.takeDown("new-campaign-pack", TEST_CATALOGUE_OWNER);
    expect(answer).toEqual({ ok: false, error: { code: "outcome_unknown" } });
    expect(activation.snapshot().status("member-campaign")).toEqual({ state: "paused" });
    expect(activation.channel.current({ campaignId: "member-campaign" } as never)).toBeUndefined();
  });
});
