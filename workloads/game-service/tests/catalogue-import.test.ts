/**
 * G4 S11 — the owner's content is imported on a schedule (`design/g4/30-slices.md`, S11). A fixture copy
 * of the Adventures manifest and its twelve campaign files (`tests/fixtures/adventures-import/`,
 * copied from SubZeroDev.Adventures.Content at 10ea240) stands in for the source.
 *
 * S11.3–S11.8 drive `runImport` over a booted in-memory activation through the fetcher seam;
 * S11.2 and S11.9 run the composed service against a loopback HTTPS source, so the default
 * transport is the one exercised.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { globalAgent, createServer as createHttpsServer } from "node:https";
import type { Server } from "node:https";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildContentRegistry,
  buildWorldGraphMvpCampaign,
  createContentArchive,
  digestPortableCampaign,
  simulationKind,
  storyGraphKind,
  worldGraphKind,
} from "@the-running-dev/game-engine";
import type { KindRegistry } from "@the-running-dev/game-engine";
import { afterEach, describe, expect, it } from "vitest";

import { bootActivation } from "../src/catalogue.js";
import { createInMemoryCatalogueStore } from "../src/catalogue-store.js";
import type { InMemoryCatalogueStore } from "../src/catalogue-store.js";
import { importVersion, runImport } from "../src/import.js";
import type { ImportFetcher } from "../src/import.js";
import { startWorkload } from "../src/lifecycle.js";
import { catalogueSettingsFromEnv } from "../src/types.js";
import type {
  Activation,
  ImportSettings,
  Limits,
  OwnerKey,
  StorageProfile,
  WorkloadConfiguration,
  WorkloadProcess,
} from "../src/types.js";
import { configurationFor, createTestSchema, TEST_CONNECTION_STRING } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { newCampaignPack } from "./fixtures/packs.js";
import { ASSERTION_HEADER, assertionFor, catalogueEnvironment, handoffEnvironment, TEST_CATALOGUE, TEST_HANDOFF } from "./support/handoff.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/adventures-import/", import.meta.url));
const OWNER = TEST_CATALOGUE.owner;
const MEMBER: OwnerKey = { issuer: "https://issuer-a.test", subject: "member-a-51c0" };
const SOURCE = "adventures";
const MANIFEST_URL = new URL("https://content.test/adventures/manifest.json");
const DEFAULTS: Limits = { packsLive: 50, sessionsPerMonth: 1000 };

interface ManifestEntry {
  readonly file: string;
  readonly id: string;
  readonly version: string;
  readonly digest: string;
}
interface Manifest {
  readonly formatVersion: number;
  readonly campaigns: readonly ManifestEntry[];
  readonly [key: string]: unknown;
}

type Files = Map<string, Uint8Array>;

/** The fixture as served: each file's bytes by its name beside the manifest. */
function fixture(): Files {
  const files: Files = new Map();
  for (const name of readdirSync(FIXTURE)) files.set(name, readFileSync(join(FIXTURE, name)));
  return files;
}

function manifestOf(files: Files): Manifest {
  return JSON.parse(Buffer.from(files.get("manifest.json")!).toString("utf8")) as Manifest;
}

const ENTRIES = manifestOf(fixture()).campaigns;

