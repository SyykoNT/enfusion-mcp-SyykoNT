import { describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Config } from "../../src/config.js";
import { answerAction, registerWbWatch, watchAction, type WatchArgs, type WatchToolDeps } from "../../src/tools/wb-watch-tool.js";
import { formatConnectionStatus, watchAlerts } from "../../src/workbench/status.js";
import { alertLine, alerts, autoBlocked, formatReport, type WatchState } from "../../src/watchdog/wb-watch.js";
import { profileRoots } from "../../src/watchdog/settings-drift.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-wt-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
const spawnDetached = vi.hoisted(() => vi.fn((_exe: string, _args: string[], _cwd: string, _log?: string) => 1234));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  spawnDetached,
  processInfo: (pid: number) => ({ pid, ppid: 1, cmd: "\"C:\\Tools\\Workbench\\ArmaReforgerWorkbenchSteamDiag.exe\" -gproj x", created: 1 }),
  readProcessIdentity: async (pid: number) => ({ state: "present", identity: { pid, created: 2, exe: "C:\\Tools\\Workbench\\ArmaReforgerWorkbenchSteamDiag.exe" } }),
}));

const at = (hms: string) => new Date(`2026-10-31T${hms}`).getTime();
const WB = "\"C:\\Program Files (x86)\\Steam\\steamapps\\common\\Arma Reforger Tools\\Workbench\\ArmaReforgerWorkbenchSteamDiag.exe\" -gproj x";
const stateText = (over: Partial<WatchState> = {}) => JSON.stringify({
  pid: 19524, watcherPid: 600, owned: false, state: "ok", since: 1, updated: 1,
  dismiss: "watched", autoRecover: false, lastLines: [], actions: [], ...over,
});

function deps(over: Partial<WatchToolDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "emcp-wt-"));
  const procs: Record<number, string> = { 19524: WB, 600: "node.exe C:\\x\\dist\\watchdog\\wb-watch.js --pid 19524", 4242: "notepad.exe" };
  const d: WatchToolDeps = {
    stateDir: dir,
    proc: (pid) => (procs[pid] ? { pid, ppid: 1, cmd: procs[pid], created: at("06:12:43.000"), exe: process.execPath } : undefined),
    owned: () => false,
    alive: (pid) => pid === 600 || pid === 19524,
    start: vi.fn(() => 700),
    kill: vi.fn(),
    identity: async () => ({ state: "absent" }),
    base: { host: "127.0.0.1", port: 5775 },
    ...over,
  };
  return d;
}

describe("wb_watch start", () => {
  it.skipIf(process.platform !== "win32")("attaches a watcher to a Workbench this MCP did not start: Ignore on the leak assert by default, no recovery", async () => {
    const d = deps();
    const r = await watchAction({ action: "start", pid: 19524, autoRecover: true }, d);
    expect(r.isError).toBeUndefined();
    expect(r.text).toBe("Watching Workbench PID 19524 (not owned: never closed or killed) with watcher PID 700. dismissLeakAssert = watched, authorizeScripts = watched. autoRecover only observes and reports when manual action is needed. Check it with wb_watch status.");
    expect(d.start).toHaveBeenCalledWith(expect.objectContaining({ pid: 19524, owned: false, autoRecover: false, dismiss: "watched", startTime: at("06:12:43.000"), exe: process.execPath }));
  });

  it.each(["ArmaReforgerSteam.exe", "ArmaReforgerServerDiag.exe", undefined])("refuses %s without a lane hint", async (cmd) => {
    const d = deps({ proc: (pid) => cmd ? { pid, cmd, created: 1, ppid: 1 } : undefined });
    expect(await watchAction({ action: "start", pid: 4242 }, d)).toEqual({ text: "PID 4242 is not a Workbench process.", isError: true });
    expect(d.start).not.toHaveBeenCalled();
  });

  it("refuses a PID that is not Workbench, and a second watcher", async () => {
    const d = deps();
    expect(await watchAction({ action: "start", pid: 4242 }, d)).toEqual({ text: "PID 4242 is not a Workbench process.", isError: true });
    writeFileSync(join(d.stateDir, "19524.lock"), "600");
    expect(await watchAction({ action: "start", pid: 19524 }, d)).toEqual({ text: "already watched by watcher PID 600", isError: true });
    expect(d.start).not.toHaveBeenCalled();
  });

  it("caller arguments cannot make a Workbench owned", async () => {
    const d = deps();
    await watchAction({ action: "start", pid: 19524, adopt: true, owner: "Example Tester", autoRecover: true } as WatchArgs, d);
    const started = vi.mocked(d.start).mock.calls[0][0];
    expect(started).toMatchObject({ owned: false, autoRecover: false });
    expect(started).not.toHaveProperty("owner");

  });

  it("passes dismissLeakAssert never through", async () => {
    const d = deps();
    expect((await watchAction({ action: "start", pid: 19524, dismissLeakAssert: "never" }, d)).text).toContain("dismissLeakAssert = never");
    expect(d.start).toHaveBeenCalledWith(expect.objectContaining({ dismiss: "never" }));
  });
});

