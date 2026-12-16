import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { nobody, owned, stubLaunch } from "../helpers/launch.js";
import { existsSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { ProcInfo } from "../../src/utils/process.js";
import type { HelperWin } from "../../src/watchdog/win-helper.js";

const home = mkdtempSync(join(tmpdir(), "emcp-lw-home-"));
process.env.USERPROFILE = process.env.HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }), 120_000);

const sys = vi.hoisted(() => ({
  spawnEnv: [] as NodeJS.ProcessEnv[], spawnArgs: [] as string[][], listeners: [] as string[], watcher: [] as string[][], alive: true,
  order: [] as string[], sweepArgs: [] as unknown[][], saved: [] as { folder: string; dest: string }[], errors: [] as string[],
  killed: [] as number[][],
  reads: [] as (number | undefined)[], readCount: 0, exitCode: null as number | null, signalCode: null as string | null,
  pid: 4242 as number | undefined, ownCreated: 1_000 as number | undefined, ownReads: 0,
  ownRowPid: undefined as unknown, childRowPid: undefined as unknown,
  launchRows: [] as ProcInfo[], launchReads: [] as number[], launchEnds: [] as number[],
  launchWins: undefined as undefined | (() => HelperWin[] | { unavailable: string }),
}));
const shown = vi.hoisted(() => ({ popup: undefined as object | undefined }));
vi.mock("../../src/watchdog/popups.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/popups.js")>()),
  untilPopup: () => ({ signal: new AbortController().signal, popup: () => shown.popup, stop: () => {} }),
}));
vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldByLooks(orig));
vi.mock("../../src/watchdog/crash-sweep.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/crash-sweep.js")>()),
  saveCrashFolders: vi.fn((...a: unknown[]) => {
    sys.order.push("sweep");
    sys.sweepArgs.push(a);
    return { saved: sys.saved, errors: sys.errors, capped: false };
  }),
}));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn: vi.fn((_exe: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
    sys.order.push("spawn");
    sys.spawnArgs.push(args);
    sys.spawnEnv.push(opts.env ?? {});
    return { pid: sys.pid, exitCode: sys.exitCode, signalCode: sys.signalCode, unref: () => {}, on: (ev: string) => sys.listeners.push(ev) };
  }),
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  findPids: () => [],
  processInfo: (pid: number) => {
    if (pid !== process.pid) return undefined;
    sys.ownReads++;
    return sys.ownCreated === undefined ? undefined : { pid: (sys.ownRowPid ?? pid) as number, ppid: 1, cmd: "", created: sys.ownCreated };
  },
  processInfoAsync: async (pid: number) => {
    const created = sys.readCount++ < sys.reads.length ? sys.reads[sys.readCount - 1] : Date.now();
    if (pid === sys.pid && created !== undefined && sys.launchWins && !sys.launchRows.length) sys.launchRows = [
      { pid, ppid: 1, cmd: "", created, exe: "C:\\fixture.exe" },
      { pid: pid + 1, ppid: pid, cmd: "", created: created + 1, exe: "C:\\CrashReporter.exe" },
    ];
    return created === undefined ? undefined : { pid: (sys.childRowPid ?? pid) as number, ppid: 1, cmd: "", created };
  },
  launchProcessSnapshot: async () => sys.launchRows.filter(r => !sys.launchEnds.includes(r.pid)),
  killPids: vi.fn((pids: number[]) => sys.killed.push(pids)),
  isAlive: () => sys.alive,
  spawnDetached: vi.fn((_exe: string, args: string[]) => {
    sys.watcher.push(args);
    return 777;
  }),
}));
vi.mock("../../src/utils/lane-process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/lane-process.js")>()),
  endExactProcess: async ({ pid }: { pid: number }) => { sys.launchEnds.push(pid); },
}));
vi.mock("../../src/watchdog/win-helper.js", async (orig) => {
  const m = await orig<typeof import("../../src/watchdog/win-helper.js")>();
  return { ...m, helper: { ...m.helper, launchWindows: async () => {
    sys.launchReads.push(Date.now());
    const wins = sys.launchWins?.() ?? [];
    return Array.isArray(wins) ? { rows: [{ pid: 4243, wins }] } : wins;
  } } };
});
vi.mock("../../src/utils/game-paths.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/game-paths.js")>()),
  findWorkbenchExe: () => join(home, "Tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe"),
}));

