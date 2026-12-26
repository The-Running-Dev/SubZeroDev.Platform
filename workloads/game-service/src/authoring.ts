/**
 * The routes an `authoring` assertion reaches (`design/ai-authoring/20-contract.md`, S3): check a
 * pack, publish it as a new private pack, and ask what became of a publication. Every body is
 * `{ pack }`, and the member is the verified owner, never a body member.
 */
import { canonicalDigest } from "@the-running-dev/game-engine";

import type { CheckAnswer, CheckClient } from "./check/client.js";
import type { Finding } from "./check/run.js";
import { decodePack } from "./catalogue.js";
import type { Activation, CatalogueRefusal, JsonValue, OwnerKey } from "./types.js";

export const AUTHORING_ROUTES = ["/authoring/check", "/authoring/publish", "/authoring/publication"] as const;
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
  const pack = isRecord(parsed) && Object.keys(parsed).length === 1 ? parsed["pack"] : undefined;
  if (!isRecord(pack)) return refuse(400, "request_malformed");
  const admissionKey = JSON.stringify([owner.issuer, owner.subject]);
  const unreserved = unreservedIds(pack);

  if (route === "/authoring/check") {
    if (unreserved.length > 0) {
      const findings = unreserved.map((detail) => ({ code: "id_not_reserved", detail }));
      return { status: 200, body: { passed: false, findings } };
    }
    const answer = await dependencies.checks.check(admissionKey, pack, signal);
    if (answer.kind !== "report") return unfinished(answer);
    return { status: 200, body: answer.report as unknown as Record<string, JsonValue> };
  }

  const activation = dependencies.activation();
  if (activation === undefined) return refuse(503, "storage_failure");
  const body = storedForm(pack);
  const decoded = "dependsOn" in pack ? undefined : decodePack(body);

  if (route === "/authoring/publication") {
    if (decoded === undefined) return refuse(400, "pack_malformed");
    const state = await activation.publicationState(owner, decoded.pack.id, decoded.pack.version, decoded.digest);
    return { status: 200, body: { state } };
  }

  // Replay first, so a retry is never refused as a conflict or because checks are busy.
  if (decoded !== undefined) {
    const replayed = activation.replayOf(owner, decoded.pack.id, decoded.pack.version, canonicalDigest(body));
    if (replayed !== undefined) return { status: 200, body: replayed as unknown as Record<string, JsonValue> };
  }
  if (unreserved.length > 0) return refuse(422, "id_not_reserved", { ids: unreserved });

  // Outside the activation lane: a check can run for a minute.
  const checked = await dependencies.checks.check(admissionKey, pack, signal);
  if (checked.kind !== "report") return unfinished(checked);
  if (!checked.report.passed || decoded === undefined) {
    return refuse(422, "pack_check_failed", { findings: checked.report.findings as readonly Finding[] as unknown as JsonValue });
  }

  const published = await activation.publishAuthored({
    publisher: owner,
    pack: decoded.pack,
    body: decoded.body,
    source: "upload",
  });
  if (!published.ok) return { refusal: published.error };
  return { status: published.value.replayed ? 200 : 201, body: published.value as unknown as Record<string, JsonValue> };
}
