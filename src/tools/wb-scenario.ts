import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { coalitionPreview, previewFields, previewTypes } from "../coalition/placement-preview.js";
import { WorkbenchError, isUndefinedHandler, type WorkbenchClient } from "../workbench/client.js";
import { ensureMode, formatConnectionStatus } from "../workbench/status.js";

const SF = "Prefabs/Systems/ScenarioFramework/Components";

const PREFABS: Record<string, Record<string, string>> = {
  kill: {
    layerTask: `{2008B4EE6C4D528E}${SF}/LayerTaskKill.et`,
    slot:      `{C70DC6CBD1AAEC9A}${SF}/SlotKill.et`,
    slotComp:  "SCR_ScenarioFrameworkSlotKill",
    layerComp: "SCR_ScenarioFrameworkLayerTaskKill",
  },
  clearArea: {
    layerTask: `{CDC0845AD90BA073}${SF}/LayerTaskClearArea.et`,
    slot:      `{E53456990A756229}${SF}/SlotClearArea.et`,
    slotComp:  "SCR_ScenarioFrameworkSlotClearArea",
    layerComp: "SCR_ScenarioFrameworkLayerTaskClearArea",
  },
  destroy: {
    layerTask: `{5EDF39860639027D}${SF}/LayerTaskDestroy.et`,
    slot:      `{7586595959BA2D99}${SF}/SlotDestroy.et`,
    slotComp:  "SCR_ScenarioFrameworkSlotDestroy",
    layerComp: "SCR_ScenarioFrameworkLayerTaskDestroy",
  },
};

const AREA_PREFAB    = `{C72F956E4AC6A6E7}${SF}/Area.et`;
const LAYER_PREFAB   = `{5F9FFF4BF027B3A3}${SF}/Layer.et`;
const SLOT_AI_PREFAB = `{8D43830F02C3F114}${SF}/SlotAI.et`;

async function place(client: WorkbenchClient, placed: string[], params: { prefab: string; name: string; position?: string }): Promise<void> {
  try {
    await client.call("EMCP_WB_CreateEntity", params);
  } catch (e) {
    if (e instanceof WorkbenchError && e.code === "TIMEOUT" && e.maybeSent !== false) e.message += `\n"${params.name}" may still be created once Workbench answers.`;
    throw e;
  }
  placed.push(params.name);
}

async function cleanupEntities(client: WorkbenchClient, placed: string[], failure: unknown): Promise<string> {
  if (!placed.length) return "No entities needed cleanup.";
  const stops = (e: unknown) => e instanceof WorkbenchError && (e.code === "TIMEOUT" || e.code === "HANDLERS_ABSENT" || isUndefinedHandler(e));
  const cleaned: string[] = [];
  let stopped = stops(failure);
  const why = new Set<string>();
  for (const entityName of placed) {
    if (stopped) break;
    try {
      await client.call("EMCP_WB_DeleteEntity", { name: entityName });
      cleaned.push(entityName);
    } catch (e) {
      stopped = stops(e);
      why.add(e instanceof Error ? e.message : String(e));
    }
  }
  const done = cleaned.length > 0 ? `Cleaned up ${cleaned.length} entities: ${cleaned.join(", ")}` : "";
  const left = placed.filter((n) => !cleaned.includes(n));
  if (!left.length) return done;
  return [done, `${stopped ? "Workbench stopped taking calls, so cleanup stopped. " : ""}Placed and not confirmed deleted: ${left.join(", ")}. ` +
    "Check the world once Workbench answers, then delete them.", ...why].filter(Boolean).join("\n");
}

async function setEntityProp(
  client: WorkbenchClient,
  warnings: string[],
  entityName: string,
  componentDotProp: string,
  value: string,
): Promise<void> {
  const dot = componentDotProp.lastIndexOf(".");
  const propertyPath = dot === -1 ? "" : componentDotProp.slice(0, dot);
  let propertyKey    = dot === -1 ? componentDotProp : componentDotProp.slice(dot + 1);
  if (propertyKey.startsWith('"') && propertyKey.endsWith('"')) {
    propertyKey = propertyKey.slice(1, -1);
  }
  const res = await client.call<Record<string, unknown>>("EMCP_WB_ModifyEntity", {
    action: "setProperty", name: entityName, propertyPath, propertyKey, value,
  });
  if (res.status !== "ok") {
    warnings.push(`  ${entityName} ${componentDotProp} = ${value}  (${String(res.message ?? "failed")})`);
  }
}

