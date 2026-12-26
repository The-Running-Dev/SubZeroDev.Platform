/**
 * AI authoring S2 (`design/ai-authoring/30-slices.md`): what a candidate pack must pass, and the
 * workers that keep that work bounded and away from play (scenario A12's check half).
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { createCheckPool, DEFAULT_CHECK_LIMITS } from "../src/check/pool.js";
import type { CheckOutcome } from "../src/check/pool.js";
import { checkPack } from "../src/check/run.js";
import type { CheckCode } from "../src/check/run.js";
import { createCheckServer } from "../src/check/server.js";
import { overridePack, storyHostPack } from "./fixtures/packs.js";
import { simulationCandidate } from "./fixtures/simulation-candidate.js";

const MOVES = 5;

type Pack = Record<string, unknown> & { campaigns: Record<string, unknown>[] };

/** A fixture pack with only the fields authoring writes. */
function candidate(of: unknown): Pack {
  const { dependsOn: _dependsOn, ...pack } = structuredClone(of) as Pack;
  return pack;
}

const story = (): Pack => candidate(storyHostPack());
const world = (): Pack => candidate(overridePack({ id: "world-candidate" }));

const codes = (pack: unknown): CheckCode[] => checkPack(pack, MOVES).findings.map((finding) => finding.code);

const content = (pack: Pack): any => pack.campaigns[0]!["content"];

describe("what passes", () => {
  it("a story whose endings are reachable, and a world that accepts moves", () => {
    expect(checkPack(story(), MOVES)).toStrictEqual({ passed: true, findings: [] });
    expect(checkPack(world(), MOVES)).toStrictEqual({ passed: true, findings: [] });
  });

  it("a simulation that starts and accepts moves", () => {
    expect(checkPack(simulationCandidate(), 20)).toStrictEqual({ passed: true, findings: [] });
  });
});

describe("what fails", () => {
  it.each(["dependsOn", "attachments", "experimentGate"])("a pack with %s", (field) => {
    expect(codes({ ...story(), [field]: [] })).toStrictEqual(["unsupported_field"]);
  });

  it("a pack with no campaign, or that is no pack", () => {
    expect(codes({ ...story(), campaigns: [] })).toStrictEqual(["pack_malformed"]);
    expect(codes("a pack")).toStrictEqual(["pack_malformed"]);
  });

  it("content outside the schema that the engine's validator accepts", () => {
    const pack = world();
    content(pack).objectives[0].metric = { kind: "no_such_metric" };
    expect(codes(pack)).toStrictEqual(["schema_invalid"]);
  });

  it("content the engine's validator refuses", () => {
    expect(codes({ ...story(), strings: {} })).toContain("engine_invalid");
  });

  it("a story with an ending nothing reaches", () => {
    const pack = story();
    content(pack).nodes.orphan = { id: "orphan", kind: "ending", textKey: content(pack).nodes.end.textKey, endingId: "never", outcome: "neutral" };
    expect(checkPack(pack, MOVES).findings).toContainEqual({ code: "ending_unreachable", campaignId: "story-host", detail: "never" });
  });

  it("a simulation the engine's validator accepts that cannot start", () => {
    const pack = simulationCandidate();
    content(pack).backgrounds = [];
    content(pack).scenarios[0].startingBackgroundIds = [];
    expect(codes(pack)).toStrictEqual(["start_failed"]);
  });

  it("a world that is over before its first move", () => {
    const pack = world();
    content(pack).scenarios[0].startingCashCents = -100_000;
    expect(codes(pack)).toStrictEqual(["game_over_at_start"]);
  });
});

describe("the pool bounds the work", () => {
  const pool = (overrides: Partial<typeof DEFAULT_CHECK_LIMITS> = {}) =>
    createCheckPool({ ...DEFAULT_CHECK_LIMITS, trialMoves: MOVES, ...overrides });

  it("answers a report from a worker process", async () => {
    expect(await pool().check("a", story())).toStrictEqual({ kind: "report", report: { passed: true, findings: [] } });
  });

  it("refuses a check that runs out of time", async () => {
    expect(await pool({ timeLimitMs: 1 }).check("a", story())).toStrictEqual({ kind: "refused", reason: "time_limit" });
  });

  it("refuses a check whose worker runs out of memory", async () => {
    expect(await pool({ memoryLimitMb: 8 }).check("a", story())).toStrictEqual({ kind: "refused", reason: "worker_failed" });
  });

  it("admits one per member, queues to its length, then answers busy", async () => {
    const one = pool({ workers: 1, queueLength: 1 });
    const first = one.check("a", story());
    const again = one.check("a", story());
    const queued = one.check("b", story());
    const over = one.check("c", story());
    expect(await again).toStrictEqual({ kind: "busy" });
    expect(await over).toStrictEqual({ kind: "busy" });
    expect((await first).kind).toBe("report");
    expect((await queued).kind).toBe("report");
  });

  it("answers busy after the longest queue wait", async () => {
    const one = pool({ queueWaitMs: 1 });
    const first = one.check("a", story());
    expect(await one.check("b", story())).toStrictEqual({ kind: "busy" });
    expect((await first).kind).toBe("report");
  });

  it("a caller that gives up leaves the queue and frees its worker", async () => {
    const one = pool();
    const running = new AbortController();
    const queued = new AbortController();
    const first = one.check("a", story(), running.signal);
    const second = one.check("b", story(), queued.signal);
    queued.abort();
    running.abort();
    expect(await second).toStrictEqual({ kind: "cancelled" } satisfies CheckOutcome);
    expect(await first).toStrictEqual({ kind: "cancelled" } satisfies CheckOutcome);
    expect((await one.check("a", story())).kind).toBe("report");
  });
});

describe("POST /check", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
    server = undefined;
  });

  async function start(): Promise<string> {
    server = createCheckServer(createCheckPool({ ...DEFAULT_CHECK_LIMITS, trialMoves: MOVES }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/check`;
  }

  const post = async (url: string, body: string) => {
    const response = await fetch(url, { method: "POST", body });
    return { status: response.status, body: (await response.json()) as unknown };
  };

  it("answers the report, and refuses what it cannot read or hold", async () => {
    const url = await start();
    expect(await post(url, JSON.stringify({ admissionKey: "a", pack: world() }))).toStrictEqual({
      status: 200,
      body: { passed: true, findings: [] },
    });
    expect(await post(url, "not json")).toStrictEqual({ status: 400, body: { code: "request_malformed" } });
    expect(await post(url, JSON.stringify({ pack: world() }))).toStrictEqual({ status: 400, body: { code: "request_malformed" } });
    expect(await post(url, "x".repeat(2_000_000))).toStrictEqual({ status: 413, body: { code: "pack_too_large" } });
  });
});
