/**
 * G5 S6 — a failure after commit pauses the campaign for every class (`design/30-slices.md`, S6).
 * The faults are injected at the activation's own seams, as G4's pause tests do.
 */
import {
  buildContentRegistry,
  buildWorldGraphMvpCampaign,
  createContentArchive,
  simulationKind,
  storyGraphKind,
  worldGraphKind,
} from "@the-running-dev/game-engine";
import type { ContentArchive, ContentRegistry, KindRegistry } from "@the-running-dev/game-engine";
import { afterEach, describe, expect, it } from "vitest";

import { bootActivation, decodePack } from "../src/catalogue.js";
import { createInMemoryCatalogueStore } from "../src/catalogue-store.js";
import { compose } from "../src/compose.js";
import type { Activation, CatalogueStore, OwnerKey, Visibility } from "../src/types.js";
import { err } from "../src/types.js";
import { attachmentPack, BUILT_IN_CAMPAIGN, newCampaignPack, STORY_HOST, storyHostPack } from "./fixtures/packs.js";
import type { PackBody } from "./fixtures/packs.js";
import { TEST_CATALOGUE, TEST_HANDOFF } from "./support/handoff.js";
import { contract } from "./support/harness.js";

const A: OwnerKey = { issuer: "https://members.test", subject: "publisher-a" };
const B: OwnerKey = { issuer: "https://members.test", subject: "named-b" };
const C: OwnerKey = { issuer: "https://members.test", subject: "named-c" };
const EVERYONE = [A, B, C];
const FAST_BACKOFF = { initialMs: 20, maxMs: 80 };
const shared = (...named: OwnerKey[]): Visibility => ({ kind: "shared", named });

