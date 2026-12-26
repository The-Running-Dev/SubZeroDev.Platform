/**
 * The routes an `authoring` assertion reaches (`design/ai-authoring/20-contract.md`, S3 and S4):
 * check a pack, publish it as a new private pack or as a revision of the member's own, ask what
 * became of a publication, and read the member's own packs. The member is the verified owner, never
 * a body member.
 */
import { canonicalDigest } from "@the-running-dev/game-engine";

import type { CheckAnswer, CheckClient } from "./check/client.js";
import type { Finding } from "./check/run.js";
import { audienceToken, bodyCampaignIds, decodePack, isAuthorable } from "./catalogue.js";
import { packFormat } from "./format/index.js";
import type { Activation, AuthoredPack, CatalogueRefusal, JsonValue, OwnerKey, RevisionExpectation } from "./types.js";

export const AUTHORING_ROUTES = [
  "/authoring/check",
  "/authoring/publish",
  "/authoring/publication",
  "/authoring/packs",
  "/authoring/pack",
  "/authoring/format",
] as const;
export type AuthoringRoute = (typeof AUTHORING_ROUTES)[number];

export const isAuthoringRoute = (path: string): path is AuthoringRoute => (AUTHORING_ROUTES as readonly string[]).includes(path);

/** The check workload's limit on a pack, with room for the member it is wrapped in. */
export const AUTHORING_BODY_MAX = 1_048_576 + 1024;

/** Pack and campaign ids the authoring service mints: no built-in can be spelled this way. */
export const RESERVED_ID = /^ai-[0-9a-f]{32}$/;

export interface AuthoringAnswer {
  readonly status: 200 | 201 | 400 | 403 | 404 | 409 | 413 | 422 | 503;
  readonly body: Readonly<Record<string, JsonValue>>;
}

export interface AuthoringDependencies {
  readonly activation: () => Activation | undefined;
  readonly checks: CheckClient;
}

export type AuthoringResult =
  | AuthoringAnswer
  /** A refused publish: the caller answers it as it answers a member's upload. */
  | { readonly refusal: CatalogueRefusal };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const refuse = (status: AuthoringAnswer["status"], code: string, extra: Record<string, JsonValue> = {}): AuthoringAnswer => ({
  status,
  body: { code, ...extra },
});

/** The ids outside the reserved format, the pack's first. */
function unreservedIds(pack: Record<string, unknown>): string[] {
  const campaigns = Array.isArray(pack["campaigns"]) ? pack["campaigns"] : [];
  return [pack["id"], ...campaigns.map((campaign) => (isRecord(campaign) ? campaign["id"] : undefined))]
    .filter((id) => typeof id !== "string" || !RESERVED_ID.test(id))
    .map((id) => String(id));
}

/** The pack as the catalogue stores it: authoring writes no dependency. */
const storedForm = (pack: Record<string, unknown>): Record<string, unknown> => ({ ...pack, dependsOn: [] });

function parseExpectation(value: unknown): RevisionExpectation | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 3) return undefined;
  const { revision, audience, pinnedVersion } = value;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || typeof audience !== "string") return undefined;
  if (pinnedVersion !== null && typeof pinnedVersion !== "string") return undefined;
  return { revision, audience, pinnedVersion };
}

/** The ids outside the reserved format that the member's own pack does not already hold: an existing
 *  pack made by upload keeps the ids it has. */
function newUnreservedIds(pack: Record<string, unknown>, own: AuthoredPack | undefined): string[] {
  const unreserved = unreservedIds(pack);
  if (own === undefined) return unreserved;
  const held = new Set([own.packId, ...bodyCampaignIds(own.versions.at(-1)!.body)]);
  return unreserved.filter((id) => !held.has(id));
}

async function ownPacks(activation: Activation, owner: OwnerKey): Promise<readonly AuthoredPack[] | undefined> {
  const packs = await activation.authoredPacks(owner);
  return packs.ok ? packs.value : undefined;
}

