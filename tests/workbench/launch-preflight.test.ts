import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { nobody, stubLaunch } from "../helpers/launch.js";
import { existsSync, mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../../src/config.js";
import type { PreflightProbe, ProcRow } from "../../src/workbench/launch-preflight.js";

const home = mkdtempSync(join(tmpdir(), "emcp-pf-home-"));
process.env.USERPROFILE = process.env.HOME = home;

const sys = vi.hoisted(() => ({
  spawned: 0, sweeps: 0, alive: true, exitCode: null as number | null, signalCode: null as string | null, killed: [] as unknown[][],
  onSpawn: undefined as (() => void) | undefined,
  realSweep: false,
  running: undefined as { pid: number; created: number } | undefined,
  commands: [] as unknown[][],
  listenersOut: "",
  denied: undefined as string | undefined,
  noBirthtime: false,
}));
vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldByLooks(orig));
vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  const readdirSync = (path: string, ...a: unknown[]) => {
    if (path === sys.denied) throw Object.assign(new Error(`EPERM: operation not permitted, scandir '${path}'`), { code: "EPERM" });
    return (fs.readdirSync as (...x: unknown[]) => unknown)(path, ...a);
  };
  const statSync = (...a: unknown[]) => {
    const s = (fs.statSync as (...x: unknown[]) => import("node:fs").Stats)(...a);
    return sys.noBirthtime ? Object.assign(s, { birthtimeMs: 0 }) : s;
  };
  return { ...fs, readdirSync, statSync, default: { ...fs, readdirSync, statSync } };
});
vi.mock("node:child_process", async (orig) => {
  const cp = await orig<typeof import("node:child_process")>();
  const execFile = (file: string, args: string[], opts: { timeout?: number }, done: (e: Error | null, out: string) => void) => {
    const script = file === "powershell" ? Buffer.from(args[args.length - 1], "base64").toString("utf16le") : "";
    const listeners = script.includes("Get-NetTCPConnection");
    if (file !== "taskkill" && file !== "netstat" && !listeners) return (cp.execFile as (...a: unknown[]) => unknown)(file, args, opts, done);
    sys.commands.push(listeners ? [file, script, opts.timeout] : [file, args, opts.timeout]);
    done(null, listeners ? sys.listenersOut : "");
  };
  return {
  ...cp,
  execFile,
  spawn: vi.fn(() => {
    sys.spawned++;
    sys.onSpawn?.();
    return { pid: 4242, exitCode: sys.exitCode, signalCode: sys.signalCode, unref: () => {}, on: () => {} };
  }),
  };
});
vi.mock("../../src/watchdog/crash-sweep.js", async (orig) => {
  const real = await orig<typeof import("../../src/watchdog/crash-sweep.js")>();
  return {
    ...real,
    saveCrashFolders: vi.fn((...a: Parameters<typeof real.saveCrashFolders>) => {
      sys.sweeps++;
      return sys.realSweep ? real.saveCrashFolders(...a) : { saved: [], errors: [], capped: false };
    }),
  };
});
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  findPids: () => (sys.running ? [sys.running.pid] : []),
  processInfo: (pid: number) =>
    pid === process.pid ? { pid, ppid: 1, cmd: "", created: 1_000 } : sys.running?.pid === pid ? { pid, ppid: 1, cmd: "", created: sys.running.created } : undefined,
  processInfoAsync: async () => undefined,
  isAlive: () => sys.alive,
  killPids: vi.fn((...a: unknown[]) => sys.killed.push(a)),
  spawnDetached: vi.fn(() => 777),
}));
vi.mock("../../src/utils/game-paths.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/game-paths.js")>()),
  findWorkbenchExe: () => join(home, "Tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe"),
}));

const pf = await import("../../src/workbench/launch-preflight.js");
const { WorkbenchClient, WorkbenchError } = await import("../../src/workbench/client.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");

const KEY = "HKCU\\Software\\Bohemia Interactive\\Arma Reforger Workbench\\Workbench";
const PORT = 5775;
const row = (pid: number, name: string, more: Partial<ProcRow> = {}): ProcRow => ({ pid, ppid: 1, name, created: 5_000, ...more });
const listenerRows = (...rows: [pid: number, port?: number, address?: string][]) =>
  JSON.stringify(rows.map(([pid, port = PORT, address = "0.0.0.0"]) => ({ LocalAddress: address, LocalPort: port, OwningProcess: pid })));
const OTHER: [number, number] = [4, 445];
const listening = (...pids: number[]) => listenerRows(OTHER, ...pids.map((pid): [number] => [pid]));
const FREE = listening();

type Ownership = Awaited<ReturnType<Parameters<typeof pf.preflight>[0]["owner"]>>;
const owned = (state: Ownership["state"], pid?: number, more: Partial<Ownership> = {}): Ownership => ({
  state, pid, proc: pid ? ({ pid } as Ownership["proc"]) : undefined, why: `why ${state}`, ...more,
});

function machine(o: { procs?: ProcRow[]; records?: Record<number, object>; listener?: number; netApi?: PreflightProbe["netApi"] } = {}) {
  const events: string[] = [];
  const procs = [...(o.procs ?? [])];
  let holder = o.listener;
  const probe: PreflightProbe = {
    platform: "win32",
    listeners: vi.fn(async () => (holder === undefined ? FREE : listening(holder))),
    netApi: o.netApi ?? (async () => ({ enabled: 1 })),
    processes: vi.fn(async (pids: number[]) => procs.filter((p) => pids.includes(p.pid) || p.name === "CrashReporter.exe")),
    alive: (pid) => procs.some((p) => p.pid === pid),
    kill: vi.fn(async (pid: number) => {
      events.push(`end ${pid}`);
      const i = procs.findIndex((p) => p.pid === pid);
      if (i >= 0) procs.splice(i, 1);
      holder = undefined;
    }),
    record: (pid) => o.records?.[pid] as ReturnType<PreflightProbe["record"]>,
    refusal: () => undefined,
    witnessed: () => true,
    saveCrashes: vi.fn(async () => {
      events.push("copy");
      return "crash logs were copied to X";
    }),
    wait: async () => {},
  };
  const reads = vi.mocked(probe.listeners);
  const run = (config: Partial<Config> = {}, more: Partial<Parameters<typeof pf.preflight>[0]> = {}) =>
    pf.preflight({ config: config as Config, host: "127.0.0.1", port: PORT, probe, owner: async () => owned("none"), ...more });
  return { probe, reads, procs, events, run };
}

