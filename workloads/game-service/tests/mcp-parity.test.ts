/**
 * Platform#480 — the hosted `start_game` / `create-session` accepts what the engine's own local MCP
 * server accepts, and nothing else.
 *
 * Engine 0.19.0 closes `start_game` to `{ campaignId, seed?, profileId? }` (`mcp/tools.json`), and
 * ServiceContract 0.15.0 narrows `kindProfileData` beside `audience` so the hosted request schema
 * matches (ServiceContract #27, whose own parity corpus holds the two schemas to one verdict). What
 * that corpus cannot see is this workload: that the narrowed schema is the one both transports
 * validate against, that a refused start reaches neither the store nor the start gate, that an
 * accepted one is still bound to `createSession` as the single object it is, and that the refusal
 * is the same envelope every other malformed request gets.
 *
 * Every case runs through the real `createDispatcher`, over ports `compose()` built, both without
 * the start gate (the G1–G3 path: `createSession` on the request's store) and with it (G4: the
 * gate composed for the owner). The store and the gate are wrapped only to record what reached
 * them; each call is forwarded unchanged.
 */
import { loadPublishedContract } from "@subzerodev/service-contract";
import type { McpToolName } from "@subzerodev/service-contract";
import type { SessionStore } from "@the-running-dev/game-engine";
import { describe, expect, it } from "vitest";

import { compose } from "../src/compose.js";
import { createDispatcher } from "../src/dispatch.js";
import { buildHttpSurface } from "../src/http-surface.js";
import { buildMcpSurface } from "../src/mcp-surface.js";
import type {
  HttpSurface,
  JsonValue,
  McpSurface,
  McpToolOutcome,
  StartOutcome,
  WireResponse,
  WorkloadConfiguration,
} from "../src/types.js";
import { bodyJson, bodyText, post } from "./support/harness.js";
import { TEST_CATALOGUE, TEST_HANDOFF, TEST_OWNER } from "./support/handoff.js";
import { CAMPAIGN_ID } from "./support/real-workload.js";

const contract = loadPublishedContract();

const CONFIGURATION: WorkloadConfiguration = {
  listen: { host: "127.0.0.1", port: 0 },
  determinism: { kind: "default" },
  otlpEndpoint: null,
  handoff: TEST_HANDOFF,
  catalogue: TEST_CATALOGUE,
  storage: { kind: "in-memory" },
};

const GATES = ["without the start gate", "with the start gate"] as const;
type Gate = (typeof GATES)[number];

interface Rig {
  readonly http: HttpSurface;
  readonly mcp: McpSurface;
  /** Every `createSession` the dispatcher made on the request's store, with its arguments. */
  readonly storeCalls: unknown[][];
  /** Every config the dispatcher handed the start gate. */
  readonly startCalls: JsonValue[];
}

