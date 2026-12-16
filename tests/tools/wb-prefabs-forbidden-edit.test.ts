import { describe, it, expect, vi, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { registerWbPrefabs } from "../../src/tools/wb-prefabs.js";

type Result = { content: { text: string }[]; isError?: boolean };

const root = mkdtempSync(join(tmpdir(), "prefab-forbidden-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const vendor = join(root, "Mine", "Prefabs", "Vendor");
mkdirSync(vendor, { recursive: true });
writeFileSync(join(root, "Mine", "Mine.gproj"), 'GameProject {\n ID "Mine"\n}\n');
writeFileSync(join(vendor, "Crate.et"), "GenericEntity {\n coords 0 0 0\n}\n");
writeFileSync(join(vendor, "Crate.et.meta"), 'MetaFileClass {\n Name "{0123456789ABCDEF}Prefabs/Vendor/Crate.et"\n}\n');

describe("wb_prefabs edits of an existing prefab under ENFUSION_FORBIDDEN_DIRS", () => {
  for (const args of [
    { action: "setValue", propertyKey: "coords", value: "1 2 3" },
    { action: "setArray", componentClass: "X", propertyKey: "m_aItems", value: "[]" },
  ]) {
    it(`${args.action} is refused before Workbench is called`, async () => {
      vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", vendor);
      try {
        const call = vi.fn(async () => ({ status: "ok" }));
        const client = { state: { connected: true, mode: "edit" }, probeMode: vi.fn(async () => "edit"), call };
        let tool!: (a: Record<string, unknown>) => Promise<Result>;
        registerWbPrefabs({ registerTool: (_n: string, _d: unknown, h: typeof tool) => (tool = h) } as unknown as McpServer, client as unknown as WorkbenchClient, { projectPath: root } as Config);
        const r = await tool({ ...args, projectPath: join(root, "Mine"), prefabPath: "Prefabs/Vendor/Crate.et" });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toContain("ENFUSION_FORBIDDEN_DIRS");
        expect(call).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });
  }

  it("listArrayItems still reads there, as before", async () => {
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", vendor);
    try {
      const client = { state: { connected: true, mode: "edit" }, probeMode: vi.fn(async () => "edit"), call: vi.fn(async () => ({ status: "ok" })) };
      let tool!: (a: Record<string, unknown>) => Promise<Result>;
      registerWbPrefabs({ registerTool: (_n: string, _d: unknown, h: typeof tool) => (tool = h) } as unknown as McpServer, client as unknown as WorkbenchClient, { projectPath: root } as Config);
      const r = await tool({ action: "listArrayItems", componentClass: "X", propertyKey: "m_aItems", projectPath: join(root, "Mine"), prefabPath: "Prefabs/Vendor/Crate.et" });
      expect(r.content[0].text).not.toContain("ENFUSION_FORBIDDEN_DIRS");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
