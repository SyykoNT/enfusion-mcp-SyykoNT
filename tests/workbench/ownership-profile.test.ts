import { afterAll, describe, it, expect, vi, beforeEach } from "vitest";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), "emcp-own-")));
process.env.USERPROFILE = process.env.HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));

const sys = vi.hoisted(() => ({ created: 0, alive: new Set<number>(), taskkill: [] as string[][], watcher: [] as string[][], ignorePolite: false, onKill: () => {}, failReads: 0, links: new Map<string, string>() }));
vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldByLooks(orig));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  const native = (p: string) => sys.links.get(p) ?? real.realpathSync.native(p);
  const realpathSync = Object.assign((p: string) => real.realpathSync(p), { native });
  return { ...real, realpathSync, default: { ...real, realpathSync } };
});
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn: vi.fn(() => ({ pid: 4242, exitCode: null, signalCode: null, unref: () => {}, on: () => {} })),
  execFileSync: vi.fn((cmd: string, args: string[]) => {
    if (cmd === "tasklist") return [...sys.alive].map((p) => `"ArmaReforgerWorkbenchSteamDiag.exe","${p}","Console","1","1 K"`).join("\n");
    if (cmd === "taskkill") {
      sys.taskkill.push(args);
      sys.onKill();
      if (args.includes("/F") || !sys.ignorePolite) sys.alive.delete(4242);
      return "";
    }
    throw new Error(`unexpected ${cmd}`);
  }),
}));
vi.mock("../../src/watchdog/crash-sweep.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/crash-sweep.js")>()),
  saveCrashFolders: () => ({ saved: [], errors: [], capped: false }),
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  sleep: () => Promise.resolve(),
  isAlive: () => true,
  processInfo: (pid: number) =>
    pid === 4242 && sys.failReads-- > 0
      ? undefined
      : { pid, ppid: 1, cmd: "ArmaReforgerWorkbenchSteamDiag.exe", created: pid === 4242 ? sys.created : 1_000 },
  processInfoAsync: async (pid: number) => ({ pid, ppid: 1, cmd: "", created: (sys.created ||= Date.now()) }),
  readProcessIdentity: async (pid: number) => pid === 4242
    ? { state: "present", identity: { pid, created: sys.created, exe: join(home, "Tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe") } }
    : { state: "unknown" },
  spawnDetached: (_exe: string, args: string[]) => {
    sys.watcher.push(args);
    return 777;
  },
}));
vi.mock("../../src/utils/game-paths.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/game-paths.js")>()),
  findWorkbenchExe: () => join(home, "Tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe"),
}));

const { WorkbenchClient, WorkbenchError } = await import("../../src/workbench/client.js");
const { execFileSync, spawn } = await import("node:child_process");
const { WORKBENCH_INSTANCES, isOwned, pidInstanceFile, readInstance, workbenchOwnership, writeInstance } = await import("../../src/utils/instances.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { registerWbWatch } = await import("../../src/tools/wb-watch-tool.js");
const { owned, stubLaunch } = await import("../helpers/launch.js");
const { attachDeps, ensureWatched } = await import("../../src/watchdog/auto-attach.js");
const { main, startWatcher, watcherBase, runWatcher } = await import("../../src/watchdog/wb-watch.js");

const record = () => readInstance(pidInstanceFile(WORKBENCH_INSTANCES, 4242))!;
const live = () => ({ pid: 4242, ppid: 1, cmd: "ArmaReforgerWorkbenchSteamDiag.exe", created: sys.created });
const listeners = async () => JSON.stringify({ LocalAddress: "0.0.0.0", LocalPort: 5775, OwningProcess: 4242 });
const ownership = (profile?: string) => workbenchOwnership(5775, { platform: "win32", listeners, proc: async () => live(), profile });

const projects = join(home, "projects");
mkdirSync(join(projects, "TestAddon"), { recursive: true });
const gproj = join(projects, "TestAddon", "addon.gproj");
writeFileSync(gproj, 'GameProject {\n ID "TestAddon"\n GUID "1111111111111111"\n}\n');
const handlers = join("Scripts", "WorkbenchGame", "EnfusionMCP");
const bundled = fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url));
const current = (project: string) => {
  const dest = join(dirname(project), handlers);
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(bundled).filter((n) => n.endsWith(".c"))) copyFileSync(join(bundled, name), join(dest, name));
  return project;
};
current(gproj);