function sha(bytes: Uint8Array): string {
  return `sha-256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Rewrites `id`'s file through `change` and its manifest entry to match, digest included. */
function revise(files: Files, id: string, change: (portable: Record<string, unknown>) => void): Files {
  const next: Files = new Map(files);
  const manifest = manifestOf(files);
  const campaigns = manifest.campaigns.map((entry) => {
    if (entry.id !== id) return entry;
    const portable = JSON.parse(Buffer.from(files.get(entry.file)!).toString("utf8")) as Record<string, unknown>;
    change(portable);
    next.set(entry.file, Buffer.from(JSON.stringify(portable)));
    const campaign = portable["campaign"] as Record<string, unknown>;
    return { ...entry, version: campaign["version"] as string, digest: digestPortableCampaign(portable) };
  });
  next.set("manifest.json", Buffer.from(JSON.stringify({ ...manifest, campaigns }, null, 2)));
  return next;
}

/** Serves `files` from beside `MANIFEST_URL`; anything else rejects, as an unreachable file would. */
function fetcherFor(files: () => Files, fetched: string[] = []): ImportFetcher {
  const directory = MANIFEST_URL.href.slice(0, MANIFEST_URL.href.lastIndexOf("/") + 1);
  return async (url) => {
    fetched.push(url.href);
    if (!url.href.startsWith(directory)) throw new Error(`not the source: ${url.href}`);
    const bytes = files().get(url.href.slice(directory.length));
    if (bytes === undefined) throw new Error(`no such file: ${url.href}`);
    return bytes;
  };
}

const unreachable: ImportFetcher = async () => {
  throw new Error("connect ECONNREFUSED");
};

function settings(manifestUrl: URL = MANIFEST_URL, intervalSeconds = 3600): ImportSettings {
  return { source: SOURCE, manifestUrl, intervalSeconds };
}

function kinds(): KindRegistry {
  return {
    [storyGraphKind.id]: storyGraphKind,
    [simulationKind.id]: simulationKind,
    [worldGraphKind.id]: worldGraphKind,
  } as KindRegistry;
}

interface Rig {
  readonly activation: Activation;
  readonly store: InMemoryCatalogueStore;
}

const activations: Activation[] = [];

async function rig(defaults: Limits = DEFAULTS): Promise<Rig> {
  const campaign = buildWorldGraphMvpCampaign();
  if (!campaign.ok || campaign.value === undefined) throw new Error("built-in campaign did not build");
  const registry = buildContentRegistry([campaign.value]);
  if (!registry.ok || registry.value === undefined) throw new Error("built-in registry did not build");
  const store = createInMemoryCatalogueStore(defaults);
  const archive = createContentArchive({ kinds: kinds(), initial: registry.value });
  const booted = await bootActivation(store, registry.value, kinds(), archive);
  if (!booted.ok) throw new Error(`boot failed: ${JSON.stringify(booted.error)}`);
  activations.push(booted.value);
  return { activation: booted.value, store };
}

let workloads: WorkloadProcess[] = [];
let schema: TestSchema | undefined;
let servers: Server[] = [];

afterEach(async () => {
  for (const running of workloads) await running.shutdown();
  workloads = [];
  for (const activation of activations.splice(0)) activation.close();
  for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
  servers = [];
  await schema?.drop();
  schema = undefined;
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function versionsOf(store: InMemoryCatalogueStore): Promise<readonly { packId: string; version: string; changeSeq: number }[]> {
  const rows = await store.loadAll();
  if (!rows.ok) throw new Error("loadAll failed");
  return rows.value.versions.map(({ packId, version, changeSeq }) => ({ packId, version, changeSeq }));
}

// ---------------------------------------------------------------------------------------------
// S11.1 — settings.
// ---------------------------------------------------------------------------------------------

describe("S11.1 — an import source without a manifest address or interval is refused at startup", () => {
  const base = catalogueEnvironment();
  const read = (extra: Record<string, string>) => catalogueSettingsFromEnv({ ...base, ...extra });

  it("names the missing or malformed setting, and an http address is refused the same way", () => {
    expect(read({ GAME_SERVICE_IMPORT_SOURCE: SOURCE })).toEqual({ ok: false, error: { setting: "GAME_SERVICE_IMPORT_MANIFEST_URL" } });
    expect(read({ GAME_SERVICE_IMPORT_SOURCE: SOURCE, GAME_SERVICE_IMPORT_MANIFEST_URL: MANIFEST_URL.href })).toEqual({
      ok: false,
      error: { setting: "GAME_SERVICE_IMPORT_INTERVAL_SECONDS" },
    });
    expect(
      read({
        GAME_SERVICE_IMPORT_SOURCE: SOURCE,
        GAME_SERVICE_IMPORT_MANIFEST_URL: "http://content.test/adventures/manifest.json",
        GAME_SERVICE_IMPORT_INTERVAL_SECONDS: "900",
      }),
    ).toEqual({ ok: false, error: { setting: "GAME_SERVICE_IMPORT_MANIFEST_URL" } });
    expect(
      read({ GAME_SERVICE_IMPORT_SOURCE: SOURCE, GAME_SERVICE_IMPORT_MANIFEST_URL: MANIFEST_URL.href, GAME_SERVICE_IMPORT_INTERVAL_SECONDS: "0" }),
    ).toEqual({ ok: false, error: { setting: "GAME_SERVICE_IMPORT_INTERVAL_SECONDS" } });
    // An address with no source is refused rather than ignored.
    expect(read({ GAME_SERVICE_IMPORT_MANIFEST_URL: MANIFEST_URL.href })).toEqual({ ok: false, error: { setting: "GAME_SERVICE_IMPORT_SOURCE" } });

    const unset = read({ GAME_SERVICE_IMPORT_SOURCE: "", GAME_SERVICE_IMPORT_MANIFEST_URL: "", GAME_SERVICE_IMPORT_INTERVAL_SECONDS: "" });
    expect(unset.ok && unset.value.import).toBeUndefined();
    const full = read({
      GAME_SERVICE_IMPORT_SOURCE: SOURCE,
      GAME_SERVICE_IMPORT_MANIFEST_URL: MANIFEST_URL.href,
      GAME_SERVICE_IMPORT_INTERVAL_SECONDS: "900",
    });
    expect(full.ok).toBe(true);
    if (full.ok) expect(full.value.import).toEqual({ source: SOURCE, manifestUrl: MANIFEST_URL, intervalSeconds: 900 });
  });

  it.each([
    { name: "no manifest address", extra: { GAME_SERVICE_IMPORT_SOURCE: SOURCE, GAME_SERVICE_IMPORT_INTERVAL_SECONDS: "900" }, setting: "GAME_SERVICE_IMPORT_MANIFEST_URL" },
    {
      name: "an http address",
      extra: {
        GAME_SERVICE_IMPORT_SOURCE: SOURCE,
        GAME_SERVICE_IMPORT_MANIFEST_URL: "http://content.test/adventures/manifest.json",
        GAME_SERVICE_IMPORT_INTERVAL_SECONDS: "900",
      },
      setting: "GAME_SERVICE_IMPORT_MANIFEST_URL",
    },
    { name: "no interval", extra: { GAME_SERVICE_IMPORT_SOURCE: SOURCE, GAME_SERVICE_IMPORT_MANIFEST_URL: MANIFEST_URL.href }, setting: "GAME_SERVICE_IMPORT_INTERVAL_SECONDS" },
  ])("main.ts exits non-zero naming the setting: $name", { timeout: 30_000 }, async ({ extra, setting }) => {
    const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
    const mainEntry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const env: Record<string, string> = { ...(process.env as Record<string, string>), ...handoffEnvironment(), ...extra };
    env["GAME_SERVICE_PORT"] = "0";
    const child = spawn(process.execPath, [tsxCli, mainEntry], { cwd: fileURLToPath(new URL("..", import.meta.url)), env });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const code = await Promise.race([
      new Promise<number | null>((resolve) => child.once("exit", (exit) => resolve(exit))),
      sleep(25_000).then(() => "timed-out" as const),
    ]);
    if (code === "timed-out") child.kill();
    expect(code).not.toBe("timed-out");
    expect(code).not.toBe(0);
    expect(stderr).toContain(setting);
  });
});

// ---------------------------------------------------------------------------------------------
// S11.2 — every campaign is published as the owner with source `import`.
// ---------------------------------------------------------------------------------------------

describe("S11.2 — every campaign in the manifest is published as the owner with source import", () => {
  it("publishes each entry as a pack named for it, versioned by its digest", async () => {
    const { activation, store } = await rig();
    const files = fixture();
    const report = await runImport(settings(), activation, store, OWNER, fetcherFor(() => files));
    expect(report.unchanged).toBe(false);
    expect(report.failure).toBeUndefined();
    expect(report.entries.map((entry) => entry.packId)).toEqual(ENTRIES.map((entry) => entry.id));
    for (const { packId, outcome } of report.entries) {
      const entry = ENTRIES.find((candidate) => candidate.id === packId)!;
      expect(outcome).toMatchObject({ code: "published", version: importVersion(entry) });
    }
    const listing = await activation.ownerListing();
    expect(listing.ok).toBe(true);
    if (!listing.ok) return;
    expect(listing.value.packs).toHaveLength(ENTRIES.length);
    for (const pack of listing.value.packs) {
      expect(pack.publisher).toEqual(OWNER);
      expect(pack.source).toBe("import");
      expect(pack.takenDownAt).toBeNull();
    }
    for (const entry of ENTRIES) expect(activation.snapshot().status(entry.id)?.state).toBe("live");
  });
});

// ---------------------------------------------------------------------------------------------
// S11.3 — an unchanged manifest digest publishes nothing.
// ---------------------------------------------------------------------------------------------

describe("S11.3 — an unchanged manifest digest publishes nothing", () => {
  it("stops at the manifest, fetches no file and writes no version", async () => {
    const { activation, store } = await rig();
    const files = fixture();
    const fetched: string[] = [];
    await runImport(settings(), activation, store, OWNER, fetcherFor(() => files));
    const before = await versionsOf(store);
    const record = await store.importRecord(SOURCE);
    expect(record.ok && record.value?.manifestDigest).toBe(sha(files.get("manifest.json")!));

    const again = await runImport(settings(), activation, store, OWNER, fetcherFor(() => files, fetched));
    expect(again).toEqual({ unchanged: true, entries: [] });
    expect(fetched).toEqual([MANIFEST_URL.href]);
    expect(await versionsOf(store)).toEqual(before);
    // The record keeps each entry's last outcome through an unchanged run.
    const kept = await store.importRecord(SOURCE);
    expect(kept.ok && kept.value?.outcome.entries).toHaveLength(ENTRIES.length);
  });
});

// ---------------------------------------------------------------------------------------------
// S11.4 — a file whose digest differs is recorded, and nothing from it is published.
// ---------------------------------------------------------------------------------------------

describe("S11.4 — a file whose digest differs is recorded and nothing from it is published", () => {
  it("records digest_mismatch for that entry, publishes the rest and keeps the manifest to retry", async () => {
    const { activation, store } = await rig();
    const files = fixture();
    const tampered = ENTRIES[2]!;
    const portable = JSON.parse(Buffer.from(files.get(tampered.file)!).toString("utf8")) as Record<string, unknown>;
    (portable["strings"] as Record<string, string>)["tampered.key"] = "not what the manifest describes";
    files.set(tampered.file, Buffer.from(JSON.stringify(portable)));

    const report = await runImport(settings(), activation, store, OWNER, fetcherFor(() => files));
    const outcome = report.entries.find((entry) => entry.packId === tampered.id)?.outcome;
    expect(outcome).toEqual({ code: "digest_mismatch", expected: tampered.digest, actual: digestPortableCampaign(portable) });
    expect(report.entries.filter((entry) => entry.outcome.code === "published")).toHaveLength(ENTRIES.length - 1);
    expect((await versionsOf(store)).some((row) => row.packId === tampered.id)).toBe(false);
    expect(activation.snapshot().status(tampered.id)).toBeUndefined();

    const record = await store.importRecord(SOURCE);
    expect(record.ok).toBe(true);
    if (!record.ok || record.value === undefined) return;
    expect(record.value.manifestDigest).toBeNull();
    expect(record.value.outcome.entries.find((entry) => entry.packId === tampered.id)?.outcome.code).toBe("digest_mismatch");
  });
});

// ---------------------------------------------------------------------------------------------
// S11.5 — a taken-down entry is skipped; an engine-refused entry keeps its previous version.
// ---------------------------------------------------------------------------------------------

describe("S11.5 — a taken-down pack is skipped and an engine-refused entry keeps its previous version", () => {
  it("skips and records a taken-down pack's entry", async () => {
    const { activation, store } = await rig();
    let files = fixture();
    await runImport(settings(), activation, store, OWNER, fetcherFor(() => files));
    const target = ENTRIES[3]!;
    expect((await activation.takeDown(target.id, OWNER)).ok).toBe(true);
    const before = await versionsOf(store);

    files = revise(files, target.id, (portable) => {
      const campaign = portable["campaign"] as Record<string, unknown>;
      campaign["version"] = "9.0.0";
    });
    const report = await runImport(settings(), activation, store, OWNER, fetcherFor(() => files));
    expect(report.entries.find((entry) => entry.packId === target.id)?.outcome).toEqual({ code: "pack_taken_down" });
    expect(await versionsOf(store)).toEqual(before);
    expect(activation.snapshot().status(target.id)?.state).toBe("withdrawn");
  });

  it("records an engine-refused entry and keeps serving its previous version", async () => {
    const { activation, store } = await rig();
    let files = fixture();
    await runImport(settings(), activation, store, OWNER, fetcherFor(() => files));
    const target = ENTRIES[4]!;
    const served = activation.snapshot().status(target.id);
    expect(served?.state).toBe("live");

    files = revise(files, target.id, (portable) => {
      const campaign = portable["campaign"] as Record<string, unknown>;
      campaign["version"] = "9.0.0";
      (campaign["content"] as Record<string, unknown>)["startNodeId"] = "no-such-node";
    });
    const report = await runImport(settings(), activation, store, OWNER, fetcherFor(() => files));
    expect(report.entries.find((entry) => entry.packId === target.id)?.outcome.code).toBe("pack_invalid");
    // The other entries are unchanged and replay.
    expect(report.entries.filter((entry) => entry.outcome.code === "replayed")).toHaveLength(ENTRIES.length - 1);
    expect(activation.snapshot().status(target.id)).toEqual(served);
    expect((await versionsOf(store)).filter((row) => row.packId === target.id)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// S11.6 — imported packs count against the owner's live packs.
// ---------------------------------------------------------------------------------------------

describe("S11.6 — imported packs count against the owner's live-pack limit", () => {
  it("records pack_limit_reached for every entry past the limit, the owner's uploads counted", async () => {
    const { activation, store } = await rig();
    expect((await store.setOverride(OWNER, { packsLive: 3, sessionsPerMonth: null })).ok).toBe(true);
    const uploaded = newCampaignPack({ id: "owner-upload" });
    const { decodePack } = await import("../src/catalogue.js");
    const decoded = decodePack(uploaded)!;
    expect((await activation.publish({ publisher: OWNER, pack: decoded.pack, body: decoded.body, source: "upload" })).ok).toBe(true);

    const files = fixture();
    const report = await runImport(settings(), activation, store, OWNER, fetcherFor(() => files));
    const codes = report.entries.map((entry) => entry.outcome.code);
    expect(codes.slice(0, 2)).toEqual(["published", "published"]);
    for (const entry of report.entries.slice(2)) expect(entry.outcome).toEqual({ code: "pack_limit_reached", limit: 3 });
    const live = await store.liveCount(OWNER);
    expect(live.ok && live.value).toBe(3);
    // A limit can be raised without the manifest changing, so the record keeps it to retry.
    const record = await store.importRecord(SOURCE);
    expect(record.ok && record.value?.manifestDigest).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// S11.7 — an unreachable source is recorded and changes nothing served.
// ---------------------------------------------------------------------------------------------

describe("S11.7 — an unreachable source is recorded and changes nothing served", () => {
  it("records source_unreachable with the previous digest and leaves the catalogue as it was", async () => {
    const { activation, store } = await rig();
    const files = fixture();
    await runImport(settings(), activation, store, OWNER, fetcherFor(() => files));
    const before = await versionsOf(store);
    const generation = activation.snapshot().generation;

    const report = await runImport(settings(), activation, store, OWNER, unreachable);
    expect(report).toEqual({ unchanged: false, entries: [], failure: "source_unreachable" });
    expect(await versionsOf(store)).toEqual(before);
    expect(activation.snapshot().generation).toBe(generation);
    const record = await store.importRecord(SOURCE);
    expect(record.ok).toBe(true);
    if (!record.ok || record.value === undefined) return;
    expect(record.value.manifestDigest).toBe(sha(files.get("manifest.json")!));
    expect(record.value.outcome.failure).toBe("source_unreachable");
    expect(record.value.outcome.entries).toHaveLength(ENTRIES.length);
  });

  it("records source_unreachable on a first run too, with no digest", async () => {
    const { activation, store } = await rig();
    expect((await runImport(settings(), activation, store, OWNER, unreachable)).failure).toBe("source_unreachable");
    const record = await store.importRecord(SOURCE);
    expect(record.ok && record.value?.manifestDigest).toBeNull();
    expect(await versionsOf(store)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// S11.8 — import entries and uploads pass the lane one at a time.
// ---------------------------------------------------------------------------------------------

describe("S11.8 — import entries and uploads pass the lane one at a time", () => {
  it("gives every import entry and every concurrent upload a distinct change sequence number", async () => {
    const { activation, store } = await rig();
    const { decodePack } = await import("../src/catalogue.js");
    const files = fixture();
    const imported = runImport(settings(), activation, store, OWNER, fetcherFor(() => files));
    const uploads = Array.from({ length: 6 }, (_, index) => {
      const decoded = decodePack(newCampaignPack({ id: `member-pack-${index}`, campaignId: `member-campaign-${index}` }))!;
      return activation.publish({ publisher: MEMBER, pack: decoded.pack, body: decoded.body, source: "upload" });
    });
    const report = await imported;
    const receipts = await Promise.all(uploads);

    const seqs: number[] = [];
    for (const entry of report.entries) {
      expect(entry.outcome.code).toBe("published");
      if (entry.outcome.code === "published") seqs.push(entry.outcome.publishSeq);
    }
    for (const receipt of receipts) {
      expect(receipt.ok).toBe(true);
      if (receipt.ok) seqs.push(receipt.value.publishSeq);
    }
    expect(new Set(seqs).size).toBe(ENTRIES.length + 6);
    expect((await versionsOf(store)).map((row) => row.changeSeq).sort((a, b) => a - b)).toEqual([...seqs].sort((a, b) => a - b));
  });
});

// ---------------------------------------------------------------------------------------------
// The composed service against a loopback HTTPS source: S11.2 end to end, and S11.9.
// ---------------------------------------------------------------------------------------------

interface HttpsSource {
  readonly manifestUrl: URL;
  readonly port: number;
}

let certificate: { readonly key: Buffer; readonly cert: Buffer } | undefined;

/** A self-signed certificate for 127.0.0.1, made once per test process with `openssl`. The test
 *  process trusts it through the global agent, the agent the default transport uses. */
function loopbackCertificate(): { readonly key: Buffer; readonly cert: Buffer } {
  if (certificate !== undefined) return certificate;
  const directory = mkdtempSync(join(tmpdir(), "import-tls-"));
  const key = join(directory, "key.pem");
  const cert = join(directory, "cert.pem");
  const made = spawnSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"],
    { encoding: "utf8" },
  );
  if (made.status !== 0) throw new Error(`openssl could not make the test certificate: ${made.error?.message ?? made.stderr}`);
  certificate = { key: readFileSync(key), cert: readFileSync(cert) };
  globalAgent.options.ca = certificate.cert;
  return certificate;
}

async function httpsSource(files: Files): Promise<HttpsSource> {
  const server = createHttpsServer(loopbackCertificate(), (req, res) => {
    const name = (req.url ?? "").replace(/^\/adventures\//, "");
    const bytes = files.get(name);
    if (bytes === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(bytes);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { manifestUrl: new URL(`https://127.0.0.1:${port}/adventures/manifest.json`), port };
}

