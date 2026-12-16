import { afterAll, describe, it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Config } from "../../src/config.js";
import type { SearchEngine } from "../../src/index/search-engine.js";
import type { PatternLibrary } from "../../src/patterns/loader.js";
import { WorkbenchClient } from "../../src/workbench/client.js";
import { oneLineToolErrors } from "../../src/utils/action-arg.js";
import { makeProjects } from "../coalition/fixture.js";
import { LINE_BREAKS, expectNoLineBreak } from "../utils/no-line-break.js";
import { makeFakeStack } from "../pak/fake-stack.js";
import { registerAddonGitGuard } from "../../src/tools/addon-git-guard.js";
import { registerAnimationGraph } from "../../src/tools/animation-graph.js";
import { registerConfigOverride } from "../../src/tools/config-override.js";
import { registerEconomy } from "../../src/tools/economy.js";
import { registerGame } from "../../src/tools/game.js";
import { registerGamemodeScaffold } from "../../src/tools/gamemode-scaffold.js";
import { registerLayoutRecipe } from "../../src/tools/layout-recipe.js";
import { registerLogWatch } from "../../src/tools/log-watch.js";
import { registerMenuCreate } from "../../src/tools/menu-create.js";
import { registerMod } from "../../src/tools/mod.js";
import { registerMissionNames } from "../../src/tools/mission-names.js";
import { registerMissionServer } from "../../src/tools/mission-server.js";
import { registerPrefab } from "../../src/tools/prefab.js";
import { registerProject } from "../../src/tools/project.js";
import { registerResourceResolve } from "../../src/tools/resource-resolve.js";
import { registerAudioInspect } from "../../src/tools/audio-inspect.js";
import { registerServer } from "../../src/tools/server.js";
import type { ControlsDeps } from "../../src/tools/wb-controls.js";
import { registerWbClipboard } from "../../src/tools/wb-clipboard.js";
import { registerWbComponent } from "../../src/tools/wb-components.js";
import { registerWbEditorTools } from "../../src/tools/wb-editor.js";
import { registerWbEntityTools } from "../../src/tools/wb-entities.js";
import { registerWbLaunch } from "../../src/tools/wb-launch.js";
import { registerWbLayers } from "../../src/tools/wb-layers.js";
import { registerWbLocalization } from "../../src/tools/wb-localization.js";
import { registerWbPrefabs } from "../../src/tools/wb-prefabs.js";
import { registerWbProjects } from "../../src/tools/wb-projects.js";
import { registerWbResources } from "../../src/tools/wb-resources.js";
import { registerWbScriptEditor } from "../../src/tools/wb-script-editor.js";
import { registerWbTerrain } from "../../src/tools/wb-terrain.js";
import { textureOwner } from "../fixtures/texture-owner.js";
import { registerWbValidate } from "../../src/tools/wb-validate.js";
import { registerWbWatch } from "../../src/tools/wb-watch-tool.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-act-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
vi.mock("../../src/utils/process.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/utils/process.js")>()),
  serverProcesses: vi.fn(() => []),
  findPids: vi.fn(() => []),
  clientProcesses: vi.fn(() => []),
  isAlive: vi.fn(() => false),
}));

const root = mkdtempSync(join(tmpdir(), "emcp-act-"));
const missions = makeProjects();
const stack = makeFakeStack();
afterAll(() => {
  for (const d of [home, root, missions.root, stack.root]) rmSync(d, { recursive: true, force: true });
});
const config = {
  projectPath: join(root, "projects"),
  gamePath: join(root, "game"),
  serverPath: join(root, "server"),
  steamcmdPath: join(root, "steamcmd"),
  serverProfilePath: join(root, "profile"),
  clientProfilesRoot: join(root, "client-profiles"),
} as Config;
mkdirSync(config.projectPath, { recursive: true });
mkdirSync(config.gamePath, { recursive: true });
writeFileSync(join(config.projectPath, "marker.txt"), "x");
const handlerAddon = join(root, "handler-addon");
mkdirSync(handlerAddon, { recursive: true });
writeFileSync(join(handlerAddon, "addon.gproj"), `GameProject {\n ID "T"\n GUID "${Array.from({ length: 16 }, (_, i) => i.toString(16)).join("").toUpperCase()}"\n}\n`);

