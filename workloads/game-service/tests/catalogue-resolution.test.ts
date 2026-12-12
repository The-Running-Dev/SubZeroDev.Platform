/**
 * G4 S6 — attachments and dependencies resolve per campaign (`design/g4/30-slices.md`, S6). A pack can
 * add a choice to another pack's campaign or build on another pack, and every campaign resolves on
 * its own (invariant 137): the dependencies' closure, then the provider, then the attachments in
 * publish order.
 *
 * The attachments land on a story-graph host: the world-graph kind composes nothing, so an
 * attachment to `world-graph-mvp` is refused (`design/g4/90-decisions.md`, "S6 attachments are shown on
 * a story-graph host"). S6.5 seeds its colliding epoch at the activation's store seam, since no
 * upload can produce one.
 */
import {
  buildContentRegistry,
  buildValidatedPackRegistry,
  buildWorldGraphMvpCampaign,
  createContentArchive,
  simulationKind,
  storyGraphKind,
  worldGraphKind,
} from "@the-running-dev/game-engine";
import type { ContentRegistry, KindRegistry } from "@the-running-dev/game-engine";
import { afterEach, describe, expect, it } from "vitest";

import { bootActivation, decodePack } from "../src/catalogue.js";
import { createInMemoryCatalogueStore } from "../src/catalogue-store.js";
import { startWorkload } from "../src/lifecycle.js";
import type { Activation, JsonValue, OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema, RawSchemaClient } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import {
  attachmentPack,
  BUILT_IN_CAMPAIGN,
  libraryPack,
  newCampaignPack,
  overridePack,
  STORY_HOST,
  storyHostPack,
} from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, TEST_CATALOGUE, TEST_HANDOFF } from "./support/handoff.js";

const OWNER_A: OwnerKey = { issuer: "https://issuer-a.test", subject: "member-a-7d21" };
const OWNER_B: OwnerKey = { issuer: "https://issuer-b.test", subject: "member-b-93fe" };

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

interface Answer {
  readonly status: number;
  readonly text: string;
}

async function send(base: string, owner: OwnerKey, path: string, body: unknown): Promise<Answer> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", [ASSERTION_HEADER]: assertionFor("POST", path, owner) },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

const upload = (base: string, owner: OwnerKey, pack: unknown): Promise<Answer> => send(base, owner, "/account/packs", pack);

async function published(base: string, owner: OwnerKey, pack: unknown): Promise<Record<string, unknown>> {
  const answer = await upload(base, owner, pack);
  expect(answer.status, answer.text).toBe(201);
  return JSON.parse(answer.text) as Record<string, unknown>;
}