describe("wb_watch stop", () => {
  it.skipIf(process.platform !== "win32")("ends only a real watcher and clears its files", async () => {
    const d = deps();
    writeFileSync(join(d.stateDir, "19524.lock"), "600");
    writeFileSync(join(d.stateDir, "19524.json"), stateText());
    expect((await watchAction({ action: "stop", pid: 19524 }, d)).text).toBe("Stopped watcher PID 600 for Workbench PID 19524.");
    expect(d.kill).toHaveBeenCalledWith({ pid: 600, created: at("06:12:43.000"), exe: process.execPath });
    expect(existsSync(join(d.stateDir, "19524.json"))).toBe(false);
    writeFileSync(join(d.stateDir, "19524.lock"), "19524");
    expect((await watchAction({ action: "stop", pid: 19524 }, d)).isError).toBe(true);
    expect(d.kill).toHaveBeenCalledTimes(1);
  });

  it("T1 finding 1: a live wb-watch lock holder is not killed when the state names another watcher or its --pid is another Workbench", async () => {
    const procs: Record<number, string> = {
      19524: WB, 600: "node.exe C:\\x\\dist\\watchdog\\wb-watch.js --pid 19524", 601: "node.exe C:\\x\\dist\\watchdog\\wb-watch.js --pid 195240",
    };
    const d = deps({ alive: (pid) => pid in procs, proc: (pid) => (procs[pid] ? { pid, ppid: 1, cmd: procs[pid], created: 1 } : undefined) });
    writeFileSync(join(d.stateDir, "19524.lock"), "600");
    writeFileSync(join(d.stateDir, "19524.json"), stateText({ watcherPid: 650, auto: true }));
    expect(await watchAction({ action: "stop", pid: 19524 }, d)).toEqual({ text: "PID 600 holds the watch lock for 19524 but is not its watcher. Not stopped; check wb_watch status.", isError: true });
    expect(await watchAction({ action: "start", pid: 19524 }, d)).toEqual({ text: "already watched by watcher PID 600", isError: true });
    writeFileSync(join(d.stateDir, "19524.lock"), "601");
    writeFileSync(join(d.stateDir, "19524.json"), stateText({ watcherPid: 601, auto: true }));
    expect((await watchAction({ action: "stop", pid: 19524 }, d)).isError).toBe(true);
    expect((await watchAction({ action: "start", pid: 19524 }, d)).text).toBe("already watched by watcher PID 601");
    expect(d.kill).not.toHaveBeenCalled();
    expect(d.start).not.toHaveBeenCalled();
  });
});