const NO_WORKBENCH = { ownership: async () => ({ state: "none", why: "nothing listens" }) } as unknown as ControlsDeps;

type Call = { fn: string; params: Record<string, unknown> };
type Ctx = { server: McpServer; wb: WorkbenchClient; calls: Call[] };
const gprojPath = join(handlerAddon, "addon.gproj");
type Row = {
  tool: string;
  values: string[];
  read?: string;
  register: (c: Ctx) => void;
  args?: Record<string, unknown>;
  ran?: (text: string, calls: Call[]) => void;
};

const noAction = (calls: Call[], fn: string) => expect(calls.map((c) => c.fn)).toContain(fn);
const withAction = (calls: Call[], action: string) => expect(calls.map((c) => c.params.action)).toContain(action);

const ROWS: Row[] = [
  { tool: "addon_git_guard", values: ["status", "check", "install"], read: "status", register: (c) => registerAddonGitGuard(c.server, config), ran: (t) => (expectNoLineBreak(t), expect(t).toContain("No git repos under")) },
  { tool: "animation_graph", values: ["author", "inspect", "setup"], read: "inspect", register: (c) => registerAnimationGraph(c.server, config), ran: (t) => (expectNoLineBreak(t), expect(t).toBe("path is required for inspect action.")) },
  { tool: "audio_inspect", values: ["summary", "events", "nodes", "node", "graph", "samples", "variables", "mixer", "signal", "references", "validate", "find", "prefab", "compare"], read: "summary", register: (c) => registerAudioInspect(c.server, config), ran: (t) => expect(t).toBe("summary needs a resource path") },
  { tool: "config_override", values: ["inspect", "set", "list"], read: "inspect", register: (c) => registerConfigOverride(c.server, config), args: { path: "Configs/Nope.conf" }, ran: (t) => (expectNoLineBreak(t), expect(t).toContain("Nope.conf")) },
  { tool: "economy", values: ["inspect", "set"], read: "inspect", register: (c) => registerEconomy(c.server, config), args: { category: "xp" }, ran: (t) => expect(t).toContain("(not found)") },
  { tool: "game", values: ["launch", "stop", "status", "logs"], read: "status", register: (c) => registerGame(c.server, config), ran: (t) => expect(t).toContain("Game: not running") },
  { tool: "gamemode_scaffold", values: ["list", "create"], read: "list", register: (c) => registerGamemodeScaffold(c.server, config), ran: (t) => expect(t).toContain("battle_prep") },
  { tool: "layout_recipe", values: ["list", "create"], read: "list", register: (c) => registerLayoutRecipe(c.server, config), ran: (t) => expect(t).toContain("status_hud") },
  { tool: "log_watch", values: ["wait", "scan"], read: "scan", register: (c) => registerLogWatch(c.server, config), args: { source: "server" }, ran: (t) => (expectNoLineBreak(t), expect(t).toContain("No console.log found under")) },
  { tool: "menu_create", values: ["list", "create"], read: "list", register: (c) => registerMenuCreate(c.server, config), ran: (t) => expect(t).toContain("MenuBack") },
  { tool: "mission_names", values: ["build", "check"], read: "check", register: (c) => registerMissionNames(c.server, missions.config), args: { world: missions.worldRel }, ran: (t) => expect(t).toContain("mission_names check Worlds/Test/Author_TVT_Fixture.ent") },
  { tool: "mission_server", values: ["start", "join", "status", "stop"], read: "status", register: (c) => registerMissionServer(c.server, config), ran: (t) => expect(t).toContain("**mission_server**\nNo runs yet.") },
  { tool: "mod", values: ["build", "compile", "pack", "create", "validate"], read: "validate", register: (c) => registerMod(c.server, config, {} as SearchEngine, {} as PatternLibrary), args: { gprojPath }, ran: (t) => expect(t).toContain("## Validation Report: handler-addon") },
  { tool: "prefab", values: ["create", "inspect"], read: "inspect", register: (c) => registerPrefab(c.server, config), ran: (t) => (expectNoLineBreak(t), expect(t).toContain("'path' is required for action=inspect")) },
  { tool: "project", values: ["browse", "read", "write"], read: "browse", register: (c) => registerProject(c.server, config), ran: (t) => expect(t).toContain("marker.txt") },
  { tool: "resource_resolve", values: ["effective", "diff", "providers", "stack"], read: "effective", register: (c) => registerResourceResolve(c.server, { ...stack.config, defaultMod: "AddonA" }), args: { path: "Prefabs/Guerilla_Pants.et" }, ran: (t) => expect(t).toContain("MaxWeight") },
  { tool: "server", values: ["install", "update", "config", "validate", "start", "stop", "status", "logs", "scenarios"], read: "status", register: (c) => registerServer(c.server, config), ran: (t) => expect(t).toContain("**Dedicated server**") },
  { tool: "wb_clipboard", values: ["copy", "cut", "paste", "pasteAtCursor", "duplicate", "hasCopied"], read: "hasCopied", register: (c) => registerWbClipboard(c.server, c.wb), ran: (_t, calls) => withAction(calls, "hasCopied") },
  { tool: "wb_component", values: ["add", "remove", "list"], read: "list", register: (c) => registerWbComponent(c.server, c.wb), args: { entityName: "E" }, ran: (_t, calls) => withAction(calls, "list") },
  { tool: "wb_undo_redo", values: ["status", "undo", "redo"], read: "status", register: (c) => registerWbEditorTools(c.server, c.wb, { ...config, workbenchPort: 5775 }, NO_WORKBENCH), ran: (t, calls) => (expect(t).toContain("canUndo: unknown"), expect(t).toContain("why: no Workbench on port 5775"), expect(calls).toEqual([])) },
  { tool: "wb_entity_modify", values: ["move", "rotate", "rename", "reparent", "setProperty", "clearProperty", "getProperty", "listProperties", "listArrayItems", "addArrayItem", "removeArrayItem", "setArray", "setObjectClass", "getWorldTransform", "makeVisible"], read: "listProperties", register: (c) => registerWbEntityTools(c.server, c.wb), args: { name: "E" }, ran: (_t, calls) => withAction(calls, "listProperties") },
  { tool: "wb_entity_select", values: ["select", "deselect", "clear", "getSelected"], read: "getSelected", register: (c) => registerWbEntityTools(c.server, c.wb), ran: (_t, calls) => withAction(calls, "getSelected") },
  { tool: "wb_handlers", values: ["install", "remove", "status"], read: "status", register: (c) => registerWbLaunch(c.server, config, new WorkbenchClient("127.0.0.1", 1, config)), args: { gprojPath }, ran: (t) => expect(t).toContain("**Handler status**") },
  { tool: "wb_layers", values: ["list", "getActive", "create", "setActive", "isVisible", "getInfo", "toggleLock"], read: "list", register: (c) => registerWbLayers(c.server, c.wb, config), ran: (_t, calls) => withAction(calls, "list") },
  { tool: "wb_localization", values: ["insert", "delete", "modify", "getTable", "listLanguages"], read: "getTable", register: (c) => registerWbLocalization(c.server, c.wb), ran: (_t, calls) => withAction(calls, "getTable") },
  { tool: "wb_prefabs", values: ["createTemplate", "createChild", "setValue", "listArrayItems", "addArrayItem", "removeArrayItem", "setArray", "save", "getGuid", "locate", "getAncestor"], read: "locate", register: (c) => registerWbPrefabs(c.server, c.wb, config), args: { searchPath: "Prefabs/Weapons/Rifles/AK74" }, ran: (_t, calls) => noAction(calls, "LocatePrefabsFromPath") },
  { tool: "wb_projects", values: ["list", "locate", "open"], read: "list", register: (c) => registerWbProjects(c.server, c.wb, config), ran: (_t, calls) => noAction(calls, "GetLoadedProjects") },
  { tool: "wb_resources", values: ["register", "rebuild", "getInfo", "open", "createWorld"], read: "getInfo", register: (c) => registerWbResources(c.server, c.wb, config), args: { path: "Prefabs/X.et" }, ran: (_t, calls) => noAction(calls, "GetResourceInfo") },
  { tool: "wb_script_editor", values: ["getCurrentFile", "getLine", "setLine", "insertLine", "removeLine", "getLinesCount", "openFile"], read: "getCurrentFile", register: (c) => registerWbScriptEditor(c.server, c.wb), ran: (_t, calls) => withAction(calls, "getCurrentFile") },
  { tool: "wb_terrain", values: ["getHeight", "getBounds"], read: "getBounds", register: (c) => registerWbTerrain(c.server, c.wb), ran: (_t, calls) => withAction(calls, "getBounds") },
  { tool: "wb_validate", values: ["texture"], read: "texture", register: (c) => registerWbValidate(c.server, Object.assign(c.wb, { portOwnerInfo: textureOwner(1, 1), defaultAddonsDir: () => "" })), args: { path: "Textures/T.edds" }, ran: (_t, calls) => noAction(calls, "TextureValidator") },
  { tool: "wb_watch", values: ["status", "start", "stop", "answer"], read: "status", register: (c) => registerWbWatch(c.server, config), ran: (t) => (expectNoLineBreak(t), expect(t).toContain("No Workbench is watched.")) },
];