vi.mock("../../src/workbench/launch-preflight.js", async (orig) => {
  const m = await orig<typeof import("../../src/workbench/launch-preflight.js")>();
  m.probe.platform = "linux";
  return m;
});
const { WorkbenchClient, WorkbenchError } = await import("../../src/workbench/client.js");
const { isOwned, readInstance, pidInstanceFile, workbenchOwnership, WORKBENCH_INSTANCES } = await import("../../src/utils/instances.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { logger } = await import("../../src/utils/logger.js");

const crashRoot = join(home, "Crash Logs");
const GB = 2 ** 30;

function client(extra: Partial<Config> = {}, Client = WorkbenchClient) {
  const projects = join(home, "projects");
  mkdirSync(join(projects, "TestAddon"), { recursive: true });
  writeFileSync(join(projects, "TestAddon", "addon.gproj"), 'GameProject {\n ID "TestAddon"\n GUID "1111111111111111"\n}\n');
  const c = new Client("127.0.0.1", 5775, { projectPath: projects, workbenchPath: join(home, "Tools"), crashLogsDir: crashRoot, ...extra } as Config);
  c.freeMemory = () => 16 * GB;
  c.steamRunning = async () => true;
  stubLaunch(c, "process", join(home, "Tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe"));
  vi.spyOn(c as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockResolvedValue({});
  return { c, gproj: join(projects, "TestAddon", "addon.gproj") };
}

const reply = (c: InstanceType<typeof WorkbenchClient>, gproj: string) => c.ensureRunning(gproj).then((r) => r.note, (e: Error) => e.message);

beforeEach(() => {
  sys.spawnEnv = [];
  sys.spawnArgs = [];
  sys.listeners = [];
  sys.watcher = [];
  sys.alive = true;
  sys.order = [];
  sys.sweepArgs = [];
  sys.saved = [];
  sys.errors = [];
  sys.killed = [];
  sys.reads = [];
  sys.readCount = 0;
  sys.exitCode = null;
  sys.signalCode = null;
  sys.pid = 4242;
  sys.ownCreated = 1_000;
  sys.ownRowPid = undefined;
  sys.childRowPid = undefined;
  sys.launchRows = [];
  sys.launchWins = undefined;
  sys.launchReads = [];
  sys.launchEnds = [];
});

async function coldClient() {
  vi.resetModules();
  return (await import("../../src/workbench/client.js")).WorkbenchClient;
}

describe("launchWorkbench records and watches what it starts", () => {
  it.skipIf(process.platform !== "win32")("writes no ownerCreated and says so when this process cannot be read", async () => {
    rmSync(pidInstanceFile(WORKBENCH_INSTANCES, 4242), { force: true });
    sys.ownCreated = undefined;
    const { c, gproj } = client({}, await coldClient());
    vi.useFakeTimers();
    try {
      const done = reply(c, gproj);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await done).toContain("Ownership of Workbench PID 4242 could not be recorded");
    } finally {
      vi.useRealTimers();
    }
    expect(readInstance(pidInstanceFile(WORKBENCH_INSTANCES, 4242))!.created).toBeDefined();
    expect(readInstance(pidInstanceFile(WORKBENCH_INSTANCES, 4242))!.ownerCreated).toBeUndefined();
    expect(sys.watcher[0]).not.toContain("--owned");
    expect(isOwned(4242, WORKBENCH_INSTANCES, { pid: 4242, ppid: 0, cmd: "", created: readInstance(pidInstanceFile(WORKBENCH_INSTANCES, 4242))!.created! })).toBe(false);
  });

  it.skipIf(process.platform !== "win32")("writes the instance file, starts an owned watcher for that PID and listens for spawn errors", async () => {
    const { c, gproj } = client();
    const before = Date.now();
    await c.ensureRunning(gproj);
    const inst = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, 4242))!;
    expect(WORKBENCH_INSTANCES.startsWith(home)).toBe(true);
    expect(inst).toMatchObject({ kind: "workbench", pid: 4242, ownerPid: process.pid });
    expect(inst.startedAt).toBeGreaterThanOrEqual(before);
    expect(sys.listeners).toContain("error");
    const args = sys.watcher[0];
    const flag = (f: string) => args[args.indexOf(f) + 1];
    expect([flag("--pid"), flag("--start-time"), flag("--port"), flag("--dismiss")]).toEqual(["4242", String(inst.created), "5775", "watched"]);
    expect(args).toContain("--owned");
    expect(flag("--exe")).toBe(inst.exe);
    expect(args).not.toContain("--session");
    expect(flag("--logs-root")).toBe(join(home, "logs"));
    expect(sys.spawnArgs[0]).not.toContain("-noThrow");
    expect(inst).toMatchObject({ port: 5775, gproj, ownerStartedAt: expect.any(Number), exe: join(home, "Tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe") });
    expect(Number.isInteger(inst.created)).toBe(true);
    expect(inst.created).toBeGreaterThanOrEqual(before);
    const live = { pid: 4242, ppid: 0, cmd: "", created: inst.created! };
    expect(isOwned(4242, WORKBENCH_INSTANCES, live)).toBe(true);
    expect(isOwned(4242, WORKBENCH_INSTANCES, { ...live, created: inst.created! + 1 })).toBe(false);
    const listeners = async () => '{"LocalAddress":"0.0.0.0","LocalPort":5775,"OwningProcess":4242}';
    expect(await workbenchOwnership(5775, { platform: "win32", listeners, proc: async () => live })).toMatchObject({ state: "owned", pid: 4242 });
    expect(inst.ownerCreated).toBe(1_000);
  });

  it.skipIf(process.platform !== "win32").each([
    ["absent", "exited"], ["replacement", "exited"],
    ["unknown", "exit is not confirmed"], ["CIM disagreement", "exit is not confirmed"], ["image mismatch", "exit is not confirmed"], ["same", "still"],
  ])("launch poll distinguishes %s without claiming an end request", async (observation, expected) => {
    const { c, gproj } = client();
    c.laneState = async () => nobody;
    c.launchIdentity = async (pid) => {
      if (observation === "absent") return { state: "absent" };
      if (observation === "unknown") return { state: "unknown" };
      const r = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid))!;
      if (observation === "CIM disagreement") {
        const { readProcessIdentity } = await import("../../src/utils/process.js");
        return readProcessIdentity(pid, async () => JSON.stringify([{ ProcessId: pid, Created: r.created! + 1, ExecutablePath: r.exe }]));
      }
      return { state: "present", identity: {
        pid, created: r.created! + (observation === "replacement" ? 1 : 0),
        exe: observation === "image mismatch" ? "C:\\different.exe" : r.exe,
      } };
    };
    vi.useFakeTimers();
    try {
      const result = reply(c, gproj);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await result).toContain(expected);
      expect(await result).not.toMatch(/\bkilled\b|\brecovered\b/);
      expect(sys.killed).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform !== "win32")("uses the selected creation time even when it is over ten seconds after the launch timestamp", async () => {
    const { c, gproj } = client();
    sys.reads = [Date.now() + 15_000];
    await expect(c.ensureRunning(gproj)).resolves.toMatchObject({ outcome: "launched" });
    const r = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, 4242))!;
    expect(r.created! - r.startedAt).toBeGreaterThan(10_000);
    const args = sys.watcher[0];
    expect(args[args.indexOf("--start-time") + 1]).toBe(String(r.created));
  });

  it.skipIf(process.platform !== "win32").each(["absent", "malformed"])("does not let a listener settle an %s typed launch record", async (kind) => {
    const { c, gproj } = client();
    const observe = c.launchIdentity;
    const ping = vi.spyOn(c, "pingRun");
    c.launchIdentity = async (pid) => {
      const identity = await observe(pid);
      const file = pidInstanceFile(WORKBENCH_INSTANCES, pid);
      if (kind === "absent") rmSync(file);
      else writeFileSync(file, JSON.stringify({ ...readInstance(file), port: "invalid" }));
      return identity;
    };
    const text = await reply(c, gproj);
    expect(text).toContain(`launch record for Workbench PID 4242 is ${kind}`);
    expect(text).toContain("nothing was closed");
    expect(ping).not.toHaveBeenCalled();
    expect(sys.killed).toEqual([]);
  });

  const NOT_RECORDED = "Ownership of Workbench PID 4242 could not be recorded";
  const record = () => readInstance(pidInstanceFile(WORKBENCH_INSTANCES, 4242));
  const forget = () => rmSync(pidInstanceFile(WORKBENCH_INSTANCES, 4242), { force: true });

  it.skipIf(process.platform !== "win32")("records this process's creation time, read once for the process life after a successful read; a failed read is retried on the next use", async () => {
    const Cold = await coldClient();
    const launch = async () => {
      forget();
      const { c, gproj } = client({}, Cold);
      await reply(c, gproj);
      return record()!.ownerCreated;
    };
    const reads = sys.ownReads;
    sys.ownCreated = undefined;
    expect(await launch()).toBeUndefined();
    sys.ownCreated = 1_000;
    expect(await launch()).toBe(1_000);
    sys.ownCreated = 2_000;
    expect(await launch()).toBe(1_000);
    expect(sys.ownReads - reads).toBe(2);
  });

  const WRONG_ROWS = [["another PID", 80], ["the asked PID as a string", "asked"]] as const;

  it.skipIf(process.platform !== "win32").each(WRONG_ROWS)("neither records nor caches this process's creation time when the read returns %s", async (_why, row) => {
    const Cold = await coldClient();
    forget();
    sys.ownRowPid = row === "asked" ? String(process.pid) : row;
    sys.ownCreated = 5_000;
    const first = client({}, Cold);
    expect(await reply(first.c, first.gproj)).toContain(NOT_RECORDED);
    expect(record()!.ownerCreated).toBeUndefined();
    expect(sys.watcher[0]).not.toContain("--owned");
    sys.ownRowPid = undefined;
    sys.ownCreated = 1_000;
    const next = client({}, Cold);
    expect(await next.c.ensureRunning(next.gproj)).toMatchObject({ outcome: "launched" });
    expect(record()!.ownerCreated).toBe(1_000);
  });

  it.each(WRONG_ROWS)("writes no record when the start's creation time read returns %s", async (_why, row) => {
    forget();
    sys.childRowPid = row === "asked" ? "4242" : row;
    const { c, gproj } = client();
    expect(await reply(c, gproj)).toContain(NOT_RECORDED);
    expect(record()).toBeUndefined();
    expect(sys.watcher).toEqual([]);
  });

  it("writes no record for an invalid PID, even when the spawn and the process read agree on it", async () => {
    const pid = 2 ** 32;
    sys.pid = pid;
    const { c, gproj } = client();
    const note = await reply(c, gproj);
    expect(note?.split("could not be recorded").length).toBe(2);
    expect(readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid))).toBeUndefined();
    expect(sys.watcher).toEqual([]);
  });

  it("a start that returns no PID records nothing and says Workbench did not start", async () => {
    forget();
    sys.pid = undefined;
    const { c, gproj } = client();
    expect(await reply(c, gproj)).toContain("Workbench did not start: the start returned no PID");
    expect(record()).toBeUndefined();
    expect(sys.watcher).toEqual([]);
  });

  it("writes no record when the start gives no creation time, and says so", async () => {
    forget();
    sys.reads = [undefined];
    const { c, gproj } = client();
    const note = await reply(c, gproj);
    expect(note?.split(NOT_RECORDED).length).toBe(2);
    expect(record()).toBeUndefined();
    expect(sys.watcher).toEqual([]);
  });

  it("starts no watcher without a verified creation time, and the reply says so", async () => {
    forget();
    sys.reads = [undefined];
    const { c, gproj } = client();
    expect(await reply(c, gproj)).toContain("No watcher is started: the creation time of Workbench PID 4242 could not be verified.");
    expect(sys.watcher).toEqual([]);
  });

  it("never registers a process that was already running before the launch", async () => {
    forget();
    sys.reads = [Date.now() - 5_000];
    const { c, gproj } = client();
    expect(await reply(c, gproj)).toContain(NOT_RECORDED);
    expect(record()).toBeUndefined();
    expect(sys.watcher).toEqual([]);
  });

  it("the wb_launch reply carries the ownership line once", async () => {
    forget();
    sys.reads = [undefined];
    const { c, gproj } = client();
    const tools: Record<string, (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>> = {};
    registerWbLaunch({ registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>) => { tools[n] = h; } } as unknown as McpServer, {} as Config, c);
    const text = (await tools.wb_launch({ gprojPath: gproj })).content[0].text;
    expect(text.split(NOT_RECORDED).length).toBe(2);
    expect(text.startsWith("**Not ready**")).toBe(true);
  });

  it.skipIf(process.platform !== "win32")("hands the game and Workbench profile folders to the watcher as --settings-root", async () => {
    const { c, gproj } = client({ workshopPath: join(home, "Games", "ArmaReforger", "addons") });
    await c.ensureRunning(gproj);
    const args = sys.watcher[0];
    expect(args.flatMap((a, i) => (a === "--settings-root" ? [args[i + 1]] : []))).toEqual([join(home, "Games", "ArmaReforger"), home]);
  });

  it.skipIf(process.platform !== "win32")("starts Workbench as the Tools app in Steam and keeps the rest of the environment", async () => {
    const { c, gproj } = client();
    await c.ensureRunning(gproj);
    expect(sys.spawnEnv[0]).toMatchObject({ SteamAppId: "1874910", SteamGameId: "1874910", USERPROFILE: home });
    expect(sys.spawnEnv[0].PATH ?? sys.spawnEnv[0].Path).toBe(process.env.PATH ?? process.env.Path);
  });

  it.skipIf(process.platform !== "win32")("adds -noThrow only for an unattended launch", async () => {
    const { c, gproj } = client();
    await c.ensureRunning(gproj, true);
    expect(sys.spawnArgs[0]).toContain("-noThrow");
  });
});

