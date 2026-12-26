/**
 * Process lifecycle. `startWorkload` performs the design's startup order and returns only after
 * the listener is bound: configuration, contract load, version assertion, composition, the
 * surface, then bind. Every startup variant aborts and none warns.
 *
 * `startWorkload` takes a `WorkloadConfiguration` and nothing else, so the contract reaches it one
 * of two ways: the installed package's own artifact, which is the normal path, or bytes at a path
 * named by `GAME_SERVICE_CONTRACT` and read through `loadContract`. The override exists because
 * criteria S3.9, S3.10 and S6.4 each start the service against a crafted artifact, and the
 * contract's signature leaves no parameter to pass one through.
 */
import { utcMonth } from "./catalogue-store.js";
import { catalogue } from "./listing.js";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { loadPublishedContract } from "@subzerodev/service-contract";
import type { ContractPackage } from "@subzerodev/service-contract";

import { canonicalEncode } from "./canonical.js";
import { correlationFrom } from "./correlation.js";
import { buildHttpSurface } from "./http-surface.js";
import { buildMcpSurface } from "./mcp-surface.js";
import { createDispatcher } from "./dispatch.js";
import { compose, writeDeterminismDump } from "./compose.js";
import { AUTHORING_BODY_MAX, handleAuthoring, isAuthoringRoute } from "./authoring.js";
import type { AuthoringRoute } from "./authoring.js";
import { createCheckClient } from "./check/client.js";
import type { CheckClient } from "./check/client.js";
import { decodePack, isOwner } from "./catalogue.js";
import { loadContract, validateContract } from "./contract.js";
import { ASSERTION_HEADER, sharedTrust, verifyHandoff } from "./handoff.js";
import { createTracing } from "./telemetry.js";
import type { Tracing } from "./telemetry.js";
import { hostRefusal, INTERNAL_FAILURE, wireError } from "./wire-error.js";
import { err, ok } from "./types.js";
import type {
  Activation,
  MemberVisibility,
  Visibility,
  AccountStore,
  CatalogueRefusal,
  ComposedCatalogue,
  CompositionError,
  CorrelationId,
  HandoffSettings,
  HostStatus,
  HttpStatus,
  HttpSurface,
  JsonValue,
  ListenEndpoint,
  McpSurface,
  McpToolName,
  Outcome,
  OwnerKey,
  ProbeResult,
  ProbeSurface,
  ShutdownError,
  StartupError,
  StoreProvider,
  SurfaceBuildError,
  WireErrorCode,
  WireRequest,
  WorkloadConfiguration,
  WorkloadProcess,
} from "./types.js";

export const CONTRACT_PATH_VARIABLE = "GAME_SERVICE_CONTRACT";

/** Loopback unless explicitly configured otherwise (invariant 46) — so "no public exposure" is a
 *  property of the process rather than of the network it happens to be on. */
const LOOPBACK = "127.0.0.1";

export interface ProbeGate {
  readonly surface: ProbeSurface;
  markSurfacesBuilt(): void;
  markListening(): void;
}

/** Liveness never consults the store; readiness is the conjunction of three things — surface
 *  construction, the bind, and the store answering — the third supplied as a thunk so this module
 *  never learns what a store is (`20-contract.md`, "Probes — workload"). */
export function createProbeSurface(readiness: () => Promise<ProbeResult>): ProbeGate {
  let surfacesBuilt = false;
  let listening = false;
  const healthy: ProbeResult = { status: "healthy" };
  const unhealthy: ProbeResult = { status: "unhealthy" };

  return {
    surface: {
      liveness: () => healthy,
      readiness: async () => (surfacesBuilt && listening ? readiness() : unhealthy),
    },
    markSurfacesBuilt: () => {
      surfacesBuilt = true;
    },
    markListening: () => {
      listening = true;
    },
  };
}

function readContract(): Outcome<ContractPackage, StartupError> {
  const override = process.env[CONTRACT_PATH_VARIABLE];
  if (!override) {
    // The installed package's own artifact still owes the same major-version refusal the override
    // path enforces — a resolved dependency one major ahead of what this workload understands is
    // exactly the case `ContractLoadError.UnsupportedContractVersion` exists to catch.
    const validated = validateContract(loadPublishedContract());
    if (!validated.ok) {
      return err({ code: "ContractLoad", cause: validated.error });
    }
    return ok(validated.value);
  }
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(override);
  } catch {
    return err({ code: "ConfigurationInvalid", setting: CONTRACT_PATH_VARIABLE });
  }
  const loaded = loadContract(bytes);
  if (!loaded.ok) {
    return err({ code: "ContractLoad", cause: loaded.error });
  }
  return ok(loaded.value);
}

// Every request/response schema in the contract describes a payload of a few kilobytes; this is
// generous headroom over any legitimate one, not a tuned limit.
const MAX_BODY_BYTES = 1_048_576;

class BodyTooLarge extends Error {}

async function readRequestBody(message: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of message as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const MCP_LIST_TOOLS = "/mcp/list-tools";
const MCP_CALL_TOOL = "/mcp/call-tool";

interface McpRequest {
  readonly path: string;
  readonly method: string;
  readonly body: Uint8Array;
  readonly inboundTraceParent: string | null;
  /** For a refusal this transport raises itself, before `callTool` is reached — same rule
   *  (`correlationFrom`), applied here because there is no row lookup to wait on. */
  readonly correlation: CorrelationId;
}

interface McpResponse {
  readonly status: HostStatus;
  readonly body: string;
  readonly correlation: CorrelationId;
  /** Set only for a start-gate refusal that names when to retry (G4 invariant 162). */
  readonly retryAfterSeconds?: number;
}

/**
 * The MCP HTTP transport: `POST /mcp/list-tools` with no body, and `POST /mcp/call-tool` with
 * `{ name, arguments }`. Neither carries a `/v<n>/` segment — the MCP surface has no version path
 * (`20-contract.md`, "Workload — request context").
 *
 * Codes and statuses are the JSON wire's, resolved through the same `wire-error.ts` the HTTP
 * surface calls: `20-contract.md` heads that table "HTTP and MCP surfaces", so a tool error answers
 * with the status the mapping names rather than one this transport invented.
 */
async function handleMcp(contract: ContractPackage, mcp: McpSurface, request: McpRequest): Promise<McpResponse> {
  // The wire is uniformly POST, and a tool call is one row's invocation by another name; no row has
  // a verb variant for any other method to mean. Without this, a `GET` listed the tools and a
  // `DELETE` ran a state-changing tool.
  if (request.method.toUpperCase() !== "POST") {
    return errorResponse(contract, "unknown_operation" as WireErrorCode, request.correlation);
  }

  if (request.path === MCP_LIST_TOOLS) {
    // A descriptor set is JSON the artifact itself supplied; there is no branch here that can make
    // it non-encodable, and the fallback exists so this path has no throw of its own.
    const encoded = canonicalEncode({ tools: mcp.listTools() } as unknown as JsonValue);
    if (!encoded.ok) {
      return errorResponse(contract, INTERNAL_FAILURE, request.correlation);
    }
    return { status: 200, body: encoded.value as string, correlation: request.correlation };
  }

  if (request.path !== MCP_CALL_TOOL) {
    return errorResponse(contract, "unknown_operation" as WireErrorCode, request.correlation);
  }

  // An unparsable body and a missing or non-string `name` are both the caller's payload to fix, so
  // both are `malformed_payload`. `internal_failure` is reserved for an unhandled rejection or a
  // response that failed validation, and telling a caller to read a log line for their own bad
  // envelope is the one answer that helps nobody.
  let parsed: { name?: unknown; arguments?: unknown };
  try {
    parsed = JSON.parse(new TextDecoder().decode(request.body)) as { name?: unknown; arguments?: unknown };
  } catch {
    return errorResponse(contract, "malformed_payload" as WireErrorCode, request.correlation);
  }
  if (typeof parsed.name !== "string") {
    return errorResponse(contract, "malformed_payload" as WireErrorCode, request.correlation);
  }

  const outcome = await mcp.callTool(
    parsed.name as McpToolName,
    (parsed.arguments ?? {}) as JsonValue,
    request.inboundTraceParent,
  );
  if (outcome.kind === "result") {
    return { status: 200, body: outcome.value as string, correlation: outcome.correlation };
  }
  if (outcome.kind === "refused") {
    const envelope = hostRefusal(outcome.refusal, outcome.correlation);
    return {
      status: envelope.status,
      body: envelope.body,
      correlation: envelope.correlation,
      ...(envelope.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: envelope.retryAfterSeconds }),
    };
  }
  // The surface has already derived the code and the correlation; re-encoding it through
  // `wireError` is what attaches the status, and produces the same bytes the wire would.
  return errorResponse(contract, outcome.error.code, outcome.error.correlation);
}

