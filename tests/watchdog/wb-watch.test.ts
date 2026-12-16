import { describe, it, expect, vi } from "vitest";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { eventLines, watchAlerts } from "../../src/workbench/status.js";
import { alerts, claimWatch, createWatcher, findLogDir, recentStates, runWatcher, watcherAnswers, type WatchDeps, type WatchOpts, type WatchState } from "../../src/watchdog/wb-watch.js";
import type { ProbeSample } from "../../src/watchdog/probe.js";
import { logger } from "../../src/utils/logger.js";

vi.mock("../../src/utils/process.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/process.js")>()), findPids: () => [] }));

const at = (hms: string) => new Date(`2026-10-31T${hms}`).getTime();
const START = at("06:12:43.000");
const EXE = "C:\\Tools\\ArmaReforgerWorkbenchSteamDiag.exe";
const identity = (alive: () => boolean): NonNullable<NonNullable<Parameters<typeof runWatcher>[1]>["identity"]> =>
  async (pid) => alive() ? { state: "present", identity: { pid, created: START, exe: EXE } } : { state: "absent" };
const HERE = { host: "127.0.0.1", port: 5775 };
const CRASH = "------------------------------------\r\n31.10 2026 09:32:55\r\nAssertion failed\r\n\r\nLine: 1287\r\n\r\nReason: Resources are leaking! Check log!\r\n";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "emcp-watch-"));
  const logDir = join(root, "logs", "logs_2026-10-31_06-12-43");
  const stateDir = join(root, "watch");
  mkdirSync(logDir, { recursive: true });
  mkdirSync(stateDir);
  const addon = (name: string, guid: string, deps: string[]) => {
    mkdirSync(join(root, "projects", name, "Scripts", "Game"), { recursive: true });
    writeFileSync(join(root, "projects", name, "addon.gproj"), `GameProject {\n GUID "${guid}"\n Dependencies {\n  ${deps.map((d) => `"${d}"`).join(" ")}\n }\n}`);
    return join(root, "projects", name);
  };
  const test = addon("ExampleMission", "A000000000000001", ["58D0FB3206B6F859", "A000000000000003"]);
  const nav = addon("Navmesh", "A000000000000003", []);
  const other = addon("NotLoaded", "A000000000000002", []);
  const trigger = join(nav, "Scripts", "Game", "Example_BoatRouteData.c");
  for (const f of [trigger, join(other, "Scripts", "Game", "Same.c")]) {
    writeFileSync(f, "class X {}");
    utimesSync(f, at("09:32:52.635") / 1000, at("09:32:52.635") / 1000);
  }
  const fwd = (p: string) => p.replace(/\\/g, "/");
  writeFileSync(join(logDir, "console.log"), [
    `06:12:44.479   ENGINE       : CLI Params: -gproj ${join(test, "addon.gproj")} -addonsDir ${join(root, "projects")} -wbModule WorldEditor`,
    `06:12:44.794    ENGINE       : gproj: '${fwd(join(test, "addon.gproj"))}' guid: 'A000000000000001'`,
    `06:12:44.794    ENGINE       : gproj: '${fwd(join(nav, "addon.gproj"))}' guid: 'A000000000000003'`,
    `06:12:44.794    ENGINE       : gproj: '${fwd(join(other, "addon.gproj"))}' guid: 'A000000000000002'`,
    "06:13:27.050 DEFAULT      : Pending workshop invites request done (1)",
    "",
  ].join("\r\n"));
  const log = (line: string) => appendFileSync(join(logDir, "console.log"), line + "\r\n");
  const clock = { now: at("06:13:30.000") };
  const sample: ProbeSample = { t: 0, alive: true, start: START, ws: 4e9, cpu: 100, wins: [], crs: [], port: null };
  const dismiss = vi.fn(async () => "clicked");
  const opts = (over: Partial<WatchOpts> = {}): WatchOpts => ({
    pid: 19524, owned: false, stateDir, logsRoot: join(root, "logs"), dismiss: "watched", autoRecover: false, recoverAfterMin: 5,
    host: "127.0.0.1", port: 5775, startTime: START, exe: EXE, ...over,
  });
  const watcher = (over: Partial<WatchOpts> = {}) =>
    createWatcher(opts(over), { sample: () => sample, identity: identity(() => sample.alive), now: () => clock.now, dismiss });
  return { root, logDir, stateDir, trigger, log, clock, sample, dismiss, opts, watcher };
}
const leakBox = { hwnd: 7001, cls: "#32770", text: "Assertion Failed", visible: true, hung: false, children: [
  { hwnd: 7002, cls: "Static", text: "Reason: Resources are leaking! Check log!" }, { hwnd: 7003, cls: "Button", text: "&Ignore" },
] };

