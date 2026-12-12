/**
 * G4 pack fixtures in the wire form `POST /account/packs` reads (`design/g4/90-decisions.md`, "The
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

// ------------------------------------------------------------------------------------ S6: attachments

/** The story-graph host every S6 attachment lands on. The world-graph kind composes nothing
 *  (`compose_unsupported`), so an attachment needs a host of a kind that does. */
export const STORY_HOST = "story-host";

function storyCampaign(
  id: string,
  version: string,
  options: { readonly module?: boolean; readonly endingId?: string } = {},
): { readonly campaign: Record<string, unknown>; readonly strings: Record<string, string> } {
  const key = (suffix: string): string => `${id}.${suffix}`;
  const endingId = options.endingId ?? "done";
  const content: Record<string, unknown> = {
    descriptionKey: key("description"),
    variables: {},
    nodes: {
      start: { id: "start", kind: "choice", textKey: key("start"), choices: [{ id: "leave", labelKey: key("leave"), goto: "end" }] },
      end: { id: "end", kind: "ending", textKey: key("end"), endingId, outcome: "neutral" },
    },
    startNodeId: "start",
    achievements: [],
    ...(options.module ? { module: { inputs: [], outputs: [] } } : {}),
  };
  return {
    campaign: { id, kindId: "story-graph", version, titleKey: key("title"), content },
    strings: {
      [key("title")]: `${id} title`,
      [key("description")]: `${id} description`,
      [key("start")]: `${id} opening`,
      [key("leave")]: `${id} leave`,
      [key("end")]: `${id} ending`,
    },
  };
}

/** A pack providing the story-graph host campaign. */
export function storyHostPack(options: { readonly id?: string; readonly version?: string; readonly dependsOn?: PackBody["dependsOn"] } = {}): PackBody {
  const host = storyCampaign(STORY_HOST, "1.0.0");
  return {
    id: options.id ?? "story-host-pack",
    version: options.version ?? "1.0.0",
    kindId: "story-graph",
    dependsOn: options.dependsOn ?? [],
    campaigns: [host.campaign],
    strings: host.strings,
  };
}

/** A pack attaching one choice, `choiceId`, to the host's opening node; the choice enters a module
 *  campaign the pack carries itself. */
export function attachmentPack(options: {
  readonly id: string;
  readonly version?: string;
  readonly choiceId: string;
  readonly hostCampaignId?: string;
  readonly hostNodeId?: string;
  readonly hostExitNodeId?: string;
  readonly dependsOn?: PackBody["dependsOn"];
}): PackAttachmentBody {
  const moduleId = `${options.id}-module`;
  const module = storyCampaign(moduleId, "1.0.0", { module: true });
  const label = `${options.id}.choice`;
  return {
    id: options.id,
    version: options.version ?? "1.0.0",
    kindId: "story-graph",
    dependsOn: options.dependsOn ?? [],
    campaigns: [module.campaign],
    strings: { ...module.strings, [label]: `${options.choiceId} label` },
    attachments: [
      {
        kindId: "story-graph",
        hostCampaignId: options.hostCampaignId ?? STORY_HOST,
        include: { alias: options.choiceId, ref: { id: moduleId, version: "1.0.0" }, binding: { exits: { done: options.hostExitNodeId ?? "end" } } },
        payload: { hostNodeId: options.hostNodeId ?? "start", choice: { id: options.choiceId, labelKey: label } },
      },
    ],
  };
}

export interface PackAttachmentBody extends PackBody {
  readonly attachments: readonly Record<string, unknown>[];
}

/** A pack carrying a module campaign and nothing else: what another pack's `dependsOn` names. */
export function libraryPack(options: { readonly id: string; readonly version?: string; readonly campaignId?: string }): PackBody {
  const library = storyCampaign(options.campaignId ?? `${options.id}-campaign`, "1.0.0", { module: true });
  return {
    id: options.id,
    version: options.version ?? "1.0.0",
    kindId: "story-graph",
    dependsOn: [],
    campaigns: [library.campaign],
    strings: library.strings,
  };
}