function errorResponse(
  contract: ContractPackage,
  code: WireErrorCode,
  correlation: CorrelationId,
): McpResponse {
  const envelope = wireError(contract, code, correlation);
  return { status: envelope.status, body: envelope.body, correlation: envelope.correlation };
}

/** The one refusal body the handoff gate produces. `assertion_refused` is not an operation's error,
 *  so it is not in the contract's status mapping and does not go through `wireError`; the envelope
 *  is the same `{ code, correlation }` shape every wire error has, and carries no reason
 *  (`20-contract.md`, "`assertion_refused` carries no reason"). */
function refuseAssertion(response: ServerResponse, correlation: CorrelationId): void {
  const body = canonicalEncode({ code: "assertion_refused", correlation: correlation as string });
  response.writeHead(401, { "content-type": "application/json", "x-correlation-id": correlation as string });
  response.end(body.ok ? body.value : "");
}

const ACCOUNT_SAVES = "/account/saves";
const ACCOUNT = "/account";

/** The contract's status mapping carries no success status without a body, so the account surface's
 *  `204` is named here rather than added to `HttpStatus`. */
interface AccountResponse {
  readonly status: HostStatus | 204 | 404 | 409;
  readonly body: string;
  readonly correlation: CorrelationId;
}

const ACCOUNT_SHARING_CODE = "/account/sharing-code";

/**
 * `PUT /account/sharing-code` (G5 S2): the verified caller's own code, issued on the first call. No
 * body is read, so nothing can name another account; publishing suspension does not apply. The code
 * is never logged.
 */
async function handleSharingCode(catalogue: ComposedCatalogue, owner: OwnerKey, correlation: CorrelationId): Promise<AccountResponse> {
  const store = catalogue.store();
  if (store === undefined) return accountRefusal(503, "storage_failure", correlation);
  const code = await store.getOrCreateSharingCode(owner);
  if (!code.ok) return accountRefusal(503, "storage_failure", correlation);
  const encoded = canonicalEncode({ sharingCode: code.value });
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 200, body: encoded.value as string, correlation };
}

/** `PUT /account/packs/{packId}/versions/{version}/deprecation`'s path. */
const PACK_DEPRECATION = /^\/account\/packs\/([^/]+)\/versions\/([^/]+)\/deprecation$/;
const DEPRECATION_BODY_MAX = 8 * 1024;
const NOTE_MAX = 500;

function deprecationTarget(path: string): VersionTarget | undefined {
  const matched = PACK_DEPRECATION.exec(path);
  if (matched === null) return undefined;
  try {
    return { packId: decodeURIComponent(matched[1]!), version: decodeURIComponent(matched[2]!) };
  } catch {
    return undefined;
  }
}

/** `DeprecationBody` as the label it writes, or `undefined` for any other body. A version no longer
 *  deprecated keeps no note. */
async function deprecationBody(message: IncomingMessage): Promise<{ deprecated: boolean; note: string | null } | undefined> {
  const raw = await readCappedBody(message, DEPRECATION_BODY_MAX);
  if (raw === PACK_TOO_LARGE) return undefined;
  try {
    const body: unknown = JSON.parse(Buffer.from(raw).toString("utf8"));
    if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
    const { deprecated, note, ...rest } = body as Record<string, unknown>;
    if (typeof deprecated !== "boolean" || Object.keys(rest).length > 0) return undefined;
    // Counted in characters, as the column's check counts them; Postgres text holds no NUL.
    if (note !== undefined && (typeof note !== "string" || [...note].length > NOTE_MAX || note.includes("\u0000"))) return undefined;
    return { deprecated, note: deprecated ? (note ?? null) : null };
  } catch {
    return undefined;
  }
}

/** A version's deprecation label (G5 S9). It changes no resolution, so it takes no lane and a
 *  suspended publisher may still write it (invariant 173). */
async function handleDeprecation(
  catalogue: ComposedCatalogue,
  owner: OwnerKey,
  message: IncomingMessage,
  correlation: CorrelationId,
  target: VersionTarget,
): Promise<AccountResponse> {
  const store = catalogue.store();
  const activation = catalogue.activation();
  if (store === undefined || activation === undefined) return accountRefusal(503, "storage_failure", correlation);
  const own = await activation.ownListing(owner);
  if (!own.ok) return accountRefusal(503, "storage_failure", correlation);
  const pack = own.value.find((one) => one.packId === target.packId);
  if (pack === undefined) return accountRefusal(404, "unknown_pack", correlation);
  if (!pack.versions.some((one) => one.version === target.version)) return accountRefusal(404, "unknown_version", correlation);
  const label = await deprecationBody(message);
  if (label === undefined) return accountRefusal(400, "request_malformed", correlation);
  const written = await store.setLabel({ ...target, ...label }, owner);
  if (!written.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 204, body: "", correlation };
}

/** `GET /account/packs` (G5 S9): the caller's own packs, a shared audience as the codes it was named
 *  with. A code that cannot be read back is a failure, never a pair (invariant 197). */
async function handleOwnPacks(catalogue: ComposedCatalogue, owner: OwnerKey, correlation: CorrelationId): Promise<AccountResponse> {
  const store = catalogue.store();
  const activation = catalogue.activation();
  if (store === undefined || activation === undefined) return accountRefusal(503, "storage_failure", correlation);
  const own = await activation.ownListing(owner);
  if (!own.ok) return accountRefusal(503, "storage_failure", correlation);
  const packs: unknown[] = [];
  for (const pack of own.value) {
    let visibility: MemberVisibility;
    if (pack.visibility.kind === "shared") {
      const codes = await store.sharingCodesFor(pack.visibility.named);
      if (!codes.ok || !codes.value.every((code) => code !== undefined)) return accountRefusal(503, "storage_failure", correlation);
      visibility = { kind: "shared", recipientCodes: [...codes.value].sort() };
    } else {
      visibility = { kind: pack.visibility.kind };
    }
    packs.push({ ...pack, visibility });
  }
  const encoded = canonicalEncode({ packs } as unknown as JsonValue);
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 200, body: encoded.value as string, correlation };
}

const CATALOGUE_PACKS = "/account/catalogue/packs";
const CATALOGUE_CAMPAIGNS = "/account/catalogue/campaigns";
const QUERY_MAX = 200;

/** `GET /account/catalogue/packs?q=` and `.../campaigns?q=` (G5 S10, S11): what the verified caller
 *  may see, and nothing else. */
async function handleListing(
  composed: ComposedCatalogue,
  viewer: OwnerKey,
  path: string,
  pathAndQuery: string,
  correlation: CorrelationId,
): Promise<AccountResponse> {
  const query = new URLSearchParams(pathAndQuery.slice(path.length)).get("q") ?? undefined;
  if (query !== undefined && [...query].length > QUERY_MAX) return accountRefusal(400, "request_malformed", correlation);
  const store = composed.store();
  const activation = composed.activation();
  if (store === undefined || activation === undefined) return accountRefusal(503, "storage_failure", correlation);
  const rows = await store.loadVisibility();
  if (!rows.ok) return accountRefusal(503, "storage_failure", correlation);
  const listings = catalogue(activation.snapshot(), rows.value, (account) => activation.eligibleLive(account));
  const body = path === CATALOGUE_PACKS ? { packs: listings.packs(viewer, query) } : { campaigns: listings.campaigns(viewer, query) };
  const encoded = canonicalEncode(body as unknown as JsonValue);
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 200, body: encoded.value as string, correlation };
}

const ACCOUNT_USAGE = "/account/usage";

/**
 * `GET /account/usage` (G5 S8): the verified caller's live packs and this month's starts, each against
 * its effective limit. Nothing in the request names an account, and an unreadable store is a refusal,
 * never a zero (invariant 186).
 */
