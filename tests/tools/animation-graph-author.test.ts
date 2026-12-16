import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerAnimationGraph } from "../../src/tools/animation-graph.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;

describe("animation_graph author", () => {
  it("references the AST at the addon-relative path it wrote", async () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-ag-"));
    const addon = join(root, "Demo");
    mkdirSync(addon);
    writeFileSync(join(addon, "Demo.gproj"), "GameProject {\n ID \"Demo\"\n}\n");
    let run!: Handler;
    registerAnimationGraph({ registerTool: (_n: string, _d: unknown, h: Handler) => { run = h; } } as unknown as McpServer, { projectPath: root, gamePath: join(root, "game") } as Config);
    const r = await run({ action: "author", vehicleName: "MyTruck", vehicleType: "wheeled", wheelCount: 4, hasTurret: false, hasSuspensionIK: false, hasShockAbsorbers: false, hasSteeringLinkage: false, seatTypes: ["driver"], dialList: [], projectPath: addon });
    expect(r.isError).toBeUndefined();
    expect(existsSync(join(addon, "Assets", "Vehicles", "MyTruck", "workspaces", "MyTruck.ast"))).toBe(true);
    const agr = readFileSync(join(addon, "Assets", "Vehicles", "MyTruck", "workspaces", "MyTruck.agr"), "utf-8");
    expect(agr).toContain(`AnimSetTemplate "{PLACEHOLDER_GUID}Assets/Vehicles/MyTruck/workspaces/MyTruck.ast"`);
  });
});
