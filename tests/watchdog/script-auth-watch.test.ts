import { afterAll, describe, it, expect, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pidInstanceFile } from "../../src/utils/instances.js";
import { createWatcher, stamp, type WatchDeps, type WatchOpts } from "../../src/watchdog/wb-watch.js";
import type { LoadSet } from "../../src/watchdog/auth.js";
import type { ProbeSample } from "../../src/watchdog/probe.js";
import { textHash, type WinInfo } from "../../src/watchdog/signals.js";
import { eventLines } from "../../src/workbench/status.js";
import { rmSync } from "../helpers/rm-tree.js";

const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const h = mkdtempSync(join(tmpdir(), "emcp-auth-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const at = (hms: string) => new Date(`2026-10-31T${hms}`).getTime();
const EXE = "C:\\Tools\\ArmaReforgerWorkbenchSteamDiag.exe";
const START = at("06:12:43.000");
const FIND = "Allow script 'Scripts/Game/MCPAuthProbe/MCPAuthProbe_GameCalls.c:32'\nto access potentially dangerous\nmethod 'FileIO.FindFiles'?";
const RUNCMD = "Allow script 'Scripts/WorkbenchGame/MCPAuthProbe/MCPAuthProbe_Plugins.c:43'\nto access potentially dangerous\nmethod 'Workbench.RunCmd'?";
const dialog = (hwnd: number): WinInfo => ({ hwnd, cls: "Qt683QWindowIcon", text: "Script Authorization Required", visible: true, owner: 0, enabled: true });
const withText = (hwnd: number, text: string): WinInfo => ({ ...dialog(hwnd), children: [{ hwnd: 0, cls: "Text", text }] });
const CRASH = "------------------------------------\r\n31.10 2026 09:32:55\r\nAssertion failed\r\n\r\nLine: 1287\r\n\r\nReason: Resources are leaking! Check log!\r\n";

const loaded = (files: Record<string, [string, string]>, extra: Partial<LoadSet> = {}): LoadSet => ({
  find: (p) => (files[p] ? { addon: files[p][0], source: () => files[p][1] } : undefined),
  clones: [], looseRoots: [], ...extra,
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "emcp-auth-"));
  const logDir = join(root, "logs", "logs_2026-10-31_06-12-43");
  const stateDir = join(root, "watch");
  mkdirSync(logDir, { recursive: true });
  mkdirSync(stateDir);
  writeFileSync(join(logDir, "console.log"), "06:12:44.479   ENGINE       : CLI Params: -gproj x\r\n");
  const lock = join(root, "WORKBENCH_LOCK.txt");
  writeFileSync(lock, "owner: someone\r\npid: 19524\r\n");
  const clock = { now: at("06:13:30.000") };
  const sample: ProbeSample = { t: 0, alive: true, start: START, ws: 4e9, cpu: 100, wins: [], crs: [], port: null };
  const shown: Record<number, WinInfo> = {};
  const readAuth = vi.fn(async (_pid: number, hwnd: number) => shown[hwnd]);
  const answer = vi.fn(async (_pid: number, _hwnd: number, _choice: 1 | 2 | 3, _hash: number) => "answered");
  const opts = (over: Partial<WatchOpts> = {}): WatchOpts => ({
    pid: 19524, owned: false, stateDir, logsRoot: join(root, "logs"), dismiss: "watched", autoRecover: false, recoverAfterMin: 5,
    host: "127.0.0.1", port: 5775, exe: EXE, startTime: START, ...over,
  });
  const watcher = (over: Partial<WatchOpts> = {}, { alive, ...deps }: Partial<WatchDeps> & { alive?: () => boolean } = {}) =>
    createWatcher(opts(over), {
      sample: () => sample,
      identity: async (pid) => alive?.() === false ? { state: "absent" } : { state: "present", identity: { pid, created: START, exe: EXE } },
      now: () => clock.now, dismiss: vi.fn(async () => "clicked"),
      readAuth, answer, loadSet: () => loaded({ "Scripts/Game/MCPAuthProbe/MCPAuthProbe_GameCalls.c": ["MCPAuthProbe", "x"] }), ...deps,
    });
  const open = (hwnd: number, text: string) => {
    shown[hwnd] = withText(hwnd, text);
    sample.wins = [dialog(hwnd)];
  };
  const events = () => readFileSync(join(stateDir, "events.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  const lockLines = (): string[] => existsSync(join(stateDir, "events.jsonl"))
    ? events().flatMap((e) => e.kind === "auth" || e.kind === "crash" ? [e.action] : []) : [];
  return { root, logDir, stateDir, lock, clock, sample, readAuth, answer, opts, watcher, open, events, lockLines };
}

describe("Script Authorization in the watcher", () => {
  it.each([
    ["a test addon", "MCPAuthProbe"], ["a user mod", "MyMod"], ["CRF", "Coalition-Reforger-Framework"],
    ["COALITION-Lobby", "COALITION-Lobby"], ["a Workshop mod", "SomeMod_ABCDEF0123456789"], ["vanilla", "ArmaReforger"],
  ])("rules: Yes for a script call from %s, logged in the report and events.jsonl", async (_n, addon) => {
    const t = setup();
    const w = t.watcher({}, { loadSet: () => loaded({ "Scripts/Game/MCPAuthProbe/MCPAuthProbe_GameCalls.c": [addon, ""] }) });
    t.open(9001, FIND);
    const s = await w.tick();
    expect(t.answer).toHaveBeenCalledWith(19524, 9001, 1, textHash(FIND));
    const line = `AUTH 06:13:30 PID 19524 YES script 'Scripts/Game/MCPAuthProbe/MCPAuthProbe_GameCalls.c:32' (${addon}) method 'FileIO.FindFiles' mode rules reason a script in a loaded addon`;
    expect(s.actions.some((a) => a.startsWith(line))).toBe(true);
    expect(s.dialog?.text).toBe("Allow script 'Scripts/Game/MCPAuthProbe/MCPAuthProbe_GameCalls.c:32' to access potentially dangerous method 'FileIO.FindFiles'?");
    expect(t.events().filter((e) => e.kind === "auth").map((e) => e.action.slice(0, line.length))).toEqual([line]);
    expect(t.lockLines().map((l) => l.slice(0, line.length))).toEqual([line]);
  });

  it("rules: No for a script that is in no loaded addon", async () => {
    const t = setup();
    t.open(9001, FIND);
    await t.watcher({}, { loadSet: () => loaded({}) }).tick();
    expect(t.answer).toHaveBeenCalledWith(19524, 9001, 2, textHash(FIND));
    expect(t.lockLines()[0]).toContain("NO script 'Scripts/Game/MCPAuthProbe/MCPAuthProbe_GameCalls.c:32' (not in a loaded addon)");
  });

  it("rules: a program run is left open and named with its command from the source line; it stays reported as blocked after 10 s", async () => {
    const plugin = "MCPAuthProbe_Plugins.c";
    const call = '    Workbench.RunCmd("cmd /c exit 0", true);';
    const path = `Scripts/WorkbenchGame/MCPAuthProbe/${plugin}`;
    const t = setup();
    t.open(9002, RUNCMD);
    const file = `${Array(42).fill("").join("\n")}\n${call}\n`;
    const w = t.watcher({}, { loadSet: () => loaded({ [path]: ["MCPAuthProbe", file] }) });
    await w.tick();
    expect(t.answer).not.toHaveBeenCalled();
    expect(t.lockLines()[0]).toContain(`LEFT OPEN script '${path}:43' (MCPAuthProbe) method 'Workbench.RunCmd' command from the script source: 'cmd /c exit 0' mode rules reason Workbench.RunCmd runs a program`);

    const u = setup();
    u.open(9002, RUNCMD);
    await u.watcher({}, { loadSet: () => loaded({ [path]: ["MCPAuthProbe", `${Array(45).fill("").join("\n")}\n${call}\n`] }) }).tick();
    expect(u.lockLines()[0]).toContain("method 'Workbench.RunCmd' command not readable from source");

    t.clock.now += 12_000;
    const s = await w.tick();
    expect([s.state, s.kind]).toEqual(["blocked_dialog", "script_authorization"]);
    expect(t.answer).not.toHaveBeenCalled();
  });
  it("rules: a dialog that cannot be read, or whose addons cannot be read, is left open", async () => {
    const t = setup();
    t.sample.wins = [dialog(9003)];
    await t.watcher().tick();
    t.open(9004, FIND);
    await t.watcher({}, { loadSet: () => undefined }).tick();
    expect(t.answer).not.toHaveBeenCalled();
    expect(t.lockLines().map((l) => l.includes("LEFT OPEN"))).toEqual([true, true]);
    expect(t.lockLines()[0]).toContain("script (unreadable) method (unreadable)");
  });

  it("all: Yes to All on a program run and on an unreadable dialog", async () => {
    const t = setup();
    t.open(9005, RUNCMD);
    await t.watcher({ scriptAuth: "all" }).tick();
    t.sample.wins = [dialog(9006)];
    await t.watcher({ scriptAuth: "all" }).tick();
    expect(t.answer.mock.calls.map((c) => c[2])).toEqual([3, 3]);
    expect(t.lockLines().map((l) => l.includes("YES TO ALL") && l.includes("mode all"))).toEqual([true, true]);
  });

  it("off, and a scope that leaves the Workbench out, press nothing; owned scope presses an owned Workbench", async () => {
    const t = setup();
    t.open(9007, FIND);
    await t.watcher({ scriptAuth: "off" }).tick();
    await t.watcher({ scriptAuth: "rules", authScope: "never" }).tick();
    await t.watcher({ scriptAuth: "all", authScope: "owned", owned: false }).tick();
    expect(t.answer).not.toHaveBeenCalled();
    expect(t.lockLines()).toHaveLength(3);
    expect(t.lockLines().every((l) => l.includes("LEFT OPEN"))).toBe(true);
    await t.watcher({ scriptAuth: "all", authScope: "owned", owned: true }).tick();
    expect(t.answer.mock.calls.map((c) => c[2])).toEqual([3]);
  });
  it("an automatic, not-owned watcher answers exactly as an explicit watch (authorizeScripts watched): rules gives Yes to a loaded addon, off reports", async () => {
    const t = setup();
    t.open(9001, FIND);
    const s = await t.watcher({ auto: true, scriptAuth: "rules" }).tick();
    expect(t.answer).toHaveBeenCalledExactlyOnceWith(19524, 9001, 1, textHash(FIND));
    expect(s.actions.some((a) => a.startsWith("AUTH 06:13:30 PID 19524 YES "))).toBe(true);

    const u = setup();
    u.open(9001, FIND);
    await u.watcher({ auto: true, scriptAuth: "off" }).tick();
    expect(u.answer).not.toHaveBeenCalled();
    expect(u.lockLines()[0]).toContain("LEFT OPEN");
  });

  it("looks once per dialog window, and stops after 3 automatic answers for one call in 60 s", async () => {
    const t = setup();
    const w = t.watcher();
    t.open(9001, FIND);
    await w.tick();
    await w.tick();
    expect(t.answer).toHaveBeenCalledTimes(1);
    for (const hwnd of [9002, 9003, 9004]) {
      t.open(hwnd, FIND);
      t.clock.now += 2000;
      await w.tick();
    }
    expect(t.answer).toHaveBeenCalledTimes(3);
    expect(t.lockLines().map((l) => l.split(" ")[4])).toEqual(["YES", "YES", "YES", "LEFT"]);
    expect(t.lockLines()[3]).toContain("loop limit");
    t.open(9005, FIND);
    t.clock.now += 70_000;
    await w.tick();
    expect(t.answer).toHaveBeenCalledTimes(4);
  });

  it("a refused press is reported as left open with the script's reason", async () => {
    const t = setup();
    t.open(9001, FIND);
    t.answer.mockResolvedValueOnce("refused: the dialog text changed");
    await t.watcher().tick();
    expect(t.lockLines()[0]).toContain("LEFT OPEN");
    expect(t.lockLines()[0]).toContain("the answer was refused: refused: the dialog text changed");
  });

  it("the lock file is untouched; the next tool result reads the event once", async () => {
    const t = setup();
    t.open(9001, FIND);
    const before = readFileSync(t.lock);
    await t.watcher().tick();
    expect(readFileSync(t.lock)).toEqual(before);
    expect(t.events().some((e) => e.kind === "auth")).toBe(true);
    const cursor = { since: 0, offset: 0 };
    const first = eventLines(t.stateDir, cursor);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(/^AUTH 06:13:30 PID 19524 YES /);
    expect(eventLines(t.stateDir, cursor)).toEqual([]);
    expect(eventLines(join(t.root, "none"), { since: 0, offset: 0 })).toEqual([]);
  });

  it("without the auth deps (a test or an older caller) the dialog is only reported, as before", async () => {
    const t = setup();
    t.open(9001, FIND);
    const s = await createWatcher(t.opts(), { sample: () => t.sample, identity: async (pid) => ({ state: "present", identity: { pid, created: START, exe: EXE } }), now: () => t.clock.now, dismiss: vi.fn() }).tick();
    expect(t.answer).not.toHaveBeenCalled();
    expect(s.actions).toEqual([]);
  });

  it("after an answer in a Workbench that loaded CRF or Lobby, the log has the git status and the diff stat of the gear list, and nothing is restored", async () => {
    const t = setup();
    const clone = join(t.root, "COALITION-Lobby");
    const gear = join(clone, "Configs", "Gearscripts", "GearScriptsConfigList.json");
    mkdirSync(join(clone, "Configs", "Gearscripts"), { recursive: true });
    writeFileSync(gear, '{"files": ["a.conf"]}\n');
    const git = (...a: string[]) => execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "ignore" });
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "one");
    writeFileSync(gear, '{"files": []}\n');
    const before = readFileSync(gear, "utf-8");
    t.open(9001, FIND);
    await t.watcher({}, { loadSet: () => loaded({ "Scripts/Game/MCPAuthProbe/MCPAuthProbe_GameCalls.c": ["COALITION-Lobby", ""] }, { clones: [{ name: "COALITION-Lobby", root: clone }], looseRoots: [clone] }) }).tick();
    const line = t.lockLines()[0];
    expect(line).toMatch(/\[git: COALITION-Lobby: 1 changed files, GearScriptsConfigList\.json .*1 file changed, 1 insertion\(\+\), 1 deletion\(-\)\]/);
    expect(line).toContain("[edds changed in mounted folders, last 5 min: 0]");
    expect(readFileSync(gear, "utf-8")).toBe(before);
    expect(execFileSync("git", ["-C", clone, "status", "--porcelain"], { encoding: "utf-8" })).toContain("GearScriptsConfigList.json");
  });

  it("the press is still logged in the report and events.jsonl when git is not on PATH", async () => {
    const t = setup();
    const clone = join(t.root, "COALITION-Lobby");
    mkdirSync(clone);
    t.open(9001, FIND);
    const path = process.env.PATH;
    process.env.PATH = join(t.root, "no-git-here");
    try {
      await t.watcher({}, { loadSet: () => loaded({ "Scripts/Game/MCPAuthProbe/MCPAuthProbe_GameCalls.c": ["COALITION-Lobby", ""] }, { clones: [{ name: "COALITION-Lobby", root: clone }] }) }).tick();
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
    }
    expect(process.env.PATH).toBe(path);
    expect(t.answer).toHaveBeenCalledOnce();
    const line = t.lockLines()[0];
    expect(line).toContain("YES");
    expect(line).toContain("[git: COALITION-Lobby: git not available (git not found on PATH)]");
    expect(t.events()).toEqual([expect.objectContaining({ kind: "auth", action: line }), expect.objectContaining({ state: "ok" })]);
    expect(eventLines(t.stateDir, { since: 0, offset: 0 })).toHaveLength(1);
  });

  it("counts .edds files changed in the mounted folders in the last 5 minutes", async () => {
    const t = setup();
    const proj = join(t.root, "proj");
    mkdirSync(join(proj, "Textures"), { recursive: true });
    writeFileSync(join(proj, "Textures", "a.edds"), "x");
    writeFileSync(join(proj, "Textures", "old.edds"), "x");
    writeFileSync(join(proj, "Textures", "b.txt"), "x");
    utimesSync(join(proj, "Textures", "old.edds"), Date.now() / 1000 - 3600, Date.now() / 1000 - 3600);
    t.open(9001, FIND);
    t.clock.now = Date.now();
    await t.watcher({}, { loadSet: () => loaded({ "Scripts/Game/MCPAuthProbe/MCPAuthProbe_GameCalls.c": ["P", ""] }, { looseRoots: [proj] }) }).tick();
    expect(t.lockLines()[0]).toContain("[edds changed in mounted folders, last 5 min: 1]");
  });
});

