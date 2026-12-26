/**
 * The playability check (`design/ai-authoring/10-design.md`, "The checks, in order"): pack shape,
 * the engine's campaign schema, the engine's validator, then proof the campaign plays. Pure apart
 * from reading the schema once. It runs a search that can use gigabytes, so only a check worker
 * calls it (`pool.ts`), never a process that serves play.
 */
import { buildValidatedPackRegistry, createEngine, fromPortable, simulationKind, storyGraphKind, worldGraphKind } from "@the-running-dev/game-engine";
import type { BuiltCampaign, ContentRegistry, KindRegistry, PortableCampaign } from "@the-running-dev/game-engine";
import { checkCampaignReachability } from "@the-running-dev/game-engine/authoring";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { decodePack } from "../catalogue.js";

export type CheckCode =
  | "pack_malformed"
  | "unsupported_field"
  | "schema_invalid"
  | "engine_invalid"
  | "ending_unreachable"
  | "ending_undecided"
  | "game_over_at_start"
  | "start_failed"
  | "move_failed"
  | "no_move_accepted";

export interface Finding {
  readonly code: CheckCode;
  readonly campaignId?: string;
  readonly detail?: string;
}

export interface CheckReport {
  readonly passed: boolean;
  readonly findings: readonly Finding[];
}

const PACK_FIELDS: ReadonlySet<string> = new Set(["id", "version", "kindId", "campaigns", "strings"]);
const PLACEHOLDER_CATALOG = { title: "", description: "", duration: "", contentNotice: "", featured: false };
/** One seed, so the same candidate always gets the same verdict. */
const TRIAL_SEED = "authoring-check";
const MAX_FINDINGS = 50;

const kinds = {
  [storyGraphKind.id]: storyGraphKind,
  [simulationKind.id]: simulationKind,
  [worldGraphKind.id]: worldGraphKind,
} as KindRegistry;

interface CampaignSchema {
  readonly anyOf: ReadonlyArray<{ readonly properties: { readonly campaign: { readonly $ref: string } } }>;
  readonly definitions: object;
}

const validators = new Map<string, ValidateFunction | undefined>();
let document: CampaignSchema | undefined;

/** The validator for one kind's arm of the engine's campaign schema, so a refusal names what is
 *  wrong in that kind's terms rather than how it differs from another's. */
function campaignSchema(kindId: string): ValidateFunction | undefined {
  if (validators.has(kindId)) return validators.get(kindId);
  if (document === undefined) {
    const entry = createRequire(import.meta.url).resolve("@the-running-dev/game-engine/mcp/tools.json");
    const file = join(dirname(entry), "..", "schemas", "content-contract", "v2", "campaign.json");
    document = JSON.parse(readFileSync(file, "utf8")) as CampaignSchema;
  }
  const prefix = `#/definitions/${kindId.replaceAll("-", "_")}__`;
  const arm = document.anyOf.find((one) => one.properties.campaign.$ref.startsWith(prefix));
  const compiled =
    arm === undefined
      ? undefined
      : new Ajv2020({ strict: false, allErrors: false, validateFormats: false }).compile({ ...arm, definitions: document.definitions });
  validators.set(kindId, compiled);
  return compiled;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function failed(findings: readonly Finding[]): CheckReport {
  return { passed: false, findings: findings.slice(0, MAX_FINDINGS) };
}

export function checkPack(body: unknown, trialMoves: number): CheckReport {
  if (!isRecord(body)) return failed([{ code: "pack_malformed" }]);
  const extra = Object.keys(body).filter((field) => !PACK_FIELDS.has(field));
  if (extra.length > 0) return failed(extra.map((field) => ({ code: "unsupported_field", detail: field })));
  const { campaigns, strings, kindId } = body;
  const decoded = decodePack({ ...body, dependsOn: [] });
  if (decoded === undefined || !Array.isArray(campaigns) || campaigns.length === 0) return failed([{ code: "pack_malformed" }]);

  const validate = campaignSchema(String(kindId));
  if (validate === undefined) return failed([{ code: "pack_malformed", detail: "unknown kindId" }]);
  const findings: Finding[] = [];
  for (const campaign of campaigns as Record<string, unknown>[]) {
    const campaignId = String(campaign["id"]);
    if (campaign["kindId"] !== kindId) findings.push({ code: "pack_malformed", campaignId, detail: "kindId differs from the pack's" });
    else if (!validate({ formatVersion: 2, catalog: PLACEHOLDER_CATALOG, campaign, strings })) {
      const first = validate.errors?.[0];
      findings.push({ code: "schema_invalid", campaignId, detail: `${first?.instancePath ?? ""} ${first?.message ?? ""}`.trim() });
    }
  }
  if (findings.length > 0) return failed(findings);

  let registry: ContentRegistry;
  try {
    const built = buildValidatedPackRegistry([decoded.pack], kinds);
    if (!built.ok || built.value === undefined) {
      return failed((built.errors ?? []).map((error) => ({ code: "engine_invalid", detail: `${error.code} ${error.path ?? ""}`.trim() })));
    }
    registry = built.value;
  } catch (thrown) {
    return failed([{ code: "engine_invalid", detail: message(thrown) }]);
  }

  for (const campaign of campaigns as Record<string, unknown>[]) {
    const campaignId = String(campaign["id"]);
    if (kindId === storyGraphKind.id) {
      const portable = { formatVersion: 2, catalog: PLACEHOLDER_CATALOG, campaign, strings } as unknown as PortableCampaign;
      findings.push(...endings(campaignId, fromPortable(portable).built));
    } else {
      findings.push(...trial(campaignId, registry, trialMoves));
    }
  }
  return findings.length > 0 ? failed(findings) : { passed: true, findings: [] };
}

const message = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown)).slice(0, 500);

