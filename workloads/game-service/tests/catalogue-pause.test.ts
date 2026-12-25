/**
 * G4 S2 — a failure after commit pauses instead of serving a stale pointer. When the runtime cannot
 * activate what the store committed, the campaigns the change touched are paused (new starts are
 * refused `503 content_paused`) until a reload succeeds; every other campaign keeps serving
 * (`design/g4/30-slices.md`, S2).
 *
 * S2.1–S2.5 inject their faults at the activation's own seams — a wrapped `CatalogueStore` and a
 * wrapped live archive — because neither fault can be produced over HTTP without a database that
 * lies. S2.6 and S2.7 corrupt real `content_epoch` rows and boot the real process over them.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  buildContentRegistry,
  buildWorldGraphMvpCampaign,
  createContentArchive,
  epochDigest,
  simulationKind,
  storyGraphKind,
  worldGraphKind,
} from "@the-running-dev/game-engine";
import type { ContentArchive, ContentRegistry, KindRegistry } from "@the-running-dev/game-engine";
import { afterEach, describe, expect, it, vi } from "vitest";

import { bootActivation, decodePack, startGate } from "../src/catalogue.js";
import { createInMemoryCatalogueStore } from "../src/catalogue-store.js";
import { startWorkload } from "../src/lifecycle.js";
import type {
  Activation,
  CatalogueChange,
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
import { configurationFor, connectionFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN, newCampaignPack, overridePack } from "./fixtures/packs.js";
import type { PackBody } from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, catalogueEnvironment, handoffEnvironment, TEST_CATALOGUE, TEST_HANDOFF } from "./support/handoff.js";

const OWNER_A: OwnerKey = { issuer: "https://issuer-a.test", subject: "member-a-51c0" };
const FAST_BACKOFF = { initialMs: 20, maxMs: 80 };

let activations: Activation[] = [];
let workloads: WorkloadProcess[] = [];
let schema: TestSchema | undefined;

afterEach(async () => {
  for (const activation of activations) activation.close();
  activations = [];
  for (const running of workloads) await running.shutdown();
  workloads = [];
  await schema?.drop();
  schema = undefined;
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(10);
  }
  return condition();
}

// ---------------------------------------------------------------------------------------------
// The activation's seams, with a fault that can be switched on and off.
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

type CommitFault = "none" | "unknown_after_commit" | "unknown_before_commit" | "throw" | "refused";
type RestoreFault = "none" | "integrity" | "throw";

interface Rig {
  readonly activation: Activation;
  readonly faults: { commit: CommitFault; restore: RestoreFault };
  /** Runs inside the wrapped calls: what the activation exposed at that moment. */
  readonly seen: { onLoadAll: (() => void) | undefined; onRestore: (() => void) | undefined };
  /** Holds every commit's answer (after it reached the store) until released. */
  hold(): () => void;
}

async function rig(): Promise<Rig> {
  const inner = createInMemoryCatalogueStore(TEST_CATALOGUE.defaults);
  const faults: Rig["faults"] = { commit: "none", restore: "none" };
  const seen: Rig["seen"] = { onLoadAll: undefined, onRestore: undefined };
  let gate: Promise<void> | undefined;

  const store: CatalogueStore = {
    loadAll: async () => {
      seen.onLoadAll?.();
      return inner.loadAll();
    },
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
      const fault = faults.commit;
      if (fault === "unknown_before_commit") return err({ kind: "outcome_unknown" });
      if (fault === "refused") return err({ kind: "refused", error: { code: "StatementFailed", statement: "test" } });
      const committed = await inner.commit(change);
      if (gate !== undefined) await gate;
      if (fault === "throw") throw new Error("connection reset after commit");
      if (fault === "unknown_after_commit") return err({ kind: "outcome_unknown" });
      return committed;
    },
  };

  const registry = builtIn();
  const live = createContentArchive({ kinds: kinds(), initial: registry });
  const archive = new Proxy(live, {
    get(target, property, receiver) {
      if (property === "restore") {
        return (...args: Parameters<ContentArchive["restore"]>) => {
          seen.onRestore?.();
          if (faults.restore === "throw") throw new Error("restore failed");
          if (faults.restore === "integrity") {
            const form = args[0].form;
            return { outcome: "integrity_failure", ref: { campaignId: form.campaign.id, campaignVersion: form.campaign.version }, errors: [] };
          }
          return target.restore(...args);
        };
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });

  const booted = await bootActivation(store, registry, kinds(), archive, { reloadBackoff: FAST_BACKOFF });
  if (!booted.ok) throw new Error(`boot failed: ${JSON.stringify(booted.error)}`);
  activations.push(booted.value);
  return {
    activation: booted.value,
    faults,
    seen,
    hold() {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        gate = undefined;
        release();
      };
    },
  };
}

