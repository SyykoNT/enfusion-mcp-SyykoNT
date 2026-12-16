import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { writeRecord } from "../helpers/write-record.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";
import type { PreflightProbe } from "../../src/workbench/launch-preflight.js";
import { buildHarmlessExe, setSleep } from "../helpers/harmless-exe.js";
import { installFixture } from "../helpers/launch.js";

const home = mkdtempSync(join(tmpdir(), "emcp-rep-home-"));
process.env.USERPROFILE = process.env.HOME = home;
const pf = await import("../../src/workbench/launch-preflight.js");
const { processInfo, isAlive } = await import("../../src/utils/process.js");

const win = process.platform === "win32";
const dir = mkdtempSync(join(tmpdir(), "emcp-rep-"));
const started: ChildProcess[] = [];
let exe = "";
beforeAll(() => {
  if (!win) return;
  exe = buildHarmlessExe(join(dir, "NotAReporter.exe"));
  setSleep(exe, 60_000);
}, 60_000);
afterAll(async () => {
  started.forEach((c) => c.kill());
  await new Promise((r) => setTimeout(r, 500));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  rmSync(home, { recursive: true, force: true });
}, 30_000);

describe.skipIf(!win)("ending exactly the observed process", { timeout: 90_000 }, () => {
  it("spares a process that replaced the observed one, and ends the observed one", async () => {
    const child = spawn(exe, [], { stdio: "ignore", windowsHide: true });
    started.push(child);
    const pid = child.pid!;
    const created = processInfo(pid)!.created;
    expect(await pf.probe.kill(pid, 30_000, { created: created - 1_000, path: exe })).toBe("the process with this PID is not the one that was observed");
    expect(await pf.probe.kill(pid, 30_000, { created, path: join(dir, "Other.exe") })).toBe("the process with this PID is not the one that was observed");
    expect(isAlive(pid)).toBe(true);
    expect(await pf.probe.kill(pid, 30_000, { created, path: exe })).toBeUndefined();
    await new Promise((r) => setTimeout(r, 500));
    expect(isAlive(pid)).toBe(false);
  });

  it("asks the caller only once the handle is held, and a reason there keeps the process", async () => {
    const child = spawn(exe, [], { stdio: "ignore", windowsHide: true });
    started.push(child);
    const pid = child.pid!;
    const created = processInfo(pid)!.created;
    const asked = vi.fn(() => "kept");
    expect(await pf.probe.kill(pid, 30_000, { created: created - 1_000, path: exe }, asked)).toBe("the process with this PID is not the one that was observed");
    expect(asked).not.toHaveBeenCalled();
    expect(await pf.probe.kill(pid, 30_000, { created, path: exe }, asked)).toBe("kept");
    expect(asked).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(isAlive(pid)).toBe(true);
    child.kill();
  });
});

