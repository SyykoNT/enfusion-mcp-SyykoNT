import { afterAll, afterEach, describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";

const home = mkdtempSync(join(tmpdir(), "emcp-rw-home-"));
process.env.USERPROFILE = process.env.HOME = home;
const roots = [home];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const sys = vi.hoisted(() => ({
  env: [] as NodeJS.ProcessEnv[], order: [] as string[], sweepArgs: [] as unknown[][], noExe: false,
  saved: [] as { folder: string; dest: string }[], errors: [] as string[],
  child: null as null | { kill: () => void; close?: (code: number) => void; spawned: boolean },
  probe: [] as unknown[], probed: 0, ended: [] as number[],
}));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn: vi.fn((_exe: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
    sys.order.push("spawn");
    sys.env.push(opts.env ?? {});
    const c = sys.child;
    if (c) {
      c.spawned = true;
      return { pid: 4242, kill: c.kill, once: (ev: string, cb: (code: number) => void) => { if (ev === "close") c.close = cb; } };
    }
    return { kill: () => {}, once: (ev: string, cb: (code: number) => void) => { if (ev === "close") setTimeout(() => cb(0)); } };
  }),
}));
const rows = () => [4242, 4243, 4244].filter(pid => !sys.ended.includes(pid)).map(pid => ({
  pid, ppid: pid === 4242 ? 1 : 4242, cmd: "", created: 1000 + pid,
  exe: pid === 4244 ? "C:\\CrashReporter.exe" : "C:\\fixture.exe",
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()), findPids: () => [],
  processInfo: (pid: number) => rows().find(r => r.pid === pid), launchProcessSnapshot: async () => rows(),
}));
vi.mock("../../src/utils/lane-process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/lane-process.js")>()),
  endExactProcess: async ({ pid }: { pid: number }) => {
    sys.ended.push(pid);
    if (pid === 4242) sys.child?.close?.(0);
  },
}));
vi.mock("../../src/watchdog/win-helper.js", async (orig) => {
  const m = await orig<typeof import("../../src/watchdog/win-helper.js")>();
  return { ...m, helper: { ...m.helper, launchWindows: async () => { sys.probed++; return { rows: sys.probe }; } } };
});
vi.mock("../../src/watchdog/crash-sweep.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/crash-sweep.js")>()),
  saveCrashFolders: vi.fn((...a: unknown[]) => {
    sys.order.push("sweep");
    sys.sweepArgs.push(a);
    return { saved: sys.saved, errors: sys.errors, capped: false };
  }),
}));
vi.mock("../../src/utils/game-paths.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/game-paths.js")>()),
  findWorkbenchExe: () => (sys.noExe ? undefined : "C:\\Tools\\Workbench\\ArmaReforgerWorkbenchSteamDiag.exe"),
}));

const { compileAddon, packAddon, runWorkbench } = await import("../../src/workbench/cli.js");
const { dialogLine } = await import("../../src/tools/mod.js");
const { LEAK_TEXT } = await import("../../src/watchdog/signals.js");
const { logger } = await import("../../src/utils/logger.js");
const { myGamesDir } = await import("../../src/utils/game-paths.js");

function config(extra: Partial<Config> = {}) {
  const root = mkdtempSync(join(tmpdir(), "emcp-rw-"));
  roots.push(root);
  mkdirSync(join(root, "logs"));
  return { root, config: { projectPath: join(root, "projects"), gamePath: join(root, "game"), workbenchPath: join(root, "tools"), crashLogsDir: join(root, "Crash Logs"), ...extra } as Config };
}

