import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { ImageRow } from "../../src/utils/workbench-proc.js";
import { installFixture } from "../helpers/launch.js";

const home = mkdtempSync(join(tmpdir(), "emcp-cc-home-"));
process.env.USERPROFILE = process.env.HOME = home;

const CREATED = 1_761_890_000_000;
const sys = vi.hoisted(() => ({
  alive: [] as number[],
  rows: [] as unknown[] | Error,
  imageReads: 0,
  infos: [] as number[],
  opened: [] as number[],
  signals: [] as unknown[][],
  handles: 0,
  port: new Map<number, number>(),
  reads: undefined as number | undefined,
}));
vi.mock("node:fs", async (orig) => {
  const m = await orig<typeof import("node:fs")>();
  const readFileSync = ((path: unknown, ...rest: unknown[]) => {
    if (sys.reads !== undefined && String(path).endsWith(".emcp-instance.json") && sys.reads-- <= 0) throw new Error("unreadable");
    return (m.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof m.readFileSync;
  return { ...m, default: { ...m, readFileSync }, readFileSync };
});
vi.mock("../../src/utils/workbench-image.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/workbench-image.js")>()), findWorkbenchPids: () => [...sys.alive] }));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  sleep: async () => {},
  processInfo: (pid: number) => (sys.infos.push(pid), { pid, ppid: 1, cmd: "wb.exe", created: 1_761_890_000_000 }),
  killPids: (pids: number[], ...rest: unknown[]) => {
    sys.signals.push([pids, ...rest]);
    sys.alive = sys.alive.filter((p) => !pids.includes(p));
  },
}));
vi.mock("../../src/utils/workbench-proc.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/workbench-proc.js")>()),
  readImageRows: async (keep: (row: ImageRow) => boolean, only?: number[]) => {
    sys.imageReads++;
    if (sys.rows instanceof Error) throw sys.rows;
    const rows = (sys.rows as ImageRow[]).filter((r) => !only || only.includes(r.pid));
    sys.opened.push(...rows.map((r) => r.pid));
    return rows.filter(keep);
  },
  readImageRowsSync: () => (sys.handles++, []),
  processInfoAsync: async (pid: number) => (sys.handles++, (sys.rows as ImageRow[]).filter((r) => r.pid === pid).map((r) => ({ pid, ppid: 0, cmd: "", exe: r.exe, created: r.created }))[0]),
  readListeners: async () => JSON.stringify([{ LocalPort: 445, OwningProcess: 4 }, ...[...sys.port].map(([LocalPort, OwningProcess]) => ({ LocalPort, OwningProcess }))]),
  killProcess: async () => (sys.handles++, { outcome: "failed" as const }),
  boundRun: async () => (sys.handles++, undefined),
  endProcess: async () => (sys.handles++, "not here"),
  startHolder: async () => (sys.handles++, "busy" as const),
}));

const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { WORKBENCH_INSTANCES, pidInstanceFile } = await import("../../src/utils/instances.js");
const { writeRecord: writeInstance } = await import("../helpers/write-record.js");

const win = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "emcp-cc-"));
const { exe: stock } = installFixture(root);
const lane2 = join(root, "lanes", "ExampleWorkbench.exe");
mkdirSync(dirname(lane2), { recursive: true });
writeFileSync(lane2, "lane two");
afterAll(() => rmSync(root, { recursive: true, force: true }));

function record(pid: number, exe: string, port: number | undefined, lane?: string) {
  mkdirSync(WORKBENCH_INSTANCES, { recursive: true });
  writeInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid), {
    kind: "workbench", name: "wb", pid, port, created: CREATED, startedAt: CREATED, exe, lane,
    ownerPid: 2_147_483_000, ownerStartedAt: CREATED - 1000, ownerCreated: CREATED - 900,
  });
}
const running = (pid: number, exe: string | undefined) => {
  sys.alive = [pid];
  sys.rows = [{ pid, name: "w.exe", created: CREATED, ...(exe ? { exe } : {}) }];
};

