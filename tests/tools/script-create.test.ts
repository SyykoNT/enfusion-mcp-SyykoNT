import { afterEach, describe, it, expect, vi } from "vitest";
import { findPids } from "../../src/utils/process.js";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerScriptCreate } from "../../src/tools/script-create.js";
import type { SearchEngine } from "../../src/index/search-engine.js";

vi.mock("../../src/utils/process.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/process.js")>()), findPids: vi.fn((): number[] => []) }));

type Result = { content: { text: string }[]; isError?: boolean };
const root = mkdtempSync(join(tmpdir(), "emcp-sc-"));
const addonDir = join(root, "TestAddon");
mkdirSync(addonDir);
writeFileSync(join(addonDir, "addon.gproj"), `GameProject {\n ID "TestAddon"\n}\n`);
const config = { projectPath: join(root, "projects"), gamePath: join(root, "game"), workbenchPath: join(root, "tools") } as Config;
let create!: (args: Record<string, unknown>) => Promise<Result>;
registerScriptCreate({ registerTool: (_n: string, _d: unknown, h: typeof create) => { create = h; } } as unknown as McpServer, config);

describe("script_create", () => {
  it("refuses without a target, returns the code and writes nothing", async () => {
    const r = await create({ className: "SDI2_Test", scriptType: "component" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^No target addon[\s\S]*Generated code \(not written\)[\s\S]*class SDI2_Test : ScriptComponent/);
    expect(readdirSync(root)).toEqual(["TestAddon"]);
  });

  it("refuses a method without return type and arguments and writes nothing", async () => {
    for (const method of ["OnPostInit", "override OnPostInit", "OnPostInit(IEntity owner)", "void OnPostInit", "void OnPostInit(", "void OnPostInit((IEntity owner)"]) {
      const r = await create({ className: "SDI2_Bare", scriptType: "component", methods: [method], projectPath: addonDir });
      expect(r.isError, method).toBe(true);
      expect(r.content[0].text).toContain("needs its full signature");
    }
    expect(readdirSync(addonDir)).toEqual(["addon.gproj"]);
  });

  it("refuses a folder without .gproj", async () => {
    const r = await create({ className: "SDI2_Test", scriptType: "component", projectPath: root });
    expect(r.content[0].text).toMatch(/^Not an addon/);
  });

  const share = `\\\\localhost\\${root[0]}$\\`;
  it.skipIf(process.platform !== "win32" || !existsSync(share))("refuses the addon given as a UNC path and writes nothing", async () => {
    const unc = share + addonDir.slice(3);
    const r = await create({ className: "SDI2_Unc", scriptType: "component", projectPath: unc });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^Refused: .*network share or device path/);
    expect(existsSync(join(addonDir, "Scripts"))).toBe(false);
  });

  it("writes into the addon's Scripts/Game without a BOM and never overwrites", async () => {
    const r = await create({ className: "SDI2_Test", scriptType: "component", projectPath: addonDir });
    expect(r.isError).toBeUndefined();
    const file = join(addonDir, "Scripts", "Game", "SDI2_Test.c");
    const bytes = readFileSync(file);
    expect([...bytes.subarray(0, 3)]).not.toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.toString("utf-8")).toContain("SetEventMask(owner, EntityEvent.INIT);");

    writeFileSync(file, "keep");
    const again = await create({ className: "SDI2_Test", scriptType: "component", projectPath: addonDir });
    expect(again.content[0].text).toMatch(/^File already exists/);
    expect(readFileSync(file, "utf-8")).toBe("keep");
  });

  it("rejects an attribute with a bad type", async () => {
    const r = await create({ className: "SDI2_A", scriptType: "component", projectPath: addonDir, attributes: [{ type: "float; int", name: "m_f" }] });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Invalid attribute type/);
  });
});

describe("script_create with a renamed Workbench running", () => {
  afterEach(() => { vi.mocked(findPids).mockReturnValue([]); });
  it.each<[string, string[] | undefined, boolean]>([
    ["named in the lanes file", ["D:\\WB2\\MyWorkbench.exe"], true],
    ["not named", undefined, false],
  ])("warns about Play only when it is %s", async (_name, workbenchLaneExes, warns) => {
    vi.mocked(findPids).mockImplementation((image) => (image === "MyWorkbench.exe" ? [42] : []));
    let h!: typeof create;
    registerScriptCreate({ registerTool: (_n: string, _d: unknown, f: typeof create) => { h = f; } } as unknown as McpServer, { ...config, workbenchLaneExes });
    const r = await h({ className: `SDI2_W${warns ? 1 : 0}`, scriptType: "component", projectPath: addonDir });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text.includes("Workbench is open: it auto-rebuilds")).toBe(warns);
  });
});

describe("script_create parent-method lookup", () => {
  const engine = {
    getClass: () => ({
      methods: [
        { name: "OnGameEnd", signature: "void OnGameEnd ()" },
        { name: "CanBePerformedScript", signature: "bool CanBePerformedScript (IEntity user)" },
        { name: "GetName", signature: "string GetName ()" },
        { name: "OnProto", signature: "proto external void OnProto ()" },
      ],
    }),
  } as unknown as SearchEngine;
  let gen!: (args: Record<string, unknown>) => Promise<Result>;
  registerScriptCreate({ registerTool: (_n: string, _d: unknown, h: typeof gen) => { gen = h; } } as unknown as McpServer, config, engine);
  const code = async (scriptType: string) => (await gen({ className: "SDI2_L", scriptType, parentClass: "P" })).content[0].text;

  it("stubs hooks from the index for modded and gamemode only", async () => {
    for (const t of ["modded", "gamemode"]) {
      const c = await code(t);
      expect(c, t).toContain("OnGameEnd");
      expect(c, t).toContain("return super.CanBePerformedScript(user);");
      expect(c, t).not.toMatch(/GetName|OnProto/);
    }
  });

  it("keeps the template stubs for action, component and entity", async () => {
    expect(await code("action")).toContain("PerformAction");
    for (const t of ["action", "component", "entity"]) expect(await code(t), t).not.toContain("OnGameEnd");
  });
});
