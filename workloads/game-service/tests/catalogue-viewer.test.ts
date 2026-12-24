/**
 * G5 S1 — a request reads one snapshot and builds its channel for its viewer
 * (`design/30-slices.md`, S1). No pack can be restricted yet, so two classes are made by composing
 * two real snapshots: one viewer is answered from the catalogue as it stood after one publish, the
 * other from the catalogue after the next.
 */
import type { McpToolName } from "@subzerodev/service-contract";
import { afterEach, describe, expect, it } from "vitest";

import { decodePack } from "../src/catalogue.js";
import { compose } from "../src/compose.js";
import { createDispatcher } from "../src/dispatch.js";
import { buildHttpSurface } from "../src/http-surface.js";
import { buildMcpSurface } from "../src/mcp-surface.js";
import type { Activation, CatalogueSnapshot, ComposedWorkload, JsonValue, OwnerKey } from "../src/types.js";
import { BUILT_IN_CAMPAIGN, newCampaignPack, overridePack, STORY_HOST, storyHostPack } from "./fixtures/packs.js";
import type { PackBody } from "./fixtures/packs.js";
import { TEST_CATALOGUE, TEST_HANDOFF } from "./support/handoff.js";
import { bodyJson, contract, post } from "./support/harness.js";

const OWNER_A: OwnerKey = { issuer: "https://issuer-a.test", subject: "viewer-a-9b21" };
const OWNER_B: OwnerKey = { issuer: "https://issuer-b.test", subject: "viewer-b-4c70" };
const ADVANCE = { actionId: "advance_ticks", params: { ticks: 1 } };

type Surface = "http" | "mcp";
const TOOLS: Readonly<Record<string, string>> = {
  "list-campaigns": "list_campaigns",
  "create-session": "start_game",
  "resume-session": "continue_game",
  "submit-action": "choose",
  "save-game": "save_game",
  "load-game": "load_game",
  "branch-session": "branch_session",
};

let workload: ComposedWorkload | undefined;

afterEach(async () => {
  await workload?.close();
  workload = undefined;
});

async function world(): Promise<{ composed: ComposedWorkload; activation: Activation }> {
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
  workload = composed.value;
  return { composed: composed.value, activation: composed.value.catalogue.activation()! };
}

/** The version a publish left the campaign on: an epoch's digest, not the pack's own version. */
function pointed(activation: Activation, campaignId: string): string {
  return activation.snapshot().pointedFor(OWNER_A, campaignId)!;
}

async function publish(activation: Activation, body: PackBody): Promise<void> {
  const decoded = decodePack(body)!;
  const published = await activation.publish({ publisher: OWNER_A, pack: decoded.pack, body: decoded.body, source: "upload" });
  if (!published.ok) throw new Error(`publish failed: ${JSON.stringify(published.error)}`);
}

/** One operation on one surface, over ports composed for `viewer` as the server composes them. */
async function call(
  composed: ComposedWorkload,
  surface: Surface,
  viewer: OwnerKey,
  operation: string,
  body: Record<string, unknown>,
): Promise<Record<string, any>> {
  const ports = composed.stores.forRequest(viewer);
  const dispatcher = createDispatcher(contract, ports.store, ports.lifecycle, ports.start);
  if (surface === "http") {
    const http = buildHttpSurface(contract, dispatcher);
    if (!http.ok) throw new Error("http surface");
    const answer = await post(http.value, `/v1/${operation}`, body);
    expect(answer.status, `${operation} over http`).toBe(200);
    return bodyJson(answer);
  }
  const mcp = buildMcpSurface(contract, dispatcher);
  if (!mcp.ok) throw new Error("mcp surface");
  const outcome = await mcp.value.callTool(TOOLS[operation] as McpToolName, body as JsonValue, null);
  if (outcome.kind !== "result") throw new Error(`${operation} over mcp: ${JSON.stringify(outcome)}`);
  return JSON.parse(outcome.value as string) as Record<string, any>;
}