async function handleUsage(catalogue: ComposedCatalogue, owner: OwnerKey, correlation: CorrelationId): Promise<AccountResponse> {
  const store = catalogue.store();
  if (store === undefined) return accountRefusal(503, "storage_failure", correlation);
  const [packs, starts, limits] = await Promise.all([store.liveCount(owner), store.startsThisMonth(owner), store.limits(owner)]);
  if (!packs.ok || !starts.ok || !limits.ok) return accountRefusal(503, "storage_failure", correlation);
  const encoded = canonicalEncode({
    packsLive: { used: packs.value, limit: limits.value.packsLive },
    sessionsThisMonth: {
      used: starts.value,
      limit: limits.value.sessionsPerMonth,
      resetsAt: utcMonth(new Date()).resetsAt.toISOString(),
    },
  });
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 200, body: encoded.value as string, correlation };
}

/**
 * The account surface (`20-contract.md`, "Account surface"): `GET /account/saves` and
 * `DELETE /account`. Two routes beside the game surface, never rows in its operation table or tools
 * in its MCP table, and never through Dispatch or the engine (invariants 118–120): the owner reaches
 * the store through `forAccount` alone, so a path or body can name no other account.
 *
 * A path that is one of these with the wrong method is the wire's own `unknown_operation`, as the
 * MCP transport answers a method that means nothing.
 */
async function handleAccount(
  contract: ContractPackage,
  account: AccountStore,
  method: string,
  path: string,
  correlation: CorrelationId,
): Promise<AccountResponse> {
  const verb = method.toUpperCase();
  if (path === ACCOUNT_SAVES && verb === "GET") {
    const listed = await account.listSaves();
    if (!listed.ok) return errorResponse(contract, INTERNAL_FAILURE, correlation);
    const encoded = canonicalEncode({ saves: listed.value } as unknown as JsonValue);
    if (!encoded.ok) return errorResponse(contract, INTERNAL_FAILURE, correlation);
    return { status: 200, body: encoded.value as string, correlation };
  }
  if (path === ACCOUNT && verb === "DELETE") {
    const deleted = await account.deleteAll();
    if (!deleted.ok) return errorResponse(contract, INTERNAL_FAILURE, correlation);
    return { status: 204, body: "", correlation };
  }
  return errorResponse(contract, "unknown_operation" as WireErrorCode, correlation);
}

const ACCOUNT_PACKS = "/account/packs";

/** Over the cap, the read stops and nothing is parsed (S1.6). */
const PACK_TOO_LARGE = Symbol("pack_too_large");

async function readCappedBody(message: IncomingMessage, cap: number): Promise<Uint8Array | typeof PACK_TOO_LARGE> {
  const declared = Number.parseInt(String(message.headers["content-length"] ?? ""), 10);
  if (Number.isFinite(declared) && declared > cap) return PACK_TOO_LARGE;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of message as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > cap) return PACK_TOO_LARGE;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The account surface's refusal: the `{ code, correlation }` envelope, plus the members the error
 *  table names (`20-contract.md`, "Error semantics"). Host codes, outside the contract's mapping. */
function accountRefusal(
  status: HostStatus,
  code: string,
  correlation: CorrelationId,
  extra: Readonly<Record<string, JsonValue>> = {},
): AccountResponse {
  const encoded = canonicalEncode({ code, correlation: correlation as string, ...extra });
  return {
    status,
    body: encoded.ok ? (encoded.value as string) : `{"code":"${code}","correlation":"${correlation as string}"}`,
    correlation,
  };
}

/** What a refused publish answers, on the member's route and authoring's alike. */
function publishRefusal(refusal: CatalogueRefusal, correlation: CorrelationId): AccountResponse {
  switch (refusal.code) {
    case "pack_invalid":
      return accountRefusal(422, refusal.code, correlation, { errors: refusal.errors as unknown as JsonValue });
    case "dependency_unavailable":
      return accountRefusal(422, refusal.code, correlation, { missing: refusal.missing as unknown as JsonValue });
    case "pack_limit_reached":
      return accountRefusal(403, refusal.code, correlation, { limit: refusal.limit });
    case "publishing_suspended":
      return accountRefusal(403, refusal.code, correlation);
    case "version_conflict":
    case "campaign_id_taken":
    case "state_changed":
    case "unsupported_pack":
    case "campaign_removed":
    case "campaign_added":
    case "version_exists":
    case "pack_id_taken":
    case "pack_taken_down":
      return accountRefusal(409, refusal.code, correlation);
    case "unknown_pack":
      return accountRefusal(404, refusal.code, correlation);
    case "resolution_invalid":
      return accountRefusal(422, refusal.code, correlation, {
        errors: refusal.errors as unknown as JsonValue,
        hiddenCount: refusal.hiddenCount,
      });
    case "visibility_malformed":
      return accountRefusal(400, refusal.code, correlation);
    // Only a change of visibility answers this; a publish never does.
    case "visibility_conflict":
      return accountRefusal(409, refusal.code, correlation);
    // Only a pin names a version; a publish never does.
    case "unknown_version":
      return accountRefusal(404, refusal.code, correlation);
    case "storage_failure":
    case "outcome_unknown":
      return accountRefusal(503, refusal.code, correlation);
  }
}

/** `PUT /account/packs/{packId}/versions/{version}`'s path; each id is one path segment. */
const PACK_VERSION = /^\/account\/packs\/([^/]+)\/versions\/([^/]+)$/;

interface VersionTarget {
  readonly packId: string;
  readonly version: string;
}

function versionTarget(path: string): VersionTarget | undefined {
  const matched = PACK_VERSION.exec(path);
  if (matched === null) return undefined;
  try {
    return { packId: decodeURIComponent(matched[1]!), version: decodeURIComponent(matched[2]!) };
  } catch {
    return undefined;
  }
}

const SHARING_CODE = /^share_[0-9a-f]{32}$/;
/** `shared`'s bound (invariant 165). */
const RECIPIENTS_MAX = 200;

/** The body's visibility in exactly its declared shape, or `undefined` (`visibility_malformed`). */
function memberVisibility(value: unknown): MemberVisibility | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  const { kind, recipientCodes } = body;
  if (kind === "public" || kind === "unlisted" || kind === "private") return Object.keys(body).length === 1 ? { kind } : undefined;
  if (kind !== "shared" || Object.keys(body).length !== 2 || !Array.isArray(recipientCodes)) return undefined;
  if (recipientCodes.length === 0 || recipientCodes.length > RECIPIENTS_MAX) return undefined;
  if (!recipientCodes.every((code): code is string => typeof code === "string" && SHARING_CODE.test(code))) return undefined;
  return new Set(recipientCodes).size === recipientCodes.length ? { kind, recipientCodes } : undefined;
}

/**
 * `POST /account/packs` (G4 S1) and `PUT /account/packs/{packId}/versions/{version}` (G5 S3): any
 * verified principal publishes a pack it owns. The second names the pack and its visibility, and
 * sharing codes are resolved here, after the publisher's gates, so that nothing past this point sees
 * a code. A failed code never says which. The body is read
 * against the cap before anything parses it.
 */
async function handlePackUpload(
  catalogue: ComposedCatalogue,
  owner: OwnerKey,
  message: IncomingMessage,
  correlation: CorrelationId,
  target?: VersionTarget,
): Promise<AccountResponse> {
  // A suspended account publishes nothing (invariant 156); its body is not read.
  const store = catalogue.store();
  if (store === undefined) return accountRefusal(503, "storage_failure", correlation);
  const suspended = await store.suspended(owner);
  if (!suspended.ok) return accountRefusal(503, "storage_failure", correlation);
  if (suspended.value) return accountRefusal(403, "publishing_suspended", correlation);
  const raw = await readCappedBody(message, catalogue.settings.uploadMaxBytes);
  if (raw === PACK_TOO_LARGE) return accountRefusal(413, "pack_too_large", correlation);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    return accountRefusal(400, "pack_malformed", correlation);
  }
  let packBody: unknown = parsed;
  let named: unknown;
  if (target !== undefined) {
    const body = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    if (body === undefined || !Object.keys(body).every((member) => member === "pack" || member === "visibility")) {
      return accountRefusal(400, "pack_malformed", correlation);
    }
    packBody = body["pack"];
    named = body["visibility"];
  }
  const decoded = decodePack(packBody);
  if (decoded === undefined) return accountRefusal(400, "pack_malformed", correlation);
  if (target !== undefined && (decoded.pack.id !== target.packId || decoded.pack.version !== target.version)) {
    return accountRefusal(400, "pack_malformed", correlation);
  }
  const activation = catalogue.activation();
  if (activation === undefined) return accountRefusal(503, "storage_failure", correlation);
  let visibility: Visibility | undefined;
  if (target !== undefined) {
    // Whether the caller may publish this id is settled before any code is looked up, so that the
    // route cannot be used to test codes.
    const shown = await store.loadVisibility();
    if (!shown.ok) return accountRefusal(503, "storage_failure", correlation);
    const held = shown.value.audiences.find((audience) => audience.packId === target.packId);
    if (held !== undefined && (held.publisher.issuer !== owner.issuer || held.publisher.subject !== owner.subject)) {
      return accountRefusal(409, "pack_id_taken", correlation);
    }
    const member = named === undefined ? undefined : memberVisibility(named);
    if ((named !== undefined && member === undefined) || (held === undefined && member === undefined)) {
      return accountRefusal(400, "visibility_malformed", correlation);
    }
    if (member?.kind === "shared") {
      const accounts = await store.resolveSharingCodes(member.recipientCodes);
      if (!accounts.ok) return accountRefusal(503, "storage_failure", correlation);
      if (accounts.value === undefined) return accountRefusal(400, "visibility_malformed", correlation);
      visibility = { kind: "shared", named: accounts.value };
    } else {
      visibility = member;
    }
  }
  const published = await activation.publish({
    publisher: owner,
    pack: decoded.pack,
    body: decoded.body,
    source: "upload",
    ...(visibility === undefined ? {} : { visibility }),
  });
  if (!published.ok) return publishRefusal(published.error, correlation);
  const encoded = canonicalEncode(published.value as unknown as JsonValue);
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: published.value.replayed ? 200 : 201, body: encoded.value as string, correlation };
}