const config = (profile?: string) =>
  ({ projectPath: projects, writeRoots: [projects], workbenchPath: join(home, "Tools"), crashLogsDir: join(home, "Crash Logs"), workbenchHost: "127.0.0.1", workbenchPort: 5775, profile }) as Config;
function client(profile?: string, cfg = config(profile)) {
  const c = new WorkbenchClient("127.0.0.1", 5775, cfg);
  c.freeMemory = () => 16 * 2 ** 30;
  c.steamRunning = async () => true;
  c.preflightProbe.listeners = async () => '[{"LocalAddress":"127.0.0.1","LocalPort":80,"OwningProcess":4}]';
  c.preflightProbe.processes = async () => [];
  c.worldProbe = { netstat: async () => "", titles: async () => ({ unavailable: "not reached" }) };
  c.ownerProbe = { platform: "win32", listeners, proc: async () => live() };
  c.preflightProbe = { ...c.preflightProbe, alive: () => true };
  c.closeCandidates = async (_config, pids) => new Map(pids.map((pid) => [pid, sys.created]));
  return c;
}
function launchable(c: InstanceType<typeof WorkbenchClient>) {
  stubLaunch(c, "process", join(home, "Tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe"));
  c.preflightProbe = {
    ...c.preflightProbe,
    platform: "win32",
    netApi: async () => ({ enabled: 1, port: c.port }),
    listeners: async () => JSON.stringify({ LocalPort: 445, OwningProcess: 4 }),
    processes: async () => [],
  };
  delete (c as unknown as { ping?: unknown }).ping;
  c.pingRun = () => (c as unknown as { rawCall: (f: string, p: object, o: object) => Promise<void> })
    .rawCall("EMCP_WB_Ping", {}, { noWatch: true });
  return c;
}
function answering(c: InstanceType<typeof WorkbenchClient>, project: string | null) {
  const cmd = project ? `${live().cmd} -gproj "${project}"` : live().cmd;
  c.ownerProbe = { ...c.ownerProbe, proc: async () => ({ ...live(), cmd }) };
  c.laneState = async () => owned(4242, sys.created, { cmd });
  return c;
}
const raw = (c: InstanceType<typeof WorkbenchClient>) => vi.spyOn(c as unknown as { rawCall: (f: string) => Promise<unknown> }, "rawCall");
const windowsProject = process.platform === "win32";
const cannotVerifyProject = "This lane does not have a verified answering Workbench for this profile and exact project. Use its owning session or close it by hand before launching.";

async function launch(profile?: string, project = gproj) {
  sys.created = 0;
  sys.watcher = [];
  const c = launchable(client(profile, { ...config(profile), writeRoots: [dirname(project)] }));
  let calls = 0;
  raw(c).mockImplementation(async () => {
    if (profile === undefined && calls++ === 0) throw new Error("refused");
    return {};
  });
  const result = await c.ensureRunning(project);
  expect(result.outcome).toBe("launched");
}
const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const close = async (profile: string | undefined, args: Record<string, unknown> = { save: false, force: false }, exitOnSend = false) => {
  const c = client(profile);
  const sent: string[] = [];
  const kills: number[] = [];
  let alive = true;
  const titles = vi.fn(async () => ({ wins: [{ cls: "", text: "World Editor - TestAddon/Worlds/T.ent" }] }));
  c.closeTitles = titles;
  c.closePids = () => [4242];
  c.closeCandidates = async () => new Map([[4242, sys.created]]);
  c.runs = async () => alive ? [{ pid: 4242, created: sys.created, own: true }] : [];
  c.holdCloseRun = async () => ({
    kind: "held",
    holder: {
      state: async () => (alive ? "running" : "exited"),
      check: async () => undefined,
      kill: async () => (kills.push(4242), (alive = false), { issued: true, state: "exited" }),
      close: () => {},
    },
  });
  c.callPinned = async (func) => {
    sent.push(func);
    if (exitOnSend && func === "EMCP_WB_Exit") alive = false;
    if (func === "EMCP_WB_EditorControl") return { kind: "answered", result: { status: "ok", worldPath: "", absPath: "", prefabEditMode: false, gameMode: false, entityCount: 0 } as never };
    return { kind: "answered", result: {} as never };
  };
  let h!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
  registerWbLaunch({ registerTool: (n: string, _d: unknown, f: typeof h) => { if (n === "wb_close") h = f; } } as unknown as McpServer, config(profile), c);
  const r = await h(args);
  return { text: r.content[0].text, isError: r.isError, sent, kills, titles };
};

