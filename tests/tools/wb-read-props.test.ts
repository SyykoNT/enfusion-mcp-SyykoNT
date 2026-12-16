import { describe, it, expect, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { registerWbReadProps } from "../../src/tools/wb-read-props.js";

type Result = { content: { text: string }[]; isError?: boolean };

function readProps(answer: Record<string, unknown>) {
  const call = vi.fn(async () => answer);
  const client = { state: { connected: true, mode: "edit" }, probeMode: vi.fn(async () => "edit"), call };
  let run: (a: Record<string, unknown>) => Promise<Result> = async () => ({ content: [] });
  registerWbReadProps({ registerTool: (_n: string, _d: unknown, h: typeof run) => (run = h) } as unknown as McpServer, client as unknown as WorkbenchClient);
  return { call, run: (a: Record<string, unknown>) => run(a) };
}

describe("wb_read_props values", () => {
  it("prints the array, the full-precision float, the enum name and the direct flag as the handler sent them", async () => {
    const t = readProps({
      status: "ok", message: "", resource: "Prefabs/Child.et", path: "@MeshObject", className: "MeshObject", varCount: 4,
      m_aNames: ["LODFactors", "Object", "Bias", "SimState"],
      m_aValues: ["5,2,1.5,1,1,1", "Assets/Barrel.xob", "0.123456789", "Collision (1)"],
      m_aDirect: [0, 0, 1, 1],
    });
    const text = (await t.run({ resource: "Prefabs/Child.et", path: "@MeshObject" })).content[0].text;
    expect(t.call).toHaveBeenCalledWith("EMCP_WB_ReadProps", { resource: "Prefabs/Child.et", path: "@MeshObject" });
    expect(text).toContain("**MeshObject**: 4 properties at `Prefabs/Child.et#@MeshObject`");
    expect(text).toContain([
      "- `LODFactors` = 5,2,1.5,1,1,1  *(inherited)*",
      "- `Object` = Assets/Barrel.xob  *(inherited)*",
      "- `Bias` = 0.123456789  *(direct)*",
      "- `SimState` = Collision (1)  *(direct)*",
    ].join("\n"));
    expect(text).not.toContain(String.fromCharCode(0x2014));
  });
});
