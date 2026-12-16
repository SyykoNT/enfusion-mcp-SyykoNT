import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { realpathSync } from "node:fs";
import { resolve, dirname } from "node:path";
import type { Config } from "../config.js";
import {
  generateConflictScenario,
  resolveWorldRef,
  KNOWN_WORLDS,
  type ConflictBaseSpec,
} from "../templates/scenario.js";
import { worldMeta, overrideMeta, stripGuid } from "../formats/config-override.js";
import { buildStack, type Layer } from "../pak/stack.js";
import { generateGuid } from "../formats/guid.js";
import { isContained, validateFilename, validateProjectPath } from "../utils/safe-path.js";
import { resolveWriteAddon } from "../utils/game-paths.js";
import { writeNewFiles } from "../utils/write-new-files.js";

const BASE_SPEC_SCHEMA = z.object({
  name: z
    .string()
    .min(1)
    .describe(
      "Base name / callsign, e.g. 'BaseAlpha'. Used as the entity name and in the mission header base whitelist. " +
      "No spaces: use underscores or CamelCase."
    ),
  position: z
    .string()
    .describe(
      "World position as 'x y z', e.g. '1200 0 3400'. Y=0 is fine: Workbench snaps to terrain when opened."
    ),
  faction: z
    .string()
    .describe("Starting faction key: 'US', 'USSR', 'FIA', or a custom key. Written as the base's default faction; the bases Conflict picks as HQs take their side's faction instead."),
  type: z
    .enum(["base", "major", "MOB", "controlPoint", "relay"])
    .optional()
    .describe(
      "Base type. 'base' (default) = standard contested base. 'major' = large base with CAH areas (harbour, port, airfield). " +
      "'MOB' = main operating base and HQ candidate (no seizing, radio source; listed in the mission header as able to be an HQ). " +
      "An HQ starts with the game mode's m_iHQStartingSupplies (1000 in GameMode_Campaign.et, script default 600) " +
      "or the header's m_iStartingHQSupplies when not -1; this tool writes neither and writes no supply value on the base. " +
      "'controlPoint' = lightweight capture point. " +
      "'relay' = pre-placed always-on radio relay tower, not capturable, extends coverage into radio gaps (default range 3000m)."
    ),
  radioRange: z
    .number()
    .optional()
    .describe("Radio antenna service range in meters (default 1470, or 3000 for type='relay'). Increase for MOBs on islands."),
  patrolCount: z
    .number()
    .min(0)
    .max(6)
    .optional()
    .describe("Number of ambient patrol spawnpoints around this base (0-6, default 2)."),
});

const GAME_MODE_RE = /\bSCR_GameModeCampaign\b|\bSCR_BaseGameMode\b/;
const FACTION_MGR_RE = /\bSCR_CampaignFactionManager\b|\bSCR_FactionManager\b/;
const AIWORLD_RE = /\bAIWorld\b|SCR_AIWorld/;

export function parentWorldHas(text: string): { gameMode: boolean; factionManager: boolean } {
  return { gameMode: GAME_MODE_RE.test(text), factionManager: FACTION_MGR_RE.test(text) };
}

export function readParentWorld(config: Config, gproj: string, worldRef: string): string | null {
  let layers;
  try {
    layers = [...buildStack(config, gproj).layers].reverse();
  } catch {
    return null;
  }
  const seen = new Set<string>();
  const canRead = (layer: Layer, path: string) => {
    if (config.profile === undefined || layer.kind !== "loose") return true;
    try {
      return isContained(realpathSync.native(layer.root), realpathSync.native(validateProjectPath(layer.root, path)));
    } catch {
      return false;
    }
  };
  const list = (l: Layer, p: string) => canRead(l, p) ? l.list(p) : [];
  const bytes = (l: Layer, p: string) => canRead(l, p) ? l.read(p) : null;
  const read = (ref: string): string | null => {
    const path = stripGuid(ref);
    if (config.profile !== undefined) {
      if (!/\.ent$/i.test(path)) return null;
      try { for (const segment of path.split(/[/\\]/)) validateFilename(segment); }
      catch { return null; }
    }
    if (seen.has(path.toLowerCase())) return "";
    seen.add(path.toLowerCase());
    for (const l of layers) {
      const buf = bytes(l, path) ?? (() => {
        const file = list(l, dirname(path)).find((f) => f.toLowerCase() === path.toLowerCase());
        return file ? bytes(l, file) : null;
      })();
      if (!buf) continue;
      const layerFiles = list(l, path.replace(/\.ent$/i, "_Layers")).filter((f) => /\.layer$/i.test(f));
      const own = [buf, ...layerFiles.map((f) => bytes(l, f) ?? Buffer.alloc(0))].map((b) => b.toString("latin1")).join("\n");
      const up = /^\s*Parent\s+"([^"]+)"/m.exec(buf.toString("latin1"))?.[1];
      if (!up) return own;
      const above = read(up);
      return above === null ? null : own + "\n" + above;
    }
    return null;
  };
  return read(worldRef);
}