describe("a crash of a watched Workbench", () => {
  function crashed(files: string[]) {
    const t = setup();
    for (const f of files) writeFileSync(join(t.logDir, f), `content of ${f}\n`.repeat(3));
    writeFileSync(join(t.logDir, "crash.log"), CRASH);
    appendFileSync(join(t.logDir, "console.log"), "09:32:55.739  RESOURCES    : last line\r\n");
    utimesSync(join(t.logDir, "crash.log"), at("09:32:55.800") / 1000, at("09:32:55.800") / 1000);
    t.clock.now = at("09:33:00.000");
    return t;
  }
  const crashDirOf = (t: ReturnType<typeof setup>) => join(t.root, "Workbench Crash Logs");

  it("N-1: Workbench watcher refuses a linked crash destination in MCP home", async (ctx) => {
    const t = crashed(["script.log", "error.log"]);
    ctx.onTestFinished(() => rmSync(t.root, { recursive: true, force: true }));
    const outside = crashDirOf(t);
    mkdirSync(outside);
    writeFileSync(join(outside, "sentinel"), "keep");
    const mcpHome = join(home, ".enfusion-mcp");
    mkdirSync(mcpHome, { recursive: true });
    const crashDir = join(mcpHome, "wb-crash-link");
    symlinkSync(outside, crashDir, "junction");
    await t.watcher({ crashDir }, { alive: () => false }).tick();
    expect(t.lockLines()[0]).toContain(crashDir);
    expect(t.lockLines()[0]).toMatch(/copied 0 files.*refused:.*link/);
    expect(readdirSync(outside)).toEqual(["sentinel"]);
    expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("keep");
  });

  it.each([false, true])("N-1: Workbench watcher keeps a plain existing in-home copy (outside alias: %s)", async (alias) => {
    const t = crashed(["script.log"]);
    onTestFinished(() => rmSync(t.root, { recursive: true, force: true }));
    const crashDir = join(home, ".enfusion-mcp", `wb-crashes-${alias}`);
    const dest = join(crashDir, `${stamp(t.clock.now)}_19524`);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "console.log"), "previous copy");
    const configured = alias ? join(t.root, "alias") : crashDir;
    if (alias) symlinkSync(crashDir, configured, "junction");
    await t.watcher({ crashDir: configured }, { alive: () => false }).tick();
    const win = process.platform === "win32";
    expect(t.lockLines()[0]).toContain(`copied ${win ? 3 : 1} files`);
    expect(readFileSync(join(dest, "console.log"), "utf8")).toBe("previous copy");
    if (win) expect(readFileSync(join(dest, "crash.log"))).toEqual(readFileSync(join(t.logDir, "crash.log")));
    else expect(existsSync(join(dest, "crash.log"))).toBe(false);
  });

  it.skipIf(process.platform !== "win32")("I1: Workbench watcher refuses a linked run below an outside alias into MCP home", async (ctx) => {
    const t = crashed(["script.log"]);
    ctx.onTestFinished(() => rmSync(t.root, { recursive: true, force: true }));
    const inside = join(home, ".enfusion-mcp", "wb-alias");
    const outside = crashDirOf(t);
    const alias = join(t.root, "alias");
    mkdirSync(inside, { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "sentinel"), "keep");
    symlinkSync(inside, alias, "junction");
    symlinkSync(outside, join(inside, `${stamp(t.clock.now)}_19524`), "junction");
    await t.watcher({ crashDir: alias }, { alive: () => false }).tick();
    expect(t.lockLines()[0]).toMatch(/copied 0 files.*refused:.*link/);
    expect(readdirSync(outside)).toEqual(["sentinel"]);
    expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("keep");
  });

  it("reports at once and copies crash.log, the dump and the log files without reporter cleanup", async () => {
    const t = crashed(["a.mdmp", "script.log", "error.log"]);
    const originals = readdirSync(t.logDir).map((n) => [n, readFileSync(join(t.logDir, n), "utf-8")]);
    const w = t.watcher({ crashDir: crashDirOf(t) }, { alive: () => false });
    const s = await w.tick();

    expect([s.state, s.kind]).toEqual(["crashed", "Resources are leaking! Check log!"]);
    const dest = join(crashDirOf(t), `${stamp(t.clock.now)}_19524`);
    expect(readdirSync(dest).sort()).toEqual(["a.mdmp", "console.log", "crash.log", "error.log", "script.log"]);
    for (const [n, text] of originals) expect(readFileSync(join(t.logDir, n as string), "utf-8")).toBe(text);
    for (const n of readdirSync(dest)) expect(readFileSync(join(dest, n), "utf-8")).toBe(readFileSync(join(t.logDir, n), "utf-8"));

    const line = t.lockLines()[0];
    expect(line).toMatch(/^CRASH 09:33:00 PID 19524 reason Resources are leaking! Check log! copied 5 files to .*Workbench Crash Logs.* \(crash\.log \d+ bytes, console\.log \d+ bytes, error\.log \d+ bytes, script\.log \d+ bytes, a\.mdmp \d+ bytes\) CrashReporter not ended \(manual handoff\)/);
    expect(t.events().filter((e) => e.kind === "crash")).toHaveLength(1);
    expect(s.actions.some((a) => a.startsWith("CRASH "))).toBe(true);
    expect(JSON.parse(readFileSync(join(t.stateDir, "19524.json"), "utf-8")).state).toBe("crashed");
  });

  it("an automatic watcher whose Workbench was never shown owned: logs copied, no CrashReporter ended, and it says so", async () => {
    const t = crashed(["script.log", "error.log"]);
    await t.watcher({ auto: true, owned: false, crashDir: crashDirOf(t) }, { alive: () => false }).tick();
    expect(readdirSync(join(crashDirOf(t), `${stamp(t.clock.now)}_19524`)).sort()).toEqual(["console.log", "crash.log", "error.log", "script.log"]);
    expect(t.lockLines()[0]).toContain("CrashReporter not ended (manual handoff)");
  });

  it.skipIf(process.platform !== "win32").each([true, false])("an explicit attributed log still reports a crash (profile mode: %s)", async (profileMode) => {
    const t = crashed(["script.log", "error.log"]);
    onTestFinished(() => rmSync(t.root, { recursive: true, force: true }));
    const before = readFileSync(t.lock);
    const logsRoot = join(t.root, "logs");
    const { dev, ino } = statSync(logsRoot, { bigint: true });
    const exe = join(t.root, "Fixture.exe");
    const owner = { pid: 919, created: START - 5000 };
    const ownerProfile = profileMode ? "a" : undefined;
    writeFileSync(exe, "");
    writeFileSync(join(logsRoot, ".emcp-lane"), "W2 logsDir\n");
    writeFileSync(pidInstanceFile(t.root, 19524), JSON.stringify({
      kind: "workbench", name: "Fixture", pid: 19524, created: START, startedAt: START, port: 5775, profile: ownerProfile, lane: "W2",
      exe, logsDir: t.logDir, runNonce: "a".repeat(32), ownerPid: owner.pid, ownerCreated: owner.created, ownerStartedAt: owner.created,
    }));
    const s = await t.watcher(
      { profileMode, ownerProfile, lane: "W2", owner, exe, logsId: `${dev}:${ino}`, crashDir: crashDirOf(t) },
      { alive: () => false, instances: t.root }
    ).tick();
    expect(s).toMatchObject({ state: "crashed", logDir: t.logDir });
    expect(s.lastLines.join("\n")).toContain("last line");
    const crashes = t.events().filter((e) => e.kind === "crash");
    expect(crashes).toHaveLength(1);
    if (profileMode) {
      expect(crashes[0].action).toBe("CRASH 09:33:00 PID 19524: crash copy and CrashReporter cleanup not run in profile mode");
      expect(existsSync(crashDirOf(t))).toBe(false);
    } else {
      expect(readdirSync(join(crashDirOf(t), `${stamp(t.clock.now)}_19524`)).sort()).toEqual(["console.log", "crash.log", "error.log", "script.log"]);
    }
    expect(readFileSync(t.lock)).toEqual(before);
  });

  it("outside profile mode the crash line does not touch the lock file either", async () => {
    const t = crashed(["script.log", "error.log"]);
    const before = readFileSync(t.lock, "utf-8");
    await t.watcher({ profileMode: false, crashDir: crashDirOf(t) }, { alive: () => false }).tick();
    const after = readFileSync(t.lock, "utf-8");
    expect(after).toBe(before);
  });

  it("says what is missing: no error.log, no dump", async () => {
    const t = crashed(["script.log"]);
    await t.watcher({ crashDir: crashDirOf(t) }, { alive: () => false }).tick();
    const line = t.lockLines()[0];
    expect(line).toContain("copied 3 files");
    expect(line).toContain("missing error.log, *.mdmp CrashReporter not ended (manual handoff)");
  });

  it("a copy already in the crash folder is kept, and the run is handled once", async () => {
    const t = crashed(["script.log", "error.log"]);
    const kill = vi.fn();
    const w = t.watcher({ crashDir: crashDirOf(t) }, { alive: () => false });
    await w.tick();
    const dest = join(crashDirOf(t), `${stamp(t.clock.now)}_19524`);
    const size = statSync(join(dest, "crash.log")).size;
    await w.tick();
    expect(statSync(join(dest, "crash.log")).size).toBe(size);
    expect(t.lockLines()).toHaveLength(1);
  });

  it("with no crash folder set nothing is copied, and a Workbench that exited normally is not a crash", async () => {
    const t = crashed([]);
    await t.watcher({}, { alive: () => false }).tick();
    expect(t.lockLines()[0]).toContain("copied 0 files to (no folder) missing no crash logs folder is set");
    expect(existsSync(crashDirOf(t))).toBe(false);

    const n = setup();
    appendFileSync(join(n.logDir, "console.log"), "09:32:55.739  RESOURCES    : ResourceDB: saving cache\r\n");
    n.clock.now = at("09:33:00.000");
    const s = await n.watcher({ crashDir: crashDirOf(n) }, { alive: () => false }).tick();
    expect(s.state).toBe("exited");
    expect(n.lockLines()).toEqual([]);
  });
});

describe("Virtual machine exception in the watcher", () => {
  const vm = (hwnd: number): WinInfo => ({ hwnd, cls: "Qt683QWindowIcon", text: "Virtual machine exception", visible: true, owner: 7, ownerEnabled: false, enabled: true });

  it("presses Ignore once in a Workbench this server started, and logs it", async () => {
    const t = setup();
    t.sample.wins = [vm(9101)];
    const w = t.watcher({ owned: true });
    const s = await w.tick();
    expect(t.answer).toHaveBeenCalledWith(19524, 9101, 4, 0);
    expect(s.actions.some((a) => a.includes('Ignore pressed on "Virtual machine exception"'))).toBe(true);
    await w.tick();
    expect(t.answer).toHaveBeenCalledTimes(1);
  });

  it.each([["not owned", { owned: false }], ["profile mode", { owned: true, profileMode: true }]] as const)("leaves it open when %s", async (_n, over) => {
    const t = setup();
    t.sample.wins = [vm(9102)];
    await t.watcher(over).tick();
    expect(t.answer).not.toHaveBeenCalled();
  });
});
