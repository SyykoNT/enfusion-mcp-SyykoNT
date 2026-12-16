import { afterAll, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchClient } from "../../src/workbench/client.js";
import { createWatcher, type WatchOpts } from "../../src/watchdog/wb-watch.js";
import { answerAction } from "../../src/tools/wb-watch-tool.js";
import { formatConnectionStatus, watchAlerts } from "../../src/workbench/status.js";
import type { ProbeSample } from "../../src/watchdog/probe.js";
import type { Config } from "../../src/config.js";

const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "emcp-footer-home-"));
  process.env.USERPROFILE = process.env.HOME = dir;
  return dir;
});

const at = (hms: string) => new Date(`2026-10-31T${hms}`).getTime();
const START = at("06:12:43.000");
const NOW = at("06:13:30.000");
const CRASH = "------------------------------------\r\n31.10 2026 06:13:40\r\nAssertion failed\r\n\r\nReason: Access violation\r\n\r\n";
const leakBox = { hwnd: 7001, cls: "#32770", text: "Assertion Failed", visible: true, hung: false, children: [
  { hwnd: 7002, cls: "Static", text: "Reason: Resources are leaking! Check log!" }, { hwnd: 7003, cls: "Button", text: "&Ignore" },
] };
const EDIT = "\n\n---\n`Workbench: disconnected`";
const EXE = "C:\\Tools\\ArmaReforgerWorkbenchSteamDiag.exe";

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "emcp-footer-"));
  dirs.push(d);
  return d;
};
afterAll(() => [...dirs, home].forEach((d) => rmSync(d, { recursive: true, force: true })));

function watched(stateDir: string, pid: number, port: number, over: Partial<WatchOpts> = {}, launchPort?: number, served: number | null = pid) {
  const logsRoot = temp();
  const sample: ProbeSample = { t: 0, alive: true, start: START, wins: [], crs: [], port: served };
  const clock = { now: NOW };
  const run = { alive: true };
  const o: WatchOpts = {
    pid, owned: false, stateDir, logsRoot, dismiss: "never", autoRecover: false, recoverAfterMin: 5, host: "127.0.0.1", port, startTime: START, exe: EXE, ...over,
  };
  const w = createWatcher(o, {
    stockImage: true,
    sample: () => sample,
    identity: async () => run.alive ? { state: "present", identity: { pid, created: sample.start!, exe: EXE } } : { state: "absent" },
    now: () => clock.now, dismiss: vi.fn(async () => "clicked"),
    ...(launchPort === undefined ? {} : { launchPort: () => launchPort }),
  });
  const crash = async () => {
    const log = join(logsRoot, "logs_2026-10-31_06-12-43");
    mkdirSync(log);
    writeFileSync(join(log, "console.log"), "06:13:27.050 DEFAULT      : x\r\n");
    writeFileSync(join(log, "crash.log"), CRASH);
    run.alive = false;
    sample.alive = false;
    sample.port = null;
    return w.tick();
  };
  return { w, sample, clock, crash };
}

const session = (port: number, config: Partial<Config> = {}, host = "127.0.0.1") => {
  const c = new WorkbenchClient(host, port, config as Config);
  Object.assign(c.events, { since: 0, offset: 0, file: undefined, positioned: false });
  return c;
};
const footer = (c: WorkbenchClient, dir: string) => formatConnectionStatus(c, dir);
const blocked = async (t: ReturnType<typeof watched>) => {
  t.sample.wins = [leakBox];
  await t.w.tick();
  t.clock.now += 60_000;
  await t.w.tick();
};

