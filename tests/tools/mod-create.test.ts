import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { SearchEngine } from "../../src/index/search-engine.js";
import type { PatternLibrary } from "../../src/patterns/loader.js";
import { registerMod } from "../../src/tools/mod.js";

type Result = { content: { text: string }[]; isError?: boolean };
const root = mkdtempSync(join(tmpdir(), "emcp-mc-"));
const projects = join(root, "projects");
mkdirSync(join(projects, "Taken"), { recursive: true });
const config = { projectPath: projects, gamePath: join(root, "game"), workbenchPath: join(root, "tools") } as Config;
const clash = {
  scripts: [
    { className: "{PREFIX}_Thing", scriptType: "basic", parentClass: "", methods: [], description: "" },
    { className: "{PREFIX}_Thing", scriptType: "basic", parentClass: "", methods: [], description: "" },
  ],
  configs: [],
  prefabs: [],
};
const single = { scripts: [clash.scripts[0]], configs: [], prefabs: [] };
const patterns = { get: (n: string) => (n === "clash" ? clash : n === "single" ? single : undefined), list: () => ["clash", "single"] } as unknown as PatternLibrary;

let mod!: (args: Record<string, unknown>) => Promise<Result>;
registerMod({ registerTool: (_n: string, _d: unknown, h: typeof mod) => { mod = h; } } as unknown as McpServer, config, {} as SearchEngine, patterns);

describe("mod create refusals", () => {
  it("returns isError and writes nothing for an unknown pattern or a pattern collision", async () => {
    for (const pattern of ["nope", "clash"]) {
      const r = await mod({ action: "create", name: `New_${pattern}`, pattern });
      expect(r.isError).toBe(true);
      expect(existsSync(join(projects, `New_${pattern}`))).toBe(false);
    }
  });

  it("refuses a protected addon name before writing anything", async () => {
    config.protectedAddons = ["Framework"];
    try {
      const r = await mod({ action: "create", name: "framework" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/protected/);
      expect(existsSync(join(projects, "framework"))).toBe(false);
    } finally {
      config.protectedAddons = undefined;
    }
  });

  it("refuses a name whose derived prefix makes an invalid class name, before writing", async () => {
    const r = await mod({ action: "create", name: "1st Recon", pattern: "single" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/1ST_Thing[\s\S]*prefix/);
    expect(existsSync(join(projects, "1st Recon"))).toBe(false);
  });

  it("returns isError for an existing folder", async () => {
    const r = await mod({ action: "create", name: "Taken" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/already exists/);
  });

  it("refuses to create an addon inside an existing addon, at any depth", async () => {
    const outer = join(root, "Outer");
    mkdirSync(join(outer, "Scripts"), { recursive: true });
    writeFileSync(join(outer, "addon.gproj"), "GameProject {\n}\n");
    for (const projectPath of [outer, join(outer, "Scripts")]) {
      const r = await mod({ action: "create", name: "Inner", projectPath });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/is inside the addon .*Outer \(addon\.gproj\)/);
      expect(existsSync(join(projectPath, "Inner"))).toBe(false);
    }
  });

  it("refuses a parent folder inside a forbidden root and creates nothing", async () => {
    const r = await mod({ action: "create", name: "InGame", projectPath: join(root, "game", "addons") });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^Refused: .* is inside/);
    expect(existsSync(join(root, "game"))).toBe(false);
  });
});