function submission(body: PackBody): PackSubmission {
  const decoded = decodePack(body);
  if (decoded === undefined) throw new Error("fixture did not decode");
  return { publisher: OWNER_A, pack: decoded.pack, body: decoded.body, source: "upload" };
}

/** The start gate over storage that never answers: a start that reaches it is the engine called. */
async function gateStart(activation: Activation, campaignId: string) {
  const open = vi.fn(() => ({ createSession: async () => ({ sessionId: "started" }) }));
  const storage = { persistence: () => ({}) } as unknown as OwnerScopedStorage;
  const outcome = await startGate(activation, storage, undefined as never).createSession(OWNER_A, { campaignId }, open as never);
  return { outcome, engineCalled: open.mock.calls.length > 0 };
}

const current = (activation: Activation, campaignId: string): string | undefined =>
  activation.channel.current({ campaignId } as never);

function expectPaused(activation: Activation, campaignId: string): void {
  const snapshot = activation.snapshot();
  expect(snapshot.status(campaignId)).toEqual({ state: "paused" });
  expect(snapshot.registry.campaigns.has(campaignId)).toBe(false);
  expect(current(activation, campaignId)).toBeUndefined();
}

// ---------------------------------------------------------------------------------------------
// S2.1 — restore fails after commit.
// ---------------------------------------------------------------------------------------------

describe.each(["integrity", "throw"] as const)("S2.1 — a restore that fails after commit pauses what it touched (%s)", (fault) => {
  it("answers live:false, pauses the campaign, refuses its starts before the engine, and keeps the rest serving", async () => {
    const { activation, faults } = await rig();
    expect((await activation.publish(submission(newCampaignPack({ id: "other-pack", campaignId: "other-campaign" })))).ok).toBe(true);
    const otherVersion = current(activation, "other-campaign");
    expect(otherVersion).toBeDefined();

    faults.restore = fault;
    const published = await activation.publish(submission(newCampaignPack()));
    expect(published.ok).toBe(true);
    if (!published.ok) return;
    expect(published.value.live).toBe(false);
    expect(published.value.campaigns).toEqual(["member-campaign"]);

    expectPaused(activation, "member-campaign");
    const refused = await gateStart(activation, "member-campaign");
    expect(refused.outcome).toEqual({ kind: "refused", refusal: { code: "content_paused", status: 503 } });
    expect(refused.engineCalled).toBe(false);

    for (const campaignId of [BUILT_IN_CAMPAIGN, "other-campaign"]) {
      expect(activation.snapshot().status(campaignId)?.state).toBe("live");
      const started = await gateStart(activation, campaignId);
      expect(started.outcome.kind).toBe("started");
      expect(started.engineCalled).toBe(true);
    }
    expect(current(activation, "other-campaign")).toBe(otherVersion);
  });
});

// ---------------------------------------------------------------------------------------------
// S2.2 — the commit's outcome is unknown.
// ---------------------------------------------------------------------------------------------

