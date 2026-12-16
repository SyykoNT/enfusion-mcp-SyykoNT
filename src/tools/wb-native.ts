import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { beBefore } from "../utils/battleye.js";
import { workbenchOwnership } from "../utils/instances.js";
import { helper } from "../watchdog/win-helper.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { loadProfiles, probeWorkbench } from "../workbench/native.js";

export function registerWbNative(server: McpServer, config: Config, client: WorkbenchClient): void {
  const profiles = loadProfiles();
  server.registerTool(
    "wb_native_probe",
    {
      description:
        "Read-only native check of this lane's owned Workbench: matches the exe it was started from (SHA-256 taken by wb_launch) to a shipped profile, reads one known value from its memory and compares it. Writes nothing to any process. Refuses an unknown build, a Workbench this server does not own and a running BattlEye. Windows only.",
      inputSchema: {},
    },
    async () => {
      const r = await probeWorkbench({
        port: config.workbenchPort,
        ownership: (port) => workbenchOwnership(port, { ...client.ownerProbe, profile: config.profile }),
        battleye: () => beBefore(),
        helper,
        profiles,
      });
      return { content: [{ type: "text" as const, text: r.text }], ...(r.ok ? {} : { isError: true }) };
    }
  );
}