/** The epoch a stored session is on. */
async function versionOf(composed: ComposedWorkload, sessionId: string): Promise<string> {
  const stored = await composed.serialization.snapshot();
  const session = stored.sessions.find((row) => row.id === sessionId);
  const found = /\\?"campaignVersion\\?":\s*\\?"([^"\\]+)/.exec(JSON.stringify(session?.blob));
  if (!found) throw new Error(`no campaignVersion in session ${sessionId}`);
  return found[1]!;
}

/** `after[v]` answers for viewer `v`; anyone else is answered from `rest`. */
function splitBy(rest: CatalogueSnapshot, after: ReadonlyMap<string, CatalogueSnapshot>): CatalogueSnapshot {
  const of = (viewer: OwnerKey): CatalogueSnapshot => after.get(viewer.subject) ?? rest;
  return {
    generation: rest.generation,
    registry: rest.registry,
    status: (id) => rest.status(id),
    statusFor: (v, id) => of(v).statusFor(v, id),
    startableRegistry: (v) => of(v).startableRegistry(v),
    listedRegistry: (v) => of(v).listedRegistry(v),
    classOf: (v) => (after.has(v.subject) ? `class-${v.subject}` : undefined),
    pointedFor: (v, id) => of(v).pointedFor(v, id),
  };
}

/** Only a story-graph session can adopt a newer version in play, so S1.3 runs on one. Its opening
 *  node gains a `wait` choice that leads back to it, so an action leaves the game running. */
function storyVersion(packVersion: string, campaignVersion: string): PackBody {
  const host = storyHostPack({ version: packVersion });
  const content = JSON.parse(JSON.stringify(host.campaigns[0]!["content"])) as {
    nodes: { start: { choices: Record<string, string>[] } };
  };
  content.nodes.start.choices.push({ id: "wait", labelKey: `${STORY_HOST}.leave`, goto: "start" });
  return { ...host, campaigns: [{ ...host.campaigns[0], version: campaignVersion, content }] };
}

describe.each<Surface>(["http", "mcp"])("G5 S1.3 — each viewer is offered their own class's epoch over %s", (surface) => {
  it("on a fresh start, a load, a branch, a resume and an action, whatever profileId they share", async () => {
    const { composed, activation } = await world();
    await publish(activation, storyVersion("1.0.0", "1.0.0"));
    const versionBefore = pointed(activation, STORY_HOST);
    const config = { campaignId: STORY_HOST, profileId: "shared-profile" };

    // A session and a save for each step, made before the versions the two viewers are offered.
    const before = new Map<OwnerKey, { resumed: string; acted: string; branched: string; saveId: string }>();
    for (const viewer of [OWNER_A, OWNER_B]) {
      const start = async (): Promise<string> => (await call(composed, surface, viewer, "create-session", config))["sessionId"];
      const [resumed, acted, branched] = [await start(), await start(), await start()];
      const { saveId } = await call(composed, surface, viewer, "save-game", { sessionId: resumed });
      expect(await versionOf(composed, resumed)).toBe(versionBefore);
      before.set(viewer, { resumed, acted, branched, saveId });
    }

    await publish(activation, storyVersion("1.1.0", "1.1.0"));
    const forA = activation.snapshot();
    const versionA = pointed(activation, STORY_HOST);
    await publish(activation, storyVersion("1.2.0", "1.2.0"));
    const forB = activation.snapshot();
    const versionB = pointed(activation, STORY_HOST);
    expect(new Set([versionBefore, versionA, versionB]).size).toBe(3);
    const split = splitBy(forB, new Map([[OWNER_A.subject, forA], [OWNER_B.subject, forB]]));
    activation.snapshot = () => split;

    for (const [viewer, version] of [[OWNER_A, versionA], [OWNER_B, versionB]] as const) {
      const held = before.get(viewer)!;
      const started = await call(composed, surface, viewer, "create-session", config);
      expect(await versionOf(composed, started["sessionId"]), "create-session").toBe(version);

      const loaded = await call(composed, surface, viewer, "load-game", { saveId: held.saveId });
      expect(await versionOf(composed, loaded["sessionId"]), "load-game").toBe(version);

      const branched = await call(composed, surface, viewer, "branch-session", { sessionId: held.branched, atActionCount: 0 });
      expect(await versionOf(composed, branched["sessionId"]), "branch-session").toBe(version);

      await call(composed, surface, viewer, "resume-session", { sessionId: held.resumed });
      expect(await versionOf(composed, held.resumed), "resume-session").toBe(version);

      await call(composed, surface, viewer, "submit-action", { sessionId: held.acted, actionId: "wait" });
      expect(await versionOf(composed, held.acted), "submit-action").toBe(version);
    }
  });
});

