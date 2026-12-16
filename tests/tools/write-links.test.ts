import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { registerConfigOverride } from "../../src/tools/config-override.js";
import { registerEconomy } from "../../src/tools/economy.js";
import { registerGameDuplicate } from "../../src/tools/game-duplicate.js";
import { registerConfigCreate } from "../../src/tools/config-create.js";
import { registerLayoutCreate } from "../../src/tools/layout-create.js";
import { registerLayoutRecipe } from "../../src/tools/layout-recipe.js";
import { registerMenuCreate } from "../../src/tools/menu-create.js";
import { registerPrefab } from "../../src/tools/prefab.js";
import { registerScriptCreate } from "../../src/tools/script-create.js";
import { registerGamemodeScaffold } from "../../src/tools/gamemode-scaffold.js";
import { registerBuildingSetup } from "../../src/tools/building-setup.js";
import { registerServerConfig } from "../../src/tools/server-config.js";
import { registerScenarioCreate } from "../../src/tools/scenario-create.js";
import { registerProject } from "../../src/tools/project.js";
import { registerAnimationGraph } from "../../src/tools/animation-graph.js";
import { registerWbEntityDuplicate } from "../../src/tools/wb-entity-duplicate.js";
import { buildTestPak } from "../pak/test-pak.js";

vi.mock("../../src/utils/process.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/process.js")>()), findPids: () => [] }));

const root = mkdtempSync(join(tmpdir(), "emcp-wl-"));
const projects = join(root, "projects");
const game = join(root, "game");
const evil = join(game, "addons", "Evil");
const outside = join(root, "outside");
mkdirSync(projects, { recursive: true });

function record(path: string, guidHex: string): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(path.length + 1);
  return Buffer.concat([len, Buffer.from(path + "\0", "latin1"), Buffer.from([6, 0, 0, 0, 0, 0]), Buffer.from(guidHex, "hex").reverse(), Buffer.alloc(8)]);
}
const XP = "Configs/Campaign/XPRewards.conf";
const data = join(game, "addons", "data");
mkdirSync(join(data, "Configs"), { recursive: true });
mkdirSync(join(data, "Prefabs"), { recursive: true });
writeFileSync(join(data, "Configs", "Base.conf"), "SCR_Foo {\n}\n");
writeFileSync(join(data, "Prefabs", "Src.et"), "GenericEntity {\n}\n");
writeFileSync(join(data, "resourceDatabase.rdb"), Buffer.concat([Buffer.from("FORM\0\0\0\0RDBC"), record("Configs/Base.conf", "E6FC4537B53EA00B"), record(XP, "E6FC4537B53EA00C")]));
writeFileSync(join(data, "data.pak"), buildTestPak([{ path: XP, content: "SCR_XPRewardInfo {\n m_iRewardXP 10\n}\n", compress: false }]));

const config = { projectPath: projects, gamePath: game, workbenchPath: join(root, "tools"), protectedAddons: [] } as unknown as Config;