/** Both surfaces over one dispatcher, as `surfacesFor` in `lifecycle.ts` builds them. */
async function rig(gate: Gate): Promise<Rig> {
  const composed = await compose(CONFIGURATION, contract);
  if (!composed.ok) throw new Error(`compose() failed: ${JSON.stringify(composed.error)}`);
  const ports = composed.value.stores.forRequest(TEST_OWNER);

  const storeCalls: unknown[][] = [];
  const store = new Proxy(ports.store, {
    get(target, property, receiver) {
      const held = Reflect.get(target, property, receiver) as unknown;
      if (property !== "createSession" || typeof held !== "function") return held;
      return (...args: unknown[]) => {
        storeCalls.push(args);
        return (held as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as SessionStore;

  const startCalls: JsonValue[] = [];
  const realStart = ports.start;
  if (realStart === undefined) throw new Error("compose() composed no start gate for the owner");
  const start =
    gate === "with the start gate"
      ? (config: JsonValue, idempotencyKey?: string): Promise<StartOutcome> => {
          startCalls.push(config);
          return realStart(config, idempotencyKey);
        }
      : undefined;

  const dispatcher = createDispatcher(contract, store, ports.lifecycle, start);
  const http = buildHttpSurface(contract, dispatcher);
  const mcp = buildMcpSurface(contract, dispatcher);
  if (!http.ok || !mcp.ok) throw new Error("a surface failed to build over the published contract");
  return { http: http.value, mcp: mcp.value, storeCalls, startCalls };
}

const TRACE_PARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

function createSession(surface: HttpSurface, body: JsonValue): Promise<WireResponse> {
  return post(surface, "/v1/create-session", body, new Map([["traceparent", TRACE_PARENT]]));
}

function startGame(surface: McpSurface, args: JsonValue): Promise<McpToolOutcome> {
  return surface.callTool("start_game" as McpToolName, args, TRACE_PARENT);
}

/** What the wire answers for a request every contract version has refused — `campaignId` missing —
 *  so "the envelope is unchanged" is a comparison against the existing refusal, not a second
 *  statement of its shape. */
async function baselineRefusal(gate: Gate): Promise<{ http: WireResponse; mcp: McpToolOutcome }> {
  const { http, mcp } = await rig(gate);
  return { http: await createSession(http, {}), mcp: await startGame(mcp, {}) };
}

const REFUSED = [
  { name: "audience", args: { campaignId: CAMPAIGN_ID, audience: "ai" } },
  { name: "kindProfileData", args: { campaignId: CAMPAIGN_ID, kindProfileData: { stamina: 3 } } },
  { name: "an undeclared field", args: { campaignId: CAMPAIGN_ID, difficulty: "hard" } },
] as const;

describe.each(GATES)("start_game / create-session %s", (gate) => {
  describe.each(REFUSED)("refuses $name", ({ name, args }) => {
    it("over HTTP: 400 malformed_payload, the existing envelope, and nothing reaches the store or the gate", async () => {
      const { http, storeCalls, startCalls } = await rig(gate);
      const baseline = (await baselineRefusal(gate)).http;

      const response = await createSession(http, args);

      expect(response.status).toBe(400);
      expect(bodyJson(response)["code"]).toBe("malformed_payload");
      expect(response.status).toBe(baseline.status);
      expect([...response.headers.keys()].sort()).toEqual([...baseline.headers.keys()].sort());
      expect(Object.keys(bodyJson(response)).sort()).toEqual(Object.keys(bodyJson(baseline)).sort());
      expect(bodyJson(response)["correlation"]).toBe(response.headers.get("x-correlation-id"));
      expect(bodyText(response)).not.toContain(name === "an undeclared field" ? "difficulty" : name);

      expect(storeCalls).toEqual([]);
      expect(startCalls).toEqual([]);
    });

    it("over MCP: malformed_payload in the existing envelope, and nothing reaches the store or the gate", async () => {
      const { mcp, storeCalls, startCalls } = await rig(gate);
      const baseline = (await baselineRefusal(gate)).mcp;

      const outcome = await startGame(mcp, args);

      expect(outcome.kind).toBe("error");
      if (outcome.kind !== "error" || baseline.kind !== "error") return;
      expect(outcome.error.code).toBe("malformed_payload");
      expect(Object.keys(outcome).sort()).toEqual(Object.keys(baseline).sort());
      expect(Object.keys(outcome.error).sort()).toEqual(Object.keys(baseline.error).sort());

      expect(storeCalls).toEqual([]);
      expect(startCalls).toEqual([]);
    });
  });

  describe("binds an accepted start to createSession as one object", () => {
    const accepted = { campaignId: CAMPAIGN_ID, seed: "parity-seed" };

    /** Without the gate the dispatcher calls the store's `createSession` with the validated body as
     *  its only argument; with it, the gate receives that same body and the request's store is not
     *  called at all — the gate composes its own layer over the persistence it holds. */
    function expectBound(rigged: Rig): void {
      if (gate === "with the start gate") {
        expect(rigged.startCalls).toEqual([accepted]);
        expect(rigged.storeCalls).toEqual([]);
      } else {
        expect(rigged.storeCalls).toEqual([[accepted]]);
        expect(rigged.startCalls).toEqual([]);
      }
    }

    it("over HTTP", async () => {
      const rigged = await rig(gate);
      const response = await createSession(rigged.http, accepted);

      expect(response.status).toBe(200);
      expect(typeof bodyJson(response)["sessionId"]).toBe("string");
      expectBound(rigged);
    });

    it("over MCP", async () => {
      const rigged = await rig(gate);
      const outcome = await startGame(rigged.mcp, accepted);

      expect(outcome.kind).toBe("result");
      if (outcome.kind !== "result") return;
      expect(typeof (JSON.parse(outcome.value) as { sessionId?: unknown }).sessionId).toBe("string");
      expectBound(rigged);
    });
  });
});