describe("status line and reports", () => {
  const st = (state: WatchState["state"], over: Partial<WatchState> = {}): WatchState => ({
    pid: 19524, watcherPid: process.pid, owned: false, state, since: at("09:32:58.000"), lastLines: [], actions: [],
    dismiss: "owned", autoRecover: false, updated: at("09:32:58.000"), ...over,
  });
  const now = at("12:01:00.000");

  it.each([
    ["blocked_dialog", { kind: "leak_assert" }, "Workbench PID 19524 blocked by leak_assert since 09:32:58 (2 h 28 min)"],
    ["not_responding", {}, "Workbench PID 19524 not responding since 09:32:58 (2 h 28 min)"],
    ["stalled", {}, "Workbench PID 19524 stalled (script reload not finished, no log line for 10 min) since 09:32:58 (2 h 28 min)"],
    ["crashed", { crash: { reason: "Resources are leaking! Check log!" } }, "Workbench PID 19524 crashed at 09:32:58: Resources are leaking! Check log!"],
  ] as const)("%s", (state, over, line) => {
    expect(alertLine(st(state, over), now)).toBe(line);
  });

  it("the footer adds one line only while a watcher reports trouble", () => {
    const d = deps();
    const id = { host: "127.0.0.1", port: 5775, started: 1 };
    const here = { host: "127.0.0.1", port: 5775 };
    const client = { state: { connected: true, mode: "edit" }, watchScope: here } as unknown as WorkbenchClient;
    expect(formatConnectionStatus(client, d.stateDir)).toBe("\n\n---\n`Workbench: edit mode`");
    writeFileSync(join(d.stateDir, "19524.json"), JSON.stringify(st("ok", id)));
    expect(watchAlerts(here, d.stateDir, now)).toBe("");
    writeFileSync(join(d.stateDir, "19524.json"), JSON.stringify(st("blocked_dialog", { kind: "leak_assert", ...id })));
    expect(watchAlerts(here, d.stateDir, now)).toBe("\n`Watchdog: Workbench PID 19524 blocked by leak_assert since 09:32:58 (2 h 28 min). Run wb_watch status.`");
    writeFileSync(join(d.stateDir, "19524.json"), JSON.stringify(st("blocked_dialog", { watcherPid: 999999, ...id })));
    expect(watchAlerts(here, d.stateDir, now)).toBe("");
  });

  it("the report names the dialog, the open reload, the trigger and what was done", () => {
    const r = formatReport(st("blocked_dialog", {
      kind: "leak_assert", dialog: { title: "Assertion Failed", text: "Reason: Resources are leaking! Check log! | &Ignore" },
      reloadOpenSince: at("09:32:52.901"), trigger: ["C:\\p\\Example_BoatRouteData.c"],
    }), now);
    expect(r).toContain("Workbench PID 19524 (not owned): BLOCKED by dialog (leak_assert) since 09:32:58 (2 h 28 min)");
    expect(r).toContain("open operation: script reload started 09:32:52, not finished");
    expect(r).toContain("likely trigger: C:\\p\\Example_BoatRouteData.c");
    expect(r).toContain("actions: none (dismissLeakAssert = owned; this PID is not owned)");
    expect(r).toContain("never Abort or Retry");
  });

  it("the report says an automatic watch was attached automatically; an explicit one says nothing extra", () => {
    expect(formatReport(st("ok", { auto: true }), now)).toContain("Workbench PID 19524 (not owned, attached automatically): OK since");
    expect(formatReport(st("ok"), now)).toContain("Workbench PID 19524 (not owned): OK since");
  });

  it("status lists the reports and says when a watcher is gone", async () => {
    const d = deps();
    expect((await watchAction({ action: "status" }, d)).text).toMatch(/^No Workbench is watched/);
    writeFileSync(join(d.stateDir, "19524.json"), JSON.stringify(st("busy", { watcherPid: 999999 })));
    writeFileSync(join(d.stateDir, "1.json"), "{broken");
    const text = (await watchAction({ action: "status" }, d)).text;
    expect(text).toContain("WATCHER DEAD (last state BUSY at 09:32:58)");
    expect(text).toMatch(/watch state malformed: .*1\.json/);
  });

  it.each([
    ["actions", undefined], ["lastLines", undefined], ["lastLines", ["valid line", 1]], ["trigger", 1],
    ["crashReporters", [1]], ["dialog", "x"], ["crash", 1],
  ])("Z2: status skips a watch state with invalid %s (%j)", async (field, value) => {
    const d = deps();
    const path = join(d.stateDir, "19524.json");
    writeFileSync(path, JSON.stringify({ ...st("blocked_dialog"), [field]: value }));
    const text = (await watchAction({ action: "status" }, d)).text;
    expect(text).toBe(["actions", "lastLines"].includes(field) ? `watch state malformed: ${path}` : "");
  });

  it("machine-wide status names the actual malformed file, not its payload PID", async () => {
    const d = deps();
    const path = join(d.stateDir, "4040.json");
    writeFileSync(path, JSON.stringify({ ...st("blocked_dialog", { pid: 303 }), actions: 1 }));
    expect((await watchAction({ action: "status" }, d)).text).toBe(`watch state malformed: ${path}`);
  });

  it("Z2: status prints a long well-typed log tail", async () => {
    const d = deps();
    const lastLines = Array<string>(200_000).fill("log line");
    lastLines[lastLines.length - 1] = "final log line";
    writeFileSync(join(d.stateDir, "19524.json"), JSON.stringify(st("exited", { lastLines })));
    const { text } = await watchAction({ action: "status" }, d);
    expect(text).toContain("last log lines:\n    log line");
    expect(text).toContain("\n    final log line\n  actions:");
  });

  it("Z2: the alerts hook skips malformed states without dropping valid alerts", () => {
    const d = deps();
    writeFileSync(join(d.stateDir, "19524.json"), JSON.stringify(st("blocked_dialog", { kind: "valid dialog" })));
    writeFileSync(join(d.stateDir, "19525.json"), JSON.stringify({ ...st("blocked_dialog", { pid: 19525 }), actions: 1 }));
    const text = alerts(d.stateDir, "test", "PostToolUse", now, () => true);
    expect(text).toContain("PID 19524 blocked by valid dialog");
    expect(text).not.toContain("19525");
  });

  it("status lists live watchers and the newest finished ones, then counts the older finished ones", async () => {
    const d = deps({ alive: (pid) => pid === process.pid });
    const put = (pid: number, state: WatchState["state"], updated: number) => writeFileSync(join(d.stateDir, pid + ".json"), JSON.stringify(st(state, { pid, updated })));
    put(100, "ok", at("01:00:00.000"));
    for (let i = 0; i < 5; i++) put(200 + i, "exited", at("0" + (2 + i) + ":00:00.000"));
    put(300, "crashed", at("08:00:00.000"));
    const text = (await watchAction({ action: "status" }, d)).text;
    expect(text).toContain("Workbench PID 100 (not owned): OK");
    for (const pid of [204, 203, 300]) expect(text).toContain("Workbench PID " + pid + " ");
    for (const pid of [200, 201, 202]) expect(text).not.toContain("Workbench PID " + pid + " ");
    expect(text).toContain("and 3 older finished watchers (exited or crashed) not shown");
  });
});