beforeEach(() => {
  sys.alive.clear();
  sys.taskkill = [];
  sys.ignorePolite = false;
  sys.onKill = () => {};
  sys.failReads = 0;
});

describe("ownership is per profile", () => {
  it("stdio launch preflight refuses a foreign listener before spawning", async () => {
    const c = launchable(client());
    const ping = raw(c).mockRejectedValue(new Error("refused"));
    c.ownerProbe.root = join(home, "preflight-foreign");
    c.preflightProbe.listeners = listeners;
    c.preflightProbe.processes = async () => [{ pid: 4242, ppid: 1, name: "ArmaReforgerWorkbenchSteamDiag.exe" }];
    const start = vi.mocked(spawn);
    const before = start.mock.calls.length;
    await expect(c.ensureRunning(gproj)).rejects.toThrow("port 5775 is held by PID 4242 (ArmaReforgerWorkbenchSteamDiag.exe), a Workbench that is foreign. Nothing was written or started.");
    expect(ping).toHaveBeenCalledTimes(1);
    expect(start.mock.calls).toHaveLength(before);
  });

  it("profile launch rejects a foreign listener before preflight, without disclosing its identity", async () => {
    const c = launchable(client("a"));
    c.laneState = async () => ({ answer: "foreign", pid: 4242, reason: "foreign listener" });
    const ping = raw(c);
    const startLock = vi.spyOn(c, "startLock");
    const before = vi.mocked(spawn).mock.calls.length;
    const result = c.ensureRunning(gproj);
    await expect(result).rejects.toThrow(/^This lane does not have a verified answering Workbench for this profile and exact project\./);
    await expect(result).rejects.not.toThrow(/4242/);
    expect(ping).not.toHaveBeenCalled();
    expect(startLock).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(before);
  });

  it.skipIf(process.platform !== "win32")("a launch records its profile, and its watcher gets it", async () => {
    await launch("a");
    expect(record().profile).toBe("a");
    expect(flag(sys.watcher[0], "--owner-profile")).toBe("a");
    expect(sys.watcher[0]).toContain("--profile-mode");
    expect(flag(sys.watcher[0], "--pid")).toBe("4242");
    expect(flag(sys.watcher[0], "--start-time")).toBe(String(sys.created));
  });

  it.skipIf(process.platform !== "win32")("outside a profile the record has no profile and the watcher no flag", async () => {
    await launch();
    expect(record()).not.toHaveProperty("profile");
    expect(sys.watcher[0]).not.toContain("--owner-profile");
    expect(sys.watcher[0]).not.toContain("--profile-mode");
  });

  it.skipIf(process.platform !== "win32")("a record of profile a is owned for a, foreign for b and for no profile", async () => {
    await launch("a");
    expect(await ownership("a")).toMatchObject({ state: "owned", why: "started by this MCP" });
    for (const other of ["b", undefined]) {
      expect(await ownership(other)).toMatchObject({ state: "foreign", why: 'started by profile "a"' });
      expect(isOwned(4242, WORKBENCH_INSTANCES, live(), other)).toBe(false);
    }
    expect(isOwned(4242, WORKBENCH_INSTANCES, live(), "a")).toBe(true);
  });

  it.skipIf(process.platform !== "win32")("a record without a profile is owned outside one and foreign for a", async () => {
    await launch();
    expect(await ownership()).toMatchObject({ state: "owned" });
    expect(await ownership("a")).toMatchObject({ state: "foreign", why: "started outside a profile" });
  });

  it.skipIf(process.platform !== "win32")("an owner MCP that has ended hands the Workbench to its own profile only", async () => {
    await launch("a");
    await writeInstance(pidInstanceFile(WORKBENCH_INSTANCES, 4242), { ...record(), ownerPid: 2_147_483_000, ownerCreated: 5 });
    expect(await ownership("a")).toMatchObject({ state: "owned", why: "started by an MCP that has ended" });
    expect(await ownership("b")).toMatchObject({ state: "foreign", why: 'started by profile "a"' });
  });

  it.skipIf(process.platform !== "win32")("the client's own check uses its session's profile", async () => {
    await launch("a");
    expect(await client("a").portOwnerInfo()).toMatchObject({ pid: 4242, owned: true });
    expect(await client("b").portOwnerInfo()).toMatchObject({ pid: 4242, owned: false, why: 'started by profile "a"' });
  });

  it.skipIf(process.platform !== "win32")("wb_close of another profile touches nothing", async () => {
    await launch("a");
    const r = await close("b", { save: false, force: true });
    expect(r.text).toContain("**refused (");
    expect([r.sent, r.kills, sys.taskkill]).toEqual([[], [], []]);
  });

  it.skipIf(process.platform !== "win32")("wb_close of the launching profile can end its run without saving", async () => {
    await launch("a");
    const r = await close("a", { save: false, force: true });
    expect(r.text).toContain("**closed.**");
    expect([r.sent, r.kills, sys.taskkill]).toEqual([["EMCP_WB_Exit"], [4242], []]);
  });

  it.skipIf(process.platform !== "win32")("wb_close outside a profile sends the exit, and force kills a run that stays", async () => {
    await launch();
    const r = await close(undefined, { save: false, force: true });
    expect(r.sent).toEqual(["EMCP_WB_Exit"]);
    expect(r.kills).toEqual([4242]);
    expect(r.text).toContain("ended through its process handle.");
    expect(sys.taskkill).toEqual([]);
  });

  it.skipIf(process.platform !== "win32").each<[string, boolean]>([["a", true], ["b", false]])("wb_watch start of profile %s on a's Workbench: owned %s", async (profile, owned) => {
    await launch("a");
    sys.watcher = [];
    let h!: (a: Record<string, unknown>) => Promise<unknown>;
    registerWbWatch({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = f; } } as unknown as McpServer, config(profile));
    await h({ action: "start", pid: 4242 });
    expect(sys.watcher[0].includes("--owned")).toBe(owned);
    expect(flag(sys.watcher[0], "--owner-profile")).toBe(profile);
    expect(sys.watcher[0]).toContain("--profile-mode");
  });

  it.skipIf(process.platform !== "win32")("wb_watch start outside a profile starts the watcher without --profile-mode", async () => {
    await launch();
    sys.watcher = [];
    let h!: (a: Record<string, unknown>) => Promise<unknown>;
    registerWbWatch({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = f; } } as unknown as McpServer, config());
    await h({ action: "start", pid: 4242 });
    expect(sys.watcher).toHaveLength(1);
    expect(sys.watcher[0]).not.toContain("--profile-mode");
  });

  it.skipIf(process.platform !== "win32").each<[string | undefined]>([["a"], [undefined]])("the automatic attach of a session with profile %s starts its watcher with --profile-mode only under a profile", async (profile) => {
    await launch(profile);
    sys.watcher = [];
    const stateDir = mkdtempSync(join(home, "attach-"));
    await ensureWatched(5775, "127.0.0.1", {
      ...attachDeps(config(profile)), stateDir, platform: "win32", settleMs: 0,
      netstat: async () => "  TCP    0.0.0.0:5775    0.0.0.0:0    LISTENING    4242\r\n",
      proc: async () => live(),
    });
    expect(sys.watcher).toHaveLength(1);
    expect(sys.watcher[0].includes("--profile-mode")).toBe(profile !== undefined);
  });

  it.skipIf(process.platform !== "win32")("the automatic attach decides and starts its watcher for its session's profile", async () => {
    await launch("a");
    expect(attachDeps(config("a")).owned(4242, live())).toBe(true);
    expect(attachDeps(config("b")).owned(4242, live())).toBe(false);
    expect(attachDeps(config("b")).base.ownerProfile).toBe("b");
  });

  it.skipIf(process.platform !== "win32").each(["a", "b", undefined])("the watcher started for profile %s keeps its profile arguments", async (profile) => {
    await launch("a");
    sys.watcher = [];
    await startWatcher({ pid: 4242, startTime: sys.created, owned: true, ...watcherBase(config(profile)), host: "127.0.0.1", port: 5775 });
    const run = vi.fn<typeof runWatcher>(async () => 0);
    await main(sys.watcher[0].slice(1), run);
    const o = run.mock.calls[0][0];
    expect(o.ownerProfile).toBe(profile);
    expect(!!o.profileMode).toBe(profile !== undefined);
    expect(sys.taskkill).toEqual([]);
  });
});