let seq = 0;
function client(m = machine(), extra: Partial<Config> = {}, port = PORT) {
  const projects = join(home, "projects");
  const addon = join(projects, `TestAddon${seq++}`);
  mkdirSync(addon, { recursive: true });
  writeFileSync(join(addon, "addon.gproj"), `GameProject {\n ID "TestAddon"\n GUID "11111111111111${String(seq).padStart(2, "0")}"\n}\n`);
  const c = new WorkbenchClient("127.0.0.1", port, { projectPath: projects, workbenchPath: join(home, "Tools"), crashLogsDir: join(home, "Crash"), ...extra } as Config);
  c.freeMemory = () => 16 * 2 ** 30;
  c.steamRunning = async () => true;
  stubLaunch(c);
  const identity = c.launchIdentity;
  c.launchIdentity = async (pid) => sys.alive ? identity(pid) : { state: "absent" };
  c.preflightProbe = m.probe;
  c.worldProbe.netstat = async () => "";
  c.dialogProbe = async () => [];
  const raw = vi.spyOn(c as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockRejectedValue(new WorkbenchError("refused", "CONNECTION_REFUSED"));
  const handlers = () => existsSync(join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP"));
  const s = { c, addon, gproj: join(addon, "addon.gproj"), raw, handlers, listens: false };
  const started = c.laneState;
  c.laneState = async () => {
    const r = await started();
    return r.answer !== "owned" || s.listens || pf.portPids(await c.preflightProbe.listeners(), port).length ? r : nobody;
  };
  return s;
}

async function noAnswer(s: ReturnType<typeof client>, waitSeconds: number | undefined = 10, worldPath?: string): Promise<string> {
  vi.useFakeTimers();
  try {
    const done = s.c.ensureRunning(s.gproj, false, worldPath, undefined, waitSeconds).then(
      () => "",
      (e: Error) => e.message
    );
    await vi.advanceTimersByTimeAsync(((waitSeconds ?? 300) + 10) * 1000);
    return await done;
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  sys.spawned = 0;
  sys.sweeps = 0;
  sys.alive = true;
  sys.exitCode = null;
  sys.killed = [];
  sys.signalCode = null;
  sys.onSpawn = undefined;
  sys.realSweep = false;
  sys.running = undefined;
  sys.commands = [];
  sys.listenersOut = "";
  sys.denied = undefined;
  sys.noBirthtime = false;
  rmSync(join(home, "logs"), { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());

describe("what the preflight did is reported whatever the outcome", () => {
  const dead = () => machine({ listener: 600, procs: [row(600, "CrashReporter.exe", { ppid: 500, created: 9_000 })], records: { 500: { kind: "workbench", pid: 500, port: PORT, created: 5_000 } } });

  it("names the crash copy and the end request on success", async () => {
    const r = await dead().run();
    expect(r.refuse).toBeUndefined();
    expect(r.effects).toEqual(["crash logs were copied to X", "an end request was sent to CrashReporter PID 600, left by Workbench PID 500"]);
  });

  it("names them also when it then refuses", async () => {
    vi.useFakeTimers();
    try {
      const m = dead();
      m.probe.kill = vi.fn(async () => {});
      m.probe.wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const done = m.run();
      await vi.advanceTimersByTimeAsync(30_000);
      const r = await done;
      expect(r.refuse).toContain("CrashReporter PID 600 is still running");
      expect(r.effects).toEqual(["crash logs were copied to X", "an end request was sent to CrashReporter PID 600, left by Workbench PID 500"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unrelated holder beside a leftover refuses with nothing copied or ended", async () => {
    const m = dead();
    m.procs.push(row(700, "CrashReporter.exe", { ppid: 650 }));
    m.reads.mockResolvedValue(listening(600, 700));
    const r = await m.run();
    expect(r.refuse).toContain("also listed for PID 700");
    expect([m.events, r.effects]).toEqual([[], undefined]);
  });
});
describe("the NET API setting", () => {
  it.each([
    ["enabled missing", {}, /^Refused: NET API values missing: .* has no NetAPI_Enabled value \(a settings key this Workbench has not written yet\)\. .*File > Options > General > Net API/],
    ["enabled 0", { enabled: 0 }, /^Refused: NET API off: .* is 0\./],
    ["another port", { enabled: 1, port: 5777 }, /^Refused: NET API port mismatch: NetAPI_Port in .* is 5777, but this MCP uses port 5775\./],
    ["an absent port on another MCP port", { enabled: 1 }, /^Refused: NET API port mismatch: .* is absent \(so 5775\), but this MCP uses port 5776\./, 5776],
  ] as [string, { enabled?: number; port?: number }, RegExp, number?][])("%s refuses and nothing is written or started", async (_n, values, text, port) => {
    const m = machine({ netApi: async () => values });
    const s = client(m, {}, port);
    const install = vi.spyOn(s.c as unknown as { installHandlerScripts: () => unknown }, "installHandlerScripts");
    const msg = await s.c.ensureRunning(s.gproj).then(() => "", (e: Error) => e.message);
    expect(install).not.toHaveBeenCalled();
    expect(msg).toMatch(text);
    expect(msg).toContain(KEY);
    expect(msg).toContain("Nothing was written or started.");
    expect([s.handlers(), sys.sweeps, sys.spawned, m.reads.mock.calls.length]).toEqual([false, 0, 0, 0]);
  });

  it("refuses before anything is written or started when Steam is not running", async () => {
    const s = client(machine());
    s.c.steamRunning = async () => false;
    const msg = await s.c.ensureRunning(s.gproj).then(() => "", (e: Error) => e.message);
    expect(msg).toMatch(/^Refused: Steam is not running in this Windows session\. .*Could not initialize Steam platform.*Nothing was written or started\./s);
    expect([s.handlers(), sys.sweeps, sys.spawned]).toEqual([false, 0, 0]);
  });

  it("goes on when whether Steam runs cannot be read", async () => {
    const s = client(machine());
    s.c.steamRunning = async () => { throw new Error("query failed"); };
    (s.c as unknown as { addonRefusal: () => string }).addonRefusal = () => "past the Steam check";
    const msg = await s.c.ensureRunning(s.gproj).then(() => "", (e: Error) => e.message);
    expect(msg).toContain("past the Steam check");
  });

  it("reads the lane identity's key", async () => {
    const netApi = vi.fn(async () => ({ enabled: 1 }));
    await machine({ netApi }).run({ laneIdentity: "Lane2Reforger Workbench", workbenchLaneExe: "C:\\x\\ExampleWorkbench.exe" });
    expect(netApi).toHaveBeenCalledWith("HKCU\\Software\\Bohemia Interactive\\Lane2Reforger Workbench\\Workbench");
  });

  it("a lane exe without an identity, and a failed read, add the not checked line and go on", async () => {
    const netApi = vi.fn(async () => ({ enabled: 0 }));
    const lane = await machine({ netApi }).run({ workbenchLaneExe: "C:\\x\\ExampleWorkbench.exe" });
    expect(lane.refuse).toBeUndefined();
    expect(lane.notes.join()).toMatch(/NET API setting not checked: .*no identity/);
    expect(netApi).not.toHaveBeenCalled();
    const failed = await machine({ netApi: async () => Promise.reject(new Error("timed out")) }).run();
    expect(failed.refuse).toBeUndefined();
    expect(failed.notes).toEqual([`NET API setting not checked: ${KEY} could not be read (timed out)`]);
  });

  it.each([
    ["a failed read", {}, /NET API setting not checked: .*could not be read \(timed out\)/],
    ["a lane exe without an identity", { workbenchLaneExe: "C:\\x\\ExampleWorkbench.exe" }, /NET API setting not checked: .*no identity/],
  ])("the not checked line for %s reaches the reply of a launch that works", async (_n, config, line) => {
    const s = client(machine({ netApi: async () => Promise.reject(new Error("timed out")) }), config);
    s.raw.mockResolvedValue({});
    s.listens = true;
    expect((await s.c.ensureRunning(s.gproj)).note).toMatch(line);
  });

  it("non-Windows and a remote host read nothing", async () => {
    const netApi = vi.fn(async () => ({ enabled: 0 }));
    const m = machine({ netApi });
    m.probe.platform = "linux";
    expect(await m.run()).toEqual({ notes: [] });
    m.probe.platform = "win32";
    expect(await m.run({}, { host: "192.0.2.1" })).toEqual({ notes: [] });
    expect([netApi.mock.calls.length, m.reads.mock.calls.length]).toEqual([0, 0]);
  });

  it("parses reg query output; no key header is a failed read", () => {
    const out = "\r\nHKEY_CURRENT_USER\\Software\\Bohemia Interactive\\Arma Reforger Workbench\\Workbench\r\n    NetAPI_Enabled    REG_DWORD    0x1\r\n    NetAPI_Port    REG_DWORD    0x1691\r\n\r\n";
    expect(pf.parseNetApiKey(out)).toEqual({ enabled: 1, port: 5777 });
    expect(pf.parseNetApiKey(out.replace(/ {4}NetAPI_Port.*\r\n/, ""))).toEqual({ enabled: 1, port: undefined });
    expect(() => pf.parseNetApiKey("")).toThrow();
  });
});

describe("who holds the port", () => {
  it("names a live foreign process with PID, image and path", async () => {
    const m = machine({ listener: 900, procs: [row(900, "node.exe", { path: "C:\\x\\node.exe" })] });
    const s = client(m);
    await expect(s.c.ensureRunning(s.gproj)).rejects.toThrow("Refused: port 5775 is held by PID 900 (node.exe, C:\\x\\node.exe). Nothing was written or started.");
    expect([s.handlers(), sys.sweeps, sys.spawned]).toEqual([false, 0, 0]);
    expect(m.probe.kill).not.toHaveBeenCalled();
  });

  const workbench = () => machine({ listener: 900, procs: [row(900, "ArmaReforgerWorkbenchSteamDiag.exe")] });

  it.each(["owned", "foreign"] as const)("labels a Workbench whose ownership read says %s", async (state) => {
    expect((await workbench().run({}, { owner: async () => owned(state, 900) })).refuse).toContain(`a Workbench that is ${state}.`);
  });

  it.each([
    ["an unread listener list", owned("foreign", undefined, { listeners: "unread", why: "the listener read failed" })],
    ["several listeners", owned("foreign", undefined, { listeners: "several", why: "ambiguous: PIDs 900, 901" })],
    ["another PID", owned("owned", 901)],
    ["an unread process", owned("foreign", 900, { proc: undefined })],
    ["no listener", owned("none")],
  ])("ownership with %s is could not check, never foreign", async (_n, o) => {
    const { refuse } = await workbench().run({}, { owner: async () => o });
    expect(refuse).toMatch(/^Refused: could not check port 5775: PID 900 \(ArmaReforgerWorkbenchSteamDiag\.exe\) holds it/);
    expect(refuse).toContain(o.why);
    expect(refuse).not.toContain("foreign.");
  });

  it("the launcher's ownership read gives a verified foreign Workbench", async () => {
    const s = client(workbench());
    s.c.ownerProbe = {
      platform: "win32",
      listeners: async () => JSON.stringify([{ LocalPort: PORT, OwningProcess: 900 }]),
      proc: async (pid) => ({ pid, ppid: 1, name: "ArmaReforgerWorkbenchSteamDiag.exe", cmd: "", created: 5_000 }),
    };
    await expect(s.c.ensureRunning(s.gproj)).rejects.toThrow("a Workbench that is foreign.");
  });

  it.each([
    ["a dead PID", []],
    ["a CrashReporter", [row(700, "CrashReporter.exe")]],
  ])("%s listed first never hides a live process listed after it", async (_n, first) => {
    const m = machine({ procs: [...first, row(900, "node.exe")] });
    m.reads.mockResolvedValue(listening(700, 900));
    expect((await m.run()).refuse).toBe("Refused: port 5775 is held by PID 900 (node.exe). Nothing was written or started.");
    expect(m.probe.kill).not.toHaveBeenCalled();
  });

  it("a second listener that runs but is not in the process read is a failed read", async () => {
    const m = machine();
    m.reads.mockResolvedValue(listening(700, 900));
    m.probe.alive = (pid) => pid === 900;
    expect((await m.run()).refuse).toContain("could not check port 5775: PID 900 is running but could not be read");
  });

  it("one readable holder and one running holder that cannot be read: could not check, naming both", async () => {
    const m = machine({ procs: [row(900, "node.exe")] });
    m.reads.mockResolvedValue(listening(900, 901));
    m.probe.alive = () => true;
    expect((await m.run()).refuse).toBe(
      "Refused: could not check port 5775: PID 901 is running but could not be read; PID 900 (node.exe) also listens on it"
    );
  });

  it("a listening CrashReporter is named too when a running holder cannot be read", async () => {
    const m = machine({ procs: [row(900, "CrashReporter.exe")] });
    m.reads.mockResolvedValue(listening(900, 901));
    m.probe.alive = () => true;
    expect((await m.run()).refuse).toBe(
      "Refused: could not check port 5775: PID 901 is running but could not be read; PID 900 (CrashReporter.exe) also listens on it"
    );
  });

  it("reads every distinct listener of the exact port, IPv4 and IPv6", () => {
    const json = listenerRows([1], [2, PORT, "::"], [1, PORT, "::1"], [3, 5776], [4, 57750], [5, 577]);
    expect(pf.portPids(json, PORT)).toEqual([1, 2]);
    expect(pf.portPids(JSON.stringify({ LocalPort: PORT, OwningProcess: 7 }), PORT)).toEqual([7]);
  });

  it.each(["", "[]", "not json", JSON.stringify([{ LocalPort: PORT }]), JSON.stringify([{ OwningProcess: 7 }])])(
    "the listener answer %j is a failed read",
    (json) => expect(() => pf.portPids(json, PORT)).toThrow()
  );

  const listening6 = (pid: number, at: string) => listenerRows(OTHER, [pid, PORT, at]);

  it.each(["::", "::1"])("an IPv6 only holder on %s is refused and named", async (at) => {
    const m = machine({ procs: [row(900, "node.exe")] });
    m.reads.mockResolvedValue(listening6(900, at));
    expect((await m.run()).refuse).toBe("Refused: port 5775 is held by PID 900 (node.exe). Nothing was written or started.");
  });

  it("an IPv4 and an IPv6 holder of the same port are both named", async () => {
    const m = machine({ procs: [row(900, "node.exe"), row(901, "python.exe")] });
    m.reads.mockResolvedValue(listenerRows([900], [901, PORT, "::"]));
    expect((await m.run()).refuse).toContain("held by PID 900 (node.exe), PID 901 (python.exe).");
  });

  it("the real port read asks Windows for listening TCP sockets of both families only", async () => {
    sys.listenersOut = listening6(900, "::");
    expect(pf.portPids(await pf.probe.listeners(), PORT)).toEqual([900]);
    const [[file, script, timeout]] = sys.commands as [string, string, number][];
    expect([sys.commands.length, file, timeout]).toEqual([1, "powershell", 10_000]);
    expect(script).toContain("Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess");
    expect(script).not.toMatch(/netstat|UDP|AddressFamily|LocalAddress [0-9:]/i);
  });

  it.each([
    ["the listener read returns nothing", async () => "", undefined],
    ["the listener read throws", async () => Promise.reject(new Error("boom")), undefined],
    ["the process read throws", undefined, async () => Promise.reject(new Error("boom"))],
  ])("%s: refused with could not check port", async (_n, listeners, processes) => {
    const m = machine();
    if (listeners) m.probe.listeners = listeners;
    if (processes) m.probe.processes = processes;
    expect((await m.run()).refuse).toMatch(/^Refused: could not check port 5775: /);
  });

  it("a listener whose running process the read does not show is a failed read", async () => {
    const m = machine({ listener: 900 });
    m.probe.alive = () => true;
    expect((await m.run()).refuse).toContain("could not check port 5775: PID 900 is running but could not be read");
  });
});

describe("a CrashReporter left by an owned Workbench", () => {
  const record = { kind: "workbench", pid: 500, port: PORT, created: 5_000 };
  const reporter = row(600, "CrashReporter.exe", { ppid: 500, created: 9_000 });

  it.each([
    { lane: undefined, separate: false },
    { lane: "W1", separate: false },
    { lane: "W2", separate: false },
    { lane: "W2", separate: true },
  ])("profile preflight with lane $lane, separate logs $separate, does not act", async ({ lane, separate }) => {
    const exe = join(home, "Tools", "Lane2.exe");
    mkdirSync(join(home, "Tools", "Workbench"), { recursive: true });
    writeFileSync(join(home, "Tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe"), "");
    writeFileSync(exe, "");
    const port = lane === "W2" ? PORT + 1 : PORT;
    const m = machine({ procs: [reporter], records: { 500: { ...record, port, profile: "a", lane, exe } }, netApi: async () => ({ enabled: 1, port }) });
    m.probe.witnessed = vi.fn(() => false);
    const notes = lane === "W2" && process.platform !== "win32" ? [] : ["crash copy is not available for this profile launch yet"];
    expect(await m.run({
      profile: "a", lane, workbenchPath: join(home, "Tools"), ...(lane === "W2" && { workbenchLaneExe: exe, laneIdentity: "Fixture Lane" }),
      laneLogs: separate ? { root: join(home, "separate"), id: "fixture" } : undefined,
    }, { port })).toEqual({ notes });
    expect(m.probe.witnessed).not.toHaveBeenCalled();
    expect(m.probe.saveCrashes).not.toHaveBeenCalled();
    expect(m.probe.kill).not.toHaveBeenCalled();
  });

  it.each(["clean", "foreign profile", "foreign lane", "wrong port", "unverified record"])("profile preflight stays quiet for %s", async (kind) => {
    const m = machine({
      procs: kind === "clean" ? [] : [reporter],
      records: { 500: { ...record, profile: kind === "foreign profile" ? "b" : "a", lane: kind === "foreign lane" ? "W2" : "W1", port: kind === "wrong port" ? PORT + 1 : PORT } },
    });
    if (kind === "unverified record") m.probe.refusal = () => "private record detail";
    expect(await m.run({ profile: "a", lane: "W1" })).toEqual({ notes: [] });
    expect(m.probe.saveCrashes).not.toHaveBeenCalled();
    expect(m.probe.kill).not.toHaveBeenCalled();
  });

  it.each([
    [listening(600), " Nothing was written or started."],
    ['{invalid PID 600', ""],
  ])("a profile refuses an occupied or unreadable port without inspecting or touching a reporter (%s)", async (listeners, suffix) => {
    const m = machine({ procs: [reporter], records: { 500: { ...record, profile: "a" } } });
    m.reads.mockResolvedValue(listeners);
    expect(await m.run({ profile: "a" })).toEqual({
      refuse: `Refused: The lane's NET API port could not be verified free. Check the lane in stdio before trying again.${suffix}`,
      notes: [],
    });
    expect(m.probe.processes).not.toHaveBeenCalled();
    expect(m.events).toEqual([]);
  });

  it("copies the crash logs, then ends that PID, and the port is free", async () => {
    const m = machine({ listener: 500, procs: [reporter], records: { 500: record } });
    const r = await m.run();
    expect(m.events).toEqual(["copy", "end 600"]);
    expect(r.refuse).toBeUndefined();
    expect(r.notes).toEqual(["Ended CrashReporter PID 600, left by Workbench PID 500; crash logs were copied to X."]);
  });

  it("is ended also when it does not hold the port; the 1 s rounding is allowed", async () => {
    const m = machine({ procs: [row(600, "CrashReporter.exe", { ppid: 500, created: 4_000 })], records: { 500: record } });
    expect((await m.run()).notes.join()).toContain("Ended CrashReporter PID 600");
  });

  it.each([
    ["a held port", 500],
    ["a free port", undefined],
  ])("a failed copy ends nothing and refuses, with %s", async (_n, listener) => {
    const m = machine({ listener, procs: [reporter], records: { 500: record } });
    m.probe.saveCrashes = () => {
      throw new Error("disk full");
    };
    const r = await m.run();
    expect(m.probe.kill).not.toHaveBeenCalled();
    expect(r.refuse).toBe("Refused: CrashReporter PID 600 was not ended: disk full. No CrashReporter was ended and nothing was started.");
  });

  it("a CrashReporter that appears at the recheck is named as one", async () => {
    const m = machine({ procs: [row(600, "CrashReporter.exe", { ppid: 500 })] });
    m.reads.mockResolvedValueOnce(listening(500)).mockResolvedValue(listening(600));
    const first = m.probe.processes;
    let reads = 0;
    m.probe.processes = async (pids) => (reads++ ? first(pids) : []);
    const r = await m.run();
    expect(r.refuse).toContain("port 5775 is still listed for PID 600 (CrashReporter); CrashReporter PID 600 found");
    expect(r.refuse).not.toContain("no CrashReporter found");
  });

  it("a changed creation time ends nothing", async () => {
    const m = machine({ listener: 500, procs: [reporter], records: { 500: record } });
    let reads = 0;
    m.probe.processes = async () => [{ ...reporter, created: reads++ ? 9_001 : 9_000 }];
    m.probe.alive = () => false;
    const r = await m.run();
    expect(m.probe.kill).not.toHaveBeenCalled();
    expect(r.refuse).toContain("could not be read again as the same process");
  });

  it.each([
    ["no record", {}, 500],
    ["a record for another port", { 500: { ...record, port: 5776 } }, 500],
    ["a record without a numeric created", { 500: { ...record, created: undefined } }, 500],
    ["a record naming another PID", { 500: { ...record, pid: 501 } }, 500],
    ["created before the record", { 500: { ...record, created: 10_001 } }, 500],
  ])("%s: not ended, refused and named", async (_n, records, parent) => {
    const m = machine({ listener: parent, procs: [reporter], records });
    const r = await m.run();
    expect(m.events).toEqual([]);
    expect(r.refuse).toContain("CrashReporter PID 600 found");
    expect(r.refuse).toContain("PID 500");
  });

  it("a CrashReporter whose parent still runs is not ended", async () => {
    const m = machine({ procs: [reporter, row(500, "x.exe")], records: { 500: record } });
    await m.run();
    expect(m.events).toEqual([]);
  });

  it("a CrashReporter that is itself the listener and does not qualify is refused", async () => {
    const m = machine({ listener: 600, procs: [reporter] });
    expect((await m.run()).refuse).toContain("port 5775 is still listed for PID 600 (CrashReporter); CrashReporter PID 600 found");
  });

  it("a live process that takes the port after the end is refused on the recheck", async () => {
    const m = machine({ listener: 500, procs: [reporter], records: { 500: record } });
    m.reads.mockResolvedValueOnce(listening(500)).mockResolvedValue(listening(900));
    m.procs.push(row(900, "node.exe"));
    const r = await m.run();
    expect(r.refuse).toMatch(/^Refused: port 5775 is held by PID 900 \(node\.exe\)\./);
    expect(r.refuse).toContain("Ended CrashReporter PID 600");
  });

  describe("the real crash copy", () => {
    function onDisk(setup: (logs: string) => void, started = record.created, reported = reporter.created!) {
      sys.realSweep = true;
      const dir = mkdtempSync(join(tmpdir(), "emcp-pf-root-"));
      const logs = join(dir, "logs");
      setup(logs);
      const config = { projectPath: join(dir, "projects"), crashLogsDir: join(dir, "Crash") } as Config;
      const m = machine({ procs: [{ ...reporter, created: reported }], records: { 500: { ...record, created: started } } });
      m.probe.saveCrashes = pf.probe.saveCrashes;
      return { m, logs, run: () => m.run(config) };
    }

    function crashFolder(logs: string, start: Date) {
      const two = (n: number) => String(n).padStart(2, "0");
      const name = `logs_${start.getFullYear()}-${two(start.getMonth() + 1)}-${two(start.getDate())}_${two(start.getHours())}-${two(start.getMinutes())}-${two(start.getSeconds())}`;
      mkdirSync(join(logs, name), { recursive: true });
      writeFileSync(join(logs, name, "crash.mdmp"), "dump");
      return name;
    }

    function secondWorkbench(started: number) {
      const now = Date.now();
      sys.running = { pid: 800, created: now - 60_000 };
      let name = "";
      const t = onDisk((logs) => (name = crashFolder(logs, new Date(now))), started, started + 1000);
      return { ...t, name, copy: join(t.logs, "..", "Crash", name) };
    }

    it("a crash folder of the run, left out for an earlier running Workbench, ends nothing and is named", async () => {
      const t = secondWorkbench(Date.now() - 1000);
      const r = await t.run();
      expect(t.m.probe.kill).not.toHaveBeenCalled();
      expect(r.refuse).toBe(
        `Refused: CrashReporter PID 600 was not ended: log folders were left out of the copy because a Workbench is running: ${t.name}. ` +
          "No CrashReporter was ended and nothing was started."
      );
      expect(existsSync(t.copy)).toBe(false);
    });

    it("a left out folder made more than 2 s before the run started does not block", async () => {
      const t = secondWorkbench(Date.now() + 60_000);
      const r = await t.run();
      expect(r.refuse).toBeUndefined();
      expect(t.m.probe.kill).toHaveBeenCalledWith(600, expect.any(Number), expect.anything(), expect.any(Function));
      expect(existsSync(t.copy)).toBe(false);
    });

    it("a file that cannot be copied ends nothing", async () => {
      const { m, run } = onDisk((logs) => {
        const name = crashFolder(logs, new Date(2026, 0, 1));
        mkdirSync(join(logs, name, "console.log"));
      });
      const r = await run();
      expect(m.probe.kill).not.toHaveBeenCalled();
      expect(r.refuse).toMatch(/^Refused: CrashReporter PID 600 was not ended: the crash logs could not be copied \(logs_2026-01-01_00-00-00: console\.log unreadable/);
    });

    it("a copy that stops at its time cap ends nothing and names the folders not reached", async () => {
      let older = "";
      const t = onDisk((logs) => {
        crashFolder(logs, new Date(2026, 0, 2));
        older = crashFolder(logs, new Date(2026, 0, 1));
      });
      t.m.probe.saveCrashes = (config, since) => pf.probe.saveCrashes(config, since, { capMs: 0 });
      const r = await t.run();
      expect(t.m.probe.kill).not.toHaveBeenCalled();
      expect(r.refuse).toBe(
        `Refused: CrashReporter PID 600 was not ended: the crash logs could not be copied (the copy stopped at its time cap before ${older}). ` +
          "No CrashReporter was ended and nothing was started."
      );
    });

    it("a file error and the time cap in one copy are both named", async () => {
      let newer = "";
      let older = "";
      const t = onDisk((logs) => {
        newer = crashFolder(logs, new Date(2026, 0, 2));
        mkdirSync(join(logs, newer, "console.log"));
        older = crashFolder(logs, new Date(2026, 0, 1));
      });
      t.m.probe.saveCrashes = (config, since) => pf.probe.saveCrashes(config, since, { capMs: 0 });
      const r = await t.run();
      expect(t.m.probe.kill).not.toHaveBeenCalled();
      expect(r.refuse).toContain(`Refused: CrashReporter PID 600 was not ended: the crash logs could not be copied (${newer}: console.log unreadable`);
      expect(r.refuse).toContain(`; the copy stopped at its time cap before ${older}). `);
    });

    it("a file error also names the folders left out for a running Workbench", async () => {
      const t = secondWorkbench(Date.now() - 1000);
      const old = crashFolder(t.logs, new Date(2026, 0, 1));
      mkdirSync(join(t.logs, old, "console.log"));
      const r = await t.run();
      expect(t.m.probe.kill).not.toHaveBeenCalled();
      expect(r.refuse).toContain("CrashReporter PID 600 was not ended");
      expect(r.refuse).toContain(`${old}: console.log unreadable`);
      expect(r.refuse).toContain(`left out of the copy because a Workbench is running: ${t.name}`);
    });

    it.each([
      ["not a directory", (logs: string) => writeFileSync(logs, "x"), /ENOTDIR/],
      ["denied", (logs: string) => { mkdirSync(logs); sys.denied = logs; }, /EPERM/],
    ])("a logs root that is %s ends nothing and refuses, also when the port is free", async (_n, setup, error) => {
      const { m, logs, run } = onDisk(setup);
      const r = await run();
      expect(m.probe.kill).not.toHaveBeenCalled();
      expect(r.refuse).toContain(`Refused: CrashReporter PID 600 was not ended: the crash logs folder ${logs} could not be read (`);
      expect(r.refuse).toMatch(error);
    });

    it.each([
      ["missing", () => {}],
      ["empty", (logs: string) => mkdirSync(logs)],
    ])("a logs root that is %s has nothing to copy: the CrashReporter is ended", async (_n, setup) => {
      const { m, run } = onDisk(setup);
      const r = await run();
      expect(r.refuse).toBeUndefined();
      expect(m.probe.kill).toHaveBeenCalledWith(600, expect.any(Number), expect.anything(), expect.any(Function));
      expect(r.notes.join()).toContain("no new crash logs to copy to");
    });
  });

  describe("one 10 s deadline from the first end request", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    function slow(exitMs?: number, freeMs?: number) {
      const m = machine({ procs: [reporter], records: { 500: record } });
      let held = true;
      m.reads.mockImplementation(async () => (held ? listening(500) : FREE));
      m.probe.kill = vi.fn(async () => {
        if (exitMs !== undefined) setTimeout(() => m.procs.splice(0, 1), exitMs);
        if (freeMs !== undefined) setTimeout(() => (held = false), freeMs);
      });
      m.probe.wait = (ms) => new Promise((done) => setTimeout(done, ms));
      return m;
    }

    async function timed(m: ReturnType<typeof machine>) {
      const start = Date.now();
      let took = -1;
      const done = m.run().then((r) => ((took = Date.now() - start), r));
      await vi.advanceTimersByTimeAsync(120_000);
      return { r: await done, took };
    }

    it("a delayed exit and a later free port inside it go on", async () => {
      const { r, took } = await timed(slow(4_000, 9_000));
      expect(r.refuse).toBeUndefined();
      expect(r.notes.join()).toContain("Ended CrashReporter PID 600");
      expect(took).toBe(9_000);
    });

    it("a reporter that does not exit is refused and named at 10 s", async () => {
      const { r, took } = await timed(slow(undefined, 1_000));
      expect(r.refuse).toBe("Refused: 10 s after the end request, CrashReporter PID 600 is still running.");
      expect(took).toBe(10_000);
    });

    it("the exit and the free port do not get 10 s each", async () => {
      const { r, took } = await timed(slow(8_000, 12_000));
      expect(r.refuse).toMatch(/^Refused: 10 s after the end request, port 5775 is still listed for PID 500, which is no longer running/);
      expect(r.refuse).toContain("Ended CrashReporter PID 600");
      expect(took).toBe(10_000);
    });

    it("an end request longer than the budget is a refusal at 10 s, although the port gets free", async () => {
      const m = slow(1_000, 1_000);
      const end = m.probe.kill;
      m.probe.kill = vi.fn(async (pid: number, ms: number) => {
        await end(pid, ms);
        await new Promise((done) => setTimeout(done, 15_000));
      });
      const { r, took } = await timed(m);
      expect(took).toBe(10_000);
      expect(r.refuse).toMatch(/^Refused: 10 s after the end request, CrashReporter PID 600 is still running; /);
      expect(r.refuse).toContain("an end request did not finish within 10 s, so what is named here is from the read before the end request");
      expect(r.refuse).toContain("Sent an end request to CrashReporter PID 600");
      expect(r.refuse).not.toContain("Ended CrashReporter");
      expect(m.probe.kill).toHaveBeenCalledWith(600, 10_000, expect.anything(), expect.any(Function));
    });

    it("a free port read that comes back after the budget is no success", async () => {
      const m = slow(1_000, 1_000);
      m.reads.mockImplementationOnce(async () => listening(500)).mockImplementationOnce(async () => FREE);
      const gone = m.probe.processes;
      let reads = 0;
      m.probe.processes = async (pids) => {
        if (reads++ < 2) return gone(pids);
        vi.setSystemTime(Date.now() + 11_000);
        return [];
      };
      const { r } = await timed(m);
      expect(r.refuse).toMatch(/^Refused: 10 s after the end request, the CrashReporter's exit and the free port were not confirmed within 10 s\./);
    });

    it("a second end request is not sent after the budget, nor after a changed creation time", async () => {
      const m = slow(1_000, 1_000);
      m.procs.push({ ...reporter, pid: 601 });
      m.probe.kill = vi.fn(async () => void vi.setSystemTime(Date.now() + 11_000));
      const { r } = await timed(m);
      expect(m.probe.kill).toHaveBeenCalledTimes(1);
      expect(r.refuse).toContain("CrashReporter PID 600, 601 is still running");
      const changed = slow(1_000, 1_000);
      changed.procs.push({ ...reporter, pid: 601 });
      const read = changed.probe.processes;
      changed.probe.processes = async (pids) => (pids[0] === 601 ? [{ ...reporter, pid: 601, created: 9_001 }] : read(pids));
      await timed(changed);
      expect(vi.mocked(changed.probe.kill).mock.calls.map((c) => c[0])).toEqual([600]);
    });

    it("a slow port read does not stretch it", async () => {
      const m = slow(1_000);
      m.reads.mockImplementationOnce(async () => listening(500)).mockImplementation(() => new Promise((done) => setTimeout(done, 60_000, FREE)));
      const { r, took } = await timed(m);
      expect(r.refuse).toContain("a read did not finish within 10 s");
      expect(r.refuse).toContain("port 5775 is still listed for PID 500");
      expect(took).toBe(10_000);
    });

    describe("past the budget no further read starts", () => {
      const WB = "ArmaReforgerWorkbenchSteamDiag.exe";
      async function lateRead(late: "listeners" | "processes" | "owner") {
        const m = slow();
        m.procs.push(row(900, WB));
        let ended = false;
        m.probe.kill = vi.fn(async () => void (ended = true));
        const after = <T>(value: T) => new Promise<T>((done) => setTimeout(done, 15_000, value));
        const counts = { listeners: 0, processes: 0, owner: 0 };
        const rows = m.probe.processes;
        m.reads.mockImplementation(async () => {
          if (!ended) return listening(500);
          counts.listeners++;
          return late === "listeners" ? after(listening(900)) : listening(900);
        });
        m.probe.processes = async (pids) => {
          if (!ended) return rows(pids);
          counts.processes++;
          return late === "processes" ? after(await rows(pids)) : rows(pids);
        };
        const owner = async () => {
          counts.owner++;
          return late === "owner" ? after(owned("foreign", 900)) : owned("foreign", 900);
        };
        const done = m.run({}, { owner });
        await vi.advanceTimersByTimeAsync(120_000);
        return { r: await done, counts };
      }

      it.each([
        ["listeners", { listeners: 1, processes: 0, owner: 0 }],
        ["processes", { listeners: 1, processes: 1, owner: 0 }],
        ["owner", { listeners: 1, processes: 1, owner: 1 }],
      ] as const)("a late %s read is the last one, and the reply refuses", async (late, want) => {
        const { r, counts } = await lateRead(late);
        expect(counts).toEqual(want);
        expect(r.refuse).toMatch(/^Refused: 10 s after the end request, /);
        expect(r.refuse).toContain("a read did not finish within 10 s");
      });

      it("a late process read with a listener missing from it starts no liveness read", async () => {
        const m = slow();
        let ended = false;
        m.probe.kill = vi.fn(async () => void (ended = true));
        m.reads.mockImplementation(async () => listening(ended ? 901 : 500));
        const rows = m.probe.processes;
        m.probe.processes = async (pids) => {
          if (ended) await new Promise((done) => setTimeout(done, 15_000));
          return rows(pids);
        };
        const alive = vi.fn((_pid: number) => false);
        m.probe.alive = alive;
        const done = m.run();
        await vi.advanceTimersByTimeAsync(120_000);
        expect((await done).refuse).toMatch(/^Refused: 10 s after the end request, /);
        expect(alive).not.toHaveBeenCalledWith(901);
      });

      it("a liveness read that uses up the budget is the last one", async () => {
        const m = slow();
        let ended = false;
        m.probe.kill = vi.fn(async () => void (ended = true));
        m.reads.mockImplementation(async () => (ended ? listening(901, 902) : listening(500)));
        const alive = vi.fn((pid: number) => {
          if (pid === 901) vi.setSystemTime(Date.now() + 15_000);
          return false;
        });
        m.probe.alive = alive;
        const done = m.run();
        await vi.advanceTimersByTimeAsync(120_000);
        expect((await done).refuse).toMatch(/^Refused: 10 s after the end request, /);
        expect(alive).toHaveBeenCalledWith(901);
        expect(alive).not.toHaveBeenCalledWith(902);
      });

      it("the launcher's ownership read starts no process read after the budget", async () => {
        const m = slow();
        m.procs.push(row(900, WB));
        let ended = false;
        m.probe.kill = vi.fn(async () => void (ended = true));
        m.reads.mockImplementation(async () => listening(ended ? 900 : 500));
        const s = client(m);
        const proc = vi.fn(async () => undefined);
        s.c.ownerProbe = {
          platform: "win32",
          listeners: () => new Promise((done) => setTimeout(done, 15_000, listening(900))),
          proc,
        };
        const done = s.c.ensureRunning(s.gproj).then(() => "", (e: Error) => e.message);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(await done).toMatch(/^Refused: 10 s after the end request, /);
        expect(proc).not.toHaveBeenCalled();
      });
    });

    it("a slow re-read of a second reporter does not stretch it, and that one is not ended", async () => {
      const m = slow(1_000, 1_000);
      m.procs.push({ ...reporter, pid: 601 });
      const read = m.probe.processes;
      m.probe.processes = (pids) => (pids[0] === 601 ? new Promise((done) => setTimeout(() => done([]), 60_000)) : read(pids));
      const { r, took } = await timed(m);
      expect(m.probe.kill).toHaveBeenCalledTimes(1);
      expect(r.refuse).toContain("CrashReporter PID 601 was not ended");
      expect(took).toBe(10_000);
    });
  });

  it.each([
    ["errors", { saved: [], errors: ["x unreadable"], capped: false }],
    ["a capped sweep", { saved: [], errors: [], capped: true }],
  ])("the default crash copy fails on %s, and succeeds with nothing to copy", async (_n, result) => {
    const { saveCrashFolders } = await import("../../src/watchdog/crash-sweep.js");
    const config = { projectPath: join(home, "projects"), crashLogsDir: join(home, "Crash") } as Config;
    await expect(pf.probe.saveCrashes(config, 0)).resolves.toContain("no new crash logs to copy to");
    vi.mocked(saveCrashFolders).mockResolvedValueOnce(result);
    await expect(pf.probe.saveCrashes(config, 0)).rejects.toThrow();
  });

  it("the default end request ends nothing without the observed creation time and image path", async () => {
    sys.commands.length = 0;
    expect(await pf.probe.kill(600, 4_000, { created: 5_000 })).toBe("its creation time or image path could not be read");
    expect(await pf.probe.kill(600, 4_000, { path: "C:\\CrashReporter.exe" })).toBe("its creation time or image path could not be read");
    expect(sys.commands).toEqual([]);
  });
});

const STAMPED = [
  "22:00:39.459    SCRIPT    (E): @\"Scripts/WorkbenchGame/TestAddon/Broken.c,1\": CParser: quoted string not closed on line 1, module Scripts/WorkbenchGame/TestAddon/Broken.c",
  "22:00:39.465    SCRIPT    (W): @\"Scripts/WorkbenchGame/TestAddon/Broken.c,1\": Broken expression (missing ';'?)",
  "22:00:39.465    SCRIPT    (E): @\"Scripts/WorkbenchGame/TestAddon/Broken.c,2\": Syntax error",
  "22:00:39.465    SCRIPT    (E): Can't compile \"WorkbenchGame\" script module!",
];
const INTERLEAVED = [
  "11:03:02.501    SCRIPT    (W): @\"Scripts/Game/TestAddon/Edi11:03:02.515    SCRIPT    (W): @\"scripts/Game/TestAddon/Play11:03:02.648    SCRIPT    (E): @\"Scripts/Game/TestAddon/Broken.c,3\": No return statement in function returning non-void 'TestClass.CanStart'",
  "11:11:03:02.885    SCRIPT    (W): @\"Scripts/Game/TestAddon/Data.c,210\": 'PlayerData' is obsolete",
  "11:03:02.893    SCRIPT    (E): Can't compile \"Game\" script module!",
];
const BARE = [
  "11:03:02.893    SCRIPT    (E): Can't compile \"Game\" script module!",
  "",
  "Scripts/Game/TestAddon/Broken.c(3): No return statement in function returning non-void 'TestClass.CanStart'",
  "11:03:02.964    SCRIPT    (W): Failed to load",
];

function runLogs(lines: string[]) {
  const dir = join(home, "logs", "logs_2026-01-01_00-00-00");
  sys.onSpawn = () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "console.log"), lines.join("\r\n") + "\r\n");
  };
  return join(dir, "console.log");
}

describe("the named no-answer cause", () => {
  it.each([
    ["stamped form", STAMPED, { file: "Scripts/WorkbenchGame/TestAddon/Broken.c", line: 1, module: "WorkbenchGame" }],
    ["interleaved mid-line", INTERLEAVED, { file: "Scripts/Game/TestAddon/Broken.c", line: 3, module: "Game" }],
    ["bare form", BARE, { file: "Scripts/Game/TestAddon/Broken.c", line: 3, module: "Game" }],
  ])("finds the first compile error: %s", (_n, lines, want) => {
    expect(pf.findCompileError(lines)).toMatchObject(want);
    expect(pf.findCompileError(lines)!.message).toMatch(/CParser|No return statement/);
  });

  it("warnings and runtime stack frames are not compile errors", () => {
    expect(pf.findCompileError([STAMPED[1], "Scripts/Game/TestAddon/A.c:81 Function OnMenuUpdate"])).toBeUndefined();
  });

  it("precedence: exited, then compile error, then NET API off, then still loading", () => {
    const all = { alive: false, lastCode: "API_ERROR", seenListening: false, netApiProblem: "NET API off", lines: STAMPED };
    expect(pf.classifyNoAnswer(all).cause).toBe("exited");
    expect(pf.classifyNoAnswer({ ...all, alive: true }).cause).toBe("handler compile error");
    expect(pf.classifyNoAnswer({ ...all, alive: true, lastCode: "TIMEOUT", lines: [] }).cause).toBe("NET API off");
    expect(pf.classifyNoAnswer({ ...all, alive: true, lastCode: "TIMEOUT", lines: [], seenListening: true }).cause).toBe("still loading");
    expect(pf.classifyNoAnswer({ alive: true, seenListening: false, lines: [] }).cause).toBe("still loading");
  });

  it("exited: seconds, exit code, the label first and the log block last", async () => {
    const file = runLogs(["a", "last line"]);
    sys.alive = false;
    const msg = await noAnswer(client());
    expect(msg).toMatch(/^\*\*No answer: exited\.\*\* Workbench \(PID 4242\) exited \d+s after launch.*\(exit code unknown\)/);
    expect(msg.endsWith(`Last log lines (${file}):\n\`\`\`\na\nlast line\n\`\`\``)).toBe(true);
  });

  it("exited: names the crash reason from crash.log in its log folder, or says none was logged", async () => {
    runLogs(["a"]);
    sys.alive = false;
    expect(await noAnswer(client())).toContain("No crash reason was logged.");
    const file = runLogs(["a"]);
    const spawn = sys.onSpawn!;
    sys.onSpawn = () => {
      spawn();
      writeFileSync(join(dirname(file), "crash.log"), "------------------------\nUnhandled exception\nReason: Access violation\nFile: engine.cpp\nLine: 12\n");
    };
    sys.alive = false;
    expect(await noAnswer(client())).toContain("Crash reason: Access violation (engine.cpp:12).");
  });

  it("handler compile error: names file, line, message and module", async () => {
    runLogs(STAMPED);
    const msg = await noAnswer(client());
    expect(msg).toMatch(/^\*\*No answer: handler compile error\.\*\*/);
    expect(msg).toContain("Scripts/WorkbenchGame/TestAddon/Broken.c:1: CParser: quoted string not closed");
    expect(msg).toContain('Can\'t compile "WorkbenchGame"');
  });

  it("an API error with no error line says so", async () => {
    runLogs(["nothing here"]);
    const s = client();
    s.raw.mockRejectedValue(new WorkbenchError("Undefined API func", "API_ERROR")); s.listens = true;
    expect(await noAnswer(s)).toMatch(/handler compile error\.\*\*.*handler scripts did not load\. No compile error was found in the log\./);
  });

  it("NET API off: the port never listened and the setting reads off now", async () => {
    let reads = 0;
    const s = client(machine({ netApi: async () => ({ enabled: reads++ ? 0 : 1 }) }));
    const msg = await noAnswer(s);
    expect(msg).toMatch(/^\*\*No answer: NET API off\.\*\*.*port never listened\. NET API off: NetAPI_Enabled/);
  });

  it("still loading: seconds waited, left running; a port that listened is not NET API off", async () => {
    let reads = 0;
    const m = machine({ netApi: async () => ({ enabled: reads++ ? 0 : 1 }) });
    const s = client(m);
    m.reads.mockResolvedValueOnce(FREE).mockResolvedValueOnce(FREE).mockResolvedValue(listening(4242));
    s.raw.mockRejectedValue(new WorkbenchError("timeout", "TIMEOUT"));
    const msg = await noAnswer(s);
    expect(msg).toMatch(/^\*\*No answer: still loading\.\*\* Workbench \(PID 4242\) did not connect within 10s\. It is still running and was left running\./);
    expect(sys.killed).toEqual([]);
  });

  it("still loading with a dialog open in the run names the dialog", async () => {
    const s = client();
    s.raw.mockRejectedValue(new WorkbenchError("timeout", "TIMEOUT"));
    const seen: unknown[] = [];
    s.c.blockingDialog = async (_r, served) => (seen.push(served), { text: 'Workbench PID 4242 has a dialog open, which blocks every NET API call:\n- "Reload world" (#32770)', dialogs: [] });
    const msg = await noAnswer(s);
    expect(msg).toContain('has a dialog open, which blocks every NET API call:\n- "Reload world"');
    expect(seen).toEqual([expect.objectContaining({ pid: 4242, owned: true })]);
  });

  it("an IPv6 only listener seen during the wait is not NET API off", async () => {
    let reads = 0;
    const m = machine({ netApi: async () => ({ enabled: reads++ ? 0 : 1 }) });
    const s = client(m);
    m.reads.mockResolvedValueOnce(FREE).mockResolvedValue(listenerRows(OTHER, [4242, PORT, "::"]));
    s.raw.mockRejectedValue(new WorkbenchError("timeout", "TIMEOUT"));
    expect(await noAnswer(s)).toMatch(/^\*\*No answer: still loading\.\*\*/);
  });

  it("the tail is the last 15 lines, each cut to 300 characters", async () => {
    runLogs([...Array.from({ length: 20 }, (_, i) => `line ${i}`), "x".repeat(400)]);
    const tail = (await noAnswer(client())).split("```\n")[1].split("\n").slice(0, -1);
    expect(tail).toEqual([...Array.from({ length: 14 }, (_, i) => `line ${i + 6}`), "x".repeat(300)]);
  });

  it.skipIf(process.platform !== "win32")("with no log folder of this run it says so", async () => {
    const msg = await noAnswer(client());
    expect(msg.endsWith(`no log folder for this run found under ${join(home, "logs")}`)).toBe(true);
  });

  it.skipIf(process.platform !== "win32")("real trailing blank lines are among the last 15", async () => {
    runLogs([...Array.from({ length: 15 }, (_, i) => `line ${i}`), "", ""]);
    const tail = (await noAnswer(client())).split("```\n")[1];
    expect(tail).toBe([...Array.from({ length: 13 }, (_, i) => `line ${i + 2}`), "", "", "```"].join("\n"));
  });

  describe("the log folder of the run", () => {
    function root(...folders: string[]) {
      const dir = mkdtempSync(join(tmpdir(), "emcp-pf-logs-"));
      for (const f of folders) mkdirSync(join(dir, f));
      return dir;
    }
    const born = (path: string) => statSync(path).birthtimeMs;

    it("counts from 2 s before the launch, by creation time and not by name", () => {
      const dir = root("logs_2099-01-01_00-00-00");
      const folder = join(dir, "logs_2099-01-01_00-00-00");
      expect(pf.runLogDir(dir, Math.floor(born(folder)) + 2000)).toBe(folder);
      expect(pf.runLogDir(dir, Math.ceil(born(folder)) + 2001)).toBeUndefined();
    });

    it("takes the newest folder, never a file or another name", async () => {
      const dir = root("logs_b");
      await new Promise((done) => setTimeout(done, 50));
      mkdirSync(join(dir, "logs_a"));
      await new Promise((done) => setTimeout(done, 50));
      writeFileSync(join(dir, "logs_c"), "a file");
      mkdirSync(join(dir, "other"));
      expect(pf.runLogDir(dir, born(join(dir, "logs_b")))).toBe(join(dir, "logs_a"));
    });

    it("uses mtime only where there is no creation time", () => {
      const dir = root("logs_x");
      const old = new Date(Date.now() - 3_600_000);
      utimesSync(join(dir, "logs_x"), old, old);
      const launched = Date.now();
      expect(pf.runLogDir(dir, launched)).toBe(join(dir, "logs_x"));
      sys.noBirthtime = true;
      expect(pf.runLogDir(dir, launched)).toBeUndefined();
    });
  });
});

describe("a failed launch says what was written", () => {
  it("the wb_launch reply holds both notes", async () => {
    const s = client();
    const dir = join(s.addon, "Scripts", "WorkbenchGame", "EnfusionMCP");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "EMCP_WB_Ping.c"), "// stale");
    s.c.freeMemory = () => 5 * 2 ** 30;
    sys.alive = false;
    vi.useFakeTimers();
    try {
      const done = tool(s.c).handler({ gprojPath: s.gproj });
      await vi.advanceTimersByTimeAsync(100_000);
      const text = (await done).content[0].text;
      expect(text).toContain("replaced EMCP_WB_Ping.c");
      expect(text).toContain("**Warning:** 5.0 GB of memory free");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the refreshed-handlers note and the low-memory line", async () => {
    const s = client();
    const dir = join(s.addon, "Scripts", "WorkbenchGame", "EnfusionMCP");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "EMCP_WB_Ping.c"), "// stale");
    s.c.freeMemory = () => 5 * 2 ** 30;
    sys.alive = false;
    const msg = await noAnswer(s);
    expect(msg).toContain("replaced EMCP_WB_Ping.c");
    expect(msg).toContain("**Warning:** 5.0 GB of memory free");
  });
});

function tool(c = client().c) {
  let handler!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
  let schema!: z.ZodRawShape;
  const registerTool = (n: string, d: { inputSchema: z.ZodRawShape }, h: typeof handler) => {
    if (n === "wb_launch") [schema, handler] = [d.inputSchema, h];
  };
  registerWbLaunch({ registerTool } as unknown as McpServer, {} as Config, c);
  return { handler, schema };
}

describe("the wb_launch reply", () => {
  const reply = async (s: ReturnType<typeof client>) => {
    const r = await tool(s.c).handler({ gprojPath: s.gproj });
    expect(r.isError).toBe(true);
    const lines = r.content[0].text.split("\n").filter((l) => l && !l.startsWith("Cause: "));
    return { first: lines[0], last: lines[lines.length - 1], text: r.content[0].text };
  };

  it.each([
    ["NET API off", () => machine({ netApi: async () => ({ enabled: 0 }) }), /^Refused: NET API off: /, /Nothing was written or started\.$/],
    ["a held port", () => machine({ listener: 900, procs: [row(900, "node.exe")] }), /^Refused: port 5775 is held by PID 900/, /Nothing was written or started\.$/],
    ["a CrashReporter", () => machine({ listener: 600, procs: [row(600, "CrashReporter.exe")] }), /^Refused: port 5775 is still listed for PID 600/, /is ended\.$/],
    [
      "a failed crash copy",
      () => {
        const m = machine({ procs: [row(600, "CrashReporter.exe", { ppid: 500, created: 9_000 })], records: { 500: { kind: "workbench", pid: 500, port: PORT, created: 5_000 } } });
        m.probe.saveCrashes = () => {
          throw new Error("disk full");
        };
        return m;
      },
      /^Refused: CrashReporter PID 600 was not ended: disk full\./,
      /a crash log copy was started and did not finish\. No Workbench was started\.$/,
    ],
  ])("a refusal for %s is sent as it is", async (_n, m, first, last) => {
    const r = await reply(client(m()));
    expect(r.first).toMatch(first);
    expect(r.last).toMatch(last);
    expect(r.text).not.toContain("Launch Failed");
  });

  it("a no-answer reply starts with the cause and ends with the log block", async () => {
    runLogs(["a", "b"]);
    sys.alive = false;
    vi.useFakeTimers();
    try {
      const done = reply(client());
      await vi.advanceTimersByTimeAsync(100_000);
      const r = await done;
      expect(r.first).toMatch(/^\*\*No answer: exited\.\*\* /);
      expect(r.text.endsWith("\n```\na\nb\n```")).toBe(true);
      expect(r.last).toBe("```");
    } finally {
      vi.useRealTimers();
    }
  });

  it("another failure keeps the wrapper and the status footer", async () => {
    const s = client();
    s.c.freeMemory = () => 2 ** 30;
    const r = await reply(s);
    expect(r.first).toBe("**Launch Failed**");
    expect(r.text).toContain("Refused: 1.0 GB of memory free");
    expect(r.last).toBe("`Workbench: disconnected`");
  });
});

describe("waitSeconds", () => {
  it.each([[9, false], [10, true], [600, true], [601, false], [10.5, false]])("%s accepted: %s", (v, ok) => {
    expect(z.object(tool().schema).safeParse({ waitSeconds: v }).success).toBe(ok);
  });

  it("is passed to the wait loop only when set", async () => {
    const { c } = client();
    c.worldStaleLine = async () => undefined;
    const ensure = vi.spyOn(c, "ensureRunning").mockResolvedValue({ outcome: "launched" });
    const { handler } = tool(c);
    await handler({ waitSeconds: 10 });
    await handler({});
    expect(ensure.mock.calls).toEqual([[undefined, undefined, undefined, undefined, 10], [undefined, undefined, undefined]]);
  });

  it.each([[undefined, 90], ["Worlds/W.ent", 300]])("default wait with worldPath %s stays %is", async (worldPath, seconds) => {
    const s = client();
    vi.useFakeTimers();
    try {
      let message = "";
      const done = s.c.ensureRunning(s.gproj, false, worldPath).catch((e: Error) => (message = e.message));
      await vi.advanceTimersByTimeAsync((seconds - 5) * 1000);
      expect(message).toBe("");
      await vi.advanceTimersByTimeAsync(15_000);
      await done;
      expect(message).toContain(`did not connect within ${seconds}s`);
    } finally {
      vi.useRealTimers();
    }
  });
});