/** Every ending must be proven reachable: a search that stops at its limit proves nothing, and that
 *  fails (owner ruling, 2026-12-26). */
function endings(campaignId: string, built: BuiltCampaign): Finding[] {
  try {
    return checkCampaignReachability(built)
      .endings.filter((ending) => ending.status !== "reachable")
      .map((ending) => ({
        code: ending.status === "unreachable" ? "ending_unreachable" : "ending_undecided",
        campaignId,
        detail: ending.endingId,
      }));
  } catch (thrown) {
    return [{ code: "engine_invalid", campaignId, detail: message(thrown) }];
  }
}

/** The moves a trial tries, first accepted wins. A simulation's week can be refused while its plan
 *  is empty, so planning a rest is the fallback; a world only needs time to pass. */
const TRIAL_MOVES: Readonly<Record<string, ReadonlyArray<readonly [string, Record<string, unknown>?]>>> = {
  [simulationKind.id]: [["end_week"], ["plan.add", { actionType: "rest" }]],
  [worldGraphKind.id]: [["advance_ticks", { ticks: 1 }]],
};

/** A game starts, has not already ended, and accepts `moves` moves. A game that ends by playing has
 *  played; a move that throws has not. */
function trial(campaignId: string, registry: ContentRegistry, moves: number): Finding[] {
  let stage: "start_failed" | "move_failed" = "start_failed";
  try {
    const engine = createEngine({ kinds, registry });
    const created = engine.createGame({ campaignId, seed: TRIAL_SEED });
    if (!created.ok || created.value === undefined) return [{ code: "start_failed", campaignId }];
    let state = created.value;
    if (state.status !== "active") return [{ code: "game_over_at_start", campaignId }];
    engine.scene(state);
    stage = "move_failed";
    const candidates = TRIAL_MOVES[state.kindId] ?? [];
    for (let accepted = 0; accepted < moves && state.status === "active"; accepted += 1) {
      let moved = false;
      for (const [actionId, params] of candidates) {
        const result = engine.submitAction(state, actionId, params as never);
        if (!result.ok || result.value === undefined) continue;
        state = result.value;
        engine.scene(state);
        moved = true;
        break;
      }
      if (!moved) return [{ code: "no_move_accepted", campaignId, detail: `after ${accepted} moves` }];
    }
    return [];
  } catch (thrown) {
    return [{ code: stage, campaignId, detail: message(thrown) }];
  }
}
