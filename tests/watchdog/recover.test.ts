import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "../helpers/rm-tree.js";
import { pidInstanceFile } from "../../src/utils/instances.js";
import type { IdentityRead } from "../../src/utils/process.js";
import { readProcessIdentity } from "../../src/utils/process.js";

const effects = vi.hoisted(() => ({
  connect: vi.fn(), issue: vi.fn(), send: vi.fn(), end: vi.fn(), reporters: vi.fn(), booking: vi.fn(),
}));
const recordRead = vi.hoisted(() => vi.fn<(file: string) => void>());
const spawn = vi.hoisted(() => vi.fn(() => 3434));
vi.mock("node:fs", async (actual) => {
  const fs = await actual<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: ((file: string, ...args: unknown[]) => {
      if (String(file).includes("booking-fixture")) effects.booking(file);
      if (String(file).endsWith("4242.emcp-instance.json")) recordRead(file);
      return Reflect.apply(fs.readFileSync, fs, [file, ...args]);
    }) as typeof fs.readFileSync,
  };
});
vi.mock("../../src/workbench/client.js", () => ({
  WorkbenchClient: class {
    constructor() { effects.connect(); }
    issuePinned() { return effects.issue(); }
    callPinned() { effects.send(); }
    call() { effects.send(); }
    rawCall() { effects.send(); }
    callBound() { effects.send(); }
  },
}));
vi.mock("../../src/workbench/launch-preflight.js", () => ({ probe: { kill: effects.end, processes: effects.reporters } }));
vi.mock("../../src/utils/instances.js", async (actual) => ({
  ...await actual<typeof import("../../src/utils/instances.js")>(), ownCreated: () => 1234,
}));
vi.mock("../../src/utils/process.js", async (actual) => ({
  ...await actual<typeof import("../../src/utils/process.js")>(),
  killPids: effects.end,
  crashReporters: effects.reporters,
  spawnDetached: spawn,
}));

const watcher = await import("../../src/watchdog/wb-watch.js");
const { formatReport, main, readWatchState, runWatcher, stamp, startWatcher } = watcher;
const target = { pid: 4242, created: new Date(2026, 11, 2, 6).getTime(), exe: "C:\\Tools\\ArmaReforgerWorkbenchSteamDiag.exe" };
const owner = { pid: 4243, created: target.created - 1000, exe: "C:\\Tools\\node.exe" };
const present = (identity = target): IdentityRead => ({ state: "present", identity });
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  recordRead.mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "emcp-observe-"));
  roots.push(root);
  const logs = join(root, "logs");
  const logDir = join(logs, `logs_${stamp(target.created)}`);
  const crashDir = join(root, "saved");
  mkdirSync(logDir, { recursive: true });
  const booking = join(root, "booking-fixture");
  const launch = {
    ...target, kind: "workbench", name: "fixture", port: 5775, startedAt: target.created,
    ownerPid: owner.pid, ownerCreated: owner.created, ownerStartedAt: owner.created,
  };
  const file = pidInstanceFile(root, target.pid);
  const record = (extra: object = {}) => writeFileSync(file, JSON.stringify({ ...launch, ...extra }));
  record();
  writeFileSync(join(logDir, "console.log"), "06:00:01.000 ENGINE : Application hangs (generated dump and waiting)\n");
  const args = [
    "--pid", `${target.pid}`, "--start-time", `${target.created}`, "--exe", target.exe, "--owned",
    "--owner-pid", `${owner.pid}`, "--owner-created", `${owner.created}`, "--auto-recover",
    "--recover-after-min", "0", "--state-dir", root, "--logs-root", logs, "--crash-dir", crashDir,
  ];
  const state = () => {
    const read = readWatchState(root, target.pid);
    if (read.kind !== "record") throw new Error(`state is ${read.kind}`);
    return read.record;
  };
  const crash = () => {
    const p = join(logDir, "crash.log");
    writeFileSync(p, "Reason: fixture crash\r\n");
    utimesSync(p, new Date(target.created + 5000), new Date(target.created + 5000));
  };
  const cli = async ({
    flags = [] as string[], endAt = 185_000, change = (_elapsed: number) => {},
    identity = (_elapsed: number, pid: number): IdentityRead | Promise<IdentityRead> => present(pid === owner.pid ? owner : target),
    reporter = false, hung = false, argv = args, portOf = (_elapsed: number) => target.pid,
  } = {}) => {
    let elapsed = 0;
    return main([...argv, ...flags], (opts) => runWatcher(opts, {
      instances: root, now: () => target.created + 2000 + elapsed,
      identity: async (pid) => pid === process.pid ? present({ ...owner, pid }) : pid === target.pid && elapsed >= endAt ? { state: "absent" } : identity(elapsed, pid),
      hold: () => ({ read: async () => ({ created: target.created, image: target.exe, exited: false }), close: vi.fn() }),
      sample: () => ({
        t: elapsed, alive: false, start: target.created + 1, port: portOf(elapsed),
        crs: reporter ? [{ pid: 5555, ppid: target.pid }] : [],
        wins: hung ? [{ hwnd: 1, cls: "Qt", text: "", visible: true, hung: true }] : [],
      }),
      probe: () => ({ stop: vi.fn() }), sweep: () => undefined,
      wait: async (ms) => { elapsed += ms; change(elapsed); },
    }));
  };
  return { root, logs, logDir, crashDir, booking, launch, record, cli, state, crash };
}

