import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

vi.mock("node:child_process", async (orig) => {
  const cp = await orig<typeof import("node:child_process")>();
  return { ...cp, spawn: vi.fn(cp.spawn) };
});

const root = mkdtempSync(join(tmpdir(), "emcp-gate-"));
process.env.USERPROFILE = process.env.HOME = join(root, "home");
for (const k of Object.keys(process.env)) if (k.startsWith("ENFUSION_")) delete process.env[k];
process.env.ENFUSION_WB_AUTOWATCH = "off";

const { registerTools } = await import("../../src/server.js");
const proc = await import("../../src/utils/process.js");
const { loadConfig } = await import("../../src/config.js");
const { TOOL_TABLE, laneTools, toolLaneRefusal } = await import("../../src/http/allowlist.js");
const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { LANE_GUIDANCE } = await import("../../src/utils/lane-acting.js");

const refusal = (lane: string, act: string) => `Refused on lane ${lane}: ${act} is not available on lane copies in this version. Nothing was sent to Workbench. Nothing was written. ${LANE_GUIDANCE}`;
const config = (lane: string | undefined): Config => ({ ...loadConfig(), lane, projectPath: join(root, "projects"), gamePath: join(root, "game"), workbenchPath: join(root, "no-workbench"), workbenchPort: 1 });