describe("a profile launch writes into no addon", () => {
  const sibling = join(projects, "EnfusionMCP");
  const addonDir = (name: string) => {
    const dir = join(projects, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "${name}"\n GUID "3333333333333333"\n}\n`);
    return dir;
  };
  const files = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => [join(e.parentPath, e.name), e.isFile() ? readFileSync(join(e.parentPath, e.name)) : null]);

  async function run(profile: string | undefined, running: boolean, dir = addonDir(`P_${profile}_${running}`), settings: Partial<Config> = {}) {
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "keep.txt"), "mine");
    const project = join(dir, "addon.gproj");
    if (profile !== undefined) current(project);
    if (running) await launch(profile, project);
    else sys.created = 0;
    sys.watcher = [];
    const cfg = { ...config(profile), ...settings };
    const c = launchable(client(profile, cfg));
    if (running) answering(c, project);
    const install = vi.spyOn(c as unknown as { installHandlerScripts: () => undefined }, "installHandlerScripts");
    const cleanup = vi.spyOn(c as unknown as { standaloneNote: () => void }, "standaloneNote");
    const writer = vi.spyOn(c, "writeHandlers");
    let calls = 0;
    const rawCall = raw(c);
    rawCall.mockImplementation(async () => {
      if (profile === undefined && !running && calls++ < 2) throw new WorkbenchError("refused", "CONNECTION_REFUSED");
      return {};
    });
    let h!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
    let description = "";
    registerWbLaunch({ registerTool: (n: string, d: { description: string }, f: typeof h) => { if (n === "wb_launch") [h, description] = [f, d.description]; } } as unknown as McpServer, cfg, c);
    vi.mocked(execFileSync).mockClear();
    const before = files(dir);
    const r = await h({ gprojPath: project, worldPath: running ? "worlds/T.ent" : undefined });
    const git = vi.mocked(execFileSync).mock.calls.filter(([cmd]) => cmd === "git").length;
    return { r, text: r.content[0].text, description, install, cleanup, writer, git, dir, before, polled: rawCall.mock.calls.length };
  }

  it.skipIf(process.platform !== "win32").each(["a", undefined])("normal desktop launch records Default and permits close for profile %j", async (profile) => {
    vi.stubEnv("ENFUSION_WORKBENCH_DESKTOP", "normal");
    try {
      const launched = await run(profile, false, addonDir(`Normal_${profile}`));
      expect(launched.r.isError, launched.text).toBeUndefined();
      const pin = record();
      expect(pin.desktop).toBe("Default");
      expect(sys.watcher).toHaveLength(1);
      expect(["--pid", "--start-time", "--exe"].map((arg) => flag(sys.watcher[0], arg)))
        .toEqual([String(pin.pid), String(pin.created), pin.exe]);
      expect(sys.watcher[0].includes("--profile-mode")).toBe(profile !== undefined);
      const r = await close(profile, { save: false, force: false }, true);
      expect(r.isError, r.text).toBeUndefined();
      expect(r.text).toMatch(profile ? /^\*\*closed\./ : /^\*\*Workbench closed\./);
      expect(r.titles.mock.calls).toEqual(profile ? [[4242, sys.created, "Default"], [4242, sys.created, "Default"]] : []);
      expect([r.sent, r.kills, sys.taskkill]).toEqual([profile ? ["EMCP_WB_EditorControl", "EMCP_WB_Exit"] : ["EMCP_WB_Exit"], [], []]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform !== "win32").each([false, true])("under a profile (Workbench already running: %s): no install, exclude or sibling removal, and the reply says so", async (running) => {
    const { r, text, description, install, cleanup, writer, git, dir, before, polled } = await run("a", running);
    if (running && !windowsProject) {
      expect(polled).toBe(0);
      expect(r.isError, text).toBe(true);
      expect(text).toContain(cannotVerifyProject);
    } else {
      expect(polled).toBe(1);
      expect(r.isError, text).toBeUndefined();
      expect(text.split("\n")[0]).toBe(running ? "**Shared**" : "**Ready and owned**");
      expect(text).toContain(running ? "No ownership was granted and no launch record was written." : "Nothing was written into any addon.");
      if (running) expect(text).toContain("worldPath was not opened");
    }
    for (const t of [text, description]) expect(t).not.toMatch(/wb_cleanup|wb_state|wb_open_resource|handler scripts installed|All `wb_\*` tools/);
    expect([install, cleanup, writer].map((s) => s.mock.calls.length)).toEqual([0, 0, 0]);
    expect(git).toBe(0);
    expect(readFileSync(join(sibling, "keep.txt"), "utf8")).toBe("mine");
    expect(files(dir)).toEqual(before);
    expect(sys.watcher).toHaveLength(running ? 0 : 1);
    if (!running) expect(sys.watcher[0]).toContain("--profile-mode");
  }, 20_000);

  it.skipIf(process.platform !== "win32")("without a profile the launch installs the handlers and names the leftover sibling, which it keeps", async () => {
    const { text, description, install, cleanup, dir } = await run(undefined, false);
    expect(text).toContain("handler scripts installed");
    expect(description).toContain("wb_cleanup");
    expect([install, cleanup].map((s) => s.mock.calls.length)).toEqual([1, 1]);
    expect(text).toContain("it was not deleted");
    expect(existsSync(join(sibling, "keep.txt"))).toBe(true);
    expect(existsSync(join(dir, "Scripts", "WorkbenchGame", "EnfusionMCP", "EMCP_WB_Ping.c"))).toBe(true);
  });

  it("a profile launch with no project at all is refused and creates no standalone EnfusionMCP addon", async () => {
    const empty = join(home, "empty-projects");
    mkdirSync(empty, { recursive: true });
    const c = launchable(client("a"));
    (c as unknown as { config: Config }).config = { ...config("a"), projectPath: empty };
    raw(c).mockImplementation(async () => {
      throw new WorkbenchError("refused", "CONNECTION_REFUSED");
    });
    vi.mocked(spawn).mockClear();
    await expect(c.ensureRunning()).rejects.toThrow(/Pass gprojPath.*writeRoots.*stdio/);
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(join(empty, "EnfusionMCP"))).toBe(false);
  });

  it("a profile still refuses to open an addon in a forbidden folder", async () => {
    const cache = join(home, "forbidden");
    const dir = join(cache, "Mod");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), 'GameProject {\n ID "Mod"\n GUID "4444444444444444"\n}\n');
    const { r, text } = await run("a", false, dir, { workshopPath: cache, writeRoots: [home] });
    expect(r.isError).toBe(true);
    expect(text).toMatch(/is inside .*wb_launch does not open it/);
    expect(sys.watcher).toEqual([]);
  });

  it.each<[string | undefined, number]>([["a", 0], [undefined, 1]])("diagnose of profile %s starts the automatic watch %d times", async (profile, times) => {
    const c = client(profile);
    (c as unknown as { config: Config }).config = { ...config(profile), autoWatch: true };
    const watch = vi.fn(async () => ({ ok: true, text: "" }));
    c.watchCheck = watch;
    Object.assign(c, { port: 1 });
    await c.diagnose();
    await new Promise((r) => setImmediate(r));
    expect(watch).toHaveBeenCalledTimes(times);
  });
});

describe("a profile opens and shares only its own projects", () => {
  const area = join(home, "a7");
  const make = (...parts: string[]) => {
    const dir = join(area, ...parts);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), 'GameProject {\n ID "A7"\n GUID "5555555555555555"\n}\n');
    return join(dir, "addon.gproj");
  };
  const mine = current(make("projects", "roots", "Mine"));
  const beside = current(make("projects", "Beside"));
  const away = make("away", "Away");
  const roots = join(area, "projects", "roots");
  symlinkSync(join(area, "away", "Away"), join(roots, "Link"), "junction");
  const linked = join(roots, "Link", "addon.gproj");
  const own = join(area, "projects");

  function session(profile: string | undefined, settings: Partial<Config>, running?: string | null) {
    const cfg = { ...config(profile), projectPath: own, writeRoots: [roots], autoWatch: true, ...settings };
    const c = launchable(client(profile, cfg));
    if (running !== undefined) answering(c, running);
    else sys.created = 0;
    const watch = vi.fn(async () => ({ ok: true, text: "" }));
    c.watchCheck = watch;
    const listen = vi.fn(listeners);
    const proc = vi.fn(c.ownerProbe.proc!);
    c.ownerProbe = { platform: "win32", listeners: listen, proc };
    const lane = vi.spyOn(c, "laneState");
    let calls = 0;
    const rawCall = raw(c).mockImplementation(async () => {
      if (profile === undefined && running === undefined && calls++ < 2) throw new WorkbenchError("refused", "CONNECTION_REFUSED");
      return {};
    });
    let h!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
    registerWbLaunch({ registerTool: (n: string, _d: unknown, f: typeof h) => { if (n === "wb_launch") h = f; } } as unknown as McpServer, cfg, c);
    sys.watcher = [];
    vi.mocked(spawn).mockClear();
    return { launch: async (gprojPath?: string) => { const r = await h({ gprojPath }); return { isError: !!r.isError, text: r.content[0].text }; }, watch, listen, proc, lane, rawCall };
  }

  it.skipIf(process.platform !== "win32")("a gproj inside writeRoots launches", async () => {
    const r = await session("a", {}).launch(mine);
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/^\*\*Ready and owned\*\*/);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Partial<Config>, string]>([
    ["beside writeRoots, inside projectPath", { writeRoots: [roots] }, beside],
    ["outside projectPath, without writeRoots", { writeRoots: undefined }, away],
    ["inside projectPath, without writeRoots", { writeRoots: undefined }, beside],
    ["behind a junction in writeRoots that leads out", { writeRoots: [roots] }, linked],
    ["relative, though it leads inside from here", { writeRoots: [roots] }, relative(process.cwd(), mine)],
    ["missing", { writeRoots: [roots] }, join(roots, "None", "addon.gproj")],
    ["not a .gproj", { writeRoots: [roots] }, join(roots, "Mine")],
    ["empty", {}, ""],
  ])("a gproj %s is refused with no spawn, NET API call, listener or process read", async (_name, settings, gproj) => {
    const s = session("a", settings);
    const r = await s.launch(gproj);
    expect(r).toEqual({ isError: true, text: expect.stringMatching(/^\*\*Refused\*\*\n\n/) });
    for (const f of [spawn, s.rawCall, s.listen, s.proc, s.lane, s.watch]) expect(f).not.toHaveBeenCalled();
    expect(sys.watcher).toEqual([]);
  });

  it("a gproj file that is a link leading out of its folder's roots is refused", async () => {
    sys.links.set(mine, away);
    const s = session("a", { writeRoots: [roots] });
    const r = await s.launch(mine);
    sys.links.clear();
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`${mine} is not a .gproj inside`);
    expect(s.lane).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("without gprojPath a profile does not pick a project even with a default mod", async () => {
    const s = session("a", { defaultMod: "Beside" });
    const r = await s.launch();
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\*\*Refused\*\*[\s\S]*Pass gprojPath.*writeRoots.*stdio/);
    expect(s.lane).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "win32").each<[string, string | null, string | undefined]>([
    ["outside", beside, undefined],
    ["outside, asked for by its own path", beside, beside],
    ["outside, while asking for an inside one", beside, mine],
    ["unknown", null, mine],
  ])("sharing a Workbench whose gproj is %s is refused and gets no watcher", async (_name, running, asked) => {
    await launch("a", running ?? mine);
    const s = session("a", { writeRoots: [roots] }, running);
    const before = record();
    const r = await s.launch(asked);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\*\*Refused\*\*/);
    expect(r.text).not.toMatch(/Already Running|\*\*Shared\*\*/);
    expect(s.lane).toHaveBeenCalledTimes(asked === mine ? 1 : 0);
    expect(s.rawCall).not.toHaveBeenCalled();
    expect(s.watch).not.toHaveBeenCalled();
    expect(sys.watcher).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
    expect(record()).toEqual(before);
  });

  it.skipIf(process.platform !== "win32")("sharing the profile's Workbench on the exact project does not attach another watcher", async () => {
    await launch("a", mine);
    const s = session("a", { writeRoots: [roots] }, mine);
    const before = record();
    const r = await s.launch(mine);
    if (windowsProject) {
      expect(r.isError).toBe(false);
      expect(r.text).toMatch(/^\*\*Shared\*\*[\s\S]*No ownership was granted and no launch record was written/);
      expect(s.rawCall).toHaveBeenCalledExactlyOnceWith("EMCP_WB_Ping", {}, { noWatch: true });
    } else {
      expect(r.isError).toBe(true);
      expect(r.text).toContain(cannotVerifyProject);
      expect(s.rawCall).not.toHaveBeenCalled();
    }
    expect(s.watch).not.toHaveBeenCalled();
    expect(sys.watcher).toEqual([]);
    expect(record()).toEqual(before);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "win32")("without a profile any gproj is opened and shared as before", async () => {
    const other = make("stdio", "Other");
    const r = await session(undefined, { writeRoots: [roots] }).launch(other);
    expect(r.isError, r.text).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);
    const shared = await session(undefined, { writeRoots: [roots] }, beside).launch();
    expect(shared.text).toContain("**Workbench Already Running**");
  });
});
