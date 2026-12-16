import { dirname, isAbsolute } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { argValue } from "../utils/process.js";
import { builtinStatusLines, formatConnectionStatus, handlersMissing, readBuiltinStatus } from "../workbench/status.js";

export function registerWbConnect(server: McpServer, client: WorkbenchClient): void {
  server.registerTool(
    "wb_connect",
    {
      description:
        "Test connection to Arma Reforger Workbench. Returns connection status and current editor mode. Use this to verify Workbench is running with the NET API enabled. " +
        "Workbench's built-in status (scripts compiled, World Editor running) is read first, so a Workbench without the MCP handlers still shows as connected, with the reason they are not loaded. " +
        "HTTP profile sessions do not check for missing handlers yet. Outside HTTP profiles, when the Workbench that answers has stale or missing handler scripts in its project compared with this MCP version, the reply adds a line saying so (nothing is written). " +
        "It also warns about differing handler scripts in another loose addon that Workbench loaded, or says that this was not checked.",
      inputSchema: {},
    },
    async () => {
      const { base, blocked } = await readBuiltinStatus(client);
      if (blocked) return { content: [{ type: "text" as const, text: `**Connection Failed**\n\n${blocked}${formatConnectionStatus(client)}` }], isError: true };
      const baseOnly = (why: string) => ({
        content: [{ type: "text" as const, text: ["**Workbench Connected**\n", "- **Status:** Connected", ...builtinStatusLines(base), `\n${why}`].join("\n") + formatConnectionStatus(client) }],
      });
      try {
        let alive: boolean;
        try {
          alive = await client.ping(true);
        } catch (e) {
          if (!base || !handlersMissing(e)) throw e;
          return baseOnly(e instanceof Error ? e.message : String(e));
        }
        if (!alive && base) return baseOnly(client.handlersHeld ?? "The MCP handlers did not answer a ping; tools that need them will fail.");
        if (!alive) {
          return {
            content: [
              {
                type: "text" as const,
                text: "**Connection Failed**\n\nCould not reach Workbench. Ensure:\n1. Arma Reforger Tools (Workbench) is running; start it with wb_launch after checking that nobody else is using Workbench\n2. NET API is enabled: File > Options > General > Net API\n3. The EnfusionMCP handler addon is loaded in Workbench",
              },
            ],
            isError: true,
          };
        }

        const details = await client.call<Record<string, unknown>>("EMCP_WB_Ping");

        const lines: string[] = [];
        lines.push("**Workbench Connected**\n");
        lines.push(`- **Status:** Connected`, ...builtinStatusLines(base));
        if (details.mode) lines.push(`- **Mode:** ${details.mode}`);
        if (details.message) lines.push(`- **Info:** ${details.message}`);

        const own = await client.ownRun();
        const gproj = own.run && argValue(own.run.cmd, "-gproj");
        if (gproj && isAbsolute(gproj)) {
          try {
            const h = client.handlerFiles(dirname(gproj));
            if (h.stale.length + h.missing.length && h.current.length + h.stale.length) {
              lines.push(
                `\nHandlers in ${dirname(gproj)} differ from this MCP version (${h.stale.length} stale, ${h.missing.length} missing): ` +
                  `run wb_handlers install with the user's OK, then restart Workbench.`
              );
            }
          } catch {}
        }
        for (const line of await client.globalHandlerLines(own)) lines.push(`\n${line}`);

        return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `**Connection Failed**\n\n${msg}\n\nEnsure Workbench is running with NET API enabled (File > Options > General > Net API).${formatConnectionStatus(client)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
