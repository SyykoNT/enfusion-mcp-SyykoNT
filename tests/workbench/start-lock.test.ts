import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { LaneProcess } from "../../src/utils/lane-process.js";
import { fakePingRun, installFixture, nobody, owned } from "../helpers/launch.js";
import { buildHarmlessExe, copyExe, readSeen, seenFile, setSleep } from "../helpers/harmless-exe.js";

const home = mkdtempSync(join(tmpdir(), "emcp-sl-home-"));
process.env.USERPROFILE = process.env.HOME = home;

const sys = vi.hoisted(() => ({ preflight: 0 }));
vi.mock("../../src/workbench/launch-preflight.js", async (orig) => ({ ...(await orig<typeof import("../../src/workbench/launch-preflight.js")>()), preflight: async () => (sys.preflight++, { notes: [] }), checkable: () => false }));
vi.mock("../../src/watchdog/crash-sweep.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/crash-sweep.js")>()),
  saveCrashFolders: vi.fn(() => ({ saved: [], errors: [], capped: false })),
}));

const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { saveCrashFolders } = await import("../../src/watchdog/crash-sweep.js");
const { fileId, holdStart } = await import("../../src/utils/lane-process.js");
const { START_HOLDER } = await import("../../src/utils/workbench-proc.js");
const { WORKBENCH_INSTANCES, pidInstanceFile, readInstance } = await import("../../src/utils/instances.js");
const { isAlive, processInfo } = await import("../../src/utils/process.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const startTimeOf = (pid: number) => processInfo(pid)?.created;

const win = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "emcp-sl-"));
const bin = join(root, "lane exes, here");
const gameDir = installFixture(root).gameDir;
const mutex = `EmcpStartTest${process.pid}${Date.now()}`;
const script = START_HOLDER.replace("EnfusionMcpWorkbenchStart", mutex);
const PREFIX = `emcp-t${process.pid}-`;
let template = "";
let seq = 0;
const started: number[] = [];

function laneExe(): string {
  mkdirSync(bin, { recursive: true });
  return copyExe(template, join(bin, `${PREFIX}${seq++}.exe`));
}
const alive = (pid: number) => (started.push(pid), isAlive(pid));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await pause(50);
  }
}
const stuckAt = (at: "#before-start" | "#after-start", marker: string) => script.replace(at, `[IO.File]::WriteAllText('${marker}', "$PID"); Start-Sleep 60`);
const marking = (marker: string) => script.replace("[Console]::Out.WriteLine('held')", `[IO.File]::WriteAllText('${marker}', "$PID"); [Console]::Out.WriteLine('held')`);
const started_ = (exe: string) => readdirSync(bin).filter((f) => f.startsWith(`${basename(exe)}.`) && f.endsWith(".txt"));