function listed(own: AuthoredPack): JsonValue {
  const latest = own.versions.at(-1)!;
  const current = own.versions.find((entry) => entry.version === (own.pinnedVersion ?? latest.version));
  const body = latest.body as Record<string, JsonValue>;
  return {
    packId: own.packId,
    kindId: body["kindId"] ?? null,
    revision: latest.publishSeq,
    currentVersion: own.pinnedVersion ?? latest.version,
    pinnedVersion: own.pinnedVersion,
    visibility: own.visibility.kind,
    takenDown: own.takenDown,
    supported: current !== undefined && isAuthorable(latest.body) && isAuthorable(current.body),
    versions: own.versions.map((entry) => entry.version),
    campaigns: [...bodyCampaignIds(latest.body)],
    titles: campaignTitles(body),
  };
}

/** Campaign id to the title its own pack gives it, so a member can tell their campaigns apart. */
function campaignTitles(body: Record<string, JsonValue>): Record<string, string> {
  const strings = isRecord(body["strings"]) ? body["strings"] : {};
  const titles: Record<string, string> = {};
  for (const campaign of Array.isArray(body["campaigns"]) ? body["campaigns"] : []) {
    if (!isRecord(campaign) || typeof campaign["id"] !== "string" || typeof campaign["titleKey"] !== "string") continue;
    const title = strings[campaign["titleKey"]];
    if (typeof title === "string") titles[campaign["id"]] = title;
  }
  return titles;
}

/** One version of the member's own pack as authoring would write it, with what a revision must
 *  expect. An older version is a starting point; the revision is the latest publish's. */
function revisable(own: AuthoredPack, wanted: string | undefined): AuthoringAnswer {
  if (own.takenDown) return refuse(409, "pack_taken_down");
  const latest = own.versions.at(-1)!;
  const find = (version: string) => own.versions.find((entry) => entry.version === version);
  const read = find(wanted ?? latest.version);
  if (read === undefined) return refuse(404, "unknown_version");
  const current = find(own.pinnedVersion ?? latest.version);
  if (current === undefined || ![latest, current, read].every((entry) => isAuthorable(entry.body))) {
    return refuse(409, "unsupported_pack");
  }
  const { dependsOn: _dependsOn, attachments: _attachments, ...pack } = read.body as Record<string, JsonValue>;
  return {
    status: 200,
    body: {
      packId: own.packId,
      version: read.version,
      latestVersion: latest.version,
      versions: own.versions.map((entry) => entry.version),
      revision: latest.publishSeq,
      visibility: own.visibility.kind,
      audience: audienceToken(own.visibility),
      pinnedVersion: own.pinnedVersion,
      pack,
    },
  };
}

async function handleRead(
  activation: Activation,
  route: "/authoring/packs" | "/authoring/pack",
  owner: OwnerKey,
  body: Record<string, unknown>,
): Promise<AuthoringAnswer> {
  const { packId, version, ...rest } = body;
  const wellFormed =
    route === "/authoring/packs"
      ? Object.keys(body).length === 0
      : typeof packId === "string" && (version === undefined || typeof version === "string") && Object.keys(rest).length === 0;
  if (!wellFormed) return refuse(400, "request_malformed");
  const own = await ownPacks(activation, owner);
  if (own === undefined) return refuse(503, "storage_failure");
  if (route === "/authoring/packs") return { status: 200, body: { packs: own.map(listed) } };
  // Another member's pack answers as one that does not exist.
  const found = own.find((entry) => entry.packId === packId);
  return found === undefined ? refuse(404, "unknown_pack") : revisable(found, version as string | undefined);
}

function unfinished(answer: Exclude<CheckAnswer, { kind: "report" }>): AuthoringAnswer {
  switch (answer.kind) {
    case "refused":
      return refuse(422, "check_refused", { reason: answer.reason });
    case "too_large":
      return refuse(413, "pack_too_large");
    case "busy":
      return refuse(503, "check_busy");
  }
}

