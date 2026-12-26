/** The engine's campaign schema, one arm per campaign kind. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export interface CampaignArm {
  readonly properties: { readonly campaign: { readonly $ref: string } };
}

interface CampaignSchema {
  readonly anyOf: readonly CampaignArm[];
  readonly definitions: Readonly<Record<string, unknown>>;
}

let document: CampaignSchema | undefined;

function schema(): CampaignSchema {
  if (document === undefined) {
    const entry = createRequire(import.meta.url).resolve("@the-running-dev/game-engine/mcp/tools.json");
    const file = join(dirname(entry), "..", "schemas", "content-contract", "v2", "campaign.json");
    document = JSON.parse(readFileSync(file, "utf8")) as CampaignSchema;
  }
  return document;
}

export function campaignArm(kindId: string): CampaignArm | undefined {
  const prefix = `#/definitions/${kindId.replaceAll("-", "_")}__`;
  return schema().anyOf.find((one) => one.properties.campaign.$ref.startsWith(prefix));
}

export const campaignDefinitions = (): CampaignSchema["definitions"] => schema().definitions;