describe("S2.2 — a commit whose outcome is lost answers outcome_unknown and pauses", () => {
  it.each(["unknown_after_commit", "throw"] as const)(
    "%s: the retry after recovery answers the committed receipt",
    async (fault) => {
      const { activation, faults } = await rig();
      faults.commit = fault;
      const lost = await activation.publish(submission(newCampaignPack()));
      expect(lost).toEqual({ ok: false, error: { code: "outcome_unknown" } });
      expectPaused(activation, "member-campaign");
      expect((await gateStart(activation, "member-campaign")).outcome).toEqual({
        kind: "refused",
        refusal: { code: "content_paused", status: 503 },
      });

      faults.commit = "none";
      const retried = await activation.publish(submission(newCampaignPack()));
      expect(retried.ok).toBe(true);
      if (!retried.ok) return;
      expect(retried.value.replayed).toBe(true);
      expect(retried.value.live).toBe(true);
      expect(retried.value.campaigns).toEqual(["member-campaign"]);
      expect(activation.snapshot().status("member-campaign")?.state).toBe("live");
      expect((await gateStart(activation, "member-campaign")).outcome.kind).toBe("started");
    },
  );

  it("a commit that never reached the store: the retry commits", async () => {
    const { activation, faults } = await rig();
    faults.commit = "unknown_before_commit";
    expect(await activation.publish(submission(newCampaignPack()))).toEqual({ ok: false, error: { code: "outcome_unknown" } });
    expectPaused(activation, "member-campaign");

    faults.commit = "none";
    const retried = await activation.publish(submission(newCampaignPack()));
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.value.replayed).toBe(false);
    expect(retried.value.live).toBe(true);
    expect(activation.snapshot().status("member-campaign")?.state).toBe("live");
  });

  it("a refused commit changes nothing and pauses nothing", async () => {
    const { activation, faults } = await rig();
    faults.commit = "refused";
    expect(await activation.publish(submission(overridePack()))).toEqual({ ok: false, error: { code: "storage_failure" } });
    expect(activation.snapshot().status(BUILT_IN_CAMPAIGN)?.state).toBe("live");
    expect((await gateStart(activation, BUILT_IN_CAMPAIGN)).outcome.kind).toBe("started");
  });
});

// ---------------------------------------------------------------------------------------------
// S2.3 — the lane does not take a second change before the first one's pause is in the snapshot.
// ---------------------------------------------------------------------------------------------

describe("S2.3 — a second change waits for the first one's pause", () => {
  it("the second publish's first store call already sees the first change's campaign paused", async () => {
    const { activation, faults, seen, hold } = await rig();
    faults.commit = "unknown_after_commit";
    const release = hold();
    const first = activation.publish(submission(newCampaignPack()));
    const second = activation.publish(submission(newCampaignPack({ id: "second-pack", campaignId: "second-campaign" })));

    const statusAtSecond: (string | undefined)[] = [];
    seen.onLoadAll = () => statusAtSecond.push(activation.snapshot().status("member-campaign")?.state);
    await sleep(30);
    // The first is still inside its commit; the second has not touched the store.
    expect(statusAtSecond).toEqual([]);
    faults.commit = "none";
    release();

    expect(await first).toEqual({ ok: false, error: { code: "outcome_unknown" } });
    const answered = await second;
    expect(answered.ok).toBe(true);
    expect(statusAtSecond[0]).toBe("paused");
  });
});

// ---------------------------------------------------------------------------------------------
// S2.4 — the reload clears every pause without a restart.
// ---------------------------------------------------------------------------------------------

