import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { Instance } from "../../src/utils/instances.js";
import type { SpawnReport, StartRequest } from "../../src/utils/lane-process.js";
import type { ProcessIdentity } from "../../src/utils/process.js";
import type { ProcRow } from "../../src/workbench/launch-preflight.js";

const spy = vi.hoisted(() => ({
  fds: new Map<number, string>(),
  opens: [] as string[],
  closes: [] as string[],
  reads: [] as string[],
  lstat: undefined as ((path: string) => void) | undefined,
  read: undefined as ((path: string, pos: number) => void) | undefined,
  readPath: undefined as ((path: string) => void) | undefined,
  attributes: undefined as ((root: string) => void) | undefined,
  scope: "",
}));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const hit = (p: unknown) => {
    if (typeof p === "number") p = spy.fds.get(p);
    if (typeof p !== "string" || !p.startsWith(spy.scope + "\\") || !spy.scope) return;
    spy.reads.push(p);
    const target = real.realpathSync.native(p);
    if (target !== p) spy.reads.push(target);
  };
  const wrapped = {
    lstatSync: (p: string, o?: object) => { spy.lstat?.(p); return real.lstatSync(p, o); },
    openSync: (p: string, f: string, m?: number) => {
      const fd = real.openSync(p, f, m);
      spy.fds.set(fd, p);
      if (spy.scope && p.startsWith(spy.scope + "\\")) spy.opens.push(p);
      return fd;
    },
    closeSync: (fd: number) => {
      const path = spy.fds.get(fd);
      if (path?.startsWith(spy.scope + "\\")) spy.closes.push(path);
      spy.fds.delete(fd);
      return real.closeSync(fd);
    },
    readSync: (...a: [number, ...unknown[]]) => {
      hit(a[0]);
      const p = spy.fds.get(a[0]);
      if (p) spy.read?.(p, Number(a[4]));
      return Reflect.apply(real.readSync, real, a);
    },
    read: (...a: unknown[]) => { hit(a[0]); return Reflect.apply(real.read, real, a); },
    readFileSync: (...a: unknown[]) => {
      if (typeof a[0] === "string") spy.readPath?.(a[0]);
      hit(a[0]);
      return Reflect.apply(real.readFileSync, real, a);
    },
    createReadStream: (...a: unknown[]) => { hit(a[0]); return Reflect.apply(real.createReadStream, real, a); },
    promises: { ...real.promises, readFile: (...a: unknown[]) => { hit(a[0]); return Reflect.apply(real.promises.readFile, real.promises, a); } },
  };
  return { ...real, ...wrapped, default: { ...real, ...wrapped } };
});
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    execFileSync: (cmd: string, args: string[], opts: { env?: Record<string, string> }) => {
      const result = real.execFileSync(cmd, args, opts);
      const dir = opts?.env?.EMCP_LOG_CHECK;
      if (dir) spy.attributes?.(dir);
      return result;
    },
  };
});
vi.mock("../../src/utils/workbench-proc.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils/workbench-proc.js")>()),
  readImageRows: async () => [],
  readImageRowsSync: () => [],
}));
vi.mock("../../src/utils/process.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils/process.js")>()),
  findPids: () => [],
  processInfo: (pid: number) => ({ pid, ppid: 1, cmd: "", created: 1_000 }),
  launchProcessSnapshot: vi.fn(async () => []),
  spawnDetached: () => { throw new Error("watcher startup disabled in this fixture"); },
}));

const home = fs.mkdtempSync(join(tmpdir(), "pc-home-"));
process.env.USERPROFILE = process.env.HOME = home;
const { MCP_HOME, checkLaneLogs } = await import("../../src/config.js");
const { OWNER, WORKBENCH_INSTANCES, ownCreated, pidInstanceFile, readInstance, writeInstance, writeWitness } = await import("../../src/utils/instances.js");
const { heldSeam } = await import("../../src/utils/held-files.js");
const { WorkbenchClient, WorkbenchError } = await import("../../src/workbench/client.js");
const { launchExe } = await import("../../src/utils/lane-process.js");
const { launchProcessSnapshot } = await import("../../src/utils/process.js");
const { copySeam } = await import("../../src/watchdog/profile-crash-copy.js");
const { stamp } = await import("../../src/watchdog/wb-watch.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { laneTools, profileTools } = await import("../../src/http/allowlist.js");
const { fakeClock, installFixture, nobody } = await import("../helpers/launch.js");
const { rmSync } = await import("../helpers/rm-tree.js");

const PORT = 5776;
const NONCE = "ab".repeat(16);
const WRONG = "de".repeat(16);
const HEADER = (tail = `-emcpRun ${NONCE}`) => `10:12:30.400 ENGINE       : CLI Params: -gproj own.gproj ${tail}`;
const CRASH = "Unhandled exception\nown crash\n";
const OLD = "crash copy is not available for this profile launch yet";
const SAVED = "crash logs of the previous run were saved in the MCP crash folder";
const ALREADY = "crash logs of the previous run were already saved in the MCP crash folder";
const VALIDATION = "Not starting Workbench: this lane's separate log folder could not be validated. Check it from a stdio session.";
const UNAVAILABLE = "the previous run's crash logs could not be saved; nothing of it was copied";
const INCOMPLETE = "an earlier copy of the previous run's crash logs is incomplete; nothing of it was copied now";
const UNCERTAIN = "the previous run's crash logs could not all be saved, and what was saved could not be confirmed";
const ROOT = "the MCP crash folder may have been made";
const MADE = "a crash folder of the previous run was made in the MCP crash folder";
const SHA = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const ids = (path: string) => {
  const s = fs.lstatSync(path, { bigint: true });
  return `${s.dev}:${s.ino}`;
};
const put = (path: string, text: string | Buffer) => {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, text);
};
type Snapshot = [string, number, string | Snapshot[]];
const snapshot = (dir: string): Snapshot[] => fs.readdirSync(dir).sort().map(name => {
  const path = join(dir, name), s = fs.lstatSync(path);
  return [name, s.mtimeMs, s.isFile() ? SHA(fs.readFileSync(path)) : s.isSymbolicLink() ? "link" : snapshot(path)];
});
const opened: Client[] = [];
const cleanup: string[] = [];
const records: string[] = [];
let seq = 293_000;
const resetSpy = () => { spy.reads.length = spy.opens.length = spy.closes.length = 0; };