async function drive(row: Row) {
  const calls: Call[] = [];
  const wb = {
    state: { connected: true, mode: "edit" },
    endpoint: "stub",
    probeMode: async () => "edit",
    watchNote: async () => "",
    blockingDialog: async () => undefined,
    call: async (fn: string, params: Record<string, unknown> = {}) => (calls.push({ fn, params }), { status: "ok" }),
  } as unknown as WorkbenchClient;
  const server = new McpServer({ name: "t", version: "0" });
  oneLineToolErrors(server);
  const handlers: string[] = [];
  const register = server.registerTool.bind(server) as (n: string, c: unknown, cb: (...a: unknown[]) => unknown) => unknown;
  (server as unknown as { registerTool: typeof register }).registerTool = (n, c, cb) => register(n, c, (...a) => (handlers.push(n), cb(...a)));
  row.register({ server, wb, calls });
  const client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = async (args: Record<string, unknown>) =>
    (await client.callTool({ name: row.tool, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { calls, call, client, handlers };
}

const refusal = (tool: string, ...messages: string[]) => `Input validation error: Invalid arguments for tool ${tool}: ${messages.join("; ")}. A valid call: ${tool} {`;
const expectRefusal = (text: string, tool: string, ...messages: string[]) => {
  expectNoLineBreak(text);
  expect(text.startsWith(refusal(tool, ...messages))).toBe(true);
};

describe.each(ROWS)("$tool action argument", (row) => {
  const line = `action must be one of: ${row.values.join(", ")}`;

  if (row.read) {
    it(`a call with no action runs ${row.read}`, async () => {
      const t = await drive(row);
      const r = await t.call(row.args ?? {});
      expect(r.content[0].text).not.toContain("Input validation error");
      row.ran?.(r.content[0].text, t.calls);
      await t.client.close();
    });

    it("lists the read action as the schema default", async () => {
      const t = await drive(row);
      const tool = (await t.client.listTools()).tools.find((x) => x.name === row.tool)!;
      const props = tool.inputSchema.properties as Record<string, { default?: string; enum?: string[] }>;
      expect(props.action.default).toBe(row.read);
      expect(props.action.enum).toEqual(row.values);
      expect(tool.description).toContain(`Default action: ${row.read}.`);
      await t.client.close();
    });
  } else {
    it("keeps action required and says so in one line", async () => {
      const t = await drive(row);
      const r = await t.call(row.args ?? {});
      expect(r.isError).toBe(true);
      expectRefusal(r.content[0].text, row.tool, line);
      const props = (await t.client.listTools()).tools.find((x) => x.name === row.tool)!.inputSchema;
      expect(props.required).toContain("action");
      await t.client.close();
    });
  }

  it.each([["an unknown value", "nope"], ["a number", 5], ["null", null]])("%s gives one line naming every valid value", async (_n, bad) => {
    const t = await drive(row);
    const r = await t.call({ ...(row.args ?? {}), action: bad });
    expect(r.isError).toBe(true);
    expectRefusal(r.content[0].text, row.tool, line);
    expect(t.calls).toEqual([]);
    expect(t.handlers).toEqual([]);
    await t.client.close();
  });
});

describe.each(ROWS.filter((r) => ["game", "mod", "wb_handlers"].includes(r.tool)))("$tool without action", (row) => {
  it("answers as the explicit read action does, through the tool's handler once", async () => {
    const t = await drive(row);
    const bare = await t.call(row.args ?? {});
    const explicit = await t.call({ ...(row.args ?? {}), action: row.read });
    expect(bare.isError).toBeUndefined();
    expect(bare.content[0].text).toBe(explicit.content[0].text);
    expect(t.handlers).toEqual([row.tool, row.tool]);
    await t.client.close();
  });
});

describe("game with bad arguments", () => {
  it("two bad arguments give one line with both messages; a bad non-action argument gets its name", async () => {
    const t = await drive(ROWS.find((r) => r.tool === "game")!);
    const both = await t.call({ action: "nope", lines: 0 });
    expectRefusal(both.content[0].text, "game", "action must be one of: launch, stop, status, logs", "lines: Number must be greater than or equal to 1");
    const one = await t.call({ lines: 0 });
    expectRefusal(one.content[0].text, "game", "lines: Number must be greater than or equal to 1");
    expect(t.handlers).toEqual([]);
    await t.client.close();
  });
});

describe("economy with a line break in a values key", () => {
  it.each(LINE_BREAKS.map((ch) => [ch.charCodeAt(0).toString(16), ch]))("U+%s gives one line", async (_c, ch) => {
    const t = await drive(ROWS.find((r) => r.tool === "economy")!);
    const r = await t.call({ action: "set", category: "xp", values: { [`a${ch}b`]: "x" } });
    expect(r.isError).toBe(true);
    expectRefusal(r.content[0].text, "economy", "values.a b: Expected number, received string");
    expect(t.handlers).toEqual([]);
    await t.client.close();
  });
});

describe("wb_handlers without action", () => {
  const row = ROWS.find((r) => r.tool === "wb_handlers")!;
  it("writes nothing next to the gproj and needs gprojPath", async () => {
    const before = readdirSync(handlerAddon, { recursive: true }).map(String).sort();
    const t = await drive(row);
    expect((await t.call({ gprojPath })).content[0].text).toContain("**Handler status**");
    expect(readdirSync(handlerAddon, { recursive: true }).map(String).sort()).toEqual(before);
    const r = await t.call({});
    expect(r.isError).toBe(true);
    expectRefusal(r.content[0].text, "wb_handlers", "gprojPath: Required (Path to the addon's .gproj file)");
    expect(t.handlers).toEqual(["wb_handlers"]);
    await t.client.close();
  });
});

describe("mod without action", () => {
  it("runs validate with its defaults and no Workbench call, and refuses the projects folder, which has no .gproj", async () => {
    const t = await drive(ROWS.find((r) => r.tool === "mod")!);
    const r = await t.call({});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("has no .gproj");
    expect(t.calls).toEqual([]);
    await t.client.close();
  });
});
