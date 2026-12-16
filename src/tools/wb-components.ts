import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { formatConnectionStatus, ensureMode } from "../workbench/status.js";

export function registerWbComponent(server: McpServer, client: WorkbenchClient): void {
  server.registerTool(
    "wb_component",
    {
      description:
        "Default action: list. Manage components on an entity in the World Editor. Add, remove, or list components attached to an entity. Add/remove only work in edit mode.",
      inputSchema: {
        entityName: z.string().describe("Name of the target entity"),
        action: actionArg(["add", "remove", "list"], "list")
          .describe("Action to perform: add a new component, remove an existing one, or list all components"),
        componentClass: z
          .string()
          .optional()
          .describe("Component class name (required for add/remove, e.g., 'RigidBody', 'MeshObject')"),
        componentIndex: z
          .number()
          .optional()
          .describe("Component index for removal when multiple components of the same class exist"),
      },
    },
    async ({ entityName, action, componentClass, componentIndex }) => {
      if (action === "add" || action === "remove") {
        const modeErr = await ensureMode(client, "edit", `${action} component`);
        if (modeErr) {
          return { content: [{ type: "text" as const, text: modeErr + formatConnectionStatus(client) }], isError: true };
        }
      }
      try {
        if ((action === "add" || action === "remove") && !componentClass) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: \`componentClass\` is required for the "${action}" action.`,
              },
            ],
            isError: true,
          };
        }

        if (action === "remove" && componentIndex !== undefined && componentIndex !== -1) {
          const listed = await client.call<Record<string, unknown>>("EMCP_WB_Components", { entityName, action: "list" });
          const row = (Array.isArray(listed.components) ? listed.components : []).find((c) => c?.index === componentIndex);
          if (row?.className !== componentClass) {
            const why = row ? `The component at index ${componentIndex} is ${row.className}, not ${componentClass}.` : `componentIndex ${componentIndex} is out of range for "${entityName}".`;
            return { content: [{ type: "text" as const, text: `Error: ${why} Nothing was removed. List the components again for the current indexes.${formatConnectionStatus(client)}` }], isError: true };
          }
        }

        const params: Record<string, unknown> = { entityName, action };
        if (componentClass) params.componentClass = componentClass;
        if (componentIndex !== undefined) params.componentIndex = componentIndex;

        const result = await client.call<Record<string, unknown>>("EMCP_WB_Components", params);

        if (action === "list") {
          const components = (Array.isArray(result.components) ? result.components : []).filter((c) => c?.className || c?.type);
          if (components.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `**${entityName}** has no components.${formatConnectionStatus(client)}`,
                },
              ],
            };
          }

          const lines = [`**Components on ${entityName}** (${components.length})\n`];
          for (let i = 0; i < components.length; i++) {
            const comp = components[i] as Record<string, unknown>;
            const className = comp.className || comp.type || "Unknown";
            const props = comp.propertyCount ? ` (${comp.propertyCount} properties)` : "";
            lines.push(`${typeof comp.index === "number" ? comp.index : i}. **${className}**${props}`);
          }
          return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
        }

        const actionLabel = action === "add" ? "Added" : "Removed";
        return {
          content: [
            {
              type: "text" as const,
              text: `**Component ${actionLabel}**\n\n- **Entity:** ${entityName}\n- **Component:** ${componentClass}${result.message ? `\n- **Note:** ${result.message}` : ""}${formatConnectionStatus(client)}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error managing component on "${entityName}": ${msg}${formatConnectionStatus(client)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