function configuration(storage: StorageProfile, source: HttpsSource): WorkloadConfiguration {
  return {
    listen: { host: "127.0.0.1", port: 0 },
    determinism: { kind: "default" },
    otlpEndpoint: null,
    handoff: TEST_HANDOFF,
    catalogue: { ...TEST_CATALOGUE, import: settings(source.manifestUrl) },
    storage,
  };
}

async function send(base: string, owner: OwnerKey, method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", [ASSERTION_HEADER]: assertionFor(method, path, owner) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, text: await response.text() };
}

/** Waits for the import after boot to publish every entry, read through the owner's listing. */
async function importedPacks(base: string): Promise<readonly { packId: string; source: string; publisher: OwnerKey }[]> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const listed = await send(base, OWNER, "GET", "/account/owner/packs");
    expect(listed.status, listed.text).toBe(200);
    const packs = (JSON.parse(listed.text) as { packs: { packId: string; source: string; publisher: OwnerKey }[] }).packs;
    if (packs.length >= ENTRIES.length || Date.now() > deadline) return packs;
    await sleep(100);
  }
}

/** The first available action the campaign's opening scene offers, read from the session's view. */
function firstChoice(created: Record<string, unknown>): string {
  const scene = created["scene"] as { actions?: { id: string; available: boolean }[] } | undefined;
  const action = scene?.actions?.find((candidate) => candidate.available);
  if (action === undefined) throw new Error(`no available action in ${JSON.stringify(created).slice(0, 400)}`);
  return action.id;
}

