import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { profileLaneCloseRefusal } from "../../src/utils/lane-acting.js";
import { PINNED_WITHOUT_WRITE_ROOTS } from "../helpers/profile-tools.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-held-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
const acts = vi.hoisted(() => [] as string[]);
const armed = vi.hoisted(() => ({ on: false }));
vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldByLooks(orig));
vi.mock("node:child_process", async (orig) => {
  const stub = (name: string) => vi.fn(() => {
    acts.push(name);
    throw new Error(`${name} must not run`);
  });
  return { ...(await orig<typeof import("node:child_process")>()), spawn: stub("spawn"), spawnSync: stub("spawnSync"), exec: stub("exec"), execSync: stub("execSync"), execFile: stub("execFile"), execFileSync: stub("execFileSync") };
});
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  const watched = ["writeFileSync", "appendFileSync", "mkdirSync", "rmSync", "unlinkSync", "rmdirSync", "renameSync", "copyFileSync", "symlinkSync", "openSync"] as const;
  const wrapped = Object.fromEntries(watched.map((name) => [name, (...args: unknown[]) => {
    if (armed.on) acts.push(`${name} ${String(args[0])}`);
    return (actual[name] as (...a: unknown[]) => unknown)(...args);
  }]));
  return { ...actual, ...wrapped, default: { ...actual, ...wrapped } };
});

const running = vi.hoisted(() => [] as { pid: number; name: string; created: number; cmd?: string }[]);
vi.mock("../../src/utils/workbench-proc.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/workbench-proc.js")>()), readImageRowsSync: () => running }));

