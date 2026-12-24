/**
 * G4 S7 — the owner is recognised, and sees the catalogue (`design/g4/30-slices.md`, S7). The owner is
 * one exact issuer and subject (invariant 157). Their `GET /account/owner/packs` lists every pack
 * and every campaign (S7.2); to anyone else every owner route answers exactly as an unrouted path
 * does (S7.3). S7.1 and S7.4 are the edge's, in `SubZeroDev.Platform.GameEdge.Tests`.
 */
import { afterEach, describe, expect, it } from "vitest";

import { isOwner } from "../src/catalogue.js";
import { startWorkload } from "../src/lifecycle.js";
import type { OwnerKey, StorageProfile, WorkloadProcess } from "../src/types.js";
import { configurationFor, createTestSchema } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { BUILT_IN_CAMPAIGN, newCampaignPack, overridePack } from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, TEST_CATALOGUE, TEST_CATALOGUE_OWNER, TEST_HANDOFF } from "./support/handoff.js";

const MEMBERS_ISSUER = "https://members.test";
const MEMBER_A: OwnerKey = { issuer: MEMBERS_ISSUER, subject: "member-a-7d21" };
const MEMBER_B: OwnerKey = { issuer: MEMBERS_ISSUER, subject: "member-b-93fe" };

/** S7.3's three principals that are not the owner. */
const NOT_THE_OWNER: ReadonlyArray<{ name: string; principal: OwnerKey }> = [
  { name: "a members-realm principal", principal: MEMBER_A },
  { name: "an operators principal with another subject", principal: { issuer: TEST_CATALOGUE_OWNER.issuer, subject: "another-operator" } },
  { name: "the owner's subject under the members issuer", principal: { issuer: MEMBERS_ISSUER, subject: TEST_CATALOGUE_OWNER.subject } },
];

/** Every owner route the contract declares (`20-contract.md`, "Owner routes"), each with a body
 *  where it takes one. S8–S10 add their handlers; to a non-owner none of them may exist. */
const OWNER_ROUTES: ReadonlyArray<{ method: string; path: string; body?: unknown }> = [
  { method: "GET", path: "/account/owner/packs" },
  { method: "POST", path: "/account/owner/packs" },
  { method: "POST", path: "/account/owner/packs/override-pack/take-down" },
  { method: "PUT", path: "/account/owner/accounts/suspension", body: { ...MEMBER_A, suspended: true } },
  { method: "PUT", path: "/account/owner/accounts/limits", body: { ...MEMBER_A, packsLive: 1, sessionsPerMonth: null } },
  { method: "GET", path: "/account/owner/reports" },
];

/** The same path with `owner` swapped for a segment nothing routes: what each refused owner route
 *  must be indistinguishable from. The surface's unrouted answer depends on the path's shape, so the
 *  comparison keeps the shape. */
const unrouted = (path: string): string => path.replace("/account/owner/", "/account/nobody/");
const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

let workloads: WorkloadProcess[] = [];
let schema: TestSchema | undefined;

