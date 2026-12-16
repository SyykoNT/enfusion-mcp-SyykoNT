import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Config } from "../../src/config.js";
import type { ImageRow as ProcRow } from "../../src/utils/workbench-proc.js";
import type { SpawnReport, StartRequest } from "../../src/utils/lane-process.js";
import type { Instance } from "../../src/utils/instances.js";

const home = mkdtempSync(join(tmpdir(), "emcp-ll-home-"));
process.env.USERPROFILE = process.env.HOME = home;
delete process.env.ENFUSION_GAME_PATH;

const sys = vi.hoisted(() => ({
  rows: [] as unknown[],
  listeners: new Map<number, number>(),
  procs: new Map<number, { pid: number; ppid: number; cmd: string; exe?: string; created: number }>(),
  records: new Map<number, { port: number; lane?: string }>(),
  preflight: 0,
  onPreflight: undefined as undefined | (() => void),
  preflightNotes: [] as string[],
  sweeps: 0,
  watchers: [] as string[][],
  removed: [] as string[],
  fixedNonce: false,
  statError: "",
  changeRecord: undefined as undefined | ((record: Instance) => Instance | string),
}));
vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldByLooks(orig));
vi.mock("node:crypto", async (orig) => {
  const real = await orig<typeof import("node:crypto")>();
  return { ...real, randomBytes: (n: number) => sys.fixedNonce && n === 16 ? Buffer.alloc(16, 3) : real.randomBytes(n) };
});
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  const spy = (name: "rmSync" | "rmdirSync" | "unlinkSync") => (...args: unknown[]) => {
    sys.removed.push(String(args[0]));
    return (real[name] as (...a: unknown[]) => unknown)(...args);
  };
  const wrapped = { rmSync: spy("rmSync"), rmdirSync: spy("rmdirSync"), unlinkSync: spy("unlinkSync"),
    renameSync: (from: string, to: string) => {
      real.renameSync(from, to);
      if (sys.changeRecord && to.endsWith(".emcp-instance.json")) {
        const record = JSON.parse(real.readFileSync(to, "utf8")) as Instance;
        const changed = sys.changeRecord(record);
        real.writeFileSync(to, typeof changed === "string" ? changed : JSON.stringify(changed));
      }
    },
    lstatSync: (p: string, opts?: object) => {
      if (p === sys.statError) throw Object.assign(new Error("injected child lookup failure"), { code: "EACCES" });
      return real.lstatSync(p, opts);
    } };
  return { ...real, ...wrapped, default: { ...real, ...wrapped } };
});
vi.mock("../../src/utils/workbench-proc.js", async (orig) => {
  const real = await orig<typeof import("../../src/utils/workbench-proc.js")>();
  const rows = () => {
    if (sys.rows[0] instanceof Error) throw sys.rows[0];
    return sys.rows as ProcRow[];
  };
  return {
    ...real,
    readImageRows: vi.fn(async (keep: (row: ProcRow) => boolean) => rows().filter(keep)),
    readImageRowsSync: (keep: (row: ProcRow) => boolean) => rows().filter(keep),
    readListeners: async () => JSON.stringify([{ LocalPort: 445, OwningProcess: 4 }, ...[...sys.listeners].map(([LocalPort, OwningProcess]) => ({ LocalPort, OwningProcess }))]),
    processInfoAsync: async (pid: number) => sys.procs.get(pid),
    launchRecord: (pid: number, _proc: unknown, profile?: string) => {
      const made = sys.records.get(pid);
      const written = records_.read(pid);
      const record = made ?? written;
      return record && (!written || written.profile === profile)
        ? { owned: true, why: "started by this MCP", record: { ...record, ownerPid: 1, ownerStartedAt: 2, ownerCreated: 3 } }
        : { owned: false, why: "no launch record for this session", missing: true };
    },
  };
});
const records_ = vi.hoisted(() => ({ read: (_pid: number): Instance | undefined => undefined }));
vi.mock("../../src/workbench/launch-preflight.js", async (orig) => ({
  ...(await orig<typeof import("../../src/workbench/launch-preflight.js")>()),
  preflight: async () => {
    sys.preflight++;
    sys.onPreflight?.();
    return { notes: sys.preflightNotes, ...(sys.preflightNotes.length ? { effects: sys.preflightNotes } : {}) };
  },
}));
vi.mock("../../src/watchdog/crash-sweep.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/crash-sweep.js")>()),
  saveCrashFolders: vi.fn(() => (sys.sweeps++, { saved: [], errors: [], capped: false })),
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  isAlive: () => true,
  findPids: () => [],
  processInfo: (pid: number) => ({ pid, ppid: 1, cmd: "", created: 1_000 }),
  spawnDetached: (_exe: string, args: string[]) => (sys.watchers.push(args), 777),
}));

const { WorkbenchClient, WorkbenchError } = await import("../../src/workbench/client.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { WORKBENCH_INSTANCES, grantMatches, pidInstanceFile, readInstance, workbenchIdentity, writeInstance } = await import("../../src/utils/instances.js");
const { fakePingRun, installFixture, nobody } = await import("../helpers/launch.js");
const { main } = await import("../../src/watchdog/wb-watch.js");
const { laneActingRefusal, liveWriteRefusal } = await import("../../src/utils/lane-acting.js");
const { RESERVED_PIDS, fileId, profileProjectOfCmd, workbenchRuns } = await import("../../src/utils/lane-process.js");
const { laneTools, profileTools } = await import("../../src/http/allowlist.js");

records_.read = (pid) => readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid));
const win = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "emcp-ll-"));
const { exe: stock, gameDir } = installFixture(root);
const bundled = fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url));
const H = join("Scripts", "WorkbenchGame", "EnfusionMCP");
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => new Promise<void>((r) => setImmediate(r)));

let seq = 0;
const dirIn = (name: string) => {
  const d = join(root, `${name}${seq++}`);
  mkdirSync(d, { recursive: true });
  return d;
};
function laneExe(name = "ExampleWorkbench.exe"): string {
  const file = join(dirIn("lane"), name);
  writeFileSync(file, `exe ${seq}`);
  return file;
}
const g = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=", ...a], { encoding: "utf-8", windowsHide: true });
function addon(opts: { git?: boolean; dir?: string; name?: string } = {}) {
  const dir = opts.dir ?? dirIn("addon");
  const gproj = join(dir, opts.name ?? "addon.gproj");
  writeFileSync(gproj, `GameProject {\n ID "A"\n GUID "${String(seq++).padStart(16, "2")}"\n}\n`);
  if (opts.git) g(dir, "init", "-q");
  return { dir, gproj };
}
function manifest(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .sort()
    .filter((f) => statSync(join(dir, f)).isFile())
    .map((f) => `${f}:${createHash("sha256").update(readFileSync(join(dir, f))).digest("hex")}`);
}
const NAMES = readdirSync(bundled).filter((f) => f.endsWith(".c"));
function current<T extends { dir: string }>(a: T): T {
  mkdirSync(join(a.dir, H), { recursive: true });
  for (const f of NAMES) copyFileSync(join(bundled, f), join(a.dir, H, f));
  return a;
}
const noAddons = join(root, "no-addons");
const row = (pid: number, exe: string | undefined, gproj?: string, created = 1_000): ProcRow => ({
  pid, name: "w.exe", created, ...(exe ? { exe } : {}), cmd: `"${exe ?? "x"}"${gproj ? ` -gproj "${gproj}"` : ""} -addonsDir "${noAddons}"`,
});

const PORTS: Record<string, number> = { W1: 5775, W2: 5776, W3: 5777 };
const configFor = (over: Partial<Config> = {}): Config =>
  ({ projectPath: dirIn("projects"), workbenchPath: join(root, "Tools"), crashLogsDir: join(root, "crash"), workbenchPort: PORTS[over.lane ?? "W1"], workbenchHost: "127.0.0.1", ...over }) as Config;

function launcher(config: Config, o: { pid?: number; report?: SpawnReport; onSpawn?: (r: StartRequest) => void } = {}) {
  const c = new WorkbenchClient("127.0.0.1", config.workbenchPort, config);
  const clock = { now: 100_000 };
  c.launchClock = { now: () => clock.now, mono: () => clock.now, sleep: async (ms: number) => void (clock.now += ms) };
  c.freeMemory = () => 16 * 2 ** 30;
  c.steamRunning = async () => true;
  c.pingRun = () => fakePingRun(c);
  c.ping = async () => sys.listeners.has(config.workbenchPort);
  c.ownerProbe = {
    platform: "win32", root: WORKBENCH_INSTANCES, proc: async (pid) => sys.procs.get(pid),
    listeners: async () => JSON.stringify([{ LocalPort: 445, OwningProcess: 4 }, ...[...sys.listeners].map(([LocalPort, OwningProcess]) => ({ LocalPort, OwningProcess }))]),
  };
  c.preflightProbe = { ...c.preflightProbe, platform: "win32", listeners: async () => JSON.stringify([{ LocalPort: 445, OwningProcess: 4 }, ...[...sys.listeners].map(([LocalPort, OwningProcess]) => ({ LocalPort, OwningProcess }))]), processes: async () => [], alive: () => true };
  c.dialogProbe = async () => [];
  c.launchIdentity = async (pid) => {
    const run = sys.procs.get(pid);
    return run?.exe ? { state: "present", identity: { pid, created: run.created, exe: run.exe } } : { state: "unknown" };
  };
  const requests: StartRequest[] = [];
  const spawnedAt: number[] = [];
  const pid = o.pid ?? 10_000 + seq++;
  const lock = {
    alive: vi.fn(() => true),
    close: vi.fn(),
    spawn: async (r: StartRequest): Promise<SpawnReport> => {
      requests.push(r);
      spawnedAt.push(clock.now);
      const report = o.report ?? { kind: "spawned" as const, pid, created: Date.now(), image: realpathSync.native(r.exe) };
      if (report.kind === "spawned" && report.created !== undefined) {
        const gproj = r.args[r.args.indexOf("-gproj") + 1];
        sys.procs.set(report.pid, { pid: report.pid, ppid: 1, cmd: `"${r.exe}" -gproj "${gproj}"`, exe: report.image ?? r.exe, created: report.created });
        sys.listeners.set(config.workbenchPort, report.pid);
      }
      o.onSpawn?.(r);
      return report;
    },
  };
  const startLock = vi.fn(async () => lock);
  c.startLock = startLock;
  c.launchEvidence = async () => undefined;
  vi.spyOn(c as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockResolvedValue({ mode: "edit" });
  const tools: Record<string, (a: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>> = {};
  registerWbLaunch({ registerTool: (n: string, _d: unknown, h: (typeof tools)[string]) => { tools[n] = h; } } as unknown as McpServer, config, c);
  return { c, clock, requests, spawnedAt, pid, lock, startLock, tools };
}
const records = () => (existsSync(WORKBENCH_INSTANCES) ? readdirSync(WORKBENCH_INSTANCES).filter((f) => f.endsWith(".json")).length : 0);

describe.skipIf(!win)("lane log checks under the start lock", () => {
  const dt = new Date(2026, 10, 29, 14, 42, 14).getTime();
  let full: string | undefined;
  for (const step of [2, 4, 6, 7]) {
    it.each(["marker", "foreign", "replace", "junction", "inner link", "hard link", "project overlap", "addon search overlap", "over cap", "unreadable"])("refuses %s at step " + step, async kind => {
      const container = dirIn("log-parent"), dir = join(container, "logs"), alt = dirIn("other-root"), exe = laneExe();
      mkdirSync(dir);
      const profile = dirIn("profile");
      mkdirSync(join(profile, "logs"));
      vi.stubEnv("ENFUSION_WORKBENCH_PROFILE", profile);
      const marker = join(dir, ".emcp-lane");
      writeFileSync(marker, "W2 logsDir");
      const callPath = join(root, `project-alias${seq++}`);
      const a = current(addon()), st = statSync(dir, { bigint: true });
      let gproj = a.gproj;
      if (kind === "project overlap") {
        current(addon({ dir: container }));
        symlinkSync(a.dir, callPath, "junction");
        gproj = join(callPath, "addon.gproj");
      }
      const config = configFor({ lane: "W2", workbenchLaneExe: exe, workbenchLaneExes: [exe], laneLogs: { root: dir, id: `${st.dev}:${st.ino}` } });
      const l = launcher(config);
      const runDir = join(dir, "logs_2026-01-01_00-00-00");
      const unreadable = join(alt, "console.log");
      const locked = kind === "unreadable" ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "$f=[IO.File]::Open($env:EMCP_TEST_FILE,'CreateNew','Write','Delete'); try { [Console]::WriteLine('held'); [Console]::In.ReadLine() } finally { $f.Dispose() }"],
        { env: { ...process.env, EMCP_TEST_FILE: unreadable }, windowsHide: true }) : undefined;
      const released = locked && once(locked, "close");
      if (locked) expect(String((await once(locked.stdout, "data"))[0]).trim()).toBe("held");
      if (kind === "over cap" && !full) {
        full = dirIn("full");
        for (let i = 0; i < 20_000; i++) writeFileSync(join(full, `${i}.log`), "");
      }
      const change = () => {
        if (kind === "over cap") renameSync(full!, runDir);
        if (kind === "unreadable") {
          mkdirSync(runDir);
          renameSync(unreadable, join(runDir, "console.log"));
        }
        if (kind === "marker") writeFileSync(marker, "W3 logsDir");
        if (kind === "foreign") writeFileSync(join(dir, "important.txt"), "user data");
        if (kind === "replace" || kind === "junction") {
          renameSync(dir, `${dir}-old`);
          if (kind === "replace") mkdirSync(dir);
          else symlinkSync(alt, dir, "junction");
          writeFileSync(join(dir, ".emcp-lane"), "W2 logsDir");
        }
        if (kind === "inner link") symlinkSync(alt, join(dir, "logs_2026-01-01_00-00-00"), "junction");
        if (kind === "hard link") {
          const run = join(dir, "logs_2026-01-01_00-00-00");
          mkdirSync(run);
          linkSync(marker, join(run, "console.log"));
        }
        if (kind === "addon search overlap") symlinkSync(dir, callPath, "junction");
        if (kind === "project overlap") {
          rmSync(callPath);
          symlinkSync(container, callPath, "junction");
        }
      };
      if (step === 4) l.c.startLock = async () => (change(), l.lock);
      if (step === 6) sys.onPreflight = change;
      if (step === 7) l.lock.alive.mockImplementationOnce(() => (change(), true));
      try {
        if (step === 2) change();
        if (step === 2 && kind === "unreadable") {
          const { readLaneEntry } = await import("../../src/config.js");
          const lanes = join(alt, "lanes.json");
          writeFileSync(lanes, JSON.stringify({ W2: { exe, netApiPort: 5776, logsDir: dir } }));
          expect(() => readLaneEntry(lanes, "W1", () => config)).toThrow(`ENFUSION_LANES_FILE "${lanes}": W2 logsDir`);
        }
        await expect(l.c.ensureRunning(gproj, false, undefined, kind === "project overlap" ? undefined : [callPath])).rejects.toThrow(/logsDir|directory|marker|EBUSY|EPERM|EACCES/);
        expect(l.requests).toEqual([]);
        expect(sys.sweeps).toBe(0);
        expect(sys.preflight).toBe(step < 6 ? 0 : 1);
        expect(l.lock.close).toHaveBeenCalledTimes(step === 2 ? 0 : 1);
      } finally {
        vi.unstubAllEnvs();
        if (kind === "over cap" && existsSync(runDir)) renameSync(runDir, full!);
        if (locked) { locked.stdin.end("\n"); await released; }
      }
    }, 90_000);
  }
  it.each(["already exists", "lookup error"])("refuses the launch second: %s", async kind => {
    const dir = dirIn("second"), exe = laneExe(), a = current(addon());
    const profile = dirIn("profile");
    mkdirSync(join(profile, "logs"));
    vi.stubEnv("ENFUSION_WORKBENCH_PROFILE", profile);
    writeFileSync(join(dir, ".emcp-lane"), "W2 logsDir");
    const s = statSync(dir, { bigint: true });
    const folder = join(dir, "logs_2026-11-29_14-42-14");
    if (kind === "already exists") {
      mkdirSync(folder);
      writeFileSync(join(folder, "console.log"), "original");
    } else sys.statError = folder;
    const l = launcher(configFor({ lane: "W2", workbenchLaneExe: exe, workbenchLaneExes: [exe], laneLogs: { root: dir, id: `${s.dev}:${s.ino}` } }));
    const now = vi.spyOn(Date, "now").mockReturnValue(dt);
    try {
      await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow(kind === "already exists" ? /folder for this second already exists; launch again/ : /child lookup failure/);
      expect(l.requests).toEqual([]);
      if (kind === "already exists") expect(readFileSync(join(folder, "console.log"), "utf8")).toBe("original");
      expect(l.lock.close).toHaveBeenCalledOnce();
    } finally { sys.statError = ""; now.mockRestore(); vi.unstubAllEnvs(); }
  });
});