describe("a left CrashReporter in the preflight", () => {
  const reporter = { pid: 600, ppid: 500, name: "CrashReporter.exe", path: "C:\\CrashReporter.exe", created: 2_000 };
  const run = async (recordProfile: string | undefined, profile: string | undefined, kept?: string, lane?: string, exeOf?: string) => {
    const kill = vi.fn(async () => kept);
    const saveCrashes = vi.fn(async () => "crash logs were copied to X");
    const probe: PreflightProbe = {
      ...pf.probe,
      platform: "win32",
      netApi: async () => ({ enabled: 1 }),
      listeners: async () => JSON.stringify([{ LocalPort: 445, OwningProcess: 4 }]),
      processes: async () => [reporter],
      alive: (pid) => pid === 600,
      record: () => ({ kind: "workbench", pid: 500, port: 5775, created: 1_500, profile: recordProfile, exe: exeOf }) as never,
      kill,
      refusal: () => undefined,
      witnessed: () => true,
      saveCrashes,
      wait: async () => {},
    };
    const r = await pf.preflight({ config: { profile, ...(lane ? { lane, workbenchLaneExe: exeOf, workbenchLaneExes: [exeOf], workbenchPath: join(dir, "Tools") } : {}) } as Config, host: "127.0.0.1", port: 5775, probe, owner: async () => ({ state: "none", why: "" }) as never });
    return { r, kill, saveCrashes };
  };

  it.each([["a", "b"], ["a", undefined], [undefined, "b"]])("of a run of profile %j is left alone by a session of profile %j", async (theirs, mine) => {
    const { r, kill, saveCrashes } = await run(theirs, mine);
    expect([saveCrashes.mock.calls.length, kill.mock.calls.length, r.effects]).toEqual([0, 0, undefined]);
  });

  it.skipIf(!win)("of this lane's own dead run on a lane is named and left: no crash copy and no end", async () => {
    installFixture(dir);
    const mine = join(dir, "ExampleWorkbench.exe");
    writeFileSync(mine, "lane");
    const { r, kill, saveCrashes } = await run(undefined, undefined, undefined, "W2", mine);
    expect([saveCrashes.mock.calls.length, kill.mock.calls.length, r.effects]).toEqual([0, 0, undefined]);
    expect(r.notes.join()).toContain("CrashReporter PID 600 was left: on lanes W2 to W9 wb_launch copies no crash logs and ends nothing.");
  });

  const rules: [string, object, string | undefined][] = [
    ["of an MCP that has ended", {}, undefined],
    ["naming another lane", { lane: "W3" }, "the launch record is lane W3's, not this one's"],
    ["of an MCP that is still running", { ownerPid: process.ppid, ownerCreated: "live" }, "started by another MCP that is still running, or whose end could not be shown"],
    ["of another run by then", { created: 9_000 }, "the process start time differs from the launch record (PID reused)"],
  ];
  for (const [name, over, why] of rules) {
    const readsLiveParent = (over as { ownerCreated?: string }).ownerCreated === "live";
    it.skipIf(!win && readsLiveParent)(`the end of a reporter asks the record rule: a record ${name}`, async () => {
      const { pidInstanceFile, WORKBENCH_INSTANCES } = await import("../../src/utils/instances.js");
      const live = readsLiveParent ? { ownerCreated: processInfo(process.ppid)!.created } : {};
      expect(WORKBENCH_INSTANCES.startsWith(home)).toBe(true);
      const file = pidInstanceFile(WORKBENCH_INSTANCES, 2_000_000_001);
      writeRecord(file, { kind: "workbench", name: "wb", pid: 2_000_000_001, port: 5775, created: 1_500, startedAt: 1_500, exe: "wb.exe", ownerPid: 2_147_483_000, ownerStartedAt: 100, ownerCreated: 200, ...over, ...live });
      try {
        expect(pf.probe.refusal(2_000_000_001, 1_500, {})).toBe(why);
      } finally {
        rmSync(file, { force: true });
      }
    });
  }

  it("that was replaced before the handle opened is not ended, and its PID is named with no end request claimed", async () => {
    const { r, kill } = await run(undefined, undefined, "the process with this PID is not the one that was observed");
    expect(kill).toHaveBeenCalledWith(600, expect.any(Number), reporter, expect.any(Function));
    expect(r.notes).toContain("CrashReporter PID 600 was not ended: the process with this PID is not the one that was observed.");
    expect(r.notes.join()).not.toMatch(/Ended CrashReporter|Sent an end request/);
    expect(r.effects).toEqual(["crash logs were copied to X"]);
  });

  it("even a witnessed profile reporter triggers only a generic notice", async () => {
    const { r, kill, saveCrashes } = await run("a", "a");
    expect(r).toEqual({ notes: ["crash copy is not available for this profile launch yet"] });
    expect(saveCrashes).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });
});