export async function handleAuthoring(
  dependencies: AuthoringDependencies,
  route: AuthoringRoute,
  owner: OwnerKey,
  raw: Uint8Array,
  signal: AbortSignal,
): Promise<AuthoringResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    return refuse(400, "request_malformed");
  }
  if (!isRecord(parsed)) return refuse(400, "request_malformed");
  if (route === "/authoring/format") {
    const { kindId, ...others } = parsed;
    if (typeof kindId !== "string" || Object.keys(others).length > 0) return refuse(400, "request_malformed");
    const format = packFormat(kindId);
    return format === undefined
      ? refuse(404, "unknown_kind")
      : { status: 200, body: format as unknown as Record<string, JsonValue> };
  }
  if (route === "/authoring/packs" || route === "/authoring/pack") {
    const activation = dependencies.activation();
    return activation === undefined ? refuse(503, "storage_failure") : handleRead(activation, route, owner, parsed);
  }

  const { pack, expect, ...rest } = parsed;
  const expected = expect === undefined ? undefined : parseExpectation(expect);
  const misplaced = expect !== undefined && (route !== "/authoring/publish" || expected === undefined);
  if (!isRecord(pack) || misplaced || Object.keys(rest).length > 0) return refuse(400, "request_malformed");
  const admissionKey = JSON.stringify([owner.issuer, owner.subject]);
  const activation = dependencies.activation();

  /** The ids this request may not introduce; `undefined` where the member's packs cannot be read. */
  const refusedIds = async (): Promise<string[] | undefined> => {
    if (unreservedIds(pack).length === 0) return [];
    const own = activation === undefined ? undefined : await ownPacks(activation, owner);
    return own === undefined ? undefined : newUnreservedIds(pack, own.find((entry) => entry.packId === pack["id"]));
  };

  if (route === "/authoring/check") {
    const unreserved = await refusedIds();
    if (unreserved === undefined) return refuse(503, "storage_failure");
    if (unreserved.length > 0) {
      const findings = unreserved.map((detail) => ({ code: "id_not_reserved", detail }));
      return { status: 200, body: { passed: false, findings } };
    }
    const answer = await dependencies.checks.check(admissionKey, pack, signal);
    if (answer.kind !== "report") return unfinished(answer);
    return { status: 200, body: answer.report as unknown as Record<string, JsonValue> };
  }

  if (activation === undefined) return refuse(503, "storage_failure");
  const body = storedForm(pack);
  const decoded = "dependsOn" in pack ? undefined : decodePack(body);

  if (route === "/authoring/publication") {
    if (decoded === undefined) return refuse(400, "pack_malformed");
    const state = await activation.publicationState(owner, decoded.pack.id, decoded.pack.version, decoded.digest);
    return { status: 200, body: { state } };
  }

  // A publish to a pinned pack adds the version and leaves the pin current, and says so.
  const answered = (receipt: object): Record<string, JsonValue> => ({
    ...(receipt as Record<string, JsonValue>),
    ...(expected === undefined || expected.pinnedVersion === null ? {} : { pinnedVersion: expected.pinnedVersion }),
  });

  // Replay first, so a retry is never refused as a conflict or because checks are busy.
  if (decoded !== undefined) {
    const replayed = activation.replayOf(owner, decoded.pack.id, decoded.pack.version, canonicalDigest(body));
    if (replayed !== undefined) return { status: 200, body: answered(replayed) };
  }
  const unreserved = await refusedIds();
  if (unreserved === undefined) return refuse(503, "storage_failure");
  if (unreserved.length > 0) return refuse(422, "id_not_reserved", { ids: unreserved });

  // Outside the activation lane: a check can run for a minute.
  const checked = await dependencies.checks.check(admissionKey, pack, signal);
  if (checked.kind !== "report") return unfinished(checked);
  if (!checked.report.passed || decoded === undefined) {
    return refuse(422, "pack_check_failed", { findings: checked.report.findings as readonly Finding[] as unknown as JsonValue });
  }

  const published = await activation.publishAuthored(
    { publisher: owner, pack: decoded.pack, body: decoded.body, source: "upload" },
    expected,
  );
  if (!published.ok) return { refusal: published.error };
  return { status: published.value.replayed ? 200 : 201, body: answered(published.value) };
}