const { WorkbenchClient, invocationTools } = await import("../../src/workbench/client.js");
const { LANE_GUIDANCE, laneActingRefusal } = await import("../../src/utils/lane-acting.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { registerWbWatch } = await import("../../src/tools/wb-watch-tool.js");
const { registerWbReload } = await import("../../src/tools/wb-reload.js");
const { registerCaptureViewport } = await import("../../src/tools/capture-viewport.js");
const { registerWbExecuteAction } = await import("../../src/tools/wb-execute-action.js");
const { registerWbLayoutPreview } = await import("../../src/tools/wb-layout-preview.js");
const { registerWbEditorTools } = await import("../../src/tools/wb-editor.js");
const { registerWbProjects } = await import("../../src/tools/wb-projects.js");
const { registerWbResources } = await import("../../src/tools/wb-resources.js");
const { registerGameDuplicate } = await import("../../src/tools/game-duplicate.js");
const { registerGame } = await import("../../src/tools/game.js");
const { registerServer } = await import("../../src/tools/server.js");
const { registerMissionServer } = await import("../../src/tools/mission-server.js");
const { registerWbDialogAction } = await import("../../src/tools/wb-dialog-action.js");
const { registerRuntimeTools } = await import("../../src/tools/runtime.js");
const { PROFILE_TOOLS } = await import("../../src/http/allowlist.js");
const { main, watcherBase } = await import("../../src/watchdog/wb-watch.js");

const root = mkdtempSync(join(tmpdir(), "emcp-held-"));
const addon = join(root, "projects", "A");
mkdirSync(join(root, "game", "addons", "data", "Configs"), { recursive: true });
mkdirSync(addon, { recursive: true });
writeFileSync(join(root, "game", "addons", "data", "Configs", "Base.conf"), "SCR_Foo {\n}\n");
writeFileSync(join(addon, "addon.gproj"), `GameProject {\n ID "A"\n GUID "1111111111111111"\n}\n`);
const gproj = join(addon, "addon.gproj");
const targets = [addon, ...["B_proj", "B_dep", "D"].map((n) => join(root, "projects", n))];
for (const path of targets.slice(1)) {
  mkdirSync(path);
  writeFileSync(join(path, "addon.gproj"), `GameProject { ID "${path.split(/[\\/]/).at(-1)}" }\n`);
}
const tree = () => targets.map((path) => readdirSync(path, { withFileTypes: true, recursive: true }).map((f) =>
  [f.parentPath, f.name, f.isFile() && createHash("sha256").update(readFileSync(join(f.parentPath, f.name))).digest("hex")]));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const setupConfig = { workbenchPath: join(root, "tools"), projectPath: join(root, "projects") } as Config;

it.each(["W0", "W10", "malformed"])("names the one-Workbench settings for lane %s", (lane) => {
  expect(laneActingRefusal({ lane })).toBe(`Refused on lane ${lane}: this action is not available on lane copies in this version. Nothing was sent to Workbench. Nothing was written. ${LANE_GUIDANCE}`);
});

type Reply = { content: { text: string }[]; isError?: boolean };
type Tools = Record<string, (a: Record<string, unknown>) => Promise<Reply>>;

function setup(lane: string | undefined, profile?: string) {
  const config = {
    lane, workbenchHost: "127.0.0.1", workbenchPort: 5777, projectPath: join(root, "projects"), gamePath: join(root, "game"), workbenchPath: join(root, "tools"),
    serverPath: join(root, "server"), steamcmdPath: join(root, "sc"), serverProfilePath: join(root, "sp"), clientProfilesRoot: join(root, "cp"), packedPath: join(root, "packed"),
    autoWatch: true,
    ...(profile === undefined ? {} : { profile, writeRoots: [join(root, "elsewhere")] }),
  } as Config;
  const client = new WorkbenchClient("127.0.0.1", 5777, config);
  const sent = [
    vi.spyOn(client, "rawCall").mockRejectedValue(new Error("no request may be sent")),
    vi.spyOn(client, "call").mockRejectedValue(new Error("no request may be sent")),
    vi.spyOn(client, "ping").mockResolvedValue(false),
    vi.spyOn(client, "ensureRunning").mockResolvedValue({ outcome: "launched" }),
  ];
  const tools: Tools = {};
  const server = { registerTool: (n: string, _d: unknown, h: Tools[string]) => { tools[n] = h; }, server: { connect: async () => {} } } as unknown as McpServer;
  const each = invocationTools(server, client);
  registerWbLaunch(each, config, client);
  registerWbWatch(each, config);
  registerWbReload(each, client);
  registerCaptureViewport(each, config, client);
  registerWbExecuteAction(each, client, config);
  registerWbLayoutPreview(each, config, client);
  registerWbDialogAction(each, config);
  registerRuntimeTools(each, config, client);
  registerWbEditorTools(each, client, config);
  registerWbProjects(each, client, {} as Config);
  registerWbResources(each, client, config);
  registerGameDuplicate(each, config, client);
  registerGame(each, config);
  registerServer(each, config);
  registerMissionServer(each, config);
  return { tools, sent, client };
}

const LIFTED: [string, Record<string, unknown>][] = [
  ["runtime_inspect", { entityName: "E" }],
  ["runtime_call", { entityName: "E", componentClass: "C", method: "M", args: [] }],
  ["wb_launch", { gprojPath: gproj }],
  ["wb_launch", {}],
  ["wb_close", { save: true, force: true }],
];

const ACTING: [string, Record<string, unknown>][] = [
  ["wb_handlers", { action: "install", gprojPath: gproj }],
  ["wb_handlers", { action: "remove", gprojPath: gproj }],
  ["wb_cleanup", { modDir: addon }],
  ["wb_cleanup", { all: true }],
  ["wb_watch", { action: "start", pid: 777 }],
  ["wb_watch", { action: "stop", pid: 777 }],
  ["wb_watch", { action: "answer", pid: 777, choice: "yes", reason: "r" }],
  ["capture_viewport", { maxDimension: 1600 }],
  ["wb_execute_action", { menuPath: "Edit,Undo", module: "WorldEditor" }],
  ["wb_layout_preview", { action: "show", path: "Layout/Test.layout" }],
  ["wb_dialog_action", { id: "dlg-000000000000", button: "OK" }],
];

const GAME: [string, Record<string, unknown>][] = [
  ["game", { action: "launch" }],
  ["game", { action: "stop", force: true }],
  ["server", { action: "start", name: "x" }],
  ["server", { action: "stop", force: true }],
  ["mission_server", { action: "start", world: "w.ent", peers: 0 }],
  ["mission_server", { action: "join" }],
  ["mission_server", { action: "stop" }],
];

const NET: [string, Record<string, unknown>][] = [
  ["wb_reload", { target: "both" }],
  ["wb_open_resource", { path: "Worlds/W.ent" }],
  ["wb_projects", { action: "open", name: "Worlds/W.ent" }],
  ["wb_resources", { action: "open", path: "Worlds/W.ent" }],
  ["wb_play", { reload: true }],
];
const PROJECT_FILES: [string, Record<string, unknown>][] = [
  ["wb_open_resource", { path: "addon.gproj" }],
  ["wb_projects", { action: "open", name: "addon.gproj" }],
  ["wb_resources", { action: "open", path: "addon.gproj" }],
];
const NOT_OWNED = /^Refused: lane W3: PIN_UNBOUND: this session did not launch the run\./;

beforeEach(() => {
  acts.length = 0;
  armed.on = false;
  running.length = 0;
});

describe("acting on a lane other than W1", () => {
  it.each(GAME)("%s %j refuses if its Workbench images cannot be distinguished", async (name, args) => {
    const { tools } = setup("W3");
    armed.on = true;
    const r = await tools[name](args);
    armed.on = false;
    expect(r).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^Game processes cannot be distinguished from Workbench:/) }] });
    expect(acts).toEqual([]);
  });
  it.each(targets.flatMap((target) => ACTING.map(([name, args]) => [name, args, target] as const)))("%s %j is refused for %s, with nothing sent, signalled, written or started", async (name, args, target) => {
    const { tools, sent } = setup("W2");
    const kill = vi.spyOn(process, "kill");
    const before = tree();
    armed.on = true;
    const r = await tools[name]({ ...args, ...(args.gprojPath ? { gprojPath: join(target, "addon.gproj") } : {}),
      ...(args.modDir ? { modDir: target } : {}), ...(typeof args.path === "string" ? { path: join(target, args.path) } : {}) });
    armed.on = false;
    expect(r.content[0].text).toMatch(/^Refused on lane W2: .*Nothing was sent to Workbench\. Nothing was written\./);
    expect(r.content[0].text.replace(/\n\nCause: .*/, "").endsWith(LANE_GUIDANCE)).toBe(true);
    expect(r.isError).toBe(true);
    for (const s of sent) expect(s).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(acts).toEqual([]);
    expect(tree()).toEqual(before);
    kill.mockRestore();
  });

  it.each([...NET.map(([n, a]) => [n, a, NOT_OWNED] as const), ...PROJECT_FILES.map(([n, a]) => [n, a, /^Refused: addon\.gproj is a project file/] as const)])(
    "%s %j on a lane without an owned Workbench is refused with nothing done",
    async (name, args, why) => {
      const { tools, sent } = setup("W3");
      armed.on = true;
      const r = await tools[name](args);
      armed.on = false;
      expect(r.content[0].text).toMatch(why);
      expect(r.isError).toBe(true);
      for (const s of sent) expect(s).not.toHaveBeenCalled();
      expect(acts).toEqual([]);
    }
  );

  it.each(["W0", "unknown"].flatMap((lane) => LIFTED.map(([name, args]): [string, string, Record<string, unknown>] => [lane, name, args])))("lane %s: %s %j is refused with nothing done", async (lane, name, args) => {
    const { tools, sent } = setup(lane);
    armed.on = true;
    const r = await tools[name](args);
    armed.on = false;
    expect(r.content[0].text).toContain(`Refused on lane ${lane}:`);
    expect(r.content[0].text.replace(/\n\nCause: .*/, "").endsWith(LANE_GUIDANCE)).toBe(true);
    expect(r.isError).toBe(true);
    for (const s of sent) expect(s).not.toHaveBeenCalled();
    expect(acts).toEqual([]);
  });

  it.each(["W2", "W4", "W5", "W6", "W7", "W8", "W9"])("refuses on lane %s", async (lane) => {
    expect(laneActingRefusal({ lane })).toContain(`Refused on lane ${lane}:`);
    const r = await setup(lane).tools.wb_close({ save: true, force: true });
    expect(r.content[0].text).toBe(laneActingRefusal({ lane }, "wb_close with save=true"));
    expect(r.isError).toBe(true);
  });

  it.each([undefined, "W1"])("wb_cleanup removes the handler files on lane %j", async (lane) => {
    const folder = join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "EMCP_WB_Ping.c"), "");
    const r = await setup(lane).tools.wb_cleanup({ modDir: addon });
    expect(r.isError).toBeFalsy();
    expect(existsSync(join(folder, "EMCP_WB_Ping.c"))).toBe(false);
  });

  it("wb_cleanup with no target still only lists on W3", async () => {
    expect((await setup("W3").tools.wb_cleanup({})).content[0].text).not.toContain("Refused: lane acting");
  });

  it.each([undefined, "", "W1"])("lets lane %j act", (lane) => {
    expect(laneActingRefusal({ lane })).toBeUndefined();
  });

  it("game_duplicate still copies and says registration is not confirmed, sending nothing", async () => {
    const { tools, sent } = setup("W3");
    const r = await tools.game_duplicate({ sourcePath: "Configs/Base.conf", destPath: "Configs/Copy.conf", projectPath: addon, register: true });
    expect(r.content[0].text).toContain("Copied with a new GUID");
    expect(r.content[0].text).toContain(`Registration not confirmed. ${laneActingRefusal({ lane: "W3" }, "registering the copied resource", false)}`);
    expect(r.content[0].text).not.toContain("Nothing was written");
    expect(readdirSync(join(addon, "Configs")).sort()).toEqual(["Copy.conf", "Copy.conf.meta"]);
    for (const s of sent) expect(s).not.toHaveBeenCalled();
  });

  it("game_duplicate writes nothing into an addon a running Workbench has open", async () => {
    running.push({ pid: 9, name: "w.exe", created: 1, cmd: `"C:\\w.exe" -gproj "${gproj}"` });
    const { tools, sent } = setup("W3");
    const before = readdirSync(addon, { recursive: true }).length;
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      acts.push("kill");
      return true;
    });
    armed.on = true;
    const r = await tools.game_duplicate({ sourcePath: "Configs/Base.conf", destPath: "Configs/Live.conf", projectPath: addon, register: true }).finally(() => {
      armed.on = false;
      kill.mockRestore();
    });
    const why = process.platform === "win32"
      ? "Workbench PID 9 has this addon open"
      : "The project of Workbench PID 9 cannot be read, so a write into its addon cannot be ruled out.";
    expect(r.content[0].text).toContain(why);
    expect(r.content[0].text).toContain(laneActingRefusal({ lane: "W3" }, "writing files"));
    expect(r.isError).toBe(true);
    expect(acts).toEqual([]);
    expect(readdirSync(addon, { recursive: true }).length).toBe(before);
    for (const s of sent) expect(s).not.toHaveBeenCalled();
  });

  it("never attaches a watcher by itself", async () => {
    const { client } = setup("W3");
    vi.mocked(client.rawCall).mockRestore();
    expect(await client.watchCheck()).toEqual({ ok: true, text: `Workbench not watched: ${laneActingRefusal({ lane: "W3" })}` });
    expect(await client.watchNote()).toContain("Workbench not watched: Refused on lane W3:");
    expect(acts).toEqual([]);
  });
});

