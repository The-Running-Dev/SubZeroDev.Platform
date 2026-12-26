/**
 * AI authoring S1 (`design/ai-authoring/30-slices.md`): which trust set signed decides what a request
 * may do. An `authoring` assertion reaches nothing — every route answers it as an unrouted path does
 * and changes nothing, the platform owner's owner key included — and the two trust sets may not
 * share a key, key id or issuer.
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AUTHORING_AUDIENCE_VARIABLE,
  AUTHORING_ISSUER_VARIABLE,
  AUTHORING_KEYS_DIRECTORY_VARIABLE,
  authoringSettingsFromEnv,
  verifyHandoff,
} from "../src/handoff.js";
import { startWorkload } from "../src/lifecycle.js";
import { IMPLICIT_TENANT_ID } from "../src/store.js";
import type { HandoffSettings, IncomingRequestLine, OwnerKey, WorkloadConfiguration, WorkloadProcess } from "../src/types.js";
import {
  ASSERTION_HEADER,
  assertionFor,
  claimsFor,
  signCompact,
  TEST_CATALOGUE,
  TEST_CATALOGUE_OWNER,
  TEST_HANDOFF,
  TEST_KEY,
  TEST_OWNER,
  TEST_PUBLIC_KEY,
} from "./support/handoff.js";
import type { TestSigningKey } from "./support/handoff.js";
import { contract } from "./support/harness.js";

const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const AUTHORING_KEY: TestSigningKey = { keyId: "authoring-key-1", privateKey: pair.privateKey };
const AUTHORING: HandoffSettings = {
  issuer: "https://authoring.test/handoff",
  audience: "game-service.authoring.test",
  keys: new Map([[AUTHORING_KEY.keyId, pair.publicKey]]),
  clockToleranceSeconds: 30,
  maxLifetimeSeconds: 60,
};

const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

function authoringAssertion(
  method: string,
  path: string,
  owner: OwnerKey = TEST_OWNER,
  overrides: Record<string, unknown> = {},
): string {
  const request: IncomingRequestLine = { method, pathAndQuery: path, assertion: undefined };
  return signCompact(
    AUTHORING_KEY,
    { alg: "ES256", kid: AUTHORING_KEY.keyId, typ: "szd-principal+jwt" },
    {
      ...claimsFor(owner, request, new Date(), { iss: AUTHORING.issuer, aud: AUTHORING.audience }),
      tid: IMPLICIT_TENANT_ID,
      ...overrides,
    },
  );
}

const configuration = (overrides: Partial<WorkloadConfiguration> = {}): WorkloadConfiguration => ({
  listen: { host: "127.0.0.1", port: 0 },
  determinism: { kind: "default" },
  otlpEndpoint: null,
  handoff: TEST_HANDOFF,
  authoringHandoff: AUTHORING,
  catalogue: TEST_CATALOGUE,
  storage: { kind: "in-memory" },
  ...overrides,
});

let workload: WorkloadProcess | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await workload?.shutdown();
  workload = undefined;
});

async function start(overrides: Partial<WorkloadConfiguration> = {}): Promise<string> {
  const started = await startWorkload(configuration(overrides));
  if (!started.ok) throw new Error(`startWorkload failed: ${JSON.stringify(started.error)}`);
  workload = started.value;
  return `http://127.0.0.1:${started.value.listening.port}`;
}

async function send(base: string, method: string, path: string, assertion: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", traceparent: TRACEPARENT, [ASSERTION_HEADER]: assertion },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, type: response.headers.get("content-type"), text: await response.text() };
}

const asMember = (base: string, method: string, path: string, body?: unknown, owner: OwnerKey = TEST_OWNER) =>
  send(base, method, path, assertionFor(method, path, owner), body);

const asAuthoring = (base: string, method: string, path: string, body?: unknown, owner: OwnerKey = TEST_OWNER) =>
  send(base, method, path, authoringAssertion(method, path, owner), body);

const PACK = {
  id: "authority-pack",
  version: "1.0.0",
  kindId: "story-graph",
  campaigns: [],
  strings: {},
};

/** Every route the service has: each game operation, both MCP paths, every member and owner route. */
const ROUTES: ReadonlyArray<readonly [method: string, path: string, body?: unknown]> = [
  ...contract.operations.map((row) => ["POST", `/v1/${row.httpPath as string}`, {}] as const),
  ["POST", "/mcp/list-tools", {}],
  ["POST", "/mcp/call-tool", { name: "list_campaigns", arguments: {} }],
  ["GET", "/account/packs"],
  ["POST", "/account/packs", PACK],
  ["PUT", "/account/packs/authority-pack/versions/1.0.1", PACK],
  ["PUT", "/account/packs/authority-pack/versions/1.0.0/deprecation", { deprecated: true }],
  ["PUT", "/account/packs/authority-pack/visibility", { visibility: { kind: "public" } }],
  ["PUT", "/account/packs/authority-pack/pin", { version: "1.0.0" }],
  ["DELETE", "/account/packs/authority-pack/pin"],
  ["POST", "/account/packs/authority-pack/reports", { text: "report" }],
  ["PUT", "/account/sharing-code"],
  ["GET", "/catalogue/packs"],
  ["GET", "/catalogue/campaigns"],
  ["GET", "/account/usage"],
  ["GET", "/account/saves"],
  ["DELETE", "/account"],
  ["GET", "/account/owner/packs"],
  ["POST", "/account/owner/packs/authority-pack/take-down"],
  ["PUT", "/account/owner/accounts/suspension", { issuer: "i", subject: "s", suspended: true }],
  ["PUT", "/account/owner/accounts/limits", { issuer: "i", subject: "s", packsLive: 0, sessionsPerMonth: 0 }],
  ["GET", "/account/owner/reports"],
];

