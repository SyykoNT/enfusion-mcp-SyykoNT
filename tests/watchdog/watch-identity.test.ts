import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "emcp-wi-home-"));
process.env.USERPROFILE = process.env.HOME = home;
mkdirSync(join(home, ".enfusion-mcp"));
const sys = vi.hoisted(() => ({ created: 7000, real: false, killed: [] as number[] }));
vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  return {
    ...real,
    execFileSync: (...args: Parameters<typeof real.execFileSync>) =>
      args[0] === "netstat" ? "Active Connections\r\n" : Reflect.apply(real.execFileSync, undefined, args),
  };
});
vi.mock("../../src/utils/process.js", async (orig) => {
  const m = await orig<typeof import("../../src/utils/process.js")>();
  return {
    ...m,
    processInfo: (pid: number) => (sys.real ? m.processInfo(pid) : { pid, ppid: 1, cmd: "", created: sys.created }),
    killPids: (pids: number[]) => void sys.killed.push(...pids),
    crashReporters: () => [{ pid: 90, ppid: 4242, cmd: "CrashReporter.exe", created: 8000 }],
  };
});
const { runWatcher, stamp } = await import("../../src/watchdog/wb-watch.js");
const { WORKBENCH_INSTANCES, isWitnessed, pidInstanceFile } = await import("../../src/utils/instances.js");
const { writeRecord: writeInstance } = await import("../helpers/write-record.js");
const { holdProcess } = await import("../../src/watchdog/probe.js");
const { processInfo } = await import("../../src/utils/process.js");

afterAll(() => rmSync(home, { recursive: true, force: true }));

const win = process.platform === "win32";
const exe = join(home, "wb.exe");
const other = join(home, "other.exe");
writeFileSync(exe, "x");
writeFileSync(other, "y");

const leak = {
  hwnd: 6, cls: "#32770", text: "Assertion", visible: true,
  children: [{ hwnd: 7, cls: "Static", text: "Reason: Resources are leaking! Check log!" }, { hwnd: 8, cls: "Button", text: "&Ignore" }],
};

const record = (over: { created?: number; lane?: string; exe?: string; profile?: string; ownerPid?: number } = {}) =>
  writeInstance(pidInstanceFile(WORKBENCH_INSTANCES, 4242), {
    kind: "workbench", name: "wb", pid: 4242, port: 5775, created: 7000, startedAt: 7000, exe,
    ownerPid: 2_147_483_000, ownerStartedAt: 100, ownerCreated: 200, ...over,
  });
beforeEach(() => {
  rmSync(WORKBENCH_INSTANCES, { recursive: true, force: true });
  sys.killed = [];
  sys.created = 7000;
  record();
});

type Held = Array<{ created: number; image?: string; exited?: boolean } | undefined>;
async function watch(startTime: number | undefined, sampled: number, held: Held) {
  const stateDir = mkdtempSync(join(home, "state-"));
  const dismiss = vi.fn(async () => "clicked");
  let now = 1_000_000;
  let ticks = 0;
  let reads = 0;
  await runWatcher(
    { pid: 4242, startTime, exe, owned: true, stateDir, dismiss: "watched", autoRecover: false, recoverAfterMin: 5, host: "127.0.0.1", port: 5775 },
    {
      probe: () => ({ stop: () => {} }),
      sample: () => ({ t: now, alive: true, start: sampled, wins: [leak], crs: [], port: null }),
      now: () => now,
      identity: async (pid) => ticks < 4 ? { state: "present", identity: { pid, created: sampled, exe } } : { state: "absent" },
      wait: async () => void (ticks++, (now += 6000)),
      sweep: () => undefined,
      dismiss,
      hold: () => ({ read: async () => held[Math.min(reads++, held.length - 1)], close: () => {} }),
    }
  );
  return dismiss.mock.calls.length;
}