describe("headless Workbench runs", () => {
  it.each(["W1", undefined, "W2", "configured"])("keeps headless reads and crash destinations shared: %s", async name => {
    const { root, config: c } = config({ lane: name === "configured" ? "W2" : name });
    if (name === "configured") c.laneLogs = { root: join(root, "lane"), id: "fixture" };
    const shared = join(root, "logs");
    const expected = c.laneLogs?.root ?? shared;
    const { probe } = await import("../../src/workbench/launch-preflight.js");
    const { watcherBase, sweepForStart } = await import("../../src/watchdog/wb-watch.js");
    const { WorkbenchClient } = await import("../../src/workbench/client.js");
    expect(watcherBase(c).logsRoot).toBe(expected);
    expect(new WorkbenchClient("localhost", 5775, c).reloadProbe.logsRoot()).toBe(expected);
    sys.sweepArgs = [];
    await probe.saveCrashes(c, 0);
    await sweepForStart(c);
    const folder = join(shared, "logs_2026-01-01_00-00-00");
    mkdirSync(folder);
    writeFileSync(join(folder, "console.log"), "headless shared");
    const run = await runWorkbench(c, ["-wbSilent"], 5000);
    expect(sys.sweepArgs.map(args => args.slice(0, 2))).toEqual([expected, expected, shared].map(p => [p, c.crashLogsDir]));
    expect(run.console).toBe("headless shared");
  });
  it("start as the Tools app in Steam and keep the rest of the environment", async () => {
    const { config: c } = config();
    const run = await runWorkbench(c, ["-wbSilent"], 5000);
    expect(run.exitCode).toBe(0);
    expect(sys.env[0]).toMatchObject({ SteamAppId: "1874910", SteamGameId: "1874910" });
    expect(sys.env[0].PATH ?? sys.env[0].Path).toBe(process.env.PATH ?? process.env.Path);
  });
});

describe("headless runs save crash folders before they start", () => {
  it("sweeps the Workbench logs folder into the crash logs folder before the spawn, and carries the line only when something was saved", async () => {
    sys.order = [];
    sys.sweepArgs = [];
    sys.saved = [{ folder: "logs_a", dest: "d" }, { folder: "logs_b", dest: "e" }, { folder: "logs_c", dest: "f" }];
    const { root, config: c } = config();
    const run = await runWorkbench(c, ["-wbSilent"], 5000);
    expect(sys.order).toEqual(["sweep", "spawn"]);
    expect(sys.sweepArgs[0].slice(0, 2)).toEqual([join(root, "logs"), join(root, "Crash Logs")]);
    expect(run.savedCrashes).toBe(`Saved 3 crash folder(s) to ${join(root, "Crash Logs")}`);

    sys.saved = [];
    expect((await runWorkbench(c, ["-wbSilent"], 5000)).savedCrashes).toBeUndefined();
  });

  it("files the sweep could not save add one line to the run, compile and pack results, also when nothing was saved", async () => {
    const errLine = "Could not save 1 crash file(s); see the MCP log";
    sys.errors = ["logs_a: a.mdmp unreadable (EBUSY)"];
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const { root, config: c } = config();
      expect(root.startsWith(tmpdir())).toBe(true);
      sys.saved = [{ folder: "logs_b", dest: "d" }];
      expect((await runWorkbench(c, ["-wbSilent"], 5000)).savedCrashes).toBe(`Saved 1 crash folder(s) to ${join(root, "Crash Logs")}\n${errLine}`);
      sys.saved = [];
      expect((await runWorkbench(c, ["-wbSilent"], 5000)).savedCrashes).toBe(errLine);
      expect((await compileAddon(c, join(root, "projects", "A", "addon.gproj"))).run.savedCrashes).toBe(errLine);
      expect((await packAddon(c, join(root, "projects", "A", "addon.gproj"), join(root, "packed"))).run.savedCrashes).toBe(errLine);
      expect(warn).toHaveBeenCalledWith("Crash folder sweep: logs_a: a.mdmp unreadable (EBUSY)");
    } finally {
      warn.mockRestore();
      sys.errors = [];
      sys.saved = [];
    }
  });

  it("with no usable crash logs folder it copies nothing and the result says so", async () => {
    sys.order = [];
    const { root, config: c } = config({ crashLogsDir: undefined });
    const profile = join(root, "p", "Profile");
    mkdirSync(join(profile, "logs"), { recursive: true });
    process.env.ENFUSION_WORKBENCH_PROFILE = profile;
    process.env.ENFUSION_FORBIDDEN_DIRS = join(root, "p");
    try {
      const run = await runWorkbench(c, ["-wbSilent"], 5000);
      expect(run.savedCrashes).toMatch(/^Crash folders were not saved/);
      expect(run.savedCrashes).toContain("no usable crash logs folder (env_check says why)");
      expect(sys.order).toEqual(["spawn"]);
    } finally {
      delete process.env.ENFUSION_WORKBENCH_PROFILE;
      delete process.env.ENFUSION_FORBIDDEN_DIRS;
    }
  });

  it("a run that cannot start (no Workbench exe) saves nothing", async () => {
    sys.order = [];
    sys.noExe = true;
    try {
      await expect(runWorkbench(config().config, ["-wbSilent"], 5000)).rejects.toThrow(/Workbench not found/);
    } finally {
      sys.noExe = false;
    }
    expect(sys.order).toEqual([]);
  });
});

