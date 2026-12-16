import { describe, it, expect, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { registerScenarioTools } from "../../src/tools/wb-scenario.js";

type Result = { content: { text: string }[]; isError?: boolean };

describe("scenario_create base and objective refuse dryRun", () => {
  it.each([
    { type: "base", baseName: "Alpha", baseFaction: "US", position: "100 0 200", patrolCount: 0, dryRun: true },
    { type: "objective", taskType: "kill", taskName: "T", description: "d", targetPrefab: "{0123456789ABCDEF}P/C.et", aiGroupPrefab: "{0123456789ABCDEF}P/G.et", position: "1 0 1", dryRun: true },
  ])("$type with dryRun is refused before any call", async (args) => {
    const call = vi.fn(async () => ({ status: "ok", mode: "edit" }));
    const client = { state: { connected: true, mode: "edit" }, probeMode: vi.fn(async () => "edit"), call, rawCall: call };
    const tools: Record<string, (a: Record<string, unknown>) => Promise<Result>> = {};
    registerScenarioTools({ registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<Result>) => (tools[n] = h) } as unknown as McpServer, client as unknown as WorkbenchClient, { coalitionTools: true } as Config);
    const r = await tools.scenario_create(args);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("dryRun");
    expect(call).not.toHaveBeenCalled();
  });
});
