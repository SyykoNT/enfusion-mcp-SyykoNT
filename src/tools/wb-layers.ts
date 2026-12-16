import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { basename, dirname, join } from "node:path";
import { actionArg } from "../utils/action-arg.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { flag } from "../workbench/protocol.js";
import { formatConnectionStatus, ensureMode } from "../workbench/status.js";
import { readWorld, saveRefusal } from "./wb-editor.js";
import type { Config } from "../config.js";

const MUTATING_LAYER_ACTIONS = new Set(["create", "toggleLock", "setActive"]);
const LAYER_NAME = /^[A-Za-z0-9_]{1,64}$/;
const NEW_HANDLER_ACTIONS = new Set(["create", "setActive"]);

export function registerWbLayers(server: McpServer, client: WorkbenchClient, config: Config): void {
  server.registerTool(
    "wb_layers",
    {
      description:
        "Default action: list. Manage layers in the World Editor. create makes a top-level layer in the sub-scene being edited (nested layers made " +
        "through the script API are not saved, so they are not offered); " +
        "it is written to disk on the next wb_save. create is refused, without creating, in a world wb_save would refuse (unnamed, packed, in the game or Tools folders or the Workshop cache), because the layer could never be saved. " +
        "Until a save is confirmed, or the layer file is on disk and the title shows no *, a world open (.ent or .gproj) is refused, and wb_play and a wb_close that does not save add a line that the layer is dropped unsaved. setActive sets the layer new entities go to and confirms it by reading it back. " +
        "getActive reports the current sub-scene and its active layer. " +
        "list shows each layer's ID with its locked and hidden state. isVisible, getInfo and toggleLock take a layer name as list shows it, or its layer ID, in the sub-scene given by subScene; " +
        "an unknown name or ID is an error that names the layers there, and nothing is changed. getInfo adds the active flag and the entity count of that layer in its own sub-scene. " +
        "Entity writes on a locked layer are refused with a reply that says the layer is locked: wb_entity_modify (move, rotate, rename, reparent, property and array changes) on one of its entities, and wb_entity_create into it. " +
        "create, setActive and toggleLock only work in edit mode.",
      inputSchema: {
        action: actionArg(["list", "getActive", "create", "setActive", "isVisible", "getInfo", "toggleLock"], "list")
          .describe("Layer management action to perform"),
        subScene: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Sub-scene index (default: the sub-scene being edited; 0 is the terrain's base world). create and setActive work only in the edited one"),
        layerPath: z
          .string()
          .optional()
          .describe("Layer name as list or create shows it (e.g. 'MISSION'); isVisible, getInfo and toggleLock also take its layer ID (digits, as list shows it). Required for setActive, isVisible, getInfo and toggleLock"),
        name: z
          .string()
          .optional()
          .describe("Layer name for create: 1 to 64 letters, digits or '_' (it becomes the .layer file name)"),
        parentPath: z
          .string()
          .optional()
          .describe("Not supported: nested layers made through the script API are not saved, so any parentPath is refused"),
      },
    },
    async ({ action, subScene, layerPath, name, parentPath }) => {
      const refuse = (text: string) => ({ content: [{ type: "text" as const, text: text + formatConnectionStatus(client) }], isError: true as const });
      if (action === "create") {
        if (parentPath) {
          return refuse("Nested layers are not offered: a layer created under another layer through the script API is not saved (Save() returned false and its entities were lost, live check 2026-11-02). Create a top-level layer. Nothing was changed.");
        }
        if (!name || !LAYER_NAME.test(name)) {
          return refuse(`Layer name must be 1 to 64 letters, digits or '_' (it becomes the .layer file name): "${name ?? ""}". Nothing was changed.`);
        }
      }
      if (MUTATING_LAYER_ACTIONS.has(action)) {
        const modeErr = await ensureMode(client, "edit", `${action} layer`);
        if (modeErr) {
          return { content: [{ type: "text" as const, text: modeErr + formatConnectionStatus(client) }], isError: true };
        }
      }
      let layerFile: string | undefined;
      if (action === "create") {
        const world = await readWorld(client, "Nothing was changed.");
        if ("error" in world) return refuse(world.error);
        const why = saveRefusal(world.info, config);
        if (why) return refuse(`${why.text} A layer created here could not be saved, so none was created. Nothing was changed.`);
        const ent = String(world.info.absPath);
        layerFile = join(dirname(ent), `${basename(ent).replace(/\.ent$/i, "")}_Layers`, `${name}.layer`);
      }
      try {
        const params: Record<string, unknown> = { action };
        if (subScene !== undefined) params.subScene = subScene;
        if (layerPath) params.layerPath = layerPath;
        if (name) params.name = name;

        const result = await client.call<Record<string, unknown>>("EMCP_WB_Layers", params);
        if (action === "create") await client.markLayerCreated(layerFile);

        if (action === "list") {
          const layers = (Array.isArray(result.layers) ? result.layers : []).filter((l) => l?.path || l?.name || typeof l?.layerID === "number");
          if (layers.length === 0) {
            return {
              content: [{ type: "text" as const, text: `**No layers found.**${formatConnectionStatus(client)}` }],
            };
          }

          const lines = [`**Layers** (SubScene ${result.currentSubScene ?? subScene ?? "current"})\n`];
          for (const layer of layers) {
            const l = layer as Record<string, unknown>;
            const path = l.path || `(layer id ${l.layerID})`;
            const flags: string[] = [];
            if (l.path && l.path === result.activeLayer) flags.push("ACTIVE");
            if (flag(l.locked) === true) flags.push("LOCKED");
            if (flag(l.visible) === false) flags.push("HIDDEN");
            const flagStr = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
            const idStr = l.path && typeof l.layerID === "number" ? ` (ID ${l.layerID})` : "";
            lines.push(`- ${path}${idStr}${flagStr}${typeof l.entityCount === "number" ? ` (${l.entityCount} entities)` : ""}`);
          }

          if (result.activeLayer) {
            lines.push(`\nActive layer: **${result.activeLayer}**`);
          }
          if (typeof result.message === "string" && result.message) {
            lines.push(`\n${result.message}`);
          }

          return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
        }

        if (action === "isVisible" || action === "getInfo") {
          const lines = [`**Layer ${result.layerPath || layerPath || result.layerID}**\n`];
          if (result.layerVisible !== undefined) lines.push(`- **Visible:** ${result.layerVisible}`);
          if (result.layerLocked !== undefined) lines.push(`- **Locked:** ${result.layerLocked}`);
          if (result.layerActive !== undefined) lines.push(`- **Active:** ${result.layerActive}`);
          if (result.layerEntityCount !== undefined) lines.push(`- **Entities:** ${result.layerEntityCount} (in this sub-scene)`);
          if (result.layerID !== undefined) lines.push(`- **Layer ID:** ${result.layerID}`);
          return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
        }

        const done = (text: string) => ({ content: [{ type: "text" as const, text: text + formatConnectionStatus(client) }] });
        const active = typeof result.activeLayer === "string" && result.activeLayer ? result.activeLayer : "(not reported: handler out of date)";
        if (action === "getActive") {
          return done(`**Active Layer**\n\n- **Sub-scene:** ${result.currentSubScene}\n- **Active layer:** ${active}`);
        }
        if (action === "create") {
          return done(`**Layer Created**\n\n- **Layer:** ${result.layerPath}\n- **Active layer:** ${active}\n\nWritten to disk on the next wb_save.`);
        }
        if (action === "setActive") {
          return done(`**Active Layer Set**\n\n- **Active layer:** ${active}\n\nNew entities go to this layer.`);
        }

        const message = String(result.message ?? "");
        const prefix = typeof result.layerPath === "string" && result.layerPath ? `Layer ${result.layerPath} ` : "";
        const tail = prefix && message.startsWith(prefix) ? message.slice(prefix.length) : undefined;
        const isUnlocked = tail?.startsWith("unlocked") ? true : tail?.startsWith("locked") ? false : message.includes(" unlocked");
        const above = (tail ?? message).includes("still locked") ? ". A layer above it is still locked, so writes stay refused" : "";
        return done(`**Layer Lock Toggled**\n\nLayer "${result.layerPath || layerPath}" is now ${isUnlocked ? "unlocked" : "locked"}${above}`);
      } catch (e) {
        let msg = e instanceof Error ? e.message : String(e);
        if (msg.startsWith("Unknown action") && NEW_HANDLER_ACTIONS.has(action)) {
          msg = `EMCP_WB_Layers is out of date (it has no ${action}); refresh the handlers (see CHANGELOG). Nothing was changed.`;
        }
        return {
          content: [
            { type: "text" as const, text: `Error managing layers (${action}): ${msg}${formatConnectionStatus(client)}` },
          ],
          isError: true,
        };
      }
    }
  );
}