describe("the dialogs a live watcher answers itself", () => {
  const box = (text: string) => ({ ...leakBox, cls: "Qt683QWindowIcon", text, children: [] });
  const VM = box("Virtual machine exception"), AUTH = box("Script Authorization Required"), OTHER = box("Reload world");
  const RUN = { ...AUTH, children: [{ hwnd: 0, cls: "Text", text: "Allow script 'Scripts/WorkbenchGame/A.c:4'\nto access potentially dangerous\nmethod 'Workbench.RunCmd'?" }] };
  const MAIN = { ...box("World Editor"), hwnd: 1 };
  const run = { pid: 19524, created: START };
  const watched = (over: Partial<WatchOpts> = {}, deps: Partial<WatchDeps> = {}) => {
    const t = setup();
    t.clock.now = Date.now();
    t.sample.wins = [MAIN];
    writeFileSync(join(t.stateDir, "19524.lock"), String(process.pid));
    return { ...t, w: createWatcher(t.opts(over), { sample: () => t.sample, identity: identity(() => true), now: () => t.clock.now, dismiss: t.dismiss, ...deps }) };
  };
  it.each<[string, Partial<WatchOpts>, boolean[]]>([
    ["own run", { owned: true }, [true, true, true]],
    ["another session's run", {}, [true, false, true]],
    ["dismiss owned", { dismiss: "owned" }, [false, false, true]],
    ["authorization off", { owned: true, scriptAuth: "off" }, [true, true, false]],
    ["no dialog controls", { owned: true, noDialogControls: true }, [false, false, false]],
    ["profile mode", { owned: true, profileMode: true }, [false, false, false]],
    ["a lane that may not act", { owned: true, lane: "W2" }, [false, false, false]],
  ])("%s", async (_name, over, expected) => {
    const t = watched(over);
    const answers = () => [leakBox, VM, AUTH].map((w) => watcherAnswers(run, [w], t.stateDir));
    expect(answers()).toEqual([false, false, false]);
    await t.w.tick();
    expect(answers()).toEqual(expected);
    expect(watcherAnswers(run, [OTHER], t.stateDir)).toBe(false);
    expect(watcherAnswers(run, [leakBox, OTHER], t.stateDir)).toBe(false);
    expect(watcherAnswers({ ...run, created: START + 1 }, [leakBox], t.stateDir)).toBe(false);
    rmSync(join(t.stateDir, "19524.lock"));
    expect(answers()).toEqual([false, false, false]);
  });

  it("none when it sees no window of the run, may not act on it, or stopped writing its state", async () => {
    const hidden = watched();
    hidden.sample.wins = [];
    await hidden.w.tick();
    expect(watcherAnswers(run, [leakBox], hidden.stateDir)).toBe(false);
    const foreign = watched({}, { still: async () => false });
    await foreign.w.tick();
    expect(watcherAnswers(run, [leakBox], foreign.stateDir)).toBe(false);
    const stale = watched();
    stale.clock.now -= 31_000;
    await stale.w.tick();
    expect(watcherAnswers(run, [leakBox], stale.stateDir)).toBe(false);
  });

  it("not a request to run a program, except in mode all, nor a dialog it left open", async () => {
    const t = watched();
    await t.w.tick();
    expect(watcherAnswers(run, [RUN], t.stateDir)).toBe(false);
    const all = watched({ scriptAuth: "all" });
    await all.w.tick();
    expect(watcherAnswers(run, [RUN], all.stateDir)).toBe(true);
    const u = watched({}, { dismiss: async () => "refused: no" });
    u.sample.wins = [MAIN, leakBox];
    await u.w.tick();
    expect(watcherAnswers(run, [leakBox], u.stateDir)).toBe(true);
    u.clock.now += 5_000;
    await u.w.tick();
    expect(watcherAnswers(run, [leakBox], u.stateDir)).toBe(false);
    u.sample.wins = [MAIN];
    await u.w.tick();
    expect(watcherAnswers(run, [leakBox], u.stateDir)).toBe(true);
  });
});