async function refusedWithNothingDone(l: ReturnType<typeof launcher>, a: { dir: string; gproj: string }, config: Config, text: string | RegExp) {
  const standalone = join(config.projectPath, "EnfusionMCP");
  mkdirSync(standalone, { recursive: true });
  const before = [manifest(a.dir), records(), sys.sweeps, sys.preflight];
  await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow(text);
  expect([manifest(a.dir), records(), sys.sweeps, sys.preflight]).toEqual(before);
  expect([existsSync(join(a.dir, H)), existsSync(standalone), l.requests.length]).toEqual([false, true, 0]);
}

beforeEach(() => {
  sys.rows = [];
  sys.listeners.clear();
  sys.procs.clear();
  sys.records.clear();
  sys.preflight = 0;
  sys.onPreflight = undefined;
  sys.preflightNotes = [];
  sys.sweeps = 0;
  sys.removed = [];
  sys.watchers = [];
});

describe.skipIf(!win)("the exe a lane starts", { timeout: 60_000 }, () => {
  const startsWith = async (config: Config) => {
    const l = launcher(config);
    const a = current(addon());
    expect(await l.c.ensureRunning(a.gproj)).toMatchObject({ outcome: "launched" });
    return { l, a, request: l.requests[0] };
  };

  it("a launch on W2 still starts no watcher after it", async () => {
    const l = launcher(configFor({ lane: "W2", workbenchLaneExe: laneExe() }));
    const r = await l.c.ensureRunning(current(addon()).gproj);
    expect(r).toMatchObject({ outcome: "launched" });
    expect((r as { note?: string }).note).toContain("No watcher is started on this lane.");
  });

  it.each([undefined, "W1", "W3"])("keeps the fieldless argv and shared readers on %s", async lane => {
    const exe = lane === "W3" ? laneExe() : stock;
    const config = configFor({ lane, ...(lane && { workbenchLaneExe: exe, workbenchLaneExes: [exe] }) });
    const { workbenchProfileDir, laneWorkbenchLogs } = await import("../../src/workbench/cli.js");
    const { watcherBase } = await import("../../src/watchdog/wb-watch.js");
    sys.fixedNonce = true;
    try {
      const { l, a, request } = await startsWith(config);
      expect(request.args).toEqual(["-gproj", a.gproj, ...(lane === "W3" ? ["-emcpRun", "03".repeat(16)] : [])]);
      const shared = join(workbenchProfileDir(config), "logs");
      expect([laneWorkbenchLogs(config), watcherBase(config).logsRoot, l.c.reloadProbe.logsRoot()]).toEqual([shared, shared, shared]);
    } finally { sys.fixedNonce = false; }
  });

  it("W1 and no lane without an entry start the stock exe from the game folder, with -gproj and -addonsDir as given", async () => {
    for (const lane of [undefined, "W1"]) {
      sys.listeners.clear();
      const { a, request } = await startsWith(configFor({ lane, addonsDir: "C:\\mods one,C:\\two\\" }));
      expect(request).toEqual({ exe: stock, id: expect.stringMatching(/^[0-9]+:[0-9]+$/), cwd: gameDir, args: ["-gproj", a.gproj, "-addonsDir", "C:\\mods one,C:\\two\\"] });
    }
  });

  it("a relative gprojPath reaches Workbench and its record as the absolute path of the file that was checked", async () => {
    const a = addon();
    const given = relative(process.cwd(), a.gproj);
    expect(isAbsolute(given)).toBe(false);
    const l = launcher(configFor());
    expect(await l.c.ensureRunning(given)).toMatchObject({ outcome: "launched" });
    expect(l.requests[0].args).toEqual(["-gproj", a.gproj]);
    expect(existsSync(join(a.dir, H, "EMCP_WB_Ping.c"))).toBe(true);
  });

  it("a distinct lane copy named like the stock exe starts that file", async () => {
    const copy = laneExe("ArmaReforgerWorkbenchSteamDiag.exe");
    const { request, l } = await startsWith(configFor({ lane: "W2", workbenchLaneExe: copy, workbenchLaneExes: [copy] }));
    expect(request.exe).toBe(copy);
    const nonce = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, l.pid))?.runNonce;
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(request.args.slice(-2)).toEqual(["-emcpRun", nonce]);
  });

  it("a lane exe configured through a junction starts with that spelling", async () => {
    const exe = laneExe();
    const link = join(root, `link${seq++}`);
    symlinkSync(join(exe, ".."), link, "junction");
    const spelled = join(link, "ExampleWorkbench.exe");
    const config = configFor({ lane: "W2", workbenchLaneExe: spelled, workbenchLaneExes: [spelled] });
    expect((await startsWith(config)).request.exe).toBe(spelled);
  });

  it("refuses a reserved run parameter before the holder starts", async () => {
    const a = current(addon());
    const copy = laneExe();
    const l = launcher(configFor({ lane: "W2", workbenchLaneExe: copy, workbenchLaneExes: [copy], addonsDir: "-emcpRun" }));
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow(/reserved/);
    expect(l.requests).toEqual([]);
  });
});

describe.skipIf(!win)("no exe or no game folder refuses with nothing done", { timeout: 60_000 }, () => {
  const refuses = async (over: Partial<Config>, text: string | RegExp) => {
    const config = configFor(over);
    const l = launcher(config);
    await refusedWithNothingDone(l, addon({ git: true }), config, text);
    expect(l.startLock).not.toHaveBeenCalled();
  };

  it("a lane that is not W1 without an entry names the missing entry", async () => {
    await refuses({ lane: "W2" }, "the lanes file has no exe for lane W2");
  });

  it("a W1 entry that is not the stock file", async () => {
    const other = laneExe("ArmaReforgerWorkbenchSteamDiag.exe");
    await refuses({ lane: "W1", workbenchLaneExe: other, workbenchLaneExes: [other] }, "the W1 exe in the lanes file is not the stock Workbench");
  });

  it.each(["path", "junction", "hard link"])("a lane entry that is the stock file by %s", async (how) => {
    let entry = stock.toUpperCase();
    if (how === "junction") {
      const link = join(root, `stock-link${seq++}`);
      symlinkSync(join(stock, ".."), link, "junction");
      entry = join(link, "ArmaReforgerWorkbenchSteamDiag.exe");
    } else if (how === "hard link") {
      entry = join(dirIn("hard"), "ExampleWorkbench.exe");
      linkSync(stock, entry);
    }
    await refuses({ lane: "W2", workbenchLaneExe: entry, workbenchLaneExes: [entry] }, "another lane uses the same exe");
  });

  it.each(["missing", "dangling", "a directory", "another lane's file"])("an entry that is %s", async (how) => {
    let entry = join(dirIn("c7"), "ExampleWorkbench.exe");
    let others: string[] = [];
    if (how === "dangling") {
      const gone = dirIn("gone");
      const link = join(root, `dangling${seq++}`);
      symlinkSync(gone, link, "junction");
      rmSync(gone, { recursive: true });
      entry = join(link, "ExampleWorkbench.exe");
    } else if (how === "a directory") mkdirSync(entry);
    else if (how === "another lane's file") {
      writeFileSync(entry, "shared");
      const alias = join(dirIn("c7b"), "LaneW3Workbench.exe");
      linkSync(entry, alias);
      others = [alias];
    }
    await refuses({ lane: "W2", workbenchLaneExe: entry, workbenchLaneExes: [entry, ...others] }, "this lane's Workbench exe cannot be told");
  });

  it.each(["W1", "W2"])("%s without a game folder", async (lane) => {
    const bare = dirIn("nogame");
    const tools = join(bare, "deep", "Tools");
    mkdirSync(join(tools, "Workbench"), { recursive: true });
    copyFileSync(stock, join(tools, "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe"));
    const exe = laneExe();
    await refuses({ lane, workbenchPath: tools, ...(lane === "W2" ? { workbenchLaneExe: exe, workbenchLaneExes: [exe] } : {}) }, "the Arma Reforger game folder was not found");
  });
});