describe("automatic watchers: replace, refuse, stop and noauto", () => {
  const autoState = (d: WatchToolDeps, auto: boolean) => {
    writeFileSync(join(d.stateDir, "19524.lock"), "600");
    writeFileSync(join(d.stateDir, "19524.json"), stateText({ auto }));
  };
  const alive = (pid: number) => [600, 700, 800, 19524].includes(pid);

  it.skipIf(process.platform !== "win32")("an explicit start replaces an automatic watcher: kills it, starts the new one, sees the new lock, writes no noauto", async () => {
    const d = deps({ alive, settleMs: 50 });
    d.start = vi.fn(() => {
      writeFileSync(join(d.stateDir, "19524.lock"), "700");
      return 700;
    });
    autoState(d, true);
    const r = await watchAction({ action: "start", pid: 19524 }, d);
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain("Replaced the automatic watcher PID 600 with watcher PID 700.");
    expect(d.kill).toHaveBeenCalledExactlyOnceWith({ pid: 600, created: at("06:12:43.000"), exe: process.execPath });
    expect(d.start).toHaveBeenCalledOnce();
    expect(vi.mocked(d.start).mock.calls[0][0]).not.toHaveProperty("auto");
    expect(existsSync(join(d.stateDir, "19524.json"))).toBe(false);
    expect(existsSync(join(d.stateDir, "19524.noauto"))).toBe(false);
  });

  it("a watcher that is not automatic is still refused and left alone", async () => {
    const d = deps({ alive });
    autoState(d, false);
    expect(await watchAction({ action: "start", pid: 19524 }, d)).toEqual({ text: "already watched by watcher PID 600", isError: true });
    expect(d.kill).not.toHaveBeenCalled();
    expect(d.start).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "win32")("another watcher took the PID first: the reply names it neutrally (T1 finding 2)", async () => {
    const d = deps({ alive, settleMs: 50 });
    d.start = vi.fn(() => {
      writeFileSync(join(d.stateDir, "19524.lock"), "800");
      return 700;
    });
    autoState(d, true);
    const r = await watchAction({ action: "start", pid: 19524 }, d);
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Stopped the automatic watcher PID 600, but another watcher (PID 800) took Workbench PID 19524 first; check wb_watch status.");
  });

  it("the automatic attach (internal flag) starts a not-owned watcher with --auto, an owned one without, and never replaces a watcher", async () => {
    const d = deps();
    await watchAction({ action: "start", pid: 19524 }, d, { auto: true });
    expect(d.start).toHaveBeenLastCalledWith(expect.objectContaining({ owned: false, auto: true, dismiss: "watched", authScope: "watched", autoRecover: false }));
    const o = deps({ owned: () => true });
    await watchAction({ action: "start", pid: 19524 }, o, { auto: true });
    expect(vi.mocked(o.start).mock.calls[0][0]).not.toHaveProperty("auto");
    const p = deps({ proc: () => undefined });
    const proc = { pid: 19524, ppid: 1, cmd: WB, created: at("06:12:43.000") };
    expect((await watchAction({ action: "start", pid: 19524 }, p, { auto: true, proc })).isError).toBeUndefined();
    const r = deps({ alive });
    autoState(r, true);
    expect((await watchAction({ action: "start", pid: 19524 }, r, { auto: true })).isError).toBe(true);
    expect(r.kill).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "win32")("stop writes the Workbench start time to <pid>.noauto before it kills the watcher; a later start removes it", async () => {
    const d = deps();
    const file = join(d.stateDir, "19524.noauto");
    const seen: string[] = [];
    d.kill = vi.fn(() => {
      seen.push(existsSync(file) ? readFileSync(file, "utf-8") : "no file at kill time");
    });
    writeFileSync(join(d.stateDir, "19524.lock"), "600");
    writeFileSync(join(d.stateDir, "19524.json"), stateText());
    await watchAction({ action: "stop", pid: 19524 }, d);
    expect(seen).toEqual([String(at("06:12:43.000"))]);
    expect(autoBlocked(d.stateDir, 19524, at("06:12:43.000") + 9_000)).toBe(true);
    await watchAction({ action: "start", pid: 19524 }, d);
    expect(existsSync(file)).toBe(false);
  });

  it("autoBlocked is true only for the same Workbench run", () => {
    const d = deps();
    expect(autoBlocked(d.stateDir, 19524, at("06:12:43.000"))).toBe(false);
    writeFileSync(join(d.stateDir, "19524.noauto"), String(at("06:12:43.000")));
    expect(autoBlocked(d.stateDir, 19524, at("06:12:43.000"))).toBe(true);
    expect(autoBlocked(d.stateDir, 19524, at("06:12:43.000") - 10_000)).toBe(true);
    expect(autoBlocked(d.stateDir, 19524, at("06:12:43.000") + 10_001)).toBe(false);
    expect(autoBlocked(d.stateDir, 4242, at("06:12:43.000"))).toBe(false);
  });

  it.skipIf(process.platform !== "win32")("a stop does not write noauto when the Workbench process is already gone", async () => {
    const d = deps({ proc: (pid) => (pid === 600 ? { pid, ppid: 1, cmd: "node wb-watch.js --pid 19524", created: 1, exe: process.execPath } : undefined) });
    writeFileSync(join(d.stateDir, "19524.lock"), "600");
    writeFileSync(join(d.stateDir, "19524.json"), stateText());
    await watchAction({ action: "stop", pid: 19524 }, d);
    expect(d.kill).toHaveBeenCalledExactlyOnceWith({ pid: 600, created: 1, exe: process.execPath });
    expect(existsSync(join(d.stateDir, "19524.noauto"))).toBe(false);
  });
});

describe("an unreadable watch lock", () => {
  const unreadable = (d: WatchToolDeps) => mkdirSync(join(d.stateDir, "19524.lock"));
  const alive = (pid: number) => [600, 700, 800, 19524].includes(pid);
  const watched = (d: WatchToolDeps) => {
    writeFileSync(join(d.stateDir, "19524.lock"), "600");
    writeFileSync(join(d.stateDir, "19524.json"), stateText({ auto: true }));
  };

  it("start refuses with that text and starts nothing", async () => {
    const d = deps();
    unreadable(d);
    const r = await watchAction({ action: "start", pid: 19524 }, d);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("the watch lock for PID 19524 cannot be read right now");
    expect(d.start).not.toHaveBeenCalled();
  });

  it("stop says the lock cannot be read, not that no watcher runs, and kills nothing", async () => {
    const d = deps();
    unreadable(d);
    const r = await watchAction({ action: "stop", pid: 19524 }, d);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("the watch lock for PID 19524 cannot be read right now");
    expect(r.text).not.toContain("No watcher runs");
    expect(d.kill).not.toHaveBeenCalled();
  });

  it("answer says the lock cannot be read, not that the Workbench is not watched, and presses nothing", async () => {
    const press = vi.fn(async () => "answered Yes");
    const d = deps();
    unreadable(d);
    const ad = { stateDir: d.stateDir, alive: () => true, dialogs: async () => [], press, created: () => 1000, refusal: () => undefined, loadSet: () => undefined, mode: "rules" as const, now: Date.now };
    const r = await answerAction({ action: "answer", pid: 19524, choice: "no", reason: "x" }, ad);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("the watch lock for PID 19524 cannot be read right now");
    expect(r.text).not.toContain("is not watched");
    expect(press).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "win32")("a replacing start whose new lock cannot be read afterwards names that, not another watcher", async () => {
    const d = deps({ alive, settleMs: 50 });
    d.start = vi.fn(() => (unreadable(d), 700));
    watched(d);
    const r = await watchAction({ action: "start", pid: 19524 }, d);
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Stopped the automatic watcher PID 600, but the watch lock for PID 19524 cannot be read right now; check wb_watch status.");
  });

  it.skipIf(process.platform !== "win32")("stop removes the lock only while it still names the killed watcher (item 4)", async () => {
    const lock = (d: WatchToolDeps) => join(d.stateDir, "19524.lock");
    const same = deps({ alive });
    watched(same);
    await watchAction({ action: "stop", pid: 19524 }, same);
    expect(existsSync(lock(same))).toBe(false);
    const other = deps({ alive });
    watched(other);
    other.kill = vi.fn(() => writeFileSync(lock(other), "800"));
    await watchAction({ action: "stop", pid: 19524 }, other);
    expect(readFileSync(lock(other), "utf-8")).toBe("800");
    expect(existsSync(join(other.stateDir, "19524.json"))).toBe(false);
  });

  it.skipIf(process.platform !== "win32")("stop removes the state file only while it still names the killed watcher (R2)", async () => {
    const json = (d: WatchToolDeps) => join(d.stateDir, "19524.json");
    const same = deps({ alive });
    watched(same);
    await watchAction({ action: "stop", pid: 19524 }, same);
    expect(existsSync(json(same))).toBe(false);
    const other = deps({ alive });
    watched(other);
    const rival = stateText({ watcherPid: 800, auto: true });
    other.kill = vi.fn(() => writeFileSync(json(other), rival));
    await watchAction({ action: "stop", pid: 19524 }, other);
    expect(readFileSync(json(other), "utf-8")).toBe(rival);
  });
});

describe("wb_watch start as registered: the profile roots reach the watcher", () => {
  it("passes the game and Workbench profile folders as --settings-root", async () => {
    const config = { projectPath: join(home, "projects"), workshopPath: join(home, "Games", "ArmaReforger", "addons"), workbenchHost: "127.0.0.1", workbenchPort: 5775 } as Config;
    let handler: (a: unknown) => Promise<{ content: { text: string }[] }> = async () => ({ content: [] });
    registerWbWatch({ registerTool: (_n: string, _s: unknown, h: typeof handler) => (handler = h) } as never, config);
    const r = await handler({ action: "start", pid: 4321 });
    expect(r.content[0].text).toContain("Watching Workbench PID 4321");
    const args = spawnDetached.mock.calls.at(-1)![1];
    expect(args[args.indexOf("--start-time") + 1]).toBe("2");
    expect(args[args.indexOf("--exe") + 1]).toBe("C:\\Tools\\Workbench\\ArmaReforgerWorkbenchSteamDiag.exe");
    expect(args).toContain("--no-dialog-controls");
    const roots = args.flatMap((a, i) => (a === "--settings-root" ? [args[i + 1]] : []));
    expect(roots).toEqual(profileRoots(config));
    expect(roots[0]).toBe(dirname(config.workshopPath!));
  });
});

describe("the watcher listing", () => {
  const now = at("12:01:00.000");
  const st = (state: WatchState["state"]): WatchState => ({
    pid: 19524, watcherPid: 600, owned: false, state, since: at("09:00:00.000"), lastLines: [], actions: [],
    dismiss: "watched", autoRecover: false, updated: at("09:32:58.000"),
  });

  it.each([["ok", "OK"], ["busy", "BUSY"]] as const)("a dead watcher's %s state is shown as dead, with whether the Workbench PID runs", (state, label) => {
    for (const [running, said] of [[true, "is running"], [false, "is not running"]] as const) {
      const r = formatReport(st(state), now, (pid) => pid === 19524 && running);
      expect(r.split("\n")[0]).toBe("Workbench PID 19524 (not owned): WATCHER DEAD (last state " + label + " at 09:32:58)");
      expect(r).toContain("watcher PID 600 is not running; a process with Workbench PID 19524 " + said + ".");
    }
    expect(formatReport(st(state), now, () => true)).toBe("Workbench PID 19524 (not owned): " + label + " since 09:00:00 (3 h 1 min)\n  actions: none (dismissLeakAssert = watched)");
  });
});