/** Room for 200 codes (invariant 165) and nothing like a pack. */
const VISIBILITY_BODY_MAX = 16 * 1024;

/** `PUT /account/packs/{packId}/visibility`'s path; the id is one path segment. */
const PACK_VISIBILITY = /^\/account\/packs\/([^/]+)\/visibility$/;

function visibilityTarget(path: string): string | undefined {
  const matched = PACK_VISIBILITY.exec(path);
  if (matched === null) return undefined;
  try {
    return decodeURIComponent(matched[1]!);
  } catch {
    return undefined;
  }
}

/**
 * `PUT /account/packs/{packId}/visibility` (G5 S5): the publisher widens or narrows a pack's
 * audience. The publisher's gates come before any code is looked up, as on a publish, and a refusal
 * names affected accounts by the codes they were named with (invariant 197).
 */
async function handleVisibility(
  catalogue: ComposedCatalogue,
  owner: OwnerKey,
  message: IncomingMessage,
  correlation: CorrelationId,
  packId: string,
): Promise<AccountResponse> {
  const store = catalogue.store();
  if (store === undefined) return accountRefusal(503, "storage_failure", correlation);
  const suspended = await store.suspended(owner);
  if (!suspended.ok) return accountRefusal(503, "storage_failure", correlation);
  if (suspended.value) return accountRefusal(403, "publishing_suspended", correlation);
  const raw = await readCappedBody(message, VISIBILITY_BODY_MAX);
  if (raw === PACK_TOO_LARGE) return accountRefusal(400, "visibility_malformed", correlation);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    return accountRefusal(400, "visibility_malformed", correlation);
  }
  const shown = await store.loadVisibility();
  if (!shown.ok) return accountRefusal(503, "storage_failure", correlation);
  const held = shown.value.audiences.find((audience) => audience.packId === packId);
  if (held === undefined || held.publisher.issuer !== owner.issuer || held.publisher.subject !== owner.subject) {
    return accountRefusal(404, "unknown_pack", correlation);
  }
  const body = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  const member = body !== undefined && Object.keys(body).length === 1 ? memberVisibility(body["visibility"]) : undefined;
  if (member === undefined) return accountRefusal(400, "visibility_malformed", correlation);
  let visibility: Visibility;
  if (member.kind === "shared") {
    const accounts = await store.resolveSharingCodes(member.recipientCodes);
    if (!accounts.ok) return accountRefusal(503, "storage_failure", correlation);
    if (accounts.value === undefined) return accountRefusal(400, "visibility_malformed", correlation);
    visibility = { kind: "shared", named: accounts.value };
  } else {
    visibility = member;
  }
  const activation = catalogue.activation();
  if (activation === undefined) return accountRefusal(503, "storage_failure", correlation);
  const changed = await activation.setVisibility(packId, owner, visibility);
  if (!changed.ok) {
    const refusal = changed.error;
    switch (refusal.code) {
      case "unknown_pack":
        return accountRefusal(404, refusal.code, correlation);
      case "pack_taken_down":
        return accountRefusal(409, refusal.code, correlation);
      case "resolution_invalid":
        return accountRefusal(422, refusal.code, correlation, {
          errors: refusal.errors as unknown as JsonValue,
          hiddenCount: refusal.hiddenCount,
        });
      case "visibility_conflict": {
        const accounts = refusal.affected.filter((one): one is OwnerKey => one !== "every_other_member");
        const codes = await store.sharingCodesFor(accounts);
        if (!codes.ok) return accountRefusal(503, "storage_failure", correlation);
        const affected: string[] = codes.value.filter((code) => code !== undefined).sort();
        if (accounts.length !== refusal.affected.length) affected.push("every_other_member");
        return accountRefusal(409, refusal.code, correlation, {
          affected,
          errors: refusal.errors as unknown as JsonValue,
          hiddenCount: refusal.hiddenCount,
        });
      }
      default:
        return accountRefusal(503, refusal.code === "outcome_unknown" ? refusal.code : "storage_failure", correlation);
    }
  }
  const encoded = canonicalEncode(changed.value as unknown as JsonValue);
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 200, body: encoded.value as string, correlation };
}

/** `PUT` and `DELETE /account/packs/{packId}/pin`'s path. */
const PACK_PIN = /^\/account\/packs\/([^/]+)\/pin$/;
const PIN_BODY_MAX = 4 * 1024;

function pinTarget(path: string): string | undefined {
  const matched = PACK_PIN.exec(path);
  if (matched === null) return undefined;
  try {
    return decodeURIComponent(matched[1]!);
  } catch {
    return undefined;
  }
}

/** `PinBody`'s version, or `undefined` for any other body. */
async function pinBody(message: IncomingMessage): Promise<string | undefined> {
  const raw = await readCappedBody(message, PIN_BODY_MAX);
  if (raw === PACK_TOO_LARGE) return undefined;
  try {
    const body: unknown = JSON.parse(Buffer.from(raw).toString("utf8"));
    if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).length !== 1) return undefined;
    const version = (body as Record<string, unknown>)["version"];
    return typeof version === "string" && version !== "" ? version : undefined;
  } catch {
    return undefined;
  }
}

/** `PUT` pins a held version and `DELETE` returns to the latest (G5 S7, invariant 172). */
async function handlePin(
  catalogue: ComposedCatalogue,
  owner: OwnerKey,
  message: IncomingMessage,
  correlation: CorrelationId,
  packId: string,
): Promise<AccountResponse> {
  const store = catalogue.store();
  if (store === undefined) return accountRefusal(503, "storage_failure", correlation);
  const suspended = await store.suspended(owner);
  if (!suspended.ok) return accountRefusal(503, "storage_failure", correlation);
  if (suspended.value) return accountRefusal(403, "publishing_suspended", correlation);
  let version: string | undefined;
  const unpinning = (message.method ?? "").toUpperCase() === "DELETE";
  if (!unpinning) {
    version = await pinBody(message);
    if (version === undefined) return accountRefusal(400, "pack_malformed", correlation);
  }
  const activation = catalogue.activation();
  if (activation === undefined) return accountRefusal(503, "storage_failure", correlation);
  const pinned = version === undefined ? await activation.unpin(packId, owner) : await activation.pin(packId, owner, version);
  if (!pinned.ok) {
    const refusal = pinned.error;
    switch (refusal.code) {
      case "unknown_pack":
      case "unknown_version":
        return accountRefusal(404, refusal.code, correlation);
      case "pack_taken_down":
        return accountRefusal(409, refusal.code, correlation);
      case "dependency_unavailable":
        return accountRefusal(422, refusal.code, correlation, { missing: refusal.missing as unknown as JsonValue });
      case "resolution_invalid":
        return accountRefusal(422, refusal.code, correlation, {
          errors: refusal.errors as unknown as JsonValue,
          hiddenCount: refusal.hiddenCount,
        });
      default:
        return accountRefusal(503, refusal.code === "outcome_unknown" ? refusal.code : "storage_failure", correlation);
    }
  }
  const encoded = canonicalEncode(pinned.value as unknown as JsonValue);
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 200, body: encoded.value as string, correlation };
}