describe.skipIf(!win)("a stock exe that cannot be found proves no lane exe", { timeout: 60_000 }, () => {
  it.each(["direct", "hard link"])("a lane entry that is the stock file (%s) is refused with nothing done", async (how) => {
    let entry = stock;
    if (how === "hard link") {
      entry = join(dirIn("hard9"), "ExampleWorkbench.exe");
      linkSync(stock, entry);
    }
    vi.stubEnv("ENFUSION_GAME_PATH", gameDir);
    try {
      const config = configFor({ lane: "W2", workbenchPath: dirIn("no-tools"), workbenchLaneExe: entry, workbenchLaneExes: [entry] });
      const l = launcher(config);
      await refusedWithNothingDone(l, addon({ git: true }), config, /cannot be told: the stock Workbench exe was not found/);
      expect(l.startLock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

function twoLanes() {
  const mine = laneExe("ExampleWorkbench.exe");
  const theirs = laneExe("LaneW3Workbench.exe");
  const config = configFor({ lane: "W2", workbenchLaneExe: mine, workbenchLaneExes: [mine, theirs] });
  return { mine, theirs, config };
}

function stockLane() {
  const theirs = laneExe("LaneW3Workbench.exe");
  return { mine: stock, theirs, config: configFor({ workbenchLaneExes: [theirs] }) };
}

describe.skipIf(!win)("this lane's port already answers", { timeout: 60_000 }, () => {
  function running() {
    const { mine, config } = twoLanes();
    const a = addon();
    sys.listeners.set(config.workbenchPort, 700);
    sys.procs.set(700, { pid: 700, ppid: 1, cmd: `"${mine}" -gproj "${a.gproj}"`, exe: mine, created: 10 });
    sys.records.set(700, { port: config.workbenchPort, lane: config.lane });
    sys.rows = [row(700, mine, a.gproj)];
    return { config, a, l: launcher(config) };
  }

  it("the same project is the already-running success reply, with no start and no effect", async () => {
    const { a, l } = running();
    const r = await l.tools.wb_launch({ gprojPath: a.gproj });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Workbench Already Running**");
    expect([l.requests.length, sys.preflight, sys.sweeps, existsSync(join(a.dir, H))]).toEqual([0, 0, 0, false]);
  });

  it("a different project is refused naming the open one", async () => {
    const { a, l } = running();
    const r = await l.tools.wb_launch({ gprojPath: addon().gproj });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(a.gproj);
    expect(l.requests).toEqual([]);
  });

  it("a foreign listener of a Workbench is refused naming the answer", async () => {
    const { config, theirs } = twoLanes();
    sys.listeners.set(config.workbenchPort, 701);
    sys.procs.set(701, { pid: 701, ppid: 1, cmd: `"${theirs}"`, exe: theirs, created: 10 });
    sys.rows = [row(701, theirs)];
    await refusedWithNothingDone(launcher(config), addon(), config, /this lane's Workbench is foreign: port 5776 is held by PID 701/);
  });
});

describe.skipIf(!win)("only this lane's own Workbench makes it busy", { timeout: 60_000 }, () => {
  it("an own-exe process that does not listen is refused naming its PID", async () => {
    const { mine, config } = twoLanes();
    sys.rows = [row(800, mine, addon().gproj)];
    await refusedWithNothingDone(launcher(config), addon(), config, "Workbench is already running (PID 800)");
  });

  it.each([
    ["the stock exe", "ArmaReforgerWorkbenchSteamDiag.exe"],
    ["another lane's exe, in another case", "lanew3workbench.EXE"],
    ["this lane's exe", "ExampleWorkbench.exe"],
  ])("a process that cannot be opened and is named like %s refuses the launch", async (_n, name) => {
    const { config } = twoLanes();
    sys.rows = [{ pid: 801, name, created: 1 }];
    await refusedWithNothingDone(launcher(config), addon({ git: true }), config, "the image of PID 801 cannot be read");
  });

  it("a process that opened but gave no image refuses, whatever it is named", async () => {
    const config = configFor({ lane: "W2", workbenchLaneExe: laneExe() });
    config.workbenchLaneExes = [config.workbenchLaneExe!];
    const l = launcher(config);
    sys.rows = [{ pid: 803, name: "svchost.exe", created: 1, unread: true }];
    await expect(l.c.ensureRunning(current(addon()).gproj)).rejects.toThrow("PID 803 was opened but its image could not be read");
    expect(l.requests).toEqual([]);
  });

  it("only PID 0 and PID 4 are ignored when an opened process gives no image", async () => {
    const { config } = twoLanes();
    expect(RESERVED_PIDS).toEqual([0, 4]);
    for (const pid of [...Array(65).keys(), 803, 2 ** 31 - 1, 2 ** 32 - 1]) {
      sys.rows = [{ pid, name: "System", created: 1, unread: true }];
      if (pid === 0 || pid === 4) {
        await expect(workbenchRuns(config)).resolves.toEqual([]);
        expect(liveWriteRefusal(config, root)).toBeUndefined();
      } else {
        const reason = `PID ${pid} was opened but its image could not be read`;
        await expect(workbenchRuns(config)).rejects.toThrow(reason);
        expect(liveWriteRefusal(config, root)).toContain(reason);
      }
    }
  });

  it("refuses an unread row when the reader calls its filter without the listing", async () => {
    const { readImageRows } = await import("../../src/utils/workbench-proc.js");
    const { config } = twoLanes();
    sys.rows = [{ pid: 336, name: "vmmem", session: 0, unread: true, sameProcess: true }, { pid: process.pid, name: "node.exe", session: 1 }];
    vi.mocked(readImageRows).mockImplementationOnce(async (keep) =>
      (sys.rows as ProcRow[]).filter((row) => (keep as (row: ProcRow) => boolean)(row)));
    await expect(workbenchRuns(config)).rejects.toThrow("session 0, MCP session unknown");
  });

  for (const parent of [4, 0, 8, undefined]) {
    for (const session of [0, 1, undefined]) {
      it.each([true, undefined])(`unread row with parent ${parent}, session ${session}, same process %s`, async (sameProcess) => {
        const { config } = twoLanes();
        const l = launcher(config);
        sys.rows = [{ pid: 336, name: "", created: 1, unread: true, parent, session, sameProcess }, { pid: process.pid, name: "node.exe", session: 1 }];
        const run = l.c.ensureRunning(current(addon()).gproj);
        if (session === 0 && sameProcess === true) {
          expect(await run).toMatchObject({ outcome: "launched" });
        } else {
          const reason = `PID 336 was opened but its image could not be read, so it cannot be told whether it is a Workbench (name unknown, parent ${parent ?? "unknown"}, session ${session ?? "unknown"}, MCP session 1)`;
          await expect(run).rejects.toThrow(reason);
          expect(l.requests).toEqual([]);
          expect(liveWriteRefusal(config, root)).toContain(reason);
        }
      });
    }
  }

  it.each([["vmmem", 48056], ["Secure System", 4], ["Registry", 4], ["Memory Compression", 4], ["ArmaReforgerWorkbenchSteamDiag.exe", 4]])("rules out a proven session-0 process named %s", async (name, parent) => {
    const { config } = twoLanes();
    sys.rows = [{ pid: 336, name, created: 1, unread: true, parent, session: 0, sameProcess: true }, { pid: process.pid, name: "node.exe", session: 1 }];
    expect(liveWriteRefusal(config, root)).toBeUndefined();
    expect(await launcher(config).c.ensureRunning(current(addon()).gproj)).toMatchObject({ outcome: "launched" });
  });

  it.each([0, null, -1, 1.5, "1", 2 ** 53, undefined])("refuses when the MCP session is %s or its row is missing", async (session) => {
    const { parseRows } = await import("../../src/utils/workbench-proc.js");
    const { config } = twoLanes();
    const l = launcher(config);
    sys.rows = [{ pid: 336, name: "vmmem", created: 1, unread: true, parent: 48056, session: 0, sameProcess: true }];
    if (session !== undefined) sys.rows.push(...parseRows(JSON.stringify([{ ProcessId: process.pid, Name: "node.exe", SessionId: session }])));
    const reason = `name vmmem, parent 48056, session 0, MCP session ${session === 0 ? 0 : "unknown"}`;
    await expect(l.c.ensureRunning(current(addon()).gproj)).rejects.toThrow(reason);
    expect(l.requests).toEqual([]);
    expect(liveWriteRefusal(config, root)).toContain(reason);
  });

  it.each([[0, "System Idle Process"], [4, "System"]] as const)("launch ignores reserved PID %i before testing its name or image", async (pid, name) => {
    const { config, mine } = twoLanes();
    sys.rows = [
      { pid, name, created: 1, unread: true },
      { pid, name: "ArmaReforgerWorkbenchSteamDiag.exe", created: 1 },
      row(pid, mine),
    ];
    expect(await launcher(config).c.ensureRunning(current(addon()).gproj)).toMatchObject({ outcome: "launched" });
  });

  it.each(["svchost.exe", "System", "MsMpEng.exe", "Alias.exe"])("a process that cannot be opened and is named %s is no Workbench", async (name) => {
    const { config } = twoLanes();
    sys.rows = [{ pid: 804, name, created: 1 }];
    expect(await launcher(config).c.ensureRunning(current(addon()).gproj)).toMatchObject({ outcome: "launched" });
  });

  it("nothing starts while a read image cannot be identified, whatever the process is named", async () => {
    const { config } = twoLanes();
    sys.rows = [{ pid: 802, name: "Alias.exe", created: 1, exe: join(root, "gone", "Alias.exe") }];
    await refusedWithNothingDone(launcher(config), addon({ git: true }), config, "the image of PID 802 cannot be read");
  });

  it("nothing starts while another lane's configured exe cannot be resolved", async () => {
    const mine = laneExe("ExampleWorkbench.exe");
    const behind = dirIn("alias");
    const theirs = join(behind, "link", "LaneW3Workbench.exe");
    const real = laneExe("LaneW3Workbench.exe");
    symlinkSync(join(real, ".."), join(behind, "link"), "junction");
    const config = configFor({ lane: "W2", workbenchLaneExe: mine, workbenchLaneExes: [mine, theirs] });
    sys.rows = [row(900, real, addon().gproj)];
    rmSync(join(behind, "link"));
    await refusedWithNothingDone(launcher(config), addon(), config, `the configured Workbench exe ${theirs} cannot be resolved`);
  });

  it.each(["running and answering its own port", "still loading"])("another lane's Workbench, %s, does not veto", async (state) => {
    const { theirs, config } = twoLanes();
    const other = addon();
    sys.rows = [row(900, theirs, other.gproj)];
    if (state !== "still loading") {
      sys.listeners.set(5777, 900);
      sys.procs.set(900, { pid: 900, ppid: 1, cmd: `"${theirs}"`, exe: theirs, created: 1_000 });
      sys.records.set(900, { port: 5777, lane: config.lane });
    }
    const l = launcher(config);
    const before = manifest(other.dir);
    const r = await l.c.ensureRunning(current(addon()).gproj);
    expect(r).toMatchObject({ outcome: "launched" });
    expect(r.note).toContain("Waited 2.0 s with the start lock before starting Workbench.");
    expect(l.requests.length).toBe(1);
    expect(manifest(other.dir)).toEqual(before);
  });

  it("another lane's owned answer on its own port never makes this lane Ready", async () => {
    const { theirs, config } = twoLanes();
    sys.listeners.set(5777, 900);
    sys.procs.set(900, { pid: 900, ppid: 1, cmd: `"${theirs}"`, exe: theirs, created: 1_000 });
    sys.records.set(900, { port: 5777, lane: config.lane });
    sys.rows = [row(900, theirs, addon().gproj)];
    const l = launcher(config, { onSpawn: () => sys.listeners.delete(config.workbenchPort) });
    vi.useFakeTimers();
    try {
      const done = l.tools.wb_launch({ gprojPath: current(addon()).gproj, waitSeconds: 10 });
      await vi.advanceTimersByTimeAsync(30_000);
      const r = await done;
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("did not connect");
      expect(r.content[0].text).not.toContain("Workbench Ready");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.skipIf(!win)("the start gap on a fake clock", { timeout: 60_000 }, () => {
  const launchBeside = async (createdAfterAcquisition: number | undefined) => {
    const { theirs, config } = twoLanes();
    const l = launcher(config);
    if (createdAfterAcquisition !== undefined) sys.rows = [row(901, theirs, addon().gproj, l.clock.now + createdAfterAcquisition)];
    const acquired = l.clock.now;
    const r = await l.c.ensureRunning(current(addon()).gproj);
    return { r, waited: l.spawnedAt[0] - acquired };
  };

  it.each([
    ["no other Workbench", undefined, 2_000, false],
    ["one started 1500 ms before the lock", -1_500, 2_000, false],
    ["one started 1000 ms after the lock was taken", 1_000, 3_000, true],
    ["one started long ago", -90_000, 2_000, false],
  ])("%s", async (_n, created, expected, named) => {
    const { r, waited } = await launchBeside(created);
    expect(waited).toBeGreaterThanOrEqual(expected);
    expect(r.note).toContain(`Waited ${(expected / 1000).toFixed(1)} s with the start lock before starting Workbench`);
    expect(r.note!.includes("Workbench PID 901 had started less than 2 s earlier")).toBe(named);
  });

  it("a start that lands between the wait and the start extends the wait", async () => {
    const { theirs, config } = twoLanes();
    const l = launcher(config);
    const gproj = current(addon()).gproj;
    let landed = 0;
    sys.onPreflight = () => {
      landed = l.clock.now + 500;
      sys.rows = [row(902, theirs, addon().gproj, landed)];
    };
    const r = await l.c.ensureRunning(gproj);
    expect(l.spawnedAt[0]).toBeGreaterThanOrEqual(landed + 2_000);
    expect(r.note).toContain("Workbench PID 902 had started less than 2 s earlier");
  });
});

describe.skipIf(!win)("what changes during the wait and the preflight", { timeout: 60_000 }, () => {
  function during(l: ReturnType<typeof launcher>, change: () => void) {
    const sleep = l.c.launchClock.sleep;
    let done = false;
    l.c.launchClock.sleep = async (ms: number) => {
      if (!done) {
        done = true;
        change();
      }
      await sleep(ms);
    };
  }

  it("a process list that cannot be read after the lock refuses with nothing done", async () => {
    const { config } = stockLane();
    const l = launcher(config);
    const real = l.startLock.getMockImplementation()!;
    l.startLock.mockImplementation(async () => {
      sys.rows = [new Error("no list")];
      return real();
    });
    await refusedWithNothingDone(l, addon(), config, "the process list could not be read");
    expect(l.lock.close).toHaveBeenCalled();
  });

  it("a Workbench of this lane appearing during the wait refuses with nothing done", async () => {
    const { mine, config } = stockLane();
    const l = launcher(config);
    during(l, () => (sys.rows = [row(803, mine, addon().gproj)]));
    await refusedWithNothingDone(l, addon(), config, "Workbench is already running (PID 803)");
  });

  it.each(["a Workbench of this lane", "a listener on this port"])("%s appearing during the preflight is refused before the start, naming what was done", async (what) => {
    const { mine, config } = stockLane();
    const a = addon({ git: true });
    sys.preflightNotes = ["Ended CrashReporter PID 600, left by Workbench PID 500; crash logs were copied to X."];
    sys.onPreflight = () => {
      if (what === "a listener on this port") sys.listeners.set(config.workbenchPort, 999);
      else sys.rows = [row(804, mine, addon().gproj)];
    };
    const l = launcher(config);
    const msg = await l.c.ensureRunning(a.gproj).then(() => "", (e: Error) => e.message);
    expect(msg).toContain(what === "a listener on this port" ? "this lane's Workbench is foreign" : "Workbench is already running (PID 804)");
    expect(msg).toContain("Done before this refusal: Ended CrashReporter PID 600");
    expect(msg).toContain("No Workbench was started.");
    const wrote = what !== "a listener on this port";
    expect(msg.includes("the git exclude was written; handler scripts were written to")).toBe(wrote);
    expect(msg.includes("the crash log sweep ran")).toBe(wrote);
    expect([existsSync(join(a.dir, H)), sys.sweeps, l.requests.length]).toEqual([wrote, wrote ? 1 : 0, 0]);
  });

  it("a Workbench of this lane appearing during an extended wait before the start is refused", async () => {
    const { mine, theirs, config } = stockLane();
    const l = launcher(config);
    const other = addon().gproj;
    sys.onPreflight = () => (sys.rows = [row(805, theirs, other, l.clock.now + 500)]);
    let waits = 0;
    const sleep = l.c.launchClock.sleep;
    l.c.launchClock.sleep = async (ms: number) => {
      if (++waits === 2) sys.rows = [row(806, mine, addon().gproj)];
      await sleep(ms);
    };
    await expect(l.c.ensureRunning(addon().gproj)).rejects.toThrow(/PID 806[\s\S]*Done before this refusal: handler scripts were written/);
    expect(l.requests).toEqual([]);
  });

  it("a process list that cannot be read right before the start refuses, naming what was done", async () => {
    const { config } = stockLane();
    const l = launcher(config);
    const a = addon();
    const runs = l.c.runs;
    l.c.runs = async () => (sys.sweeps ? Promise.reject(new Error("gone")) : runs());
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow(/process list could not be read[\s\S]*handler scripts were written to[\s\S]*the crash log sweep ran\. No Workbench was started\./);
    expect(l.requests).toEqual([]);
  });

  it("a start lock lost before the start refuses", async () => {
    const { config } = stockLane();
    const l = launcher(config);
    l.lock.alive.mockReturnValue(false);
    await expect(l.c.ensureRunning(addon().gproj)).rejects.toThrow(/the start lock was lost[\s\S]*No Workbench was started/);
    expect(l.requests).toEqual([]);
  });
});

describe.skipIf(!win)("the addon folder is not shared with another Workbench", { timeout: 60_000 }, () => {
  const refuses = async (setup: (a: { dir: string; gproj: string }, theirs: string) => void, text: string | RegExp, other = addon()) => {
    const { theirs, config } = twoLanes();
    const a = addon({ git: true });
    setup(a, theirs);
    const l = launcher(config);
    const before = manifest(other.dir);
    await refusedWithNothingDone(l, a, config, text);
    expect(manifest(other.dir)).toEqual(before);
  };

  it("the same .gproj", async () => {
    await refuses((a, theirs) => (sys.rows = [row(910, theirs, a.gproj)]), /PID 910 has a project open in this addon folder/);
  });

  it("the same .gproj through a junction", async () => {
    await refuses((a, theirs) => {
      const link = join(root, `addon-link${seq++}`);
      symlinkSync(a.dir, link, "junction");
      sys.rows = [row(911, theirs, join(link, "addon.gproj"))];
    }, /PID 911 has a project open/);
  });

  it("another .gproj in the same folder", async () => {
    await refuses((a, theirs) => (sys.rows = [row(912, theirs, addon({ dir: a.dir, name: "second.gproj" }).gproj)]), /PID 912 has a project open/);
  });

  it.each([["no -gproj", undefined], ["a relative -gproj", "addon.gproj"]])("another Workbench whose project cannot be read (%s)", async (_n, gproj) => {
    await refuses((_a, theirs) => (sys.rows = [row(913, theirs, gproj)]), /the project of Workbench PID 913 cannot be read/);
  });

  it("such a Workbench appearing during the preflight is refused before any write, and the preflight's effects are named", async () => {
    const { theirs, config } = stockLane();
    const a = addon({ git: true });
    sys.preflightNotes = ["Ended CrashReporter PID 600, left by Workbench PID 500; crash logs were copied to X."];
    sys.onPreflight = () => (sys.rows = [row(914, theirs, a.gproj)]);
    const before = manifest(a.dir);
    const l = launcher(config);
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow(/PID 914 has a project open[\s\S]*Done before this refusal: Ended CrashReporter PID 600/);
    expect([manifest(a.dir), sys.sweeps, l.requests.length]).toEqual([before, 0, 0]);
  });

  it.each(["Scripts", "WorkbenchGame", "EnfusionMCP"])("%s under the addon is a junction into another addon: nothing is written", async (component) => {
    const { config } = stockLane();
    const a = addon({ git: true });
    const other = addon();
    const parts = ["Scripts", "WorkbenchGame", "EnfusionMCP"];
    const depth = parts.indexOf(component) + 1;
    mkdirSync(join(other.dir, ...parts.slice(0, depth)), { recursive: true });
    if (depth > 1) mkdirSync(join(a.dir, ...parts.slice(0, depth - 1)), { recursive: true });
    symlinkSync(join(other.dir, ...parts.slice(0, depth)), join(a.dir, ...parts.slice(0, depth)), "junction");
    const before = [manifest(other.dir), readFileSync(join(a.dir, ".git", "info", "exclude"), "utf-8")];
    const l = launcher(config);
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow(`${component} is a junction or link`);
    expect([manifest(other.dir), readFileSync(join(a.dir, ".git", "info", "exclude"), "utf-8")]).toEqual(before);
    expect([l.requests.length, sys.preflight, sys.sweeps]).toEqual([0, 0, 0]);
  });

  it("an existing handler file with a second hard link: neither file changes", async () => {
    const { config } = stockLane();
    const a = addon();
    const other = addon();
    mkdirSync(join(a.dir, H), { recursive: true });
    writeFileSync(join(other.dir, "theirs.c"), "theirs");
    linkSync(join(other.dir, "theirs.c"), join(a.dir, H, "EMCP_WB_Ping.c"));
    const before = [manifest(other.dir), manifest(a.dir)];
    const l = launcher(config);
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow("is a link or has a second hard link");
    expect([manifest(other.dir), manifest(a.dir)]).toEqual(before);
    expect(l.requests).toEqual([]);
  });

  it("a handler file spelled in another case with a second hard link: refused before any write, the other file unchanged", async () => {
    const { config } = stockLane();
    const a = addon();
    const other = addon();
    mkdirSync(join(a.dir, H), { recursive: true });
    writeFileSync(join(other.dir, "theirs.c"), "theirs");
    linkSync(join(other.dir, "theirs.c"), join(a.dir, H, "emcp_WB_Ping.c"));
    const before = [manifest(other.dir), manifest(a.dir)];
    const l = launcher(config);
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow("is a link or has a second hard link");
    expect([manifest(other.dir), manifest(a.dir)]).toEqual(before);
    expect(l.requests).toEqual([]);
  });

  it.skipIf(spawnSync("git", ["--version"]).status !== 0)("a git exclude hard-linked to another repo's, with an update needed: refused before any write", async () => {
    const { config } = stockLane();
    const a = addon({ git: true });
    const other = addon({ git: true });
    const exclude = join(other.dir, ".git", "info", "exclude");
    writeFileSync(exclude, "# theirs\n");
    rmSync(join(a.dir, ".git", "info", "exclude"), { force: true });
    mkdirSync(join(a.dir, ".git", "info"), { recursive: true });
    linkSync(exclude, join(a.dir, ".git", "info", "exclude"));
    const before = [readFileSync(exclude, "utf-8"), manifest(other.dir)];
    const l = launcher(config);
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow("has a second hard link");
    expect([readFileSync(exclude, "utf-8"), manifest(other.dir), existsSync(join(a.dir, H)), l.requests.length]).toEqual([...before, false, 0]);
  });

  it.skipIf(spawnSync("git", ["--version"]).status !== 0)(".git/info that is a junction into another repo, with an exclude update needed: zero writes", async () => {
    const { config } = stockLane();
    const a = addon({ git: true });
    const other = addon({ git: true });
    rmSync(join(a.dir, ".git", "info"), { recursive: true, force: true });
    symlinkSync(join(other.dir, ".git", "info"), join(a.dir, ".git", "info"), "junction");
    const exclude = () => readFileSync(join(other.dir, ".git", "info", "exclude"), "utf-8");
    const before = [exclude(), manifest(other.dir)];
    const l = launcher(config);
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow("is a junction or link");
    expect([exclude(), manifest(other.dir), existsSync(join(a.dir, H)), l.requests.length]).toEqual([...before, false, 0]);
  });

  const standaloneOf = (config: Config) => join(config.projectPath, "EnfusionMCP");
  function leftover(config: Config) {
    const dir = standaloneOf(config);
    mkdirSync(join(dir, H), { recursive: true });
    writeFileSync(join(dir, H, "EMCP_WB_Ping.c"), "// edited by the user\n");
    writeFileSync(join(dir, "EnfusionMCP.gproj"), 'GameProject {\n ID "EnfusionMCP"\n GUID "1111111111111111"\n}\n');
    writeFileSync(join(dir, "keep.txt"), "mine");
    return dir;
  }
  const touched = (dir: string) => sys.removed.filter((p) => p.toLowerCase().startsWith(dir.toLowerCase()) && !p.includes(".emcp-tmp-"));

  it.each(["alone", "beside another Workbench"])("a leftover standalone folder is never deleted (%s): every file survives and the reply says so", async (when) => {
    const { theirs, config } = stockLane();
    const dir = leftover(config);
    if (when !== "alone") sys.rows = [row(915, theirs, addon().gproj)];
    const before = manifest(dir);
    sys.removed = [];
    const r = await launcher(config).c.ensureRunning(addon().gproj);
    expect(r.note).toContain(`A leftover standalone addon is at ${dir}; it was not deleted.`);
    expect(manifest(dir)).toEqual(before);
    expect(touched(dir)).toEqual([]);
  });

  it("the note is there also when a later step refuses, with nothing deleted", async () => {
    const { config } = stockLane();
    const dir = leftover(config);
    const before = manifest(dir);
    sys.removed = [];
    const l = launcher(config);
    l.lock.alive.mockReturnValue(false);
    const msg = await l.c.ensureRunning(addon().gproj).then(() => "", (e: Error) => e.message);
    expect(msg).toContain("the start lock was lost");
    expect(msg).toContain(`A leftover standalone addon is at ${dir}; it was not deleted.`);
    expect(manifest(dir)).toEqual(before);
    expect(touched(dir)).toEqual([]);
  });

  it.each(["by its path", "through a junction"])("the requested project is the standalone folder (%s): no note, no delete", async (how) => {
    const { config } = stockLane();
    const standalone = standaloneOf(config);
    mkdirSync(standalone, { recursive: true });
    let gproj = addon({ dir: standalone, name: "Mine.gproj" }).gproj;
    writeFileSync(join(standalone, "keep.txt"), "mine");
    cpSync(fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url)), join(standalone, H), { recursive: true });
    if (how === "through a junction") {
      const link = join(root, `own${seq++}`);
      symlinkSync(standalone, link, "junction");
      gproj = join(link, "Mine.gproj");
    }
    sys.removed = [];
    const r = await launcher(config).c.ensureRunning(gproj);
    expect(r.note).not.toContain("leftover standalone");
    expect([readFileSync(join(standalone, "keep.txt"), "utf-8"), existsSync(join(standalone, "Mine.gproj"))]).toEqual(["mine", true]);
    expect(touched(standalone)).toEqual([]);
  });

  it("no project while another Workbench runs refuses the standalone fallback", async () => {
    const { theirs, config } = stockLane();
    sys.rows = [row(916, theirs, addon().gproj)];
    const l = launcher(config);
    await expect(l.c.ensureRunning()).rejects.toThrow("the standalone handler addon is not used while another Workbench runs (PID 916)");
    expect([existsSync(join(config.projectPath, "EnfusionMCP")), l.requests.length]).toEqual([false, 0]);
  });
});

describe.skipIf(!win)("the reply comes from the outcome", { timeout: 60_000 }, () => {
  it("a Workbench created within 2 s of this one is warned about", async () => {
    const { theirs, config } = twoLanes();
    const gproj = current(addon()).gproj;
    const other = addon().gproj;
    const l = launcher(config, { onSpawn: () => (sys.rows = [row(920, theirs, other, Date.now())]) });
    const r = await l.tools.wb_launch({ gprojPath: gproj });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Warning:** Workbench PID 920 was created within 2 s of this one");
  });

  it("no creation time: Not ready, an error, the PID named and its exit unconfirmed", async () => {
    const { config } = twoLanes();
    const l = launcher(config, { report: { kind: "spawned", pid: 4321 } });
    vi.useFakeTimers();
    try {
      const done = l.tools.wb_launch({ gprojPath: current(addon()).gproj, waitSeconds: 10 });
      await vi.advanceTimersByTimeAsync(30_000);
      const r = await done;
      expect(r.isError).toBe(true);
      expect(r.content[0].text.startsWith("**Not ready**")).toBe(true);
      expect(r.content[0].text).toContain("Ownership of Workbench PID 4321 could not be recorded (its creation time could not be read)");
      expect(existsSync(pidInstanceFile(WORKBENCH_INSTANCES, 4321))).toBe(false);
      expect(r.content[0].text).toContain("exit is not confirmed; no close was requested");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a record that cannot be written: Not ready, an error", async () => {
    const { config } = twoLanes();
    mkdirSync(pidInstanceFile(WORKBENCH_INSTANCES, 4322), { recursive: true });
    const l = launcher(config, { report: { kind: "spawned", pid: 4322, created: Date.now() + 60_000 } });
    vi.useFakeTimers();
    try {
      const done = l.tools.wb_launch({ gprojPath: current(addon()).gproj, waitSeconds: 10 });
      await vi.advanceTimersByTimeAsync(60_000);
      const r = await done;
      expect(r.isError).toBe(true);
      expect(r.content[0].text.startsWith("**Not ready**")).toBe(true);
      expect(r.content[0].text).toContain("Ownership of Workbench PID 4322 could not be recorded");
    } finally {
      vi.useRealTimers();
      rmSync(pidInstanceFile(WORKBENCH_INSTANCES, 4322), { recursive: true, force: true });
    }
  });

  it("the port taken by another PID: Not ready, an error, naming both", async () => {
    const { config } = twoLanes();
    const l = launcher(config, { pid: 4323, onSpawn: () => sys.listeners.set(config.workbenchPort, 999) });
    const r = await l.tools.wb_launch({ gprojPath: current(addon()).gproj });
    expect(r.isError).toBe(true);
    expect(r.content[0].text.startsWith("**Not ready**")).toBe(true);
    expect(r.content[0].text).toMatch(/PID 4323[\s\S]*port 5776 is held by PID 999[\s\S]*PID 4323 is left running/);
  });

  it("a final status that cannot be read: Not ready, an error", async () => {
    const { config } = twoLanes();
    const l = launcher(config);
    const lane = l.c.laneState;
    l.c.laneState = async () => (l.requests.length ? Promise.reject(new Error("no read")) : lane());
    vi.useFakeTimers();
    try {
      const done = l.tools.wb_launch({ gprojPath: current(addon()).gproj, waitSeconds: 10 });
      await vi.advanceTimersByTimeAsync(30_000);
      const r = await done;
      expect(r.isError).toBe(true);
      expect(r.content[0].text.startsWith("**Not ready**")).toBe(true);
      expect(r.content[0].text).toContain(`The final status of Workbench PID ${l.pid} could not be read (no read). It was left running.`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a holder that does not say what it did: spawn-unknown, no record, one request", async () => {
    const { config } = twoLanes();
    const l = launcher(config, { report: { kind: "unknown" } });
    const before = records();
    const r = await l.tools.wb_launch({ gprojPath: current(addon()).gproj });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^\*\*Not ready: spawn outcome unknown\*\*[\s\S]*a Workbench may have started/);
    expect(r.content[0].text).not.toContain("No Workbench was started");
    expect([records(), l.requests.length]).toEqual([before, 1]);
  });

  it("an owned run that answers is already running, never launched; one that does not answer is refused with its PID", async () => {
    const { mine, config } = twoLanes();
    const a = addon();
    sys.listeners.set(config.workbenchPort, 700);
    sys.procs.set(700, { pid: 700, ppid: 1, cmd: `"${mine}" -gproj "${a.gproj}"`, exe: mine, created: 10 });
    sys.records.set(700, { port: config.workbenchPort, lane: config.lane });
    sys.rows = [row(700, mine, a.gproj)];
    const l = launcher(config);
    const r = await l.tools.wb_launch({ gprojPath: a.gproj });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Workbench Already Running**");
    expect(r.content[0].text).not.toContain("launched,");
    l.c.pingRun = async () => Promise.reject(Object.assign(new Error("PID 900 serves this connection"), { notBound: true }));
    const silent = await l.tools.wb_launch({ gprojPath: a.gproj });
    expect(silent.isError).toBe(true);
    expect(silent.content[0].text).toContain("Workbench is already running (PID 700) but its NET API does not answer");
    expect(l.requests).toEqual([]);
  });

  it("a second call for another project never gets the first call's launch as its own", async () => {
    const { config } = twoLanes();
    const l = launcher(config);
    const first = l.tools.wb_launch({ gprojPath: current(addon()).gproj });
    const second = l.tools.wb_launch({ gprojPath: current(addon()).gproj });
    const [a, b] = await Promise.all([first, second]);
    expect(a.content[0].text).toContain("**Workbench Ready**: launched");
    expect(b.isError).toBe(true);
    expect(b.content[0].text).not.toContain("Workbench Ready");
    expect(b.content[0].text).toContain("You asked for");
    expect(l.requests.length).toBe(1);
  });
});

describe.skipIf(!win)("the watcher of a started Workbench", { timeout: 60_000 }, () => {
  it("gets the spawned run's PID, exact creation time and exe, not the clock before the start", async () => {
    const created = Date.now() + 60_123;
    const l = launcher(configFor(), { pid: 4555, report: { kind: "spawned", pid: 4555, created } });
    sys.listeners.clear();
    l.lock.spawn = async () => {
      sys.procs.set(4555, { pid: 4555, ppid: 1, cmd: "", exe: stock, created });
      sys.listeners.set(PORTS.W1, 4555);
      return { kind: "spawned", pid: 4555, created };
    };
    await l.c.ensureRunning(addon().gproj);
    expect(sys.watchers).toHaveLength(1);
    const [args] = sys.watchers;
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect([value("--pid"), value("--start-time"), value("--exe")]).toEqual(["4555", String(created), stock]);
    const run = vi.fn(async (_o: unknown) => 0);
    await main(args.slice(1), run as never);
    expect(run.mock.calls[0][0]).toMatchObject({ pid: 4555, startTime: created, exe: stock });
  });

  it.each<[string, boolean]>([["the holder names it", true], ["the holder names none", false]])(
    "the exe alias A, then B, then A again during the launch: the record and the watcher name A, the file that was run (%s)",
    async (_n, named) => {
      const [a, b] = [laneExe("A.exe"), laneExe("B.exe")];
      const created = Date.now() + 60_000;
      const pid = named ? 4561 : 4562;
      const l = launcher(configFor(), { pid });
      l.lock.spawn = async () => {
        sys.procs.set(pid, { pid, ppid: 1, cmd: "", exe: a, created });
        l.c.laneState = async () => ({ answer: "owned", pid, created, exe: a, cmd: "" });
        return { kind: "spawned", pid, created, ...(named ? { image: a } : {}) };
      };
      const reads = [a, b, a];
      let n = 0;
      l.c.ownExe = () => {
        const image = reads[Math.min(n++, reads.length - 1)];
        return { exe: stock, id: image === a ? "a" : "b", image };
      };
      await l.c.ensureRunning(addon().gproj);
      expect(n).toBeGreaterThanOrEqual(3);
      expect(readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid))!.exe).toBe(a);
      const [args] = sys.watchers;
      expect(args[args.indexOf("--exe") + 1]).toBe(a);
    }
  );

  it("is not started when Windows gave no creation time, and the reply says so", async () => {
    const l = launcher(configFor(), { report: { kind: "spawned", pid: 4556 } });
    vi.useFakeTimers();
    try {
      const done = l.tools.wb_launch({ gprojPath: addon().gproj, waitSeconds: 10 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await done).content[0].text).toContain("No watcher is started: the creation time of Workbench PID 4556 could not be verified.");
    } finally {
      vi.useRealTimers();
    }
    expect(sys.watchers).toEqual([]);
  });
});

describe("one launch record shape", () => {
  it.skipIf(process.platform !== "win32")("wb_launch writes its lane with the run, and none with no lane", async () => {
    for (const lane of [undefined, "W1"]) {
      const l = launcher(configFor({ lane }));
      sys.listeners.clear();
      sys.procs.clear();
      if (!win) {
        l.c.ownExe = () => ({ exe: stock, id: fileId(stock)! });
        l.c.runs = async () => [];
        l.c.laneState = async () => {
          const pid = sys.listeners.get(l.c.port);
          if (pid === undefined) return nobody;
          const proc = sys.procs.get(pid)!;
          const record = records_.read(pid);
          return record?.created === proc.created && record.port === l.c.port && proc.exe
            ? { answer: "owned", pid, created: proc.created, exe: proc.exe, cmd: proc.cmd }
            : { answer: "foreign", pid, reason: "no matching launch record" };
        };
      }
      await l.c.ensureRunning(addon().gproj);
      const written = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, l.pid))!;
      expect([written.pid, written.lane, "lane" in written]).toEqual([l.pid, lane, lane !== undefined]);
    }
  });

  it("an unknown optional field changes nothing, and no optional evidence field is needed", () => {
    const dir = dirIn("records");
    const base: Instance = { kind: "workbench", name: "a", pid: 50, ownerPid: process.pid, ownerStartedAt: 1, ownerCreated: 3, startedAt: 5, exe: "C:\\w.exe", port: 5776, created: 9 };
    const proc = { pid: 50, ppid: 0, cmd: "", created: 9 };
    const owner = { pid: process.pid, created: 3 };
    for (const record of [base, { ...base, laterEvidence: { any: 1 } } as Instance, { ...base, gproj: undefined, profileDir: undefined }]) {
      writeInstance(pidInstanceFile(dir, 50), record);
      expect(workbenchIdentity(50, dir, proc, owner)).toMatchObject({ owned: true });
    }
    expect(Object.keys(readInstance(pidInstanceFile(dir, 50))!)).not.toContain("version");
  });
});

describe.skipIf(!win)("destination checks at every step", { timeout: 60_000 }, () => {
  const duringWait = (l: ReturnType<typeof launcher>, change: () => void) => {
    const sleep = l.c.launchClock.sleep;
    let done = false;
    l.c.launchClock.sleep = async (ms: number) => {
      if (!done) change();
      done = true;
      await sleep(ms);
    };
  };
  const junctionInto = (a: { dir: string }, other: { dir: string }) => {
    mkdirSync(join(other.dir, "Scripts"), { recursive: true });
    symlinkSync(join(other.dir, "Scripts"), join(a.dir, "Scripts"), "junction");
  };

  it("a junction that appears during the wait is refused before the preflight", async () => {
    const { config } = stockLane();
    const a = addon();
    const other = addon();
    const l = launcher(config);
    duringWait(l, () => junctionInto(a, other));
    const before = manifest(other.dir);
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow("Scripts is a junction or link");
    expect([sys.preflight, sys.sweeps, l.requests.length, manifest(other.dir)]).toEqual([0, 0, 0, before]);
  });

  it("a junction that appears during the preflight is refused before the first write", async () => {
    const { config } = stockLane();
    const a = addon();
    const other = addon();
    sys.onPreflight = () => junctionInto(a, other);
    const l = launcher(config);
    const before = manifest(other.dir);
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow("Scripts is a junction or link");
    expect([sys.sweeps, l.requests.length, manifest(other.dir)]).toEqual([0, 0, before]);
  });
});

describe.skipIf(!win)("the fixed gap is timed on a clock that only moves forward", { timeout: 60_000 }, () => {
  it.each([["jumps ahead", 60_000], ["jumps back", -60_000]])("the wall clock %s during the wait: the start is still 2000 ms after the lock", async (_n, jump) => {
    const { config } = twoLanes();
    const l = launcher(config);
    let mono = 5_000;
    let wall = 1_000_000;
    let spawnedAt = 0;
    l.c.launchClock = { now: () => wall, mono: () => mono, sleep: async (ms: number) => void ((mono += Math.min(ms, 500)), (wall += jump)) };
    const spawn = l.lock.spawn;
    l.lock.spawn = async (r) => ((spawnedAt = mono), spawn(r));
    await l.c.ensureRunning(current(addon()).gproj);
    expect(spawnedAt - 5_000).toBeGreaterThanOrEqual(2_000);
    expect(spawnedAt - 5_000).toBeLessThan(6_000);
  });
});

describe.skipIf(!win || spawnSync("git", ["--version"]).status !== 0)("a .git pointer file", { timeout: 90_000 }, () => {
  const excludeOf = (dir: string) => readFileSync(join(dir, ".git", "info", "exclude"), "utf-8");

  it("into another addon's repo is refused, with that repo's exclude unchanged", async () => {
    const { config } = stockLane();
    const other = addon({ git: true });
    const a = addon();
    writeFileSync(join(a.dir, ".git"), `gitdir: ${join(other.dir, ".git")}\n`);
    const before = [excludeOf(other.dir), manifest(other.dir)];
    const l = launcher(config);
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow("does not point back to it");
    expect([excludeOf(other.dir), manifest(other.dir), existsSync(join(a.dir, H)), l.requests.length]).toEqual([...before, false, 0]);
  });

  function worktrees() {
    const main = addon({ git: true });
    g(main.dir, "add", "-A");
    g(main.dir, "commit", "-qm", "base");
    const [one, two] = [join(root, `wt${seq++}`), join(root, `wt${seq++}`)];
    for (const w of [one, two]) g(main.dir, "worktree", "add", "-q", "--detach", w);
    return { main, a: { dir: one, gproj: join(one, "addon.gproj") }, b: { dir: two, gproj: join(two, "addon.gproj") } };
  }

  it("of a linked worktree is this addon's own: the common exclude gets the line", async () => {
    const { config } = stockLane();
    const w = worktrees();
    await launcher(config).c.ensureRunning(w.a.gproj);
    expect(excludeOf(w.main.dir)).toContain("Scripts/WorkbenchGame/EnfusionMCP/");
  });

  it("two worktrees sharing the exclude, the other open: refused while the line is missing, not written once it is there", async () => {
    const { theirs, config } = stockLane();
    const w = worktrees();
    sys.rows = [row(930, theirs, w.b.gproj, 10)];
    const before = excludeOf(w.main.dir);
    const l = launcher(config);
    await expect(l.c.ensureRunning(w.a.gproj)).rejects.toThrow("is also the exclude of the addon Workbench PID 930 has open");
    expect([excludeOf(w.main.dir), existsSync(join(w.a.dir, H)), l.requests.length]).toEqual([before, false, 0]);
    writeFileSync(join(w.main.dir, ".git", "info", "exclude"), `${before}Scripts/WorkbenchGame/EnfusionMCP/\n`);
    const with_ = excludeOf(w.main.dir);
    expect(await launcher(config).c.ensureRunning(w.a.gproj)).toMatchObject({ outcome: "launched" });
    expect(excludeOf(w.main.dir)).toBe(with_);
  });
});

describe.skipIf(!win)("an addon another Workbench loaded as a dependency", { timeout: 60_000 }, () => {
  it("is not launched on or written: refused with zero writes", async () => {
    const { theirs, config } = stockLane();
    const a = addon({ git: true });
    const b = addon({ git: true });
    const guid = /GUID "([^"]+)"/.exec(readFileSync(a.gproj, "utf-8"))![1];
    writeFileSync(b.gproj, `GameProject {\n ID "B"\n GUID "9999999999999999"\n Dependencies {\n  "${guid}"\n }\n}\n`);
    const addons = dirIn("loaded");
    renameSync(a.dir, join(addons, "A"));
    const moved = { dir: join(addons, "A"), gproj: join(addons, "A", "addon.gproj") };
    sys.rows = [{ ...row(900, theirs, b.gproj), cmd: `"${theirs}" -gproj "${b.gproj}" -addonsDir "${addons}"` }];
    const l = launcher(config);
    await refusedWithNothingDone(l, moved, config, "Workbench PID 900 loaded this addon as a dependency");
  });
});

describe.skipIf(!win)("what the port answers decides the launch", { timeout: 60_000 }, () => {
  it.each(["foreign", "ambiguous"])("a %s port: Launch Failed naming it, an error, never ready, running or owned, nothing done", async (what) => {
    const { mine, config } = twoLanes();
    sys.listeners.set(config.workbenchPort, 701);
    const l = launcher(config);
    if (what === "ambiguous") {
      const two = JSON.stringify([701, 702].map((OwningProcess) => ({ LocalPort: config.workbenchPort, OwningProcess })));
      l.c.laneState = async () => ({ answer: "ambiguous", reason: "several processes listen on port 5776", pids: [701, 702] });
      l.c.preflightProbe = { ...l.c.preflightProbe, listeners: async () => two };
    } else sys.procs.set(701, { pid: 701, ppid: 1, cmd: `"C:\\node.exe"`, exe: mine, created: 10 });
    const r = await l.tools.wb_launch({ gprojPath: addon().gproj });
    const text = r.content[0].text;
    expect(r.isError).toBe(true);
    expect(text.startsWith("**Launch Failed**")).toBe(true);
    expect(text).toContain(`this lane's Workbench is ${what}`);
    expect(text).not.toMatch(/Workbench Ready|Already Running|owned \(/);
    expect([l.requests.length, sys.preflight, sys.sweeps]).toEqual([0, 0, 0]);
  });

  function leftover(exe?: string, witnessed = true) {
    const { mine, theirs, config } = twoLanes();
    const l = launcher(config);
    const dead = 640 + seq++;
    sys.listeners.set(config.workbenchPort, 600);
    sys.procs.set(600, { pid: 600, ppid: dead, cmd: "CrashReporter.exe", exe: "C:\\CrashReporter.exe", created: 20 });
    l.c.preflightProbe = {
      ...l.c.preflightProbe,
      processes: async () => (sys.listeners.has(config.workbenchPort) ? [{ pid: 600, ppid: dead, name: "CrashReporter.exe", created: 2_000 }] : []),
      alive: (pid) => pid === 600,
      record: () => ({ kind: "workbench", pid: dead, port: config.workbenchPort, created: 1_500, exe: exe === "theirs" ? theirs : mine }) as never,
      witnessed: () => witnessed,
    };
    sys.onPreflight = () => sys.listeners.delete(config.workbenchPort);
    return { l, config };
  }

  it("a CrashReporter left by this lane's dead Workbench goes to the preflight and the launch proceeds", async () => {
    const { l } = leftover();
    expect(await l.c.ensureRunning(current(addon()).gproj)).toMatchObject({ outcome: "launched" });
    expect(sys.preflight).toBe(1);
  });

  it("one no watcher saw does not account for the port: refused, naming it, with no preflight", async () => {
    const { l } = leftover(undefined, false);
    await expect(l.c.ensureRunning(addon().gproj)).rejects.toThrow(/this lane's Workbench is foreign: port \d+ is held by PID 600/);
    expect([sys.preflight, l.requests.length]).toEqual([0, 0]);
  });

  it("one left by a Workbench of another exe is refused untouched", async () => {
    const { l } = leftover("theirs");
    await expect(l.c.ensureRunning(addon().gproj)).rejects.toThrow("this lane's Workbench is foreign");
    expect([sys.preflight, l.requests.length]).toEqual([0, 0]);
  });
});

describe.skipIf(!win)("an HTTP profile on a lifted lane", { timeout: 60_000 }, () => {
  const profiled = (writeRoot: string) => {
    const config = configFor({ lane: "W2", workbenchLaneExe: laneExe(), profile: "p", writeRoots: [writeRoot] });
    config.workbenchLaneExes = [config.workbenchLaneExe!];
    return { config, l: launcher(config) };
  };

  it("launches a project with current handlers: nothing written into the addon, and the record names the profile", async () => {
    const a = current(addon({ git: true }));
    const { l } = profiled(a.dir);
    const before = manifest(a.dir);
    expect(await l.c.ensureRunning(a.gproj)).toMatchObject({ outcome: "launched" });
    expect(manifest(a.dir)).toEqual(before);
    expect(readInstance(pidInstanceFile(WORKBENCH_INSTANCES, l.pid))).toMatchObject({ profile: "p", port: PORTS.W2 });
  });

  it("refuses a project outside its write roots and a relative one, with nothing started", async () => {
    const a = addon();
    const { l } = profiled(dirIn("other"));
    for (const gproj of [a.gproj, relative(process.cwd(), a.gproj)]) {
      await expect(l.c.ensureRunning(gproj)).rejects.toThrow(/Refused: .* is not a \.gproj inside the writeRoots of profile "p"/);
    }
    expect([l.requests.length, existsSync(join(a.dir, H))]).toEqual([0, false]);
  });
});

describe.skipIf(!win)("profile launch through tools/call", { timeout: 60_000 }, () => {
  const opened: Client[] = [];
  const a = () => current(addon({ dir: dirIn("Project with spaces ") }));
  const config = (writeRoots?: string[], profile = "a", lane = "W2") =>
    configFor({ profile, lane, writeRoots, workbenchLaneExe: lane === "W1" ? stock : laneExe(), autoWatch: true });
  async function session(cfg: Config, l = launcher(cfg)) {
    const server = new McpServer({ name: "launch", version: "0" });
    registerWbLaunch(laneTools(profileTools(server, cfg), cfg), cfg, l.c);
    const c = new Client({ name: "caller", version: "0" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await server.connect(far);
    await c.connect(near);
    opened.push(c);
    const call = async (gprojPath?: string, grant?: string, worldPath?: string, waitSeconds = 10) => {
      const r = await c.callTool({ name: "wb_launch", arguments: { gprojPath, grant, worldPath, waitSeconds } }) as { isError?: boolean; content: { text: string }[] };
      return { error: !!r.isError, text: r.content[0].text };
    };
    return { ...l, call };
  }
  const outcome = (r: { text: string; error: boolean }, label: string, error = false) => {
    expect(r.text.split("\n")[0]).toBe(`**${label}**`);
    expect(r.error, r.text).toBe(error);
  };
  const recordFile = (pid: number) => pidInstanceFile(WORKBENCH_INSTANCES, pid);
  const record = (pid: number) => readInstance(recordFile(pid));
  beforeEach(() => {
    vi.stubEnv("ENFUSION_WORKBENCH_GRANT", undefined);
    vi.stubEnv("ENFUSION_WORKBENCH_GRANT_REQUIRED", undefined);
    vi.stubEnv("ENFUSION_WORKBENCH_DESKTOP", "normal");
  });
  afterEach(async () => {
    sys.changeRecord = undefined;
    vi.unstubAllEnvs();
    await Promise.all(opened.splice(0).map((c) => c.close()));
  });

  it("L1 L4 L5 L9 L10: keeps two profiles distinct on one lane and preserves the stdio reply and argv", async () => {
    const shared = a(), onlyA = a(), onlyB = a();
    const cfg = config([shared.dir, onlyA.dir]);
    const A = await session(cfg);
    const B = await session({ ...cfg, profile: "b", writeRoots: [shared.dir, onlyB.dir] });
    const stdioCfg = { ...configFor({ lane: "W1" }), writeRoots: [] };
    const stdio = await session(stdioCfg);
    const withNoEffects = [A, B].map((s) => vi.spyOn(s.c, "laneState"));
    outcome(await A.call(onlyB.gproj), "Refused", true);
    outcome(await B.call(onlyA.gproj), "Refused", true);
    withNoEffects.forEach((p) => expect(p).not.toHaveBeenCalled());

    const before = manifest(shared.dir);
    outcome(await A.call(shared.gproj, "alpha"), "Ready and owned");
    const run = record(A.pid)!;
    expect(run).toMatchObject({ pid: A.pid, created: sys.procs.get(A.pid)!.created, port: PORTS.W2, profile: "a", lane: "W2", gproj: shared.gproj });
    expect(grantMatches(run, "alpha")).toBe(true);
    expect(A.requests).toHaveLength(1);
    expect(A.requests[0]).toMatchObject({ exe: cfg.workbenchLaneExe, args: expect.arrayContaining(["-gproj", shared.gproj, "-emcpRun"]) });
    expect(manifest(shared.dir)).toEqual(before);
    expect(sys.watchers).toEqual([]);
    const recordBytes = readFileSync(recordFile(A.pid), "utf8");
    outcome(await A.call(shared.gproj), "Shared");
    outcome(await B.call(shared.gproj), "Refused", true);
    const optimistic = await A.c.laneState();
    vi.spyOn(B.c, "laneState").mockResolvedValue(optimistic);
    outcome(await B.call(shared.gproj), "Refused", true);
    expect(readFileSync(recordFile(A.pid), "utf8")).toBe(recordBytes);
    expect(records()).toBeGreaterThan(0);
    expect(B.startLock).not.toHaveBeenCalled();
    expect(sys.watchers).toEqual([]);

    const stdioAddon = a();
    const normal = await stdio.call(stdioAddon.gproj, "ignored");
    expect(normal.error).toBe(false);
    expect(normal.text).toMatch(/^\*\*Workbench Ready\*\*: launched, handler scripts installed, NET API responding\./);
    expect(stdio.requests[0]).toMatchObject({ exe: stock, args: ["-gproj", stdioAddon.gproj] });
    expect(record(stdio.pid)).not.toHaveProperty("grantHash");
  });

  it.each(["outside", "junction", "wrong case", "absent roots", "empty roots", "directory", "missing path"])(
    "L2 L3: %s refuses without a ping, process probe, lock, watcher or write", async (input) => {
      const own = a(), other = a();
      symlinkSync(other.dir, join(own.dir, "Junction"), "junction");
      const folder = join(own.dir, "folder.gproj");
      mkdirSync(folder);
      const cfg = config(input === "absent roots" ? undefined : input === "empty roots" ? [] : [own.dir]);
      cfg.projectPath = own.dir;
      const s = await session(cfg);
      const checks = [vi.spyOn(s.c, "ping"), vi.spyOn(s.c, "laneState"), vi.spyOn(s.c, "runs"), s.startLock];
      const path = input === "outside" ? other.gproj : input === "junction" ? join(own.dir, "Junction", "addon.gproj")
        : input === "wrong case" ? join(own.dir, "Addon.gproj") : input === "directory" ? folder : input === "missing path" ? undefined : own.gproj;
      const count = records();
      outcome(await s.call(path), "Refused", true);
      checks.forEach((c) => expect(c).not.toHaveBeenCalled());
      expect([records(), sys.watchers.length, sys.preflight, s.requests.length]).toEqual([count, 0, 0, 0]);
    }
  );

  it.each(["worlds/bad\u0001.ent", "-bad.ent"])("rejects a bad worldPath %j before any probe", async (worldPath) => {
    const own = a(), s = await session(config([own.dir]));
    const probes = [vi.spyOn(s.c, "ping"), vi.spyOn(s.c, "pingRun"), vi.spyOn(s.c, "laneState"), vi.spyOn(s.c, "runs"), s.startLock];
    const before = records();
    const r = await s.call(own.gproj, undefined, worldPath);
    outcome(r, "Refused", true);
    expect(r.text).toContain("worldPath must name a world resource");
    probes.forEach((p) => expect(p).not.toHaveBeenCalled());
    expect([records(), sys.watchers.length, sys.preflight, s.requests.length]).toEqual([before, 0, 0, 0]);
  });

  it.each(["foreign", "different project", "two options", "replaced after ping"])("L5b refuses %s without changing the run", async (mode) => {
    const own = a(), other = a();
    const s = await session(config([own.dir, other.dir]));
    outcome(await s.call(own.gproj), "Ready and owned");
    const watched = vi.spyOn(s.c, "pingRun");
    const proc = sys.procs.get(s.pid)!;
    if (mode === "foreign") {
      const owned = await s.c.laneState();
      vi.spyOn(s.c, "laneState").mockResolvedValue({ ...owned, answer: "foreign", reason: "not owned" });
    } else if (mode === "different project") proc.cmd = `"${proc.exe}" -gproj "${other.gproj}"`;
    else if (mode === "two options") proc.cmd += ` -gproj="${own.gproj}"`;
    else watched.mockImplementationOnce(async () => {
      sys.procs.set(s.pid, { ...proc, created: proc.created + 1 });
    });
    const before = record(s.pid);
    outcome(await s.call(own.gproj), "Refused", true);
    expect(watched).toHaveBeenCalledTimes(mode === "replaced after ping" ? 1 : 0);
    expect(record(s.pid)).toEqual(before);
    expect(s.startLock).toHaveBeenCalledTimes(1);
    expect(sys.watchers).toEqual([]);
  });

  it.each(["W1", "W2"])("L6 %s refuses missing and stale handlers and points to stdio", async (lane) => {
    const own = addon({ git: true });
    const s = await session(config([own.dir], "a", lane));
    for (const stale of [false, true]) {
      if (stale) {
        current(own);
        writeFileSync(join(own.dir, H, NAMES[0]), "old");
      }
      const before = manifest(own.dir);
      const r = await s.call(own.gproj);
      outcome(r, "Refused", true);
      expect(r.text).toContain("from a stdio W1 session");
      expect(manifest(own.dir)).toEqual(before);
    }
    expect(s.startLock).not.toHaveBeenCalled();
    expect(sys.watchers).toEqual([]);
  });

  it.each(["write failure", "unreadable readback", "mismatch", "unknown creation time", "replacement listener", "ping from a replacement"])(
    "L7 %s leaves the spawned run alone and never reports ready", async (mode) => {
      const own = a(), cfg = config([own.dir], "a", "W1");
      const l = launcher(cfg, {
        ...(mode === "unknown creation time" && { report: { kind: "spawned", pid: 19_987 } }),
        onSpawn: () => {
          if (mode === "write failure") mkdirSync(recordFile(l.pid), { recursive: true });
          if (mode === "unreadable readback") sys.changeRecord = () => "{";
          if (mode === "mismatch") sys.changeRecord = (r) => ({ ...r, name: "not the written name" });
          if (mode === "replacement listener") {
            const pid = l.pid + 100_000;
            sys.listeners.set(cfg.workbenchPort, pid);
            sys.procs.set(pid, { ...sys.procs.get(l.pid)!, pid });
          }
        },
      });
      const s = await session(cfg, l);
      const ping = vi.spyOn(s.c, "pingRun");
      if (mode === "ping from a replacement") ping.mockRejectedValue(Object.assign(new Error("unbound"), { notBound: true }));
      const r = await s.call(own.gproj);
      const pid = mode === "unknown creation time" ? 19_987 : s.pid;
      outcome(r, "Spawned, identity unproven", true);
      expect(r.text).toContain(`PID ${pid}`);
      if (mode === "unknown creation time") expect(r.text).not.toMatch(/creation time \d+/);
      else expect(r.text).toContain(`creation time ${sys.procs.get(pid)!.created}`);
      if (mode.includes("replacement")) {
        expect(r.text).toContain("Readiness and ownership of the responding peer were not established");
        expect(record(pid)).toMatchObject({ pid, created: sys.procs.get(pid)!.created, profile: "a" });
      }
      expect(ping).toHaveBeenCalledTimes(mode === "ping from a replacement" ? 1 : 0);
      expect(sys.watchers).toEqual([]);
    }
  );

  it("L8 reports a recorded start with no answer, without attaching a watcher", async () => {
    const own = a(), cfg = config([own.dir], "a", "W1");
    const s = await session(cfg, launcher(cfg, { onSpawn: () => { sys.listeners.clear(); } }));
    const dialogs = vi.spyOn(s.c, "dialogProbe");
    const exit = vi.spyOn(s.c, "callPinned");
    vi.useFakeTimers();
    let r;
    try {
      const pending = s.call(own.gproj, undefined, undefined, 40);
      await vi.advanceTimersByTimeAsync(45_000);
      r = await pending;
    } finally {
      vi.useRealTimers();
    }
    outcome(r, "Spawned, not ready", true);
    expect(dialogs).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(record(s.pid)).toMatchObject({ profile: "a", pid: s.pid, created: sys.procs.get(s.pid)!.created });
    expect(sys.watchers).toEqual([]);
  });

  it.each([
    ["absence", "exited before answering"],
    ["replacement", "exited before answering"],
    ["unknown", "identity unproven"],
    ["image mismatch", "identity unproven"],
    ["changed record after bound answer", "identity unproven"],
  ])("classifies %s during the profile readiness wait", async (mode, label) => {
    const own = a(), cfg = config([own.dir], "a", "W1");
    const s = await session(cfg);
    const exit = vi.spyOn(s.c, "callPinned");
    const dialogs = vi.spyOn(s.c, "dialogProbe");
    const identity = vi.spyOn(s.c, "launchIdentity");
    const ping = vi.spyOn(s.c, "pingRun").mockImplementationOnce(async () => {
      if (mode === "changed record after bound answer") {
        writeFileSync(recordFile(s.pid), JSON.stringify({ ...record(s.pid), name: "changed" }));
        return;
      }
      const run = sys.procs.get(s.pid)!;
      identity.mockResolvedValue(mode === "absence" ? { state: "absent" } :
        mode === "unknown" ? { state: "unknown" } :
          { state: "present", identity: { pid: s.pid, created: run.created + (mode === "replacement" ? 1 : 0),
            exe: mode === "image mismatch" ? laneExe() : run.exe! } });
      sys.listeners.clear();
      throw new WorkbenchError("no answer", "CONNECTION_REFUSED");
    });
    vi.useFakeTimers();
    let r;
    try {
      const pending = s.call(own.gproj);
      await vi.advanceTimersByTimeAsync(15_000);
      r = await pending;
    } finally {
      vi.useRealTimers();
    }
    outcome(r, `Spawned, ${label}`, true);
    expect(r.text).toContain(`PID ${s.pid}, creation time ${sys.procs.get(s.pid)!.created}`);
    expect(r.text).not.toContain("not ready");
    if (mode === "unknown" || mode === "image mismatch") expect(r.text).toContain("Exit is not confirmed");
    expect(ping).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
    expect(dialogs).not.toHaveBeenCalled();
    expect(s.requests).toHaveLength(1);
    expect(sys.watchers).toEqual([]);
  });

  it("reports the lost holder reply as unknown and directs the profile caller to stdio", async () => {
    const own = a(), cfg = config([own.dir], "a", "W1");
    const s = await session(cfg, launcher(cfg, { report: { kind: "unknown" } }));
    const before = records();
    const r = await s.call(own.gproj);
    outcome(r, "Spawn outcome unknown", true);
    expect(r.text).toContain("a Workbench may have started");
    expect(r.text).toContain("from a stdio session");
    expect(r.text).not.toMatch(/wb_diagnose|ready|owned|refused/i);
    expect([records(), s.requests.length, sys.watchers.length]).toEqual([before, 1, 0]);
  });

  it("L11 starts only stock on W1 and pins the watcher after a bound ping, never on share or refusal", async () => {
    const own = a(), cfg = config([own.dir], "a", "W1");
    const s = await session(cfg);
    const ping = vi.spyOn(s.c, "pingRun").mockImplementationOnce(async () => {
      expect(sys.watchers).toEqual([]);
      expect(record(s.pid)).toMatchObject({ pid: s.pid, profile: "a" });
    });
    outcome(await s.call(), "Refused", true);
    expect(sys.watchers).toEqual([]);
    outcome(await s.call(own.gproj), "Ready and owned");
    const created = sys.procs.get(s.pid)!.created;
    expect(ping).toHaveBeenCalledWith({ pid: s.pid, created });
    expect(s.requests[0].exe).toBe(stock);
    expect(sys.watchers).toHaveLength(1);
    const args = sys.watchers[0];
    expect(args.slice(args.indexOf("--pid") + 1, args.indexOf("--pid") + 2)).toEqual([String(s.pid)]);
    expect(args.slice(args.indexOf("--start-time") + 1, args.indexOf("--start-time") + 2)).toEqual([String(created)]);
    expect(args[args.indexOf("--exe") + 1]).toBe(stock);
    expect(args).toContain("--profile-mode");
    expect(args).not.toContain("--lock");
    expect(args).not.toContain("--session");
    expect(sys.sweeps).toBe(0);
    outcome(await s.call(own.gproj), "Shared");
    expect(sys.watchers).toHaveLength(1);
  });

  it.each([
    [undefined, undefined, undefined, "none"],
    ["1", undefined, undefined, undefined],
    ["1", "", undefined, undefined],
    ["1", "server-proof", undefined, "server-proof"],
    ["1", "server-proof", "server-proof", "server-proof"],
    ["1", "server-proof", "other-proof", undefined],
  ])("L12 selects the proof once: REQUIRED=%s trusted=%s argument=%s", async (required, trusted, grant, selected) => {
    vi.stubEnv("ENFUSION_WORKBENCH_GRANT_REQUIRED", required);
    vi.stubEnv("ENFUSION_WORKBENCH_GRANT", trusted);
    const own = a(), s = await session(config([own.dir]));
    const probe = vi.spyOn(s.c, "laneState");
    const r = await s.call(own.gproj, grant);
    const saved = record(s.pid);
    if (selected === undefined) {
      outcome(r, "Refused", true);
      expect(probe).not.toHaveBeenCalled();
      expect(s.startLock).not.toHaveBeenCalled();
      expect(saved).toBeUndefined();
    } else {
      outcome(r, "Ready and owned");
      expect(grantMatches(saved!, selected === "none" ? undefined : selected)).toBe(true);
      expect(grantMatches(saved!, "other-proof")).toBe(false);
    }
    expect(JSON.stringify([r, saved, s.requests])).not.toMatch(/server-proof|other-proof/);
  });

  it("does not report ownership to a second in-flight caller with another proof", async () => {
    const own = a(), s = await session(config([own.dir]));
    const ping = s.c.pingRun.bind(s.c);
    let unblock!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((r) => { entered = r; });
    const resume = new Promise<void>((r) => { unblock = r; });
    s.c.pingRun = async (run) => { entered(); await resume; await ping(run); };
    const first = s.call(own.gproj, "first-proof");
    await waiting;
    try {
      outcome(await s.call(own.gproj, "second-proof"), "Refused", true);
    } finally { unblock(); }
    outcome(await first, "Ready and owned");
    expect(grantMatches(record(s.pid)!, "first-proof")).toBe(true);
    expect(grantMatches(record(s.pid)!, "second-proof")).toBe(false);
    expect(s.requests).toHaveLength(1);
  });
});

describe("profile launch project argument", () => {
  const exe = `"C:\\Tools Workbench\\WB.exe"`;
  const project = "C:\\Project with spaces\\addon.gproj";
  it.each([
    [`-gproj "${project}"`, project],
    [`-GPROJ="${project}"`, project],
    ['-gproj=C:\\Mods\\addon.gproj', 'C:\\Mods\\addon.gproj'],
    [`-note 'value' -label "quote \\" -gproj fake" -gproj "${project}"`, project],
    [`-label "text -gproj ${project}"`, undefined],
    [`-gproj "${project}" -gproj="${project}"`, undefined],
    [`-gproj="${project}" -gproj`, undefined],
    [`-gproj=""`, undefined],
    ['-gproj -addonsDir C:\\A', undefined],
    ['-gproj relative.gproj', undefined],
    [`-gproj "${project}"\n`, undefined],
  ])("parses %s by argument boundaries", (args, expected) => {
    expect(profileProjectOfCmd(`${exe} ${args}`)).toBe(expected);
  });
});

describe.skipIf(!win)("a run started through an alias that was pointed elsewhere since", { timeout: 90_000 }, () => {
  async function startedThenRetargeted(lane: string, gproj: string) {
    const name = `Lane${lane}Workbench.exe`;
    const before = laneExe(name);
    const link = join(root, `retarget${seq++}`);
    symlinkSync(join(before, ".."), link, "junction");
    const config = configFor({ lane, workbenchLaneExe: join(link, name) });
    config.workbenchLaneExes = [config.workbenchLaneExe!];
    const l = launcher(config);
    await l.c.ensureRunning(gproj);
    const record = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, l.pid))!;
    expect(statSync(record.exe).ino).toBe(statSync(before).ino);
    rmSync(link);
    symlinkSync(join(laneExe(name), ".."), link, "junction");
    sys.listeners.clear();
    sys.rows = [row(l.pid, before, gproj, record.created)];
    return { config, old: l.pid, alias: config.workbenchLaneExe! };
  }

  it("this lane's own earlier run still makes the lane busy", async () => {
    const a = current(addon());
    const { config, old } = await startedThenRetargeted("W2", a.gproj);
    const l = launcher(config);
    await expect(l.c.ensureRunning(current(addon()).gproj)).rejects.toThrow(`Workbench is already running (PID ${old})`);
    expect(l.requests).toEqual([]);
  });

  it("another lane's earlier run still holds its addon", async () => {
    const a = current(addon());
    const { old, alias } = await startedThenRetargeted("W3", a.gproj);
    const mine = laneExe();
    const config = configFor({ lane: "W2", workbenchLaneExe: mine, workbenchLaneExes: [mine, alias] });
    const l = launcher(config);
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow(new RegExp(`PID ${old}`));
    expect(l.requests).toEqual([]);
  });
});

describe.skipIf(!win)("on lanes W2 to W9 nothing is written", { timeout: 90_000 }, () => {
  function lifted(lane: string) {
    const exe = laneExe(`Lane${lane}Workbench.exe`);
    const config = configFor({ lane, workbenchLaneExe: exe, workbenchLaneExes: [exe], workbenchPort: 5776 });
    mkdirSync(join(config.projectPath, "EnfusionMCP"), { recursive: true });
    writeFileSync(join(config.projectPath, "EnfusionMCP", "keep.txt"), "mine");
    return { config, l: launcher(config), a: addon({ git: true }) };
  }
  const everything = (config: Config, a: { dir: string }) => [manifest(a.dir), manifest(config.projectPath), sys.sweeps, sys.removed.filter((p) => p.startsWith(a.dir) || p.startsWith(config.projectPath))];

  it.each(["W2", "W9"])("%s starts a project whose handlers are current, writing nothing", async (lane) => {
    const { config, l, a } = lifted(lane);
    current(a);
    writeFileSync(join(a.dir, H, "EMCP_Old.c"), "// old\n");
    const before = everything(config, a);
    const r = await l.tools.wb_launch({ gprojPath: a.gproj });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Workbench Ready**: launched, handler scripts present");
    expect(r.content[0].text).not.toContain("were copied");
    expect(r.content[0].text).toContain("Waited 2.0 s with the start lock");
    expect([everything(config, a), l.requests.length]).toEqual([before, 1]);
    expect(readInstance(pidInstanceFile(WORKBENCH_INSTANCES, l.pid))).toMatchObject({ port: config.workbenchPort, lane });
  });

  const off: [string, (a: { dir: string }) => void][] = [
    ["missing", () => {}],
    ["older", (a) => writeFileSync(join(current(a).dir, H, NAMES[0]), "// older\n")],
    ["partial", (a) => rmSync(join(current(a).dir, H, NAMES[NAMES.length - 1]))],
  ];
  it.each(off)("handlers %s: refused naming the W1 route, with no write of any kind and no start", async (_n, setup) => {
    const { config, l, a } = lifted("W2");
    setup(a);
    const before = everything(config, a);
    const r = await l.tools.wb_launch({ gprojPath: a.gproj });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("on this lane wb_launch writes nothing");
    expect(r.content[0].text).toContain("with wb_handlers install from a W1 session while no other Workbench has that addon open");
    expect([everything(config, a), l.requests.length, sys.preflight, records()]).toEqual([before, 0, 0, records()]);
    expect(l.startLock).not.toHaveBeenCalled();
  });

  it("a protected addon is held to the same bytes", async () => {
    const { config, l, a } = lifted("W2");
    writeFileSync(join(current(a).dir, H, NAMES[0]), "// older\n");
    config.protectedAddons = ["A"];
    l.c.isProtectedMod = () => true;
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow("on this lane wb_launch writes nothing");
    expect(l.requests).toEqual([]);
  });

  it("a protected addon without handlers gets the lane refusal naming the W1 route, not the hand copy advice", async () => {
    const { config, l, a } = lifted("W2");
    config.protectedAddons = ["A"];
    l.c.isProtectedMod = () => true;
    const before = everything(config, a);
    const r = await l.tools.wb_launch({ gprojPath: a.gproj });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("on this lane wb_launch writes nothing");
    expect(r.content[0].text).toContain("with wb_handlers install from a W1 session while no other Workbench has that addon open");
    expect(r.content[0].text).not.toContain("by hand");
    expect([everything(config, a), l.requests.length]).toEqual([before, 0]);
  });

  it("W1 reports no handler write for a protected addon, also when its descriptor is gone by the time of the reply", async () => {
    const l = launcher(configFor({ protectedAddons: ["A"] }));
    const a = current(addon());
    const launch = l.c.ensureRunning.bind(l.c);
    l.c.ensureRunning = async (...args) => {
      const r = await launch(...args);
      rmSync(a.gproj);
      return r;
    };
    const r = await l.tools.wb_launch({ gprojPath: a.gproj });
    expect(r.content[0].text).toContain("handlers already present, nothing written");
    expect(r.isError).toBeUndefined();
  });

  it("W1 still reports the launch when the handlers of a protected addon cannot be compared", async () => {
    const l = launcher(configFor({ protectedAddons: ["A"] }));
    const a = current(addon());
    l.c.staleHandlers = () => { throw new Error("ENOENT: gone"); };
    const r = await l.tools.wb_launch({ gprojPath: a.gproj });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("could not be compared with the bundled copy: ENOENT: gone");
  });

  it("W1 keeps its own protected refusal for a protected addon without handlers", async () => {
    const config = configFor({ protectedAddons: ["A"] });
    const l = launcher(config);
    const a = addon();
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow("is a protected addon (ENFUSION_PROTECTED_ADDONS) without the MCP handler scripts");
    expect([l.requests.length, existsSync(join(a.dir, H))]).toEqual([0, false]);
  });

  it("handlers that go stale during the last wait refuse right before the start", async () => {
    const { config, l, a } = lifted("W2");
    current(a);
    const other = laneExe("LaneW3Workbench.exe");
    config.workbenchLaneExes = [config.workbenchLaneExe!, other];
    sys.onPreflight = () => (sys.rows = [row(6100, other, addon().gproj, l.clock.now + 500)]);
    const sleep = l.c.launchClock.sleep;
    let waits = 0;
    l.c.launchClock.sleep = async (ms: number) => {
      await sleep(ms);
      if (sys.rows.length) {
        waits++;
        writeFileSync(join(a.dir, H, NAMES[0]), "// changed\n");
      }
    };
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow(/writes nothing[\s\S]*Install or update the handlers with wb_handlers install from a W1 session/);
    expect([waits, l.requests.length]).toEqual([1, 0]);
  });

  it("without any project there is no standalone fallback", async () => {
    const { config, l } = lifted("W2");
    const before = manifest(config.projectPath);
    await expect(l.c.ensureRunning()).rejects.toThrow("on this lane wb_launch writes nothing, and no project was found");
    expect([manifest(config.projectPath), l.requests.length, sys.sweeps]).toEqual([before, 0, 0]);
  });

  it("handlers that change during the preflight refuse before the start, with nothing written", async () => {
    const { l, a } = lifted("W2");
    current(a);
    sys.onPreflight = () => writeFileSync(join(a.dir, H, NAMES[0]), "// changed\n");
    await expect(l.c.ensureRunning(a.gproj)).rejects.toThrow(/writes nothing[\s\S]*Done before this refusal: nothing/);
    expect([sys.sweeps, l.requests.length]).toEqual([0, 0]);
  });

  it.each(["install", "remove"])("wb_handlers %s is refused with the lane refusal and nothing changes", async (action) => {
    const { config, l, a } = lifted("W2");
    current(a);
    writeFileSync(join(a.dir, H, NAMES[0]), "// older\n");
    const before = everything(config, a);
    for (const args of [{ action }, { action, gprojPath: a.gproj }]) {
      const r = await l.tools.wb_handlers(args);
      expect(r).toMatchObject({ isError: true });
      expect(r.content[0].text).toContain(laneActingRefusal({ lane: "W2" }, `wb_handlers ${action}`)!);
    }
    expect(everything(config, a)).toEqual(before);
  });
});
