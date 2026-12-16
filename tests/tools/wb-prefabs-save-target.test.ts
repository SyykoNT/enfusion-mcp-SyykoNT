import { describe, it, expect, vi, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { registerWbPrefabs } from "../../src/tools/wb-prefabs.js";

type Result = { content: { text: string }[]; isError?: boolean };

const root = mkdtempSync(join(tmpdir(), "prefab-save-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
for (const name of ["Library", "Mine"]) {
  mkdirSync(join(root, name, "Prefabs"), { recursive: true });
  writeFileSync(join(root, name, `${name}.gproj`), `GameProject {\n ID "${name}"\n}\n`);
}
const config = { projectPath: root, protectedAddons: ["Library"] } as Config;

async function save(ancestorFile: string | undefined) {
  const call = vi.fn(async (_f: string, p: Record<string, unknown>) =>
    p.action === "getAncestor" ? { status: "ok", ancestorPath: "{0123456789ABCDEF}Prefabs/Crate.et", ...(ancestorFile ? { ancestorFile } : {}) } : { status: "ok" });
  const client = { state: { connected: true, mode: "edit" }, probeMode: vi.fn(async () => "edit"), call };
  let tool!: (a: Record<string, unknown>) => Promise<Result>;
  registerWbPrefabs({ registerTool: (_n: string, _d: unknown, h: typeof tool) => (tool = h) } as unknown as McpServer, client as unknown as WorkbenchClient, config);
  const r = await tool({ action: "save", entityName: "Crate01" });
  return { r, saved: call.mock.calls.some(([, p]) => p.action === "save") };
}

describe("wb_prefabs save by entityName checks the prefab file first", () => {
  it("refuses a prefab inside a protected addon and sends no save", async () => {
    const { r, saved } = await save(join(root, "Library", "Prefabs", "Crate.et"));
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("protected addon");
    expect(saved).toBe(false);
  });

  it("refuses a prefab under ENFUSION_FORBIDDEN_DIRS", async () => {
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", join(root, "Mine", "Prefabs"));
    try {
      const { r, saved } = await save(join(root, "Mine", "Prefabs", "Crate.et"));
      expect(r.isError).toBe(true);
      expect(saved).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses when the prefab file cannot be resolved", async () => {
    const { r, saved } = await save(undefined);
    expect(r.isError).toBe(true);
    expect(saved).toBe(false);
    expect(JSON.stringify(r)).toContain("The handler scripts in Workbench may be older than this build; update them with wb_handlers.");
  });

  it("saves a prefab in a writable addon", async () => {
    const { r, saved } = await save(join(root, "Mine", "Prefabs", "Crate.et"));
    expect(r.isError).toBeUndefined();
    expect(saved).toBe(true);
  });
});

describe("wb_prefabs save binds the save to the checked prefab", () => {
  it("sends the checked ancestor with the save request", async () => {
    const call = vi.fn(async (_f: string, p: Record<string, unknown>) =>
      p.action === "getAncestor" ? { status: "ok", ancestorPath: "{0123456789ABCDEF}Prefabs/Crate.et", ancestorFile: join(root, "Mine", "Prefabs", "Crate.et") } : { status: "ok" });
    const client = { state: { connected: true, mode: "edit" }, probeMode: vi.fn(async () => "edit"), call };
    let tool!: (a: Record<string, unknown>) => Promise<Result>;
    registerWbPrefabs({ registerTool: (_n: string, _d: unknown, h: typeof tool) => (tool = h) } as unknown as McpServer, client as unknown as WorkbenchClient, config);
    await tool({ action: "save", entityName: "Crate01" });
    expect(call.mock.calls.find(([, p]) => p.action === "save")?.[1]).toMatchObject({ ancestor: "{0123456789ABCDEF}Prefabs/Crate.et" });
  });

  it("the handler refuses a save whose entity now has another ancestor", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Prefabs.c", import.meta.url), "utf8");
    const save = source.slice(source.indexOf('else if (req.action == "save")'), source.indexOf('else if (req.action == "getAncestor")'));
    expect(save).toMatch(/req\.ancestor != ""[\s\S]*GetAncestor\(\)[\s\S]*Nothing was saved[\s\S]*SaveEntityTemplate/);
  });
});