const OWNER_PACKS = "/account/owner/packs";

/**
 * `GET /account/owner/packs` (G4 S7): every pack and every campaign, for the configured owner only.
 * `serve` reaches this only once `isOwner` holds; anyone else falls through to the unrouted answer,
 * so the route does not exist for them (invariant 157).
 */
async function handleOwnerPacks(catalogue: ComposedCatalogue, correlation: CorrelationId): Promise<AccountResponse> {
  const activation = catalogue.activation();
  if (activation === undefined) return accountRefusal(503, "storage_failure", correlation);
  const listed = await activation.ownerListing();
  if (!listed.ok) return accountRefusal(503, "storage_failure", correlation);
  const encoded = canonicalEncode(listed.value as unknown as JsonValue);
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 200, body: encoded.value as string, correlation };
}

/** `POST /account/owner/packs/{packId}/take-down`'s path; the id is one path segment. */
const OWNER_TAKE_DOWN = /^\/account\/owner\/packs\/([^/]+)\/take-down$/;

/** The pack id a take-down path names, or undefined for any other path. */
function takeDownTarget(path: string): string | undefined {
  const matched = OWNER_TAKE_DOWN.exec(path);
  if (matched === null) return undefined;
  try {
    return decodeURIComponent(matched[1]!);
  } catch {
    return undefined;
  }
}

/**
 * `POST /account/owner/packs/{packId}/take-down` (G4 S8), for the configured owner only, as the
 * listing is. A repeat answers the first receipt at `200`; a pack id with no pack row is
 * `unknown_pack`.
 */
async function handleTakeDown(
  catalogue: ComposedCatalogue,
  owner: OwnerKey,
  packId: string,
  correlation: CorrelationId,
): Promise<AccountResponse> {
  const activation = catalogue.activation();
  if (activation === undefined) return accountRefusal(503, "storage_failure", correlation);
  const taken = await activation.takeDown(packId, owner);
  if (!taken.ok) {
    const code = taken.error.code;
    return accountRefusal(code === "unknown_pack" ? 404 : 503, code === "unknown_pack" ? code : code === "outcome_unknown" ? code : "storage_failure", correlation);
  }
  const encoded = canonicalEncode(taken.value as unknown as JsonValue);
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 200, body: encoded.value as string, correlation };
}

const OWNER_SUSPENSION = "/account/owner/accounts/suspension";
const OWNER_LIMITS = "/account/owner/accounts/limits";

/** An owner-route body is a few short members; past this it is malformed, and nothing is parsed. */
const OWNER_BODY_CAP = 16 * 1024;
/** `account_limit`'s columns are `integer`. */
const LIMIT_MAX = 2_147_483_647;

/** The body as a JSON object with exactly `members`, or `undefined`: an absent, extra or unparsable
 *  member is `request_malformed` (S9.5). */
async function readOwnerBody(message: IncomingMessage, members: readonly string[]): Promise<Record<string, unknown> | undefined> {
  const raw = await readCappedBody(message, OWNER_BODY_CAP);
  if (raw === PACK_TOO_LARGE) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const body = parsed as Record<string, unknown>;
  const keys = Object.keys(body);
  if (keys.length !== members.length || !members.every((member) => Object.hasOwn(body, member))) return undefined;
  return body;
}

/** The account a body names: both members non-empty strings. */
function accountIn(body: Record<string, unknown>): OwnerKey | undefined {
  const { issuer, subject } = body;
  if (typeof issuer !== "string" || issuer.length === 0 || typeof subject !== "string" || subject.length === 0) return undefined;
  return { issuer, subject };
}

const isLimit = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= LIMIT_MAX);

/** `PUT /account/owner/accounts/suspension` (G4 S9): `suspended: true` writes the row, `false`
 *  deletes it. Either is idempotent. */
async function handleSuspension(catalogue: ComposedCatalogue, message: IncomingMessage, correlation: CorrelationId): Promise<AccountResponse> {
  const body = await readOwnerBody(message, ["issuer", "subject", "suspended"]);
  const account = body === undefined ? undefined : accountIn(body);
  if (body === undefined || account === undefined || typeof body.suspended !== "boolean") {
    return accountRefusal(400, "request_malformed", correlation);
  }
  const store = catalogue.store();
  if (store === undefined) return accountRefusal(503, "storage_failure", correlation);
  const written = await store.setSuspended(account, body.suspended);
  if (!written.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 204, body: "", correlation };
}

/** `PUT /account/owner/accounts/limits` (G4 S9): writes the account's override; both members `null`
 *  deletes it (S9.3). The next upload or fresh start reads it. */
async function handleLimits(catalogue: ComposedCatalogue, message: IncomingMessage, correlation: CorrelationId): Promise<AccountResponse> {
  const body = await readOwnerBody(message, ["issuer", "subject", "packsLive", "sessionsPerMonth"]);
  const account = body === undefined ? undefined : accountIn(body);
  if (body === undefined || account === undefined || !isLimit(body.packsLive) || !isLimit(body.sessionsPerMonth)) {
    return accountRefusal(400, "request_malformed", correlation);
  }
  const store = catalogue.store();
  if (store === undefined) return accountRefusal(503, "storage_failure", correlation);
  const written = await store.setOverride(account, { packsLive: body.packsLive, sessionsPerMonth: body.sessionsPerMonth });
  if (!written.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 204, body: "", correlation };
}

const OWNER_REPORTS = "/account/owner/reports";

/** `GET /account/owner/reports` (G4 S10): every member report, oldest first. */
async function handleOwnerReports(catalogue: ComposedCatalogue, correlation: CorrelationId): Promise<AccountResponse> {
  const store = catalogue.store();
  if (store === undefined) return accountRefusal(503, "storage_failure", correlation);
  const listed = await store.listReports();
  if (!listed.ok) return accountRefusal(503, "storage_failure", correlation);
  const encoded = canonicalEncode({ reports: listed.value } as unknown as JsonValue);
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: 200, body: encoded.value as string, correlation };
}

/** `POST /account/packs/{packId}/reports`'s path; the id is one path segment. */
const PACK_REPORTS = /^\/account\/packs\/([^/]+)\/reports$/;

/** The pack id a report path names, or undefined for any other path. */
function reportTarget(path: string): string | undefined {
  const matched = PACK_REPORTS.exec(path);
  if (matched === null) return undefined;
  try {
    return decodeURIComponent(matched[1]!);
  } catch {
    return undefined;
  }
}

/** `NewReportBody.text`'s bound, in characters (code points). */
const REPORT_TEXT_MAX = 2000;

/** The body as `NewReportBody`, or `undefined` (`report_malformed`): an object with `text` and at
 *  most `version` besides; `text` not blank and at most 2000 characters; `version`, when present, a
 *  string. */
async function readReportBody(message: IncomingMessage): Promise<{ version: string | null; text: string } | undefined> {
  const raw = await readCappedBody(message, OWNER_BODY_CAP);
  if (raw === PACK_TOO_LARGE) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const body = parsed as Record<string, unknown>;
  if (!Object.keys(body).every((member) => member === "text" || member === "version")) return undefined;
  const { text, version } = body;
  if (typeof text !== "string" || text.trim().length === 0 || [...text].length > REPORT_TEXT_MAX) return undefined;
  if (Object.hasOwn(body, "version") && typeof version !== "string") return undefined;
  return { version: typeof version === "string" ? version : null, text };
}

/**
 * `POST /account/packs/{packId}/reports` (G4 S10): any verified principal reports a pack to the
 * owner. The report is recorded and nothing else changes (invariant 159). A pack with no row, or a
 * version the pack never had, is `unknown_pack`; a repeat answers the first report's id at `200`.
 */
async function handleReport(
  catalogue: ComposedCatalogue,
  reporter: OwnerKey,
  packId: string,
  message: IncomingMessage,
  correlation: CorrelationId,
): Promise<AccountResponse> {
  const body = await readReportBody(message);
  if (body === undefined) return accountRefusal(400, "report_malformed", correlation);
  const activation = catalogue.activation();
  const store = catalogue.store();
  if (activation === undefined || store === undefined) return accountRefusal(503, "storage_failure", correlation);
  // One answer for a pack that does not exist and one the reporter cannot see (invariant 187).
  if (!activation.knows(packId, body.version) || !activation.eligibleToReport(packId, reporter)) {
    return accountRefusal(404, "unknown_pack", correlation);
  }
  const reportId = randomUUID();
  const added = await store.addReport({ reportId, packId, version: body.version, reporter, text: body.text, reportedAt: new Date() });
  if (!added.ok) return accountRefusal(503, "storage_failure", correlation);
  const encoded = canonicalEncode({ reportId: added.value.reportId });
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: added.value.reportId === reportId ? 201 : 200, body: encoded.value as string, correlation };
}

