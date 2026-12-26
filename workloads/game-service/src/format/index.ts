/**
 * How to write a pack of one kind (`design/ai-authoring/10-design.md`, "The member's own AI
 * client"): the campaign schema, one example and writing notes. It lives here because the engine
 * that will check the pack does, so the two cannot drift apart.
 */
import { readFileSync } from "node:fs";

import { campaignArm, campaignDefinitions } from "./schema.js";

const KINDS = ["story-graph", "simulation", "world-graph"] as const;
type Kind = (typeof KINDS)[number];

const COMMON = [
  "A pack is { kindId, campaigns, strings } and nothing else. The service sets the pack's id and version.",
  "Every new campaign id comes from the new-ids tool. Keep the ids of campaigns the pack already has.",
  "Every campaign has the pack's kindId.",
  "Every *Key field names an entry of strings, and strings holds the text a player reads.",
];

const NOTES: Readonly<Record<Kind, readonly string[]>> = {
  "story-graph": [
    "Every ending must be reachable. Keep variables and branches few: a search that cannot decide fails the check.",
  ],
  simulation: ["The game must start, not be over at the start, and accept moves."],
  "world-graph": ["The game must start, not be over at the start, and accept moves. It is what players call a world map."],
};

export interface PackFormat {
  readonly kindId: Kind;
  readonly notes: readonly string[];
  readonly example: Readonly<Record<string, unknown>>;
  /** The schema of one entry of `campaigns`. */
  readonly campaignSchema: Readonly<Record<string, unknown>>;
}

/** The definitions `from` reaches, so one kind's answer does not carry the others'. */
function reached(from: unknown): Record<string, unknown> {
  const all = campaignDefinitions();
  const found: Record<string, unknown> = {};
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    const ref = (node as { $ref?: unknown }).$ref;
    if (typeof ref === "string") {
      const name = decodeURIComponent(ref.slice(ref.lastIndexOf("/") + 1));
      if (!(name in found) && name in all) {
        found[name] = all[name];
        walk(all[name]);
      }
    }
    Object.values(node).forEach(walk);
  };
  walk(from);
  return found;
}

const cache = new Map<Kind, PackFormat>();

export function packFormat(kindId: string): PackFormat | undefined {
  const kind = KINDS.find((one) => one === kindId);
  const arm = kind === undefined ? undefined : campaignArm(kind);
  if (kind === undefined || arm === undefined) return undefined;
  let format = cache.get(kind);
  if (format === undefined) {
    const campaign = arm.properties.campaign;
    format = {
      kindId: kind,
      notes: [...COMMON, ...NOTES[kind]],
      example: JSON.parse(readFileSync(new URL(`./${kind}.example.json`, import.meta.url), "utf8")) as Record<string, unknown>,
      campaignSchema: { ...campaign, definitions: reached(campaign) },
    };
    cache.set(kind, format);
  }
  return format;
}
