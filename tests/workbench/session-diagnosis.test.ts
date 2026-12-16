import { afterAll, describe, expect, it, vi } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { Instance } from "../../src/utils/instances.js";
import type { ProcRow } from "../../src/workbench/launch-preflight.js";
import { installFixture, laneSpawn } from "../helpers/launch.js";
import { writeRecord } from "../helpers/write-record.js";

const sys = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "emcp-sd-home-"));
  process.env.HOME = process.env.USERPROFILE = home;
  return { home, listener: undefined as { pid: number; created: number; exe: string } | undefined };
});
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  findPids: () => [303, 404],
  processInfo: (pid: number) => pid === process.pid ? { pid, ppid: 1, cmd: "node", created: 1 } : undefined,
}));
vi.mock("../../src/utils/workbench-proc.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/workbench-proc.js")>()),
  readListeners: async () => JSON.stringify([row(80, 4), ...(sys.listener ? [row(PORT, sys.listener.pid)] : [])]),
  processInfoAsync: async (pid: number) => sys.listener?.pid === pid ? { ...sys.listener, ppid: 1, cmd: `"${sys.listener.exe}"` } : undefined,
}));

const { OWNER, WORKBENCH_INSTANCES, pidInstanceFile, readInstance } = await import("../../src/utils/instances.js");
const { WorkbenchClient, WorkbenchError, invocationTools, pinnedBy } = await import("../../src/workbench/client.js");
const { registerWbDiagnose } = await import("../../src/tools/wb-diagnose.js");
const { registerWbConnect } = await import("../../src/tools/wb-connect.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { ownedRecords, OWN_IMAGE } = await import("../helpers/own-workbench.js");
const { formatConnectionStatus } = await import("../../src/workbench/status.js");
const { createWatcher, readStates } = await import("../../src/watchdog/wb-watch.js");

const OWN = 303;
const OTHER = 404;
const PORT = 5777;
const CMD = "ArmaReforgerWorkbenchSteamDiag.exe -gproj x";
const FOREIGN = /404|4040|5778|OTHER-DIALOG/;
const UNTOLD = `Could not tell which Workbench serves NET API port ${PORT}, so no dialog or process is named.`;

const row = (LocalPort: number, OwningProcess: number) => ({ LocalAddress: "0.0.0.0", LocalPort, OwningProcess });
const reporter = (pid: number, ppid: number, created = 5_000): ProcRow => ({ pid, ppid, name: "CrashReporter.exe", created });
const BOTH = [row(PORT, OWN), row(5778, OTHER), row(80, 4)];
const owner = { pid: OWNER.pid, created: 1 };
const launch = (pid: number, created = 1_000, port = PORT) =>
  ({ kind: "workbench", pid, port, created, ownerPid: owner.pid, ownerCreated: owner.created }) as Instance;

type World = {
  listeners?: object[] | string;
  proc?: (pid: number) => { pid: number; ppid: number; cmd: string; created: number; exe?: string } | undefined;
  rows?: ProcRow[];
  records?: number[];
  witnessed?: boolean;
  dialog?: boolean;
  config?: Partial<Config>;
  host?: string;
};

function make(w: World = {}) {
  const c = new WorkbenchClient(w.host ?? "127.0.0.1", PORT, { workbenchPath: "x", ...w.config } as Config);
  const probed: number[] = [];
  c.dialogProbe = async (pids) => {
    probed.push(...pids);
    return pids.map((pid) => ({
      pid,
      dialogs: w.dialog === false ? [] : [{ hwnd: pid, cls: "Qt683QWindowIcon", text: pid === OWN ? "OWN-DIALOG" : "OTHER-DIALOG", visible: true, children: [], buttons: ["OK"] }],
    }));
  };
  const listeners = vi.fn(async () => (typeof w.listeners === "string" ? w.listeners : JSON.stringify(w.listeners ?? BOTH)));
  const proc = vi.fn(async (pid: number) => (w.proc ?? ((p) => ({ pid: p, ppid: 1, cmd: CMD, created: 1_000, exe: OWN_IMAGE })))(pid));
  const processes = vi.fn(async () => w.rows ?? [reporter(3030, OWN), reporter(4040, OTHER)]);
  c.ownerProbe = { platform: "win32", listeners, proc, root: ownedRecords(OWN, PORT), owner };
  c.preflightProbe = {
    ...c.preflightProbe,
    processes,
    record: (pid) => (w.records?.includes(pid) ? launch(pid) : undefined),
    witnessed: () => w.witnessed ?? true,
  };
  const alive = vi.fn((pid: number) => pid === OTHER);
  c.preflightProbe.alive = alive;
  return { c, probed, listeners, proc, processes, alive };
}

const SERVED = { pid: OWN, created: 1_000 };
const silent = (message: string, code: "TIMEOUT" | "PROTOCOL_ERROR", peer: typeof SERVED | null) =>
  Object.assign(new WorkbenchError(message, code), { peer: code === "TIMEOUT" ? peer ?? undefined : undefined });

function fail(c: InstanceType<typeof WorkbenchClient>, code: "TIMEOUT" | "PROTOCOL_ERROR" = "TIMEOUT", extra = "", peer: typeof SERVED | null = SERVED) {
  const message = code === "TIMEOUT" ? `timed out after 10000ms${extra}` : `Connection error: read ECONNRESET${extra}`;
  (c as unknown as { rawCall: () => Promise<never> }).rawCall = () => Promise.reject(silent(message, code, peer));
  return c.call("EMCP_WB_GetState").catch((e: InstanceType<typeof WorkbenchError>) => e) as Promise<InstanceType<typeof WorkbenchError>>;
}

describe("a timeout or reset says nothing about another session's Workbench", () => {
  it("I6 and I8: only the port owner is probed; its dialog and CrashReporter are listed, nothing of the other's", async () => {
    const t = make();
    const err = await fail(t.c, "TIMEOUT", " (sent; not confirmed)");
    expect(err.code).toBe("TIMEOUT");
    expect(err.message).toContain("timed out after 10000ms (sent; not confirmed)");
    expect(err.message).toContain("OWN-DIALOG");
    expect(err.message).toContain(`CrashReporter PID 3030 is running under Workbench PID ${OWN}.`);
    expect(err.message).not.toMatch(FOREIGN);
    expect(err.dialogs?.map((d) => d.pid)).toEqual([OWN]);
    expect(t.probed).toEqual([OWN]);
  });

  it("troubleNote (wb_reload, script_check) is scoped the same way", async () => {
    const t = make();
    const text = await t.c.troubleNote(SERVED);
    expect(text).toContain("OWN-DIALOG");
    expect(text).not.toMatch(FOREIGN);
    expect(t.probed).toEqual([OWN]);
  });

  it("a reset with its own Workbench alive adds nothing and probes no dialog", async () => {
    const t = make({ rows: [reporter(4040, OTHER)] });
    expect((await fail(t.c, "PROTOCOL_ERROR")).message).toBe("Connection error: read ECONNRESET");
    expect(t.probed).toEqual([]);
  });

  it.each(["TIMEOUT", "PROTOCOL_ERROR"] as const)("its own crash is reported on %s while the other Workbench is healthy", async (code) => {
    const t = make({ listeners: [row(5778, OTHER)], records: [OWN] });
    const err = await fail(t.c, code);
    expect(err.code).toBe(code);
    expect(err.message).toContain("Workbench appears to have crashed: CrashReporter PID 3030 is running. Tell the user");
    expect(err.message).not.toMatch(FOREIGN);
    expect(t.probed).toEqual([]);
  });

  it.each<[string, World]>([
    ["several listeners", { listeners: [row(PORT, OWN), row(PORT, OTHER)] }],
    ["a non-Workbench listener", { proc: (pid) => ({ pid, ppid: 1, cmd: "node.exe x", created: 1_000 }) }],
    ["a failed listener read", { listeners: "" }],
    ["a failed process read", { proc: () => undefined }],
    ["no creation time", { proc: (pid) => ({ pid, ppid: 1, cmd: CMD, created: NaN }) }],
    ["nothing listening and no run of this port", { listeners: [row(5778, OTHER)] }],
    ["a lane copy on W1's port", { config: { lane: "W1", workbenchLaneExes: ["D:\\example\\ExampleWorkbench.exe"] }, proc: (pid) => ({ pid, ppid: 1, cmd: "ExampleWorkbench.exe", created: 1_000 }) }],
    ["a reporter no watcher saw under the recorded run", { listeners: [row(5778, OTHER)], records: [OWN], witnessed: false }],
    ["a reporter older than the recorded run (reused PID)", { listeners: [row(5778, OTHER)], records: [OWN], rows: [reporter(3030, OWN, -5_000)] }],
    ["only an unrelated reporter", { listeners: [row(5778, OTHER)], records: [OWN], rows: [reporter(4040, OTHER)] }],
  ])("I7: %s gives the one line, no PID and no dialog probe", async (_name, w) => {
    const t = make(w);
    expect((await fail(t.c)).message).toBe(`timed out after 10000ms\n${UNTOLD}`);
    expect(t.probed).toEqual([]);
  });

  it.each(["foreign", "none"] as const)("on W3 a port answer that is %s (a wrong lane image included) gives the one line", async (answer) => {
    const t = make({ config: { lane: "W3" } });
    t.c.laneState = async () => (answer === "foreign" ? { answer, pid: OTHER, reason: `PID ${OTHER}` } : { answer, noneReason: "no-listener", reason: "" });
    expect((await fail(t.c)).message).toBe(`timed out after 10000ms\n${UNTOLD}`);
    expect(t.probed).toEqual([]);
  });

  it.skipIf(process.platform !== "win32").each([
    ["unchanged", OWN, SERVED.created],
    ["different PID", OTHER, SERVED.created],
    ["reused PID", OWN, 2_000],
  ] as const)("on W3 diagnosis without a reported peer uses its acquired pin: %s", async (name, pid, created) => {
    const root = mkdtempSync(join(sys.home, "w3-"));
    const { exe: stock, gameDir } = installFixture(root);
    const exe = join(root, "w3.exe");
    const addon = join(root, "addon");
    const gprojPath = join(addon, "A.gproj");
    const config = { lane: "W3", projectPath: join(root, "projects"), workbenchHost: "127.0.0.1", workbenchPort: PORT, workbenchPath: dirname(stock), workbenchLaneExe: exe } as Config;
    writeFileSync(exe, "W3");
    mkdirSync(addon);
    writeFileSync(gprojPath, 'GameProject {\n ID "A"\n GUID "1111111111111111"\n}\n');
    const { c, probed, processes } = make({ config });
    const handlers = c.handlerFiles(addon);
    mkdirSync(dirname(handlers.handlerDir), { recursive: true });
    cpSync(handlers.bundledDir, handlers.handlerDir, { recursive: true });
    const p = { ...SERVED, exe: realpathSync.native(exe) };
    const ping = vi.spyOn(c, "pingRun").mockResolvedValue(undefined);
    vi.spyOn(c as unknown as { findGameDir: () => string }, "findGameDir").mockReturnValue(gameDir);
    let run!: (args: { gprojPath: string }) => Promise<{ isError?: boolean; content: { text: string }[] }>;
    const server = invocationTools({ registerTool: (n: string, _d: unknown, h: typeof run) => { if (n === "wb_launch") run = h; } } as unknown as McpServer, c);
    registerWbLaunch(server, config, c);
    sys.listener = undefined;
    c.probeMode = async () => "edit";
    const result = await laneSpawn(c, p, undefined, () => { sys.listener = p; })(() => run({ gprojPath }));
    expect(result.isError, result.content[0].text).toBeUndefined();
    expect(result.content[0].text).toContain("Workbench Ready");
    expect(ping).toHaveBeenCalledExactlyOnceWith(SERVED);
    const launched = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, OWN))!;
    const port = vi.spyOn(c, "laneState");
    const text = await c.inInvocation(async () => {
      expect(await c.takePin()).toBeUndefined();
      expect(pinnedBy(c)).toMatchObject({ ...SERVED, port: PORT, lane: "W3" });
      if (name !== "unchanged") {
        writeRecord(pidInstanceFile(WORKBENCH_INSTANCES, pid), { ...launched, pid, created });
        sys.listener = { ...p, pid, created };
      }
      return c.troubleNote();
    });
    expect(port).toHaveBeenCalledTimes(1);
    expect(await port.mock.results[0].value).toMatchObject({ answer: "owned", pid, created });
    if (name === "unchanged") {
      expect(probed).toEqual([OWN]);
      expect(text).toContain("OWN-DIALOG");
      expect(processes).toHaveBeenCalledExactlyOnceWith([]);
    } else {
      expect(probed).toEqual([]);
      expect(text).toBe(UNTOLD);
    }
    expect(text).not.toMatch(FOREIGN);
  });

  it.each<[string, World, string]>([
    ["a profile", { config: { profile: "a" } }, "this session has a profile"],
    ["a remote host", { host: "10.0.0.5" }, "the NET API host is not this PC"],
  ])("%s reads nothing local at all", async (_name, w, why) => {
    const t = make({ ...w, config: { ...w.config, autoWatch: true } });
    const watch = vi.fn(async () => ({ ok: true, text: "never" }));
    t.c.watchCheck = watch;
    for (const code of ["TIMEOUT", "PROTOCOL_ERROR"] as const) {
      expect((await fail(t.c, code)).message).toContain(`Workbench dialogs and processes not checked: ${why}.`);
    }
    expect(await t.c.ownRun()).toEqual({ unread: true });
    expect([t.listeners, t.proc, t.processes, watch].map((f) => f.mock.calls.length)).toEqual([0, 0, 0, 0]);
    expect(t.probed).toEqual([]);
  });

  it("an unsupported platform reads nothing local", async () => {
    const t = make();
    t.c.ownerProbe.platform = "linux";
    expect(await t.c.troubleNote()).toBe("Workbench dialogs and processes not checked: only Windows can be checked.");
    expect([t.listeners, t.proc, t.processes].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it.each([{ profile: "a" }, {}])("wb_connect reads the port owner only without a profile: %j", async (config) => {
    const t = make({ config });
    t.c.ping = async () => true;
    t.c.call = (async () => ({ mode: "edit" })) as typeof t.c.call;
    let run!: () => Promise<unknown>;
    registerWbConnect({ registerTool: (_n: string, _d: unknown, h: typeof run) => (run = h) } as unknown as McpServer, t.c);
    await run();
    expect(t.listeners.mock.calls.length).toBe(config.profile ? 0 : 1);
  });

  it("a watch note naming another Workbench is left out, one naming its own is kept", async () => {
    for (const [pid, kept] of [[OWN, true], [OTHER, false]] as const) {
      const t = make({ config: { autoWatch: true } });
      t.c.watchCheck = async () => ({ ok: true, text: `Workbench PID ${pid} is watched by watcher PID 600.`, run: { pid, created: 1_000 } });
      expect((await fail(t.c)).message.includes("Watchdog:")).toBe(kept);
    }
  });
});

describe("the diagnosis is bound to the run the unanswered request was for", () => {
  it("a Workbench that owns the port now is not taken to be that run without a verified peer", async () => {
    const t = make();
    const err = await fail(t.c, "TIMEOUT", "", null);
    expect(err.message).toBe(`timed out after 10000ms\n${UNTOLD}`);
    expect(t.probed).toEqual([]);
  });

  it.each([
    ["another process", { pid: OTHER, created: 1_000 }],
    ["an earlier process with the same PID", { pid: OWN, created: 500 }],
  ])("an unpinned listener replaced since the request (%s) is not probed", async (_n, peer) => {
    const t = make();
    expect((await fail(t.c, "TIMEOUT", "", peer)).message).toBe(`timed out after 10000ms\n${UNTOLD}`);
    expect(t.probed).toEqual([]);
  });

  it("F11: a hand-started stock Workbench lists the dialog of the verified peer", async () => {
    for (const lane of ["W1", undefined]) {
      const t = make({ config: { lane, workbenchPort: PORT } });
      t.c.ownerProbe.root = join(t.c.ownerProbe.root!, "no-records");
      const err = await fail(t.c);
      expect(err.message).toContain("OWN-DIALOG");
      expect(err.dialogs?.map((d) => d.pid)).toEqual([OWN]);
      expect(t.probed).toEqual([OWN]);
    }
  });

  it("F11: on W1 another session's record prevents listing its dialog", async () => {
    for (const lane of ["W1", undefined]) {
      for (const foreign of [{ ownerPid: OTHER }, { profile: "b" }, { lane: "W4" }, { ownerCreated: -1 }, { ownerCreated: 2 }]) {
        const t = make({ config: { lane } });
        writeFileSync(pidInstanceFile(t.c.ownerProbe.root!, OWN), JSON.stringify({
          kind: "workbench", pid: OWN, created: SERVED.created, port: PORT,
          ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, ownerCreated: 1, ...foreign,
        }));
        const err = await fail(t.c);
        expect(err.message).toBe(`timed out after 10000ms\n${UNTOLD}`);
        expect(err.dialogs).toBeUndefined();
        expect(t.proc).toHaveBeenCalledExactlyOnceWith(OWN);
        expect(t.processes).not.toHaveBeenCalled();
        expect(t.probed).toEqual([]);
      }
    }
  });

  it("F11: on W1 an unreadable record or identity gives only the generic line", async () => {
    for (const lane of ["W1", undefined]) {
      const t = make({ config: { lane } });
      writeFileSync(pidInstanceFile(t.c.ownerProbe.root!, OWN), "{");
      expect((await fail(t.c)).message).toBe(`timed out after 10000ms\n${UNTOLD}`);
      t.c.ownerProbe.root = join(t.c.ownerProbe.root!, "no-records");
      t.c.ownerProbe.proc = async () => ({ pid: OWN, ppid: 1, cmd: CMD, created: NaN, exe: OWN_IMAGE });
      expect((await fail(t.c)).message).toBe(`timed out after 10000ms\n${UNTOLD}`);
      expect(t.probed).toEqual([]);
    }
  });

  it("W8: a stock command line without a readable image proves nothing", async () => {
    const t = make({ proc: (pid) => ({ pid, ppid: 1, cmd: CMD, created: 1_000 }) });
    t.c.ownerProbe.root = join(t.c.ownerProbe.root!, "no-records");
    expect((await fail(t.c)).message).toContain(UNTOLD);
    expect(t.proc).toHaveBeenCalledExactlyOnceWith(OWN);
    expect(t.processes).not.toHaveBeenCalled();
    expect(t.alive).not.toHaveBeenCalled();
    expect(t.probed).toEqual([]);
  });

  it("of two dead runs only the unanswered one's reporter is named, and of a port held by another none", async () => {
    const dead = { listeners: [row(5778, OTHER)], rows: [reporter(3030, OWN), reporter(3131, 505)], records: [OWN, 505] };
    const t = make(dead);
    t.c.preflightProbe.record = (pid) => launch(pid, pid === OWN ? 1_000 : 2_000);
    const mine = (await fail(t.c)).message;
    expect(mine).toContain("CrashReporter PID 3030 is running");
    expect(mine).not.toContain("3131");
    const held = make({ listeners: [row(PORT, 606)], records: [OWN], proc: (pid) => ({ pid, ppid: 1, cmd: "node.exe", created: 3_000 }) });
    held.c.preflightProbe.alive = (pid) => pid === 606;
    expect((await fail(held.c)).message).toBe(`timed out after 10000ms\n${UNTOLD}`);
  });

  it("a reporter under another port's run gets no probe of its parent", async () => {
    const t = make({ listeners: [row(5778, OTHER)], rows: [reporter(4040, OTHER)] });
    t.c.preflightProbe.record = (pid) => ({ kind: "workbench", pid, port: 5778, created: 1_000 }) as Instance;
    await fail(t.c);
    expect(t.alive.mock.calls.map(([pid]) => pid)).not.toContain(OTHER);
    expect(t.proc.mock.calls.map(([pid]) => pid)).not.toContain(OTHER);
  });

  it("W2: another stdio session's record on 5775 gets no parent liveness probe", async () => {
    const t = make({ listeners: [row(80, 4)], rows: [reporter(4101, OWN)] });
    const c = new WorkbenchClient("127.0.0.1", 5775, {} as Config);
    c.ownerProbe = t.c.ownerProbe;
    const witnessed = vi.fn(() => true);
    c.preflightProbe = { ...t.c.preflightProbe, witnessed, record: (pid) => ({ ...launch(pid, 1_000, 5775), ownerCreated: 2 }) };
    const err = await fail(c);
    expect(err.message).toContain("Could not tell which Workbench");
    expect(err.message).not.toMatch(/4101|CrashReporter/);
    expect(t.listeners).toHaveBeenCalledTimes(1);
    expect(t.processes).toHaveBeenCalledExactlyOnceWith([]);
    expect(t.proc).not.toHaveBeenCalled();
    expect(t.alive).not.toHaveBeenCalled();
    expect(witnessed).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "win32")("wb_diagnose reads no process list of every Workbench: the one verified command line gives the loaded addon", async () => {
    const t = make({ proc: (pid) => ({ pid, ppid: 1, cmd: `${CMD.replace(" -gproj x", "")} -gproj "C:\\own\\addon.gproj"`, created: 1_000, exe: OWN_IMAGE }) });
    (t.c as unknown as { rawCall: () => Promise<never> }).rawCall = () => Promise.reject(new WorkbenchError("down", "CONNECTION_REFUSED"));
    let run!: () => Promise<{ content: { text: string }[] }>;
    registerWbDiagnose({ registerTool: (_n: string, _d: unknown, h: typeof run) => (run = h) } as unknown as McpServer, t.c, { watchDir: "no-such-folder" }, { workbenchPort: PORT } as Config);
    expect((await run()).content[0].text).toContain(`local PID ${OWN}, from its -gproj`);
    expect(new Set(t.proc.mock.calls.map(([pid]) => pid))).toEqual(new Set([OWN]));
  });
});

describe("a watch note is filtered by PID and creation time", () => {
  it.each([[1_000, true], [999, false]] as const)("a cached line about the run created at %s is kept: %s", async (created, kept) => {
    const t = make({ config: { autoWatch: true } });
    const check = vi.fn(async () => ({ ok: true, text: `Workbench PID ${OWN} is watched by watcher PID 600.`, run: { pid: OWN, created } }));
    t.c.watchCheck = check;
    await t.c.watchNote();
    expect((await t.c.watchNote()).includes("watcher PID 600")).toBe(kept);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe("wb_diagnose on a timeout", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  const fields = { owned: false, dismiss: "watched", autoRecover: false, since: 0, updated: 0, lastLines: [], actions: [] };
  const watchFolder = () => {
    const dir = mkdtempSync(join(tmpdir(), "emcp-sd-watch-"));
    dirs.push(dir);
    for (const [pid, port] of [[OWN, PORT], [OTHER, 5778]]) {
      writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ ...fields, pid, watcherPid: 1, host: "127.0.0.1", port, started: 1_000, state: "exited", stockImage: true }));
    }
    writeFileSync(join(dir, "4040.json"), "{");
    return dir;
  };

  async function diagnose(w: World = {}, dir = watchFolder(), peer: typeof SERVED | null = SERVED) {
    const t = make(w);
    t.c.ownerProbe.root = join(t.c.ownerProbe.root!, "no-records");
    (t.c as unknown as { rawCall: () => Promise<never> }).rawCall = () =>
      Promise.reject(peer ? silent("timed out", "TIMEOUT", peer) : new WorkbenchError("down", "CONNECTION_REFUSED"));
    let run!: () => Promise<{ content: { text: string }[] }>;
    registerWbDiagnose(
      { registerTool: (_n: string, _d: unknown, h: typeof run) => (run = h) } as unknown as McpServer,
      t.c,
      { watchDir: dir },
      { workbenchPort: PORT, ...w.config } as Config
    );
    const report = await t.c.diagnose();
    t.probed.length = 0;
    return { t, report, text: (await run()).content[0].text };
  }

  it("probes and names only its own Workbench", async () => {
    const { t, report, text } = await diagnose();
    expect(report.dialogs?.map((d) => d.pid)).toEqual([OWN]);
    expect(text).toContain("OWN-DIALOG");
    expect(text).toContain(`local PID ${OWN} has a relative -gproj`);
    expect(text).toContain(`Workbench PID ${OWN} (`);
    expect(text).not.toMatch(FOREIGN);
    expect(t.probed).toEqual([OWN]);
  });

  it("X1, Z1: a nearby crash log alone yields no crash in the scoped watch report or footer", async () => {
    const dir = watchFolder();
    const logs = join(dir, "logs");
    const otherLog = join(logs, "logs_2026-11-10_12-00-01");
    mkdirSync(otherLog, { recursive: true });
    const started = new Date(2026, 10, 10, 12).getTime();
    const crashDir = join(dir, "saved");
    let now = Date.now() + 1000;
    let alive = true;
    const watcher = createWatcher({
      pid: OWN, host: "127.0.0.1", port: PORT, startTime: started, exe: OWN_IMAGE, stateDir: dir, logsRoot: logs, crashDir,
      owned: false, dismiss: "never", autoRecover: false, recoverAfterMin: 5,
    }, {
      stockImage: true, launchPort: () => PORT,
      identity: async () => alive ? { state: "present", identity: { pid: OWN, created: started, exe: OWN_IMAGE } } : { state: "absent" },
      sample: () => alive ? { t: now, alive, start: started, port: OWN, crs: [], wins: [{ hwnd: 1, cls: "#32770", text: "Own dialog", visible: true, children: [] }] } : undefined,
      now: () => now, dismiss: vi.fn(), instances: dir,
    });
    const w = { proc: (pid: number) => ({ pid, ppid: 1, cmd: CMD, created: started, exe: OWN_IMAGE }) };
    const { c } = make(w);
    c.ownerProbe.root = dir;
    await watcher.tick();
    now += 10_000;
    await watcher.tick();
    expect(formatConnectionStatus(c, dir)).toContain(`Workbench PID ${OWN} blocked by`);
    watcher.sweep(() => ({ saved: [{ folder: "prior run", dest: crashDir }], errors: [], capped: false }));
    writeFileSync(join(otherLog, "crash.log"), "Reason: other run only\n");
    alive = false;
    const state = await watcher.tick();
    expect(state).toMatchObject({ state: "crashed", kind: "other run only", logDir: otherLog });
    const raw = readFileSync(join(dir, "events.jsonl"), "utf-8").trim().split("\n").map((line) => JSON.parse(line));
    expect(raw).toContainEqual(expect.objectContaining({ pid: OWN, started, kind: "crash", action: expect.stringMatching(/^CRASH .*reason other run only/) }));
    Object.assign(c.events, { since: 0, offset: 0, file: undefined, positioned: false });
    const footer = formatConnectionStatus(c, dir);
    expect(footer).not.toMatch(/crashed|CRASH|other run only/);
    expect(footer).toMatch(new RegExp(`SWEEP .* PID ${OWN}: Saved 1 crash folder`));
    const { text } = await diagnose(w, dir, { pid: OWN, created: started });
    const watch = text.split("### Watchdog")[1];
    expect(watch).toContain(`Workbench PID ${OWN} (not owned): EXITED`);
    expect(watch).not.toMatch(/CRASHED|other run only|logs_2026/);
  });

  it("X2: malformed records and a missing record leave the valid W1 footer and watch report intact", async () => {
    const dir = watchFolder();
    const valid = {
      ...fields,
      pid: OWN, watcherPid: process.pid, host: "127.0.0.1", port: PORT, started: 1_000, stockImage: true,
      state: "blocked_dialog", since: 0, updated: 0, actions: [], lastLines: [],
    };
    writeFileSync(join(dir, `${OWN}.json`), JSON.stringify(valid));
    writeFileSync(join(dir, "1.json"), "null");
    writeFileSync(join(dir, "2.json"), '"not an object"');
    writeFileSync(join(dir, "3.json"), JSON.stringify({ ...valid, pid: undefined, started: 2_000 }));
    const w = { config: { lane: "W1", workbenchPort: PORT } };
    const { t, text } = await diagnose(w, dir);
    expect(readStates(dir).states).toEqual([valid, expect.objectContaining({ pid: OTHER })]);
    const probes = [t.listeners, t.proc, t.processes, t.alive];
    const counts = probes.map((spy) => spy.mock.calls.length);
    expect(formatConnectionStatus(t.c, dir)).toContain(`Workbench PID ${OWN} blocked by`);
    expect(probes.map((spy) => spy.mock.calls.length)).toEqual(counts);
    expect(text.split("### Watchdog")[1]).toContain(`Workbench PID ${OWN} (not owned): BLOCKED by dialog`);
    expect(t.proc.mock.calls).toEqual([[OWN], [OWN]]);
    expect(t.probed).toEqual([OWN]);
  });

  it("Z2: a malformed newest watch state does not fall back to the older run", async () => {
    const dir = watchFolder();
    const newest = join(dir, `${OWN}.json`);
    const older = join(dir, `${OTHER}.json`);
    const base = {
      ...fields,
      watcherPid: process.pid, host: "127.0.0.1", port: PORT, stockImage: true,
      state: "blocked_dialog", since: 0, updated: 0, lastLines: [], portOwner: 9999,
    };
    writeFileSync(newest, "null");
    writeFileSync(older, JSON.stringify({ ...base, pid: OTHER, started: 999, actions: [], kind: "older dialog" }));
    writeFileSync(join(dir, "events.jsonl"), JSON.stringify({
      ...base, pid: OTHER, started: 999, t: Date.now() + 1000, kind: "dialog", action: "older event",
    }) + "\n");
    const { c } = make();
    c.ownerProbe.root = dir;
    const first = formatConnectionStatus(c, dir);
    expect(first).toContain(`Workbench PID ${OTHER} blocked by older dialog`);
    expect(first).toContain(`Workbench PID ${OTHER} does not hold NET API port ${PORT}`);
    expect(first).toContain("older event");
    expect((await diagnose({}, dir, null)).text.split("### Watchdog")[1]).toContain(`Workbench PID ${OTHER} (not owned): BLOCKED`);

    writeFileSync(newest, JSON.stringify({ ...base, pid: OWN, started: 1_000, actions: 1 }));
    Object.assign(c.events, { since: 0, offset: 0, file: undefined, positioned: false });
    expect(formatConnectionStatus(c, dir)).not.toContain("Watchdog:");
    const { text } = await diagnose({}, dir, null);
    const watchdog = text.split("### Watchdog")[1];
    expect(watchdog).toContain("No watch state for this session's Workbench.");
    expect(watchdog).not.toMatch(/watch state malformed:|PID 404|older dialog|older event/);

    writeFileSync(newest, JSON.stringify({ ...base, pid: OWN, started: 1_000, kind: "current dialog" }));
    expect(formatConnectionStatus(c, dir)).toContain(`Workbench PID ${OWN} blocked by current dialog`);
    expect((await diagnose({}, dir, null)).text.split("### Watchdog")[1]).not.toMatch(/PID 404|older dialog/);

    const unknown = await diagnose({ listeners: [row(PORT, OWN), row(PORT, OTHER)] }, dir, null);
    expect(unknown.text).not.toContain("watch state malformed:");
    writeFileSync(newest, JSON.stringify({ ...base, pid: OWN, started: 1_000, actions: 1, profile: "test" }));
    const profiled = await diagnose({ config: { profile: "test" } }, dir, null);
    expect(profiled.text).toContain("Watch details are withheld under a profile.");
    expect(profiled.text).not.toContain("watch state malformed:");
  });

  it("diagnose skips malformed 4040.json with payload PID 303 without naming either path", async () => {
    const dir = watchFolder();
    const own = join(dir, `${OWN}.json`);
    const attributed = JSON.parse(readFileSync(own, "utf-8"));
    writeFileSync(own, JSON.stringify({ ...attributed, state: "blocked_dialog", watcherPid: process.pid }));
    writeFileSync(join(dir, "4040.json"), JSON.stringify({
      ...attributed, started: 1_001, actions: 1,
    }));
    const { t, text } = await diagnose({}, dir, null);
    expect(text.split("### Watchdog")[1]).toContain(`Workbench PID ${OWN} (not owned): BLOCKED by dialog`);
    expect(formatConnectionStatus(t.c, dir)).toContain(`Workbench PID ${OWN} blocked by`);
    expect(text).not.toMatch(/watch state malformed:|(?:4040|303)\.json/);
  });

  it("Z-I5: wb_diagnose accepts a long well-typed log tail", async () => {
    const dir = watchFolder();
    const path = join(dir, `${OWN}.json`);
    const state = JSON.parse(readFileSync(path, "utf-8"));
    writeFileSync(path, JSON.stringify({ ...state, lastLines: Array(200_000).fill("log line") }));
    const { text } = await diagnose({}, dir);
    expect(text.split("### Watchdog")[1]).toContain(`Workbench PID ${OWN} (not owned): EXITED`);
    expect(text).not.toContain("watch state malformed:");
  });

  it("does not name the unreadable watch file even when the Workbench PID is known", async () => {
    const dir = watchFolder();
    writeFileSync(join(dir, `${OWN}.json`), "{");
    const t = make();
    (t.c as unknown as { rawCall: () => Promise<never> }).rawCall = () => Promise.reject(new WorkbenchError("down", "CONNECTION_REFUSED"));
    let run!: () => Promise<{ content: { text: string }[] }>;
    registerWbDiagnose({ registerTool: (_n: string, _d: unknown, h: typeof run) => (run = h) } as unknown as McpServer, t.c, { watchDir: dir }, { workbenchPort: PORT } as Config);
    const text = (await run()).content[0].text;
    expect(text).toContain("No watch state for this session's Workbench.");
    expect(text).not.toMatch(/watch state (unreadable|malformed):|(?:4040|303)\.json/);
  });

  it("says it cannot tell, naming no process, when several listen", async () => {
    const { t, report, text } = await diagnose({ listeners: [row(PORT, OWN), row(PORT, OTHER)] });
    expect(report.dialogs).toBeUndefined();
    expect(text).toContain(UNTOLD);
    expect(text).not.toContain("local PID");
    expect(t.probed).toEqual([]);
  });

  it("W3: does not recheck ownership or show a replacement run's watch state after a timeout", async () => {
    const t = make();
    const dir = watchFolder();
    writeFileSync(join(dir, `${OTHER}.json`), JSON.stringify({ ...fields, pid: OTHER, watcherPid: 1, host: "127.0.0.1", port: PORT, started: 2_000, stockImage: true, state: "blocked_dialog" }));
    (t.c as unknown as { rawCall: () => Promise<never> }).rawCall = () => Promise.reject(silent("timed out", "TIMEOUT", SERVED));
    const replacement = { run: { pid: OTHER, created: 2_000, cmd: "other.exe" } };
    const ownership = vi.spyOn(t.c, "ownRun").mockResolvedValue(replacement).mockResolvedValueOnce({ unread: true });
    let run!: () => Promise<{ content: { text: string }[] }>;
    registerWbDiagnose({ registerTool: (_n: string, _d: unknown, h: typeof run) => (run = h) } as unknown as McpServer, t.c, { watchDir: dir });
    const text = (await run()).content[0].text;
    expect(text).toContain(UNTOLD);
    expect(text).not.toMatch(FOREIGN);
    expect(ownership).toHaveBeenCalledTimes(1);
    expect(t.proc).not.toHaveBeenCalled();
    expect(t.processes).not.toHaveBeenCalled();
    expect(t.alive).not.toHaveBeenCalled();
    expect(t.probed).toEqual([]);
  });

  it("W8: a competing W1 launch record hides the alert and event in both replies", async () => {
    const t = make();
    const dir = watchFolder();
    const state = { ...fields, pid: OWN, watcherPid: process.pid, host: "127.0.0.1", port: PORT, started: 1_000, stockImage: true };
    writeFileSync(join(dir, `${OWN}.json`), JSON.stringify({ ...state, state: "blocked_dialog", since: 0, updated: 0, lastLines: [], actions: [] }));
    writeFileSync(join(dir, "events.jsonl"), JSON.stringify({ ...state, kind: "dialog", t: Date.now() + 1000, action: "foreign watch event" }) + "\n");
    writeFileSync(pidInstanceFile(t.c.ownerProbe.root!, OWN), JSON.stringify({ ...launch(OWN), ownerPid: OTHER }));
    const footer = formatConnectionStatus(t.c, dir);
    expect(footer).not.toMatch(/303|foreign watch event/);
    expect(t.listeners).not.toHaveBeenCalled();
    expect(t.proc).not.toHaveBeenCalled();
    (t.c as unknown as { rawCall: () => Promise<never> }).rawCall = () => Promise.reject(new WorkbenchError("down", "CONNECTION_REFUSED"));
    let run!: () => Promise<{ content: { text: string }[] }>;
    registerWbDiagnose({ registerTool: (_n: string, _d: unknown, h: typeof run) => (run = h) } as unknown as McpServer, t.c, { watchDir: dir });
    expect((await run()).content[0].text).not.toMatch(/303|BLOCKED|foreign watch event/);
    expect(t.listeners).toHaveBeenCalledTimes(1);
    expect(t.proc).toHaveBeenCalledExactlyOnceWith(OWN);
    expect(t.alive).not.toHaveBeenCalled();
    expect(t.processes).not.toHaveBeenCalled();
  });
});
