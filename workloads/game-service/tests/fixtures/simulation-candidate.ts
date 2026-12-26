/** A smallest simulation campaign, built by the engine's own source builder: the engine ships no
 *  built-in one. */
import { buildCampaign } from "@the-running-dev/game-engine";
import { buildSimulationCampaign, toPortable } from "@the-running-dev/game-engine/authoring";

const text = (key: string) => ({ key, text: key });

export function simulationCandidate(): Record<string, unknown> & { campaigns: Record<string, unknown>[] } {
  const source = {
    description: text("sim.description"),
    jobs: [], courses: [], items: [], events: [], npcs: [], goals: [], opportunities: [],
    achievements: [], headlines: [], employers: [], traits: [], skills: [],
    projects: [], businesses: [],
    scenarios: [{
      id: "opening", name: text("sim.scenario"), description: text("sim.scenario.description"),
      startingBackgroundIds: ["local"], startingCashCents: 2000, startingHousingId: "room", startingLocationId: "town",
      startingInventory: [], goalIds: [], mode: "open_life", goalFailurePrecedence: "failure_wins",
    }],
    difficulties: [{ id: "normal", label: text("sim.normal"), economyModifiers: [], needDriftModifiers: [], checkDifficultyOffset: 0, rivalInformationAccess: "standard", rivalStartingAdvantages: [] }],
    housing: [{
      id: "room", name: text("sim.room"), description: text("sim.room.description"), upfrontCostCents: 0,
      weeklyCostCents: 0, capacity: 1, comfort: 1, safety: 1, prestige: 1, storage: 1, commuteModifier: 0,
      energyRecoveryModifier: 0, happinessModifier: 0, healthModifier: 0, maintenanceRisk: 0,
      requirements: [], tags: [],
    }],
    backgrounds: [{
      id: "local", name: text("sim.local"), description: text("sim.local.description"),
      startingAttributes: { intelligence: 1,discipline: 1,charisma: 1,creativity: 1,resilience: 1,wisdom: 1,luck: 1 }, startingSkills: {}, startingCredentials: [], startingTraits: [], startingCashModifierCents: 0,
    }],
    locations: [{
      id: "town", name: text("sim.town"), description: text("sim.town.description"), connections: [],
      travelTimeUnits: 0, actionTypes: ["rest"],
    }],
    scenarioId: "opening",
    goalFailurePrecedence: "failure_wins",
    sceneTemplate: text("sim.scene"),
    actionLabels: { planAdd: text("sim.add"), planRemove: text("sim.remove"), planClear: text("sim.clear"), endWeek: text("sim.end") },
  };
  const { content, authoredText } = buildSimulationCampaign(source as never);
  const built = buildCampaign(
    { id: "simulation-candidate", kindId: "simulation", version: "1.0.0", titleKey: "sim.title" as never, content },
    [text("sim.title") as never, ...authoredText],
  );
  const { campaign, strings } = toPortable(built.value!, { title: "", description: "", duration: "", contentNotice: "", featured: false });
  return {
    id: "simulation-pack",
    version: "1.0.0",
    kindId: "simulation",
    campaigns: [campaign as unknown as Record<string, unknown>],
    strings,
  };
}
