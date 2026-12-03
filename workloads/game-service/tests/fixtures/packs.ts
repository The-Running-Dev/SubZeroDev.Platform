/**
 * G4 pack fixtures in the wire form `POST /account/packs` reads (`design/90-decisions.md`, "The
 * pack's wire form"): `{ id, version, kindId, dependsOn, campaigns: PortableCampaignBody[], strings }`.
 * Every one is derived from the built-in world-graph campaign through the engine's own `toPortable`,
 * so a fixture is valid content exactly when the engine says so.
 */
import { buildWorldGraphMvpCampaign } from "@the-running-dev/game-engine";
import { toPortable } from "@the-running-dev/game-engine/authoring";

const CATALOG = { title: "Fixture", description: "A test pack", duration: "short", contentNotice: "", featured: false };

function portable(): ReturnType<typeof toPortable> {
  const built = buildWorldGraphMvpCampaign();
  if (!built.ok || built.value === undefined) throw new Error("built-in campaign did not build");
  return toPortable(built.value, CATALOG);
}

export const BUILT_IN_CAMPAIGN = "world-graph-mvp";
/** The built-in's starting cash, as its opening scene prints it. */
export const BUILT_IN_CASH = "cash 20.00";
const OVERRIDE_CASH_CENTS = 7700;
/** An override's starting cash, as its opening scene prints it. */
export const OVERRIDE_CASH = "cash 77.00";

export interface PackBody {
  readonly id: string;
  readonly version: string;
  readonly kindId: string;
  readonly dependsOn: readonly { readonly id: string; readonly version: string }[];
  readonly campaigns: readonly Record<string, unknown>[];
  readonly strings: Readonly<Record<string, string>>;
}

/** A pack overriding the built-in campaign at `campaignVersion`, with its title string replaced so
 *  a start can tell which version it played. */
export function overridePack(
  options: {
    readonly id?: string;
    readonly version?: string;
    readonly campaignVersion?: string;
    readonly title?: string;
    readonly startingCashCents?: number;
  } = {},
): PackBody {
  const p = portable();
  // The starting cash is what a start's scene shows ("cash 77.00"), so it names the version played.
  const content = JSON.parse(
    JSON.stringify(p.campaign).replace('"startingCashCents":2000', `"startingCashCents":${options.startingCashCents ?? OVERRIDE_CASH_CENTS}`),
  ) as Record<string, unknown>;
  const body: Record<string, unknown> = { ...content, version: options.campaignVersion ?? "1.1.0" };
  const titleKey = (p.campaign as unknown as { readonly titleKey: string }).titleKey;
  return {
    id: options.id ?? "override-pack",
    version: options.version ?? "1.0.0",
    kindId: body["kindId"] as string,
    dependsOn: [],
    campaigns: [body],
    strings: { ...(p.strings as Record<string, string>), [titleKey]: options.title ?? "Overridden title" },
  };
}

/** The same pack with every string removed: structurally a pack, refused by engine validation. */
export function invalidPack(id = "invalid-pack"): PackBody {
  return { ...overridePack({ id }), strings: {} };
}

/** A pack carrying a campaign the built-in does not: the world-graph content under a new id. */
export function newCampaignPack(
  options: { readonly id?: string; readonly version?: string; readonly campaignId?: string } = {},
): PackBody {
  const base = overridePack({ id: options.id ?? "new-campaign-pack", version: options.version ?? "1.0.0", campaignVersion: "1.0.0" });
  const campaign = { ...base.campaigns[0], id: options.campaignId ?? "member-campaign" };
  return { ...base, campaigns: [campaign] };
}
