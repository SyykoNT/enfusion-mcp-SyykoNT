import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heldRun } from "../helpers/held.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

const home = mkdtempSync(join(tmpdir(), "emcp-pm-"));
process.env.USERPROFILE = process.env.HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));

const sys = vi.hoisted(() => ({
  findWorkbenchPids: vi.fn(() => [70]),
  processInfo: vi.fn((pid: number) => ({ pid, ppid: 1, cmd: "ArmaReforgerWorkbenchSteamDiag.exe", created: 7000 })),
  crashReporters: vi.fn(() => [{ pid: 90, ppid: 70, cmd: "CrashReporter.exe", created: 40_000 }]),
  killPids: vi.fn(),
  execFileSync: vi.fn(() => ""),
  isOwned: vi.fn(() => true),
  workbenchIdentity: vi.fn(() => ({ owned: true, why: "" })),
  workbenchOwnership: vi.fn(async () => ({ state: "owned", pid: 70 })),
  readInstance: vi.fn(() => ({ kind: "workbench", pid: 70, port: 5775, created: 7000 })),
  probeDialogs: vi.fn(async () => []),
  answerDialog: vi.fn(async () => "answered Yes"),
  saveCrashFolders: vi.fn(() => ({ saved: [], errors: [], capped: false })),
  copyCrashFiles: vi.fn(() => ({ copied: [], missing: [] })),
}));
vi.mock("../../src/watchdog/crash-sweep.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/crash-sweep.js")>()), saveCrashFolders: sys.saveCrashFolders,
}));
vi.mock("../../src/watchdog/auth.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/auth.js")>()), copyCrashFiles: sys.copyCrashFiles,
}));
vi.mock("node:child_process", async (orig) => ({ ...(await orig<typeof import("node:child_process")>()), execFileSync: sys.execFileSync }));
vi.mock("../../src/utils/workbench-image.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/workbench-image.js")>()),
  findWorkbenchPids: sys.findWorkbenchPids,
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  processInfo: sys.processInfo,
  crashReporters: sys.crashReporters,
  killPids: sys.killPids,
}));
vi.mock("../../src/utils/instances.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/instances.js")>()),
  isOwned: sys.isOwned,
  workbenchIdentity: sys.workbenchIdentity,
  workbenchOwnership: sys.workbenchOwnership,
  readInstance: sys.readInstance,
}));
vi.mock("../../src/watchdog/probe.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/probe.js")>()),
  probeDialogs: sys.probeDialogs,
  answerDialog: sys.answerDialog,
}));

const { createWatcher, runWatcher, stamp } = await import("../../src/watchdog/wb-watch.js");
const { answerAction, registerWbWatch } = await import("../../src/tools/wb-watch-tool.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");

beforeEach(() => Object.values(sys).forEach((f) => f.mockClear()));
const untouched = () => Object.entries(sys).filter(([, f]) => f.mock.calls.length).map(([name]) => name);

const dir = () => mkdtempSync(join(home, "w-"));
const exe = "C:\\Tools\\ArmaReforgerWorkbenchSteamDiag.exe";
const opts = (stateDir: string) => ({
  pid: 70, owned: true, stateDir, dismiss: "watched" as const, autoRecover: true, recoverAfterMin: 5,
  host: "127.0.0.1", port: 5775, startTime: 7000, exe, profileMode: true,
});

