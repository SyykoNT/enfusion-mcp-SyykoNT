import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { formatConnectionStatus, ensureMode } from "../workbench/status.js";

export function registerWbLocalization(server: McpServer, client: WorkbenchClient): void {
  server.registerTool(
    "wb_localization",
    {
      description:
        "Default action: getTable. Manage localization entries in the Workbench Localization Editor. Insert, delete, or modify string table entries, or list the localization table (the first 500 entries, with the table's real size).",
      inputSchema: {
        action: actionArg(["insert", "delete", "modify", "getTable", "listLanguages"], "getTable")
          .describe(
            "Action: insert (add new entry), delete (remove entry), modify (update entry), getTable (list the first 500 entries), listLanguages (list available language columns)"
          ),
        itemId: z
          .string()
          .optional()
          .describe("Localization item ID / key (required for insert, delete, modify)"),
        property: z
          .string()
          .optional()
          .describe("Property to modify (e.g., 'en_us', 'target', 'comment')"),
        value: z
          .string()
          .optional()
          .describe("modify: the value to set; pass \"\" to clear. Not taken by insert, which creates the entry empty: set its text with modify afterwards"),
      },
    },
    async ({ action, itemId, property, value }) => {
      try {
        const MUTATING_ACTIONS = ["insert", "delete", "modify"];
        if (MUTATING_ACTIONS.includes(action)) {
          const modeErr = await ensureMode(client, "edit", `${action} localization entry`);
          if (modeErr) {
            return { content: [{ type: "text" as const, text: modeErr + formatConnectionStatus(client) }], isError: true };
          }
        }

        if ((action === "insert" || action === "delete" || action === "modify") && !itemId) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: \`itemId\` is required for the "${action}" action.`,
              },
            ],
            isError: true,
          };
        }

        if (action === "insert" && value !== undefined) {
          return {
            content: [{ type: "text" as const, text: "Error: insert creates the entry empty and does not take `value`. Call insert without value, then modify with itemId, property (for example 'en_us') and value. Nothing was inserted." }],
            isError: true,
          };
        }

        if (action === "modify" && value === undefined) {
          return {
            content: [{ type: "text" as const, text: 'Error: `value` is required for the modify action. To clear the entry, pass value: "" explicitly.' }],
            isError: true,
          };
        }

        if (action === "modify" && !property) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Error: `property` is required for the modify action.",
              },
            ],
            isError: true,
          };
        }

        const params: Record<string, unknown> = { action };
        if (itemId) params.itemId = itemId;
        if (property) params.property = property;
        if (value !== undefined) params.value = value;

        const result = await client.call<Record<string, unknown>>("EMCP_WB_Localization", params);

        if (action === "getTable") {
          const entries = (Array.isArray(result.entries) ? result.entries : []).filter((e) => !!e && typeof e === "object" && Object.keys(e).length > 0);
          if (entries.length === 0) {
            return {
              content: [
                { type: "text" as const, text: `**Localization Table:** Empty (no entries)${formatConnectionStatus(client)}` },
              ],
            };
          }

          const total = typeof result.tableItemCount === "number" ? result.tableItemCount : entries.length;
          const lines = [total > entries.length
            ? `**Localization Table** (${total} entries; only the first ${entries.length} are listed, the handler stops at 500 and the rest cannot be listed here)\n`
            : `**Localization Table** (${entries.length} entries)\n`];
          lines.push("| ID | en_us | Target |");
          lines.push("|---|---|---|");
          for (const entry of entries) {
            const e = entry as Record<string, unknown>;
            const id = e.id || e.itemId || "?";
            const enUs = e.en_us || e.source || "";
            const target = e.target || "";
            lines.push(`| ${id} | ${enUs} | ${target} |`);
          }

          return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
        }

        if (action === "listLanguages") {
          const langs = Array.isArray(result.languages) ? result.languages : [];
          if (langs.length === 0) {
            return {
              content: [{ type: "text" as const, text: `**No language columns detected.**\n\n${result.message || ""}${formatConnectionStatus(client)}` }],
            };
          }
          return {
            content: [{
              type: "text" as const,
              text: `**Language Columns** (${langs.length})\n\n${(langs as unknown[]).map((l) => `- ${l}`).join("\n")}${formatConnectionStatus(client)}`,
            }],
          };
        }

        const actionLabels: Record<string, string> = {
          insert: `Inserted localization entry: **${itemId}**`,
          delete: `Deleted localization entry: **${itemId}**`,
          modify: `Modified **${itemId}**.${property} = "${value || ""}"`,
        };

        return {
          content: [
            {
              type: "text" as const,
              text: `**Localization Updated**\n\n${actionLabels[action]}${result.message ? `\n${result.message}` : ""}${formatConnectionStatus(client)}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error in localization (${action}): ${msg}${formatConnectionStatus(client)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