const handlers = (dir: string) => cpSync(fileURLToPath(new URL("../../mod/Scripts", import.meta.url)), join(dir, "Scripts"), { recursive: true });
function addon(name: string): string {
  const dir = join(root, "projects", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "${name}"\n GUID "${String(seq++).padStart(16, "1")}"\n}\n`);
  handlers(dir);
  return join(dir, "addon.gproj");
}
const configFor = (exe: string, more: Partial<Config> = {}): Config =>
  ({ projectPath: join(root, "projects"), workbenchPath: join(root, "Tools"), crashLogsDir: join(root, "crash"), lane: "W2", workbenchLaneExe: exe, workbenchLaneExes: [exe], ...more }) as Config;

function client(exe: string, holderScript = script, more: Partial<Config> = {}) {
  const c = new WorkbenchClient("127.0.0.1", 1, configFor(exe, more));
  c.freeMemory = () => 16 * 2 ** 30;
  c.runs = async () => [];
  c.dialogProbe = async () => [];
  c.pingRun = () => fakePingRun(c);
  const state: { pid?: number; acquired?: number; created?: number } = {};
  c.startLock = async () => {
    const lock = await holdStart({ script: holderScript });
    if (lock === "busy") return lock;
    state.acquired = Date.now();
    return {
      ...lock,
      spawn: async (r, onChecking) => {
        const report = await lock.spawn(r, onChecking);
        if (report.kind === "spawned") {
          state.pid = report.pid;
          state.created = report.created;
          started.push(report.pid);
        }
        return report;
      },
    };
  };
  c.laneState = async (): Promise<LaneProcess> => {
    const record = state.pid ? readInstance(pidInstanceFile(WORKBENCH_INSTANCES, state.pid)) : undefined;
    if (record?.created === undefined) return nobody;
    const running = { ...owned(state.pid!, record.created), exe };
    return running;
  };
  c.steamRunning = async () => true;
  vi.spyOn(c as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockResolvedValue({ mode: "edit" });
  return { c, state };
}

function mcp(spec: object, cwd?: string): { done: Promise<Record<string, any>>; child: ChildProcess } {
  const out = join(root, `child-${seq++}.json`);
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const child = spawn(process.execPath, ["--import", tsx, fileURLToPath(new URL("../helpers/launch-child.ts", import.meta.url)), JSON.stringify({ ...spec, out })], {
    stdio: "ignore",
    windowsHide: true,
    cwd,
    env: { ...process.env, ENFUSION_WORKBENCH_PROFILE: join(root, "profile") },
  });
  const done = new Promise<Record<string, any>>((res, fail) =>
    child.on("close", () => (existsSync(out) ? res(JSON.parse(readFileSync(out, "utf-8"))) : fail(new Error("the child wrote no result"))))
  );
  return { done, child };
}

beforeAll(() => {
  if (!win) return;
  mkdirSync(bin, { recursive: true });
  template = buildHarmlessExe(join(root, "harmless.exe"));
}, 60_000);

afterAll(async () => {
  for (const pid of started) {
    if (isAlive(pid) && processInfo(pid)?.cmd.includes(bin)) process.kill(pid);
  }
  await pause(500);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, 60_000);

describe.skipIf(!win)("the real holder starts what it is told, and only that", { timeout: 90_000 }, () => {
  it.each(["W2", "W3", "W4", "W5", "W6", "W7", "W8", "W9"])("records the fresh folder passed to the harmless exe on %s", async lane => {
    const exe = laneExe(), gproj = addon(`Test${lane}`);
    setSleep(exe, 12_000);
    const logs = join(root, "lane logs", lane);
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, ".emcp-lane"), `${lane} logsDir`);
    const { readLaneEntry } = await import("../../src/config.js");
    const file = join(root, `${lane}.json`);
    writeFileSync(file, JSON.stringify({ [lane]: { exe, netApiPort: 5776, logsDir: logs } }));
    const more = { lane, laneLogs: readLaneEntry(file, lane).entry!.logs, projectPath: join(root, "projects"), gamePath: gameDir };
    const profile = join(root, "wb-profile");
    mkdirSync(join(profile, "logs"), { recursive: true });
    vi.stubEnv("ENFUSION_WORKBENCH_PROFILE", profile);
    try {
      const { c, state } = client(exe, script, more);
      expect(await c.ensureRunning(gproj)).toMatchObject({ outcome: "launched" });
      const rec = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, state.pid!))!;
      const { stamp } = await import("../../src/watchdog/wb-watch.js");
      expect(rec.logsDir).toBe(join(logs, `logs_${stamp(rec.startedAt)}`));
      expect((await readSeen(exe, state.pid!)).args).toEqual(["-gproj", gproj, "-logsDir", rec.logsDir, "-emcpRun", rec.runNonce]);
      expect(readdirSync(logs)).toEqual([".emcp-lane"]);
      expect(readFileSync(join(logs, ".emcp-lane"), "utf8")).toBe(`${lane} logsDir`);
    } finally { vi.unstubAllEnvs(); }
  });
  it.each(["normal", "hidden", "setup failure", "ended", "unresolved", "report lost"])("start desktop: %s", async (mode) => {
    const exe = laneExe();
    setSleep(exe, mode === "report lost" ? 120_000 : 15_000);
    const injected = mode === "setup failure" ? script.replace("$deskName = 'Emcp-'", "throw 'setup failed'\n$deskName = 'Emcp-'")
      : mode === "ended" || mode === "unresolved" ? script.replace("while (-not [EmcpDesktop]", "throw 'wrong desktop'\nwhile (-not [EmcpDesktop]")
        .replace("if ([Emcp]::WaitForSingleObject($pi.process, 5000) -eq 0)", mode === "ended" ? "$&" : "if ($false)")
      : mode === "report lost" ? script.replace('[Console]::Out.WriteLine("spawned $($pi.pid) $created $ran")', "exit 0") : script;
    const { c, state } = client(exe, injected);
    let launch!: (a: object) => Promise<{ isError?: boolean; content: { text: string }[] }>;
    registerWbLaunch({ registerTool: (name: string, _: unknown, fn: typeof launch) => { if (name === "wb_launch") launch = fn; } } as unknown as McpServer, configFor(exe), c);
    vi.stubEnv("ENFUSION_WORKBENCH_DESKTOP", mode === "normal" ? "normal" : "hidden");
    try {
      const r = await launch({ gprojPath: addon(`desktop${seq++}`) });
      const text = r.content[0].text;
      if (mode === "hidden" || mode === "normal") {
        expect(r.isError, text).not.toBe(true);
        const record = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, state.pid!));
        expect(record?.pid).toBe(state.pid);
        if (mode === "normal") expect(record?.desktop).toBe("Default");
        else expect(record?.desktop).toMatch(/^Emcp-[0-9a-f]{32}$/);
      } else {
        expect(r.isError, text).toBe(true);
        if (mode === "setup failure") {
          expect(text).toContain("setup failed");
          expect(started_(exe)).toEqual([]);
        } else {
          expect(text).toContain("started, then ended:");
          expect(text).not.toMatch(/nothing (?:was )?started/i);
          const pid = /PID (\d+), creation time \d+/.exec(text);
          expect(pid).not.toBeNull();
          const child = Number(pid![1]);
          if (mode === "report lost") started.push(child);
          expect(isAlive(child)).toBe(false);
        }
      }
    } finally { vi.unstubAllEnvs(); }
  });
  it("exact exe path, arguments, working folder and Steam ids; the PID and creation time are the OS's", async () => {
    const exe = laneExe();
    setSleep(exe, 20_000);
    const link = join(root, "junction to exes");
    symlinkSync(bin, link, "junction");
    const spelled = join(link, basename(exe));
    const args = ["-gproj", "C:\\my mods, here\\addon.gproj", "-addonsDir", "C:\\a b\\,C:\\c\\", "trailing\\", "with space\\", 'a"quote', "", "tab\there", "plain"];
    const lock = await holdStart({ script });
    if (lock === "busy") throw new Error("busy");
    const report = await lock.spawn({ exe: spelled, id: fileId(spelled)!, args, cwd: gameDir });
    expect(report.kind).toBe("spawned");
    const { pid, created } = report as { pid: number; created: number };
    started.push(pid);
    await until(() => !lock.alive(), 15_000);
    expect(alive(pid)).toBe(true);
    expect(created).toBe(startTimeOf(pid));
    const info = processInfo(pid)!;
    expect(info.cmd.replace(/^"/, "").startsWith(spelled)).toBe(true);
    expect(fileId((report as { image: string }).image)).toBe(fileId(exe));
    expect((report as { image: string }).image.toLowerCase()).not.toContain("junction to exes");
    const seen = await readSeen(spelled, pid).catch(() => readSeen(exe, pid));
    expect(seen.args).toEqual(args);
    expect(resolve(seen.cwd)).toBe(resolve(gameDir));
    expect([seen.appId, seen.gameId]).toEqual(["1874910", "1874910"]);
  });

  it("the junction on the exe path pointed elsewhere after the check: nothing is started", async () => {
    const checked = laneExe();
    const dir = join(root, `retarget ${seq++}`);
    const other = join(dir, "other");
    mkdirSync(other, { recursive: true });
    const theirs = copyExe(template, join(other, basename(checked)));
    const link = join(dir, "link");
    symlinkSync(bin, link, "junction");
    const spelled = join(link, basename(checked));
    const id = fileId(spelled)!;
    rmSync(link, { recursive: true });
    symlinkSync(other, link, "junction");
    const lock = await holdStart({ script });
    if (lock === "busy") throw new Error("busy");
    const report = await lock.spawn({ exe: spelled, id, args: [], cwd: gameDir });
    lock.close();
    expect(report).toEqual({ kind: "failed", why: "the file at the exe path is not the one that was checked" });
    await pause(1_000);
    expect([started_(checked), readdirSync(other).filter((f) => f.endsWith(".txt"))]).toEqual([[], []]);
    expect(existsSync(theirs)).toBe(true);
  });

  it("wb_launch records that PID and creation time, passes -gproj and -addonsDir exactly, and says Ready: launched", async () => {
    const exe = laneExe();
    setSleep(exe, 20_000);
    const gproj = addon("My Addon");
    const addonsDir = `${join(root, "projects")},${join(root, "other mods")}\\`;
    const { c, state } = client(exe, script, { addonsDir });
    let reply!: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;
    registerWbLaunch({ registerTool: (n: string, _d: unknown, h: typeof reply) => { if (n === "wb_launch") reply = h; } } as unknown as McpServer, configFor(exe), c);
    const r = await reply({ gprojPath: gproj });
    expect(r.content[0].text).toMatch(/^\*\*Workbench Ready\*\*: launched/);
    expect(r.content[0].text).toMatch(/Waited \d+\.\d s with the start lock before starting Workbench\./);
    expect(r.isError).toBeUndefined();
    const seen = await readSeen(exe, state.pid!);
    const nonce = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, state.pid!))?.runNonce;
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(seen.args).toEqual(["-gproj", gproj, "-addonsDir", addonsDir, "-emcpRun", nonce]);
    expect([resolve(seen.cwd), seen.appId, seen.gameId]).toEqual([resolve(gameDir), "1874910", "1874910"]);
    expect(readInstance(pidInstanceFile(WORKBENCH_INSTANCES, state.pid!))).toMatchObject({ pid: state.pid, created: startTimeOf(state.pid!), exe, kind: "workbench" });
    expect(state.created! - state.acquired!).toBeGreaterThanOrEqual(2_000);
  });

  it("a relative gprojPath: the program gets the absolute path in the MCP's folder, not the one in its own working folder", async () => {
    const exe = laneExe();
    setSleep(exe, 20_000);
    const mcpDir = join(root, "mcp folder");
    for (const base of [mcpDir, gameDir]) {
      mkdirSync(join(base, "Rel"), { recursive: true });
      writeFileSync(join(base, "Rel", "addon.gproj"), `GameProject {\n ID "Rel"\n GUID "${String(seq++).padStart(16, "3")}"\n}\n`);
    }
    handlers(join(mcpDir, "Rel"));
    const r = await mcp({ mode: "launch", script, exe, cwd: gameDir, gproj: "Rel/addon.gproj", config: configFor(exe) }, mcpDir).done;
    expect(r.spawn?.kind, JSON.stringify(r)).toBe("spawned");
    started.push(r.spawn.pid);
    const seen = await readSeen(exe, r.spawn.pid);
    const nonce = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, r.spawn.pid))?.runNonce;
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(seen.args).toEqual(["-gproj", join(mcpDir, "Rel", "addon.gproj"), "-emcpRun", nonce]);
    expect(resolve(seen.cwd)).toBe(resolve(gameDir));
    expect(existsSync(join(gameDir, "Rel", "Scripts"))).toBe(false);
  });

  it("a start Windows refuses starts nothing and says why", async () => {
    const lock = await holdStart({ script });
    if (lock === "busy") throw new Error("busy");
    expect(await lock.spawn({ exe: join(root, "no such.exe"), id: "0:0", args: [], cwd: gameDir })).toMatchObject({ kind: "failed" });
  });
});

describe.skipIf(!win)("two independent processes through the real start lock", { timeout: 120_000 }, () => {
  const launchSpec = (exe: string, lanes: string[], lane: string) => ({
    mode: "launch", script, exe, cwd: gameDir, gproj: addon(join(`own${seq}`, `Mp${seq++}`)),
    config: configFor(exe, { lane, workbenchLaneExes: lanes, addonsDir: join(root, "no-addons") }),
  });

  it("two lanes at once: both start, at least 2000 ms apart by creation time", async () => {
    const [a, b] = [laneExe(), laneExe()];
    for (const e of [a, b]) setSleep(e, 15_000);
    const both = await Promise.all([mcp(launchSpec(a, [a, b], "W2")).done, mcp(launchSpec(b, [a, b], "W3")).done]);
    expect(both.map((r) => r.spawn?.kind), JSON.stringify(both)).toEqual(["spawned", "spawned"]);
    for (const r of both) started.push(r.spawn.pid);
    expect(Math.abs(both[0].spawn.created - both[1].spawn.created)).toBeGreaterThanOrEqual(2_000);
  });

  it("the same lane at once: exactly one starts, the other refuses", async () => {
    const exe = laneExe();
    setSleep(exe, 30_000);
    const both = await Promise.all([mcp(launchSpec(exe, [exe], "W2")).done, mcp(launchSpec(exe, [exe], "W2")).done]);
    const spawned = both.filter((r) => r.spawn?.kind === "spawned");
    expect(spawned.length, JSON.stringify(both)).toBe(1);
    started.push(spawned[0].spawn.pid);
    expect(both.find((r) => !r.spawn)?.refused).toContain(`Workbench is already running (PID ${spawned[0].spawn.pid})`);
    expect(started_(exe).length).toBeLessThanOrEqual(1);
  });
});

describe.skipIf(!win)("a holder that is kept, killed or silent", { timeout: 150_000 }, () => {
  it("a live holder past 30 s: refusal with zero effects, and the holder still holds", async () => {
    const first = await holdStart({ script });
    if (first === "busy") throw new Error("busy");
    const exe = laneExe();
    const gproj = addon("Held");
    execFileSync("git", ["-C", join(gproj, ".."), "init", "-q"], { windowsHide: true });
    const exclude = () => readFileSync(join(gproj, "..", ".git", "info", "exclude"), "utf-8");
    const standalone = join(root, "projects", "EnfusionMCP", "Scripts");
    mkdirSync(standalone, { recursive: true });
    const records = () => (existsSync(WORKBENCH_INSTANCES) ? readdirSync(WORKBENCH_INSTANCES).length : 0);
    const effects = () => ({
      preflight: sys.preflight,
      sweep: vi.mocked(saveCrashFolders).mock.calls.length,
      exclude: exclude(),
      handlers: existsSync(join(gproj, "..", "Scripts")),
      standalone: existsSync(standalone),
      records: records(),
    });
    const before = effects();
    const { c, state } = client(exe);
    const t0 = Date.now();
    await expect(c.ensureRunning(gproj)).rejects.toThrow("another wb_launch is starting a Workbench");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(30_000);
    expect(effects()).toEqual(before);
    expect([before.handlers, before.standalone]).toEqual([true, true]);
    expect([state.pid, started_(exe)]).toEqual([undefined, []]);
    rmSync(join(root, "projects", "EnfusionMCP"), { recursive: true });
    expect(first.alive()).toBe(true);
    expect(await holdStart({ script, waitMs: 3_000 })).toBe("busy");
    expect(first.alive()).toBe(true);
    first.close();
  });

  it("two contenders after a holder was killed: one at a time takes it", async () => {
    const marker = join(root, `held-${seq++}`);
    const dead = await holdStart({ script: marking(marker) });
    if (dead === "busy") throw new Error("busy");
    const order: string[] = [];
    const contend = (name: string) =>
      holdStart({ script, waitMs: 60_000 }).then(async (lock) => {
        if (lock === "busy") throw new Error("busy");
        order.push(`${name} in`);
        await pause(1_000);
        order.push(`${name} out`);
        lock.close();
      });
    const both = Promise.all([contend("b"), contend("c")]);
    await pause(4_000);
    expect(order).toEqual([]);
    process.kill(Number(readFileSync(marker, "utf-8")));
    await both;
    const [first, second] = [order[0][0], order[2][0]];
    expect(order).toEqual([`${first} in`, `${first} out`, `${second} in`, `${second} out`]);
  });

  it("killed after the request was sent and before the start: no program is started", async () => {
    const exe = laneExe();
    const marker = join(root, `before-${seq++}`);
    const lock = await holdStart({ script: stuckAt("#before-start", marker) });
    if (lock === "busy") throw new Error("busy");
    const report = lock.spawn({ exe, id: fileId(exe)!, args: [], cwd: gameDir });
    await until(() => existsSync(marker));
    process.kill(Number(readFileSync(marker, "utf-8")));
    expect(await report).toEqual({ kind: "unknown" });
    await pause(1_500);
    expect(started_(exe)).toEqual([]);
  });

  it("killed after it took the request and before it acknowledged it: unknown, not failed", async () => {
    const exe = laneExe();
    const marker = join(root, `taken-${seq++}`);
    const lock = await holdStart({ script: script.replace("[Console]::Out.WriteLine('received')", `[IO.File]::WriteAllText('${marker}', "$PID"); Start-Sleep 60`) });
    if (lock === "busy") throw new Error("busy");
    const report = lock.spawn({ exe, id: fileId(exe)!, args: [], cwd: gameDir });
    await until(() => existsSync(marker));
    process.kill(Number(readFileSync(marker, "utf-8")));
    expect(await report).toEqual({ kind: "unknown" });
  });

  it("A's holder ends after A's last decision: A starts nothing, and B's start still waits the fixed 2 s", async () => {
    const [a, b] = [laneExe(), laneExe()];
    setSleep(b, 20_000);
    const marker = join(root, `held-${seq++}`);
    const first = client(a, marking(marker));
    let resume!: () => void;
    const paused = new Promise<void>((r) => (resume = r));
    let reached = false;
    const real = first.c.startLock;
    first.c.startLock = async () => {
      const lock = await real();
      if (lock === "busy") return lock;
      return { ...lock, spawn: async (r) => ((reached = true), await paused, lock.spawn(r)) };
    };
    const aDone = first.c.ensureRunning(addon("PausedA")).then(() => "", (e: Error) => e.message);
    await until(() => reached);
    process.kill(Number(readFileSync(marker, "utf-8")));
    const second = client(b);
    expect(await second.c.ensureRunning(addon("B"))).toMatchObject({ outcome: "launched" });
    resume();
    expect(await aDone).toContain("Workbench did not start: the start lock holder had ended");
    expect([first.state.pid, started_(a)]).toEqual([undefined, []]);
    expect(second.state.created! - second.state.acquired!).toBeGreaterThanOrEqual(2_000);
  });

  it("the MCP ends right after its start, nobody waiting, the child already gone: the next start is still 2000 ms later", async () => {
    const [a, b] = [laneExe(), laneExe()];
    setSleep(b, 20_000);
    const dead = await mcp({ mode: "spawn-and-die", script, exe: a, cwd: gameDir }).done;
    expect(dead.spawn.kind).toBe("spawned");
    const next = client(b);
    expect(await next.c.ensureRunning(addon("After"))).toMatchObject({ outcome: "launched" });
    expect(next.state.created! - dead.spawn.created).toBeGreaterThanOrEqual(2_000);
  });

  it("killed after it started the child and before it reported: spawn-unknown, no record, no retry, and the child runs", async () => {
    const exe = laneExe();
    setSleep(exe, 30_000);
    const marker = join(root, `after-${seq++}`);
    const { c, state } = client(exe, stuckAt("#after-start", marker));
    let reply!: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;
    registerWbLaunch({ registerTool: (n: string, _d: unknown, h: typeof reply) => { if (n === "wb_launch") reply = h; } } as unknown as McpServer, configFor(exe), c);
    const records = () => (existsSync(WORKBENCH_INSTANCES) ? readdirSync(WORKBENCH_INSTANCES).length : 0);
    const before = records();
    const done = reply({ gprojPath: addon("Unknown") });
    await until(() => existsSync(marker) && started_(exe).length === 1);
    process.kill(Number(readFileSync(marker, "utf-8")));
    const r = await done;
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^\*\*Not ready: spawn outcome unknown\*\*[\s\S]*a Workbench may have started/);
    expect(r.content[0].text).not.toContain("No Workbench was started");
    const pid = Number(started_(exe)[0].split(".").at(-2));
    expect(alive(pid)).toBe(true);
    expect([state.pid, records(), started_(exe).length]).toEqual([undefined, before, 1]);
    expect(existsSync(seenFile(exe, pid))).toBe(true);
  });
});