/** The choice ids a fresh start of `campaignId` offers on its opening scene. */
async function openingChoices(base: string, campaignId: string): Promise<string[]> {
  const answer = await send(base, OWNER_A, "/v1/create-session", { campaignId });
  expect(answer.status, answer.text).toBe(200);
  const scene = (JSON.parse(answer.text) as { scene: { actions: { id: string }[] } }).scene;
  return scene.actions.map((action) => action.id);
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

/** Every epoch of `campaignId`, oldest first. */
const epochsOf = (campaignId: string): Promise<Record<string, unknown>[]> =>
  rows("select campaign_version, digest, packs, change_seq from content_epoch where campaign_id = $1 order by change_seq", [campaignId]);

async function pointerOf(campaignId: string): Promise<Record<string, unknown> | undefined> {
  const [row] = await rows("select state, campaign_version, change_seq from campaign_pointer where campaign_id = $1", [campaignId]);
  return row;
}

const ref = (id: string, version = "1.0.0"): { id: string; version: string } => ({ id, version });

// ---------------------------------------------------------------------------------------------
// S6.1 — attachments reach the next fresh start, in publish order.
// ---------------------------------------------------------------------------------------------

describe.each(STORAGES)("S6.1 — an attachment reaches the next fresh start of its host ($name)", ({ name, storage }) => {
  it("offers both attached choices in publish order, and the epoch lists dependencies, provider, attachments", async () => {
    const base = await start(await storage());
    await published(base, OWNER_A, storyHostPack());
    await published(base, OWNER_B, libraryPack({ id: "lib" }));
    expect(await openingChoices(base, STORY_HOST)).toEqual(["leave"]);

    const first = await published(base, OWNER_B, attachmentPack({ id: "att-a", choiceId: "alpha" }));
    expect(first["campaigns"]).toEqual(["att-a-module", STORY_HOST]);
    await published(base, OWNER_A, attachmentPack({ id: "att-b", choiceId: "beta", dependsOn: [ref("lib")] }));
    expect(await openingChoices(base, STORY_HOST)).toEqual(["leave", "alpha", "beta"]);

    if (name === "durable") {
      const latest = (await epochsOf(STORY_HOST)).at(-1)!;
      expect(latest["packs"]).toEqual([ref("lib"), ref("story-host-pack"), ref("att-a"), ref("att-b")]);
      expect((await pointerOf(STORY_HOST))?.["campaign_version"]).toBe(latest["campaign_version"]);
    }
  });

  it("orders attachments by publish, not by id", async () => {
    const base = await start(await storage());
    await published(base, OWNER_A, storyHostPack());
    await published(base, OWNER_A, attachmentPack({ id: "att-z", choiceId: "zulu" }));
    await published(base, OWNER_A, attachmentPack({ id: "att-m", choiceId: "mike" }));
    expect(await openingChoices(base, STORY_HOST)).toEqual(["leave", "zulu", "mike"]);
  });

  it("refuses an attachment to the world-graph built-in pack_invalid: that kind composes nothing", async () => {
    const base = await start(await storage());
    const refused = await upload(base, OWNER_A, attachmentPack({ id: "att-w", choiceId: "gamma", hostCampaignId: BUILT_IN_CAMPAIGN }));
    expect(refused.status, refused.text).toBe(422);
    const body = JSON.parse(refused.text) as { code: string; errors: { code: string }[] };
    expect(body.code).toBe("pack_invalid");
    expect(body.errors.map((e) => e.code)).toContain("compose_unsupported");
    expect(await openingChoices(base, BUILT_IN_CAMPAIGN)).not.toContain("gamma");
  });
});

// ---------------------------------------------------------------------------------------------
// S6.2 — a missing dependency is named.
// ---------------------------------------------------------------------------------------------

describe.each(STORAGES)("S6.2 — a dependency that is not stored is refused ($name)", ({ name, storage }) => {
  it("answers 422 dependency_unavailable naming each missing version, and writes nothing", async () => {
    const base = await start(await storage());
    await published(base, OWNER_A, storyHostPack());
    await published(base, OWNER_B, libraryPack({ id: "lib" }));
    const before = name === "durable" ? await rows("select pack_id, version from pack_version order by change_seq") : undefined;

    const refused = await upload(base, OWNER_A, attachmentPack({ id: "att-d", choiceId: "delta", dependsOn: [ref("lib", "2.0.0"), ref("absent")] }));
    expect(refused.status, refused.text).toBe(422);
    const body = JSON.parse(refused.text) as Record<string, unknown>;
    expect(body["code"]).toBe("dependency_unavailable");
    expect(body["missing"]).toEqual([ref("lib", "2.0.0"), ref("absent")]);

    expect(await openingChoices(base, STORY_HOST)).toEqual(["leave"]);
    if (before !== undefined) expect(await rows("select pack_id, version from pack_version order by change_seq")).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------
// S6.3 — a dependency's new version re-resolves its dependents.
// ---------------------------------------------------------------------------------------------

describe.each(STORAGES)("S6.3 — a dependency's new version re-resolves its dependents ($name)", ({ name, storage }) => {
  it("names the dependents' campaigns, and gives a new epoch only where the resolution changed", async () => {
    const base = await start(await storage());
    await published(base, OWNER_B, libraryPack({ id: "lib" }));
    await published(base, OWNER_A, storyHostPack({ dependsOn: [ref("lib")] }));
    const hostEpochs = name === "durable" ? await epochsOf(STORY_HOST) : undefined;
    const hostPointer = name === "durable" ? await pointerOf(STORY_HOST) : undefined;
    const libEpochs = name === "durable" ? await epochsOf("lib-campaign") : undefined;

    const receipt = await published(base, OWNER_B, libraryPack({ id: "lib", version: "2.0.0" }));
    expect(receipt["campaigns"]).toEqual(["lib-campaign", STORY_HOST]);
    expect(await openingChoices(base, STORY_HOST)).toEqual(["leave"]);

    if (name === "durable") {
      // The host pins lib 1.0.0: its resolution is unchanged, so no epoch and no pointer write.
      expect(await epochsOf(STORY_HOST)).toEqual(hostEpochs);
      expect(await pointerOf(STORY_HOST)).toEqual(hostPointer);
      expect(hostEpochs!.at(-1)!["packs"]).toEqual([ref("lib"), ref("story-host-pack")]);
      // The library's own campaign is now provided by 2.0.0: a new resolution, so a new epoch.
      const after = await epochsOf("lib-campaign");
      expect(after).toHaveLength(libEpochs!.length + 1);
      expect(after.at(-1)!["packs"]).toEqual([ref("lib", "2.0.0")]);
      expect((await pointerOf("lib-campaign"))?.["campaign_version"]).toBe(after.at(-1)!["campaign_version"]);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// S6.4 — a publish touches only its own campaigns.
// ---------------------------------------------------------------------------------------------

describe.each(STORAGES)("S6.4 — a publish leaves every campaign it does not touch alone ($name)", ({ name, storage }) => {
  it("keeps every other campaign's pointer and epochs", async () => {
    const base = await start(await storage());
    await published(base, OWNER_A, overridePack());
    await published(base, OWNER_A, newCampaignPack());
    await published(base, OWNER_A, storyHostPack());
    const untouched = [BUILT_IN_CAMPAIGN, "member-campaign"];
    const snapshot = async () =>
      name === "durable" ? Promise.all(untouched.map(async (c) => ({ epochs: await epochsOf(c), pointer: await pointerOf(c) }))) : undefined;
    const before = await snapshot();
    const choicesBefore = await Promise.all(untouched.map((c) => openingChoices(base, c)));

    const receipt = await published(base, OWNER_B, attachmentPack({ id: "att-a", choiceId: "alpha" }));
    expect(receipt["campaigns"]).toEqual(["att-a-module", STORY_HOST]);

    expect(await snapshot()).toEqual(before);
    expect(await Promise.all(untouched.map((c) => openingChoices(base, c)))).toEqual(choicesBefore);
    expect(await openingChoices(base, STORY_HOST)).toEqual(["leave", "alpha"]);
  });
});

// ---------------------------------------------------------------------------------------------
// S6.5 — a collision with a held epoch is refused, and the live archive does not change.
// ---------------------------------------------------------------------------------------------

function kinds(): KindRegistry {
  return { [storyGraphKind.id]: storyGraphKind, [simulationKind.id]: simulationKind, [worldGraphKind.id]: worldGraphKind } as KindRegistry;
}

function builtIn(): ContentRegistry {
  const campaign = buildWorldGraphMvpCampaign();
  if (!campaign.ok || campaign.value === undefined) throw new Error("built-in campaign did not build");
  const registry = buildContentRegistry([campaign.value]);
  if (!registry.ok || registry.value === undefined) throw new Error("built-in registry did not build");
  return registry.value;
}

describe("S6.5 — content colliding with a held epoch is refused", () => {
  it("answers pack_invalid content_version_conflict, writes nothing and leaves the live archive unchanged", async () => {
    const campaignId = "x-campaign";
    const genuine = newCampaignPack({ id: "x-pack", campaignId });
    // The same pack id and version with other content resolves to the same key (C, R) with another
    // form: what the store would hold had that key once been published differently.
    const variant = { ...genuine, strings: Object.fromEntries(Object.entries(genuine.strings).map(([k, v]) => [k, `${v} (variant)`])) };
    const decoded = decodePack(variant);
    if (decoded === undefined) throw new Error("variant did not decode");
    const registry = buildValidatedPackRegistry([decoded.pack], kinds());
    if (!registry.ok || registry.value === undefined) throw new Error(`variant did not build: ${JSON.stringify(registry.errors)}`);
    const scratch = createContentArchive({ kinds: kinds(), initial: builtIn() });
    expect(scratch.publish(registry.value).ok).toBe(true);
    const version = registry.value.campaigns.get(campaignId)!.version;
    const seeded = scratch.stored(campaignId, version)!;

    const store = createInMemoryCatalogueStore(TEST_CATALOGUE.defaults);
    const seedBody = newCampaignPack({ id: "seed-pack", campaignId: "seed-campaign" });
    const seed = await store.commit({
      kind: "publish",
      actor: OWNER_B,
      packId: "seed-pack",
      version: "1.0.0",
      digest: "seed",
      body: seedBody as unknown as JsonValue,
      source: "upload",
      epochs: [
        {
          campaignId,
          campaignVersion: version,
          digest: seeded.digest,
          stored: JSON.parse(JSON.stringify(seeded)) as JsonValue,
          resolutionId: version,
          packs: [ref("x-pack")],
        },
      ],
      pointers: [],
    });
    expect(seed.ok).toBe(true);

    const registryBuiltIn = builtIn();
    const live = createContentArchive({ kinds: kinds(), initial: registryBuiltIn });
    const booted = await bootActivation(store, registryBuiltIn, kinds(), live);
    if (!booted.ok) throw new Error(`boot failed: ${JSON.stringify(booted.error)}`);
    activations.push(booted.value);
    const activation = booted.value;
    const held = live.stored(campaignId, version);
    expect(held?.digest).toBe(seeded.digest);
    const rowsBefore = await store.loadAll();

    const decodedGenuine = decodePack(genuine)!;
    const refused = await activation.publish({ publisher: OWNER_A, pack: decodedGenuine.pack, body: decodedGenuine.body, source: "upload" });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.code).toBe("pack_invalid");
    expect(JSON.stringify(refused.error)).toContain("content_version_conflict");

    expect(live.stored(campaignId, version)?.digest).toBe(seeded.digest);
    expect(await store.loadAll()).toEqual(rowsBefore);
  });
});
