import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import { existsSync } from "node:fs";
import { writeNewFiles } from "../utils/write-new-files.js";
import { resolve, join } from "node:path";
import type { Config } from "../config.js";
import { resolveWriteAddon } from "../utils/game-paths.js";
import { assertWritable } from "../utils/safe-path.js";
import { gamemodeRecipeLoader } from "../templates/gamemode-recipe-loader.js";
import { composeGamemode } from "../templates/gamemode-recipe.js";

const OUTPUT_SUBDIR = "scripts/Game/GameMode";
const OUTPUT_FILE = "SCR_GameModeCampaign_modded.c";

export function registerGamemodeScaffold(server: McpServer, config: Config): void {
  server.registerTool(
    "gamemode_scaffold",
    {
      description:
        "Default action: list. Scaffold a modded SCR_GameModeCampaign for Conflict by composing cookbook-verified feature recipes (battle_prep, seeding, scaled_respawn, auto_load_save, spawn_validation, ambient_ai, rank_persistence, ...). Features that override the same method are merged into one override. Use action 'list' to see features; action 'create' with a features[] array to write scripts/Game/GameMode/SCR_GameModeCampaign_modded.c.",
      inputSchema: {
        action: actionArg(["list", "create"], "list")
          .describe("'list' (default) shows available features; 'create' writes the modded gamemode file."),
        features: z
          .array(z.string())
          .optional()
          .describe("Feature ids to compose (required for 'create'), e.g. ['battle_prep','auto_load_save']."),
        description: z
          .string()
          .optional()
          .describe("Optional header comment for the generated file."),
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
    async ({ action, features, description, projectPath, modName }) => {
      try {
        if (action === "list") {
          const list = gamemodeRecipeLoader.listFeatures();
          if (list.length === 0) {
            return { content: [{ type: "text", text: "No gamemode features found. Check data/recipes/gamemode/." }] };
          }
          const lines = list.map((f) => `- ${f.id} (${f.category}), ${f.name}: ${f.description}`);
          return { content: [{ type: "text", text: `Available gamemode features:\n\n${lines.join("\n")}` }] };
        }

        if (!features || features.length === 0) {
          return {
            content: [{ type: "text", text: "Error: 'features' (non-empty array) is required for create. Use action 'list'." }],
            isError: true,
          };
        }

        const loaded = gamemodeRecipeLoader.getFeatures(features);
        const composed = composeGamemode(loaded, { description });

        const notes = composed.notes.length > 0
          ? "\n\nLayer/prefab follow-up:\n" + composed.notes.map((n) => `[ ] ${n}`).join("\n")
          : "";

        const target = resolveWriteAddon(config, { projectPath, modName });
        if (!("error" in target)) {
          const targetDir = resolve(target.dir, OUTPUT_SUBDIR);
          const targetPath = join(targetDir, OUTPUT_FILE);

          if (config.profile === undefined && existsSync(targetPath)) {
            assertWritable(config, target.dir, targetPath);
            return {
              content: [{
                type: "text",
                text: `File already exists: ${OUTPUT_SUBDIR}/${OUTPUT_FILE}\n\nGenerated content (not written; merge manually):\n\n\`\`\`c\n${composed.code}\n\`\`\`${notes}`,
              }],
            };
          }

          await writeNewFiles(config, target.dir, [{ path: targetPath, content: composed.code }]);
          return {
            content: [{
              type: "text",
              text: `Gamemode scaffold created: ${OUTPUT_SUBDIR}/${OUTPUT_FILE}\n\n\`\`\`c\n${composed.code}\n\`\`\`${notes}`,
            }],
          };
        }

        return {
          content: [{
            type: "text",
            text: `${target.error}\n\nGenerated gamemode scaffold (not written):\n\n\`\`\`c\n${composed.code}\n\`\`\`${notes}`,
          }],
          isError: true,
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
      }
    }
  );
}