const BOTH: [string, Record<string, unknown>, string][] = [
  ["wb_close", { save: true, force: true }, "**refused (saving is not available under a profile).** Save in Workbench or from a stdio session first."],
  ["wb_handlers", { action: "install", gprojPath: gproj }, "**Not done.**"],
  ["wb_handlers", { action: "remove", gprojPath: gproj }, "**Not done.**"],
  ["wb_cleanup", { all: true }, "**Not done.**"],
  ["wb_watch", { action: "answer", pid: 777, choice: "yes", reason: "r" }, "Nothing was pressed:"],
  ["game", { action: "stop", force: true }, "**Not stopped.**"],
  ["server", { action: "stop", force: true }, "**Not stopped.**"],
  ["mission_server", { action: "stop" }, "**Not stopped.**"],
];

describe("acting under an HTTP profile", () => {
  it.each(ACTING)("%s %j on W3 gives the lane refusal first, with nothing read, sent or written", async (name, args) => {
    const { tools, sent, client } = setup("W3", "p");
    const roots = vi.spyOn(client, "profileRefusal");
    const kill = vi.spyOn(process, "kill");
    armed.on = true;
    const r = await tools[name](args);
    armed.on = false;
    expect(r.content[0].text).toMatch(/^Refused on lane W3: .*Nothing was sent to Workbench\. Nothing was written\./);
    expect(r.content[0].text.replace(/\n\nCause: .*/, "").endsWith(LANE_GUIDANCE)).toBe(true);
    expect(r.isError).toBe(true);
    for (const s of [...sent, roots, kill]) expect(s).not.toHaveBeenCalled();
    expect(acts).toEqual([]);
    kill.mockRestore();
  });

  it.each(BOTH.flatMap(([name, args, start]) => [undefined, "W1", ...([...LIFTED, ...GAME].some(([n]) => n === name) ? ["W3"] : [])].map((lane) => [name, args, lane, start] as const)))(
    "%s %j on lane %j refuses without acting",
    async (name, args, lane, start) => {
      const { tools, sent } = setup(lane, "p");
      armed.on = true;
      const r = await tools[name](args);
      armed.on = false;
      if (name === "wb_close" && lane === "W3") expect(r.content[0].text).toBe(profileLaneCloseRefusal({ lane, profile: "p" }));
      else expect(r.content[0].text.startsWith(start)).toBe(true);
      expect(r.isError).toBe(true);
      for (const s of sent) expect(s).not.toHaveBeenCalled();
      expect(acts).toEqual([]);
    }
  );

  it.each([undefined, "W1", "W3"])("wb_launch on lane %j refuses an out-of-root project before any process read or write", async (lane) => {
    const { tools, sent, client } = setup(lane, "p");
    vi.mocked(client.ensureRunning).mockRestore();
    const checks = [sent[0], sent[1], sent[2], vi.spyOn(client, "laneState"), vi.spyOn(client, "runs"), vi.spyOn(client, "startLock")];
    armed.on = true;
    try {
      const r = await tools.wb_launch({ gprojPath: gproj });
      expect(r.content[0].text).toMatch(/^\*\*Refused\*\*[\s\S]*is not a \.gproj inside the writeRoots/);
      expect(r.isError).toBe(true);
      for (const s of checks) expect(s).not.toHaveBeenCalled();
      expect(acts).toEqual([]);
    } finally { armed.on = false; }
  });

  it("the listed process and editor actions match the shared profile pin and do not require write roots", () => {
    const actions = new Set([...[...LIFTED, ...ACTING, ...NET, ...GAME].map(([n]) => n), "game_duplicate"]);
    const listed = PROFILE_TOOLS.filter((t) => actions.has(t.name));
    const pinned = PINNED_WITHOUT_WRITE_ROOTS.filter((name) => actions.has(name));
    expect(listed.map((t) => t.name)).toEqual(pinned);
    expect(listed.filter((t) => !t.reason.includes("writeRoots")).map((t) => t.name)).toEqual(pinned);
  });

  it("hands the watcher both the lane and the profile", async () => {
    const base = watcherBase({ ...setupConfig, lane: "W3", profile: "p" });
    expect(base).toMatchObject({ lane: "W3", ownerProfile: "p", profileMode: true });
    const run = vi.fn(async () => 0);
    await main(["--pid", "777", "--lane", "W3", "--owner-profile", "p", "--profile-mode"], run);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ lane: "W3", ownerProfile: "p", profileMode: true }));
  });
});