describe("S2.4 — once the fault clears, a reload makes every campaign live at its committed pointer", () => {
  it("the scheduled reload retries with backoff while the fault holds, then clears the pause", async () => {
    const { activation, faults, seen } = await rig();
    faults.restore = "integrity";
    const published = await activation.publish(submission(newCampaignPack()));
    expect(published.ok && published.value.live).toBe(false);
    expectPaused(activation, "member-campaign");

    // The reload restores through the same failing seam, so it fails and is rescheduled.
    let attempts = 0;
    seen.onLoadAll = () => {
      attempts += 1;
    };
    expect(await until(() => attempts >= 2)).toBe(true);
    expectPaused(activation, "member-campaign");

    faults.restore = "none";
    expect(await until(() => activation.snapshot().status("member-campaign")?.state === "live")).toBe(true);
    const status = activation.snapshot().status("member-campaign");
    const committed = status?.state === "live" ? status.campaignVersion : undefined;
    expect(committed).toBeDefined();
    expect(current(activation, "member-campaign")).toBe(committed);
    expect(activation.snapshot().registry.campaigns.get("member-campaign")?.version).toBe(committed);
    expect((await gateStart(activation, "member-campaign")).outcome.kind).toBe("started");
  });

  it("an explicit reload clears the pause and moves the campaign to its committed pointer", async () => {
    const { activation, faults } = await rig();
    const builtInVersion = activation.snapshot().registry.campaigns.get(BUILT_IN_CAMPAIGN)?.version;
    faults.commit = "unknown_after_commit";
    expect((await activation.publish(submission(overridePack()))).ok).toBe(false);
    expectPaused(activation, BUILT_IN_CAMPAIGN);
    faults.commit = "none";

    expect(await activation.reload()).toEqual({ ok: true, value: undefined });
    const status = activation.snapshot().status(BUILT_IN_CAMPAIGN);
    expect(status?.state).toBe("live");
    const committed = status?.state === "live" ? status.campaignVersion : undefined;
    expect(committed).not.toBe(builtInVersion);
    expect(current(activation, BUILT_IN_CAMPAIGN)).toBe(committed);
    expect(activation.snapshot().registry.campaigns.get(BUILT_IN_CAMPAIGN)?.version).toBe(committed);
  });
});

// ---------------------------------------------------------------------------------------------
// S2.5 — a restore delayed after commit never exposes the new pointer.
// ---------------------------------------------------------------------------------------------

describe("S2.5 — while the new epoch is not yet held, starts play the previous version", () => {
  it("the snapshot and channel keep the previous version through the delayed commit answer and the restore", async () => {
    const { activation, seen, hold } = await rig();
    const before = activation.snapshot().registry.campaigns.get(BUILT_IN_CAMPAIGN)?.version;
    const offeredBefore = current(activation, BUILT_IN_CAMPAIGN);
    expect(before).toBeDefined();

    const registered: (string | undefined)[] = [];
    const offered: (string | undefined)[] = [];
    const look = (): void => {
      registered.push(activation.snapshot().registry.campaigns.get(BUILT_IN_CAMPAIGN)?.version);
      offered.push(current(activation, BUILT_IN_CAMPAIGN));
    };
    seen.onRestore = look;
    const release = hold();
    const publishing = activation.publish(submission(overridePack()));
    await sleep(30);
    // Committed in the store, the answer not yet back: a start now plays the previous version.
    look();
    expect((await gateStart(activation, BUILT_IN_CAMPAIGN)).outcome.kind).toBe("started");
    release();

    const published = await publishing;
    expect(published.ok && published.value.live).toBe(true);
    expect(registered.length).toBeGreaterThanOrEqual(2);
    for (const version of registered) expect(version).toBe(before);
    for (const version of offered) expect(version).toBe(offeredBefore);
    const after = activation.snapshot().registry.campaigns.get(BUILT_IN_CAMPAIGN)?.version;
    expect(after).not.toBe(before);
    expect(current(activation, BUILT_IN_CAMPAIGN)).toBe(after);
  });
});

// ---------------------------------------------------------------------------------------------
// S2.6, S2.7 — boot over stored epochs the engine will not take.
// ---------------------------------------------------------------------------------------------