const convert = (dir: string, target: string) => {
  const targetBytes = Buffer.from(`\\??\\${target}`, "utf16le"), print = Buffer.from(target, "utf16le");
  const data = Buffer.alloc(20 + targetBytes.length + print.length);
  data.writeUInt32LE(0xa0000003);
  data.writeUInt16LE(data.length - 8, 4);
  data.writeUInt16LE(targetBytes.length, 10);
  data.writeUInt16LE(targetBytes.length + 2, 12);
  data.writeUInt16LE(print.length, 14);
  targetBytes.copy(data, 16);
  print.copy(data, 18 + targetBytes.length);
  return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class ConvertFixture {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafeFileHandle CreateFileW(string p, uint a, uint s, IntPtr sec, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] i, int il, IntPtr o, int ol, out int ret, IntPtr ov);
  public static bool Set(string p, byte[] data) {
    using (var h = CreateFileW(p, 0x100, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      int n;
      return !h.IsInvalid && DeviceIoControl(h, 0x900A4, data, data.Length, IntPtr.Zero, 0, out n, IntPtr.Zero);
    }
  }
}
'@
[ConvertFixture]::Set($env:EMCP_JUNCTION, [Convert]::FromBase64String($env:EMCP_REPARSE))`], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, EMCP_JUNCTION: dir, EMCP_REPARSE: data.toString("base64") },
  }).trim() === "True";
};
const canRename = (from: string, to: string) => {
  try { fs.renameSync(from, to); return true; }
  catch (e) {
    expect((e as NodeJS.ErrnoException).code).toMatch(/^(EPERM|EACCES|EBUSY)$/);
    return false;
  }
};

async function fixture(profile: string | undefined | null = "caller") {
  const root = fs.mkdtempSync(join(tmpdir(), "pc-"));
  const { gameDir } = installFixture(root);
  const addon = join(root, "addon"), gprojPath = join(addon, "own.gproj");
  put(gprojPath, `GameProject {\n ID "Own"\n GUID "${++seq}"\n}\n`);
  fs.cpSync(fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url)),
    join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP"), { recursive: true });
  const exe = join(root, "WB2.exe"), logs = join(root, "lane"), marker = join(logs, ".emcp-lane");
  put(exe, "fixture exe");
  put(marker, "W2 logsDir\n");
  const dest = join(MCP_HOME, `copy-${seq}`);
  cleanup.push(root, dest);
  fs.mkdirSync(dest, { recursive: true });
  const config: Config = {
    workbenchPath: join(root, "Tools"), projectPath: join(root, "profile", "projects"), gamePath: gameDir,
    workbenchHost: "127.0.0.1", workbenchPort: PORT, workbenchLaneExe: exe, workbenchLaneExes: [exe], laneIdentity: "TestW2",
    lane: "W2", laneLogs: { root: logs, id: ids(logs) }, profile: profile ?? undefined, writeRoots: [addon],
    crashLogsDir: dest, autoWatch: false,
  } as Config;
  const c = new WorkbenchClient(config.workbenchHost, PORT, config);
  const rows: ProcRow[] = [];
  const live = new Set<number>();
  const kill = vi.fn(async () => { throw new Error("unexpected process end"); });
  const requests: StartRequest[] = [];
  let listener: number | undefined, ready: ProcessIdentity | undefined, started: ProcessIdentity | undefined;
  let report: ((r: StartRequest) => SpawnReport) | undefined;
  const pid = ++seq;
  records.push(pidInstanceFile(WORKBENCH_INSTANCES, pid));
  c.preflightProbe = {
    ...c.preflightProbe,
    platform: "win32",
    netApi: async () => ({ enabled: 1, port: PORT }),
    processes: async () => rows.slice(),
    listeners: async () => JSON.stringify([{ LocalPort: 445, OwningProcess: 4 }, ...(listener ? [{ LocalPort: PORT, OwningProcess: listener }] : [])]),
    alive: p => live.has(p),
    kill,
  };
  c.launchIdentity = async p => started?.pid === p && live.has(p)
    ? { state: "present", identity: started } : { state: "absent" };
  c.laneState = async () => ready ? { answer: "owned", ...ready, cmd: "" } : listener
    ? { answer: "foreign", pid: listener, reason: "foreign listener" } : nobody;
  c.worldProbe.netstat = async () => listener ? `  TCP    0.0.0.0:${PORT}  0.0.0.0:0  LISTENING  ${listener}\r\n` : "";
  c.ping = async () => !!ready;
  c.pingRun = async () => {};
  c.launchEvidence = async () => undefined;
  c.freeMemory = () => 16 * 2 ** 30;
  c.steamRunning = async () => true;
  c.launchClock = fakeClock();
  const lock = { alive: () => true, close: () => {}, spawn: async (r: StartRequest) => {
    requests.push(r);
    const spawned = report ? report(r) : { kind: "spawned" as const, pid, created: Date.now(), image: r.exe };
    if (spawned.kind === "spawned" && spawned.created !== undefined) {
      started = { pid: spawned.pid, created: spawned.created, exe: spawned.image ?? r.exe };
      if (!report) {
        ready = started;
        listener = pid;
        live.add(pid);
      }
    }
    return spawned;
  } };
  c.startLock = async () => lock;
  const server = new McpServer({ name: "crash-copy", version: "0" });
  registerWbLaunch(laneTools(profileTools(server, config), config), config, c);
  const client = new Client({ name: "caller", version: "0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);
  await client.connect(near);
  opened.push(client);
  const launch = async () => {
    const r = await client.callTool({ name: "wb_launch", arguments: { gprojPath, waitSeconds: 10 } }) as { isError?: boolean; content: { text: string }[] };
    return { error: !!r.isError, text: r.content.map(x => x.text).join("\n") };
  };
  const ownedRun = async (o: Partial<Instance> = {}, files: Record<string, string | Buffer> = { "console.log": HEADER() + "\n", "crash.log": CRASH, "crash.mdmp": "dump" }) => {
    const pid = ++seq, startedAt = Date.now() - (pid % 1000 + 10) * 2000;
    const dir = join(logs, `logs_${stamp(startedAt)}`);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) put(join(dir, name), text);
    const record: Instance = {
      kind: "workbench", name: "run", pid, startedAt, created: startedAt, exe, port: PORT, lane: "W2",
      ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, ownerCreated: ownCreated(), profile: config.profile, gproj: gprojPath,
      runNonce: NONCE, logsDir: dir, ...o,
    };
    const file = pidInstanceFile(WORKBENCH_INSTANCES, record.pid);
    records.push(file);
    await writeInstance(file, record);
    const reporter = { pid: ++seq, ppid: record.pid, name: "CrashReporter.exe", created: startedAt + 10_000 };
    rows.push(reporter);
    return { dir, file, record, reporter, copy: join(dest, `run_${SHA(`${record.pid}:${record.created}:${record.runNonce}`).slice(0, 32)}`) };
  };
  const sibling = (n: number, txt = "foreign sentinel") => {
    const path = join(logs, `logs_2025-01-01_00-00-0${n}`, "console.log");
    put(path, txt);
    return path;
  };
  spy.scope = root;
  return { c, config, root, dest, logs, marker, addon, gprojPath, rows, kill, requests, live, lock, pid, launch, ownedRun, sibling,
    setListener: (p?: number) => { listener = p; ready = undefined; },
    setReport: (fn: typeof report) => { report = fn; },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const result = (r: { text: string; error: boolean }, heading: string, error: boolean) => {
  expect(r.text.split("\n")[0], r.text).toBe(`**${heading}**`);
  expect(r.error, r.text).toBe(error);
};
const isolated = (f: Fixture, text: string, foreign: string[] = []) => {
  for (const s of [f.logs, f.dest, MCP_HOME, "foreign sentinel", ...foreign]) expect(text).not.toContain(s);
  expect(f.kill).not.toHaveBeenCalled();
};
const stop = (f: Fixture, r: Awaited<ReturnType<Fixture["launch"]>>, note: string, effect?: string) => {
  result(r, "Refused", true);
  expect(r.text).toContain(note);
  if (effect) expect(r.text).toContain(`Done before this refusal: ${effect}. No Workbench was started.`);
  expect(f.requests).toHaveLength(0);
  isolated(f, r.text);
};
const noCopy = (f: Fixture, r: Awaited<ReturnType<Fixture["launch"]>>, unproven = false) => {
  result(r, "Ready and owned", false);
  expect(r.text.includes(OLD)).toBe(unproven);
  expect(r.text).not.toContain(SAVED);
  expect(r.text).not.toContain(ALREADY);
  expect(fs.readdirSync(f.dest)).toEqual([]);
  expect(f.requests).toHaveLength(1);
  isolated(f, r.text);
};

afterEach(async () => {
  for (const key of Object.keys(heldSeam) as (keyof typeof heldSeam)[]) delete heldSeam[key];
  for (const key of Object.keys(copySeam) as (keyof typeof copySeam)[]) delete copySeam[key];
  spy.scope = "";
  spy.lstat = spy.read = spy.readPath = spy.attributes = undefined;
  spy.fds.clear();
  resetSpy();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(opened.splice(0).map(c => c.close()));
  for (const path of [...records.splice(0), ...cleanup.splice(0)]) rmSync(path, { recursive: true, force: true });
});

describe.runIf(process.platform === "win32")("profile crash copies through tools/call", () => {
  it("I1 and I2: saves only the attributed run, then leaves the complete copy untouched", async () => {
    const f = await fixture();
    const a = await f.ownedRun(), b = await f.ownedRun({ profile: "foreign" }), c = await f.ownedRun({ profile: undefined });
    const d = f.sibling(3);
    const alias = join(f.logs, "logs_2025-01-01_00-00-04");
    fs.symlinkSync(dirname(d), alias, "junction");
    const aliased = join(alias, basename(d));
    expect(fs.readFileSync(aliased, "utf8")).toBe("foreign sentinel");
    expect(spy.reads).toEqual([aliased, d]);
    fs.unlinkSync(alias);
    resetSpy();
    const observed: [string, number][] = [];
    heldSeam.guardRead = (id, len) => observed.push([id, len]);
    const r = await f.launch();
    result(r, "Ready and owned", false);
    expect(r.text).toContain(`${SAVED} (3 files)\n\nNo CrashReporter was ended.`);
    const foreign = [basename(b.dir), basename(c.dir), basename(dirname(d)), String(b.record.pid), String(c.record.pid)];
    isolated(f, r.text, foreign);
    expect(f.requests).toHaveLength(1);
    expect(fs.readdirSync(f.dest)).toEqual([basename(a.copy)]);
    expect(snapshot(a.copy).map(([n, , sha]) => [n, sha])).toEqual([
      ["console.log", SHA(HEADER() + "\n")], ["crash.log", SHA(CRASH)], ["crash.mdmp", SHA("dump")],
    ]);
    const sibling = (p: string) => [b.dir, c.dir, dirname(d)].some(dir => p.startsWith(dir + "\\"));
    expect(spy.reads.filter(sibling)).toEqual([]);
    expect(spy.opens.filter(sibling)).toContain(d);
    expect(spy.closes.filter(sibling)).toContain(d);
    expect(observed).toContainEqual([ids(f.marker), Buffer.byteLength("W2 logsDir\n")]);
    const saved = snapshot(f.dest);
    f.setListener();
    const acts: string[] = [];
    heldSeam.before = command => { if (f.requests.length === 1 && ["make", "stage", "fill", "publish"].includes(command.op)) acts.push(command.op); };
    const next = await f.launch();
    result(next, "Ready and owned", false);
    expect(next.text).toContain(`${ALREADY}\n\nNo CrashReporter was ended.`);
    isolated(f, next.text, foreign);
    expect(f.requests).toHaveLength(2);
    expect(acts).toEqual([]);
    expect(snapshot(f.dest)).toEqual(saved);
  });

  it.each([false, true])("I3: per-run refusal and save with duplicate reporters, save first = %s", async saveFirst => {
    const f = await fixture();
    const pair = await Promise.all([f.ownedRun(), f.ownedRun()]);
    const good = pair[saveFirst ? 0 : 1], bad = pair[saveFirst ? 1 : 0];
    f.rows.reverse();
    f.rows.push({ ...good.reporter, pid: ++seq });
    put(join(bad.copy, "extra"), "existing");
    const r = await f.launch();
    stop(f, r, INCOMPLETE, `${SAVED} (3 files)`);
    expect(r.text.indexOf(`${SAVED} (3 files)`) < r.text.indexOf(INCOMPLETE)).toBe(saveFirst);
    expect(r.text.match(/No CrashReporter was ended\./g)).toHaveLength(1);
    expect(snapshot(good.copy)).toHaveLength(3);
    expect(snapshot(bad.copy).map(([n]) => n)).toEqual(["extra"]);
  });

  it("I3: a nonce from the other candidate cannot authorize the second run", async () => {
    const f = await fixture(), a = await f.ownedRun(), b = await f.ownedRun({ runNonce: WRONG });
    const r = await f.launch();
    result(r, "Ready and owned", false);
    expect(r.text).toContain(`${SAVED} (3 files)`);
    expect(r.text).toContain(OLD);
    expect(fs.readdirSync(f.dest)).toEqual([basename(a.copy)]);
    expect(f.requests).toHaveLength(1);
    isolated(f, r.text, [basename(b.dir)]);
  });

  it.each(["no reporter", "parent live", "absent", "port", "profile", "lane", "exe", "authorization"])("I4: no action for %s", async kind => {
    const f = await fixture();
    const a = await f.ownedRun(kind === "port" ? { port: 7777 } : kind === "profile" ? { profile: "other" } : kind === "lane" ? { lane: "W3" } : kind === "exe" ? { exe: f.gprojPath } : {});
    if (kind === "absent") fs.unlinkSync(a.file);
    if (kind === "no reporter") f.rows.length = 0;
    if (kind === "parent live") f.live.add(a.record.pid);
    const real = f.c.preflightProbe.refusal;
    const refusal = vi.spyOn(f.c.preflightProbe, "refusal").mockImplementation((pid, created, cfg) => real(pid, kind === "authorization" ? created + 1 : created, cfg));
    noCopy(f, await f.launch());
    expect(refusal).toHaveBeenCalledTimes(kind === "authorization" ? 1 : 0);
  });

  it.for(["changed during strict reads", "typed malformed", "created", "nonce", "path", "hard link", "symlink", "linked ancestor"])("I5: strict record refuses %s after the trigger", async (kind, ctx) => {
    const f = await fixture();
    const a = await f.ownedRun();
    const real = f.c.preflightProbe.refusal;
    const alias = join(f.root, "recordAlias");
    const instanceDir = dirname(a.file), movedDir = `${instanceDir}-relocated`;
    let restored: (() => void) | undefined;
    if (kind === "symlink") {
      try {
        fs.symlinkSync(a.file, alias, "file");
        fs.unlinkSync(alias);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EPERM") ctx.skip(true, "Creating a file symlink is not permitted on this Windows account");
        throw e;
      }
    }
    f.c.preflightProbe.refusal = (...args) => {
      const why = real(...args);
      expect(why).toBeUndefined();
      if (kind === "hard link") fs.linkSync(a.file, alias);
      else if (kind === "symlink") {
        fs.renameSync(a.file, alias);
        fs.symlinkSync(alias, a.file, "file");
      } else if (kind === "linked ancestor") {
        fs.renameSync(instanceDir, movedDir);
        fs.symlinkSync(movedDir, instanceDir, "junction");
        restored = () => { fs.unlinkSync(instanceDir); fs.renameSync(movedDir, instanceDir); };
      } else if (kind === "changed during strict reads") {
        let calls = 0;
        spy.read = undefined;
        const parse = JSON.parse;
        vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
          const value = parse(text, reviver);
          if (value?.pid === a.record.pid && ++calls === 1) put(a.file, JSON.stringify({ ...a.record, extra: true }));
          return value;
        });
      } else put(a.file, JSON.stringify({ ...a.record,
        ...(kind === "created" ? { created: a.record.created! + 2 } :
          kind === "nonce" ? { runNonce: undefined } : kind === "typed malformed" ? { name: undefined } : { logsDir: f.logs }),
      }));
      return why;
    };
    const spawn = f.lock.spawn;
    f.lock.spawn = async request => {
      restored?.();
      restored = undefined;
      return spawn(request);
    };
    try {
      const hook = copySeam.duringPin = vi.fn();
      noCopy(f, await f.launch(), true);
      expect(hook).not.toHaveBeenCalled();
    } finally { restored?.(); }
  });

  it.each([
    ["missing", "other log\n"], ["two", `${HEADER()}\n${"a".repeat(70000)}\n${HEADER()}\n`],
    ["second unterminated", `${HEADER()}\n${HEADER()}`], ["partial", HEADER()], ["body", `-emcpRun ${NONCE}\n`],
    ["prefix", HEADER(`-emcpRun ${NONCE.slice(0, -2)}`) + "\n"], ["wrong suffix", HEADER(`-emcpRun ${NONCE} -extra`) + "\n"],
    ["over cap", ""], ["growing", HEADER() + "\n"],
  ])("I6: no nonce proof with %s console", async (kind, console) => {
    const f = await fixture();
    const a = await f.ownedRun({}, { "console.log": console, "crash.log": CRASH });
    const p = join(a.dir, "console.log");
    if (kind === "over cap") fs.truncateSync(p, 64 * 1024 * 1024 + 1);
    if (kind === "growing") spy.read = (file, pos) => {
      if (file === p && pos === 0) fs.appendFileSync(p, "grew");
    };
    noCopy(f, await f.launch(), true);
    expect(spy.reads).not.toContain(join(a.dir, "crash.log"));
  });

  it.each(["FREEZE_123.mdmp", "not-a-dump.txt", "assertion", "clean", "real.mdmp"])("I7: crash classification with %s", async kind => {
    const f = await fixture();
    await f.ownedRun({}, { "console.log": HEADER() + "\n", ...(kind === "assertion" ? { "crash.log": "Assertion failed\n" } :
      kind === "clean" ? {} : { [kind]: "dump" }) });
    const r = await f.launch();
    if (kind !== "real.mdmp") noCopy(f, r);
    else {
      result(r, "Ready and owned", false);
      expect(r.text).toContain(`${SAVED} (2 files)`);
      expect(snapshot(f.dest)).toHaveLength(1);
      isolated(f, r.text);
    }
  });

  it.each(["no destination", "outside", "no hold", "occupied", "classify read"])("I8: refuses safely on %s", async kind => {
    const f = await fixture();
    const a = await f.ownedRun();
    const outside = join(f.root, "outside");
    if (kind === "outside") f.config.crashLogsDir = outside;
    if (kind === "no destination") {
      f.config.crashLogsDir = undefined;
      vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", join(f.root, "Workbench Crash Logs"));
    }
    if (kind === "no hold") heldSeam.looks = true;
    if (kind === "occupied") heldSeam.before = c => { if (c.op === "make") fs.mkdirSync(a.copy); };
    if (kind === "classify read") spy.read = path => { if (path === join(a.dir, "crash.log")) throw Error("foreign sentinel"); };
    const r = await f.launch();
    stop(f, r, kind === "classify read" ? "the previous run's crash data could not be checked; nothing of it was copied" : UNAVAILABLE);
    expect(fs.readdirSync(f.dest)).toEqual(kind === "occupied" ? [basename(a.copy)] : []);
    expect(fs.existsSync(outside)).toBe(false);
    expect(r.text).not.toContain("Done before this refusal");
  });

  it.each(["console.log", "crash.log", "Console.log", "CRASH.LOG"])("I9c: changed %s bytes reach staging but never publish", async file => {
    const f = await fixture();
    const a = await f.ownedRun({}, { [file.toLowerCase() === "console.log" ? file : "console.log"]: HEADER() + "\n",
      [file.toLowerCase() === "crash.log" ? file : "crash.log"]: CRASH, "real.mdmp": "dump" });
    const seen: string[] = [];
    let staging: unknown;
    heldSeam.before = c => {
      if (c.op === "stage") staging = c.name;
      if (c.op === "fill" && staging === file) seen.push("fill");
      if (c.op === "publish" && c.name === file) seen.push("publish");
    };
    copySeam.copyChunk = (n, chunk) => n === file ? Buffer.alloc(chunk.length, 0x31) : chunk;
    stop(f, await f.launch(), "the previous run's crash logs were only partly saved: 2 files verified", `${MADE}; 2 files verified`);
    expect(seen).toEqual(["fill"]);
    expect(fs.readdirSync(a.copy)).toHaveLength(2);
    expect(fs.existsSync(join(a.copy, file))).toBe(false);
  });

  it.each(["console.log", "crash.log"])("I9: source proof detects a same-length edit to %s after proof or classification", async file => {
    const f = await fixture(), a = await f.ownedRun(), path = join(a.dir, file);
    const time = new Date(2025, 0, 1);
    fs.utimesSync(path, time, time);
    const edit = () => {
      const stats = fs.statSync(path, { bigint: true }), text = fs.readFileSync(path, "utf8");
      put(path, text.replace("own", "bad"));
      fs.utimesSync(path, time, time);
      expect(fs.statSync(path, { bigint: true }).mtimeNs).toBe(stats.mtimeNs);
    };
    copySeam.beforeFirstWrite = edit;
    stop(f, await f.launch(), "the previous run's crash logs were only partly saved: 2 files verified", `${MADE}; 2 files verified`);
    expect(fs.existsSync(join(a.copy, file))).toBe(false);
  });

  it.each(["beforeFirstWrite", "beforeVerdict"] as const)("I9: executable evidence is resolved again at %s", async stage => {
    const f = await fixture();
    await f.ownedRun();
    const exe = f.config.workbenchLaneExe!;
    const change = copySeam[stage] = vi.fn(() => { f.config.workbenchLaneExe = undefined; });
    const r = await f.launch();
    expect(change).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(exe)).toBe(true);
    if (stage === "beforeFirstWrite") {
      stop(f, r, UNAVAILABLE);
      expect(fs.readdirSync(f.dest)).toEqual([]);
    } else {
      stop(f, r, "the previous run's crash logs were only partly saved: 0 files verified", MADE);
    }
    isolated(f, r.text, [exe]);
  });

  it.each(["record", "link", "add", "remove", "after-file", "before-verdict", "create false"])("I9: changes at pin, write or verdict (%s) cannot save a run", async kind => {
    const f = await fixture(), a = await f.ownedRun();
    const dump = join(a.dir, "crash.mdmp");
    if (kind === "record") copySeam.afterProof = () => put(a.file, JSON.stringify({ ...a.record, name: "changed" }));
    if (kind === "link") copySeam.afterPin = () => {
      fs.unlinkSync(join(a.dir, "crash.log"));
      fs.linkSync(f.sibling(1), join(a.dir, "crash.log"));
    };
    if (kind === "add") copySeam.beforeFirstWrite = () => put(join(a.dir, "script.log"), "added");
    if (kind === "remove") copySeam.beforeFirstWrite = () => fs.unlinkSync(dump);
    if (kind === "after-file") copySeam.afterFileWritten = name => { if (name === "crash.mdmp") put(dump, "oops"); };
    if (kind === "before-verdict") copySeam.beforeVerdict = () => put(a.file, JSON.stringify({ ...a.record, name: "changed" }));
    if (kind === "create false") heldSeam.before = c => {
      if (c.op === "stage" && c.name === "crash.mdmp") put(join(a.copy, "crash.mdmp"), "occupied");
    };
    const r = await f.launch();
    if (kind === "link") stop(f, r, "the previous run's crash data could not be checked; nothing of it was copied");
    else if (["record", "add", "remove"].includes(kind)) stop(f, r, UNAVAILABLE);
    else if (kind === "create false") stop(f, r, "the previous run's crash logs were only partly saved: 2 files verified", `${MADE}; 2 files verified`);
    else stop(f, r, "the previous run's crash logs were only partly saved: 0 files verified", MADE);
    if (kind === "link") expect(spy.reads).not.toContain(join(a.dir, "crash.log"));
    if (["link", "record", "add", "remove"].includes(kind)) expect(fs.readdirSync(f.dest)).toEqual([]);
    else expect(fs.readFileSync(join(a.copy, "crash.mdmp"), "utf8")).toBe(kind === "create false" ? "occupied" : "dump");
  });

  it.each(["extra", "missing", "same-size", "linked", "vanishes", "replaced", "repeat race", "repeat bytes", "another name"])("I9: repeat destination %s is never overwritten or mistaken for a complete copy", async kind => {
    const f = await fixture(), a = await f.ownedRun();
    const staged = kind === "linked" || kind === "another name" ? join(f.dest, "unrelated") : a.copy;
    fs.cpSync(a.dir, staged, { recursive: true });
    if (kind === "linked") fs.symlinkSync(staged, a.copy, "junction");
    if (kind === "extra") put(join(a.copy, "extra"), "extra");
    if (kind === "missing") fs.unlinkSync(join(a.copy, "crash.log"));
    if (kind === "same-size") put(join(a.copy, "crash.mdmp"), "oops");
    if (kind === "vanishes" || kind === "replaced") heldSeam.before = c => {
      if (c.op !== "open" || c.path !== a.copy) return;
      fs.renameSync(a.copy, join(f.dest, "displaced"));
      if (kind === "replaced") fs.symlinkSync(join(f.dest, "displaced"), a.copy, "junction");
    };
    if (kind === "repeat race" || kind === "repeat bytes") copySeam.beforeVerdict = () => {
      put(join(a.copy, "console.log"), "modified previous copy");
      if (kind === "repeat race") put(a.file, JSON.stringify({ ...a.record, name: "changed" }));
    };
    const before = snapshot(f.dest);
    const writes: string[] = [];
    const mutate = heldSeam.before;
    heldSeam.before = (c, kill) => {
      mutate?.(c, kill);
      if (["make", "stage", "fill", "publish"].includes(c.op)) writes.push(c.op);
    };
    const r = await f.launch();
    if (kind === "another name") {
      result(r, "Ready and owned", false);
      expect(r.text).toContain(`${SAVED} (3 files)`);
      expect(r.text).not.toContain(ALREADY);
      expect(snapshot(staged).map(([n, , sha]) => [n, sha])).toEqual(snapshot(a.copy).map(([n, , sha]) => [n, sha]));
    } else {
      stop(f, r, INCOMPLETE);
      expect(writes).toEqual([]);
      if (!["vanishes", "replaced", "repeat race", "repeat bytes"].includes(kind)) expect(snapshot(f.dest)).toEqual(before);
    }
  });

  it.each(["root lost", "make lost", "publish lost", "absent occupied", "competing root", "pre-existing", "root gone"])("I9b: tracks only effects of %s", async kind => {
    const f = await fixture(), a = await f.ownedRun();
    if (["root lost", "absent occupied", "competing root"].includes(kind)) fs.rmdirSync(f.dest);
    heldSeam.lose = c => (kind === "root lost" && c.op === "open" && c.path === f.dest) ||
      (kind === "make lost" && c.op === "make") || (kind === "publish lost" && c.op === "publish");
    heldSeam.before = c => {
      if (kind === "absent occupied" && c.op === "make") fs.mkdirSync(a.copy);
      if (c.op !== "open" || c.path !== f.dest) return;
      if (kind === "competing root") fs.mkdirSync(f.dest);
      if (kind === "root gone") fs.rmdirSync(f.dest);
    };
    if (kind === "competing root" || kind === "pre-existing") {
      copySeam.afterFileWritten = () => { vi.spyOn(f.c, "laneState").mockResolvedValue({ answer: "foreign", pid: 999_997, reason: "foreign sentinel" }); };
    }
    const r = await f.launch();
    if (kind === "root lost") {
      stop(f, r, UNCERTAIN, ROOT);
      expect(fs.readdirSync(f.dest)).toEqual([]);
      expect(r.text).not.toContain("a crash folder of the previous run");
    } else if (kind === "make lost") {
      stop(f, r, UNCERTAIN, "a crash folder of the previous run may have been made");
      expect(fs.readdirSync(a.copy)).toEqual([]);
    } else if (kind === "publish lost") {
      stop(f, r, UNCERTAIN, `${MADE}; some files may have been saved`);
      expect(fs.readdirSync(a.copy)).toEqual(["crash.log"]);
      expect(fs.readFileSync(join(a.copy, "crash.log"), "utf8")).toBe(CRASH);
    } else if (kind === "absent occupied") {
      stop(f, r, UNAVAILABLE, ROOT);
      expect(fs.readdirSync(a.copy)).toEqual([]);
    } else if (kind === "root gone") {
      stop(f, r, UNAVAILABLE);
      expect(fs.existsSync(f.dest)).toBe(false);
      expect(r.text).not.toContain("Done before this refusal");
    } else {
      stop(f, r, "The lane's NET API port could not be verified free.", `${kind === "competing root" ? `${ROOT}; ` : ""}${SAVED} (3 files)`);
      expect(snapshot(a.copy)).toHaveLength(3);
    }
    if (!["root lost", "absent occupied", "competing root"].includes(kind)) expect(r.text).not.toContain(ROOT);
    expect(r.text).not.toContain("Nothing was written");
  });

  it.each(["stage", "fill"])("I9b: a lost %s reply cannot claim publication", async op => {
    const f = await fixture(), a = await f.ownedRun();
    const publish = vi.fn();
    heldSeam.before = c => { if (c.op === "publish") publish(); };
    heldSeam.lose = c => c.op === op;
    const r = await f.launch();
    stop(f, r, UNCERTAIN, MADE);
    expect(r.text).not.toContain("some files may have been saved");
    expect(r.text).not.toContain("Nothing was written");
    expect(publish).not.toHaveBeenCalled();
    expect(fs.readdirSync(a.copy).filter(name => !name.startsWith(".emcp-tmp-"))).toEqual([]);
  });

  it.each(["run rename", "ancestor rename", "junction"])("I9d: the copy pin blocks %s", async kind => {
    const f = await fixture();
    await f.ownedRun();
    const sibling = f.sibling(1), foreign = dirname(sibling);
    const tries: boolean[] = [];
    const attack = (dir: string) => {
      let changed = false;
      if (kind === "junction") {
        try {
          fs.unlinkSync(join(dir, "console.log"));
          for (const name of fs.readdirSync(dir)) fs.unlinkSync(join(dir, name));
        } catch (e) { expect((e as NodeJS.ErrnoException).code).toMatch(/^(EPERM|EACCES|EBUSY)$/); }
        changed = convert(dir, foreign);
      } else {
        const target = kind === "run rename" ? dir : dirname(dir);
        changed = canRename(target, target + "-aside");
      }
      tries.push(changed);
    };
    copySeam.duringPin = dir => { if (!tries.length) attack(dir); };
    const r = await f.launch();
    result(r, "Ready and owned", false);
    expect(r.text).toContain(`${SAVED} (3 files)`);
    expect(tries).toEqual([false]);
    expect(spy.reads).not.toContain(sibling);
    expect(f.requests).toHaveLength(1);
    isolated(f, r.text);
  });

  const validationCases = ["unexpected", "link", "denied", "marker", "marker link", "root replacement", "junction conversion", "overlap", "attributes"] as const;
  describe.each([1, 2, 3, 4])("I10a: validator check %i", step => {
    it.each(validationCases.flatMap(kind => [[kind, "profile"], [kind, "stdio"]] as const))("checks %s over %s", async (kind, via) => {
      const profile = via === "profile";
      const f = await fixture(profile ? "caller" : null);
      spy.scope = f.logs;
      const sibling = f.sibling(1);
      const alt = join(f.root, "different");
      put(join(alt, ".emcp-lane"), "foreign sentinel");
      const sentinel = ids(join(alt, ".emcp-lane")), otherId = ids(sibling);
      let calls = 0, attempted = false, changed = false;
      const observations: [string, number][] = [];
      heldSeam.guardRead = (id, n) => observations.push([id, n]);
      let unlock: (() => Promise<void>) | undefined;
      if (kind === "denied") {
        const path = join(f.root, "locked.log");
        const p = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command",
          "$f=[IO.File]::Open($env:EMCP_TEST_FILE,'CreateNew','Write','Delete'); try { [Console]::WriteLine('held'); [Console]::In.ReadLine() } finally { $f.Dispose() }"],
        { env: { ...process.env, EMCP_TEST_FILE: path }, windowsHide: true });
        const closed = once(p, "close");
        unlock = async () => { p.stdin.end("\n"); await closed; };
        expect(String((await once(p.stdout, "data"))[0]).trim()).toBe("held");
      }
      const mutate = () => {
        if (kind === "unexpected") put(join(f.logs, "foreign sentinel.txt"), "private");
        if (kind === "link") fs.symlinkSync(alt, join(f.logs, "logs_2025-01-01_00-00-02"), "junction");
        if (kind === "denied") fs.renameSync(join(f.root, "locked.log"), join(dirname(sibling), "locked.log"));
        if (kind === "marker") put(f.marker, "W9 logsDir");
        if (kind === "overlap") vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", f.logs);
        if (kind === "attributes") spy.attributes = () => { throw Object.assign(Error("foreign sentinel"), { stderr: Buffer.from("foreign stderr") }); };
        if (kind === "marker link") {
          const replace = () => {
            if (attempted) return;
            attempted = true;
            changed = canRename(f.marker, join(f.logs, "discarded-marker"));
            if (changed) {
              try { fs.symlinkSync(sibling, f.marker, "file"); }
              catch (e) {
                if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
                fs.linkSync(sibling, f.marker);
              }
            }
            else put(join(f.logs, "bad.txt"), "must refuse");
          };
          if (profile) heldSeam.before = c => { if (c.op === "readMarker") replace(); };
          else spy.readPath = path => { if (path === f.marker) replace(); };
        }
        if (kind === "root replacement" || kind === "junction conversion") spy.attributes = dir => {
          if (dir !== f.logs || attempted) return;
          attempted = true;
          if (kind === "root replacement") {
            changed = canRename(f.logs, f.logs + "-aside");
            if (changed) fs.renameSync(alt, f.logs);
          } else {
            try {
              fs.unlinkSync(f.marker);
              fs.unlinkSync(sibling);
              fs.rmdirSync(dirname(sibling));
            } catch (e) { expect((e as NodeJS.ErrnoException).code).toMatch(/^(EPERM|EACCES|EBUSY)$/); }
            changed = convert(f.logs, alt);
          }
          if (!changed && kind === "root replacement") put(join(f.logs, "bad.txt"), "must refuse");
        };
      };
      f.c.laneLogsProbe = ((config: Config, extra: string[], options?: { profile: true }) => {
        if (++calls === step) mutate();
        return options ? checkLaneLogs(config, extra, options) : checkLaneLogs(config, extra);
      }) as typeof checkLaneLogs;
      try {
        const r = await f.launch();
        if (!profile) {
          result(r, "Launch Failed", true);
          const detail = kind === "unexpected" ? `unexpected logsDir entry: ${join(f.logs, "foreign sentinel.txt")}`
            : kind === "denied" ? join(dirname(sibling), "locked.log")
            : kind === "overlap" ? `logsDir overlaps ${f.logs}`
            : kind === "attributes" || kind === "link" ? `logsDir attributes could not be validated: ${f.logs}`
            : `missing or wrong .emcp-lane marker in ${f.logs}`;
          expect(r.text).toContain(detail);
          expect(r.text.includes("Nothing was written or started.")).toBe(step <= 2);
          expect(f.requests).toHaveLength(0);
          if (step > 1) expect(spy.reads).toContain(sibling);
          return;
        }
        if (kind === "junction conversion" && !changed) {
          result(r, "Ready and owned", false);
          expect(f.requests).toHaveLength(1);
        } else {
          stop(f, r, VALIDATION + (step <= 2 ? " Nothing was written or started." : ""));
          expect(r.text.includes("Nothing was written or started.")).toBe(step <= 2);
        }
        if (["marker link", "root replacement", "junction conversion"].includes(kind)) expect(attempted).toBe(true);
        expect(spy.reads).toEqual([]);
        if (step > 1) {
          expect(spy.opens).toContain(sibling);
          expect(spy.closes).toContain(sibling);
        }
        expect(observations.filter(([id]) => id === sentinel || id === otherId)).toEqual([]);
        isolated(f, r.text, ["foreign stderr", "foreign sentinel", alt, "Windows error", "EBUSY", "EACCES"]);
      } finally { await unlock?.(); }
    });
  });

  it("I10a control: a bare empty directory can be made into a junction in place", async () => {
    const f = await fixture(), path = join(f.root, "empty");
    fs.mkdirSync(path);
    expect(convert(path, f.logs)).toBe(true);
    expect(fs.realpathSync.native(path)).toBe(f.logs);
  });

  it.each(["profile", "stdio"])("I10b and I10c: collision refusals over %s", async via => {
    for (const kind of ["exists", "error"]) {
      const f = await fixture(via === "stdio" ? null : "caller");
      const now = new Date(2026, 0, 2, 12, 34, 56).getTime();
      const path = join(f.logs, `logs_${stamp(now)}`);
      vi.spyOn(Date, "now").mockReturnValue(now);
      if (kind === "exists") put(join(path, "console.log"), "existing console");
      else spy.lstat = p => { if (p === path) throw Object.assign(Error("foreign sentinel OS error"), { code: "EACCES" }); };
      try {
        const r = await f.launch();
        if (via === "profile") stop(f, r, kind === "exists" ? "Not starting Workbench: a log folder for this second already exists; launch again." : VALIDATION);
        else {
          result(r, "Launch Failed", true);
          expect(r.text).toContain(kind === "exists" ? `${path}: a log folder for this second already exists; launch again` : "foreign sentinel OS error");
          expect(f.requests).toHaveLength(0);
        }
      } finally { vi.restoreAllMocks(); spy.lstat = undefined; }
    }
  });

  it.each(["W1", "unlaned", "no separate logs"])("I11: %s leaves the 270-3 notice unchanged", async kind => {
    const f = await fixture();
    if (kind !== "no separate logs") {
      f.config.lane = kind === "W1" ? "W1" : undefined;
      f.config.workbenchLaneExe = undefined;
    }
    await f.ownedRun({ lane: f.config.lane, exe: launchExe(f.config).exe });
    f.config.laneLogs = undefined;
    const hook = copySeam.duringPin = vi.fn();
    noCopy(f, await f.launch(), true);
    expect(hook).not.toHaveBeenCalled();
  });

  it.each(["matching", "wrong nonce", "dead listener", "unrelated live", "no separate logs", "no witness", "missing exe"])("I13: profile diagnostic withholds local evidence (%s)", async kind => {
    const f = await fixture();
    f.sibling(1);
    const launched = await f.launch();
    result(launched, "Ready and owned", false);
    const record = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, f.pid))!;
    const reporter = { pid: ++seq, ppid: f.pid, name: "CrashReporter.exe", created: record.created! + 1_000 };
    records.push(join(WORKBENCH_INSTANCES, `${reporter.pid}.emcp-reporter.json`));
    put(join(record.logsDir!, "console.log"), HEADER(`-emcpRun ${kind === "wrong nonce" ? WRONG : record.runNonce}`) + "\n");
    f.rows.push(reporter);
    if (kind !== "no witness") await writeWitness({ pid: reporter.pid, created: reporter.created, parentPid: f.pid, parentCreated: record.created! });
    f.setListener();
    if (kind === "no separate logs") f.config.laneLogs = undefined;
    if (kind === "missing exe") f.config.workbenchLaneExe = undefined;
    const holder = ++seq;
    if (kind === "unrelated live" || kind === "dead listener") {
      f.setListener(holder);
      f.rows.length = 0;
      if (kind === "unrelated live") f.live.add(holder);
    }
    const during = copySeam.duringPin = vi.fn();
    const probes = [
      vi.spyOn(f.c, "laneState"),
      vi.spyOn(f.c.worldProbe, "netstat"),
      vi.spyOn(f.c.preflightProbe, "processes"),
      vi.spyOn(f.c.preflightProbe, "record"),
    ];
    const before = spy.reads.length;
    expect(await f.c.troubleNote({ pid: f.pid, created: record.created! }))
      .toBe("Workbench dialogs and processes not checked: this session has a profile.");
    for (const probe of [...probes, during]) expect(probe).not.toHaveBeenCalled();
    expect(spy.reads).toHaveLength(before);
  });

  it("I14: a clean launch and an occupied port do not reach the copy path", async () => {
    const clean = await fixture();
    noCopy(clean, await clean.launch());
    const f = await fixture();
    await f.ownedRun();
    f.setListener(999_979);
    const hook = copySeam.duringPin = vi.fn();
    const r = await f.launch();
    stop(f, r, "This lane does not have a verified answering Workbench for this profile and exact project.");
    expect(hook).not.toHaveBeenCalled();
    expect(fs.readdirSync(f.dest)).toEqual([]);
  });

  it.each(["port", "process list", "forbidden addon", "start decision", "validator", "collision", "final profile"])("I14: a completed copy survives a later %s refusal", async kind => {
    const f = await fixture(), a = await f.ownedRun();
    let detail = "";
    if (kind === "port") {
      copySeam.beforeVerdict = () => f.setListener(999_979);
      detail = "The lane's NET API port could not be verified free.";
    }
    if (kind === "process list") {
      copySeam.beforeVerdict = () => { vi.spyOn(f.c, "runs").mockRejectedValue(new Error(`Access denied: foreign sentinel ${f.logs}`)); };
      detail = "Not starting Workbench: the Workbench process list could not be rechecked. Check the lane from a stdio session.";
    }
    if (kind === "forbidden addon") {
      copySeam.beforeVerdict = () => { vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", f.addon); };
      detail = "Not starting Workbench: the addon could not be rechecked. Check it from a stdio session.";
    }
    if (kind === "start decision") {
      f.c.launchEvidence = async () => {
        vi.spyOn(f.c, "ownExe").mockReturnValue({ why: "foreign sentinel" });
        return undefined;
      };
      detail = "Not starting Workbench: this lane's readiness could not be rechecked.";
    }
    if (kind === "validator") {
      f.lock.alive = () => { put(join(f.logs, "bad.txt"), "foreign sentinel"); return true; };
      detail = VALIDATION;
    }
    if (kind === "collision") {
      const now = new Date(2026, 0, 2, 12, 34, 56).getTime();
      f.lock.alive = () => {
        vi.spyOn(Date, "now").mockReturnValue(now);
        put(join(f.logs, `logs_${stamp(now)}`, "console.log"), "foreign sentinel");
        return true;
      };
      detail = "Not starting Workbench: a log folder for this second already exists; launch again.";
    }
    if (kind === "final profile") {
      f.lock.alive = () => { f.config.writeRoots = []; return true; };
      detail = "Not starting Workbench: the project no longer passes this profile's launch checks.";
    }
    const r = await f.launch();
    stop(f, r, detail, `${SAVED} (3 files)`);
    expect(r.text).not.toContain(f.addon);
    expect(r.text).not.toContain("Nothing was written");
    expect(snapshot(a.copy)).toHaveLength(3);
  });

  it.each([
    ["identity", "Spawned, identity unproven", "The process creation time, image or launch record could not be verified."],
    ["exited", "Spawned, exited before answering", "The spawned Workbench exited before a bound NET API answer."],
    ["replaced", "Spawned, exited before answering", "The spawned Workbench exited before a bound NET API answer."],
    ["unknown", "Spawned, identity unproven", "The final process identity could not be verified. Exit is not confirmed."],
    ["image mismatch", "Spawned, identity unproven", "The final process identity could not be verified. Exit is not confirmed."],
    ["record mismatch", "Spawned, identity unproven", "The launch record no longer matches the spawned run."],
    ["not-ready", "Spawned, not ready", "No bound NET API answer was received in time."],
    ["desktop ended", "", "Workbench started, then ended: could not verify its private desktop"],
    ["desktop unresolved", "", "Workbench started; cleanup unresolved: could not verify its private desktop"],
    ["desktop identity missing", "", "Workbench started; cleanup unresolved: could not verify its private desktop"],
  ])("I14: a completed copy survives a %s outcome", async (kind, heading, detail) => {
    const f = await fixture(), a = await f.ownedRun();
    if (kind !== "exited") f.live.add(f.pid);
    if (kind.startsWith("desktop")) vi.stubEnv("ENFUSION_WORKBENCH_DESKTOP", "hidden");
    if (kind === "desktop unresolved") vi.mocked(launchProcessSnapshot).mockRejectedValue(new Error("inventory unavailable"));
    let desktopCreated: number | undefined;
    const ping = vi.spyOn(f.c, "pingRun");
    const observe = f.c.launchIdentity;
    f.c.launchIdentity = async pid => {
      const read = await observe(pid);
      if (read.state !== "present") return read;
      if (kind === "unknown") return { state: "unknown" };
      if (kind === "replaced") return { state: "present", identity: { ...read.identity, created: read.identity.created + 1 } };
      if (kind === "image mismatch") return { state: "present", identity: { ...read.identity, exe: f.gprojPath } };
      if (kind === "record mismatch") {
        const file = pidInstanceFile(WORKBENCH_INSTANCES, pid);
        put(file, JSON.stringify({ ...readInstance(file), created: read.identity.created + 1 }));
      }
      return read;
    };
    f.setReport(request => {
      const created = Date.now();
      if (kind === "identity") return { kind: "spawned", pid: f.pid };
      if (kind.startsWith("desktop")) {
        desktopCreated = kind === "desktop identity missing" ? undefined : created;
        return { kind: "desktop-error", pid: f.pid, created: desktopCreated, ended: kind !== "desktop unresolved" };
      }
      if (kind === "not-ready" || kind === "unknown" || kind === "image mismatch") {
        const state = f.c.laneState;
        f.c.laneState = () => {
          vi.spyOn(Date, "now").mockReturnValue(created + 11_000);
          return state();
        };
      }
      return { kind: "spawned", pid: f.pid, created, image: request.exe };
    });
    const r = await f.launch().finally(() => vi.mocked(launchProcessSnapshot).mockResolvedValue([]));
    if (heading) result(r, heading, true);
    else expect(r.error).toBe(true);
    expect(r.text).toContain(detail);
    if (kind.startsWith("desktop")) expect(r.text).toContain(`PID ${f.pid}, creation time ${desktopCreated ?? "unknown"}`);
    expect(ping).not.toHaveBeenCalled();
    expect(r.text.split(`${SAVED} (3 files)`)).toHaveLength(2);
    expect(f.requests).toHaveLength(1);
    expect(snapshot(a.copy)).toHaveLength(3);
    isolated(f, r.text);
  });
});
