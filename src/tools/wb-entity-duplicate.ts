import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import type { Config } from "../config.js";
import { WorkbenchError, type WorkbenchClient } from "../workbench/client.js";
import { resolveWriteAddon } from "../utils/game-paths.js";
import { assertWritable, validateProjectPath } from "../utils/safe-path.js";
import { formatConnectionStatus } from "../workbench/status.js";
import { createPrefab } from "./wb-prefabs.js";
import { NO_COUNT } from "./wb-editor.js";

type Transform = { position: number[]; rotation: number[] };

function vector(text: string | undefined): number[] | undefined {
  const parts = text?.trim().replace(/^[<([]|[>)\]]$/g, "").split(/[\s,]+/) ?? [];
  return parts.length === 3 && parts.every((n) => n !== "" && Number.isFinite(Number(n))) ? parts.map(Number) : undefined;
}

async function readTransform(client: WorkbenchClient, name: string): Promise<Transform | { error: string }> {
  try {
    const at = await client.call<{ status: string; message?: string; properties?: { name?: string; value?: string }[] }>(
      "EMCP_WB_ModifyEntity",
      { action: "getWorldTransform", name },
      { tolerateErrorStatus: true }
    );
    const row = (key: string) => (Array.isArray(at.properties) ? at.properties : []).find((p) => p.name === key)?.value;
    const position = vector(row("position"));
    const rotation = vector(row("rotation"));
    const parent = row("parent");
    if (at.status !== "ok" || !position || !rotation) {
      return { error: `the position and angles of "${name}" could not be read (${at.status !== "ok" ? at.message ?? "no value" : `position ${row("position") ?? "none"}, angles ${row("rotation") ?? "none"}`})` };
    }
    if (parent === undefined) return { error: `the handler scripts in Workbench do not say whether "${name}" has a parent; update them with wb_handlers and reload` };
    if (parent !== "(none)") return { error: `"${name}" is a child of "${parent}", so its position is relative and the copy would land elsewhere` };
    const children = row("children");
    if (children === undefined) return { error: `the handler scripts in Workbench do not say whether "${name}" has child entities; update them with wb_handlers and reload` };
    if (children !== "0") return { error: `"${name}" has ${children} child entities, and the export is not known to keep them, so the original is not replaced; use replaceInScene=false to save the prefab only` };
    return { position, rotation };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

async function openWorld(client: WorkbenchClient): Promise<string | { error: string }> {
  try {
    const info = await client.call<{ worldPath?: unknown; entityCount?: unknown; guards?: unknown }>("EMCP_WB_EditorControl", { action: "worldInfo" });
    if (typeof info?.worldPath !== "string" || !info.worldPath) return { error: "the open world could not be read" };
    if (!Number.isInteger(info.entityCount)) return { error: NO_COUNT };
    return info.guards === 1 ? info.worldPath : { error: "the handler scripts in Workbench cannot check a delete; update them with wb_handlers" };
  } catch (e) {
    return { error: `the open world could not be read (${e instanceof Error ? e.message : String(e)})` };
  }
}

async function readLayer(client: WorkbenchClient, entityName: string): Promise<string | { error: string }> {
  try {
    const layer = await client.call<{ status: string; message?: string; layerPath?: string }>("EMCP_WB_Layers", { action: "getEntityLayer", entityName }, { tolerateErrorStatus: true });
    if (layer.status === "ok" && typeof layer.layerPath === "string" && layer.layerPath) return layer.layerPath;
    return { error: `the layer of "${entityName}" in the edited sub-scene could not be read (${layer.message ?? "no layer path"})` };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

const uncertain = (e: unknown) => e instanceof WorkbenchError &&
  (e.code === "API_ERROR" ? e.bareOk === true : !["REFUSED", "HANDLERS_ABSENT", "CONNECTION_REFUSED"].includes(e.code));

const same = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) <= 1e-3);
const text = (v: number[]) => v.join(" ");

export function registerWbEntityDuplicate(
  server: McpServer,
  config: Config,
  client: WorkbenchClient
): void {
  server.registerTool(
    "wb_entity_duplicate",
    {
      description:
        "Duplicate a scene entity (including locked base-game prefab instances) into your mod folder as a new prefab with its own resource GUID. " +
        "Workbench exports the live instance, so the prefab keeps the entity's scene edits (component overrides, its position and angles) over its original prefab. " +
        "With replaceInScene (default) it then places an instance of the new prefab with the original's position, angles and layer, " +
        "and deletes the original only when the copy reads back the same position and angles; otherwise both stay and the reply says so. " +
        "A child entity, or one with child entities, is not replaced. " +
        "The delete check matches the original by name, layer and position, so another entity renamed to that name at the same spot would pass it. " +
        "Use this after placing a base-game prefab in the scene to make it editable.",
      inputSchema: {
        entityName: z
          .string()
          .describe("Name of the entity already placed in the scene (e.g. 'MyM998_01')"),
        destPath: z
          .string()
          .describe(
            "Destination path within your mod folder, relative to the addon root " +
            "(e.g. 'Prefabs/Vehicles/MyCustomM998.et'). Must end in .et"
          ),
        modName: z
          .string()
          .optional()
          .describe(
            "Addon folder name under ENFUSION_PROJECT_PATH or ENFUSION_ADDONS_DIR (e.g. 'MyMod'). " +
            "modName or projectPath is required; writes never default to ENFUSION_DEFAULT_MOD."
          ),
        projectPath: z
          .string()
          .optional()
          .describe("Addon root path, for an addon outside the project path. Wins over modName."),
        replaceInScene: z
          .boolean()
          .default(true)
          .describe(
            "If true (default), place the new prefab where the original stands and delete the original once the copy is verified. " +
            "If false, only save the prefab file without touching the scene."
          ),
      },
    },
    async ({ entityName, destPath, modName, projectPath, replaceInScene }) => {
      const fail = (t: string) => ({ content: [{ type: "text" as const, text: t }], isError: true as const });
      const target = resolveWriteAddon(config, { projectPath, modName });
      if ("error" in target) return fail(target.error);

      let file: string;
      try {
        file = validateProjectPath(target.dir, destPath.replace(/\\/g, "/"));
        assertWritable(config, target.dir, file, `${file}.meta`);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
      let scene: { world: string; original: Transform; layerPath: string } | undefined;
      if (replaceInScene) {
        const refuse = (why: string) => fail(`**Not duplicated**\n- ${why}.\n- Nothing was written. Original entity "${entityName}" was NOT deleted.` + formatConnectionStatus(client));
        const world = await openWorld(client);
        if (typeof world !== "string") return refuse(world.error);
        const original = await readTransform(client, entityName);
        if ("error" in original) return refuse(original.error);
        const layer = await readLayer(client, entityName);
        if (typeof layer !== "string") return refuse(layer.error);
        scene = { world, original, layerPath: layer };
      }
      const created = await createPrefab(client, config, { action: "createTemplate", entityName, templatePath: destPath, projectPath, modName });
      if (created.isError) return created;
      const newGuid = readMetaGuid(`${file}.meta`);
      if (!newGuid) return fail(`The prefab was written to ${file}, but its .meta holds no GUID now. Original entity "${entityName}" was NOT deleted.` + formatConnectionStatus(client));
      const prefabRef = `{${newGuid}}${relative(target.dir, file).replace(/\\/g, "/")}`;
      const saved = [`- Saved to: ${file}`, `- GUID: {${newGuid}}`, `- Reference: ${prefabRef}`];
      if (!scene) {
        return { content: [{ type: "text" as const, text: [`**Prefab saved successfully**`, `- Entity: ${entityName}`, ...saved].join("\n") + formatConnectionStatus(client) }] };
      }
      const { world, original, layerPath } = scene;

      const kept = (heading: string, why: string, ...more: string[]) =>
        fail([`**${heading}**`, ...saved, `- ${why}`, ...more, `- Original entity "${entityName}" was NOT deleted.`].join("\n") + formatConnectionStatus(client));

      let newName: string;
      try {
        const placed = await client.call<{ entityName?: unknown; layerPath?: unknown }>("EMCP_WB_CreateEntity", { prefab: prefabRef, name: `${entityName}_copy`, position: text(original.position), rotation: text(original.rotation), layerPath });
        if (typeof placed?.entityName !== "string" || !placed.entityName) {
          return kept("Copy placed but not verified", "Workbench did not say what the copy is named.", "- Check the world in Workbench and delete the copy you do not want.");
        }
        newName = placed.entityName;
        if (placed.layerPath !== layerPath) {
          return kept("Copy placed but not verified", `"${newName}" was placed on layer ${String(placed.layerPath)}, not ${layerPath}.`, "- Check both in Workbench and delete the one you do not want.");
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return uncertain(e)
          ? kept("Placement not confirmed", `Place error: ${msg}`, `- The copy may still be placed once Workbench answers: check the world before you place ${prefabRef} by hand.`)
          : kept("Prefab saved but placement failed", `Place error: ${msg}`, `- Place it by hand using: ${prefabRef}`);
      }

      const copy = await readTransform(client, newName);
      if ("error" in copy || !same(copy.position, original.position) || !same(copy.rotation, original.rotation)) {
        const at = "error" in copy ? `its transform is not known: ${copy.error}` : `it reads position ${text(copy.position)}, angles ${text(copy.rotation)}`;
        return kept(
          "Copy placed but not verified",
          `"${newName}" was placed; ${at}. The original reads position ${text(original.position)}, angles ${text(original.rotation)}.`,
          `- Check both in Workbench and delete the one you do not want.`
        );
      }
      const still = await openWorld(client);
      if (still !== world) return kept("Copy placed but not verified", `The open world is now ${typeof still === "string" ? still : "unknown"}, not ${world}.`, "- Check both worlds in Workbench.");

      let deleted: { status?: unknown; message?: unknown; deletedName?: unknown; keptName?: unknown } | undefined;
      try {
        deleted = await client.call("EMCP_WB_DeleteEntity", { name: entityName, keepName: newName, expectedWorld: world, expectedPosition: text(original.position) }, { tolerateErrorStatus: true });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const unanswered = uncertain(e);
        return fail(
          [
            unanswered ? `**Copy placed; the delete of the original is not confirmed**` : `**Copy placed; the original was not deleted by this call**`,
            ...saved,
            `- New entity placed as: ${newName}`,
            `- Delete error: ${msg}`,
            unanswered ? `- The delete may still run once Workbench answers: check whether "${entityName}" is gone before deleting it.` : `- Check whether "${entityName}" is still the entity you duplicated, in the same world, before deleting it by hand.`,
          ].join("\n") + formatConnectionStatus(client)
        );
      }

      if (deleted?.status === "error") {
        const why = typeof deleted.message === "string" ? deleted.message : "no reason given";
        return why.startsWith("Not deleted:")
          ? kept("Copy placed, original kept", `Workbench refused the delete: ${why}`, "- Check both in Workbench and delete the one you do not want.")
          : fail([`**Copy placed; the original was not deleted by this call**`, ...saved, `- New entity placed as: ${newName}`, `- Workbench answered: ${why}`, `- Check whether "${entityName}" is still in the world.`].join("\n") + formatConnectionStatus(client));
      }
      if (deleted?.status !== "ok" || deleted.deletedName !== entityName || deleted.keptName !== newName) {
        return fail(
          [
            `**Copy placed, but the delete of the original was not confirmed**`,
            ...saved,
            `- New entity placed as: ${newName}`,
            `- Workbench answered: ${JSON.stringify(deleted ?? null)}`,
            `- Check whether "${entityName}" is gone before deleting it; the handler scripts may need an update with wb_handlers.`,
          ].join("\n") + formatConnectionStatus(client)
        );
      }

      return {
        content: [
          {
            type: "text" as const,
            text: [
              `**Entity duplicated successfully**`,
              `- Original: ${entityName} -> deleted`,
              ...saved,
              `- Placed as: ${newName} at ${text(copy.position)}, angles ${text(copy.rotation)}, layer ${layerPath}`,
              ``,
              `The entity is now editable: it references your mod's prefab, which keeps its scene edits.`,
            ].join("\n") + formatConnectionStatus(client),
          },
        ],
      };
    }
  );
}

function readMetaGuid(metaPath: string): string | null {
  try {
    const content = readFileSync(metaPath, "utf-8");
    const match = content.match(/Name\s+"(?:\{([0-9A-Fa-f]{16})\})[^"]+"/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}