describe("a watcher acts only on the run it was given", () => {
  it.skipIf(process.platform !== "win32")("clicks for exactly the given creation time and exe", async () => {
    sys.created = 7000;
    expect(await watch(7000, 7000, [{ created: 7000, image: exe }])).toBeGreaterThan(0);
  });

  it("without a creation time it clicks nothing, and takes none from the sample", async () => {
    sys.created = 7000;
    expect(await watch(undefined, 7000, [{ created: 7000, image: exe }])).toBe(0);
  });

  it("the same PID with another creation time gets zero dismissals, also within 10 s", async () => {
    sys.created = 9000;
    expect(await watch(7000, 9000, [{ created: 9000, image: exe }])).toBe(0);
  });

  it.each<[string, Held]>([
    ["another exe", [{ created: 7000, image: other }]],
    ["an image it never read", [{ created: 7000 }]],
    ["no handle", [undefined]],
    ["a run that no longer matches by the time of the act", [{ created: 7001, image: exe }]],
    ["an image that cannot be read by the time of the act", [{ created: 7000 }]],
    ["a process that has exited", [{ created: 7000, exited: true }]],
  ])("%s: zero dismissals", async (_why, held) => {
    sys.created = 7000;
    expect(await watch(7000, 7000, held)).toBe(0);
  });
});

async function acts(over: { lane?: string; exe?: string | null; crash?: boolean; before?: () => void; ownerProfile?: string } = {}) {
  const stateDir = mkdtempSync(join(home, "state-"));
  const logs = join(stateDir, "logs", `logs_${stamp(7000)}`);
  mkdirSync(logs, { recursive: true });
  if (over.crash) writeFileSync(join(logs, "crash.log"), "Reason: boom\r\n");
  const did: string[] = [];
  let now = 1_000_000;
  let ticks = 0;
  const auth = { hwnd: 9, cls: "Qt", text: "Script Authorization Required", visible: true, children: [{ hwnd: 91, cls: "Text", text: "Allow script 'scripts/Game/A.c:3' \nto access potentially dangerous \nmethod 'FileIO.OpenFile'?" }] };
  const code = await runWatcher(
    {
      pid: 4242, startTime: 7000, exe: over.exe === null ? undefined : over.exe ?? process.execPath, lane: over.lane, ownerProfile: over.ownerProfile, owned: true, stateDir, dismiss: "watched", autoRecover: true, recoverAfterMin: 0, scriptAuth: "all",
      host: "127.0.0.1", port: 5775, logsRoot: join(stateDir, "logs"), crashDir: join(stateDir, "copies"),
    },
    {
      probe: () => ({ stop: () => {} }),
      sample: () => (over.before?.(), { t: now, alive: !over.crash, start: 7000, wins: [...(ticks < 2 ? [leak, auth] : []), { hwnd: 4, cls: "Qt", text: "World Editor", visible: true, hung: true, children: [] }], crs: [], port: null }),
      now: () => now,
      identity: async (pid) => !over.crash && ticks < 4 && pid === 4242
        ? { state: "present", identity: { pid, created: 7000, exe: process.execPath } } : { state: "absent" },
      wait: async () => void (ticks++, (now += 61_000)),
      sweep: () => undefined,
      dismiss: async () => (did.push("dismiss"), "clicked"),
      readAuth: async () => auth,
      answer: async () => (did.push("answer"), "answered"),
      loadSet: () => undefined,
      hold: () => ({ read: async () => (over.crash ? { created: 7000, exited: true } : { created: 7000, image: process.execPath }), close: () => {} }),
    }
  );
  return { code, did: [...did, ...sys.killed.map((pid) => `kill ${pid}`)] };
}