afterEach(async () => {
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

async function call(base: string, principal: OwnerKey, method: string, path: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { [ASSERTION_HEADER]: assertionFor(method, path, principal), traceparent: TRACEPARENT };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, text: await response.text() };
}

async function publish(base: string, publisher: OwnerKey, pack: unknown): Promise<{ publishSeq: number }> {
  const answer = await call(base, publisher, "POST", "/account/packs", pack);
  expect(answer.status, answer.text).toBe(201);
  return JSON.parse(answer.text) as { publishSeq: number };
}

interface Listing {
  readonly packs: ReadonlyArray<Record<string, unknown>>;
  readonly campaigns: ReadonlyArray<{ campaignId: string; status: Record<string, unknown>; resolutionId: string | null }>;
}

async function listing(base: string): Promise<Listing> {
  const answer = await call(base, TEST_CATALOGUE_OWNER, "GET", "/account/owner/packs");
  expect(answer.status, answer.text).toBe(200);
  return JSON.parse(answer.text) as Listing;
}

describe("isOwner (invariant 157)", () => {
  it("holds for the exact issuer and subject, and for nothing near it", () => {
    expect(isOwner({ ...TEST_CATALOGUE_OWNER }, TEST_CATALOGUE_OWNER)).toBe(true);
    for (const { principal } of NOT_THE_OWNER) expect(isOwner(principal, TEST_CATALOGUE_OWNER)).toBe(false);
    expect(isOwner({ issuer: TEST_CATALOGUE_OWNER.issuer.toUpperCase(), subject: TEST_CATALOGUE_OWNER.subject }, TEST_CATALOGUE_OWNER)).toBe(false);
    expect(isOwner({ issuer: `${TEST_CATALOGUE_OWNER.issuer}/`, subject: TEST_CATALOGUE_OWNER.subject }, TEST_CATALOGUE_OWNER)).toBe(false);
  });
});

describe.each(STORAGES)("G4 S7 on $name storage", ({ storage }) => {
  it("S7.2: before any upload the built-in is live at its initial version with no resolution id", async () => {
    const base = await start(await storage());
    const listed = await listing(base);
    expect(listed.packs).toEqual([]);
    const builtIn = listed.campaigns.find((campaign) => campaign.campaignId === BUILT_IN_CAMPAIGN);
    expect(builtIn).toEqual({ campaignId: BUILT_IN_CAMPAIGN, status: { state: "live", campaignVersion: "1.0.0" }, resolutionId: null });
  });

  it("S7.2: the owner lists every pack and every campaign", async () => {
    const base = await start(await storage());
    const first = await publish(base, MEMBER_A, overridePack({ version: "1.0.0", campaignVersion: "1.1.0" }));
    const second = await publish(base, MEMBER_A, overridePack({ version: "1.1.0", campaignVersion: "1.2.0" }));
    const other = await publish(base, MEMBER_B, newCampaignPack({ campaignId: "member-campaign" }));
    expect(second.publishSeq).toBeGreaterThan(first.publishSeq);

    const listed = await listing(base);
    expect(listed.packs).toEqual([
      { packId: "new-campaign-pack", publisher: MEMBER_B, currentVersion: "1.0.0", publishSeq: other.publishSeq, source: "upload", takenDownAt: null, visibility: { kind: "public" }, pinnedVersion: null },
      { packId: "override-pack", publisher: MEMBER_A, currentVersion: "1.1.0", publishSeq: second.publishSeq, source: "upload", takenDownAt: null, visibility: { kind: "public" }, pinnedVersion: null },
    ]);

    const byId = new Map(listed.campaigns.map((campaign) => [campaign.campaignId, campaign]));
    expect([...byId.keys()]).toEqual([...byId.keys()].sort());
    // A pack-provided campaign is served at the version its epoch names, not the pack's own label.
    for (const campaignId of [BUILT_IN_CAMPAIGN, "member-campaign"]) {
      expect(byId.get(campaignId)?.status).toMatchObject({ state: "live" });
    }
    expect(byId.get(BUILT_IN_CAMPAIGN)?.status).not.toEqual({ state: "live", campaignVersion: "1.0.0" });
    const resolutions = [byId.get(BUILT_IN_CAMPAIGN)?.resolutionId, byId.get("member-campaign")?.resolutionId];
    for (const resolutionId of resolutions) expect(resolutionId).toMatch(/\S/);
    expect(new Set(resolutions).size).toBe(2);
  });

  it("S7.2: the owner's other methods on the listing are an unknown operation", async () => {
    const base = await start(await storage());
    const answer = await call(base, TEST_CATALOGUE_OWNER, "POST", "/account/owner/packs", {});
    expect(answer.status).not.toBe(200);
    expect(JSON.parse(answer.text)).toMatchObject({ code: "unknown_operation" });
  });

  it.each(NOT_THE_OWNER)("S7.3: to $name every owner route is an unrouted path", async ({ principal }) => {
    const base = await start(await storage());
    await publish(base, MEMBER_A, overridePack());
    for (const route of OWNER_ROUTES) {
      const nothing = await call(base, principal, route.method, unrouted(route.path), route.body);
      const answer = await call(base, principal, route.method, route.path, route.body);
      expect({ route: `${route.method} ${route.path}`, ...answer }).toEqual({ route: `${route.method} ${route.path}`, ...nothing });
    }
  });
});
