import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { LaunchWatchdogError, profileLaunchLog, watchLaunch } from "../../src/watchdog/launch.js";
import { launchProcessSnapshot, sleep } from "../../src/utils/process.js";
import { START_HOLDER, startHolder } from "../../src/utils/workbench-proc.js";
import { endExactProcess } from "../../src/utils/lane-process.js";
import { helper } from "../../src/watchdog/win-helper.js";
import { LEAK_TEXT } from "../../src/watchdog/signals.js";
import { buildLaunchStandIn } from "../helpers/launch-stand-in.js";
import { rmSync } from "../helpers/rm-tree.js";

type Run = { pid: number; created: number; desktop: string };
type Options = Parameters<typeof watchLaunch>[1];

describe("launch watchdog whole-request window read failure", () => {
  const root = { pid: 101, ppid: 1, created: 1000, cmd: "" };
  const child = { ...root, pid: 102, ppid: root.pid };
  const reason = "the private desktop could not be read";

  afterEach(() => vi.useRealTimers());

  it.each([
    ["ignores the error when the tree has exited", [], false],
    ["fails when a recorded child is still alive", [child], true],
    ["fails when a recorded identity cannot be read", [{ ...child, created: 0 }], true],
  ] as const)("%s", async (_, current, shouldFail) => {
    vi.useFakeTimers();
    const snapshot = vi.fn<typeof launchProcessSnapshot>().mockResolvedValue([])
      .mockResolvedValueOnce([root, child]).mockResolvedValueOnce([...current]);
    const windows = vi.fn<typeof helper.launchWindows>().mockResolvedValue({ unavailable: reason });
    const end = vi.fn<typeof endExactProcess>();
    const watch = watchLaunch(root, { headless: true }, { snapshot, windows, end });

    await vi.advanceTimersByTimeAsync(200);
    if (shouldFail) {
      await expect(watch.finish()).rejects.toThrow(`dialog watchdog could not read windows: ${reason}`);
    } else {
      await expect(watch.finish()).resolves.toBeUndefined();
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(end).not.toHaveBeenCalled();
    }
    expect(windows).toHaveBeenCalledTimes(1);
  });
});

describe("launch watchdog and the Windows input indicator overlay", () => {
  const root = { pid: 101, ppid: 1, created: 1000, cmd: "" };
  const overlay = { hwnd: 1, cls: "UAC_InputIndicatorOverlayWnd", text: "", visible: true };
  const indicator = { hwnd: 3, cls: "UAC Input Indicator", text: "", visible: true };
  const dialog = { hwnd: 2, cls: "#32770", text: "Missing Addon", visible: true,
    children: [{ hwnd: 4, cls: "Static", text: "Addon not found" }, { hwnd: 5, cls: "Button", text: "OK" }] };

  it.each([
    ["ignores the overlay alone", [overlay, indicator], undefined],
    ["names the real dialog, not the overlay", [overlay, indicator, dialog], `Launch window "Missing Addon" (#32770): Addon not found buttons: OK`],
  ] as const)("%s", async (_, wins, message) => {
    const snapshot = vi.fn<typeof launchProcessSnapshot>().mockResolvedValue([root]);
    const windows = vi.fn<typeof helper.launchWindows>().mockResolvedValue({ rows: [{ pid: root.pid, wins: [...wins] }] });
    const watch = watchLaunch(root, { headless: true }, { snapshot, windows, end: vi.fn<typeof endExactProcess>() });
    await sleep(100);
    if (message) await expect(watch.finish()).rejects.toThrow(message);
    else await expect(watch.finish()).resolves.toBeUndefined();
  });
});