/** The game operations `authoring` is listed for, each only on a campaign of the member's own
 *  (`authoring-revise.test.ts`); with an empty body they are refused by shape, not by the gate. */
const PLAY = ["create-session", "get-scene", "get-view", "get-strings", "preview-action", "submit-action", "resume-session"];

describe("an authoring assertion reaches no route that does not name it", () => {
  it.each([
    ["a member", TEST_OWNER],
    ["the platform owner", TEST_CATALOGUE_OWNER],
  ])("every route answers %s's authoring assertion as an unrouted path", async (_name, owner) => {
    const base = await start();
    const unrouted = await asMember(base, "POST", "/v1/no-such-operation", {});
    expect(unrouted.text).toContain("unknown_operation");

    for (const [method, path, body] of ROUTES.filter((route) => !PLAY.some((operation) => route[1] === `/v1/${operation}`))) {
      expect(await asAuthoring(base, method, path, body, owner), `${method} ${path}`).toStrictEqual(unrouted);
    }
  });

  it("changes nothing a member holds", async () => {
    const base = await start();
    const session = await asMember(base, "POST", "/v1/create-session", {
      campaignId: ((await firstCampaign(base)) as { campaignId: string }).campaignId,
    });
    expect(session.status, session.text).toBe(200);
    const sessionId = (JSON.parse(session.text) as { sessionId: string }).sessionId;
    const snapshot = async () => [
      (await asMember(base, "GET", "/account/packs")).text,
      (await asMember(base, "GET", "/account/usage")).text,
      (await asMember(base, "POST", "/v1/get-view", { sessionId })).text,
    ];
    const before = await snapshot();

    for (const [method, path, body] of ROUTES) await asAuthoring(base, method, path, body);

    expect(await snapshot()).toStrictEqual(before);
  });

  it("the same routes are routed for a member", async () => {
    const base = await start();
    const unrouted = await asMember(base, "POST", "/v1/no-such-operation", {});
    const usage = await asMember(base, "GET", "/account/usage");
    expect(usage.status).toBe(200);
    expect(usage.text).not.toBe(unrouted.text);
    expect((await asMember(base, "GET", "/account/owner/packs", undefined, TEST_CATALOGUE_OWNER)).status).toBe(200);
  });
});

async function firstCampaign(base: string): Promise<unknown> {
  const listed = await asMember(base, "POST", "/v1/list-campaigns", {});
  expect(listed.status, listed.text).toBe(200);
  const parsed = JSON.parse(listed.text) as { campaigns?: unknown[] } | unknown[];
  return (Array.isArray(parsed) ? parsed : parsed.campaigns)![0];
}