describe("launchWorkbench stops waiting when its Workbench has exited", () => {
  function refusingClient() {
    const { c, gproj } = client();
    vi.spyOn(c as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockRejectedValue(new WorkbenchError("refused", "CONNECTION_REFUSED"));
    c.dialogProbe = async () => [];
    return { c, gproj };
  }

  it("fails at once, naming the PID, instead of polling a dead process", async () => {
    const { c, gproj } = refusingClient();
    sys.alive = false;
    const rawCall = (c as unknown as { rawCall: () => Promise<unknown> }).rawCall;
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      await expect(c.ensureRunning(gproj)).rejects.toThrow(/PID 4242\) exited .*CrashReporter/);
      expect(rawCall).not.toHaveBeenCalled();
      expect(timers).not.toHaveBeenCalled();
    } finally {
      timers.mockRestore();
    }
  });

  it("a failed launch also says when ownership was not recorded", async () => {
    const { c, gproj } = refusingClient();
    sys.alive = false;
    sys.reads = [undefined];
    await expect(c.ensureRunning(gproj)).rejects.toThrow(/exited [\s\S]*Ownership of Workbench PID 4242 could not be recorded/);
  });

  it("a start that fails after saving crash folders says so in the error", async () => {
    const { c, gproj } = refusingClient();
    sys.alive = false;
    sys.saved = [{ folder: "logs_2026-11-01_10-00-00", dest: join(crashRoot, "logs_2026-11-01_10-00-00") }];
    await expect(c.ensureRunning(gproj)).rejects.toThrow(/exited [\s\S]*Saved 1 crash folder\(s\) to /);
  });

  it("names the first offending dialog and confirms cleanup instead of waiting on NET API", async () => {
    const { c, gproj } = refusingClient();
    sys.launchWins = () => [{ hwnd: 5, cls: "#32770", text: "Missing Addon", visible: true, children: [{ hwnd: 6, cls: "Static", text: "Base game missing" }] }];
    vi.useFakeTimers();
    try {
      const done = expect(c.ensureRunning(gproj, false, "Worlds/W.ent")).rejects.toMatchObject({
        code: "LAUNCH_FAILED", message: expect.stringMatching(/"Missing Addon" \(#32770\): Base game missing[\s\S]*confirmed gone/),
      });
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(sys.launchReads).toHaveLength(1);
      expect(sys.launchEnds.sort()).toEqual([4242, 4243]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform !== "win32").each([["its own", true, 1], ["another run's", false, 1], ["a shared", false, 2]])("ends at once on a missing dependency in %s log when the lane has no logsDir", async (name, own, runs) => {
    const { c, gproj } = refusingClient();
    sys.launchWins = () => [];
    vi.useFakeTimers();
    try {
      const done = c.ensureRunning(gproj).then(() => "", (e: Error) => e.message);
      const p = (n: number) => String(n).padStart(2, "0");
      const d = new Date();
      const folder = join(home, "logs", `logs_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`);
      mkdirSync(folder, { recursive: true });
      await vi.advanceTimersByTimeAsync(500);
      const line = "13:18:30.949   ENGINE    (E): Addon 'TestAddon' dependency 'EEEEEEEEEEEE0002' can't be added";
      writeFileSync(join(folder, "console.log"), `13:18:27.910   ENGINE       : CLI Params: -gproj ${name === "another run's" ? "C:\\other\\addon.gproj" : gproj} \n${runs === 2 ? "13:18:27.950   ENGINE       : CLI Params: -gproj C:\\other\\addon.gproj \n" : ""}${line}\n`);
      await vi.advanceTimersByTimeAsync(own ? 10_000 : 95_000);
      if (own) expect(sys.launchEnds.sort()).toEqual([4242, 4243]);
      const message = await done;
      if (own) {
        expect(message).toContain(line);
        expect(message).toContain("Addon EEEEEEEEEEEE0002 is missing");
      } else {
        expect(message).toMatch(/did not connect within 90s/);
        expect(sys.launchEnds).toEqual([]);
      }
      rmSync(folder, { recursive: true, force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform !== "win32")("stops waiting when its log says that the scripts do not compile, lists the errors and leaves Workbench running", async () => {
    const { c, gproj } = refusingClient();
    sys.launchWins = () => [];
    vi.useFakeTimers();
    try {
      let message = "";
      const done = c.ensureRunning(gproj).catch((e: Error) => { message = e.message; });
      const p = (n: number) => String(n).padStart(2, "0");
      const d = new Date();
      const folder = join(home, "logs", `logs_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`);
      mkdirSync(folder, { recursive: true });
      await vi.advanceTimersByTimeAsync(500);
      writeFileSync(join(folder, "console.log"), [`13:18:27.910   ENGINE       : CLI Params: -gproj ${gproj} `,
        `13:18:30.000    SCRIPT    (E): @"scripts/Game/A.c,5": Unknown type 'X'`, `13:18:30.001    SCRIPT    (E): @"scripts/Game/B.c,7": Undefined function 'Y'`,
        `13:18:30.002    SCRIPT    (E): Can't compile "Game" script module!`, ""].join("\n"));
      const newer = join(home, "logs", "logs_newer");
      mkdirSync(newer, { recursive: true });
      writeFileSync(join(newer, "console.log"), `13:18:31.000    SCRIPT    (E): @"scripts/Game/Foreign.c,1": Unknown type 'Z'\n`);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(message).toContain("the scripts do not compile");
      expect(message).toContain("- scripts/Game/A.c:5: Unknown type 'X'\n- scripts/Game/B.c:7: Undefined function 'Y'");
      expect(message).toContain("left running");
      expect(message).not.toContain("Foreign");
      expect(sys.launchEnds).toEqual([]);
      await vi.advanceTimersByTimeAsync(95_000);
      await done;
      rmSync(newer, { recursive: true, force: true });
      rmSync(folder, { recursive: true, force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform !== "win32")("stops waiting on a popup that nothing will answer and leaves Workbench running", async () => {
    const { c, gproj } = refusingClient();
    sys.launchWins = () => [{ hwnd: 9, cls: "#32770", text: "Script Authorization Required", visible: true }];
    vi.useFakeTimers();
    try {
      const done = c.ensureRunning(gproj, false, "Worlds/W.ent").then(() => "", (e: Error) => e.message);
      setTimeout(() => { shown.popup = { pid: 4242 }; }, 20_000);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await Promise.race([done, Promise.resolve("still waiting")])).toContain("left running");
      expect(sys.launchEnds).toEqual([]);
    } finally {
      shown.popup = undefined;
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform !== "win32")("leaves Workbench policy dialogs for the existing watcher", async () => {
    const leak = { hwnd: 6, cls: "#32770", text: "Assertion", visible: true, children: [{ hwnd: 7, cls: "Static", text: "Reason: Resources are leaking! Check log!" }, { hwnd: 8, cls: "Button", text: "&Ignore" }] };
    const { c, gproj } = refusingClient();
    sys.launchWins = () => [leak, { hwnd: 9, cls: "#32770", text: "Script Authorization Required", visible: true }];
    vi.useFakeTimers();
    try {
      const done = expect(c.ensureRunning(gproj, false, "Worlds/W.ent")).rejects.toThrow(/did not connect within 300s/);
      await vi.advanceTimersByTimeAsync(305_000);
      await done;
      expect(sys.launchReads.length).toBeGreaterThan(5);
      expect(sys.launchEnds).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform !== "win32")("checks every second and keeps waiting when the window read is unavailable, with one warning", async () => {
    const { c, gproj } = refusingClient();
    sys.launchWins = () => ({ unavailable: "fixture timeout" });
    vi.useFakeTimers();
    try {
      const done = c.ensureRunning(gproj).catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(95_000);
      const msg = await done;
      expect(msg).toMatch(/did not connect within 90s/);
      expect(String(msg).match(/dialog watchdog could not read windows: fixture timeout/g)).toHaveLength(1);
      expect(sys.launchReads.length).toBeGreaterThan(3);
      expect(sys.launchReads.slice(1).every((t, i) => t - sys.launchReads[i] === 1000)).toBe(true);
      expect(sys.launchEnds).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform !== "win32")("keeps polling to the timeout while the process is alive", async () => {
    const { c, gproj } = refusingClient();
    vi.useFakeTimers();
    try {
      const done = expect(c.ensureRunning(gproj)).rejects.toThrow(/did not connect within 90s/);
      await vi.advanceTimersByTimeAsync(95_000);
      await done;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("launchWorkbench saves crash folders before it starts Workbench", () => {
  const two = [{ folder: "logs_a", dest: join(crashRoot, "logs_a") }, { folder: "logs_b", dest: join(crashRoot, "logs_b") }];
  const savedLine = `Saved 2 crash folder(s) to ${crashRoot}`;

  it.skipIf(process.platform !== "win32")("sweeps the Workbench logs folder into the crash logs folder right before the spawn", async () => {
    expect(crashRoot.startsWith(home)).toBe(true);
    sys.saved = two;
    const { c, gproj } = client();
    const note = (await c.ensureRunning(gproj)).note;
    expect(sys.order).toEqual(["sweep", "spawn"]);
    expect(sys.sweepArgs[0].slice(0, 2)).toEqual([join(home, "logs"), crashRoot]);
    expect(note).toContain(savedLine);
  });

  it.skipIf(process.platform !== "win32")("adds the reply line only when something was saved", async () => {
    const { c, gproj } = client();
    expect((await c.ensureRunning(gproj)).note).not.toContain("Saved");
    expect(sys.order).toEqual(["sweep", "spawn"]);
  });

  it.skipIf(process.platform !== "win32")("the wb_launch reply carries the line once", async () => {
    sys.saved = two;
    const { c, gproj } = client();
    const tools: Record<string, (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>> = {};
    registerWbLaunch({ registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>) => { tools[n] = h; } } as unknown as McpServer, {} as Config, c);
    const text = (await tools.wb_launch({ gprojPath: gproj })).content[0].text;
    expect(text.split(savedLine).length - 1).toBe(1);
  });

  it.skipIf(process.platform !== "win32")("files the sweep could not save add one line to the start note and to the wb_launch reply, also when nothing was saved", async () => {
    const errLine = "Could not save 2 crash file(s); see the MCP log";
    sys.errors = ["logs_a: a.mdmp unreadable (EBUSY)", "logs_b: not saved after 3 copies: console.log size changed"];
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      sys.saved = two;
      const a = client();
      expect((await a.c.ensureRunning(a.gproj)).note).toContain(`${savedLine}\n${errLine}`);
      sys.saved = [];
      const b = client();
      const second = (await b.c.ensureRunning(b.gproj)).note;
      expect(second).toContain(errLine);
      expect(second).not.toContain("Saved");
      expect(warn).toHaveBeenCalledWith(`Crash folder sweep: ${sys.errors.join("; ")}`);

      const { c, gproj } = client();
      const tools: Record<string, (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>> = {};
      registerWbLaunch({ registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>) => { tools[n] = h; } } as unknown as McpServer, {} as Config, c);
      const text = (await tools.wb_launch({ gprojPath: gproj })).content[0].text;
      expect(text.split(errLine).length - 1).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("a refused launch saves nothing: protected addon without handlers, forbidden root, bad worldPath, a Workbench that already answers", async () => {
    sys.saved = two;
    const prot = client({ protectedAddons: ["2222222222222222"] });
    mkdirSync(join(home, "projects", "Prot"), { recursive: true });
    writeFileSync(join(home, "projects", "Prot", "addon.gproj"), 'GameProject {\n ID "Prot"\n GUID "2222222222222222"\n}\n');
    await expect(prot.c.ensureRunning(join(home, "projects", "Prot", "addon.gproj"))).rejects.toThrow(/protected addon/);
    const forbidden = client({ gamePath: join(home, "projects") });
    await expect(forbidden.c.ensureRunning(forbidden.gproj)).rejects.toThrow(/is inside/);
    const bad = client();
    await expect(bad.c.ensureRunning(bad.gproj, false, "World.txt")).rejects.toThrow(/worldPath must be a world/);
    const answering = client();
    vi.spyOn(answering.c as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockResolvedValue({});
    answering.c.ownerProbe.listeners = async () => "";
    answering.c.laneState = async () => owned(4321);
    expect(await answering.c.ensureRunning(answering.gproj)).toMatchObject({ outcome: "already-running" });
    expect(sys.order).toEqual([]);
  });

  it.skipIf(process.platform !== "win32")("with no usable crash logs folder nothing is copied and the reply says so once", async () => {
    const profile = join(home, "p", "Profile");
    mkdirSync(join(profile, "logs"), { recursive: true });
    process.env.ENFUSION_WORKBENCH_PROFILE = profile;
    process.env.ENFUSION_FORBIDDEN_DIRS = join(home, "p");
    try {
      const { c, gproj } = client({ crashLogsDir: undefined });
      const note = (await c.ensureRunning(gproj)).note;
      expect(note?.split("Crash folders were not saved").length).toBe(2);
      expect(note).toContain("no usable crash logs folder (env_check says why). Set ENFUSION_CRASH_LOGS_DIR to a folder of your own.");
      expect(sys.order).toEqual(["spawn"]);
    } finally {
      delete process.env.ENFUSION_WORKBENCH_PROFILE;
      delete process.env.ENFUSION_FORBIDDEN_DIRS;
    }
  });
});

describe("launchWorkbench with a Workbench that already answers the port", () => {
  const LISTEN = "  TCP    0.0.0.0:5775           0.0.0.0:0              LISTENING       4321\r\n";
  function answering(ownerGproj: string | undefined) {
    const { c, gproj } = client();
    c.laneState = async () => owned(4321);
    c.ownerProbe = {
      platform: "win32",
      proc: async () => ({ pid: 4321, ppid: 1, cmd: `ArmaReforgerWorkbenchSteamDiag.exe${ownerGproj ? ` -gproj "${ownerGproj}"` : ""} -addonsDir "x"`, created: 1 }),
      listeners: async () => JSON.stringify({ LocalAddress: "0.0.0.0", LocalPort: 5775, OwningProcess: 4321 }),
    };
    return { c, gproj };
  }

  it("refuses a different project by name: nothing spawned, swept, written or killed", async () => {
    const other = join(home, "projects", "Other", "addon.gproj");
    const { c } = answering(other);
    const asked = join(home, "projects", "Fresh", "addon.gproj");
    mkdirSync(join(home, "projects", "Fresh"), { recursive: true });
    writeFileSync(asked, 'GameProject {\n ID "Fresh"\n GUID "3333333333333333"\n}\n');
    const err = (await c.ensureRunning(asked).catch((e: Error) => e)) as Error;
    expect(err).toBeInstanceOf(WorkbenchError);
    for (const part of ["PID 4321", other, "not owned: no launch record (not started by wb_launch)", "close it or ask whoever uses it"]) expect(err.message).toContain(part);
    expect(sys.order).toEqual([]);
    expect(sys.killed).toEqual([]);
    expect(existsSync(join(home, "projects", "Fresh", "Scripts"))).toBe(false);
  });

  it("shares the same project, also through a junction, and an owner that cannot be told", async () => {
    const link = join(home, "link-to-TestAddon");
    symlinkSync(join(home, "projects", "TestAddon"), link, "junction");
    for (const [owner, line] of [
      [join(link, "addon.gproj"), /project .*addon\.gproj, not owned: no launch record \(not started by wb_launch\)\./],
      [undefined, /project unknown, not owned: no launch record \(not started by wb_launch\)\./],
      ["addon.gproj", /project addon\.gproj,/],
    ] as const) {
      const { c, gproj } = answering(owner);
      const info = vi.spyOn(logger, "info").mockImplementation(() => {});
      try {
        expect(await c.ensureRunning(gproj)).toMatchObject({ outcome: "already-running" });
        expect(info.mock.calls.map((a) => a[0]).join("\n")).toMatch(line);
      } finally {
        info.mockRestore();
      }
    }
    expect(sys.order).toEqual([]);
  });
});

describe("launchWorkbench checks free memory before a GUI launch", () => {
  let n = 0;
  function fresh() {
    const dir = join(home, "projects", `Ram${n++}`);
    mkdirSync(dir, { recursive: true });
    const gproj = join(dir, "addon.gproj");
    writeFileSync(gproj, 'GameProject {\n ID "Ram"\n GUID "4444444444444444"\n}\n');
    return { dir, gproj };
  }
  function tool(c: InstanceType<typeof WorkbenchClient>) {
    const tools: Record<string, (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>> = {};
    registerWbLaunch({ registerTool: (name: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>) => { tools[name] = h; } } as unknown as McpServer, {} as Config, c);
    return tools.wb_launch;
  }

  it("refuses at 3.9 GB free: nothing is spawned, swept, watched or copied", async () => {
    const { c } = client();
    const { dir, gproj } = fresh();
    c.freeMemory = () => 3.9 * GB;
    const err = (await c.ensureRunning(gproj).catch((e: Error) => e)) as Error;
    expect(err).toBeInstanceOf(WorkbenchError);
    expect(err.message).toMatch(/Refused: 3\.9 GB of memory free, under the 4 GB/);
    expect(sys.spawnArgs).toEqual([]);
    expect(sys.order).toEqual([]);
    expect(sys.watcher).toEqual([]);
    expect(existsSync(join(dir, "Scripts"))).toBe(false);
  });

  it("refuses when the reading is not a number", async () => {
    const { c } = client();
    c.freeMemory = () => NaN;
    await expect(c.ensureRunning(fresh().gproj)).rejects.toThrow(/Refused: NaN GB/);
    expect(sys.order).toEqual([]);
  });

  it.skipIf(process.platform !== "win32")("starts at 8.9 GB free and the wb_launch reply carries the warning once", async () => {
    const { c } = client();
    c.freeMemory = () => 8.9 * GB;
    const text = (await tool(c)({ gprojPath: fresh().gproj })).content[0].text;
    expect(sys.spawnArgs.length).toBe(1);
    expect(text.split("**Warning:** 8.9 GB of memory free").length - 1).toBe(1);
  });

  it.skipIf(process.platform !== "win32")("starts at 9.1 GB free with no warning line", async () => {
    const { c } = client();
    const reading = vi.fn(() => 9.1 * GB);
    c.freeMemory = reading;
    const text = (await tool(c)({ gprojPath: fresh().gproj })).content[0].text;
    expect(reading).toHaveBeenCalledTimes(1);
    expect(sys.spawnArgs.length).toBe(1);
    expect(text).not.toContain("of memory free");
  });

  it("runs after the existing refusals: a protected addon and a bad worldPath keep their own messages at 3.9 GB", async () => {
    const { c } = client({ protectedAddons: ["4444444444444444"] });
    c.freeMemory = () => 3.9 * GB;
    await expect(c.ensureRunning(fresh().gproj)).rejects.toThrow(/protected addon/);
    const bad = client();
    bad.c.freeMemory = () => 3.9 * GB;
    await expect(bad.c.ensureRunning(fresh().gproj, false, "World.txt")).rejects.toThrow(/worldPath must be a world/);
  });

  it("is not read at all when a Workbench already answers", async () => {
    const { c, gproj } = client();
    const reading = vi.fn(() => 1 * GB);
    c.freeMemory = reading;
    c.laneState = async () => owned(4321);
    c.ownerProbe.listeners = async () => "";
    expect(await c.ensureRunning(gproj)).toMatchObject({ outcome: "already-running" });
    expect(reading).not.toHaveBeenCalled();
    expect(sys.spawnArgs).toEqual([]);
  });
});