describe("G5 S1.2 — a start completes on the snapshot it read at entry", () => {
  it("keeps the epoch when a publish swaps between the admission check and the content offer", async () => {
    const { composed, activation } = await world();
    await publish(activation, overridePack({ version: "1.0.0", campaignVersion: "1.1.0" }));

    const first = pointed(activation, BUILT_IN_CAMPAIGN);

    // The ledger lookup runs after the gate has admitted the start and before the engine is called.
    const store = composed.catalogue.store()!;
    const findStart = store.findStart.bind(store);
    let swapped = false;
    store.findStart = async (owner, key) => {
      if (!swapped) {
        swapped = true;
        await publish(activation, overridePack({ version: "1.0.1", campaignVersion: "1.2.0", startingCashCents: 8800 }));
      }
      return findStart(owner, key);
    };

    const ports = composed.stores.forRequest(OWNER_A);
    const started = await ports.start!({ campaignId: BUILT_IN_CAMPAIGN }, "one-key");
    expect(swapped).toBe(true);
    expect(started.kind).toBe("started");
    const { sessionId } = (started as { value: { sessionId: string } }).value;
    expect(await versionOf(composed, sessionId)).toBe(first);
    const second = pointed(activation, BUILT_IN_CAMPAIGN);
    expect(second).not.toBe(first);

    const next = await call(composed, "http", OWNER_A, "create-session", { campaignId: BUILT_IN_CAMPAIGN });
    expect(await versionOf(composed, next["sessionId"])).toBe(second);
  });
});

describe("G5 S1.4 — a viewer's channel", () => {
  it("answers synchronously from its snapshot, and nothing for a paused or withdrawn campaign", async () => {
    const { activation } = await world();
    await publish(activation, newCampaignPack());
    const snapshot = activation.snapshot();
    const channel = activation.channelFor(snapshot, OWNER_B);
    const scope = (campaignId: string) => ({ campaignId, sessionId: "no-such-session" });

    const version = pointed(activation, "member-campaign");
    expect(channel.current(scope("member-campaign"))).toBe(version);

    // A take-down after the read moves the next snapshot's channel, not this one's.
    expect((await activation.takeDown("new-campaign-pack", OWNER_A)).ok).toBe(true);
    expect(channel.current(scope("member-campaign"))).toBe(version);
    expect(activation.channelFor(activation.snapshot(), OWNER_B).current(scope("member-campaign"))).toBeUndefined();

    activation.suspend();
    expect(activation.channelFor(activation.snapshot(), OWNER_B).current(scope(BUILT_IN_CAMPAIGN))).toBeUndefined();
  });
});

describe.each<Surface>(["http", "mcp"])("G5 S1.5 — list-campaigns alone uses the listed registry over %s", (surface) => {
  it("omits an unlisted campaign from the listing and still starts it", async () => {
    const { composed, activation } = await world();
    await publish(activation, newCampaignPack());
    const real = activation.snapshot();
    const listed = new Map(real.registry.campaigns);
    listed.delete("member-campaign");
    const hiding: CatalogueSnapshot = { ...real, listedRegistry: () => ({ ...real.registry, campaigns: listed }) };
    activation.snapshot = () => hiding;

    const listing = await call(composed, surface, OWNER_B, "list-campaigns", {});
    expect((listing["campaigns"] as { campaignId: string }[]).map((c) => c.campaignId)).toEqual([BUILT_IN_CAMPAIGN]);

    const { sessionId } = await call(composed, surface, OWNER_B, "create-session", { campaignId: "member-campaign" });
    await call(composed, surface, OWNER_B, "resume-session", { sessionId });
    await call(composed, surface, OWNER_B, "submit-action", { sessionId, ...ADVANCE });
  });
});