describe("headless launch watchdog and the pack's own Workbench window", () => {
  const root = { pid: 101, ppid: 1, created: 1000, cmd: "" };
  const reporter = { pid: 102, ppid: root.pid, created: 2000, cmd: "" };
  const main = { hwnd: 1, cls: "Qt683QWindowIcon", text: "Arma Reforger Workbench", visible: true, owner: 0, exStyle: 0x80 };

  it.each([
    ["passes the pack's main window", root.pid, main, undefined],
    ["ends on the leak assert", root.pid, { hwnd: 2, cls: "#32770", text: "Arma Reforger Workbench", visible: true, exStyle: 0x10181, children: [{ hwnd: 3, cls: "Static", text: "Assertion failed" }] }, "(#32770)"],
    ["ends on Script Authorization Required", root.pid, { ...main, hwnd: 4, text: "Script Authorization Required", exStyle: 0x101 }, `"Script Authorization Required"`],
    ["ends on a missing dependency box", root.pid, { ...main, hwnd: 5, text: "Missing addon", exStyle: 0x101 }, `"Missing addon"`],
    ["ends on a dialog that shares the main window's title", root.pid, { ...main, hwnd: 6, exStyle: 0x181 }, `"Arma Reforger Workbench"`],
    ["ends on a crash reporter window, whatever its style", reporter.pid, { ...main, hwnd: 7, text: "Crash Reporter" }, `"Crash Reporter"`],
    ["ends on a tool window with text or buttons", root.pid, { ...main, hwnd: 8, children: [{ hwnd: 9, cls: "Button", text: "OK" }] }, "(Qt683QWindowIcon)"],
    ["ends on a window whose style could not be read", root.pid, { ...main, hwnd: 10, exStyle: undefined }, "(Qt683QWindowIcon)"],
    ["ends on the script error popup, a tool window of another class", root.pid, { ...main, hwnd: 11, cls: "Qt683QWindowToolSaveBits", exStyle: 0x80088 }, "(Qt683QWindowToolSaveBits)"],
    ["ends on an owned window", root.pid, { ...main, hwnd: 12, owner: 1 }, "(Qt683QWindowIcon)"],
    ["ends on a window whose owner could not be read", root.pid, { ...main, hwnd: 13, owner: undefined }, "(Qt683QWindowIcon)"],
    ["ends on another title", root.pid, { ...main, hwnd: 14, text: "Arma Reforger Workbench " }, "(Qt683QWindowIcon)"],
    ["ends on the main window's twin in another process of the run", reporter.pid, { ...main, hwnd: 15 }, `"Arma Reforger Workbench"`],
    ["ends on the main window's twin without the tool window style", root.pid, { ...main, hwnd: 16, exStyle: 0x100 }, "(Qt683QWindowIcon)"],
    ["ends on a window whose child windows were not all read", root.pid, { ...main, hwnd: 17, foreignChildren: 3, children: [] }, "(Qt683QWindowIcon)"],
  ] as const)("%s", async (_, pid, win, message) => {
    const snapshot = vi.fn<typeof launchProcessSnapshot>().mockResolvedValue([root, reporter]);
    const rows = [{ pid: root.pid, wins: pid === root.pid ? [win] : [] }, { pid: reporter.pid, wins: pid === reporter.pid ? [win] : [] }];
    const windows = vi.fn<typeof helper.launchWindows>().mockResolvedValue({ rows } as Awaited<ReturnType<typeof helper.launchWindows>>);
    const watch = watchLaunch(root, { headless: true }, { snapshot, windows, end: vi.fn<typeof endExactProcess>() });
    await sleep(100);
    if (message) await expect(watch.finish()).rejects.toThrow(message);
    else await expect(watch.finish()).resolves.toBeUndefined();
    expect(windows).toHaveBeenCalled();
  });
});