type Result = { content: { text: string }[]; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<Result>;
const tools: Record<string, Handler> = {};
const server = { registerTool: (name: string, _def: unknown, h: Handler) => { tools[name] = h; } } as unknown as McpServer;
const wb = { state: { connected: true, mode: "edit" }, probeMode: async () => "edit", call: async (m: string) => (m === "EMCP_WB_Prefabs" ? { status: "ok", ancestorPath: "{0123456789ABCDEF}Prefabs/Src.et" } : { status: "ok" }) };
registerConfigOverride(server, config);
registerEconomy(server, config);
registerGameDuplicate(server, config, {} as WorkbenchClient);
registerConfigCreate(server, config);
registerLayoutCreate(server, config);
registerLayoutRecipe(server, config);
registerMenuCreate(server, config);
registerPrefab(server, config);
registerScriptCreate(server, config);
registerGamemodeScaffold(server, config);
registerBuildingSetup(server, config);
registerServerConfig(server, config);
registerScenarioCreate(server, config);
registerProject(server, config);
registerAnimationGraph(server, config);
registerWbEntityDuplicate(server, config, wb as unknown as WorkbenchClient);

const manifest = join(root, "building_manifest.json");
writeFileSync(manifest, JSON.stringify({ building_name: "WL_House", export_root: "", structure: { fbx: "h.fbx", sockets: [] }, parts: [{ name: "wall", type: "wall", socket_prefix: "S", socket_name: "S_1", unique: false, fbx: "w.fbx", phases: [] }] }));

const newAddon = (name: string): string => {
  const dir = join(projects, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "${name}"\n GUID "1234567890ABCDEF"\n}\n`);
  return dir;
};
const listing = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort();

const cases: { shape: string; tool: string; link: string; args: (addon: string) => Record<string, unknown> }[] = [
  { shape: "new file", tool: "script_create", link: "Scripts", args: (a) => ({ className: "WL_Script", scriptType: "component", projectPath: a }) },
  { shape: "new file", tool: "config_create", link: "Configs", args: (a) => ({ configType: "faction", name: "WL_Faction", projectPath: a }) },
  { shape: "new file", tool: "layout_create", link: "UI", args: (a) => ({ name: "WL_Hud", layoutType: "hud", projectPath: a }) },
  { shape: "new file", tool: "layout_recipe", link: "UI", args: (a) => ({ action: "create", recipe: "info_panel", name: "WL_Info", projectPath: a }) },
  { shape: "new file", tool: "gamemode_scaffold", link: "scripts", args: (a) => ({ action: "create", features: ["battle_prep"], projectPath: a }) },
  { shape: "new file", tool: "server_config", link: "", args: (a) => ({ name: "WL", projectPath: a }) },
  { shape: "new folder and files", tool: "menu_create", link: "UI", args: (a) => ({ action: "create", className: "WL_Menu", projectPath: a }) },
  { shape: "new folder and files", tool: "prefab", link: "Prefabs", args: (a) => ({ action: "create", name: "WL_Prefab", prefabType: "generic", projectPath: a }) },
  { shape: "new folder and files", tool: "building_setup", link: "Prefabs", args: (a) => ({ manifestPath: manifest, projectPath: a }) },
  { shape: "new folder and files", tool: "scenario_create_conflict", link: "Missions", args: (a) => ({ scenarioName: "WlScn", worldName: "Arland", projectPath: a, bases: [{ name: "A", position: "1 0 2", faction: "US", type: "MOB" }, { name: "B", position: "3 0 4", faction: "USSR", type: "MOB" }] }) },
  { shape: "new folder and files", tool: "animation_graph", link: "Assets", args: (a) => ({ action: "author", vehicleName: "WL_Car", vehicleType: "wheeled", wheelCount: 4, hasTurret: false, hasSuspensionIK: false, hasShockAbsorbers: false, hasSteeringLinkage: false, seatTypes: ["driver"], dialList: [], projectPath: a }) },
  { shape: "new file", tool: "project", link: "Scripts", args: (a) => ({ action: "write", path: `${basename(a)}/Scripts/WL.c`, content: "x", projectPath: projects }) },
  { shape: "copy", tool: "game_duplicate", link: "Configs", args: (a) => ({ sourcePath: "Configs/Base.conf", destPath: "Configs/Copy.conf", register: false, projectPath: a }) },
  { shape: "copy", tool: "wb_entity_duplicate", link: "Prefabs", args: (a) => ({ entityName: "Barrel_01", destPath: "Prefabs/Copy.et", replaceInScene: false, projectPath: a }) },
  { shape: "override file and .meta", tool: "config_override", link: "Configs", args: (a) => ({ action: "set", path: XP, edits: [{ property: "m_iRewardXP", value: "20" }], projectPath: a }) },
  { shape: "override file and .meta", tool: "economy", link: "Configs", args: (a) => ({ action: "set", category: "xp", multiplier: 2, projectPath: a }) },
];
const linkable = cases.filter((c) => c.link);

describe.each(linkable)("$tool ($shape) through a junction inside the addon", (c) => {
  for (const [label, base, why] of [
    ["a folder inside the game path", evil, /leads to .* which is inside .*game/],
    ["a folder outside the addon that is not forbidden", outside, /leads to .* outside the addon/],
  ] as const) {
    it(`refuses a link to ${label} and writes nothing there`, async () => {
      const target = join(base, c.tool);
      mkdirSync(target, { recursive: true });
      const addon = newAddon(`${c.tool}-${base === evil ? "game" : "out"}`);
      symlinkSync(target, join(addon, c.link), "junction");
      const r = await tools[c.tool](c.args(addon));
      expect(r.content[0].text).toMatch(why);
      expect(r.content[0].text).toMatch(/Refused:/);
      expect(listing(target)).toEqual([]);
    });
  }
});

describe("what a link inside the addon may still do", () => {
  it("script_create refuses a junction to another folder inside the same addon", async () => {
    const addon = newAddon("Inner");
    mkdirSync(join(addon, "RealScripts"));
    symlinkSync(join(addon, "RealScripts"), join(addon, "Scripts"), "junction");
    const r = await tools.script_create({ className: "WL_Inner", scriptType: "component", projectPath: addon });
    expect(r.isError).toBe(true);
    expect(listing(join(addon, "RealScripts"))).toEqual([]);
  });

  it("project write through a junction to another folder inside the same addon", async () => {
    const addon = newAddon("InnerProject");
    mkdirSync(join(addon, "Real"));
    symlinkSync(join(addon, "Real"), join(addon, "Scripts"), "junction");
    const r = await tools.project({ action: "write", path: "InnerProject/Scripts/WL.c", content: "ok", projectPath: projects });
    expect(r.isError).toBeUndefined();
    expect(readFileSync(join(addon, "Real", "WL.c"), "utf-8")).toBe("ok");
  });
});

describe("animation_graph setup step agr", () => {
  it("is refused through a junction to a folder inside the game path, and writes nothing there", async () => {
    const target = join(evil, "anim-setup");
    mkdirSync(target, { recursive: true });
    const addon = newAddon("AnimSetup");
    symlinkSync(target, join(addon, "Assets"), "junction");
    const r = await tools.animation_graph({ action: "setup", step: "agr", vehicleName: "WL_Setup", vehicleType: "wheeled", wheelCount: 4, hasTurret: false, hasSuspensionIK: false, hasShockAbsorbers: false, hasSteeringLinkage: false, seatTypes: ["driver"], dialList: [], projectPath: addon });
    expect(r.content[0].text).toMatch(/Step 1: AGR \+ AST[\s\S]*Refused: .* which is inside/);
    expect(listing(target)).toEqual([]);
  });
});

describe("an overwrite through a junction", () => {
  it("project write leaves an existing file at the link target as it was", async () => {
    const target = join(evil, "overwrite");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "Keep.c"), "keep");
    const addon = newAddon("Overwrite");
    symlinkSync(target, join(addon, "Scripts"), "junction");
    const r = await tools.project({ action: "write", path: "Overwrite/Scripts/Keep.c", content: "changed", projectPath: projects });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Refused: .* which is inside/);
    expect(readFileSync(join(target, "Keep.c"), "utf-8")).toBe("keep");
  });
});

describe("a junction to a folder that does not exist", () => {
  it("script_create is refused, and nothing is created at the missing target", async () => {
    const missing = join(evil, "missing-target");
    const addon = newAddon("Dangling");
    symlinkSync(missing, join(addon, "Scripts"), "junction");
    const r = await tools.script_create({ className: "WL_Dangling", scriptType: "component", projectPath: addon });
    expect(r.content[0].text).toMatch(/Refused: .* leads nowhere/);
    expect(existsSync(missing)).toBe(false);
  });
});

describe("server_config through a symlink named server.json", () => {
  it("is refused and the link target is not created", async (ctx) => {
    const target = join(evil, "server-config.json");
    const addon = newAddon("ServerLink");
    try {
      symlinkSync(target, join(addon, "server.json"), "file");
    } catch (e) {
      ctx.skip(`this platform refused to create a file symlink: ${e instanceof Error ? e.message : String(e)}`);
    }
    const r = await tools.server_config({ name: "WL", projectPath: addon });
    expect(r.content[0].text).toMatch(/Refused: /);
    expect(existsSync(target)).toBe(false);
  });
});