async function durableStorage(): Promise<StorageProfile> {
  schema = await createTestSchema();
  return { kind: "durable", store: configurationFor(schema.schema) };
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

async function startOver(storage: StorageProfile): Promise<{ base: string; process: WorkloadProcess }> {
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
  return { base: `http://127.0.0.1:${started.value.listening.port}`, process: started.value };
}

async function stop(process: WorkloadProcess): Promise<void> {
  await process.shutdown();
  workloads = workloads.filter((running) => running !== process);
}

async function send(base: string, method: string, path: string, body: unknown): Promise<{ status: number; text: string }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", [ASSERTION_HEADER]: assertionFor(method, path, OWNER_A) },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

async function publishMemberCampaign(storage: StorageProfile): Promise<string> {
  const first = await startOver(storage);
  const uploaded = await send(first.base, "POST", "/account/packs", newCampaignPack());
  expect(uploaded.status, uploaded.text).toBe(201);
  await stop(first.process);
  const [epoch] = await rows("select campaign_version from content_epoch where campaign_id = $1", ["member-campaign"]);
  return epoch!["campaign_version"] as string;
}

describe("S2.6 — a stored epoch that fails integrity stops boot", () => {
  it("main.ts exits non-zero naming the campaign id and version", { timeout: 60_000 }, async () => {
    const storage = await durableStorage();
    const version = await publishMemberCampaign(storage);
    await rows("update content_epoch set stored = jsonb_set(stored, '{digest}', '\"tampered\"') where campaign_id = $1", [
      "member-campaign",
    ]);

    const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
    const mainEntry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...handoffEnvironment(),
      ...catalogueEnvironment(),
      GAME_SERVICE_PORT: "0",
      GAME_SERVICE_STORAGE: "durable",
      GAME_SERVICE_DB_CONNECTION_STRING: connectionFor(schema!.schema).connectionString,
      GAME_SERVICE_DB_SCHEMA: String(schema!.schema),
    };
    const child = spawn(process.execPath, [tsxCli, mainEntry], { cwd: fileURLToPath(new URL("..", import.meta.url)), env });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const code = await Promise.race([
      new Promise<number | null>((resolve) => child.once("exit", (exit) => resolve(exit))),
      sleep(45_000).then(() => "timed-out" as const),
    ]);
    if (code === "timed-out") child.kill();
    expect(code, stderr).not.toBe("timed-out");
    expect(code).not.toBe(0);
    expect(stderr).toContain("member-campaign");
    expect(stderr).toContain(version);
  });
});

describe("S2.7 — a stored epoch the engine reports unsupported is never offered", () => {
  it("the campaign whose pointer names it boots paused: 503 content_paused over HTTP and MCP, and unlisted", { timeout: 40_000 }, async () => {
    const storage = await durableStorage();
    await publishMemberCampaign(storage);

    const [epoch] = await rows("select stored from content_epoch where campaign_id = $1", ["member-campaign"]);
    const stored = epoch!["stored"] as { form: { campaign: Record<string, unknown> }; digest: string };
    stored.form.campaign["kindId"] = "a-kind-this-engine-lacks";
    stored.digest = epochDigest(stored.form as never);
    await rows("update content_epoch set stored = $2::jsonb, digest = $3 where campaign_id = $1", [
      "member-campaign",
      JSON.stringify(stored),
      stored.digest,
    ]);

    const { base } = await startOver(storage);
    const listed = await send(base, "POST", "/v1/list-campaigns", {});
    expect(listed.status).toBe(200);
    const campaigns = (JSON.parse(listed.text) as { campaigns: { campaignId: string }[] }).campaigns.map((entry) => entry.campaignId);
    expect(campaigns).toContain(BUILT_IN_CAMPAIGN);
    expect(campaigns).not.toContain("member-campaign");

    const viaHttp = await send(base, "POST", "/v1/create-session", { campaignId: "member-campaign" });
    expect(viaHttp.status, viaHttp.text).toBe(503);
    const body = JSON.parse(viaHttp.text) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["code", "correlation"]);
    expect(body["code"]).toBe("content_paused");

    const viaMcp = await send(base, "POST", "/mcp/call-tool", { name: "start_game", arguments: { campaignId: "member-campaign" } });
    expect(viaMcp.status, viaMcp.text).toBe(503);
    expect((JSON.parse(viaMcp.text) as Record<string, unknown>)["code"]).toBe("content_paused");

    expect((await send(base, "POST", "/v1/create-session", { campaignId: BUILT_IN_CAMPAIGN })).status).toBe(200);
    expect(await rows("select count(*)::int as n from session_start where campaign_id = $1", ["member-campaign"])).toEqual([{ n: 0 }]);
  });
});