let sent: ReturnType<typeof vi.fn>;
const open: Client[] = [];
beforeEach(() => {
  sent = vi.fn(async () => ({ status: "ok" }));
  vi.spyOn(WorkbenchClient.prototype, "rawCall").mockImplementation(sent as never);
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
  vi.restoreAllMocks();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function connect(register: (server: McpServer) => void) {
  const server = new McpServer({ name: "t", version: "0" });
  register(server);
  const client = new Client({ name: "t", version: "0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);
  await client.connect(near);
  open.push(client);
  return client;
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: !!r.isError, text: r.content.map((x) => x.text).join("\n") };
};
const session = (lane: string | undefined) => connect((s) => registerTools(s, config(lane)));

describe("the registration gate", () => {
  it("routes offline audio inspection on W2 without asking Workbench", async () => {
    const c = await session("W2");
    expect((await c.listTools()).tools.map((tool) => tool.name)).toContain("audio_inspect");
    expect(await call(c, "audio_inspect")).toEqual({ isError: true, text: "summary needs a resource path" });
    expect(sent).not.toHaveBeenCalled();
  });
  it("lets script_check read an empty lane port, but refuses mod headless actions", async () => {
    const c = await session("W2");
    vi.mocked(spawn).mockClear();
    const owner = vi.spyOn(WorkbenchClient.prototype, "portOwnerInfo").mockResolvedValue({ none: true });
    const pin = vi.spyOn(WorkbenchClient.prototype, "takePin");
    expect(await call(c, "script_check", { mode: "live" })).toEqual({ isError: true, text: 'not confirmed: nothing listens on port 1; mode: "headless" checks the files on disk' });
    for (const action of ["compile", "build", "pack"]) expect(await call(c, "mod", { action })).toEqual({ isError: true, text: refusal("W2", "mod") });
    expect(owner).toHaveBeenCalledTimes(1);
    expect(pin).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });
  it("refuses an acting editor tool on W3 with no NET API request", async () => {
    const c = await session("W3");
    expect(await call(c, "wb_cleanup", { all: true })).toEqual({ isError: true, text: refusal("W3", "wb_cleanup") });
    expect(await call(c, "capture_viewport")).toEqual({ isError: true, text: refusal("W3", "capture_viewport") });
    expect(sent).not.toHaveBeenCalled();
  });

  it.each(["W2", "W3", "W4"])("sends no entity or prefab array write from %s, and a profile session does not get the writers", async (lane) => {
    const c = await session(lane);
    expect(toolLaneRefusal({ lane }, "wb_prefabs", "listArrayItems")).toBeUndefined();
    for (const action of ["addArrayItem", "removeArrayItem", "setArray"]) {
      const args = { action, name: "E", prefabPath: "Prefabs/A.et", componentClass: "C", propertyPath: "C", propertyKey: "m_a", value: "[]", modName: "A" };
      expect(await call(c, "wb_entity_modify", args)).toEqual({ isError: true, text: refusal(lane, `wb_entity_modify ${action}`) });
      expect(await call(c, "wb_prefabs", args)).toEqual({ isError: true, text: refusal(lane, `wb_prefabs ${action}`) });
    }
    const profiled = await connect((s) => registerTools(s, { ...config(lane), profile: "a", writeRoots: [root] }));
    for (const name of ["wb_entity_modify", "wb_prefabs"]) await expect(call(profiled, name, { action: "setArray" })).rejects.toThrow(`Tool ${name} is not available in profile sessions`);
    expect(sent).not.toHaveBeenCalled();
  });

  it("refuses every action of an acting tool on W3, its status action too", async () => {
    const c = await session("W3");
    expect(await call(c, "wb_watch", { action: "start", pid: 777 })).toEqual({ isError: true, text: refusal("W3", "wb_watch") });
    for (const name of ["wb_watch", "wb_handlers"]) {
      expect(await call(c, name, { action: "status", gprojPath: "A" }), name).toEqual({ isError: true, text: refusal("W3", name) });
    }
  });

  it.each(["W2", "W1", undefined])("routes game and server starts to their own checks on lane %j", async (lane) => {
    const c = await session(lane);
    const missing = "Game processes cannot be distinguished from Workbench: a configured Workbench executable or the stock executable is missing.";
    for (const [name, args, legacy] of [
      ["game", { action: "launch", connect: "!" }, "connect must be host or host:port"],
      ["server", { action: "start", cpuMask: "invalid" }, "cpuMask"],
      ["mission_server", { action: "start" }, "start needs world"],
    ] as const) {
      expect(await call(c, name, args)).toEqual({ isError: true, text: lane === "W2" ? missing : expect.stringContaining(legacy) });
    }
    expect(sent).not.toHaveBeenCalled();
  });

  it.each(["W2", "W1", undefined])("checks the lane before installing or updating a server on %j", async (lane) => {
    const base = mkdtempSync(join(root, "install-"));
    const steamcmdPath = join(base, "steamcmd");
    const serverPath = join(base, "server");
    mkdirSync(steamcmdPath);
    writeFileSync(join(steamcmdPath, process.platform === "win32" ? "steamcmd.exe" : "steamcmd.sh"), "");
    const before = readdirSync(base, { recursive: true });
    const spawn = vi.spyOn(proc, "spawnDetached").mockReturnValue(123);
    const c = await connect((s) => registerTools(s, { ...config(lane), serverPath, steamcmdPath }));
    for (const action of ["install", "update"]) {
      const result = await call(c, "server", { action });
      if (lane === "W2") {
        expect(result).toEqual({ isError: true, text: "Refused: use the W1 Workbench session or no lane for server install and update." });
        expect(readdirSync(base, { recursive: true })).toEqual(before);
        expect(spawn).not.toHaveBeenCalled();
      } else {
        expect(result).toEqual({ isError: false, text: expect.stringContaining(`Server ${action} started`) });
        expect(spawn).toHaveBeenCalledTimes(action === "install" ? 1 : 2);
      }
    }
  });

  it("refuses game_duplicate on W3 whole: no copy, no .meta, no registration request", async () => {
    const addon = join(root, "projects", "Dup");
    mkdirSync(join(addon, "Configs"), { recursive: true });
    writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n ID "Dup"\n GUID "1111222233334444"\n}\n');
    writeFileSync(join(addon, "Configs", "Base.conf"), "Base {\n}\n");
    const before = readdirSync(addon, { recursive: true });
    const c = await session("W3");
    const args = { sourcePath: "Configs/Base.conf", destPath: "Configs/Copy.conf", projectPath: addon, register: true };
    expect(await call(c, "game_duplicate", args)).toEqual({ isError: true, text: refusal("W3", "game_duplicate") });
    expect(readdirSync(addon, { recursive: true })).toEqual(before);
    expect(sent).not.toHaveBeenCalled();
  });

  it("lets the lifted tools through on W2 to W9 only", () => {
    const lifted = TOOL_TABLE.filter((t) => t.lane === "lifted").map((t) => t.name);
    const marked = (w: string) => TOOL_TABLE.filter((t) => t.writes === w).map((t) => t.name);
    expect(marked("writes files")).toEqual(["game_duplicate", "wb_entity_duplicate", "wb_execute_action", "wb_prefabs", "wb_resources", "wb_save", "wb_texture_import"]);
    expect(marked("own check")).toEqual(["game", "mission_preflight", "mission_server", "pak_extract", "runtime_call", "runtime_inspect", "script_check", "server", "wb_close", "wb_launch", "wb_play_test"]);
    expect(TOOL_TABLE.filter((t) => (t.lane === "lifted") !== (t.writes !== undefined))).toEqual([]);
    expect(lifted).toHaveLength(39);
    const files = ["game_duplicate", "wb_entity_duplicate", "wb_execute_action", "wb_save", "wb_texture_import"];
    for (const name of lifted) {
      expect(toolLaneRefusal({ lane: "W3" }, name), name).toBe(files.includes(name) ? refusal("W3", name) : undefined);
      expect(toolLaneRefusal({ lane: "W0" }, name), name).toBe(refusal("W0", name));
      expect(toolLaneRefusal({ lane: "W1" }, name), name).toBeUndefined();
    }
  });

  it.each(["A", "B_proj", "B_dep", "D"])("refuses a git hook install on W2 for linked worktree %s whose main worktree gets none", async (target) => {
    const main = join(root, "projects", `HookMain-${target}`);
    mkdirSync(main, { recursive: true });
    writeFileSync(join(main, "addon.gproj"), `GameProject {\n ID "Hook"\n GUID "2222222222222222"\n}\n`);
    const git = (...a: string[]) => execFileSync("git", ["-C", main, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=", ...a], { windowsHide: true });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "x");
    const linked = join(root, "projects", `HookLinked-${target}`);
    git("worktree", "add", "-q", linked);
    const hooks = () => (readdirSync(join(main, ".git", "hooks")) as string[]).sort();
    const before = hooks();
    const r = await call(await session("W2"), "addon_git_guard", { action: "install", gprojPath: join(linked, "addon.gproj"), sharedRepoOk: true });
    expect(r).toEqual({ isError: true, text: refusal("W2", "addon_git_guard") });
    const { registerAddonGitGuard } = await import("../../src/tools/addon-git-guard.js");
    const direct = await call(await connect((s) => registerAddonGitGuard(s, config("W2"))), "addon_git_guard", { action: "install", gprojPath: join(linked, "addon.gproj"), sharedRepoOk: true });
    expect(direct.text).toBe(refusal("W2", "addon_git_guard install"));
    expect(hooks()).toEqual(before);
  });

  it.each(["A", "B_proj", "B_dep", "D"])("no refused act gets past the W2 gate for %s", async (target) => {
    const dirs = ["A", "B_proj", "B_dep", "D"].map((name) => {
      const path = join(root, "projects", name);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "test.txt"), name);
      return path;
    });
    const tree = () => dirs.map((path) => readdirSync(path, { recursive: true, withFileTypes: true }).map((e) =>
      [e.parentPath, e.name, e.isFile() && createHash("sha256").update(readFileSync(join(e.parentPath, e.name))).digest("hex")]));
    const before = tree();
    const path = join(root, "projects", target);
    process.env.ENFUSION_RUNTIME_CALLS = "1";
    const opened = connect((s) => registerTools(s, { ...config("W2"), coalitionTools: true }));
    delete process.env.ENFUSION_RUNTIME_CALLS;
    const c = await opened;
    for (const { name } of TOOL_TABLE.filter((t) => t.lane === "acting" || (t.writes === "writes files" && !["wb_prefabs", "wb_resources"].includes(t.name)))) {
      expect(await call(c, name, { projectPath: path, modDir: path, gprojPath: join(path, "addon.gproj"), path, buildRuntime: true }), name)
        .toEqual({ isError: true, text: refusal("W2", name) });
    }
    for (const [name, actions] of [
      ["wb_prefabs", ["createTemplate", "createChild", "setValue", "save", "addArrayItem", "removeArrayItem", "setArray"]],
      ["wb_entity_modify", ["addArrayItem", "removeArrayItem", "setArray"]],
      ["wb_resources", ["register", "rebuild", "createWorld"]],
    ] as const) {
      for (const action of actions) expect(await call(c, name, { action, path, prefabPath: path, buildRuntime: true })).toEqual({ isError: true, text: refusal("W2", `${name} ${action}`) });
    }
    expect(sent).not.toHaveBeenCalled();
    expect(tree()).toEqual(before);
  });

  it.each(["W2", "W9"])("lets wb_close validate its input and refuse a save on %s", async (lane) => {
    const c = await session(lane);
    for (const args of [{}, { force: true }]) {
      expect(await call(c, "wb_close", args)).toEqual({
        isError: true,
        text: refusal(lane, "wb_close with save=true"),
      });
    }
    expect(await call(c, "wb_close", { save: "x" })).toMatchObject({ isError: true, text: expect.stringContaining("Input validation error") });
    expect(toolLaneRefusal({ lane: "W0" }, "wb_close")).toBe(refusal("W0", "wb_close"));
    expect([toolLaneRefusal({ lane: "W1" }, "wb_close"), toolLaneRefusal({}, "wb_close")]).toEqual([undefined, undefined]);
  });

  it("answers the refusal for missing or wrong-typed arguments on W3, and the validation error on W1", async () => {
    const w3 = await session("W3");
    for (const [name, args] of [["wb_cleanup", { all: 5 }], ["capture_viewport", { maxDimension: "x" }], ["project", { action: "nope" }], ["menu_create", { className: [] }]] as const) {
      expect(await call(w3, name, args), name).toEqual({ isError: true, text: refusal("W3", name) });
    }
    const w1 = await call(await session("W1"), "wb_entity_create");
    expect(w1.isError).toBe(true);
    expect(w1.text).toContain("Input validation error: Invalid arguments for tool wb_entity_create: prefab: Required");
    expect(sent).not.toHaveBeenCalled();
  });

  it("keeps the profile refusal ahead of the lane refusal", async () => {
    const c = await connect((s) => registerTools(s, { ...config("W3"), profile: "a", writeRoots: [root] }));
    await expect(call(c, "wb_entity_create")).rejects.toThrow("Tool wb_entity_create is not available in profile sessions");
    expect((await call(c, "wiki_search", { query: "component" })).text).not.toContain("Refused: lane acting");
  });

  it.each([
    ["gamemode_scaffold", { action: "create", features: ["battle_prep"] }],
    ["menu_create", { action: "create", className: "GATE_Menu" }],
    ["project", { action: "write", path: "Scripts/Game/GATE_File.c", content: "x" }],
    ["script_create", { className: "GATE_Script", scriptType: "component" }],
  ])("%s writes nothing into an addon on W3", async (name, args) => {
    const addon = join(root, "projects", `Gate_${name}`);
    mkdirSync(addon, { recursive: true });
    writeFileSync(join(addon, "addon.gproj"), `GameProject {\n ID "Gate"\n GUID "1111111111111111"\n}\n`);
    const files = () => (readdirSync(addon, { recursive: true }) as string[]).sort();
    const before = files();
    const input = { ...args, projectPath: addon };
    expect(await call(await session("W3"), name, input)).toEqual({ isError: true, text: refusal("W3", name) });
    expect(files()).toEqual(before);
    const ran = await call(await session("W1"), name, input);
    expect(files().length, ran.text).toBeGreaterThan(before.length);
  });

  it("runs a none tool and a read tool on W3", async () => {
    const c = await session("W3");
    expect((await call(c, "wiki_search", { query: "component" })).text).not.toContain("Refused: lane acting");
    expect((await call(c, "wb_state")).text).not.toContain("Refused: lane acting");
    expect(sent).toHaveBeenCalledWith("EMCP_WB_GetState", {}, expect.anything());
  });

  it.each([undefined, "W1"])("lets an acting tool through on lane %j", async (lane) => {
    const r = await call(await session(lane), "wb_save");
    expect(r.text).not.toContain("Refused: lane acting");
    expect(sent).toHaveBeenCalled();
  });

  it.each(["W2", "W3", "W5", "W9", "W0", "unknown"])("refuses an unclassified tool and an acting one on lane %s", async (lane) => {
    const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
    const c = await connect((s) => {
      const gated = laneTools(s, config(lane));
      for (const name of ["zz_unclassified", "config_create"]) gated.registerTool(name, {}, handler);
    });
    for (const name of ["zz_unclassified", "config_create"]) expect(await call(c, name), name).toEqual({ isError: true, text: refusal(lane, name) });
    expect(handler).not.toHaveBeenCalled();
    expect(toolLaneRefusal({ lane }, "constructor")).toBe(refusal(lane, "constructor"));
  });

  it.each([undefined, "W1"])("runs an unclassified tool on lane %j", async (lane) => {
    const c = await connect((s) => void laneTools(s, config(lane)).registerTool("zz_unclassified", {}, async () => ({ content: [{ type: "text", text: "ran" }] })));
    expect(await call(c, "zz_unclassified")).toEqual({ isError: false, text: "ran" });
  });

  it.each(["runtime_inspect", "runtime_call"])("%s with an unexpected key is refused on W3 by the transport hook, with no request", async (name) => {
    process.env.ENFUSION_RUNTIME_CALLS = "1";
    const opened = session("W3");
    delete process.env.ENFUSION_RUNTIME_CALLS;
    expect(await call(await opened, name, { nope: 1 })).toEqual({ isError: true, text: "arguments: unexpected key" });
    expect(sent).not.toHaveBeenCalled();
  });
});