const isOwnerRoute = (path: string): boolean =>
  path === OWNER_PACKS ||
  path === OWNER_SUSPENSION ||
  path === OWNER_LIMITS ||
  path === OWNER_REPORTS ||
  takeDownTarget(path) !== undefined;

/** One owner route by path and method; any other method on an owner path is `unknown_operation`. */
async function handleOwnerRoute(
  contract: ContractPackage,
  catalogue: ComposedCatalogue,
  owner: OwnerKey,
  method: string,
  path: string,
  message: IncomingMessage,
  correlation: CorrelationId,
): Promise<AccountResponse> {
  const verb = method.toUpperCase();
  const takeDownPack = takeDownTarget(path);
  if (path === OWNER_PACKS && verb === "GET") return handleOwnerPacks(catalogue, correlation);
  if (takeDownPack !== undefined && verb === "POST") return handleTakeDown(catalogue, owner, takeDownPack, correlation);
  if (path === OWNER_SUSPENSION && verb === "PUT") return handleSuspension(catalogue, message, correlation);
  if (path === OWNER_LIMITS && verb === "PUT") return handleLimits(catalogue, message, correlation);
  if (path === OWNER_REPORTS && verb === "GET") return handleOwnerReports(catalogue, correlation);
  return errorResponse(contract, "unknown_operation" as WireErrorCode, correlation);
}

/** One `/authoring/` request, in the account surface's envelope. A caller that gives up cancels the
 *  check it is waiting on. */
async function handleAuthoringRoute(
  catalogue: ComposedCatalogue,
  checks: CheckClient,
  route: AuthoringRoute,
  owner: OwnerKey,
  message: IncomingMessage,
  response: ServerResponse,
  correlation: CorrelationId,
): Promise<AccountResponse> {
  const cancelled = new AbortController();
  response.on("close", () => {
    if (!response.writableFinished) cancelled.abort();
  });
  const raw = await readCappedBody(message, AUTHORING_BODY_MAX);
  if (raw === PACK_TOO_LARGE) return accountRefusal(413, "pack_too_large", correlation);
  const result = await handleAuthoring({ activation: () => catalogue.activation(), checks }, route, owner, raw, cancelled.signal);
  if ("refusal" in result) return publishRefusal(result.refusal, correlation);
  const answered = result.status < 400 ? result.body : { ...result.body, correlation: correlation as string };
  const encoded = canonicalEncode(answered as unknown as JsonValue);
  if (!encoded.ok) return accountRefusal(503, "storage_failure", correlation);
  return { status: result.status, body: encoded.value as string, correlation };
}

/** The game operations `authoring` reaches, each only on a campaign one of the member's own packs
 *  provides to them (`design/ai-authoring/10-design.md`). */
const PLAY_ROUTES = new Set(
  ["create-session", "get-scene", "get-view", "get-strings", "preview-action", "submit-action", "resume-session"].map(
    (operation) => `/v1/${operation}`,
  ),
);

const isPlayRoute = (path: string): boolean => PLAY_ROUTES.has(path);

/** Whether the pack version that provides `campaignId` to the member is theirs: of the live packs
 *  they are eligible for, the latest published one that carries it. */
function providedByOwnPack(activation: Activation, owner: OwnerKey, campaignId: string): boolean {
  const provider = activation
    .eligibleLive(owner)
    .filter((entry) => entry.pack.campaigns.some((built) => built.campaign.id === campaignId))
    .sort((a, b) => a.publishSeq - b.publishSeq)
    .at(-1);
  return provider !== undefined && provider.owner.issuer === owner.issuer && provider.owner.subject === owner.subject;
}

/** The campaign one play request is about: the one it starts, or its session's. `undefined` where it
 *  names no campaign or session the member holds, which the surface answers as it does for them. */
async function playedCampaign(stores: StoreProvider, owner: OwnerKey, path: string, body: Uint8Array): Promise<string | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { campaignId, sessionId } = parsed as { campaignId?: unknown; sessionId?: unknown };
  if (path === "/v1/create-session") return typeof campaignId === "string" ? campaignId : undefined;
  if (typeof sessionId !== "string") return undefined;
  const record = await stores.forRequest(owner).persistence.sessions.get(sessionId);
  return record === undefined ? undefined : (JSON.parse(record.blob) as { campaignId: string }).campaignId;
}

/** One game operation by `authoring`: the member's request, behind the own-campaign limit. */
async function handleAuthoringPlay(
  contract: ContractPackage,
  stores: StoreProvider,
  catalogue: ComposedCatalogue,
  owner: OwnerKey,
  path: string,
  message: IncomingMessage,
  response: ServerResponse,
  tracing: Tracing | null,
): Promise<void> {
  const headers = new Map<string, string>();
  for (const [name, value] of Object.entries(message.headers)) {
    if (typeof value === "string") headers.set(name.toLowerCase(), value);
  }
  const requestStartedAt = Date.now();
  const body = await readRequestBody(message);
  const inboundTraceParent = headers.get("traceparent") ?? null;
  const campaignId = await playedCampaign(stores, owner, path, body);
  const activation = catalogue.activation();
  if (campaignId !== undefined && (activation === undefined || !providedByOwnPack(activation, owner, campaignId))) {
    const refused = errorResponse(contract, "unknown_operation" as WireErrorCode, correlationFrom(inboundTraceParent));
    tracing?.startRequestSpan("game-service.request", inboundTraceParent, refused.correlation, requestStartedAt).end();
    response.writeHead(refused.status, {
      "content-type": "application/json",
      "x-correlation-id": refused.correlation as string,
    });
    response.end(refused.body);
    return;
  }
  const surfaces = surfacesFor(contract, stores, owner);
  if (!surfaces.ok) throw new Error("per-request surface build failed", { cause: surfaces.error });
  const wire = await surfaces.value.http.handle({ method: "POST", path, headers, body });
  const correlation = (wire.headers.get("x-correlation-id") ?? correlationFrom(inboundTraceParent)) as CorrelationId;
  tracing?.startRequestSpan("game-service.request", inboundTraceParent, correlation, requestStartedAt).end();
  response.writeHead(wire.status, Object.fromEntries(wire.headers));
  response.end(Buffer.from(wire.body));
}

interface RequestSurfaces {
  readonly http: HttpSurface;
  readonly mcp: McpSurface;
}

/** The reserved empty owner (invariant 117): no verified assertion can carry it, so the surfaces
 *  built for it at startup to refuse a bad contract before bind are never reachable by a request. */
const SURFACE_CHECK_OWNER: OwnerKey = { issuer: "", subject: "" };

/** One dispatcher and both surfaces over one owner's ports. Built per request after the handoff
 *  gate, so the owner reaches the store only through `ownershipDecorator` and never through
 *  Dispatch (invariant 111); the validators the builders compile are cached per contract, so a
 *  per-request build costs two route maps. */
function surfacesFor(
  contract: ContractPackage,
  stores: StoreProvider,
  owner: OwnerKey,
): Outcome<RequestSurfaces, SurfaceBuildError> {
  const ports = stores.forRequest(owner);
  const dispatcher = createDispatcher(contract, ports.store, ports.lifecycle, ports.start);
  const http = buildHttpSurface(contract, dispatcher);
  if (!http.ok) return http;
  const mcp = buildMcpSurface(contract, dispatcher);
  if (!mcp.ok) return mcp;
  return ok({ http: http.value, mcp: mcp.value });
}