describe.skipIf(process.platform !== "win32")("launch watchdog on a private desktop", () => {
  let dir: string;
  let exe: string;
  let reporter: string;
  const watches: ReturnType<typeof watchLaunch>[] = [];
  const holders: Promise<unknown>[] = [];
  let seq = 0;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "emcp-launch-watch-"));
    exe = buildLaunchStandIn(join(dir, "LaunchStandIn.exe"));
    reporter = join(dir, "CrashReporter.exe");
    copyFileSync(exe, reporter);
  }, 30_000);
  afterEach(async () => {
    for (const w of watches.splice(0)) w.stop();
    const rows = await launchProcessSnapshot();
    await Promise.all(rows.filter(r => r.exe === exe || r.exe === reporter).map(r => endExactProcess({ ...r, exe: r.exe! }, 3500)));
    await Promise.allSettled(holders.splice(0));
    await sleep(200);
  }, 15_000);
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  function start(mode: string, args: string[], options?: Options, overrides?: Parameters<typeof watchLaunch>[2],
    fixture?: { timeout?: number; desktop?: string }) {
    const marker = join(dir, `run-${++seq}`);
    let watch: ReturnType<typeof watchLaunch> | undefined;
    let observe!: (r: Run) => void;
    const identified = new Promise<Run>(done => { observe = done; });
    const result = (async () => {
      let script = START_HOLDER.replace("Global\\EnfusionMcpWorkbenchStart", `Local\\LaunchStandIn-${randomBytes(8).toString("hex")}`);
      if (fixture?.timeout) script = script.replace("-gt 30000", `-gt ${fixture.timeout}`);
      if (fixture?.desktop) {
        expect(fixture.desktop).toMatch(/^Emcp-[a-f0-9]{32}$/);
        script = script.replace(" 'Emcp-' + [Guid]::NewGuid().ToString('N')", ` '${fixture.desktop}'`);
      }
      const holder = await startHolder({ script });
      if (holder === "busy") throw new Error("fixture start lock is busy");
      const id = statSync(exe, { bigint: true });
      try {
        return await holder.spawn({ exe, id: `${id.dev}:${id.ino}`, args: [mode, marker, ...args], cwd: dir, hidden: true }, run => {
          expect(run.desktop).toMatch(/^Emcp-[a-f0-9]{32}$/);
          if (options) {
            watch = watchLaunch({ ...run, exe }, { ...options, desktop: run.desktop }, overrides);
            watches.push(watch);
          }
          observe(run);
          return watch?.failed;
        });
      } finally { holder.close(); }
    })();
    void result.catch(() => {});
    holders.push(result);
    return { marker, result, identified, watch: () => watch! };
  }

  const markerNames = (marker: string) => readdirSync(dir).filter(n => n.startsWith(`${marker.split(/[\\/]/).at(-1)}.`) && /\.\d+$/.test(n));
  const expectGone = async (marker: string, minCount = 1) => {
    const markers = markerNames(marker);
    expect(markers.length).toBeGreaterThanOrEqual(minCount);
    const pids = markers.map(n => Number(n.split(".").at(-1)));
    expect((await launchProcessSnapshot()).filter(r => pids.includes(r.pid) && (r.exe === exe || r.exe === reporter))).toEqual([]);
  };
  async function until(check: () => boolean) {
    const end = Date.now() + 7000;
    while (!check() && Date.now() < end) await sleep(50);
    expect(check()).toBe(true);
  }
  async function fails(f: ReturnType<typeof start>, message: string, windowOrLog = true, minCount = 1) {
    await f.identified;
    const e = await f.watch().failed.catch((e: unknown) => e);
    expect(e).toBeInstanceOf(LaunchWatchdogError);
    if (!(e instanceof LaunchWatchdogError)) throw e;
    expect(e.message).toContain(message);
    expect(e.message).toContain("confirmed gone");
    const start = windowOrLog ? Number(readFileSync(f.marker + ".shown", "utf8")) : (await f.identified).created;
    const ms = e.detectedAt - start;
    expect(ms).toBeGreaterThanOrEqual(0);
    expect(ms).toBeLessThan(10_000);
    console.log(`Detection: ${ms} ms (${message})`);
    await expectGone(f.marker, minCount);
  }
  const missing = "Base game data is missing.";

  it.each([
    ["A-I1", "msgbox-delay", "Missing Addon", true, missing],
    ["A-I2", "window", "foo", true, ""],
    ["A-I6", "msgbox", "Missing Addon", false, missing],
    ["A-I6 title", "window", "Fatal load", false, ""],
    ["A-I9", "child-msgbox", "Missing Addon", true, missing],
    ["A-I13", "child-msgbox", "Missing Addon", false, missing],
  ] as const)("%s fails with the class, title and static text", { timeout: 25_000 }, async (_, mode, title, headless, body) => {
    const f = start(mode, [title, body], { headless, workbench: !headless });
    await fails(f, `"${title}" (${mode === "window" ? "Static" : "#32770"})${body ? `: ${body}` : ""}`, true, mode === "child-msgbox" ? 3 : 1);
    if (mode === "child-msgbox") {
      const result = await f.result.catch((e: unknown) => e);
      if (!(result instanceof LaunchWatchdogError)) expect(result).toMatchObject({ kind: "desktop-error" });
    }
  });

  it.each([
    ["A-I3", "ENGINE (E): Game addon '58D0FB3206B6F859' not found"],
    ["A-I4 dependency", "dependency '58D0FB3206B6F859' can't be added"],
    ["A-I4 Addon", "Addon 'A58A0259743D42EE' not found"],
  ])("%s fails on the exact launch log line", { timeout: 25_000 }, async (_, line) => {
    const log = join(dir, `console-${seq + 1}.log`);
    const f = start("log", [log, line], { headless: true, log: profileLaunchLog(log, Date.now()) });
    await fails(f, line);
  });

  it.each([
    ["A-I5", "window", "Arma Reforger", ""],
    ["A-I7 authorization", "msgbox", "Script Authorization Required", "Allow this script?"],
    ["A-I7 leak", "leak", "Enfusion engine", LEAK_TEXT],
    ["A-I7 opening world", "msgbox", "Opening world", "Existing policy owns this prompt"],
  ])("%s does not end the visible Workbench launch", { timeout: 20_000 }, async (_, mode, title, body) => {
    const windows = vi.fn(helper.launchWindows);
    const f = start(mode, [title, body], { workbench: true }, { snapshot: launchProcessSnapshot, windows, end: endExactProcess });
    const run = await f.identified;
    await until(() => existsSync(f.marker + ".shown") && windows.mock.calls.length >= 2);
    const result = await windows.mock.results.at(-1)!.value;
    expect(result).toMatchObject({ rows: expect.arrayContaining([expect.objectContaining({ pid: run.pid, wins: expect.arrayContaining([expect.objectContaining({ text: title })]) })]) });
    await f.watch().finish();
    expect(f.watch().warning()).toBeUndefined();
    expect((await launchProcessSnapshot()).some(p => p.pid === run.pid && p.created === run.created)).toBe(true);
  });

  it("A-I8 stops polling at the ready line even while the process runs", { timeout: 20_000 }, async () => {
    const snapshot = vi.fn(launchProcessSnapshot);
    const log = join(dir, `ready-${seq + 1}.log`);
    const f = start("log", [log, "READY"], { headless: true, online: /^READY$/, log: () => existsSync(log) ? log : null },
      { snapshot, windows: helper.launchWindows, end: endExactProcess });
    const run = await f.identified;
    await sleep(2200);
    const count = snapshot.mock.calls.length;
    await sleep(1200);
    expect(snapshot).toHaveBeenCalledTimes(count);
    await f.watch().finish();
    expect((await launchProcessSnapshot()).some(p => p.pid === run.pid && p.created === run.created)).toBe(true);
  });

  it("A-I10 ignores a foreign dialog on the same private desktop", { timeout: 25_000 }, async () => {
    const windows = vi.fn(helper.launchWindows);
    const ours = start("quiet", [], { headless: true }, { snapshot: launchProcessSnapshot, windows, end: endExactProcess });
    const { desktop, pid } = await ours.identified;
    await ours.result;
    const foreign = start("msgbox", ["Missing Addon", missing], undefined, undefined, { desktop });
    const other = await foreign.identified;
    await until(() => existsSync(foreign.marker + ".shown"));
    expect(readFileSync(`${foreign.marker}.${other.pid}`, "utf8")).toBe(desktop);
    const count = windows.mock.calls.length;
    await until(() => windows.mock.calls.length > count);
    expect(windows.mock.calls.at(-1)![0].map(r => r.pid)).toEqual([pid]);
    await ours.watch().finish();
    expect((await launchProcessSnapshot()).some(p => p.pid === other.pid && p.created === other.created)).toBe(true);
  });

  it("A-I11 preserves ordinary exit without watchdog failure", { timeout: 20_000 }, async () => {
    const f = start("exit", [], { headless: true });
    await f.identified;
    await expect(f.result).resolves.toMatchObject({ kind: "spawned" });
    await sleep(800);
    await expect(f.watch().finish()).resolves.toBeUndefined();
    await expectGone(f.marker);
  });

  it.each([true, false])("A-I12/A-I15 treats a window read failure per intent (headless %s)", { timeout: 20_000 }, async headless => {
    const missingDesktop = `Emcp-${randomBytes(16).toString("hex")}`;
    const windows: typeof helper.launchWindows = (runs, intent) => helper.launchWindows(runs, intent, missingDesktop);
    const f = start("quiet", [], { headless }, { snapshot: launchProcessSnapshot, windows, end: endExactProcess });
    const run = await f.identified;
    const warning = "dialog watchdog could not read windows: the private desktop could not be read";
    if (headless) await fails(f, warning, false);
    else {
      await until(() => !!f.watch().warning());
      await f.watch().finish();
      expect(f.watch().warning()).toBe(warning);
      expect((await launchProcessSnapshot()).some(p => p.pid === run.pid && p.created === run.created)).toBe(true);
    }
  });

  it("A-I14 handles desktop-error and confirms the child and CrashReporter gone", { timeout: 25_000 }, async () => {
    const f = start("spawn-quiet", ["", ""], { workbench: true }, undefined, { timeout: 2500 });
    const root = await f.identified;
    await expect(f.result).resolves.toMatchObject({ kind: "desktop-error", ended: true });
    expect(Date.now() - root.created).toBeLessThan(10_000);
    expect(await f.watch().desktopError()).toBe(true);
    await expectGone(f.marker, 3);
  });
});