describe("the footer's watch lines", () => {
  it("I1, I2: with two watched Workbenches on two ports, each session sees its own alert and events only, once", async () => {
    const dir = temp();
    const mine = session(5777);
    const theirs = session(5778);
    const a = watched(dir, 303, 5777, { auto: true });
    const b = watched(dir, 404, 5778, { auto: true });
    a.w.init();
    b.w.init();
    await blocked(b);
    await blocked(a);
    const listeners = vi.spyOn(mine.ownerProbe, "listeners");
    const first = footer(mine, dir);
    expect(first).toContain("Workbench PID 303 blocked by leak_assert");
    expect(first).toContain("PID 303 attached automatically");
    expect(first).not.toContain("404");
    const again = footer(mine, dir);
    expect(again).toContain("Workbench PID 303 blocked by leak_assert");
    expect(again).not.toContain("attached automatically");
    const other = footer(theirs, dir);
    expect(other).toContain("Workbench PID 404 blocked by leak_assert");
    expect(other).not.toContain("303");
    expect(listeners).not.toHaveBeenCalled();
  });

  it("I3, I4: a finished run's unproved crash alert is absent on either port", async () => {
    const dir = temp();
    const mine = watched(dir, 303, 5777, {}, 5777, null);
    await mine.w.tick();
    const gone = await mine.crash();
    expect(gone.state).toBe("crashed");
    const scope = { host: "127.0.0.1", port: 5777 };
    expect(watchAlerts(scope, dir, gone.updated + 29 * 60_000 + 59_000)).toBe("");
    expect(watchAlerts(scope, dir, gone.updated + 30 * 60_000)).toBe("");
    expect(watchAlerts({ ...scope, port: 5778 }, dir, gone.updated)).toBe("");
  });

  it("I5: no Workbench and no state gives no watch line", () => {
    expect(footer(session(5777), temp())).toBe(EDIT);
  });

  it("a watch whose endpoint was never verified is nobody's; one seen serving the port becomes this session's", async () => {
    const dir = temp();
    const t = watched(dir, 303, 5777, {}, undefined, 9999);
    t.w.init();
    await blocked(t);
    expect(footer(session(5777), dir)).toBe(EDIT);
    t.sample.port = 303;
    await t.w.tick();
    expect(footer(session(5777), dir)).toContain("Workbench PID 303 blocked");
  });

  it("does not attribute an automatic attach whose listener and exact process reads disagreed", async () => {
    const dir = temp();
    const t = watched(dir, 303, 5777, { auto: true, noDialogControls: true }, undefined, 9999);
    t.w.init();
    await blocked(t);
    expect(footer(session(5777), dir)).toBe(EDIT);
  });

  it("a launch record of another port verifies nothing, and a start time that does not match is another run", async () => {
    const dir = temp();
    await blocked(watched(dir, 303, 5777, {}, 5778, null));
    expect(footer(session(5777), dir)).toBe(EDIT);
    const reused = watched(dir, 304, 5777);
    reused.sample.start = START + 1;
    await blocked(reused);
    expect(footer(session(5777), dir)).toBe(EDIT);
  });

  it("says a displaced watched Workbench does not hold the port and names nothing of the process that does", async () => {
    const dir = temp();
    const t = watched(dir, 303, 5777);
    await t.w.tick();
    t.sample.port = 9999;
    await t.w.tick();
    const text = footer(session(5777), dir);
    expect(text).toContain("Workbench PID 303 does not hold NET API port 5777.");
    expect(text).not.toContain("9999");
    t.sample.port = null;
    await t.w.tick();
    expect(footer(session(5777), dir)).not.toContain("does not hold");
  });

  it("I12: under a profile only that profile's watch shows, also on the same port; a remote host takes no local data", async () => {
    const dir = temp();
    await blocked(watched(dir, 303, 5777, { auto: true, ownerProfile: "a" }));
    await blocked(watched(dir, 304, 5777, { auto: true, ownerProfile: "b" }));
    await blocked(watched(dir, 305, 5777, { auto: true }));
    const a = footer(session(5777, { profile: "a" }), dir);
    expect(a).toContain("303");
    expect(a).not.toMatch(/304|305/);
    expect(footer(session(5777, { profile: "c" }), dir)).toBe(EDIT);
    expect(footer(session(5777, {}, "10.0.0.5"), dir)).toBe(EDIT);
  });

  it("keeps the events of two runs apart by their own identity, also of a reused PID", async () => {
    const dir = temp();
    const mine = session(5777);
    const old = watched(dir, 303, 5778, { auto: true });
    old.w.init();
    const now = watched(dir, 303, 5777, { auto: true });
    now.w.init();
    appendFileSync(join(dir, "events.jsonl"), [
      { t: NOW + 1, pid: 303, kind: "dialog", action: "legacy, no identity" },
      { t: NOW + 2, pid: 303, kind: "dialog", action: "other port", host: "127.0.0.1", port: 5778, started: START },
      { t: NOW + 3, pid: 303, kind: "dialog", action: "foreign endpoint", host: "10.0.0.5", port: 5777, started: START },
      { t: NOW + 4, pid: 303, kind: "dialog", action: "no start time", host: "127.0.0.1", port: 5777 },
      { t: NOW + 5, pid: "303", kind: "dialog", action: "malformed", host: "127.0.0.1", port: 5777, started: START },
      { t: NOW + 6, pid: 303, kind: "dialog", action: "mine", host: "127.0.0.1", port: 5777, started: START },
    ].map((e) => JSON.stringify(e)).join("\n") + "\nnull\n");
    const text = footer(mine, dir);
    expect(text.match(/Watchdog: [^`]*/g)).toEqual([expect.stringContaining("PID 303 attached automatically"), "Watchdog: mine"]);
    expect(footer(mine, dir)).toBe(EDIT);
  });

  it("on one port only the run verified last is this session's, also after it replaced a displaced watcher's run", async () => {
    const dir = temp();
    const old = watched(dir, 303, 5777, { auto: true });
    old.w.init();
    await blocked(old);
    old.sample.port = 404;
    await old.w.tick();
    expect(footer(session(5777), dir)).toContain("Workbench PID 303 does not hold NET API port 5777.");
    const mine = session(5777);
    const next = watched(dir, 404, 5777, { auto: true, startTime: START + 60_000 });
    next.sample.start = START + 60_000;
    next.w.init();
    await blocked(next);
    appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ t: NOW + 120_000, pid: 303, kind: "dialog", action: "old run", host: "127.0.0.1", port: 5777, started: START }) + "\n");
    const text = footer(mine, dir);
    expect(text).toContain("Workbench PID 404 blocked");
    expect(text).toContain("PID 404 attached automatically");
    expect(text).not.toMatch(/303|old run/);
  });

  it("drops a line of the same PID with another start time, and records with a zero or negative PID or start time", async () => {
    const dir = temp();
    const mine = session(5777);
    const t = watched(dir, 303, 5777, { auto: true });
    t.w.init();
    footer(mine, dir);
    const line = (pid: number, started: number, action: string) => JSON.stringify({ t: NOW + 1, pid, kind: "dialog", action, host: "127.0.0.1", port: 5777, started });
    appendFileSync(join(dir, "events.jsonl"), [line(303, START - 1, "earlier start"), line(303, 0, "zero start"), line(303, -START, "negative start"), line(0, START, "zero pid"), line(-303, START, "negative pid")].join("\n") + "\n");
    expect(footer(mine, dir)).toBe(EDIT);
    const state = { watcherPid: process.pid, host: "127.0.0.1", port: 5777, state: "blocked_dialog", since: 0, updated: Date.now(), lastLines: [], actions: [] };
    const bad = temp();
    [[0, START], [-5, START], [305, 0], [306, -1]].forEach(([pid, started], i) => writeFileSync(join(bad, `${i + 1}.json`), JSON.stringify({ ...state, pid, started })));
    expect(footer(session(5777), bad)).toBe(EDIT);
  });

  it("in stdio a record marked with a profile is not ours", async () => {
    const dir = temp();
    await blocked(watched(dir, 303, 5777, { auto: true, ownerProfile: "a" }));
    expect(footer(session(5777), dir)).toBe(EDIT);
  });

  it("omits legacy and malformed state files", () => {
    const dir = temp();
    const state = { pid: 303, watcherPid: process.pid, state: "blocked_dialog", since: 0, updated: 0, lastLines: [], actions: [] };
    writeFileSync(join(dir, "303.json"), JSON.stringify(state));
    writeFileSync(join(dir, "304.json"), "null");
    writeFileSync(join(dir, "305.json"), JSON.stringify({ ...state, pid: 305, host: "127.0.0.1", port: "5777", started: 1 }));
    expect(footer(session(5777), dir)).toBe(EDIT);
  });

  it("the wb_watch answer line carries the watcher's identity", async () => {
    const dir = temp();
    const t = watched(dir, 303, 5777, { auto: true });
    t.w.init();
    writeFileSync(join(dir, "303.lock"), String(process.pid));
    const win = { hwnd: 5001, cls: "Qt683QWindowIcon", text: "Script Authorization Required", visible: true, owner: 0, enabled: true, children: [{ hwnd: 0, cls: "Text", text: "x" }] };
    await answerAction({ action: "answer", pid: 303, choice: "no", reason: "r" }, {
      stateDir: dir, alive: () => true, dialogs: async () => [win], press: async () => "answered No", refusal: () => undefined, created: () => START, loadSet: () => undefined, mode: "rules", now: () => Date.now() + 1000,
    });
    expect(footer(session(5777), dir)).toContain("Watchdog: AUTH ");
    expect(footer(session(5778), dir)).toBe(EDIT);
  });
});