describe("watcher main loop", () => {
  it("notes an unread handle once and never dismisses it", async () => {
    const t = setup();
    t.sample.wins = [{ ...leakBox, unread: true }];
    const w = t.watcher();
    await w.tick();
    const st = await w.tick();
    expect(st.actions.filter((s) => s.includes("window 7001"))).toEqual(["DIALOG 06:13:30 PID 19524 window 7001 could not be read as Workbench-owned; not answered"]);
    expect(t.dismiss).not.toHaveBeenCalled();
  });
  it("replays 2026-10-31: busy, blocked by the leak assert with the trigger named, then back to ok; with dismiss owned it never clicks a Workbench it does not own", async () => {
    const t = setup();
    const w = t.watcher({ dismiss: "owned" });
    expect((await w.tick()).state).toBe("ok");

    t.log("09:32:52.901  SCRIPT       : SCRIPT       : Reloading game scripts");
    t.clock.now = at("09:32:53.500");
    let s = await w.tick();
    expect(s.state).toBe("busy");
    expect(s.trigger).toEqual([t.trigger]);

    writeFileSync(join(t.logDir, "crash.log"), CRASH);
    utimesSync(join(t.logDir, "crash.log"), at("09:32:55.800") / 1000, at("09:32:55.800") / 1000);
    t.log("09:32:55.739  RESOURCES    : ThermalProfile system/thermal/thermalProfileTerrainDefault.conf 65 bytes 160");
    t.sample.wins = [leakBox];
    t.clock.now = at("09:32:58.000");
    s = await w.tick();
    expect([s.state, s.kind]).toEqual(["blocked_dialog", "leak_assert"]);
    expect(s.since).toBe(at("09:32:58.000"));
    t.clock.now = at("12:01:00.000");
    s = await w.tick();
    expect(s.dialog?.text).toContain("Resources are leaking!");
    expect(t.dismiss).not.toHaveBeenCalled();

    t.sample.wins = [];
    t.log("12:01:28.636  ENGINE       : Game destroyed.");
    t.clock.now = at("12:01:30.000");
    expect((await w.tick()).state).toBe("busy");
    t.log("12:01:38.153 PROFILING    : Reloading game scripts took: 8925251.756100 ms");
    t.clock.now = at("12:01:40.000");
    s = await w.tick();
    expect(s.state).toBe("ok");
    expect(s.lastLines.at(-1)).toContain("Reloading game scripts took");

    const saved = JSON.parse(readFileSync(join(t.stateDir, "19524.json"), "utf-8")) as WatchState;
    expect(saved.state).toBe("ok");
    const events = readFileSync(join(t.stateDir, "events.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l).state);
    expect(events).toEqual(["ok", "busy", "blocked_dialog", "busy", "ok"]);
  });

  it("clicks Ignore after 5 s in a Workbench it did not start, logs it as a DIALOG event and reports the reload that follows", async () => {
    const t = setup();
    const w = t.watcher();
    t.log("02:14:08.000  SCRIPT       : SCRIPT       : Reloading game scripts");
    t.sample.wins = [leakBox];
    t.clock.now = at("02:14:09.000");
    await w.tick();
    t.clock.now = at("02:14:14.000");
    let s = await w.tick();
    expect(t.dismiss).toHaveBeenCalledExactlyOnceWith(19524, 7001);
    const press = 'DIALOG 02:14:14 PID 19524 Ignore pressed on "Reason: Resources are leaking! Check log! | &Ignore"';
    expect(s.actions).toEqual([press]);
    t.clock.now = at("02:14:19.000");
    await w.tick();
    expect(t.dismiss).toHaveBeenCalledTimes(1);
    t.sample.wins = [];
    t.log("02:14:20.000 PROFILING    : Reloading game scripts took: 12000.0 ms");
    t.clock.now = at("02:14:24.000");
    s = await w.tick();
    expect(s.actions).toEqual([press, "reload finished 02:14:20"]);
    expect(s.state).toBe("ok");
    const logged = readFileSync(join(t.stateDir, "events.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l).action).filter(Boolean);
    expect(logged).toEqual([press, "reload finished 02:14:20"]);
    const dialogs = readFileSync(join(t.stateDir, "events.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.kind === "dialog");
    expect(dialogs.map((e) => e.action)).toEqual([press]);
    expect(eventLines(t.stateDir, { since: 0, offset: 0 }).filter((l) => l.startsWith("DIALOG"))).toEqual([press]);
  });

  it("a refused Ignore press is a DIALOG event too, with the reason", async () => {
    const t = setup();
    t.dismiss.mockResolvedValueOnce("refused: the dialog text changed");
    const w = t.watcher();
    t.sample.wins = [leakBox];
    t.clock.now = at("02:14:09.000");
    await w.tick();
    t.clock.now = at("02:14:14.000");
    const s = await w.tick();
    expect(s.actions).toEqual(["DIALOG 02:14:14 PID 19524 Ignore not pressed: refused: the dialog text changed"]);
    expect(eventLines(t.stateDir, { since: 0, offset: 0 })).toEqual(s.actions);
  });

  it("reports a Qt modal (owner disabled, not a #32770 box) as blocked_dialog other with its title, and never clicks it", async () => {
    const t = setup();
    const w = t.watcher();
    const main = { hwnd: 7100, cls: "Qt683QWindowIcon", text: "World Editor", visible: true, hung: false, owner: 0, ownerEnabled: null, enabled: false };
    const tool = { hwnd: 7102, cls: "Qt683QWindowToolSaveBits", text: "Resource Browser", visible: true, hung: false, owner: 7100, ownerEnabled: false, enabled: false };
    t.sample.wins = [main, tool, { hwnd: 7101, cls: "Qt683QWindowIcon", text: "Validating $MCPParity:Worlds/ScnStub_V1.ent", visible: true, hung: false, owner: 7100, ownerEnabled: false, enabled: true }];
    await w.tick();
    t.clock.now += 12_000;
    const s = await w.tick();
    expect([s.state, s.kind]).toEqual(["blocked_dialog", "other"]);
    expect(s.dialog?.title).toBe("Validating $MCPParity:Worlds/ScnStub_V1.ent");
    expect(t.dismiss).not.toHaveBeenCalled();
    t.sample.wins = [main];
    expect((await w.tick()).state).toBe("ok");
  });

  it("a second watcher on the same PID exits with already watched", async () => {
    const t = setup();
    writeFileSync(join(t.stateDir, "19524.lock"), String(process.ppid));
    const probe = vi.fn();
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await runWatcher(t.opts(), { probe })).toBe(3);
    expect(err).toHaveBeenCalledWith(`already watched by watcher PID ${process.ppid}\n`);
    expect(probe).not.toHaveBeenCalled();
    err.mockRestore();
    writeFileSync(join(t.stateDir, "4242.lock"), "999999");
    expect(await claimWatch(t.stateDir, 4242, () => false)).toEqual({ ok: true });
  });

  it("exits when the Workbench PID is gone, after a final report, and frees the lock", async () => {
    const t = setup();
    const stop = vi.fn();
    let alive = true;
    const code = await runWatcher(t.opts({ logsRoot: undefined }), {
      probe: () => ({ stop }),
      identity: identity(() => alive),
      wait: () => new Promise((r) => setImmediate(() => { alive = false; r(undefined); })),
    });
    expect(code).toBe(0);
    expect(stop).toHaveBeenCalled();
    expect(existsSync(join(t.stateDir, "19524.lock"))).toBe(false);
    expect(JSON.parse(readFileSync(join(t.stateDir, "19524.json"), "utf-8")).state).toBe("exited");
  });

  it("finds the log folder named after the process start, within 3 s", () => {
    const t = setup();
    expect(findLogDir(join(t.root, "logs"), START + 2500)).toBe(t.logDir);
    expect(findLogDir(join(t.root, "logs"), START + 4000)).toBeUndefined();
  });
});

describe("alerts for hooks", () => {
  it("prints each alert once per session", () => {
    const t = setup();
    const st = (state: string, since: number) => ({ pid: 19524, watcherPid: process.pid, owned: false, state, kind: "leak_assert", since, lastLines: [], actions: [], dismiss: "owned", autoRecover: false, updated: since });
    writeFileSync(join(t.stateDir, "19524.json"), JSON.stringify(st("blocked_dialog", at("09:32:58.000"))));
    const out = alerts(t.stateDir, "session-a", "UserPromptSubmit", at("09:40:00.000")) as string;
    expect(JSON.parse(out)).toEqual({ hookSpecificOutput: { hookEventName: "UserPromptSubmit",
      additionalContext: "Workbench PID 19524 blocked by leak_assert since 09:32:58 (7 min). Run wb_watch status for details." } });
    expect(alerts(t.stateDir, "session-a", "PostToolUse", at("09:41:00.000"))).toBe("");
    expect(alerts(t.stateDir, "session-b", "PostToolUse", at("09:41:00.000"))).not.toBe("");
    writeFileSync(join(t.stateDir, "19524.json"), JSON.stringify(st("ok", at("12:01:40.000"))));
    expect(alerts(t.stateDir, "session-a", "PostToolUse", at("12:02:00.000"))).toBe("");
  });
});

describe("automatic watch", () => {
  const events = (dir: string) => readFileSync(join(dir, "events.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));

  it("init saves the first state at once with auto set, and announces the watch once in events.jsonl (not in the report)", () => {
    const t = setup();
    const w = t.watcher({ auto: true, scriptAuth: "all" });
    expect(existsSync(join(t.stateDir, "19524.json"))).toBe(false);
    w.init();
    const saved = JSON.parse(readFileSync(join(t.stateDir, "19524.json"), "utf-8")) as WatchState;
    expect([saved.auto, saved.owned, saved.state, saved.actions]).toEqual([true, false, "unknown", []]);
    expect(events(t.stateDir)).toEqual([{
      t: t.clock.now, pid: 19524, kind: "watch", host: "127.0.0.1", port: 5775, started: START,
      action: "WATCH 06:13:30 PID 19524 attached automatically (not owned: no matching wb_launch record): Ignore on the leak assert, Script Authorization by ENFUSION_SCRIPT_AUTH=all",
    }]);
    expect(eventLines(t.stateDir, { since: 0, offset: 0 })).toHaveLength(1);
    expect(eventLines(t.stateDir, { since: t.clock.now, offset: 0 })).toEqual([]);
  });

  it("an explicit watch has no auto flag and no WATCH event; the mode text defaults to rules", () => {
    const t = setup();
    t.watcher().init();
    expect(JSON.parse(readFileSync(join(t.stateDir, "19524.json"), "utf-8"))).not.toHaveProperty("auto");
    expect(existsSync(join(t.stateDir, "events.jsonl"))).toBe(false);
    const u = setup();
    u.watcher({ auto: true }).init();
    expect(events(u.stateDir)[0].action).toContain("ENFUSION_SCRIPT_AUTH=rules");
  });

  it("runWatcher writes the WATCH event after the claim: one event for a claim, none when another watcher holds the PID (exit 3)", async () => {
    const t = setup();
    const stop = vi.fn();
    let alive = true;
    expect(await runWatcher(t.opts({ auto: true, logsRoot: undefined }), { probe: () => ({ stop }), identity: identity(() => alive), wait: () => new Promise((r) => setImmediate(() => { alive = false; r(undefined); })) })).toBe(0);
    expect(events(t.stateDir).filter((e) => e.kind === "watch")).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(t.stateDir, "19524.json"), "utf-8")).auto).toBe(true);

    const held = setup();
    writeFileSync(join(held.stateDir, "19524.lock"), String(process.ppid));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await runWatcher(held.opts({ auto: true }), { probe: vi.fn() })).toBe(3);
    err.mockRestore();
    expect(existsSync(join(held.stateDir, "events.jsonl"))).toBe(false);
    expect(existsSync(join(held.stateDir, "19524.json"))).toBe(false);
  });
});

describe("watcher keeps its own lock honest and the state after Ignore", () => {
  const run = (t: ReturnType<typeof setup>, over: Parameters<typeof runWatcher>[1]) => runWatcher(t.opts({ logsRoot: undefined }), { probe: () => ({ stop: vi.fn() }), ...over });

  it("a lock rewritten to another PID mid-run: the watcher exits 3 and leaves that lock in place", async () => {
    const t = setup();
    const lock = join(t.stateDir, "19524.lock");
    const stop = vi.fn();
    const code = await runWatcher(t.opts({ logsRoot: undefined }), {
      probe: () => ({ stop }), identity: identity(() => true), wait: () => new Promise((r) => setImmediate(() => { writeFileSync(lock, String(process.ppid)); r(undefined); })),
    });
    expect(code).toBe(3);
    expect(stop).toHaveBeenCalled();
    expect(readFileSync(lock, "utf-8")).toBe(String(process.ppid));
  });

  it("a wrong-kind or deleted lock ends the watch without removing that path", async () => {
    const t = setup();
    const lock = join(t.stateDir, "19524.lock");
    let n = 0;
    const alive = () => n < 3;
    const wait = () => new Promise((r) => setImmediate(() => {
      n++;
      if (n === 1) { rmSync(lock); mkdirSync(lock); }
      if (n === 2) { rmSync(lock, { recursive: true }); writeFileSync(lock, String(process.pid)); }
      r(undefined);
    }));
    expect(await run(t, { identity: identity(alive), wait })).toBe(3);
    expect(n).toBe(1);
    expect(existsSync(lock)).toBe(true);

    const u = setup();
    const gone = join(u.stateDir, "19524.lock");
    expect(await run(u, { identity: identity(() => true), wait: () => new Promise((r) => setImmediate(() => { rmSync(gone); r(undefined); })) })).toBe(3);
  });

  it("a lock that cannot be read at exit is left in place and does not change the return code", async () => {
    const t = setup();
    const lock = join(t.stateDir, "19524.lock");
    let n = 0;
    const alive = () => { if (++n === 2) { rmSync(lock); mkdirSync(lock); } return n < 2; };
    expect(await run(t, { identity: (pid) => pid === process.pid ? identity(() => true)(pid) : identity(alive)(pid), wait: () => new Promise((r) => setImmediate(() => r(undefined))) })).toBe(0);
    expect(existsSync(lock)).toBe(true);
  });

  it("exits with a foreign lock (taken during the last tick): the lock is left; a normal exit deletes its own", async () => {
    const t = setup();
    const lock = join(t.stateDir, "19524.lock");
    expect(await run(t, { identity: identity(() => { writeFileSync(lock, String(process.ppid)); return false; }) })).toBe(0);
    expect(readFileSync(lock, "utf-8")).toBe(String(process.ppid));
    const u = setup();
    expect(await run(u, { identity: identity(() => false) })).toBe(0);
    expect(existsSync(join(u.stateDir, "19524.lock"))).toBe(false);
  });

  it("claimWatch: a malformed lock is held whatever its age", async () => {
    const t = setup();
    const lock = join(t.stateDir, "4242.lock");
    mkdirSync(lock);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect(await claimWatch(t.stateDir, 4242, () => false)).toEqual({ ok: false, by: 0 });
    expect(existsSync(lock)).toBe(true);
    rmSync(lock, { recursive: true });
    writeFileSync(lock, "");
    utimesSync(lock, old, old);
    expect(await claimWatch(t.stateDir, 4242, () => false)).toEqual({ ok: false, by: 0 });
  });

  it("an empty lock (a claim being written) logs 'already watched (lock being written)', not 'watcher PID 0'", async () => {
    const t = setup();
    writeFileSync(join(t.stateDir, "19524.lock"), "");
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await run(t, {})).toBe(3);
    expect(err).toHaveBeenCalledWith("already watched (lock being written)\n");
    err.mockRestore();
  });

  it("after a successful Ignore the state is ok at once and stays ok while crash.log still shows the assert: no blocked line", async () => {
    const t = setup();
    t.sample.port = 19524;
    const w = t.watcher();
    t.log("02:14:08.000  SCRIPT       : SCRIPT       : Reloading game scripts");
    writeFileSync(join(t.logDir, "crash.log"), CRASH);
    utimesSync(join(t.logDir, "crash.log"), at("02:14:08.500") / 1000, at("02:14:08.500") / 1000);
    t.sample.wins = [leakBox];
    t.clock.now = at("02:14:09.000");
    expect((await w.tick()).state).toBe("blocked_dialog");
    expect(watchAlerts(HERE, t.stateDir, t.clock.now)).toContain("blocked by leak_assert");
    t.clock.now = at("02:14:14.000");
    expect((await w.tick()).state).toBe("ok");
    expect(t.dismiss).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(join(t.stateDir, "19524.json"), "utf-8")).state).toBe("ok");
    expect(watchAlerts(HERE, t.stateDir, t.clock.now)).toBe("");
    t.sample.wins = [];
    t.clock.now = at("02:14:19.000");
    expect((await w.tick()).state).not.toBe("blocked_dialog");
    expect(watchAlerts(HERE, t.stateDir, t.clock.now)).toBe("");
  });

  it("a refused Ignore leaves the state blocked", async () => {
    const t = setup();
    t.dismiss.mockResolvedValueOnce("refused: the dialog text changed");
    const w = t.watcher();
    t.log("02:14:08.000  SCRIPT       : SCRIPT       : Reloading game scripts");
    writeFileSync(join(t.logDir, "crash.log"), CRASH);
    utimesSync(join(t.logDir, "crash.log"), at("02:14:08.500") / 1000, at("02:14:08.500") / 1000);
    t.sample.wins = [leakBox];
    t.clock.now = at("02:14:09.000");
    await w.tick();
    t.clock.now = at("02:14:14.000");
    expect((await w.tick()).state).toBe("blocked_dialog");
  });
});