describe("a left CrashReporter must have been seen under its live parent", () => {
  async function left(reporter: { pid: number; ppid: number; name: string; path: string; created: number }, kill?: PreflightProbe["kill"]) {
    const ends = vi.fn(kill ?? (async () => {}));
    const probe: PreflightProbe = {
      ...pf.probe,
      platform: "win32",
      netApi: async () => ({ enabled: 1 }),
      listeners: async () => JSON.stringify([{ LocalPort: 445, OwningProcess: 4 }]),
      processes: async () => (ends.mock.calls.length ? [] : [reporter]),
      alive: (pid) => pid === reporter.pid,
      saveCrashes: async () => "crash logs were copied to X",
      kill: ends,
      wait: async () => {},
    };
    const r = await pf.preflight({ config: {} as Config, host: "127.0.0.1", port: 5775, probe, owner: async () => ({ state: "none", why: "" }) as never });
    return { r, ends };
  }
  async function recordRun(pid: number, created: number) {
    const m = await import("../../src/utils/instances.js");
    expect(m.WORKBENCH_INSTANCES.startsWith(home)).toBe(true);
    writeRecord(m.pidInstanceFile(m.WORKBENCH_INSTANCES, pid), { kind: "workbench", name: "wb", pid, port: 5775, created, startedAt: created, exe: "wb.exe", ownerPid: 2_147_483_000, ownerStartedAt: 100, ownerCreated: 200 });
    return m;
  }

  it.each<[string, object | undefined]>([
    ["no witness", undefined],
    ["a witness of another reporter creation time", { pid: 600, created: 19_999, parentPid: 101, parentCreated: 1_500 }],
    ["a witness under another parent run", { pid: 600, created: 20_000, parentPid: 101, parentCreated: 9_000 }],
  ])("a reused parent PID (an unrecorded run took PID 101, left a reporter and exited), %s: no end request, the PID named", async (_n, witness) => {
    const m = await recordRun(101, 1_500);
    rmSync(join(m.WORKBENCH_INSTANCES, "600.emcp-reporter.json"), { force: true });
    if (witness) await m.writeWitness(witness as never);
    const { r, ends } = await left({ pid: 600, ppid: 101, name: "CrashReporter.exe", path: "C:\\CrashReporter.exe", created: 20_000 });
    expect(ends).not.toHaveBeenCalled();
    expect(r.notes).toContain("CrashReporter PID 600 was left: no watcher saw it under Workbench PID 101 while that ran. Close it by hand.");
  });

  it.skipIf(!win)("one the watcher saw under the owned run is ended through the handle", async () => {
    const child = spawn(exe, [], { stdio: "ignore", windowsHide: true });
    started.push(child);
    const pid = child.pid!;
    const created = processInfo(pid)!.created;
    const m = await recordRun(101, created - 5_000);
    const { witnessReporters } = await import("../../src/watchdog/wb-watch.js");
    await witnessReporters({ pid: 101, startTime: created - 5_000 }, async () => true, () => [{ pid, ppid: 101, cmd: "", created }], m.WORKBENCH_INSTANCES);
    const { r, ends } = await left({ pid, ppid: 101, name: "CrashReporter.exe", path: exe, created }, pf.probe.kill);
    expect(ends).toHaveBeenCalledTimes(1);
    expect(r.notes.join()).toContain(`Ended CrashReporter PID ${pid}, left by Workbench PID 101`);
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 15_000, interval: 200 });
  });
});

describe("a reporter no watcher saw accounts for no listener", () => {
  const unseen = { pid: 600, ppid: 101, name: "CrashReporter.exe", path: "C:\\CrashReporter.exe", created: 20_000 };
  const witnessedOne = { pid: 601, ppid: 102, name: "CrashReporter.exe", path: "C:\\CrashReporter.exe", created: 30_000 };

  it.each<[string, (typeof unseen)[]]>([
    ["alone, holding the port", [unseen]],
    ["holding the port beside a witnessed one", [unseen, witnessedOne]],
  ])("%s: refused naming PID 600, zero crash copies and zero end requests", async (_n, rows) => {
    const m = await import("../../src/utils/instances.js");
    expect(m.WORKBENCH_INSTANCES.startsWith(home)).toBe(true);
    for (const [pid, created] of [[101, 1_500], [102, 2_500]]) {
      writeRecord(m.pidInstanceFile(m.WORKBENCH_INSTANCES, pid), { kind: "workbench", name: "wb", pid, port: 5775, created, startedAt: created, exe: "wb.exe", ownerPid: 2_147_483_000, ownerStartedAt: 100, ownerCreated: 200 });
    }
    rmSync(join(m.WORKBENCH_INSTANCES, "600.emcp-reporter.json"), { force: true });
    await m.writeWitness({ pid: 601, created: 30_000, parentPid: 102, parentCreated: 2_500 });
    const kill = vi.fn(async () => {});
    const saveCrashes = vi.fn(async () => "crash logs were copied to X");
    const input = {
      config: {} as Config, host: "127.0.0.1", port: 5775, owner: async () => ({ state: "none", why: "" }) as never,
      probe: {
        ...pf.probe,
        platform: "win32",
        netApi: async () => ({ enabled: 1 }),
        listeners: async () => JSON.stringify([{ LocalPort: 5775, OwningProcess: 600 }]),
        processes: async () => rows,
        alive: (pid: number) => rows.some((r) => r.pid === pid),
        kill,
        saveCrashes,
        wait: async () => {},
      } as PreflightProbe,
    };
    expect(await pf.leftoverHoldsPort(input)).toBe(false);
    const r = await pf.preflight(input);
    expect([saveCrashes.mock.calls.length, kill.mock.calls.length, r.effects]).toEqual([0, 0, undefined]);
    expect(r.refuse).toContain("Refused: port 5775 is also listed for PID 600");
    expect(r.refuse).toContain("CrashReporter PID 600 was left: no watcher saw it under Workbench PID 101 while that ran.");
  });
});
