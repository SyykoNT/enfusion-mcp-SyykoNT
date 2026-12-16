import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { handlerEvidenceLine, UNKNOWN_HANDLERS } from "../workbench/handler-presence.js";
import { builtinStatusLines, formatConnectionStatus, handlersMissing, readBuiltinStatus } from "../workbench/status.js";

export function registerWbState(server: McpServer, client: WorkbenchClient): void {
  server.registerTool(
    "wb_state",
    {
      description:
        "Get a full snapshot of the current Workbench state. Returns mode (edit/play), entity count, selected entity count and names, terrain bounds, sub-scene, and prefab edit status. " +
        "It reads Workbench's built-in status first (scripts compiled, World Editor running), so it answers without the MCP handlers; the rest needs them. " +
        "HTTP profile sessions do not check for missing handlers yet.",
      inputSchema: {},
    },
    async () => {
      const { base, blocked, refused } = await readBuiltinStatus(client);
      const failed = blocked ?? refused;
      if (failed) return { content: [{ type: "text" as const, text: `Error getting Workbench state: ${failed}${formatConnectionStatus(client)}` }], isError: true };
      try {
        let evidence = UNKNOWN_HANDLERS;
        let result: Record<string, unknown>;
        try {
          result = await client.call<Record<string, unknown>>("EMCP_WB_GetState", {}, { onHandlerEvidence: (e) => (evidence = e) });
        } catch (e) {
          if (!base || !handlersMissing(e)) throw e;
          const lines = ["**Workbench State**\n", ...builtinStatusLines(base), `\n${e instanceof Error ? e.message : String(e)}`];
          return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
        }

        const lines: string[] = ["**Workbench State**\n"];
        lines.push(handlerEvidenceLine(evidence), "Runtime: EMCP_WB_GetState replied.", ...builtinStatusLines(base));

        if (result.mode) lines.push(`- **Mode:** ${result.mode}`);
        if (result.entityCount !== undefined) lines.push(`- **Entity Count:** ${result.entityCount}`);
        if (result.selectedCount !== undefined) lines.push(`- **Selected:** ${result.selectedCount}`);

        if (Array.isArray(result.selectedNames) && result.selectedNames.length > 0) {
          const names = result.selectedNames.filter((n: unknown) => typeof n === "string" && n.length > 0);
          if (names.length > 0) {
            lines.push(`- **Selected Entities:** ${names.join(", ")}`);
          }
        }

        if (result.currentSubScene !== undefined) lines.push(`- **Sub-Scene:** ${result.currentSubScene}`);
        if (result.isPrefabEditMode !== undefined) lines.push(`- **Prefab Edit Mode:** ${result.isPrefabEditMode}`);

        if (result.boundsMin || result.boundsMax) {
          lines.push(`- **Terrain Bounds:** ${result.boundsMin || "?"} to ${result.boundsMax || "?"}`);
        }

        if (result.message) lines.push(`\n${result.message}`);

        return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error getting Workbench state: ${msg}${formatConnectionStatus(client)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