const STORAGES = [
  { name: "in-memory", storage: async (): Promise<StorageProfile> => ({ kind: "in-memory" }) },
  {
    name: "durable",
    storage: async (): Promise<StorageProfile> => {
      schema = await createTestSchema();
      return { kind: "durable", store: configurationFor(schema.schema) };
    },
  },
];

describe.each(STORAGES)("S11.2 — the service imports after boot and each campaign starts and acts ($name)", ({ storage }) => {
  it("publishes all twelve as the owner with source import, and a fresh start on each accepts an action", { timeout: 60_000 }, async () => {
    const source = await httpsSource(fixture());
    const started = await startWorkload(configuration(await storage(), source));
    if (!started.ok) throw new Error(`startWorkload failed: ${JSON.stringify(started.error)}`);
    workloads.push(started.value);
    const base = `http://127.0.0.1:${started.value.listening.port}`;

    const packs = await importedPacks(base);
    expect(packs.map((pack) => pack.packId).sort()).toEqual(ENTRIES.map((entry) => entry.id).sort());
    for (const pack of packs) {
      expect(pack.source).toBe("import");
      expect(pack.publisher).toEqual(OWNER);
    }
    for (const entry of ENTRIES) {
      const created = await send(base, MEMBER, "POST", "/v1/create-session", { campaignId: entry.id });
      expect(created.status, `${entry.id}: ${created.text}`).toBe(200);
      const body = JSON.parse(created.text) as Record<string, unknown>;
      const acted = await send(base, MEMBER, "POST", "/v1/submit-action", { sessionId: body["sessionId"], actionId: firstChoice(body) });
      expect(acted.status, `${entry.id}: ${acted.text}`).toBe(200);
    }
  });
});