function serve(
  contract: ContractPackage,
  stores: StoreProvider,
  probes: ProbeSurface,
  tracing: Tracing | null,
  handoff: HandoffSettings,
  catalogue: ComposedCatalogue,
  authoring: HandoffSettings | undefined,
  checks: CheckClient,
): Server {
  return createServer((message: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const [rawPath] = (message.url ?? "/").split("?");
      const path = rawPath ?? "/";

      if (path === "/livez" || path === "/readyz") {
        const result = path === "/livez" ? probes.liveness() : await probes.readiness();
        // `detail` reaches the wire when the probe carries one, which is the only surface an
        // operator reads (`20-contract.md`, "Workload — readiness"; `10-design.md`, "The store is
        // unreachable at startup" — "the readiness body naming the store check"). Omitted, never
        // null, when there is none: the member is optional on `ProbeResult` and a body carrying
        // `"detail": null` would be a third state neither document describes. Nothing parses it —
        // the edge's own check reads the status code alone (`Readiness.cs`) — so this is a
        // diagnostic member, not a contract a caller may branch on.
        const body = JSON.stringify(
          result.detail === undefined ? { status: result.status } : { status: result.status, detail: result.detail },
        );
        response.writeHead(result.status === "healthy" ? 200 : 503, { "content-type": "application/json" });
        response.end(body);
        return;
      }

      // Every other path, MCP included, is gated before its body is read, so a refused request
      // reaches neither Dispatch nor the store (invariant 109). The reason goes to the log; the
      // assertion itself goes nowhere (invariant 108).
      const presented = message.headers[ASSERTION_HEADER];
      const verified = verifyHandoff(
        handoff,
        {
          method: message.method ?? "",
          pathAndQuery: message.url ?? "",
          assertion: typeof presented === "string" ? presented : undefined,
        },
        new Date(),
        authoring,
      );
      if (!verified.ok) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        const correlation = correlationFrom(inboundTraceParent);
        console.error(`[game-service] handoff refused: ${verified.error} (correlation ${correlation as string})`);
        message.resume();
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, correlation, requestStartedAt).end();
        refuseAssertion(response, correlation);
        return;
      }

      // Default deny (`design/ai-authoring/10-design.md`): the `authoring` authority is answered
      // ahead of every route below and reaches only the routes named here. Anything else answers as
      // an unrouted path does, so a route added later is refused to it until it is listed.
      if (verified.value.authority === "authoring") {
        if (isPlayRoute(path) && message.method === "POST") {
          await handleAuthoringPlay(contract, stores, catalogue, verified.value.owner, path, message, response, tracing);
          return;
        }
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        const correlation = correlationFrom(inboundTraceParent);
        const result =
          isAuthoringRoute(path) && message.method === "POST"
            ? await handleAuthoringRoute(catalogue, checks, path, verified.value.owner, message, response, correlation)
            : errorResponse(contract, "unknown_operation" as WireErrorCode, correlation);
        message.resume();
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, result.correlation, requestStartedAt).end();
        response.writeHead(result.status, {
          "content-type": "application/json",
          "x-correlation-id": result.correlation as string,
        });
        response.end(result.body);
        return;
      }
      const owner = verified.value.owner;

      const version = versionTarget(path);
      if (path === ACCOUNT_PACKS || version !== undefined) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        const correlation = correlationFrom(inboundTraceParent);
        const verb = (message.method ?? "").toUpperCase();
        const result =
          version === undefined && verb === "GET"
            ? await handleOwnPacks(catalogue, owner, correlation)
            : verb === (version === undefined ? "POST" : "PUT")
              ? await handlePackUpload(catalogue, owner, message, correlation, version)
              : errorResponse(contract, "unknown_operation" as WireErrorCode, correlation);
        // A refused or oversized body is not waited for; drained so the socket can be reused.
        message.resume();
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, result.correlation, requestStartedAt).end();
        response.writeHead(result.status, {
          "content-type": "application/json",
          "x-correlation-id": result.correlation as string,
        });
        response.end(result.body);
        return;
      }

      const labelled = deprecationTarget(path);
      if (labelled !== undefined) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        const correlation = correlationFrom(inboundTraceParent);
        const result =
          (message.method ?? "").toUpperCase() === "PUT"
            ? await handleDeprecation(catalogue, owner, message, correlation, labelled)
            : errorResponse(contract, "unknown_operation" as WireErrorCode, correlation);
        // A refused or oversized body is not waited for; drained so the socket can be reused.
        message.resume();
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, result.correlation, requestStartedAt).end();
        response.writeHead(result.status, {
          "content-type": "application/json",
          "x-correlation-id": result.correlation as string,
        });
        response.end(result.body);
        return;
      }

      const restricted = visibilityTarget(path);
      if (restricted !== undefined) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        const correlation = correlationFrom(inboundTraceParent);
        const result =
          (message.method ?? "").toUpperCase() === "PUT"
            ? await handleVisibility(catalogue, owner, message, correlation, restricted)
            : errorResponse(contract, "unknown_operation" as WireErrorCode, correlation);
        // A refused or oversized body is not waited for; drained so the socket can be reused.
        message.resume();
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, result.correlation, requestStartedAt).end();
        response.writeHead(result.status, {
          "content-type": "application/json",
          "x-correlation-id": result.correlation as string,
        });
        response.end(result.body);
        return;
      }

      const pinnedPack = pinTarget(path);
      if (pinnedPack !== undefined) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        const correlation = correlationFrom(inboundTraceParent);
        const verb = (message.method ?? "").toUpperCase();
        const result =
          verb === "PUT" || verb === "DELETE"
            ? await handlePin(catalogue, owner, message, correlation, pinnedPack)
            : errorResponse(contract, "unknown_operation" as WireErrorCode, correlation);
        // A refused or oversized body is not waited for; drained so the socket can be reused.
        message.resume();
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, result.correlation, requestStartedAt).end();
        response.writeHead(result.status, {
          "content-type": "application/json",
          "x-correlation-id": result.correlation as string,
        });
        response.end(result.body);
        return;
      }

      const reportedPack = reportTarget(path);
      if (reportedPack !== undefined) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        const correlation = correlationFrom(inboundTraceParent);
        const result =
          (message.method ?? "").toUpperCase() === "POST"
            ? await handleReport(catalogue, owner, reportedPack, message, correlation)
            : errorResponse(contract, "unknown_operation" as WireErrorCode, correlation);
        // A refused or oversized body is not waited for; drained so the socket can be reused.
        message.resume();
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, result.correlation, requestStartedAt).end();
        response.writeHead(result.status, {
          "content-type": "application/json",
          "x-correlation-id": result.correlation as string,
        });
        response.end(result.body);
        return;
      }

      // Owner routes answer the configured owner alone. For anyone else this is skipped and the
      // request falls through to the unrouted answer below, byte for byte (invariant 157, S7.3).
      if (isOwnerRoute(path) && isOwner(owner, catalogue.settings.owner)) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        const correlation = correlationFrom(inboundTraceParent);
        const result = await handleOwnerRoute(contract, catalogue, owner, message.method ?? "", path, message, correlation);
        // A body no handler read, or one refused part-way, is drained so the socket can be reused.
        message.resume();
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, result.correlation, requestStartedAt).end();
        response.writeHead(result.status, {
          "content-type": "application/json",
          "x-correlation-id": result.correlation as string,
        });
        response.end(result.body);
        return;
      }

      if (path === ACCOUNT_SHARING_CODE) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        message.resume();
        const correlation = correlationFrom(inboundTraceParent);
        const result =
          (message.method ?? "").toUpperCase() === "PUT"
            ? await handleSharingCode(catalogue, owner, correlation)
            : errorResponse(contract, "unknown_operation" as WireErrorCode, correlation);
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, result.correlation, requestStartedAt).end();
        response.writeHead(result.status, {
          "content-type": "application/json",
          "cache-control": "no-store",
          "x-correlation-id": result.correlation as string,
        });
        response.end(result.body);
        return;
      }

      if (path === CATALOGUE_PACKS || path === CATALOGUE_CAMPAIGNS) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        message.resume();
        const correlation = correlationFrom(inboundTraceParent);
        const result =
          (message.method ?? "").toUpperCase() === "GET"
            ? await handleListing(catalogue, owner, path, message.url ?? "", correlation)
            : errorResponse(contract, "unknown_operation" as WireErrorCode, correlation);
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, result.correlation, requestStartedAt).end();
        response.writeHead(result.status, {
          "content-type": "application/json",
          "x-correlation-id": result.correlation as string,
        });
        response.end(result.body);
        return;
      }

      if (path === ACCOUNT_USAGE) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        message.resume();
        const correlation = correlationFrom(inboundTraceParent);
        const result =
          (message.method ?? "").toUpperCase() === "GET"
            ? await handleUsage(catalogue, owner, correlation)
            : errorResponse(contract, "unknown_operation" as WireErrorCode, correlation);
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, result.correlation, requestStartedAt).end();
        response.writeHead(result.status, {
          "content-type": "application/json",
          "x-correlation-id": result.correlation as string,
        });
        response.end(result.body);
        return;
      }

      if (path === ACCOUNT_SAVES || path === ACCOUNT) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        const requestStartedAt = Date.now();
        // Neither route reads a body, so none is waited for; drained so the socket can be reused.
        message.resume();
        const result = await handleAccount(
          contract,
          stores.forAccount(owner),
          message.method ?? "",
          path,
          correlationFrom(inboundTraceParent),
        );
        tracing?.startRequestSpan("game-service.request", inboundTraceParent, result.correlation, requestStartedAt).end();
        if (result.status === 204) {
          response.writeHead(204, { "x-correlation-id": result.correlation as string });
          response.end();
          return;
        }
        response.writeHead(result.status, {
          "content-type": "application/json",
          "x-correlation-id": result.correlation as string,
        });
        response.end(result.body);
        return;
      }

      // The startup build over the same contract succeeded, so this cannot refuse; if it ever did,
      // the request is dropped rather than answered by a surface bound to no owner.
      const surfaces = surfacesFor(contract, stores, owner);
      if (!surfaces.ok) throw new Error("per-request surface build failed", { cause: surfaces.error });
      const { http: surface, mcp } = surfaces.value;

      if (path === MCP_LIST_TOOLS || path === MCP_CALL_TOOL) {
        const inbound = message.headers["traceparent"];
        const inboundTraceParent = typeof inbound === "string" ? inbound : null;
        // Captured before the body is even read, so the exported span's start time reflects when
        // the request actually began rather than when the span object happened to be constructed.
        const requestStartedAt = Date.now();
        const result = await handleMcp(contract, mcp, {
          path,
          method: message.method ?? "POST",
          body: await readRequestBody(message),
          inboundTraceParent,
          // For a refusal this transport raises itself (bad method, unknown path, unparsable
          // body), before a row lookup is reached for `callTool` to derive its own.
          correlation: correlationFrom(inboundTraceParent),
        });
        // `result.correlation` is whichever of the two actually answered — reached here rather
        // than precomputed, because `correlationFrom` mints a fresh random value on every call
        // when the header is absent or malformed, and two separate calls over the same invalid
        // header would not agree with each other the way two parses of a well-formed one do.
        tracing?.startRequestSpan("game-service.mcp", inboundTraceParent, result.correlation, requestStartedAt).end();
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-correlation-id": result.correlation as string,
        };
        if (result.retryAfterSeconds !== undefined) headers["retry-after"] = String(result.retryAfterSeconds);
        response.writeHead(result.status, headers);
        response.end(result.body);
        return;
      }

      const headers = new Map<string, string>();
      for (const [name, value] of Object.entries(message.headers)) {
        if (typeof value === "string") headers.set(name.toLowerCase(), value);
      }

      // Captured before the body is even read, so the exported span's start time reflects when
      // the request actually began rather than when the span object happened to be constructed.
      const requestStartedAt = Date.now();
      const request: WireRequest = {
        method: message.method ?? "POST",
        path,
        headers,
        body: await readRequestBody(message),
      };

      const inboundTraceParent = headers.get("traceparent") ?? null;
      const wire = await surface.handle(request);
      // `wire.headers` carries whatever `HttpSurface.handle` actually derived from the same
      // header, read here rather than precomputed — `correlationFrom` mints a fresh random value
      // on every call when the header is absent or malformed, and two separate calls over the
      // same invalid header would not agree with each other the way two parses of a well-formed
      // one do.
      const correlation = (wire.headers.get("x-correlation-id") ?? correlationFrom(inboundTraceParent)) as CorrelationId;
      tracing?.startRequestSpan("game-service.request", inboundTraceParent, correlation, requestStartedAt).end();
      response.writeHead(wire.status, Object.fromEntries(wire.headers));
      // The bytes the encoder produced reach the socket unaltered — nothing between the encoder
      // and here re-encodes (invariant 33).
      response.end(Buffer.from(wire.body));
    })().catch(() => {
      // A stream error (client abort, reset connection) or an oversized body reaches here with no
      // response started yet. There is nothing left to negotiate on a broken connection, and the
      // one thing this must not do is become an unhandled rejection that takes the process with it.
      response.destroy();
    });
  });
}