describe("a watcher acts only under a launch record of its lane", () => {
  it.skipIf(process.platform !== "win32")("positive control: its own run gets the dismissal and the answer, not an exit or end", async () => {
    record({ exe: process.execPath });
    const { did } = await acts();
    expect([...did].sort()).toEqual(["answer", "dismiss"]);
  });

  it.each([undefined, "W1"].flatMap((lane) => ["W3", "W2"].map((theirs): [string | undefined, string] => [lane, theirs])))(
    "a watcher of lane %j on a %s orphan's port: zero dismissals, answers, exits and kills",
    async (lane, theirs) => {
      record({ exe: process.execPath, lane: theirs });
      expect((await acts({ lane })).did).toEqual([]);
      expect((await acts({ lane, exe: process.execPath })).did).toEqual([]);
      expect((await acts({ lane, crash: true })).did).toEqual([]);
    }
  );

  it.each<[string, string | undefined, string | undefined]>([
    ["another HTTP profile's run of its own lane", "b", undefined],
    ["a run recorded outside a profile, watched for one", undefined, "a"],
  ])("%s: zero dismissals, answers, exits and kills", async (_n, theirs, mine) => {
    record({ exe: process.execPath, profile: theirs });
    expect((await acts({ ownerProfile: mine })).did).toEqual([]);
    expect((await acts({ ownerProfile: mine, crash: true })).did).toEqual([]);
  });

  it("a run whose MCP is not shown to have ended gets nothing from a watcher that MCP did not start", async () => {
    record({ exe: process.execPath, ownerPid: process.ppid });
    sys.created = 200;
    expect((await acts()).did).toEqual([]);
  });

  it("a record that names another lane after the attach stops every act", async () => {
    record({ exe: process.execPath });
    expect((await acts({ before: () => record({ exe: process.execPath, lane: "W3" }) })).did).toEqual([]);
  });

  it("a run no launch record names gets nothing, and one that gains a record after the attach still gets nothing", async () => {
    rmSync(WORKBENCH_INSTANCES, { recursive: true, force: true });
    expect((await acts({ before: () => record({ exe: process.execPath }) })).did).toEqual([]);
  });

  it("a record's exe cannot replace a missing selected image", async () => {
    record({ exe: other });
    expect((await acts({ exe: null })).did).toEqual([]);
  });

  async function witnessed(held: Held[number]) {
    const stateDir = mkdtempSync(join(home, "state-"));
    let ticks = 0;
    await runWatcher(
      { pid: 4242, startTime: 7000, exe, owned: true, stateDir, dismiss: "never", autoRecover: false, recoverAfterMin: 5, host: "127.0.0.1", port: 5775 },
      {
        probe: () => ({ stop: () => {} }),
        sample: () => ({ t: 0, alive: true, start: 7000, wins: [], crs: [{ pid: 90, ppid: 4242 }], port: null }),
        identity: async (pid) => ticks < 1 ? { state: "present", identity: { pid, created: 7000, exe } } : { state: "absent" },
        wait: async () => void ticks++,
        sweep: () => undefined,
        hold: () => ({ read: async () => held, close: () => {} }),
      }
    );
    return isWitnessed({ pid: 90, created: 8000, parentPid: 4242, parentCreated: 7000 });
  }

  it.each<[string, () => void, Held[number], boolean]>([
    ...(process.platform === "win32" ? [["its own live run", () => record(), { created: 7000, image: exe }, true] as [string, () => void, Held[number], boolean]] : []),
    ["a run of another lane", () => record({ lane: "W3" }), { created: 7000, image: exe }, false],
    ["a run of another profile", () => record({ profile: "b" }), { created: 7000, image: exe }, false],
    ["a run no record names", () => rmSync(WORKBENCH_INSTANCES, { recursive: true, force: true }), { created: 7000, image: exe }, false],
    ["a run that has exited", () => record(), { created: 7000, exited: true }, false],
    ["a reused PID", () => record(), { created: 9000, image: exe }, false],
  ])("a CrashReporter seen under %s", async (_n, setup, held, yes) => {
    rmSync(WORKBENCH_INSTANCES, { recursive: true, force: true });
    setup();
    expect(await witnessed(held)).toBe(yes);
  });

  it.each(["W2", "W9"])("no acting watcher runs on lane %s", async (lane) => {
    record({ exe: process.execPath, lane });
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await acts({ lane })).toEqual({ code: 1, did: [] });
    err.mockRestore();
  });
});

describe.skipIf(!win)("the held handle on a real process", { timeout: 60_000 }, () => {
  it("answers with the creation time the other reads give, the running image, and still after the process has exited", async () => {
    sys.real = true;
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
    const held = holdProcess(child.pid!);
    try {
      const first = (await held.read())!;
      expect(first.created).toBe(processInfo(child.pid!)!.created);
      expect(statSync(first.image!).ino).toBe(statSync(process.execPath).ino);
      const sample = await (await import("../../src/watchdog/win-helper.js")).helper.sample(child.pid!, 1);
      expect(sample).toMatchObject({ start: first.created });
      const exited = new Promise((r) => child.once("exit", r));
      child.kill();
      await exited;
      expect(await held.read()).toEqual({ created: first.created, exited: true });
    } finally {
      held.close();
      child.kill();
      sys.real = false;
    }
  });
});