function noEffects() {
  for (const spy of Object.values(effects)) expect(spy).not.toHaveBeenCalled();
}

describe("watcher manual handoff through CLI and real ticks", () => {
  it("exposes no legacy recovery entry point", () => {
    expect(watcher).not.toHaveProperty("recover");
    expect(watcher).not.toHaveProperty("exitDecision");
    expect(watcher).not.toHaveProperty("endReporter");
  });
  it.each([
    [undefined, undefined], ["session: fixture\r\n", "opaque"], ["GRANT plausible journal", "{bad"],
    ["snapshot", undefined], ["missing", "opaque"], ["directory", "bad"],
  ])("leaves booking input untouched (%s) and reports verified observation", async (content, grant) => {
    const f = fixture();
    if (grant !== undefined) vi.stubEnv("ENFUSION_WORKBENCH_GRANT", grant);
    if (content === "directory") mkdirSync(f.booking);
    else if (content && content !== "missing") writeFileSync(f.booking, content);
    const flags = content === undefined ? [] : ["--session", "fixture", "--lock", f.booking];
    expect(await f.cli({ flags })).toBe(0);
    expect(f.state().process).toEqual(target);
    expect(formatReport(f.state())).toContain("Manual handoff: verified live Workbench");
    expect(f.state().actions.filter((line) => line.includes("Manual handoff"))).toHaveLength(1);
    noEffects();
    if (content && content !== "missing" && content !== "directory") expect(readFileSync(f.booking, "utf8")).toBe(content);
    effects.booking.mockClear();
    expect(await f.cli({ flags, endAt: 10_000 })).toBe(0);
    expect(f.state().state).toBe("exited");
    noEffects();
  });

  it("runs the production spawn arguments unchanged through the worker parser", async () => {
    const f = fixture();
    vi.stubEnv("ENFUSION_WORKBENCH_LOCK", f.booking);
    vi.stubEnv("ENFUSION_WORKBENCH_GRANT", "opaque");
    f.record({ ownerCreated: owner.created + 1 });
    expect(await startWatcher({
      ...target, startTime: target.created, owned: true, autoRecover: true, port: 5775, host: "127.0.0.1",
      stateDir: f.root, logsRoot: f.logs, crashDir: f.crashDir, dismiss: "never",
    })).toBe(3434);
    const argv = (spawn.mock.calls[0] as unknown as [string, string[]])[1].slice(1);
    expect(argv).not.toContain("--session");
    expect(argv).not.toContain("--lock");
    expect(argv).not.toContain("opaque");
    expect(argv).toContain(target.exe);
    await f.cli({
      argv, endAt: 320_000, reporter: true,
      change: (elapsed) => { if (elapsed === 310_000) f.crash(); },
      identity: (_elapsed, pid) => pid === owner.pid ? { state: "absent" } : present(),
    });
    expect(f.state().recoveryObservation).toContain("verified live Workbench");
    expect(f.state().state).toBe("crashed");
    expect(existsSync(f.crashDir)).toBe(true);
    noEffects();
  });

  it("retries an owner read at 0, 60 and 120 s only, then hands off", async () => {
    const f = fixture();
    f.record({ ownerCreated: owner.created + 1 });
    const times: number[] = [];
    await f.cli({ identity: (elapsed, pid) => {
      if (pid !== owner.pid) return present();
      times.push(elapsed);
      return { state: "unknown" };
    } });
    expect(times).toEqual([0, 60_000, 120_000]);
    expect(f.state().actions.filter((line) => line.includes("will retry"))).toHaveLength(2);
    expect(formatReport(f.state())).toContain("Manual handoff: launch owner could not be read");
    noEffects();
  });

  it("sees a transient owner read succeed on retry without invoking recovery", async () => {
    const f = fixture();
    f.record({ ownerCreated: owner.created + 1 });
    await f.cli({ identity: (elapsed, pid) => pid === owner.pid ? { state: elapsed === 0 ? "unknown" : "absent" } : present() });
    expect(f.state().actions).toContain("Observation 1: launch owner could not be read; will retry.");
    expect(f.state().recoveryObservation).toContain("verified live Workbench");
    noEffects();
  });

  it("cannot read an occupied owner PID with a different clock as absent", async () => {
    const f = fixture();
    f.record({ ownerCreated: owner.created + 1 });
    await f.cli({ identity: (_elapsed, pid) => pid === owner.pid ? present(owner) : present() });
    expect(f.state().recoveryObservation).toContain("its end is not proved");
    noEffects();
  });

  it("keeps watching through a contradictory CIM time until a handle observation arrives", async () => {
    const f = fixture();
    const snapshots: string[] = [];
    await f.cli({
      endAt: 10_000,
      identity: (elapsed, pid) => readProcessIdentity(pid, async () => JSON.stringify([elapsed === 0
        ? { ProcessId: pid, Created: target.created + 1, ExecutablePath: target.exe }
        : { ProcessId: pid, NativeCreated: target.created, ExecutablePath: target.exe }])),
      change: () => { snapshots.push(f.state().state); },
    });
    expect(snapshots[0]).toBe("unknown");
    expect(snapshots).not.toContain("exited");
    expect(f.state()).toMatchObject({ state: "exited", process: target });
    noEffects();
  });

  it("hands off on a foreign listener or profile and never revisits the refusal", async () => {
    const foreignPort = fixture();
    await foreignPort.cli({ portOf: (elapsed) => elapsed === 0 ? 9999 : target.pid });
    expect(foreignPort.state().actions).toEqual(["Manual handoff: NET API port belongs to another process. No recovery action taken."]);
    const foreignProfile = fixture();
    foreignProfile.record({ profile: "foreign" });
    await foreignProfile.cli({ change: (elapsed) => { if (elapsed === 5000) foreignProfile.record(); } });
    expect(foreignProfile.state().actions).toEqual(["Manual handoff: launch record does not match the selected run. No recovery action taken."]);
    noEffects();
  });

  it.each([{ exe: "C:\\Other.exe" }, { startedAt: target.created - 1 }, { extra: { x: 42 } }, { ownerPid: 4343 }])(
    "does not replace the pinned whole launch record (%j)",
    async (change) => {
      const f = fixture();
      await f.cli({ flags: ["--recover-after-min=1"], change: (elapsed) => { if (elapsed === 5000) f.record(change); } });
      expect(f.state().recoveryObservation).toContain("launch record changed");
      noEffects();
    },
  );

  it.each(["replaced", "unreadable"])("checks the launch record again after the awaited live observation: %s", async (mode) => {
    const f = fixture();
    let targetReads = 0;
    await f.cli({
      identity: () => {
        if (++targetReads === 2) {
          if (mode === "replaced") f.record({ extra: "changed during read" });
          else recordRead.mockImplementationOnce(() => { throw Object.assign(new Error("fixture refusal"), { code: "EIO" }); });
        }
        return present();
      },
    });
    if (mode === "replaced") expect(f.state().recoveryObservation).toContain("launch record changed");
    else {
      expect(f.state().actions).toContain("Observation 1: launch record unreadable; will retry.");
      expect(f.state().recoveryObservation).toContain("verified live Workbench");
    }
    noEffects();
  });

  it("under a profile neither observes a recovery record nor looks for reporters to end", async () => {
    const f = fixture();
    f.crash();
    await f.cli({ flags: ["--profile-mode"], endAt: 70_000, reporter: true, hung: true });
    expect(f.state()).toMatchObject({
      state: "exited", lastLines: [],
      recoveryObservation: "Manual handoff: profile mode. No recovery action taken.",
    });
    expect(f.state()).not.toHaveProperty("logDir");
    expect(existsSync(f.crashDir)).toBe(false);
    expect(recordRead).not.toHaveBeenCalled();
    noEffects();
  });

  it("copies eligible logs but leaves a plausible reporter alone after a crash", async () => {
    const f = fixture();
    f.crash();
    await f.cli({ reporter: true, endAt: 10_000, flags: ["--lock", f.booking, "--session", "fixture"] });
    expect(f.state().state).toBe("crashed");
    expect(f.state().actions.join("\n")).toContain("not ended (manual handoff)");
    expect(existsSync(f.crashDir)).toBe(true);
    noEffects();
  });

  it("probe samples do not prove death, and an image mismatch is not a replaced PID", async () => {
    const f = fixture();
    let beforeEnd = 0;
    await f.cli({
      identity: (elapsed) => elapsed === 5000 ? { state: "unknown" }
        : elapsed === 10_000 ? present({ ...target, exe: "C:\\Other.exe" })
        : elapsed >= 20_000 ? present({ ...target, created: target.created + 1 }) : present(),
      change: (elapsed) => {
        if (elapsed === 10_000 || elapsed === 15_000) {
          expect(f.state().state).toBe("unknown");
          beforeEnd++;
        }
        if (elapsed === 15_000) f.crash();
      },
    });
    expect(beforeEnd).toBe(2);
    expect(f.state()).toMatchObject({ state: "exited", kind: "PID replaced" });
    expect(f.state().crash).toBeUndefined();
    expect(existsSync(f.crashDir)).toBe(false);
    noEffects();
  });

  it.each(["1e3", "0x10", "9007199254740992"])("legacy start time %s does not give a selecting identity", async (start) => {
    const f = fixture();
    let beforeEnd = false;
    await f.cli({
      flags: [`--start-time=${start}`], endAt: 5000,
      change: () => {
        expect(f.state().state).toBe("unknown");
        beforeEnd = true;
      },
    });
    expect(beforeEnd).toBe(true);
    expect(f.state()).not.toHaveProperty("process");
    expect(f.state()).toMatchObject({ state: "exited", kind: "PID absent" });
    expect(f.state()).not.toHaveProperty("recoveryObservation");
    noEffects();
  });

  it("tripwires detect connects, writes, end calls and booking reads", async () => {
    const f = fixture();
    const { WorkbenchClient } = await import("../../src/workbench/client.js");
    const { killPids } = await import("../../src/utils/process.js");
    writeFileSync(f.booking, "session: fixture");
    readFileSync(f.booking);
    await new WorkbenchClient("127.0.0.1", 5775).callBound("EMCP_WB_Exit", {}, { pid: target.pid, created: target.created, refuse: () => undefined });
    killPids([target.pid]);
    for (const spy of [effects.connect, effects.send, effects.end, effects.booking]) expect(spy).toHaveBeenCalledOnce();
  });
});