describe("S11.9 — the only outbound connections are to the store and the configured source", () => {
  it("dials nothing but the store and the source while booting and importing", { timeout: 60_000 }, async () => {
    const source = await httpsSource(fixture());
    schema = await createTestSchema();
    const store = new URL(TEST_CONNECTION_STRING);
    const dialled: { host: string; port: number }[] = [];
    const original = Socket.prototype.connect;
    // Every TCP dial in this process passes through here: pg's, the https agent's and fetch's.
    Socket.prototype.connect = function patched(this: Socket, ...args: unknown[]) {
      const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
      if (typeof first === "object" && first !== null && "port" in first) {
        const options = first as { host?: string; port: number | string };
        dialled.push({ host: options.host ?? "localhost", port: Number(options.port) });
      } else if (typeof first === "number" || typeof first === "string") {
        dialled.push({ host: typeof args[1] === "string" ? args[1] : "localhost", port: Number(first) });
      }
      return (original as (...a: unknown[]) => Socket).apply(this, args);
    } as typeof Socket.prototype.connect;
    let servicePort = -1;
    try {
      const started = await startWorkload(configuration({ kind: "durable", store: configurationFor(schema.schema) }, source));
      if (!started.ok) throw new Error(`startWorkload failed: ${JSON.stringify(started.error)}`);
      workloads.push(started.value);
      servicePort = started.value.listening.port;
      const packs = await importedPacks(`http://127.0.0.1:${servicePort}`);
      expect(packs).toHaveLength(ENTRIES.length);
    } finally {
      Socket.prototype.connect = original;
    }
    const storePort = Number(store.port || 5432);
    // The test's own requests to the service are the only other dials, and they are this test's.
    const outbound = dialled.filter((target) => target.port !== servicePort);
    expect(outbound.length).toBeGreaterThan(0);
    expect(outbound.some((target) => target.port === source.port)).toBe(true);
    for (const target of outbound) {
      const toStore = target.port === storePort && [store.hostname, "localhost", "127.0.0.1", "::1"].includes(target.host);
      const toSource = target.port === source.port && target.host === "127.0.0.1";
      expect(toStore || toSource, `${target.host}:${String(target.port)}`).toBe(true);
    }
  });
});
