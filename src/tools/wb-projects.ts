import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isAbsolute } from "node:path";
import type { Config } from "../config.js";
import { resolveAddonTarget } from "../pak/stack.js";
import { sameRealPath } from "../utils/safe-path.js";
import { actionArg } from "../utils/action-arg.js";
import { gprojOpenRefusal, laneGate, isProjectPath, isWorldPath, type WorkbenchClient } from "../workbench/client.js";
import { formatConnectionStatus } from "../workbench/status.js";

export function registerWbProjects(server: McpServer, client: WorkbenchClient, config: Config): void {
  server.registerTool(
    "wb_projects",
    {
      description:
        "Default action: list. Query project information from the Workbench. List all loaded addon projects, locate a specific project by name, or open a world (.ent) in the World Editor. " +
        "A .gproj is refused before anything is sent: opening a project file this way does not load a project in Workbench 1.9 (it is refused and leaves the world unstable, or opens the modal Project Settings window); start Workbench on that project with wb_launch instead. " +
        "Opening a .ent while the current world has unsaved changes makes Workbench ask \"Loading world\" (Yes/No/Cancel), and that dialog blocks every MCP call until a person answers it, so open refuses then " +
        "(local Workbench on Windows only; it opens with a warning when it cannot check). A layer this MCP created with wb_layers counts as unsaved until a save is confirmed or its .layer file is on disk and the title shows no *. Run wb_save first, or let the user discard the changes in Workbench.",
      inputSchema: {
        action: actionArg(["list", "locate", "open"], "list")
          .describe("Action: list (all loaded projects), locate (find specific project path), or open (open a .ent world; a .gproj is refused, use wb_launch)"),
        name: z
          .string()
          .optional()
          .describe("Addon name, ID, GUID or folder path to locate (required for locate action), or .ent world path (required for open action)"),
      },
    },
    async ({ action, name }) => {
      const held = action === "open" && name && !isProjectPath(name) ? await laneGate(client) : undefined;
      if (held) return { content: [{ type: "text" as const, text: held }], isError: true };
      let warn = "";
      try {
        if (action === "open") {
          if (!name) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "Error: `name` is required for the open action. Provide the .gproj file path or addon name.",
                },
              ],
              isError: true,
            };
          }

          if (isProjectPath(name)) return { content: [{ type: "text" as const, text: gprojOpenRefusal(name, "wb_projects open") }], isError: true };

          const guard = isWorldPath(name) ? await client.checkWorldOpen(name) : undefined;
          if (guard && "refuse" in guard) return { content: [{ type: "text" as const, text: guard.refuse }], isError: true };
          if (guard) warn = `\n\n${guard.warn}`;

          const result = await client.call<Record<string, unknown>>("EMCP_WB_EditorControl", {
            action: "openResource",
            path: name,
          });

          return {
            content: [
              {
                type: "text" as const,
                text: `**Project Opened**\n\nLoaded: ${name}${result.message ? `\n${result.message}` : ""}${warn}${formatConnectionStatus(client)}`,
              },
            ],
          };
        }

        if (action === "locate") {
          if (!name) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "Error: `name` is required for the locate action.",
                },
              ],
              isError: true,
            };
          }

          const { root, shadowed } = resolveAddonTarget(config, name);
          const answers: string[] = [];
          for (const folder of isAbsolute(name) ? [root] : [root, ...shadowed]) {
            const result = await client.call<Record<string, unknown>>("LocateProject", { path: `${folder.replace(/\\/g, "/")}/` }, { tolerateErrorStatus: true });
            if (String(result.status).toUpperCase() !== "OK") {
              answers.push(`- ${folder}: ${result.message || "Workbench gave no reason"}`);
            } else if (!sameRealPath(String(result.projectPath), folder)) {
              answers.push(`- ${folder}: Workbench names the addon ${result.projectName} at ${result.projectPath} instead`);
            } else {
              return {
                content: [{ type: "text" as const, text: `**Project Located**\n\n- **Name:** ${result.projectName}\n- **Path:** ${result.projectPath}${formatConnectionStatus(client)}` }],
              };
            }
          }
          return {
            content: [{ type: "text" as const, text: `**Workbench did not locate ${name}**\n\n${answers.join("\n")}\n\nUse action list for the loaded addons.${formatConnectionStatus(client)}` }],
            isError: true,
          };
        }

        const result = await client.call<Record<string, unknown>>("GetLoadedProjects");

        const projects = [result["Loaded Projects"], result.projects, result.addons].find(Array.isArray) ?? [];

        if (projects.length === 0) {
          return {
            content: [
              { type: "text" as const, text: `**No projects loaded** in Workbench.${formatConnectionStatus(client)}` },
            ],
          };
        }

        const lines = [`**Loaded Projects** (${projects.length})\n`];
        for (const proj of projects) {
          if (typeof proj === "string") {
            lines.push(`- ${proj}`);
          } else {
            const p = proj as Record<string, unknown>;
            const pName = p.name || p.id || "(unnamed)";
            const pPath = p.path ? ` - ${p.path}` : "";
            const pGuid = p.guid ? ` (${p.guid})` : "";
            lines.push(`- **${pName}**${pPath}${pGuid}`);
          }
        }

        return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error querying projects (${action}): ${msg}${warn}${formatConnectionStatus(client)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