export async function startWorkload(
  configuration: WorkloadConfiguration,
): Promise<Outcome<WorkloadProcess, StartupError>> {
  if (
    !Number.isInteger(configuration.listen.port) ||
    configuration.listen.port < 0 ||
    configuration.listen.port > 65535
  ) {
    return err({ code: "ConfigurationInvalid", setting: "listen.port" });
  }
  // No verification key, no service: there is no configuration under which the verifier is off
  // (invariant 110).
  if (configuration.handoff.keys.size === 0) {
    return err({ code: "ConfigurationInvalid", setting: "handoff.keys" });
  }
  const authoring = configuration.authoringHandoff;
  if (authoring !== undefined && (authoring.keys.size === 0 || sharedTrust(configuration.handoff, authoring) !== undefined)) {
    return err({ code: "ConfigurationInvalid", setting: "authoringHandoff" });
  }

  const contract = readContract();
  if (!contract.ok) return contract;

  const composed = await compose(configuration, contract.value);
  if (!composed.ok) {
    return err({ code: "Composition", cause: composed.error });
  }

  const probes = createProbeSurface(() => composed.value.readiness());
  // Built once here only so a contract the surfaces cannot route is refused before bind; requests
  // never reach these. `serve` takes the provider itself and resolves `forRequest(owner)` per
  // request after the handoff gate, so the store a request writes through is the one composed for
  // its verified owner. For the in-memory configuration that is the same long-lived layer per owner
  // (S4.2). For the durable configuration it means a store composed while unreachable at startup
  // stops being permanent: once the background reconnect in `compose.ts` succeeds, the very next
  // request reaches the connected store rather than the `unavailablePersistence()`/
  // `unavailableProfiles()` stubs baked in at boot.
  const built = surfacesFor(contract.value, composed.value.stores, SURFACE_CHECK_OWNER);
  if (!built.ok) {
    return err({ code: "SurfaceBuild", cause: built.error });
  }
  probes.markSurfacesBuilt();

  // `otlpEndpoint` null or blank means no exporter is constructed and no outbound connection is
  // attempted — not a disabled exporter, and not a default endpoint (invariant 32).
  let tracing: Tracing | null = null;
  if (configuration.otlpEndpoint !== null && configuration.otlpEndpoint.trim().length > 0) {
    try {
      tracing = createTracing(configuration.otlpEndpoint);
    } catch {
      // `OTLPTraceExporter`'s own constructor validates the URL and throws synchronously on
      // anything it cannot parse — this is a configuration error, not a startup crash, so it goes
      // through the same `Outcome` channel every other misconfiguration here does.
      return err({ code: "ConfigurationInvalid", setting: "otlpEndpoint" });
    }
  }

  const host = configuration.listen.host.trim().length > 0 ? configuration.listen.host : LOOPBACK;
  const server = serve(contract.value, composed.value.stores, probes.surface, tracing, configuration.handoff, composed.value.catalogue, authoring, createCheckClient(configuration.checkUrl));

  const bound = await new Promise<ListenEndpoint | null>((resolve) => {
    server.once("error", () => resolve(null));
    server.listen(configuration.listen.port, host, () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? { host, port: address.port } : null);
    });
  });

  if (!bound) {
    return err({ code: "ListenerBindFailed", endpoint: configuration.listen });
  }
  probes.markListening();

  return ok({
    listening: bound,
    probes: probes.surface,
    async shutdown(): Promise<Outcome<void, ShutdownError>> {
      // The replay profile's dump is written here, before the listener stops accepting
      // (invariant 14). The default profile carries no dump path, so nothing is written and
      // there is nowhere for it to write to.
      let written: Outcome<void, CompositionError> = ok(undefined);
      if (configuration.determinism.kind === "replay") {
        written = await writeDeterminismDump(composed.value, configuration.determinism);
      }

      await new Promise<void>((resolve) => server.close(() => resolve()));

      // Stops the sweep timer (and any in-flight reconnect retry) and closes the pool — after the
      // dump above has already read whatever the store held, and after the listener has stopped
      // accepting, so no request in flight is cut off by the store disappearing under it.
      await composed.value.close();

      // Flushed after the listener stops accepting, so a request handled just before shutdown is
      // not silently dropped from the collector's view.
      await tracing?.shutdown();

      if (!written.ok) {
        return err({ code: "DumpWriteFailed", cause: written.error });
      }
      return ok(undefined);
    },
  });
}
