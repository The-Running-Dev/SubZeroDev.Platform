/**
 * The scheduled content import (G4 S11, `design/g4/10-design.md` §6, invariants 147, 149, 160, 164).
 *
 * One run fetches the source's manifest and stops if its digest matches the import record. Otherwise
 * it fetches each campaign file, verifies the file against its entry's digest, maps the entry to a
 * pack published as the owner with source `import`, and passes it through the same lane and
 * validation an upload takes. The import record is written last. An unreachable source records the
 * failure and changes nothing served.
 *
 * The only connections a run opens are to the manifest's origin: a file whose address resolves to
 * any other origin is refused before it is fetched (invariant 125 as amended).
 */
import { createHash } from "node:crypto";
import { request } from "node:https";

import { digestPortableCampaign } from "@the-running-dev/game-engine";

import { decodePack } from "./catalogue.js";
import type {
  Activation,
  CatalogueStore,
  ImportEntryOutcome,
  ImportOutcome,
  ImportRecord,
  ImportReport,
  ImportSettings,
  OwnerKey,
} from "./types.js";

/** Fetches one address's body, or rejects: any status but 200, a redirect included, is a failure. */
export type ImportFetcher = (url: URL) => Promise<Uint8Array>;

/** Larger than any campaign file the source holds (the largest is ~130 KB) by a wide margin. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

/** The default transport: https only, no redirects, a bounded body and a bounded wait. */
export const httpsFetcher: ImportFetcher = (url) =>
  new Promise<Uint8Array>((resolve, reject) => {
    if (url.protocol !== "https:") {
      reject(new Error(`import refuses a non-https address: ${url.protocol}`));
      return;
    }
    const req = request(url, { method: "GET", headers: { accept: "application/json" }, timeout: REQUEST_TIMEOUT_MS }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`import fetch answered ${String(res.statusCode)}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          req.destroy(new Error("import fetch body too large"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("import fetch timed out")));
    req.on("error", reject);
    req.end();
  });

interface ManifestEntry {
  readonly file: string;
  readonly id: string;
  readonly version: string;
  readonly digest: string;
}

const DIGEST = /^sha-256:([0-9a-f]{64})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** The manifest's campaign entries, or `undefined` when it is not a v2 manifest. */
function readManifest(bytes: Uint8Array): readonly ManifestEntry[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed["formatVersion"] !== 2 || !Array.isArray(parsed["campaigns"])) return undefined;
  const entries: ManifestEntry[] = [];
  const seen = new Set<string>();
  for (const entry of parsed["campaigns"]) {
    if (!isRecord(entry)) return undefined;
    const { file, id, version, digest } = entry;
    if (!nonEmptyString(file) || !nonEmptyString(id) || !nonEmptyString(version) || !nonEmptyString(digest)) return undefined;
    if (!DIGEST.test(digest) || seen.has(id)) return undefined;
    seen.add(id);
    entries.push({ file, id, version, digest });
  }
  return entries;
}

/** Outcomes a later run can clear without the manifest changing: the record keeps the previous
 *  manifest digest while any entry holds one, so the next interval tries again. A limit can be
 *  raised by the owner, so `pack_limit_reached` is one too. */
const RETRYABLE = new Set<ImportOutcome["code"]>([
  "file_unreachable",
  "digest_mismatch",
  "storage_failure",
  "outcome_unknown",
  "pack_limit_reached",
]);

/** The pack version an entry publishes as: its own version, qualified by its digest, so a changed
 *  file under an unchanged version string is a new pack version rather than `version_exists`. */
export function importVersion(entry: { readonly version: string; readonly digest: string }): string {
  const hex = DIGEST.exec(entry.digest)?.[1] ?? "";
  return `${entry.version}+${hex.slice(0, 16)}`;
}

async function importEntry(
  entry: ManifestEntry,
  manifestUrl: URL,
  takenDown: ReadonlySet<string>,
  activation: Activation,
  owner: OwnerKey,
  fetcher: ImportFetcher,
): Promise<ImportOutcome> {
  let address: URL;
  try {
    address = new URL(entry.file, manifestUrl);
  } catch {
    return { code: "file_malformed" };
  }
  // Only the configured source is dialled (invariant 125): a file elsewhere is never fetched.
  if (address.origin !== manifestUrl.origin) return { code: "file_malformed" };
  let bytes: Uint8Array;
  try {
    bytes = await fetcher(address);
  } catch {
    return { code: "file_unreachable" };
  }
  let portable: unknown;
  try {
    portable = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return { code: "digest_mismatch", expected: entry.digest, actual: `sha-256:${createHash("sha256").update(bytes).digest("hex")}` };
  }
  // Every digest is verified before anything from the file is published (invariant 160).
  const actual = digestPortableCampaign(portable);
  if (actual !== entry.digest) return { code: "digest_mismatch", expected: entry.digest, actual };
  if (!isRecord(portable) || !isRecord(portable["campaign"]) || !isRecord(portable["strings"])) return { code: "file_malformed" };
  const campaign = portable["campaign"];
  if (campaign["id"] !== entry.id || campaign["version"] !== entry.version || !nonEmptyString(campaign["kindId"])) {
    return { code: "file_malformed" };
  }
  // A taken-down pack accepts no version by import (invariant 147): skipped, and recorded.
  if (takenDown.has(entry.id)) return { code: "pack_taken_down" };
  const decoded = decodePack({
    id: entry.id,
    version: importVersion(entry),
    kindId: campaign["kindId"],
    dependsOn: [],
    campaigns: [campaign],
    strings: portable["strings"],
  });
  if (decoded === undefined) return { code: "file_malformed" };
  const published = await activation.publish({ publisher: owner, pack: decoded.pack, body: decoded.body, source: "import" });
  if (!published.ok) return published.error;
  const receipt = published.value;
  return { code: receipt.replayed ? "replayed" : "published", version: receipt.version, publishSeq: receipt.publishSeq };
}

/** One import run. Never throws: every failure is in the report and, where the store answers, in
 *  the record. `fetcher` is the transport seam; the default is {@link httpsFetcher}. */
export async function runImport(
  settings: ImportSettings,
  activation: Activation,
  store: CatalogueStore,
  owner: OwnerKey,
  fetcher: ImportFetcher = httpsFetcher,
): Promise<ImportReport> {
  const held = await store.importRecord(settings.source);
  if (!held.ok) {
    console.error("[game-service] import could not read its record", { source: settings.source, error: held.error });
    return { unchanged: false, entries: [], failure: "storage_failure" };
  }
  const previous = held.value;

  /** A run that stopped before its entries keeps the previous digest and each entry's last outcome. */
  const stopped = async (failure: NonNullable<ImportReport["failure"]>): Promise<ImportReport> => {
    const report: ImportReport = { unchanged: false, entries: [], failure };
    await write({
      source: settings.source,
      manifestDigest: previous?.manifestDigest ?? null,
      checkedAt: new Date(),
      outcome: { unchanged: false, entries: previous?.outcome.entries ?? [], failure },
    });
    return report;
  };
  const write = async (record: ImportRecord): Promise<void> => {
    const written = await store.writeImportRecord(record);
    if (!written.ok) console.error("[game-service] import could not write its record", { source: settings.source, error: written.error });
  };

  let manifestBytes: Uint8Array;
  try {
    manifestBytes = await fetcher(settings.manifestUrl);
  } catch (error) {
    console.error("[game-service] import source unreachable", { source: settings.source, error: String(error) });
    return stopped("source_unreachable");
  }
  const manifestDigest = `sha-256:${createHash("sha256").update(manifestBytes).digest("hex")}`;
  if (previous?.manifestDigest === manifestDigest) {
    await write({
      source: settings.source,
      manifestDigest,
      checkedAt: new Date(),
      outcome: { unchanged: true, entries: previous.outcome.entries },
    });
    return { unchanged: true, entries: [] };
  }
  const manifest = readManifest(manifestBytes);
  if (manifest === undefined) {
    console.error("[game-service] import manifest is malformed", { source: settings.source });
    return stopped("manifest_malformed");
  }
  const listing = await activation.ownerListing();
  if (!listing.ok) {
    console.error("[game-service] import could not read the catalogue", { source: settings.source, error: listing.error });
    return stopped("storage_failure");
  }
  const takenDown = new Set(listing.value.packs.filter((pack) => pack.takenDownAt !== null).map((pack) => pack.packId));

  const entries: ImportEntryOutcome[] = [];
  for (const entry of manifest) {
    const outcome = await importEntry(entry, settings.manifestUrl, takenDown, activation, owner, fetcher);
    entries.push({ packId: entry.id, outcome });
  }
  const retry = entries.some((entry) => RETRYABLE.has(entry.outcome.code));
  if (retry) console.error("[game-service] import left entries to retry", { source: settings.source, entries });
  const report: ImportReport = { unchanged: false, entries };
  // Written last (`10-design.md` §6): a crash before this line repeats the run, and every publish it
  // already made replays.
  await write({
    source: settings.source,
    manifestDigest: retry ? (previous?.manifestDigest ?? null) : manifestDigest,
    checkedAt: new Date(),
    outcome: report,
  });
  return report;
}

export interface ImportSchedule {
  /** Starts a run now unless one is in flight. */
  trigger(): void;
  /** Stops the interval and waits for a run in flight. */
  stop(): Promise<void>;
}

/** Runs the import every `intervalSeconds`, one run at a time. `ready` answers the activation and
 *  store to run against, or `undefined` while there is none (a durable store not yet booted, or the
 *  instance lock not held), in which case the tick is skipped. */
export function startImportSchedule(options: {
  readonly settings: ImportSettings;
  readonly owner: OwnerKey;
  readonly ready: () => { readonly activation: Activation; readonly store: CatalogueStore } | undefined;
  readonly fetcher?: ImportFetcher;
}): ImportSchedule {
  let running: Promise<void> | null = null;
  let stopped = false;
  const trigger = (): void => {
    if (stopped || running !== null) return;
    const target = options.ready();
    if (target === undefined) return;
    running = runImport(options.settings, target.activation, target.store, options.owner, options.fetcher)
      .then(
        () => undefined,
        (error: unknown) => console.error("[game-service] import run failed", error),
      )
      .finally(() => {
        running = null;
      });
  };
  const handle = setInterval(trigger, options.settings.intervalSeconds * 1000);
  handle.unref();
  return {
    trigger,
    async stop() {
      stopped = true;
      clearInterval(handle);
      if (running !== null) await running;
    },
  };
}