function close(lane: string | undefined, port = 5775, over: Partial<Config> = {}) {
  const config = { lane, workbenchHost: "127.0.0.1", workbenchPort: port, workbenchPath: join(root, "Tools"), workbenchLaneExes: [lane2], projectPath: root, ...over } as Config;
  const client = new WorkbenchClient("127.0.0.1", port, config);
  const listeners = vi.fn(async () => JSON.stringify([{ LocalPort: 445, OwningProcess: 4 }]));
  client.ownerProbe = { platform: "win32", listeners, proc: async () => undefined };
  client.worldProbe = { netstat: async () => "", titles: async () => ({ unavailable: "not reached" }) };
  client.holdCloseRun = async (run) => {
    sys.opened.push(run.pid);
    return { kind: "held", holder: { state: async () => "running", check: async () => undefined, kill: async () => { sys.signals.push([[run.pid], true]); return { issued: true, state: "exited" }; }, close: () => {} } };
  };
  client.closeSocket = async (_p, _bytes, _ms, _limit, _check, auth) => ({ kind: "refused", why: auth() ?? "no listener" });
  const sent = [vi.spyOn(client, "call"), vi.spyOn(client, "rawCall"), vi.spyOn(client, "callBound"), vi.spyOn(client, "callPinned")];
  const tools: Record<string, (a: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>> = {};
  registerWbLaunch({ registerTool: (n: string, _d: unknown, h: (typeof tools)[string]) => { tools[n] = h; } } as unknown as McpServer, config, client);
  const nothing = () => {
    for (const s of sent) expect(s).not.toHaveBeenCalled();
    expect([sys.signals, sys.handles, listeners.mock.calls.length]).toEqual([[], 0, 0]);
  };
  return { run: (force: boolean) => tools.wb_close({ save: true, force }), nothing, client };
}

beforeEach(() => {
  sys.alive = [];
  sys.rows = [];
  sys.imageReads = 0;
  sys.opened = [];
  sys.infos = [];
  sys.signals = [];
  sys.handles = 0;
  sys.port = new Map();
  sys.reads = undefined;
});

const refused = async (t: ReturnType<typeof close>, force: boolean) => {
  const r = await t.run(force);
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toMatch(/^\*\*Not closed\.\*\*/);
  t.nothing();
};

describe.skipIf(!win)("wb_close targets on W1 and with no lane", () => {
  const cases = [undefined, "W1"].flatMap((lane) => [true, false].map((force): [string | undefined, boolean] => [lane, force]));

  it.each(cases)("lane %j, force %s: a W2 Workbench whose MCP ended is not a target", async (lane, force) => {
    record(900, lane2, 5776);
    running(900, lane2);
    await refused(close(lane), force);
    expect([sys.imageReads, sys.opened, sys.infos]).toEqual([0, [], []]);
  });

  it.each(cases)("lane %j, force %s: nor with this lane's port set to W2's port", async (lane, force) => {
    record(901, lane2, 5776);
    running(901, lane2);
    await refused(close(lane, 5776), force);
    expect([sys.imageReads, sys.opened, sys.handles, sys.infos]).toEqual([0, [], 0, []]);
  });

  it("beside a Workbench of its own, one whose record names another exe is never opened", async () => {
    record(903, stock, 5775);
    record(904, lane2, 5775);
    sys.alive = [903, 904];
    sys.rows = [903, 904].map((pid) => ({ pid, name: "w.exe", created: CREATED, exe: pid === 903 ? stock : lane2 }));
    await close(undefined).run(false);
    expect([sys.opened, sys.handles]).toEqual([[903, 903], 0]);
    expect(sys.infos).not.toContain(904);
    expect(sys.signals.map((s) => s[0])).not.toContainEqual([904]);
  });

  it.each<[string, () => void, Partial<Config>]>([
    ["an image that cannot be read", () => (record(902, stock, 5775), running(902, undefined)), {}],
    ["an image file that cannot be identified", () => (record(902, stock, 5775), running(902, join(root, "gone.exe"))), {}],
    ["no stock exe to compare with", () => (record(902, stock, 5775), running(902, stock)), { workbenchPath: join(root, "none") }],
    ["a record without a port", () => (record(902, stock, undefined), running(902, stock)), {}],
    ["a PID that is another process by the image read", () => (record(902, stock, 5775), running(902, stock), (sys.rows = [{ pid: 902, name: "w.exe", created: CREATED + 1, exe: stock }])), {}],
  ])("%s refuses, forced or not", async (_n, setup, over) => {
    for (const force of [true, false]) {
      setup();
      await refused(close(undefined, 5775, over), force);
    }
  });

  it("a process list that cannot be read refuses, forced or not", async () => {
    for (const force of [true, false]) {
      record(902, stock, 5775);
      running(902, stock);
      sys.rows = new Error("no list");
      const t = close(undefined, 5775);
      const r = await t.run(force);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe("Could not tell what is running; nothing sent.");
      t.nothing();
    }
  });

  it.each(cases)("lane %j, force %s: a live image that is another exe, or cannot be read, is not touched", async (lane, force) => {
    for (const live of [lane2, undefined]) {
      record(905, stock, 5775);
      running(905, live);
      await refused(close(lane), force);
    }
  });

  it.each([undefined, "W1"])("lane %j takes its own stock exe on its own port, also through a hard link spelling", async (lane) => {
    const alias = join(root, `alias-${lane ?? "none"}.exe`);
    copyFileSync(stock, join(root, "unused.exe"));
    (await import("node:fs")).linkSync(stock, alias);
    record(903, stock, 5775);
    running(903, alias);
    const t = close(lane);
    const r = await t.run(false);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("**Not closed.**");
    expect(r.content[0].text).toContain("force=true may end this run through its process handle if its ownership can still be proved");
    expect(sys.signals).toEqual([]);
  });
});
describe.skipIf(!win)("a launch record names the lane that started its run", () => {
  let n = 0;
  function alias() {
    const base = join(root, `alias${n++}`);
    for (const d of ["old", "new"]) {
      mkdirSync(join(base, d), { recursive: true });
      writeFileSync(join(base, d, "LaneW3Workbench.exe"), d);
    }
    const link = join(base, "link");
    const to = (d: "old" | "new") => {
      rmSync(link, { force: true, recursive: false });
      symlinkSync(join(base, d), link, "junction");
    };
    to("old");
    return { to, spelled: join(link, "LaneW3Workbench.exe"), old: join(base, "old", "LaneW3Workbench.exe") };
  }

  function reassigned(recordLane: string | undefined) {
    const w3 = alias();
    record(910, w3.old, 5777, recordLane);
    w3.to("new");
    running(910, w3.old);
    sys.port.set(5777, 910);
    return close("W2", 5777, { workbenchLaneExe: w3.old, workbenchLaneExes: [w3.old, w3.spelled] });
  }

  it.each<[string, string | undefined, string]>([
    ["W3's record", "W3", "the launch record is lane W3's, not this one's"],
    ["a record naming no lane", undefined, "the launch record names no lane; close it in Workbench"],
    ["a record naming no lane exactly", "w2", "the launch record is lane w2's"],
  ])("W2 with %s: reads foreign, and a forced close opens no handle and ends nothing", async (_n, lane, why) => {
    const t = reassigned(lane);
    expect(await t.client.laneState()).toMatchObject({ answer: "foreign", pid: 910, reason: expect.stringContaining(why) });
    for (const force of [true, false]) {
      const r = await t.run(force);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("Refused on lane W2: wb_close");
    }
    expect([sys.imageReads, sys.opened, sys.handles, sys.signals]).toEqual([0, [], 0, []]);
  });

  it("the same case with W2's own record is owned, and wb_close still opens no handle and ends nothing", async () => {
    const t = reassigned("W2");
    expect(await t.client.laneState()).toMatchObject({ answer: "owned", pid: 910 });
    const before = [sys.imageReads, sys.handles];
    for (const force of [true, false]) expect((await t.run(force)).isError).toBe(true);
    expect([sys.imageReads, sys.handles, sys.signals]).toEqual([...before, []]);
  });

  it.each([undefined, "W1"].flatMap((lane) => ["W3", "W2"].map((theirs): [string | undefined, string] => [lane, theirs])))(
    "mirror, lane %j with %s's record of the stock file and this port set to theirs: nothing opened, nothing ended",
    async (lane, theirs) => {
      record(911, stock, 5777, theirs);
      running(911, stock);
      sys.port.set(5777, 911);
      const t = close(lane, 5777);
      expect(await t.client.laneState()).toMatchObject({ answer: "foreign", reason: expect.stringContaining(`the launch record is lane ${theirs}'s`) });
      for (const force of [true, false]) await refused(t, force);
      expect([sys.imageReads, sys.opened, sys.infos]).toEqual([0, [], []]);
    }
  );

  it.each([undefined, "W1"].flatMap((lane) => [undefined, "W1"].map((named): [string | undefined, string | undefined] => [lane, named])))(
    "lane %j takes a record naming lane %j, as before",
    async (lane, named) => {
      record(912, stock, 5775, named);
      running(912, stock);
      sys.port.set(5775, 912);
      const t = close(lane);
      expect(await t.client.laneState()).toMatchObject({ answer: "owned", pid: 912 });
      sys.port.clear();
      const r = await t.run(false);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("**Not closed.**");
      expect(r.content[0].text).toContain("force=true may end this run through its process handle if its ownership can still be proved");
      expect(sys.signals).toEqual([]);
    }
  );
});

describe.skipIf(!win)("the record names another lane after the candidates were taken", () => {
  function changed(lane: string | undefined) {
    record(920, stock, 5775);
    running(920, stock);
    const t = close(lane);
    const real = t.client.closeCandidates;
    t.client.closeCandidates = async (config, pids) => {
      const mine = await real(config, pids);
      expect([...mine.keys()]).toEqual([920]);
      record(920, stock, 5775, "W3");
      return mine;
    };
    return t;
  }

  it.each([undefined, "W1"].flatMap((lane) => [true, false].map((force): [string | undefined, boolean] => [lane, force])))(
    "lane %j, force %s: no exit, no window message and no kill",
    async (lane, force) => {
      const t = changed(lane);
      const r = await t.run(force);
      expect(r.isError).toBe(true);
      expect(sys.signals).toEqual([]);
    }
  );

  it("the NET API exit is refused at the write when the record changed after the port decision", async () => {
    record(921, stock, 5775);
    running(921, stock);
    const t = close(undefined);
    const proc = { pid: 921, ppid: 1, cmd: "wb.exe", created: CREATED };
    t.client.ownerProbe = { platform: "win32", listeners: async () => JSON.stringify([{ LocalPort: 5775, OwningProcess: 921 }]), proc: async () => proc };
    t.client.call = (async () => ({ status: "error", message: "no world" })) as typeof t.client.call;
    const said: (string | undefined)[] = [];
    t.client.closeSocket = async (_port, _bytes, _ms, _limit, _verify, auth) => {
      said.push(auth());
      record(921, stock, 5775, "W3");
      said.push(auth());
      return { kind: "refused", why: said[1]! };
    };
    await t.run(true);
    expect(said).toEqual([undefined, "the launch record is lane W3's, not this one's"]);
    expect(sys.signals).toEqual([]);
  });
});
describe.skipIf(!win)("the record cannot be read at the act", () => {
  it.each([undefined, "W1"].flatMap((lane) => [true, false].map((force): [string | undefined, boolean] => [lane, force])))(
    "lane %j, force %s: two stable ownership reads, then an unreadable one: no window message and no kill",
    async (lane, force) => {
      record(930, stock, 5775);
      running(930, stock);
      const t = close(lane);
      t.client.closeSocket = async (_port, _bytes, _ms, _limit, _verify, auth) => {
        sys.reads = 2;
        return { kind: "refused", why: auth() ?? "unexpected authorization" };
      };
      const r = await t.run(force);
      expect(sys.reads).toBeLessThan(0);
      expect(r.isError).toBe(true);
      expect(sys.signals).toEqual([]);
    }
  );
});