describe("crash folder sweep at attach", () => {
  const events = (dir: string) => readFileSync(join(dir, "events.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  const twoTicks = () => {
    let ticks = 0;
    return { identity: identity(() => ticks < 2), wait: () => new Promise((r) => setImmediate(() => { ticks++; r(undefined); })) };
  };
  const result = (root: string) => ({ saved: [{ folder: "logs_a", dest: join(root, "logs_a") }, { folder: "logs_b", dest: join(root, "logs_b") }], errors: [], capped: false });

  it("runs once after a successful claim and after the first tick, and saved folders give one crash event", async () => {
    const t = setup();
    const crashDir = join(t.root, "Crash Logs");
    const sample = vi.fn(() => t.sample);
    const sweep = vi.fn(() => {
      expect(sample).toHaveBeenCalledTimes(1);
      return result(crashDir);
    });
    expect(await runWatcher(t.opts({ crashDir }), { probe: () => ({ stop: vi.fn() }), sample, sweep, ...twoTicks() })).toBe(0);
    expect(sweep).toHaveBeenCalledTimes(1);
    const crash = events(t.stateDir).filter((e) => e.kind === "crash");
    expect(crash).toHaveLength(1);
    expect(crash[0].action).toMatch(/^SWEEP \d\d:\d\d:\d\d PID 19524: Saved 2 crash folder\(s\) to /);
    expect(crash[0].action.endsWith(crashDir)).toBe(true);
    expect(eventLines(t.stateDir, { since: 0, offset: 0 })).toHaveLength(1);
  });

  it("logs the sweep's errors with logger.warn instead of dropping them", async () => {
    const t = setup();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const sweep = vi.fn(() => ({ saved: [], errors: ["logs_a: a.mdmp unreadable (EBUSY)", "logs_b: not saved after 3 copies: console.log size changed"], capped: false }));
      expect(await runWatcher(t.opts({ crashDir: join(t.root, "Crash Logs") }), { probe: () => ({ stop: vi.fn() }), sweep, ...twoTicks() })).toBe(0);
      expect(warn).toHaveBeenCalledWith("Crash folder sweep: logs_a: a.mdmp unreadable (EBUSY); logs_b: not saved after 3 copies: console.log size changed");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not run after a failed claim", async () => {
    const t = setup();
    writeFileSync(join(t.stateDir, "19524.lock"), String(process.ppid));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const sweep = vi.fn(() => result(t.root));
    expect(await runWatcher(t.opts({ crashDir: join(t.root, "Crash Logs") }), { probe: vi.fn(), sweep })).toBe(3);
    err.mockRestore();
    expect(sweep).not.toHaveBeenCalled();
  });

  it("a throwing sweep does not stop the watcher; the failure is logged and there is no crash event", async () => {
    const t = setup();
    const sweep = vi.fn(() => { throw new Error("boom"); });
    expect(await runWatcher(t.opts({ crashDir: join(t.root, "Crash Logs") }), { probe: () => ({ stop: vi.fn() }), sweep, ...twoTicks() })).toBe(0);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(events(t.stateDir).filter((e) => e.kind === "crash")).toEqual([]);
    expect(events(t.stateDir).some((e) => e.action === "crash folder sweep failed: boom")).toBe(true);
    expect(JSON.parse(readFileSync(join(t.stateDir, "19524.json"), "utf-8")).state).toBe("exited");
  });

  it("saves nothing and logs nothing when nothing was saved or there is no crash folder", async () => {
    const t = setup();
    const none = vi.fn(() => ({ saved: [], errors: [], capped: false }));
    await runWatcher(t.opts({ crashDir: join(t.root, "Crash Logs") }), { probe: () => ({ stop: vi.fn() }), sweep: none, ...twoTicks() });
    const u = setup();
    const silent = vi.fn(() => result(u.root));
    await runWatcher(u.opts(), { probe: () => ({ stop: vi.fn() }), sweep: silent, ...twoTicks() });
    expect(events(t.stateDir).filter((e) => e.kind === "crash")).toEqual([]);
    expect(existsSync(join(u.stateDir, "events.jsonl")) ? events(u.stateDir).filter((e) => e.kind === "crash") : []).toEqual([]);
  });

  it("by default it sweeps its logs root into its crash folder", async () => {
    const t = setup();
    const crashDir = join(t.root, "Crash Logs");
    expect(crashDir.startsWith(tmpdir())).toBe(true);
    mkdirSync(join(t.root, "logs", "logs_2026-10-30_08-00-00"));
    writeFileSync(join(t.root, "logs", "logs_2026-10-30_08-00-00", "crash_1.mdmp"), "old crash");
    expect(await runWatcher(t.opts({ crashDir }), { probe: () => ({ stop: vi.fn() }), ...twoTicks() })).toBe(0);
    expect(readdirSync(crashDir)).toEqual(["logs_2026-10-30_08-00-00"]);
    expect(events(t.stateDir).filter((e) => e.kind === "crash")).toHaveLength(1);
  });
});

describe("settings drift report (profile settings files)", () => {
  const events = (dir: string) => readFileSync(join(dir, "events.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  const conf = (classes: string[]) =>
    ["GameUserSettings {", ...classes.flatMap((c, i) => [` ${c} ${c} "{6AB07B176D3DEE${String(i).padStart(2, "0")}}" {`, "  m_bX 0", " }"]), "}", ""].join("\r\n");
  const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
  function profiles(t: ReturnType<typeof setup>) {
    const game = join(t.root, "game");
    const wb = join(t.root, "wbprofile");
    const gameFile = join(game, "profile", ".save", "app1_x", "settings", "ReforgerGameSettings.conf");
    const wbFile = join(wb, "profile", ".save", "settings", "ReforgerEngineSettings.conf");
    for (const f of [gameFile, wbFile]) mkdirSync(dirname(f), { recursive: true });
    writeFileSync(gameFile, conf(["SCR_VideoSettings", "WCS_EarplugSettings", "CSI_Extra"]));
    writeFileSync(wbFile, conf(["AudioSettings", "GraphicsQualitySettings"]));
    return { roots: [game, wb], gameFile, wbFile, hashes: () => [sha(gameFile), sha(wbFile)] };
  }
  const run = (t: ReturnType<typeof setup>, roots: string[], change?: () => void) => {
    let ticks = 0;
    return runWatcher(t.opts({ logsRoot: undefined, settingsRoots: roots }), {
      probe: () => ({ stop: vi.fn() }), identity: identity(() => ticks < 2),
      wait: () => new Promise((r) => setImmediate(() => { if (++ticks === 1) change?.(); r(undefined); })),
    });
  };
  const settingsEvents = (dir: string) => events(dir).filter((e) => e.kind === "settings");

  it("reports a block missing at exit, once, naming the file and the block; the same blocks in another order give no event", async () => {
    const t = setup();
    const p = profiles(t);
    const changed = () => {
      writeFileSync(p.gameFile, conf(["CSI_Extra", "SCR_VideoSettings", "WCS_EarplugSettings"]));
      writeFileSync(p.wbFile, conf(["AudioSettings"]));
    };
    let after: string[] = [];
    expect(await run(t, p.roots, () => { changed(); after = p.hashes(); })).toBe(0);
    const ev = settingsEvents(t.stateDir);
    expect(ev).toHaveLength(1);
    expect(ev[0].action).toMatch(/^SETTINGS \d\d:\d\d:\d\d .*ReforgerEngineSettings\.conf: blocks gone: GraphicsQualitySettings \(/);
    expect(ev[0].action).not.toContain("ReforgerGameSettings");
    expect(eventLines(t.stateDir, { since: 0, offset: 0 }).filter((l) => l.startsWith("SETTINGS"))).toEqual([ev[0].action]);
    expect(JSON.parse(readFileSync(join(t.stateDir, "19524.json"), "utf-8")).actions).toContain(ev[0].action);
    expect(p.hashes()).toEqual(after);
    expect(Object.values(JSON.parse(readFileSync(join(t.stateDir, "settings.json"), "utf-8")))).toContainEqual(["AudioSettings"]);
  });

  it("an unchanged profile gives no event and changes no file outside the watch dir", async () => {
    const t = setup();
    const p = profiles(t);
    const before = p.hashes();
    expect(await run(t, p.roots)).toBe(0);
    expect(settingsEvents(t.stateDir)).toEqual([]);
    expect(p.hashes()).toEqual(before);
    expect(existsSync(join(t.stateDir, "settings.json"))).toBe(true);
  });

  it("at the next attach, a block lost while nothing watched is reported once against the saved snapshot", async () => {
    const t = setup();
    const p = profiles(t);
    expect(await run(t, p.roots)).toBe(0);
    writeFileSync(p.gameFile, conf(["SCR_VideoSettings", "WCS_EarplugSettings"]));
    expect(await run(t, p.roots)).toBe(0);
    const ev = settingsEvents(t.stateDir);
    expect(ev).toHaveLength(1);
    expect(ev[0].action).toMatch(/ReforgerGameSettings\.conf: blocks gone: CSI_Extra \(/);
    expect(await run(t, p.roots)).toBe(0);
    expect(settingsEvents(t.stateDir)).toHaveLength(1);
  });

  it("missing profile folders give no event and no throw; a snapshot that cannot be saved is noted and the watch ends normally", async () => {
    const t = setup();
    expect(await run(t, [join(t.root, "no-game"), join(t.root, "no-wb")])).toBe(0);
    expect(settingsEvents(t.stateDir)).toEqual([]);

    const u = setup();
    const p = profiles(u);
    mkdirSync(join(u.stateDir, "settings.json"));
    expect(await run(u, p.roots)).toBe(0);
    expect(events(u.stateDir).some((e) => /settings check failed/.test(e.action))).toBe(true);
  });

  it("a watcher started without profile roots checks nothing", async () => {
    const t = setup();
    expect(await run(t, [])).toBe(0);
    expect(existsSync(join(t.stateDir, "settings.json"))).toBe(false);
  });
});

describe("recentStates", () => {
  const NOW = at("12:00:00.000");
  const st = (pid: number, state: string, ago: number) => ({ pid, watcherPid: 1, owned: false, state, since: NOW - ago, lastLines: [], actions: [], dismiss: "watched", autoRecover: false, updated: NOW - ago }) as WatchState;

  it("keeps a crash inside the alert window in the list even when three newer watchers have finished", () => {
    const states = [st(1, "crashed", 20 * 60_000), st(2, "exited", 3 * 60_000), st(3, "exited", 2 * 60_000), st(4, "exited", 60_000), st(5, "ok", 1000)];
    const { shown, hidden } = recentStates(states, NOW);
    expect(shown.map((s) => s.pid).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(hidden).toBe(0);
  });

  it("hides a crash older than the alert window like any other old finished watcher", () => {
    const states = [st(1, "crashed", 40 * 60_000), st(2, "exited", 3 * 60_000), st(3, "exited", 2 * 60_000), st(4, "exited", 60_000)];
    const { shown, hidden } = recentStates(states, NOW);
    expect(shown.map((s) => s.pid).sort()).toEqual([2, 3, 4]);
    expect(hidden).toBe(1);
  });
});