describe("profile mode", () => {
  it("I1 profile recovery reports a refusal without any launch-owner read or act", async () => {
    let now = 1_000_000;
    const w = createWatcher({ ...opts(dir()), recoverAfterMin: 0 }, {
      now: () => now, identity: async (pid) => ({ state: "present", identity: { pid, created: 7000, exe } }),
      dismiss: vi.fn(), sample: () => ({ t: now, alive: true, wins: [{ hwnd: 1, cls: "Qt", text: "", visible: true, hung: true }] }),
    });
    await w.tick();
    now += 60_000;
    expect((await w.tick()).recoveryObservation).toBe("Manual handoff: profile mode. No recovery action taken.");
    expect(untouched()).toEqual([]);
  });

  it.each([false, true])("profile attach and exit ignore shared crash files (sweep override: %s)", async (override) => {
    const d = dir();
    const startTime = Date.now() - 1000;
    const logDir = join(d, "logs", `logs_${stamp(startTime)}`);
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "crash.log"), "Reason: foreign crash sentinel\r\n");
    writeFileSync(join(logDir, "console.log"), "foreign console sentinel\r\n");
    writeFileSync(join(logDir, "foreign.mdmp"), "not our dump");
    const crashReporters = vi.fn(sys.crashReporters);
    const sweep = vi.fn(() => undefined);
    let alive = true;
    await runWatcher(
      { ...opts(d), auto: true, startTime, logsRoot: join(d, "logs"), crashDir: join(d, "copies"), autoRecover: false },
      {
        probe: () => ({ stop: () => {} }),
        sample: () => ({ t: 0, alive, start: startTime, wins: [], crs: [{ pid: 90, ppid: 70, created: startTime + 1 }] }),
        identity: async (pid) => pid === 70 && alive ? { state: "present", identity: { pid, created: startTime, exe } } : { state: "absent" },
        wait: async () => { alive = false; },
        ...(override && { sweep }),
        crashReporters,
      }
    );
    const state = readFileSync(join(d, "70.json"), "utf8");
    const eventFile = join(d, "events.jsonl");
    const events = existsSync(eventFile) ? readFileSync(eventFile, "utf8") : "";
    expect(JSON.parse(state)).toMatchObject({ state: "exited", actions: [], lastLines: [] });
    expect(state + events).not.toMatch(/logDir|foreign|logs_|crashed|CRASH|SWEEP/);
    expect(existsSync(join(d, "copies"))).toBe(false);
    for (const f of [sweep, sys.saveCrashFolders, sys.copyCrashFiles, sys.processInfo, crashReporters, sys.killPids, sys.readInstance, sys.workbenchIdentity, sys.workbenchOwnership]) expect(f).not.toHaveBeenCalled();
  });

  it("I12 with profiles off the watcher reads the watched process as it starts", async () => {
    const identity = vi.fn(async () => ({ state: "absent" as const }));
    await runWatcher(
      { ...opts(dir()), profileMode: false, startTime: 7000, autoRecover: false },
      {
        hold: heldRun(7000),
        probe: () => ({ stop: () => {} }),
        sample: () => ({ t: 0, alive: false, start: 7000, wins: [], crs: [], port: null }),
        identity,
        sweep: () => undefined,
        crashReporters: () => [],
      }
    );
    expect(identity).toHaveBeenCalledWith(70);
  });

  it.each([
    [true, "dialogs are not answered in profile mode"],
    [false, "Ignore on the leak assert, Script Authorization by ENFUSION_SCRIPT_AUTH=rules"],
  ])("I11 the watcher's attach notice, profile mode %s", (profileMode, claim) => {
    const stateDir = dir();
    createWatcher({ ...opts(stateDir), auto: true, scriptAuth: "rules", profileMode }, { now: () => 1_000_000 } as never).init();
    const { action } = JSON.parse(readFileSync(join(stateDir, "events.jsonl"), "utf-8")) as { action: string };
    expect(action.replace(/^WATCH \d\d:\d\d:\d\d /, "")).toBe(`PID 70 attached automatically (not owned: no matching wb_launch record): ${claim}`);
  });

  it.each([false, true])(
    "wb_close save=true force=%s is refused with no read, call, close or kill",
    async (force) => {
      const client = new Proxy({}, { get: (_t, key) => { throw new Error(`client.${String(key)} used`); } });
      let h!: (a: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;
      registerWbLaunch({ registerTool: (n: string, _d: unknown, f: typeof h) => { if (n === "wb_close") h = f; } } as unknown as McpServer, { profile: "a" } as Config, client as never);
      expect(await h({ save: true, force })).toEqual({
        content: [{ type: "text", text: "**refused (saving is not available under a profile).** Save in Workbench or from a stdio session first. Nothing was sent." }],
        isError: true,
      });
      expect(untouched()).toEqual([]);
    }
  );

  const refused = "Nothing was pressed: wb_watch answer does not run in profile mode (HTTP profiles); answer the dialog from a stdio session or by hand.";
  const answer = { action: "answer" as const, pid: 19524, choice: "yes" as const, reason: "a rule" };

  it("I4 an explicit answer is refused with no watcher, window or process read and no press", async () => {
    const alive = vi.fn(() => true);
    const dialogs = vi.fn(async () => []);
    const press = vi.fn(async () => "answered Yes");
    const loadSet = vi.fn(() => undefined);
    const now = vi.fn(() => 0);
    expect(await answerAction(answer, { stateDir: dir(), alive, dialogs, press, created: () => 1000, refusal: () => undefined, loadSet, now, mode: "rules", profileMode: true })).toEqual({ text: refused, isError: true });
    for (const f of [alive, dialogs, press, loadSet, now]) expect(f).not.toHaveBeenCalled();
  });

  it("I4 wb_watch answer from a profile session is refused as registered", async () => {
    let h!: (a: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;
    registerWbWatch({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = f; } } as unknown as McpServer, { profile: "a" } as Config);
    expect(await h(answer)).toEqual({ content: [{ type: "text", text: refused }], isError: true });
    expect(untouched()).toEqual([]);
  });

  async function tick(win: object, over: object, later = 0) {
    const stateDir = dir();
    let now = 1_000_000;
    const deps = {
      sample: () => ({ t: 0, alive: true, start: 7000, wins: [win as never], crs: [], port: null }),
      identity: async (pid: number) => ({ state: "present" as const, identity: { pid, created: 7000, exe } }),
      now: () => now,
      dismiss: vi.fn(async () => "clicked"),
      readAuth: vi.fn(async () => undefined),
      answer: vi.fn(async () => "answered"),
      loadSet: vi.fn(() => undefined),
    };
    const w = createWatcher({ ...opts(stateDir), autoRecover: false, ...over }, deps);
    let s = await w.tick();
    now += later;
    if (later) {
      await w.tick();
      s = await w.tick();
    }
    for (const f of [deps.dismiss, deps.readAuth, deps.answer, deps.loadSet]) expect(f).not.toHaveBeenCalled();
    return s.actions;
  }

  const auth = { hwnd: 9001, cls: "Qt683QWindowIcon", text: "Script Authorization Required", visible: true, owner: 0, enabled: true };
  it.each(["rules", "all", "off"])("I5 mode %s: a Script Authorization dialog is not read or answered, and a note says so", async (scriptAuth) => {
    expect(await tick(auth, { scriptAuth })).toEqual([expect.stringMatching(/^AUTH \d\d:\d\d:\d\d PID 70 Script Authorization not answered: profile mode$/)]);
  });

  const leak = {
    hwnd: 7001, cls: "#32770", text: "Assertion Failed", visible: true, hung: false,
    children: [{ hwnd: 7002, cls: "Static", text: "Reason: Resources are leaking! Check log!" }, { hwnd: 7003, cls: "Button", text: "&Ignore" }],
  };
  it("I5 Ignore on the leak assert is not pressed, and one note says so", async () => {
    expect(await tick(leak, {}, 6000)).toEqual([expect.stringMatching(/^DIALOG \d\d:\d\d:\d\d PID 70 Ignore not pressed: profile mode$/)]);
  });
});
