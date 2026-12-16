import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SearchEngine } from "../../src/index/search-engine.js";
import type { PatternLibrary } from "../../src/patterns/loader.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { ownWorkbench } from "../helpers/own-workbench.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-wbimg-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
const W2 = "D:\\example\\Workbench Lanes\\W2\\ExampleWorkbench.exe";
const CMD = `"${W2}" -gproj x`;
vi.mock("../../src/workbench/cli.js", async (orig) => ({
  ...(await orig<typeof import("../../src/workbench/cli.js")>()),
  compileAddon: vi.fn(),
  packAddon: vi.fn(),
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  findPids: (image: string) => (image === "ExampleWorkbench.exe" ? [777] : []),
  processInfo: (pid: number) => ({ pid, ppid: 1, cmd: CMD, created: 1, exe: W2 }),
  readProcessIdentity: async (pid: number) => ({ state: "present", identity: { pid, created: 1, exe: W2 } }),
  workbenchCommandLines: (images: string[]) => (images.includes("ExampleWorkbench.exe") ? [{ pid: 777, gproj: "" }] : []),
  clientProcesses: () => [],
  serverProcesses: () => [],
  spawnDetached: () => 1234,
}));

const { loadConfig } = await import("../../src/config.js");
const cli = await import("../../src/workbench/cli.js");
const { registerWbWatch } = await import("../../src/tools/wb-watch-tool.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { registerEnvCheck } = await import("../../src/tools/env-check.js");
const { registerMod } = await import("../../src/tools/mod.js");
const { registerGameDuplicate } = await import("../../src/tools/game-duplicate.js");
const { registerScriptCreate } = await import("../../src/tools/script-create.js");
const { attachDeps, ensureWatched } = await import("../../src/watchdog/auto-attach.js");
const { sweepCrashes } = await import("../../src/watchdog/wb-watch.js");
const { WorkbenchClient: Client, WorkbenchError } = await import("../../src/workbench/client.js");

const root = mkdtempSync(join(tmpdir(), "emcp-wbimg-"));
const projects = join(root, "projects");
mkdirSync(join(projects, "Clean"), { recursive: true });
writeFileSync(join(projects, "Clean", "addon.gproj"), `GameProject {\n ID "Clean"\n GUID "1111111111111111"\n}\n`);
const lanes = join(root, "lanes.json");
writeFileSync(lanes, JSON.stringify({ W1: { exe: "X:\\stock\\ArmaReforgerWorkbenchSteamDiag.exe", netApiPort: 5775 }, W2: { exe: W2, netApiPort: 5776 } }));
const without = join(root, "without.json");
writeFileSync(without, JSON.stringify({ W3: { exe: "X:\\other.exe", netApiPort: 5777 } }));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function config(file?: string, lane = "W3") {
  vi.stubEnv("ENFUSION_WORKBENCH_LANE", lane);
  vi.stubEnv("ENFUSION_WORKBENCH_PORT", "5777");
  vi.stubEnv("ENFUSION_LANES_FILE", file ?? "");
  vi.stubEnv("ENFUSION_PROJECT_PATH", projects);
  const c = loadConfig();
  vi.unstubAllEnvs();
  return c;
}

type Handler = (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
function tool(name: string, register: (server: McpServer) => void): Handler {
  const tools: Record<string, Handler> = {};
  register({ registerTool: (n: string, _d: unknown, h: Handler) => { tools[n] = h; } } as unknown as McpServer);
  return tools[name];
}
const text = async (h: Handler, a: Record<string, unknown> = {}) => (await h(a)).content[0].text;

describe("a lane-copy Workbench", () => {
  it("wb_watch start takes it only when the lanes file lists its exe", async () => {
    const start = (file?: string) => text(tool("wb_watch", (s) => registerWbWatch(s, config(file, "W1"))), { action: "start", pid: 777 });
    expect(await start()).toBe("PID 777 is not a Workbench process.");
    expect(await start(without)).toBe("PID 777 is not a Workbench process.");
    expect(await start(lanes)).toBe("Watching Workbench PID 777 (not owned: never closed or killed) with watcher PID 1234. dismissLeakAssert = watched, authorizeScripts = watched. autoRecover only observes and reports when manual action is needed. Check it with wb_watch status. This watcher only reports: it presses, recovers and ends nothing, because no launch record (not started by wb_launch).");
  });

  it("is watched by the automatic attach only when listed", async () => {
    const attach = (file?: string) => {
      const d = attachDeps(config(file));
      return ensureWatched(5777, "127.0.0.1", {
        ...d, stateDir: mkdtempSync(join(root, "watch-")), platform: "win32", settleMs: 0,
        netstat: async () => "  TCP    0.0.0.0:5777    0.0.0.0:0    LISTENING    777\r\n",
        proc: async (pid) => ({ pid, ppid: 1, cmd: CMD, created: 1 }),
        owned: () => false, alive: () => true, start: vi.fn(() => 700),
      });
    };
    expect((await attach()).text).toBe("Workbench not watched: port 5777 held by PID 777, not a Workbench this MCP can watch.");
    expect((await attach(lanes)).text).toContain("did not take Workbench PID 777");
  });

  it("env_check says Workbench is running only when listed", async () => {
    const run = (file?: string) => text(tool("env_check", (s) => registerEnvCheck(s, { ...config(file), gamePath: join(root, "game") }, { ping: async () => false } as unknown as WorkbenchClient)));
    expect(await run()).toContain("- Workbench: no");
    expect(await run(lanes)).toContain("- Workbench: yes");
  });

  it("wb_close lists it only when listed", async () => {
    const close = (file?: string) => {
      const cfg = config(file, "W1"), client = new Client("127.0.0.1", 5777, cfg);
      client.ownerProbe.listeners = async () => JSON.stringify([{ LocalPort: 445, OwningProcess: 4 }]);
      client.closeCandidates = async () => new Map();
      return text(tool("wb_close", (s) => registerWbLaunch(s, cfg, client)), { save: true, force: false });
    };
    expect(await close()).toBe("Workbench is not running.");
    expect(await close(lanes)).toContain("Not touched: Workbench pid 777");
  });

  it("does not probe a lane image for a timeout on the no-lane route", async () => {
    const probed = async (file?: string) => {
      const c = new Client("127.0.0.1", 1, { ...config(file), lane: undefined, autoWatch: false });
      ownWorkbench(c, 777, `"${W2}" -gproj x`);
      const silent = Object.assign(new WorkbenchError("timed out", "TIMEOUT"), { peer: { pid: 777, created: 1_000 } });
      vi.spyOn(c as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockRejectedValue(silent);
      c.dialogProbe = vi.fn(async () => []);
      await expect(c.call("EMCP_WB_Ping")).rejects.toThrow("timed out");
      return vi.mocked(c.dialogProbe).mock.calls.flatMap(([pids]) => pids);
    };
    expect(await probed()).toEqual([]);
    expect(await probed(lanes)).toEqual([]);
  });

  it.each([
    { action: "compile" },
    { action: "pack", outputPath: join(root, "packed-out") },
  ])("makes mod $action refuse", async (args) => {
    const mod = tool("mod", (s) => registerMod(s, config(lanes, "W1"), {} as SearchEngine, {} as PatternLibrary));
    const r = await mod({ ...args, addonName: "Clean" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^Workbench is open: PID 777 \(unknown project\)/);
    expect(cli.compileAddon).not.toHaveBeenCalled();
    expect(cli.packAddon).not.toHaveBeenCalled();
  });

  it("makes game_duplicate register the copy only when listed", async () => {
    const game = join(root, "dup-game");
    mkdirSync(join(game, "addons", "data", "Configs"), { recursive: true });
    writeFileSync(join(game, "addons", "data", "Configs", "Base.conf"), "SCR_Foo {\n}\n");
    const call = vi.fn(async (_s: string, a: { path: string }) => { writeFileSync(`${a.path}.meta`, "MetaFileClass {\n}\n"); return { status: "ok" }; });
    const run = (file: string | undefined, destPath: string) => {
      const dup = tool("game_duplicate", (s) => registerGameDuplicate(s, { ...config(file, "W1"), gamePath: game }, { call } as unknown as WorkbenchClient));
      return text(dup, { sourcePath: "Configs/Base.conf", destPath, projectPath: join(projects, "Clean"), register: true });
    };
    expect(await run(undefined, "Configs/A.conf")).not.toContain("Registered with Workbench");
    expect(call).not.toHaveBeenCalled();
    expect(await run(lanes, "Configs/B.conf")).toContain("Registered with Workbench");
    expect(call).toHaveBeenCalledWith("EMCP_WB_Resources", expect.objectContaining({ action: "register" }), expect.anything());
  });

  it("gets the script_create rebuild note only when listed", async () => {
    const run = (file: string | undefined, className: string) =>
      text(tool("script_create", (s) => registerScriptCreate(s, config(file, "W1"))), { className, scriptType: "component", projectPath: join(projects, "Clean") });
    expect(await run(undefined, "SDI2_A")).not.toContain("Workbench is open");
    expect(await run(lanes, "SDI2_B")).toContain("Workbench is open: it auto-rebuilds");
  });

  it("counts as running for the crash sweep", async () => {
    const startOf = vi.fn(() => undefined);
    const run = (file?: string) => sweepCrashes(join(root, "logs"), join(root, "crashes"), join(root, "state"), { workbenchLaneExes: config(file).workbenchLaneExes, startOf });
    await run();
    expect(startOf).not.toHaveBeenCalled();
    await run(lanes);
    expect(startOf).toHaveBeenCalledWith(777);
  });
});