function parentNotes(
  parent: { gameMode: boolean; factionManager: boolean } | null,
  given: { suppliesIncome?: number; seedingEnabled?: boolean }
): string[] {
  if (!parent) {
    return [
      `Parent world not readable: the game mode and faction manager are written; remove them if the parent has its own.`,
      `No AIWorld is written (a world holds one): add one to default.layer if the parent has none.`,
      ``,
    ];
  }
  const skipped = [parent.gameMode && "game mode", parent.factionManager && "faction manager"].filter(Boolean);
  if (skipped.length === 0) return [];
  const ignored = [
    "the control point threshold",
    given.suppliesIncome !== undefined && "suppliesIncome",
    given.seedingEnabled && "the seeding game mode settings",
  ].filter(Boolean);
  return [
    `The parent world already has a ${skipped.join(" and a ")}, so none is written; the parent's is used.`,
    ...(parent.gameMode ? [`Ignored because the game mode is the parent's: ${ignored.join(", ")}.`] : []),
    ``,
  ];
}

export function registerScenarioCreate(server: McpServer, config: Config): void {
  server.registerTool(
    "scenario_create_conflict",
    {
      description:
        "Generate a Conflict multiplayer scenario: a mission header (.conf with its .meta), a sub-scene world (.ent with its .meta) and 3 to 6 layer files " +
        "(the result lists every file written). Generates the vanilla game mode (GameMode_Campaign), CampaignFactionManager and AIWorld, each written only when the parent world has none (no AIWorld is written when the parent world cannot be read), " +
        "military bases with seizing, radio and patrol spawnpoints, optional relay towers (base type='relay') and optional seeding mode. " +
        "Seeding needs a third-party mod (see the seedingEnabled input). " +
        "Known worlds: " + KNOWN_WORLDS.join(", ") + ". " +
        "For custom maps pass the full resource ref as worldName, e.g. '{GUID}worlds/MyMap.ent'.",
      inputSchema: {
        scenarioName: z
          .string()
          .min(1)
          .describe(
            "Scenario identifier used as the filename (no spaces, e.g. 'MyConflict_Everon'). " +
            "Also used as the display name unless scenarioDisplayName is provided."
          ),
        scenarioDisplayName: z
          .string()
          .optional()
          .describe("Human-readable display name shown in the scenario browser (default: scenarioName)."),
        worldName: z
          .string()
          .describe(
            "Base world to inherit. Use 'Everon', 'Arland', or 'Western Everon' for vanilla maps, " +
            "or a full resource ref like '{GUID}worlds/MyMap.ent' for custom maps."
          ),
        bases: z
          .array(BASE_SPEC_SCHEMA)
          .min(1)
          .describe(
            "List of military bases to place. At least 2 must be type 'MOB' (the game picks one HQ per side from them); add 2+ contested bases. " +
            "Positions are world-space coordinates: use the map to find sensible locations."
          ),
        playerCount: z
          .number()
          .min(1)
          .max(256)
          .optional()
          .describe("Max player count (default 40)."),
        xpMultiplier: z
          .number()
          .optional()
          .describe("XP multiplier. Use 0.5 for PvE, 1.0 for standard PvP (default 1.0, omitted if 1.0)."),
        gameModeLabel: z
          .string()
          .optional()
          .describe("Game mode display label shown in the server browser (default 'Conflict')."),
        description: z
          .string()
          .optional()
          .describe("Scenario description shown in the mission browser."),
        author: z
          .string()
          .optional()
          .describe("Author name shown in the mission browser."),
        civVehicleCount: z
          .number()
          .min(0)
          .max(50)
          .optional()
          .describe("Number of civilian ambient vehicle spawnpoints to place (default 0). Generates AmbientVehicles.layer when > 0."),
        suppliesIncome: z
          .number()
          .optional()
          .describe(
            "Supplies replenished periodically in HQs and supply hubs (m_iRegularSuppliesIncome, default 50; 10 in GameMode_Campaign.et, script default 40). " +
            "Regular bases use m_iRegularSuppliesIncomeBase (0 in GameMode_Campaign.et, script default 4) only while m_bSuppliesAutoRegenerationEnabled is on " +
            "(script default off, 1 in GameMode_Campaign.et; a campaign mission header replaces it at start, default 1). " +
            "This tool writes neither and leaves the header flag at its default, so with its GameMode_Campaign.et game mode generated 'base' and 'controlPoint' bases get base income 0, plus the radio extra only where it applies. " +
            "The radio extra (m_iRegularSuppliesIncomeExtra, 1 in GameMode_Campaign.et, script default 4, for each friendly BASE-type base in this base's radio range that receives HQ radio traffic, up to 5) " +
            "applies only to non-HQ bases with auto regeneration on (a relay has no income loop)."
          ),
        seedingEnabled: z
          .boolean()
          .optional()
          .describe(
            "Enable low-population seeding mode: restricts players to MOB areas via a restriction zone on each MOB " +
            "and spawns fast-respawning AI patrols (AmbientPatrols_SEEDING.layer) until seedingThreshold players connect. " +
            "One-way transition: never re-activates once crossed. Requires at least one MOB base. " +
            "REQUIRES A THIRD-PARTY MOD: seeding is not vanilla. This emits prefab references " +
            "(E_SeedingRestrictionZoneBase.et, IRON_AmbientPatrolSpawnpoint_Base_Seeding.et) and gamemode properties " +
            "(m_bServerSeedingEnabled, m_iServerSeedingThreshold) that do not exist in the base game: they come from the " +
            "ConflictEscalation / IRON seeding mod. Without it the references fail to resolve and the properties are " +
            "silently ignored. Only enable if the user has that dependency or will add the properties via a modded class."
          ),
        seedingThreshold: z
          .number()
          .min(1)
          .max(128)
          .optional()
          .describe("Player count at which seeding mode permanently ends (default 12). Ignored unless seedingEnabled."),
        projectPath: z
          .string()
          .optional()
          .describe("Addon root path. Wins over modName. modName or projectPath is required to write."),
        modName: z
          .string()
          .optional()
          .describe("Addon folder under the project path or ENFUSION_ADDONS_DIR."),
      },
    },
    async ({
      scenarioName,
      scenarioDisplayName,
      worldName,
      bases,
      playerCount,
      xpMultiplier,
      gameModeLabel,
      description,
      author,
      civVehicleCount,
      suppliesIncome,
      seedingEnabled,
      seedingThreshold,
      projectPath,
      modName,
    }) => {
      const mobs = bases.filter((b) => b.type === "MOB").length;
      if (mobs < 2) {
        return {
          content: [{
            type: "text" as const,
            text: `A Conflict mission needs at least 2 bases of type 'MOB' (HQ candidates); the game picks one HQ per side from them. Got ${mobs}.`,
          }],
          isError: true,
        };
      }
      const target = resolveWriteAddon(config, { projectPath, modName });
      try {
        validateFilename(scenarioName);

        const parentText = "error" in target ? null : readParentWorld(config, target.gproj, resolveWorldRef(worldName));
        const parent = parentText === null ? null : parentWorldHas(parentText);
        const writeAIWorld = parentText !== null && !AIWORLD_RE.test(parentText);

        const worldGuid = generateGuid();
        const headerGuid = generateGuid();
        const confMetaText = overrideMeta(headerGuid, `Missions/${scenarioName}.conf`);
        const worldMetaText = worldMeta(worldGuid, `Worlds/${scenarioName}.ent`);
        const output = generateConflictScenario({
          scenarioName: scenarioDisplayName ?? scenarioName,
          worldName,
          subSceneRef: `{${worldGuid}}Worlds/${scenarioName}.ent`,
          bases: bases as ConflictBaseSpec[],
          playerCount,
          xpMultiplier,
          parentHasGameMode: parent?.gameMode,
          parentHasFactionManager: parent?.factionManager,
          writeAIWorld,
          gameModeLabel,
          description,
          author,
          civVehicleCount,
          suppliesIncome,
          seedingEnabled,
          seedingThreshold,
        });

        const layers = `Worlds/${scenarioName}_Layers`;
        const files = [
          { path: `Missions/${scenarioName}.conf`, content: output.missionConf },
          { path: `Missions/${scenarioName}.conf.meta`, content: confMetaText },
          { path: `Worlds/${scenarioName}.ent`, content: output.worldEnt },
          { path: `Worlds/${scenarioName}.ent.meta`, content: worldMetaText },
          { path: `${layers}/default.layer`, content: output.defaultLayer },
          { path: `${layers}/Bases.layer`, content: output.basesLayer },
          { path: `${layers}/Defenders.layer`, content: output.defendersLayer },
          ...(output.cahLayer ? [{ path: `${layers}/CAH.layer`, content: output.cahLayer }] : []),
          ...(output.ambientVehiclesLayer ? [{ path: `${layers}/AmbientVehicles.layer`, content: output.ambientVehiclesLayer }] : []),
          ...(output.seedingLayer ? [{ path: `${layers}/AmbientPatrols_SEEDING.layer`, content: output.seedingLayer }] : []),
        ];
        const preview = (reason: string) => ({
          content: [{
            type: "text" as const,
            text: [reason, "", "Generated conflict scenario (not written):",
              ...files.flatMap(({ path, content }) => ["", `**${path}**`, "```", content, "```"]),
            ].join("\n"),
          }],
          isError: true,
        });
        if (!("error" in target)) {
          try {
            await writeNewFiles(config, target.dir, files.map(f => ({ ...f, path: resolve(target.dir, f.path) })));
          } catch (e) {
            if (!(e instanceof Error) || !e.message.startsWith("File already exists: ")) throw e;
            return preview(e.message);
          }

          const factions = [...new Set(bases.map(b => b.faction))];

          return {
            content: [{
              type: "text" as const,
              text: [
                `**Conflict scenario created: ${scenarioName}**`,
                ``,
                `Files written:`,
                ...files.map(f => `  ${f.path}`),
                ``,
                `Mission header: {${headerGuid}}Missions/${scenarioName}.conf`,
                ``,
                `Bases (${bases.length}): ${bases.map(b => `${b.name} [${b.type ?? "base"}, ${b.faction}]`).join(", ")}`,
                `Factions: ${factions.join(", ")}`,
                `Players: ${playerCount ?? 40}`,
                ``,
                ...parentNotes(parent, { suppliesIncome, seedingEnabled }),
                ...(writeAIWorld ? [`No AIWorld found above this world, so default.layer gets one.`, ``] : []),
                ...(seedingEnabled
                  ? [
                      `WARNING: seeding requires a third-party dependency:`,
                      `  Seeding is NOT vanilla. The generated files reference two prefabs that do not`,
                      `  exist in the base game (E_SeedingRestrictionZoneBase.et,`,
                      `  IRON_AmbientPatrolSpawnpoint_Base_Seeding.et) and set gamemode properties`,
                      `  (m_bServerSeedingEnabled, m_iServerSeedingThreshold) that vanilla`,
                      `  SCR_GameModeCampaign does not define.`,
                      `  Without the ConflictEscalation / IRON seeding mod loaded, the prefab references`,
                      `  fail to resolve and the properties are silently ignored: the scenario will`,
                      `  otherwise load, but seeding will simply not happen.`,
                      `  To use it: load that mod as a dependency, or add the two properties yourself`,
                      `  via 'modded class SCR_GameModeCampaign' and supply your own restriction-zone`,
                      `  and seeding-patrol prefabs.`,
                      ``,
                    ]
                  : []),
                `Next steps:`,
                `1. Open Worlds/${scenarioName}.ent in Workbench.`,
                `2. Select all base entities and use "Snap to Terrain" to fix Y positions.`,
                `3. Adjust patrol spawnpoint positions around each base (currently offset ±30m).`,
                `4. Add defender spawnpoints (SCR_DefenderSpawnerComponent) inside base buildings.`,
                `5. If radio coverage has gaps between distant bases, add a base with type='relay' there (regenerate or hand-edit Bases.layer).`,
                `6. Save and run a test with the scenario in the server browser.`,
              ].join("\n"),
            }],
          };
        }

        return preview(target.error);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text" as const, text: `Error creating scenario: ${msg}` }],
        isError: true,
        };
      }
    }
  );
}