describe("headless runs that sit on a dialog", () => {
  const win = (hwnd: number, text: string, body = "", extra: Record<string, unknown> = {}) =>
    ({ hwnd, cls: "#32770", text, visible: true, children: body ? [{ hwnd: hwnd + 1, cls: "Static", text: body }] : [], ...extra });
  const seen = (...wins: unknown[]) => { sys.probe = [{ pid: 4243, wins }]; };
  const begin = async <T,>(run: () => Promise<T>) => {
    const result = run();
    while (!sys.child?.spawned) await new Promise((r) => setImmediate(r));
    return { result };
  };
  const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await vi.advanceTimersByTimeAsync(0); };
  const setup = (killCode = 0) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const c = { kill: vi.fn(() => c.close?.(killCode)), close: undefined as ((code: number) => void) | undefined, spawned: false };
    sys.child = c;
    sys.probe = [];
    sys.probed = 0;
    sys.ended = [];
    return c;
  };
  afterEach(() => { vi.useRealTimers(); sys.child = null; sys.probe = []; });

  it.each([
    win(7, "World data problem", "The data is broken"),
    win(7, "Script Authorization Required", "Allow this script?"),
  ])("fails a headless launch on its first visible window: $text", async w => {
    const c = setup();
    seen(w);
    const { config: cfg, root } = config();
    const { result } = await begin(() => compileAddon(cfg, join(root, "projects", "A", "addon.gproj"), 600_000));
    await tick(2000);
    const r = await result;
    expect(sys.probed).toBe(1);
    expect(sys.ended.sort()).toEqual([4242, 4243, 4244]);
    expect(c.kill).not.toHaveBeenCalled();
    expect(r.ok).toBe(false);
    expect(r.run.timedOut).toBe(false);
    expect(r.run.seconds).toBeLessThan(10);
    expect(r.run.dialog).toContain(`"${w.text}" (${w.cls})`);
    for (const child of w.children.filter(w => w.cls === "Static")) expect(r.run.dialog).toContain(child.text);
  });

  it.each([["compile", false, false], ["compile", true, false], ["pack", false, false], ["pack", true, false], ["compile", true, true]])("%s fails on a missing dependency and names it (run already over: %s, unrelated logs folder beside the projects: %s)", async (action, over, unrelated) => {
    const c = setup();
    vi.setSystemTime(5242);
    const { config: cfg, root } = config();
    const gproj = join(root, "projects", "A", "addon.gproj"), out = join(root, "packed");
    const { result } = await begin(async () => action === "compile" ? compileAddon(cfg, gproj, 600_000) : packAddon(cfg, gproj, out, 600_000));
    const params = vi.mocked((await import("node:child_process")).spawn).mock.calls.at(-1)![1] as string[];
    const d = new Date(5242), p = (n: number) => String(n).padStart(2, "0");
    if (unrelated) mkdirSync(join(root, "logs"), { recursive: true });
    const folder = join(unrelated ? join(myGamesDir(), "ArmaReforgerWorkbench") : root, "logs", `logs_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`);
    mkdirSync(folder, { recursive: true });
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "data.pak"), "x");
    writeFileSync(join(folder, "console.log"), `00:00:01.000 ENGINE : CLI Params: ${params.join(" ").replace("-wbModule=", "-wbModule ")} \n` +
      "00:00:02.000 ENGINE    (E): Addon 'A' dependency 'EEEEEEEEEEEE0002' can't be added\n00:00:03.000 ENGINE : Packaging project successful\n");
    if (over) c.close?.(0);
    await tick(2000);
    if (!over) expect(sys.ended.sort()).toEqual([4242, 4243, 4244]);
    const r = await result;
    expect(r.ok).toBe(false);
    expect(r.run.dialog).toContain("Addon 'A' dependency 'EEEEEEEEEEEE0002' can't be added");
    expect(dialogLine(r.run)).toContain("The run failed because an addon or a dependency is missing");
    expect(r.run.dialog).toContain("Addon EEEEEEEEEEEE0002 is missing: add the folder that holds it to addonsDirs");
  });

  it("the script error window of a failed compile is no dialog: the log's errors are the result", async () => {
    setup();
    vi.setSystemTime(5242);
    seen(win(7, "Arma Reforger Workbench", "", { cls: "Qt683QWindowToolSaveBits" }));
    const { config: cfg, root } = config();
    const { result } = await begin(() => compileAddon(cfg, join(root, "projects", "A", "addon.gproj"), 600_000));
    const params = vi.mocked((await import("node:child_process")).spawn).mock.calls.at(-1)![1] as string[];
    const d = new Date(5242), p = (n: number) => String(n).padStart(2, "0");
    const folder = join(root, "logs", `logs_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "console.log"), `00:00:01.000 ENGINE : CLI Params: ${params.join(" ")} \n00:00:01.000 SCRIPT    (E): @"scripts/Game/A.c,5": Unknown type 'X'\n00:00:01.000 SCRIPT    (E): Can't compile "Game" script module!\n`);
    await tick(2000);
    const r = await result;
    expect(sys.ended.sort()).toEqual([4242, 4243, 4244]);
    expect(r.ok).toBe(false);
    expect(r.run.dialog).toBeUndefined();
    expect(r.errors).toMatchObject([{ file: "scripts/Game/A.c", line: 5, message: "Unknown type 'X'" }]);
  });

  it("a Validating progress window does not end the run", async () => {
    const c = setup();
    seen(win(7, "Validating Worlds/A.ent", "", { cls: "Static" }));
    const { config: cfg, root } = config();
    const { result } = await begin(() => compileAddon(cfg, join(root, "projects", "A", "addon.gproj"), 600_000));
    await tick(2000);
    expect(sys.probed).toBeGreaterThan(0);
    expect(sys.ended).toEqual([]);
    c.close?.(0);
    const r = await result;
    expect(r.run.dialog).toBeUndefined();
    expect(r.run.exitCode).toBe(0);
  });

  it("the leak assert ends our own tree, names no dialog, and leaves the verdict to the log", async () => {
    setup();
    seen(win(7, "Assert", LEAK_TEXT, { children: [{ hwnd: 8, cls: "Static", text: LEAK_TEXT }, { hwnd: 9, cls: "Button", text: "&Ignore" }] }));
    const { config: cfg, root } = config();
    const { result } = await begin(() => compileAddon(cfg, join(root, "projects", "A", "addon.gproj"), 600_000));
    await tick(2000);
    const r = await result;
    expect(sys.ended.sort()).toEqual([4242, 4243, 4244]);
    expect(r.run.dialog).toBeUndefined();
    expect(r.run.leakAssertEnded).toBe(true);
    expect(r.run.timedOut).toBe(false);
    expect(r.ok).toBe(false);
  });

  it.each([
    ["a clean compile log", "00:00:01.000   PROFILING    : Compiling Game scripts took: 1.0 ms\n00:00:01.100 SCRIPT : print: SCRIPT (E): @\"Scripts/Game/A.c,9\": Syntax error\n", true],
    ["a script error without coordinates", "00:00:01.000    SCRIPT    (E): Virtual Machine Exception\n00:00:01.000   PROFILING    : Compiling Game scripts took: 1.0 ms\n", false],
    ["a log that ends before the compile", "00:00:01.000   ENGINE       : startup\n", false],
  ])("a leak-ended compile with %s is ok=%s", async (_name, log, ok) => {
    setup();
    seen(win(7, "Assert", LEAK_TEXT, { children: [{ hwnd: 8, cls: "Static", text: LEAK_TEXT }, { hwnd: 9, cls: "Button", text: "&Ignore" }] }));
    const { config: cfg, root } = config();
    const { result } = await begin(() => compileAddon(cfg, join(root, "projects", "A", "addon.gproj"), 600_000));
    mkdirSync(join(root, "logs", "logs_new"), { recursive: true });
    writeFileSync(join(root, "logs", "logs_new", "console.log"), log);
    await tick(2000);
    const r = await result;
    expect(r.run.leakAssertEnded).toBe(true);
    expect(r.ok).toBe(ok);
  });

  it("a leak-ended compile fails when another run added a log folder too", async () => {
    setup();
    seen(win(7, "Assert", LEAK_TEXT, { children: [{ hwnd: 8, cls: "Static", text: LEAK_TEXT }, { hwnd: 9, cls: "Button", text: "&Ignore" }] }));
    const { config: cfg, root } = config();
    const { result } = await begin(() => compileAddon(cfg, join(root, "projects", "A", "addon.gproj"), 600_000));
    for (const n of ["logs_new", "logs_other"]) {
      mkdirSync(join(root, "logs", n), { recursive: true });
      writeFileSync(join(root, "logs", n, "console.log"), "00:00:01.000   PROFILING    : Compiling Game scripts took: 1.0 ms\n");
    }
    await tick(2000);
    const r = await result;
    expect(r.run.leakAssertEnded).toBe(true);
    expect(r.ok).toBe(false);
    expect(r.unsure).toContain("could not be established");
  });

  it("a leak assert next to Script Authorization reports the authorization dialog", async () => {
    setup();
    seen(
      win(7, "Assert", LEAK_TEXT, { children: [{ hwnd: 8, cls: "Static", text: LEAK_TEXT }, { hwnd: 9, cls: "Button", text: "&Ignore" }] }),
      win(10, "Script Authorization Required", "Allow this script?"),
    );
    const { config: cfg, root } = config();
    const { result } = await begin(() => compileAddon(cfg, join(root, "projects", "A", "addon.gproj"), 600_000));
    await tick(2000);
    const r = await result;
    expect(r.run.leakAssertEnded).toBeUndefined();
    expect(r.run.dialog).toContain("Script Authorization Required");
    expect(r.ok).toBe(false);
  });

  it("a Validating window with buttons is a dialog, not progress", async () => {
    setup();
    seen(win(7, "Validating Worlds/A.ent", "The world is obsolete", { children: [{ hwnd: 8, cls: "Static", text: "The world is obsolete" }, { hwnd: 9, cls: "Button", text: "&Yes" }] }));
    const { config: cfg, root } = config();
    const { result } = await begin(() => compileAddon(cfg, join(root, "projects", "A", "addon.gproj"), 600_000));
    await tick(2000);
    const r = await result;
    expect(r.run.dialog).toContain("Validating Worlds/A.ent");
  });

  it("a pack whose own main window stays open ends at the time limit, and the result names the window", async () => {
    const c = setup(1);
    sys.probe = [{ pid: 4242, wins: [{ hwnd: 5, cls: "Qt683QWindowIcon", text: "Arma Reforger Workbench", visible: true, owner: 0, exStyle: 0x80 }] }];
    const { config: cfg, root } = config();
    const { result } = await begin(() => packAddon(cfg, join(root, "projects", "A", "addon.gproj"), join(root, "out"), 60_000));
    await tick(30_000);
    expect(sys.probed).toBeGreaterThan(1);
    expect(c.kill).not.toHaveBeenCalled();
    await tick(31_000);
    const r = await result;
    expect(c.kill).toHaveBeenCalled();
    expect(r.ok).toBe(false);
    expect(r.run.timedOut).toBe(true);
    expect(r.run.dialog).toContain(`"Arma Reforger Workbench" (Qt683QWindowIcon)`);
  });

  it("preserves normal exit and does not act on an unproven shared log", async () => {
    const c = setup();
    const { config: cfg, root } = config();
    mkdirSync(join(root, "logs", "logs_fixture"));
    writeFileSync(join(root, "logs", "logs_fixture", "console.log"), "ENGINE (E): Game addon '58D0FB3206B6F859' not found\n");
    const { result } = await begin(() => runWorkbench(cfg, ["-wbSilent"], 600_000));
    await tick(2000);
    expect(sys.probed).toBeGreaterThan(0);
    c.close?.(0);
    expect(await result).toMatchObject({ exitCode: 0, timedOut: false });
    expect(sys.ended).toEqual([]);
  });
});