let activations: Activation[] = [];
afterEach(() => {
  for (const activation of activations) activation.close();
  activations = [];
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

interface Rig {
  readonly activation: Activation;
  readonly store: CatalogueStore;
  readonly faults: { commit: boolean; restoreAfter: number | undefined };
  readonly seen: { onRestore: (() => void) | undefined };
}

/** Restores succeed `restoreAfter` times and then fail, while it is set. */
async function rig(store: CatalogueStore = createInMemoryCatalogueStore(TEST_CATALOGUE.defaults)): Promise<Rig> {
  const faults: Rig["faults"] = { commit: false, restoreAfter: undefined };
  const seen: Rig["seen"] = { onRestore: undefined };
  const faulty: CatalogueStore = {
    ...store,
    async commit(change) {
      const committed = await store.commit(change);
      return faults.commit ? err({ kind: "outcome_unknown" }) : committed;
    },
  };
  const registry = builtIn();
  const live = createContentArchive({ kinds: kinds(), initial: registry });
  const archive = new Proxy(live, {
    get(target, property) {
      if (property === "restore") {
        return (...args: Parameters<ContentArchive["restore"]>) => {
          seen.onRestore?.();
          if (faults.restoreAfter !== undefined && faults.restoreAfter-- <= 0) throw new Error("restore failed");
          return target.restore(...args);
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  const booted = await bootActivation(faulty, registry, kinds(), archive, { reloadBackoff: FAST_BACKOFF });
  if (!booted.ok) throw new Error(`boot failed: ${JSON.stringify(booted.error)}`);
  activations.push(booted.value);
  return { activation: booted.value, store, faults, seen };
}

async function publish(activation: Activation, body: PackBody, visibility: Visibility, publisher: OwnerKey = A) {
  const decoded = decodePack(body)!;
  const published = await activation.publish({ publisher, pack: decoded.pack, body: decoded.body, source: "upload", visibility });
  if (!published.ok) throw new Error(`publish failed: ${JSON.stringify(published.error)}`);
  return published.value;
}

const attach = (id: string) => attachmentPack({ id, choiceId: id });

/** A public host, an attachment A shares with B, and one C keeps private: nobody sees both, so
 *  making A's public puts a list before C that no epoch holds yet. */
async function world(): Promise<Rig> {
  const made = await rig();
  await publish(made.activation, storyHostPack(), { kind: "public" });
  await publish(made.activation, newCampaignPack(), { kind: "public" });
  await publish(made.activation, attach("for-b"), shared(B));
  await publish(made.activation, attach("for-c"), { kind: "private" }, C);
  return made;
}

const pointedAt = (activation: Activation) => EVERYONE.map((viewer) => activation.snapshot().pointedFor(viewer, STORY_HOST));

function expectPausedForAll(activation: Activation): void {
  const snapshot = activation.snapshot();
  for (const viewer of EVERYONE) {
    expect(snapshot.statusFor(viewer, STORY_HOST)).toEqual({ state: "paused" });
    expect(snapshot.startableRegistry(viewer).campaigns.has(STORY_HOST)).toBe(false);
    expect(activation.channelFor(snapshot, viewer).current({ campaignId: STORY_HOST } as never)).toBeUndefined();
    for (const untouched of [BUILT_IN_CAMPAIGN, "member-campaign"]) {
      expect(snapshot.statusFor(viewer, untouched)?.state).toBe("live");
    }
  }
}

describe("G5 S6.1 and S6.3 — a restore that fails after a visibility change commits", () => {
  it("pauses the campaign for every class and exposes none of the change's pointers", async () => {
    const { activation, faults, seen } = await world();
    const before = pointedAt(activation);
    faults.restoreAfter = 0;
    seen.onRestore = () => expect(pointedAt(activation)).toEqual(before);
    const changed = await activation.setVisibility("for-b", A, { kind: "public" });
    expect(changed).toMatchObject({ ok: true, value: { live: false } });
    expectPausedForAll(activation);
  });

  it("S6.5: a reload that succeeds clears the pause, and a second boot serves the same", async () => {
    const { activation, faults, store } = await world();
    faults.restoreAfter = 0;
    await activation.setVisibility("for-b", A, { kind: "public" });
    expect(await until(() => activation.snapshot().statusFor(C, STORY_HOST)?.state === "paused")).toBe(true);
    faults.restoreAfter = undefined;
    expect(await until(() => activation.snapshot().statusFor(C, STORY_HOST)?.state === "live")).toBe(true);
    const [a, b, c] = pointedAt(activation);
    // C sees both attachments; A and B see only the one now public.
    expect(a).toBe(b);
    expect(c).not.toBe(b);
    const again = await rig(store);
    expect(pointedAt(again.activation)).toEqual([a, b, c]);
  });
});

describe("G5 S6.4 — a commit whose outcome is unknown", () => {
  it("answers outcome_unknown and pauses the same campaigns", async () => {
    const { activation, faults } = await world();
    faults.commit = true;
    const changed = await activation.setVisibility("for-b", A, { kind: "public" });
    expect(changed).toEqual({ ok: false, error: { code: "outcome_unknown" } });
    expectPausedForAll(activation);
  });
});

describe("G5 S6.6 — changes submitted together pass the lane one at a time", () => {
  it("gives a publish and a visibility change distinct, increasing sequence numbers", async () => {
    const { activation } = await world();
    const [published, changed] = await Promise.all([
      publish(activation, newCampaignPack({ id: "later", campaignId: "later-campaign" }), { kind: "public" }),
      activation.setVisibility("for-b", A, { kind: "public" }),
    ]);
    expect(changed.ok).toBe(true);
    if (changed.ok) expect(changed.value.changeSeq).toBeGreaterThan(published.publishSeq);
    expect(activation.snapshot().statusFor(C, "later-campaign")?.state).toBe("live");
  });
});

describe("G5 S6.2 — a running game carries on through the pause", () => {
  it("accepts actions and loads its save for every account", async () => {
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
      activations.push(activation);
      await publish(activation, newCampaignPack(), { kind: "public" });
      const games = [];
      for (const viewer of EVERYONE) {
        const ports = composed.value.stores.forRequest(viewer);
        const started = await ports.start!({ campaignId: "member-campaign" }, `key-${viewer.subject}`);
        const { sessionId } = (started as { value: { sessionId: string } }).value;
        const { saveId } = await ports.store.saveGame(sessionId);
        games.push({ viewer, sessionId, saveId });
      }

      const store = composed.value.catalogue.store()!;
      const commit = store.commit.bind(store);
      store.commit = async (change) => {
        await commit(change);
        return err({ kind: "outcome_unknown" });
      };
      expect((await activation.setVisibility("new-campaign-pack", A, shared(B))).ok).toBe(false);

      for (const { viewer, sessionId, saveId } of games) {
        const ports = composed.value.stores.forRequest(viewer);
        const refused = await ports.start!({ campaignId: "member-campaign" }, `again-${viewer.subject}`);
        expect(refused).toMatchObject({ kind: "refused", refusal: { code: "content_paused", status: 503 } });
        await ports.store.submitAction(sessionId, "advance_ticks", { ticks: 1 });
        await ports.store.loadGame(saveId);
      }
    } finally {
      await composed.value.close();
    }
  });
});