describe("the authority comes from the trust set that verified", () => {
  const request = (assertion: string): IncomingRequestLine => ({ method: "POST", pathAndQuery: "/v1/get-view", assertion });
  const verify = (assertion: string, authoring: HandoffSettings | undefined = AUTHORING) =>
    verifyHandoff(TEST_HANDOFF, request(assertion), new Date(), authoring);
  const minted = (overrides: Record<string, unknown>) => authoringAssertion("POST", "/v1/get-view", TEST_OWNER, overrides);

  it("names member and authoring by signer", () => {
    expect(verify(assertionFor("POST", "/v1/get-view"))).toStrictEqual({ ok: true, value: { owner: TEST_OWNER, authority: "member" } });
    expect(verify(minted({}))).toStrictEqual({ ok: true, value: { owner: TEST_OWNER, authority: "authoring" } });
  });

  it.each([
    ["no tenant", { tid: undefined }, "wrong_tenant"],
    ["another tenant", { tid: "another-tenant" }, "wrong_tenant"],
    ["the edge's issuer", { iss: TEST_HANDOFF.issuer }, "wrong_issuer"],
    ["the edge's audience", { aud: TEST_HANDOFF.audience }, "wrong_audience"],
  ])("refuses an authoring assertion with %s", (_name, overrides, error) => {
    expect(verify(minted(overrides))).toMatchObject({ ok: false, error });
  });

  it("refuses an authoring key id when no authoring set is configured", () => {
    expect(verifyHandoff(TEST_HANDOFF, request(minted({})), new Date())).toMatchObject({ ok: false, error: "unknown_key" });
  });

  it("an authority claim changes nothing", () => {
    const claimed = signCompact(
      TEST_KEY,
      { alg: "ES256", kid: TEST_KEY.keyId, typ: "szd-principal+jwt" },
      { ...claimsFor(TEST_OWNER, request(""), new Date()), authority: "authoring", tid: IMPLICIT_TENANT_ID },
    );
    expect(verify(claimed)).toMatchObject({ ok: true, value: { authority: "member" } });
  });
});

describe("the two trust sets are disjoint", () => {
  const overlapping: ReadonlyArray<readonly [string, Partial<HandoffSettings>]> = [
    ["issuer", { issuer: TEST_HANDOFF.issuer }],
    ["key id", { keys: new Map([[TEST_KEY.keyId, pair.publicKey]]) }],
    ["key", { keys: new Map([["renamed", TEST_PUBLIC_KEY]]) }],
  ];

  it.each(overlapping)("a shared %s refuses startup", async (_name, overrides) => {
    const started = await startWorkload(configuration({ authoringHandoff: { ...AUTHORING, ...overrides } }));
    expect(started).toStrictEqual({ ok: false, error: { code: "ConfigurationInvalid", setting: "authoringHandoff" } });
  });

  function environment(key: typeof pair.publicKey, keyId: string): Record<string, string> {
    const directory = mkdtempSync(join(tmpdir(), "game-service-authoring-"));
    writeFileSync(join(directory, `${keyId}.pem`), key.export({ type: "spki", format: "pem" }));
    return {
      [AUTHORING_KEYS_DIRECTORY_VARIABLE]: directory,
      [AUTHORING_ISSUER_VARIABLE]: AUTHORING.issuer,
      [AUTHORING_AUDIENCE_VARIABLE]: AUTHORING.audience,
    };
  }

  it("reads all three settings, or none", () => {
    expect(authoringSettingsFromEnv({}, TEST_HANDOFF)).toStrictEqual({ ok: true, value: undefined });
    const read = authoringSettingsFromEnv(environment(pair.publicKey, AUTHORING_KEY.keyId), TEST_HANDOFF);
    expect(read).toMatchObject({ ok: true, value: { issuer: AUTHORING.issuer, audience: AUTHORING.audience } });
    for (const missing of [AUTHORING_KEYS_DIRECTORY_VARIABLE, AUTHORING_ISSUER_VARIABLE, AUTHORING_AUDIENCE_VARIABLE]) {
      const env = environment(pair.publicKey, AUTHORING_KEY.keyId);
      delete env[missing];
      expect(authoringSettingsFromEnv(env, TEST_HANDOFF)).toStrictEqual({ ok: false, error: { setting: missing } });
    }
  });

  it("refuses the edge's key read from the environment", () => {
    expect(authoringSettingsFromEnv(environment(TEST_PUBLIC_KEY, "renamed"), TEST_HANDOFF)).toStrictEqual({
      ok: false,
      error: { setting: AUTHORING_KEYS_DIRECTORY_VARIABLE },
    });
  });
});