async function resolvePosition(
  client: WorkbenchClient,
  position: string | undefined,
  toolName: string,
): Promise<{ position: string } | { error: string }> {
  if (position) return { position };
  const camRes = await client.call<{ status: string; position?: string; message?: string }>("EMCP_WB_GetCameraPos", {});
  if (camRes.status === "ok" && camRes.position) {
    return { position: camRes.position };
  }
  return { error: `**${toolName} failed**\nCould not get camera position: ${camRes.message ?? "unknown error"}. Pass an explicit 'position' parameter.` };
}

export function registerScenarioTools(server: McpServer, client: WorkbenchClient, config?: Config): void {

  const CONFLICT_BASE_PREFAB   = "{2BCE96CD93121D01}Prefabs/Systems/MilitaryBase/ConflictBase_Base.et";
  const CONFLICT_SPAWN_PREFAB  = "{E7F4D5562F48DDE4}Prefabs/MP/Spawning/SpawnPoint_Base.et";

  const PATROL_PREFAB_BY_FACTION: Record<string, string> = {
    FIA: "{9273AB931008C271}Prefabs/Systems/AmbientPatrol/AmbientPatrolSpawnpoint_FIA.et",
  };
  const CONFLICT_PATROL_PREFAB_DEFAULT = "{1E4C8AD00BBB16AA}Prefabs/Systems/AmbientPatrol/AmbientPatrolSpawnpoint_Base.et";

  const PATROL_OFFSETS = [[30,0],[-30,0],[0,30],[0,-30],[25,25],[-25,-25]] as [number,number][];

  const createConfig = {
      description:
        "Create a scenario element in the live Workbench scene. " +
        "Use type='objective' for Scenario Framework objectives (SP/co-op narrative missions): " +
        "places an Area → LayerTask → Layer_AI → SlotKill + SlotAI hierarchy. " +
        "Use type='base' for Conflict multiplayer bases: places a ConflictBase entity, " +
        "ambient patrol spawnpoints, and a faction spawn point. " +
        "Requires Workbench running in Edit mode with a world open." +
        (config?.coalitionTools ? " Coalition types coaMarker, coaSpawn and coaTaskAnchor require dryRun: true and never place anything." : ""),
      inputSchema: (() => {
        const legacy = {
        type: z
          .enum(["base", "objective"])
          .describe("Action discriminator. 'objective' = Scenario Framework objective (SP/co-op). 'base' = Conflict military base (MP)."),

        position: z
          .string()
          .optional()
          .describe("World position as 'x y z' (e.g. '1234 0 5678'). Omit to place at the current camera position."),

        taskType: z
          .enum(["kill", "clearArea", "destroy"])
          .optional()
          .describe("(objective) Objective type. Determines which LayerTask and Slot prefabs are used."),
        taskName: z
          .string()
          .optional()
          .describe(
            "(objective) Short identifier used as entity name prefix and task title (e.g. 'Eliminate_Patrol'). " +
            "No spaces: use underscores. All placed entity names derive from this."
          ),
        description: z
          .string()
          .optional()
          .describe("(objective) Task description shown to the player in the task list."),
        targetPrefab: z
          .string()
          .optional()
          .describe(
            "(objective) Prefab path for the entity the player must kill/destroy/clear. " +
            "For 'kill' type this must be a CHARACTER prefab. " +
            "For 'destroy' type this is a vehicle or object prefab. " +
            "For 'clearArea' type this is the object prefab to clear. " +
            "Use asset_search to find the GUID-prefixed path. " +
            "WARNING: do NOT pass a group prefab here: that causes a NULL pointer crash at runtime."
          ),
        aiGroupPrefab: z
          .string()
          .optional()
          .describe(
            "(objective) Prefab path for the AI group to spawn via SlotAI " +
            "(e.g. '{GUID}Prefabs/Groups/OPFOR/Group_USSR_LightFireTeam.et'). " +
            "This must be a GROUP prefab, not a character prefab. " +
            "Use asset_search to find the GUID-prefixed path."
          ),
        triggerRadius: z
          .number()
          .default(100)
          .describe("(objective) Radius in metres of the Area trigger that activates the objective. Default 100."),
        faction: z
          .string()
          .optional()
          .describe("(objective) Faction key that owns this task (e.g. 'US', 'USSR'). Optional."),

        baseName: z
          .string()
          .optional()
          .describe("(base) Base name/callsign, e.g. 'BaseAlpha'. Used as entity name prefix and m_sBaseName property."),
        baseFaction: z
          .string()
          .optional()
          .describe("(base) Faction that starts as owner: 'US', 'USSR', 'FIA', or a custom faction key."),
        baseType: z
          .enum(["base", "MOB"])
          .optional()
          .describe(
            "(base) Base type. 'base' (default) = standard contested base. " +
            "'MOB' = main operating base, an HQ candidate: sets m_bCanBeHQ 1, m_bDisableWhenUnusedAsHQ 1, radio m_bIsSource 1 and seizing disabled, and writes no supply value. " +
            "If the game picks it as a faction HQ it starts with the game mode's m_iHQStartingSupplies (1000 in GameMode_Campaign.et, script default 600) " +
            "or the mission header's m_iStartingHQSupplies when not -1."
          ),
        patrolCount: z
          .number()
          .min(0)
          .max(6)
          .default(2)
          .describe("(base) Number of ambient patrol spawnpoints to place around the base (0-6, default 2)."),
        };
        return config?.coalitionTools ? z.object({
          ...legacy, ...previewFields,
          type: z.enum(["base", "objective", ...previewTypes]),
          triggerRadius: z.number().optional(),
          patrolCount: z.number().min(0).max(6).optional(),
        }) : z.object(legacy);
      })(),
  };
  server.registerTool(
    "scenario_create",
    createConfig,
    async (args: z.output<typeof createConfig.inputSchema>) => {
      const { type } = args;
      if (type !== "base" && type !== "objective") return coalitionPreview(client, config, args);
      if ("dryRun" in args && args.dryRun !== undefined) {
        return { content: [{ type: "text" as const, text: `Error: dryRun is not supported for type '${type}'; this type always places entities. Call again without dryRun. Nothing was placed.` }], isError: true };
      }

      if (type === "objective") {
        const { taskType, taskName, description, position, targetPrefab, aiGroupPrefab, triggerRadius = 100, faction } = args;

        const modeErr = await ensureMode(client, "edit", "create scenario objective");
        if (modeErr) {
          return { content: [{ type: "text" as const, text: modeErr + formatConnectionStatus(client) }], isError: true };
        }

        if (!taskType || !taskName || !description || !targetPrefab || !aiGroupPrefab) {
          return {
            content: [{
              type: "text" as const,
              text: "**scenario_create (objective) failed**\nRequired params for type='objective': taskType, taskName, description, targetPrefab, aiGroupPrefab.",
            }],
            isError: true,
          };
        }

        const p = PREFABS[taskType];
        const names = {
          area:      `${taskName}_Area`,
          layerTask: `${taskName}_LayerTask`,
          layerAI:   `${taskName}_Layer_AI`,
          slot:      `${taskName}_Slot`,
          slotAI:    `${taskName}_SlotAI`,
        };
        const placed: string[] = [];
        const propWarnings: string[] = [];

        const posResult = await resolvePosition(client, position, "scenario_create");
        if ("error" in posResult) {
          return { content: [{ type: "text" as const, text: posResult.error }] };
        }
        const resolvedPosition = posResult.position;

        try {
          await place(client, placed, { prefab: AREA_PREFAB, name: names.area, position: resolvedPosition });

          await place(client, placed, { prefab: p.layerTask, name: names.layerTask });
          await client.call("EMCP_WB_ModifyEntity", { action: "reparent", name: names.layerTask, value: names.area });

          await place(client, placed, { prefab: p.slot, name: names.slot });
          await client.call("EMCP_WB_ModifyEntity", { action: "reparent", name: names.slot, value: names.layerTask });

          await place(client, placed, { prefab: LAYER_PREFAB, name: names.layerAI });
          await client.call("EMCP_WB_ModifyEntity", { action: "reparent", name: names.layerAI, value: names.layerTask });

          await place(client, placed, { prefab: SLOT_AI_PREFAB, name: names.slotAI });
          await client.call("EMCP_WB_ModifyEntity", { action: "reparent", name: names.slotAI, value: names.layerAI });

          await setEntityProp(client, propWarnings, names.area, "SCR_ScenarioFrameworkArea.m_fAreaRadius", String(triggerRadius));

          await setEntityProp(client, propWarnings, names.layerTask, `${p.layerComp}.m_sTaskTitle`, taskName);
          await setEntityProp(client, propWarnings, names.layerTask, `${p.layerComp}.m_sTaskDescription`, description);
          if (faction) {
            await setEntityProp(client, propWarnings, names.layerTask, `${p.layerComp}.m_sFactionKey`, faction);
          }

          await setEntityProp(client, propWarnings, names.slot, `${p.slotComp}.m_sObjectToSpawn`, targetPrefab);
          await setEntityProp(client, propWarnings, names.slot, `${p.slotComp}.m_sWPToSpawn`, "{531EC45063C1F57B}Prefabs/AI/Waypoints/AIWaypoint_Wait.et");
          await setEntityProp(client, propWarnings, names.slot, `${p.slotComp}.m_eActivationType`, "ON_TRIGGER_ACTIVATION");

          await setEntityProp(client, propWarnings, names.slotAI, "SCR_ScenarioFrameworkSlotAI.m_sObjectToSpawn", aiGroupPrefab);
          await setEntityProp(client, propWarnings, names.slotAI, "SCR_ScenarioFrameworkSlotAI.m_eActivationType", "ON_TRIGGER_ACTIVATION");

          const lines = [
            `**Objective created: ${taskName}**`,
            ``,
            `Entities placed:`,
            ...placed.map(n => `  - ${n}`),
            ``,
            `Task type: ${taskType}`,
            `Position: ${resolvedPosition}`,
            `Trigger radius: ${triggerRadius}m`,
            `Target (SlotKill): ${targetPrefab}`,
            `AI group (SlotAI): ${aiGroupPrefab}`,
            faction ? `Faction: ${faction}` : "",
          ];

          if (propWarnings.length > 0) {
            lines.push(
              ``,
              `**Property warnings** (${propWarnings.length} properties could not be set: set them manually in Workbench):`,
              ...propWarnings,
              ``,
              `Cause: setProperty returns false when the component class is not compiled in the current`,
              `project context. Open the entity in the Workbench Property Editor to set these directly.`,
            );
          }

          lines.push(
            ``,
            `Next steps:`,
            `1. In Workbench, verify the hierarchy under ${names.area}.`,
            `2. Add more SlotAI entities under ${names.layerAI} for additional spawn points.`,
            `3. Use wb_entity_modify setProperty to adjust activation conditions or faction filters.`,
            `4. Save the world.`,
          );

          return {
            content: [{ type: "text" as const, text: lines.filter(l => l !== "").join("\n") + formatConnectionStatus(client) }],
          };

        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const cleaned = await cleanupEntities(client, placed, e);
          return {
            content: [{
              type: "text" as const,
              text: [
                `**scenario_create (objective) failed**`,
                `Error: ${msg}`,
                ``,
                cleaned,
              ].join("\n") + formatConnectionStatus(client),
            }],
            isError: true,
          };
        }
      }

      if (type === "base") {
        const { baseName, position, baseFaction, baseType, patrolCount = 2 } = args;

        const modeErr = await ensureMode(client, "edit", "create conflict base");
        if (modeErr) {
          return { content: [{ type: "text" as const, text: modeErr + formatConnectionStatus(client) }], isError: true };
        }

        if (!baseName || !baseFaction) {
          return {
            content: [{
              type: "text" as const,
              text: "**scenario_create (base) failed**\nRequired params for type='base': baseName, baseFaction.",
            }],
            isError: true,
          };
        }

        const placed: string[] = [];
        const propWarnings: string[] = [];

        const posResult = await resolvePosition(client, position, "scenario_create");
        if ("error" in posResult) {
          return { content: [{ type: "text" as const, text: posResult.error }] };
        }
        const resolvedPosition = posResult.position;

        const posParts = resolvedPosition.trim().split(/\s+/);
        const px = parseFloat(posParts[0] ?? "0");
        const py = parseFloat(posParts[1] ?? "0");
        const pz = parseFloat(posParts[2] ?? "0");

        const names = {
          base:       `${baseName}_Base`,
          spawnPoint: `${baseName}_SpawnPoint`,
        };

        try {
          await place(client, placed, { prefab: CONFLICT_BASE_PREFAB, name: names.base, position: resolvedPosition });

          await setEntityProp(client, propWarnings, names.base, "SCR_CampaignMilitaryBaseComponent.m_sBaseName", baseName);
          await setEntityProp(client, propWarnings, names.base, 'SCR_FactionAffiliationComponent."faction affiliation"', baseFaction);
          if (baseType === "MOB") {
            await setEntityProp(client, propWarnings, names.base, "SCR_CampaignMilitaryBaseComponent.m_bCanBeHQ", "1");
            await setEntityProp(client, propWarnings, names.base, "SCR_CampaignMilitaryBaseComponent.m_bDisableWhenUnusedAsHQ", "1");
            await setEntityProp(client, propWarnings, names.base, "SCR_CoverageRadioComponent.m_bIsSource", "1");
            await setEntityProp(client, propWarnings, names.base, "SCR_CampaignSeizingComponent.Enabled", "0");
          }

          const patrolPrefab = PATROL_PREFAB_BY_FACTION[baseFaction] ?? CONFLICT_PATROL_PREFAB_DEFAULT;
          const needsFactionProp = !(baseFaction in PATROL_PREFAB_BY_FACTION);
          const count = Math.min(Math.max(patrolCount, 0), 6);
          const patrolNames: string[] = [];
          for (let i = 0; i < count; i++) {
            const [ox, oz] = PATROL_OFFSETS[i]!;
            const patrolPos = `${px + ox} ${py} ${pz + oz}`;
            const patrolName = `${baseName}_Patrol_${i + 1}`;
            await place(client, placed, { prefab: patrolPrefab, name: patrolName, position: patrolPos });
            patrolNames.push(patrolName);
            if (needsFactionProp) {
              await setEntityProp(client, propWarnings, patrolName, 'SCR_FactionAffiliationComponent."faction affiliation"', baseFaction);
            }
          }

          await place(client, placed, { prefab: CONFLICT_SPAWN_PREFAB, name: names.spawnPoint, position: resolvedPosition });
          await setEntityProp(client, propWarnings, names.spawnPoint, "m_sFaction", baseFaction);

          const lines = [
            `**Conflict base created: ${baseName}**`,
            ``,
            `Entities placed:`,
            ...placed.map(n => `  - ${n}`),
            ``,
            `Type: ${baseType ?? "base"}`,
            `Faction: ${baseFaction}`,
            `Position: ${resolvedPosition}`,
            `Patrol spawnpoints: ${count}`,
          ];

          if (propWarnings.length > 0) {
            lines.push(
              ``,
              `**Property warnings** (${propWarnings.length} properties could not be set: set manually in Workbench):`,
              ...propWarnings,
            );
          }

          lines.push(
            ``,
            `Next steps:`,
            `1. Select ${names.base} and snap to terrain.`,
            `2. Adjust patrol spawnpoint positions around the base perimeter.`,
            `3. Add ${names.base} to the mission header m_aCampaignCustomBaseList with ${baseType === "MOB" ? "m_bCanBeHQ 1 and m_bIsControlPoint 1" : "m_bIsControlPoint 1 if it is a major base"}: an entry replaces the base's own flags, so one without them clears those flags.`,
            `4. Add SCR_DefenderSpawnerComponent entities inside base buildings for reinforcements.`,
            `5. A Conflict mission needs at least 2 MOBs, and radio coverage must reach the contested bases.`,
          );

          return {
            content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }],
          };

        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const cleaned = await cleanupEntities(client, placed, e);
          return {
            content: [{
              type: "text" as const,
              text: [
                `**scenario_create (base) failed**`,
                `Error: ${msg}`,
                ``,
                cleaned,
              ].join("\n") + formatConnectionStatus(client),
            }],
            isError: true,
          };
        }
      }

      return {
        content: [{ type: "text" as const, text: `**scenario_create failed**\nUnknown type.` }],
        isError: true,
      };
    }
  );
}
