import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { LaneProcess } from "../../src/utils/lane-process.js";
import type { NativeProfile, ProbeDeps } from "../../src/workbench/native.js";
import { fakePingRun, installFixture, nobody } from "../helpers/launch.js";

const root = mkdtempSync(join(tmpdir(), "emcp-nb-"));
const home = join(root, "home");
mkdirSync(home);
process.env.USERPROFILE = process.env.HOME = home;

const scratchExes = new Map<number, string>();
vi.mock("../../src/watchdog/wb-watch.js", async (orig) => ({ ...(await orig<typeof import("../../src/watchdog/wb-watch.js")>()), startWatcher: vi.fn() }));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  findPids: (image: string) => [...scratchExes].filter(([pid, exe]) => exe.endsWith(`\\${image}`) && isAlive(pid)).map(([pid]) => pid),
  killPids: (pids: number[]) => {
    for (const pid of pids) {
      const exe = scratchExes.get(pid);
      if (!exe) throw new Error("not a scratch child");
      writeFileSync(`${exe}.${pid}.exit`, "0");
    }
  },
}));
vi.mock("../../src/workbench/launch-preflight.js", async (orig) => ({ ...(await orig<typeof import("../../src/workbench/launch-preflight.js")>()), preflight: async () => ({ notes: [] }), checkable: () => false }));
vi.mock("../../src/watchdog/crash-sweep.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/crash-sweep.js")>()),
  saveCrashFolders: vi.fn(() => ({ saved: [], errors: [], capped: false })),
}));

const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { EVIDENCE_HOLDER, MAX_EVIDENCE_EXE_BYTES, holdLaunchEvidence, probeWorkbench } = await import("../../src/workbench/native.js");
const { createHelper, HELPER_LOADER, HELPER_SCRIPT, psArgs, TIMEOUT_MS } = await import("../../src/watchdog/win-helper.js");
const { fileId, holdStart } = await import("../../src/utils/lane-process.js");
const { START_HOLDER } = await import("../../src/utils/workbench-proc.js");
const { WORKBENCH_INSTANCES, pidInstanceFile, readInstance, workbenchOwnership } = await import("../../src/utils/instances.js");
const { isAlive, processInfo, processInfoAsync } = await import("../../src/utils/process.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");

const win = process.platform === "win32";
const gameDir = installFixture(root).gameDir;
const startScript = START_HOLDER.replace("EnfusionMcpWorkbenchStart", `EmcpNativeTest${process.pid}${Date.now()}`);
const PREFIX = `emcp-n${process.pid}-`;
const children = new Set<ChildProcess>();
const stopAll = join(root, "stop");
const junctions = new Set<string>();
let seq = 0;

const swap = (script: string, from: string, to: string) => {
  if (!script.includes(from)) throw new Error(`not in the script: ${from}`);
  return script.replace(from, () => to);
};
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex").toUpperCase();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const source = (name: string, marker: string, version: string) => `
using System; using System.IO; using System.Threading; using System.Diagnostics;
[assembly: System.Reflection.AssemblyFileVersion("${version}")]
public static class ${name} {
  public static int Main(string[] args) {
    string stem = System.Reflection.Assembly.GetExecutingAssembly().Location + "." + Process.GetCurrentProcess().Id;
    File.WriteAllText(stem + ".tmp", "${marker} " + Process.GetCurrentProcess().MainModule.BaseAddress.ToInt64());
    File.Move(stem + ".tmp", stem + ".txt");
    for (int i = 0; i < 600 && !File.Exists(@"${stopAll}"); i++) {
      try { if (File.Exists(stem + ".exit")) return int.Parse(File.ReadAllText(stem + ".exit")); } catch (IOException) {}
      Thread.Sleep(100);
    }
    return 0;
  }
}`;

function build(builds: { out: string; marker: string; high?: boolean; version?: string }[]) {
  const script = ["$ErrorActionPreference='Stop'", ...builds.map((b, i) =>
    `$p = New-Object System.CodeDom.Compiler.CompilerParameters; $p.GenerateExecutable = $true; $p.OutputAssembly = '${b.out}'; ` +
    `$p.CompilerOptions = '/platform:x64 /highentropyva${b.high ? "+" : "-"}'; [void]$p.ReferencedAssemblies.Add('System.dll'); ` +
    `Add-Type -CompilerParameters $p -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(source(`F${i}`, b.marker, b.version ?? "1.2.3.4")).toString("base64")}')))`
  )].join("\n");
  execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, stdio: "ignore" });
}

const sections = (b: Buffer) => {
  const pe = b.readUInt32LE(0x3c);
  const first = pe + 24 + b.readUInt16LE(pe + 20);
  return { pe, list: Array.from({ length: b.readUInt16LE(pe + 6) }, (_, i) => first + 40 * i) };
};

function profileOf(exe: string): NativeProfile {
  const b = readFileSync(exe);
  const { pe, list } = sections(b);
  const expect = "v4.0.30319";
  const at = b.indexOf(expect, 0, "ascii");
  const s = list.find((h) => at >= b.readUInt32LE(h + 20) && at < b.readUInt32LE(h + 20) + b.readUInt32LE(h + 16))!;
  const rva = b.readUInt32LE(s + 12) + at - b.readUInt32LE(s + 20);
  return {
    exe: "scratch.exe", version: "1.2.3.4", sha256: sha(exe),
    timeDateStamp: b.readUInt32LE(pe + 8), sizeOfImage: b.readUInt32LE(pe + 24 + 56),
    values: [{ name: "marker", rva, encoding: "ascii", expect }],
  };
}

async function markerOf(exe: string, pid: number, timeoutMs = 20_000) {
  const file = `${exe}.${pid}.txt`;
  const end = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > end) throw new Error(`no ${file}`);
    await pause(50);
  }
  const [marker, base] = readFileSync(file, "utf-8").split(" ");
  return { marker, base: BigInt(base) };
}
const runsIn = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".txt"));

let low = "";
let high = "";
let other = "";
let newer = "";

async function run(exe: string) {
  const child: ChildProcess = spawn(exe, [], { windowsHide: true, stdio: "ignore" });
  const pid = child.pid!;
  children.add(child);
  const marker = await markerOf(exe, pid);
  const created = processInfo(pid)!.created;
  const exited = new Promise<number | null>((r) => child.on("exit", r));
  return { exe, pid, created, exited, ...marker };
}

const makeHelper = (script = HELPER_SCRIPT, more: Parameters<typeof createHelper>[0] = {}) => {
  if (script === HELPER_SCRIPT) return createHelper(more);
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const loader = swap(HELPER_LOADER, hash(HELPER_SCRIPT), hash(script)).replace("{exit 4}", `{exit 4}\n$script:EmcpHash='${hash(HELPER_SCRIPT)}'`);
  return createHelper({ spawn: ((exe: string, args: string[], options: object) => {
    expect(args).toEqual(psArgs(HELPER_LOADER));
    const child = (more.spawn ?? spawn)(exe, psArgs(loader), options);
    const input = child.stdin!;
    const write = input.write.bind(input);
    input.write = ((frame: Buffer) => {
      expect(frame.subarray(16).toString()).toBe(HELPER_SCRIPT);
      input.write = write;
      return write(Buffer.from(String(Buffer.byteLength(script)).padStart(16, "0") + script));
    }) as typeof input.write;
    return child;
  }) as typeof spawn });
};

const probeOf = (p: { pid: number; created: number }, profile: NativeProfile, helper = makeHelper()) =>
  probeWorkbench({
    port: 1,
    ownership: async () => ({ state: "owned", pid: p.pid, proc: { pid: p.pid, ppid: 1, cmd: "", created: p.created }, why: "", exeSha256: profile.sha256, exeVersion: profile.version }),
    battleye: () => undefined,
    helper,
    profiles: { profiles: new Map([[profile.sha256, profile]]), bad: [] },
  });

const SUCCESS = /^matched 1\.2\.3\.4 \(sha256 [0-9A-F]{8}\.\.\.\), attached read-only, marker at RVA 0x[0-9A-F]+: expected value read$/;

beforeAll(() => {
  if (!win) return;
  mkdirSync(join(root, "bin"), { recursive: true });
  low = join(root, "bin", `${PREFIX}low.exe`);
  high = join(root, "bin", `${PREFIX}high.exe`);
  other = join(root, "bin", `${PREFIX}other.exe`);
  newer = join(root, "bin", `${PREFIX}newer.exe`);
  build([{ out: low, marker: "low" }, { out: high, marker: "high", high: true }, { out: other, marker: "other" }, { out: newer, marker: "newer", version: "5.6.7.8" }]);
}, 60_000);

afterAll(async () => {
  writeFileSync(stopAll, "");
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill();
  await pause(1000);
  for (const j of junctions) if (existsSync(j)) rmdirSync(j);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, 30_000);

describe.skipIf(!win)("the probe on real processes", () => {
  it("reads the value of an image below 4 GiB (I1)", async () => {
    expect(await probeOf(await run(low), profileOf(low))).toEqual({ ok: true, text: expect.stringMatching(SUCCESS) });
  }, 60_000);

  it("matches one profile at two bases above 4 GiB (I1b)", async () => {
    const copy = join(root, "bin", `${PREFIX}high2.exe`);
    writeFileSync(copy, readFileSync(high));
    const [a, b] = [await run(high), await run(copy)];
    expect([sha(copy) === sha(high), a.base !== b.base, a.base > 2n ** 32n, b.base > 2n ** 32n]).toEqual([true, true, true, true]);
    const profile = profileOf(high);
    const helper = makeHelper();
    for (const p of [a, b]) {
      expect(await probeOf(p, profile, helper)).toEqual({ ok: true, text: expect.stringMatching(SUCCESS) });
    }
  }, 60_000);

  it("opens the process with query, read and synchronize rights and no other (access mask)", async () => {
    expect(HELPER_SCRIPT.slice(HELPER_SCRIPT.indexOf("public static class EmcpProbe")).split("'@")[0].match(/OpenProcess\(uint|OpenProcess\(access/g)).toHaveLength(2);
    const log = join(root, `mask-${seq++}`);
    const script = swap(
      HELPER_SCRIPT,
      `[DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);`,
      `[DllImport("kernel32.dll", EntryPoint = "OpenProcess", SetLastError = true)] static extern IntPtr RealOpen(uint access, bool inherit, int pid);
static IntPtr OpenProcess(uint access, bool inherit, int pid) { System.IO.File.AppendAllText(@"${log}", access.ToString() + ";"); return RealOpen(access, inherit, pid); }`
    );
    const p = await run(low);
    expect((await probeOf(p, profileOf(low), makeHelper(script))).ok).toBe(true);
    expect(readFileSync(log, "utf-8")).toBe(`${0x0400 | 0x0010 | 0x00100000};`);
  }, 60_000);

  it("refuses another header in memory (I3) and other bytes (I11)", async () => {
    const p = await run(low);
    const profile = profileOf(low);
    const helper = makeHelper();
    for (const wrong of [{ timeDateStamp: profile.timeDateStamp + 1 }, { sizeOfImage: profile.sizeOfImage + 4096 }]) {
      expect(await probeOf(p, { ...profile, ...wrong }, helper)).toEqual({ ok: false, text: "refused: profile mismatch (TimeDateStamp or SizeOfImage in memory differs)" });
    }
    const bytes = { ...profile, values: [{ ...profile.values[0], expect: "v4.0.30318" }] };
    expect(await probeOf(p, bytes, helper)).toEqual({ ok: false, text: "attached, value mismatch at marker" });
  }, 60_000);

  it("refuses a 32-bit helper and a WOW64 target (I8)", async () => {
    const wow = join(process.env.SystemRoot!, "SysWOW64");
    const p = await run(low);
    const helper32 = makeHelper(HELPER_SCRIPT, { spawn: ((_c: string, args: string[], o: object) => spawn(join(wow, "WindowsPowerShell", "v1.0", "powershell.exe"), args, o)) as typeof spawn });
    expect(await probeOf(p, profileOf(low), helper32)).toEqual({ ok: false, text: "refused: unsupported architecture (the helper is not a 64-bit process)" });
    const child = spawn(join(wow, "PING.EXE"), ["-n", "30", "127.0.0.1"], { windowsHide: true, stdio: "ignore" });
    children.add(child);
    await pause(500);
    const target = { pid: child.pid!, created: processInfo(child.pid!)!.created };
    expect(await probeOf(target, profileOf(low))).toEqual({ ok: false, text: "refused: unsupported architecture (the target is not a native AMD64 process)" });
    child.kill();
  }, 60_000);

  it("refuses a PID whose process has another start time (I9)", async () => {
    const p = await run(low);
    expect(await probeOf({ pid: p.pid, created: p.created + 1 }, profileOf(low))).toEqual({ ok: false, text: "refused: process changed during the probe" });
  }, 60_000);

  const readImport = `[DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, [Out] byte[] buffer, IntPtr size, out IntPtr read);`;
  const realRead = `[DllImport("kernel32.dll", EntryPoint = "ReadProcessMemory", SetLastError = true)] static extern bool RealRead(IntPtr process, IntPtr address, [Out] byte[] buffer, IntPtr size, out IntPtr read);`;
  const readAs = (body: string) =>
    swap(HELPER_SCRIPT, readImport, `${realRead}
static bool ReadProcessMemory(IntPtr process, IntPtr address, [Out] byte[] buffer, IntPtr size, out IntPtr read) { ${body} }`);

  it("refuses a process that exits with code 259 after it was opened (I9, 4c)", async () => {
    const p = await run(low);
    const stop = `${low}.${p.pid}.exit`;
    const script = swap(HELPER_SCRIPT, "Same(process, created);\nushort", `System.IO.File.WriteAllText(@"${stop}", "259"); System.Threading.Thread.Sleep(1500);\nSame(process, created);\nushort`);
    expect(await probeOf(p, profileOf(low), makeHelper(script))).toEqual({ ok: false, text: "refused: process changed during the probe" });
    expect(await p.exited).toBe(259);
  }, 60_000);

  it("gives no value from a process that ended after the read, before the second check (I9, 4e)", async () => {
    const p = await run(low);
    const profile = profileOf(low);
    const stop = `${low}.${p.pid}.exit`;
    const script = readAs(
      `bool ok = RealRead(process, address, buffer, size, out read); if (size.ToInt64() == ${profile.values[0].expect.length}) { System.IO.File.WriteAllText(@"${stop}", "0"); System.Threading.Thread.Sleep(1500); } return ok;`
    );
    expect(await probeOf(p, profile, makeHelper(script))).toEqual({ ok: false, text: "refused: process changed during the probe" });
  }, 60_000);

  it.each([
    ["past SizeOfHeaders", 1024],
    ["across the end of SizeOfHeaders", 512 - 80],
    ["past the header page", 8192],
  ])("reads the header page and nothing else when e_lfanew points %s (I3)", async (_name, at) => {
    const p = await run(low);
    const profile = profileOf(low);
    expect(readFileSync(low).readUInt32LE(readFileSync(low).readUInt32LE(0x3c) + 84)).toBe(512);
    const reads = join(root, `header-${seq++}`);
    const logged = (patch: string) =>
      readAs(`System.IO.File.AppendAllText(@"${reads}", size.ToInt64() + ";"); bool ok = RealRead(process, address, buffer, size, out read); ${patch} return ok;`);
    expect((await probeOf(p, profile, makeHelper(logged("")))).ok).toBe(true);
    expect(readFileSync(reads, "utf-8")).toBe(`4096;${profile.values[0].expect.length};`);
    rmSync(reads);
    const copy = at + 88 <= 4096 ? `System.Array.Copy(buffer, BitConverter.ToInt32(buffer, 0x3C), buffer, ${at}, 88);` : "";
    const moved = `if (size.ToInt64() == 4096) { ${copy} BitConverter.GetBytes(${at}).CopyTo(buffer, 0x3C); }`;
    expect(await probeOf(p, profile, makeHelper(logged(moved)))).toEqual({ ok: false, text: "refused: profile mismatch (no PE header inside the header page)" });
    expect(readFileSync(reads, "utf-8")).toBe("4096;");
  }, 60_000);

  it("names the Windows error or the short read, and does not retry (I10)", async () => {
    const p = await run(low);
    const profile = profileOf(low);
    const denied = swap(
      HELPER_SCRIPT,
      `[DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);`,
      `[DllImport("kernel32.dll", EntryPoint = "SetLastError", SetLastError = true)] static extern void Fail(uint code);
static IntPtr OpenProcess(uint access, bool inherit, int pid) { Fail(5); return IntPtr.Zero; }`
    );
    expect(await probeOf(p, profile, makeHelper(denied))).toEqual({ ok: false, text: "refused: OpenProcess failed (Windows error 5)" });
    const base = swap(HELPER_SCRIPT, "EnumProcessModulesEx(process, modules", "EnumProcessModulesEx(IntPtr.Zero, modules");
    expect(await probeOf(p, profile, makeHelper(base))).toEqual({ ok: false, text: "refused: EnumProcessModulesEx failed (Windows error 6)" });
    const unmapped = swap(HELPER_SCRIPT, "value = Bytes(process, image + rva, length);", "value = Bytes(process, 4096, length);");
    expect(await probeOf(p, profile, makeHelper(unmapped))).toEqual({ ok: false, text: "refused: ReadProcessMemory failed (Windows error 299)" });
    const calls = join(root, `reads-${seq++}`);
    const short = readAs(
      `if (size.ToInt64() != ${profile.values[0].expect.length}) return RealRead(process, address, buffer, size, out read); System.IO.File.AppendAllText(@"${calls}", "x"); return RealRead(process, address, buffer, new IntPtr(size.ToInt64() - 3), out read);`
    );
    expect(await probeOf(p, profile, makeHelper(short))).toEqual({ ok: false, text: "refused: short read 7 of 10 bytes" });
    expect(readFileSync(calls, "utf-8")).toBe("x");
  }, 60_000);

  it("times out once, never replays, serves the queued request on a new helper and drops a stale reply (I12)", async () => {
    const p = await run(low);
    const profile = profileOf(low);
    const calls = join(root, `slow-${seq++}`);
    const script = swap(HELPER_SCRIPT, "function MemProbe($a) {\n", `function MemProbe($a) {\nif ($a.rva -eq 999) { [IO.File]::AppendAllText('${calls}', 'x'); Start-Sleep 30 }\n`);
    const children: ChildProcess[] = [];
    const helper = makeHelper(script, {
      spawn: ((c: string, args: string[], o: object) => {
        const child = spawn(c, args, o);
        children.push(child);
        if (children.length === 2) {
          const write = child.stdin!.write.bind(child.stdin!);
          child.stdin!.write = ((line: string) => {
            if (typeof line === "string") child.stdout!.emit("data", Buffer.from(`${JSON.stringify({ id: 1, ok: true, result: { bytes: "00" } })}\n`));
            return write(line);
          }) as typeof child.stdin.write;
        }
        return child;
      }) as typeof spawn,
    });
    const slow = probeOf(p, { ...profile, values: [{ ...profile.values[0], rva: 999 }] }, helper);
    await pause(TIMEOUT_MS.memprobe - 1000);
    const queued = probeOf(p, profile, helper);
    expect(await slow).toEqual({ ok: false, text: "refused: timed out: the helper did not answer memprobe within 8 s" });
    expect(await queued).toEqual({ ok: true, text: expect.stringMatching(SUCCESS) });
    expect([readFileSync(calls, "utf-8"), children.length]).toEqual(["x", 2]);
  }, 60_000);
});

const configFor = (exe: string): Config =>
  ({ projectPath: join(root, "projects"), workbenchPath: join(root, "Tools"), crashLogsDir: join(root, "crash"), workbenchPort: 1, workbenchHost: "127.0.0.1", workbenchLaneExe: exe, workbenchLaneExes: [exe] }) as Config;

function addon(): string {
  const dir = join(root, "projects", `a${seq++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "a"\n GUID "${String(seq++).padStart(16, "1")}"\n}\n`);
  return join(dir, "addon.gproj");
}

function client(exe: string) {
  const c = new WorkbenchClient("127.0.0.1", 1, configFor(exe));
  c.freeMemory = () => 16 * 2 ** 30;
  c.steamRunning = async () => true;
  c.runs = async () => [];
  c.dialogProbe = async () => [];
  c.pingRun = () => fakePingRun(c);
  const state: { pid?: number; image?: string; spawns: number } = { spawns: 0 };
  c.ping = async () => state.pid !== undefined && isAlive(state.pid);
  c.startLock = async () => {
    const lock = await holdStart({ script: startScript });
    if (lock === "busy") return lock;
    return {
      ...lock,
      spawn: async (r) => {
        state.spawns++;
        const report = await lock.spawn(r);
        if (report.kind === "spawned") {
          state.pid = report.pid;
          state.image = report.image;
          scratchExes.set(report.pid, report.image ?? r.exe);
        }
        return report;
      },
    };
  };
  c.laneState = async (): Promise<LaneProcess> => {
    const { pid, image } = state;
    if (pid === undefined || !isAlive(pid)) return nobody;
    const record = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid));
    return image && record?.created !== undefined ? { answer: "owned", pid, exe: image, cmd: "", created: record.created } : nobody;
  };
  vi.spyOn(c as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockResolvedValue({});
  return { c, state };
}

const record = (pid: number) => readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid))!;
const ownershipOf = (pid: number): ProbeDeps["ownership"] => (port) =>
  workbenchOwnership(port, { platform: "win32", root: WORKBENCH_INSTANCES, listeners: async () => JSON.stringify([{ LocalPort: port, OwningProcess: pid }]), proc: processInfoAsync });
const probeLaunched = (pid: number, profile: NativeProfile) =>
  probeWorkbench({ port: 1, ownership: ownershipOf(pid), battleye: () => undefined, helper: makeHelper(), profiles: { profiles: new Map([[profile.sha256, profile]]), bad: [] } });

function laneCopy(of: string, name = "w.exe") {
  const dir = join(root, `lane${seq++}`);
  mkdirSync(dir);
  writeFileSync(join(dir, `${PREFIX}${name}`), readFileSync(of));
  return { dir, exe: join(dir, `${PREFIX}${name}`) };
}

describe.skipIf(!win)("launch evidence through the launch path (Route 0)", () => {
  it("holds the exe against writes and renames, and records the hash of what it started", async () => {
    const { exe } = laneCopy(low);
    const { c, state } = client(exe);
    const tried: string[] = [];
    c.launchEvidence = async (path) => {
      const hold = await holdLaunchEvidence(path);
      for (const [name, act] of [["write", () => writeFileSync(exe, "x")], ["rename", () => renameSync(exe, `${exe}.gone`)]] as const) {
        try {
          act();
        } catch (e) {
          tried.push(`${name} ${(e as NodeJS.ErrnoException).code}`);
        }
      }
      return hold;
    };
    expect(await c.ensureRunning(addon())).toMatchObject({ outcome: "launched" });
    expect(tried).toEqual(["write EBUSY", "rename EBUSY"]);
    expect((await markerOf(exe, state.pid!)).marker).toBe("low");
    expect(record(state.pid!)).toMatchObject({ exeSha256: sha(low), exeVersion: "1.2.3.4" });
    await vi.waitFor(() => (renameSync(exe, `${exe}.after`), renameSync(`${exe}.after`, exe)), { timeout: 10_000, interval: 100 });
    expect(await probeLaunched(state.pid!, profileOf(low))).toEqual({ ok: true, text: expect.stringMatching(SUCCESS) });
  }, 90_000);

  it("keeps the hold through forced finalization, before the start and before the file ID compare", async () => {
    const { exe } = laneCopy(low);
    const { c, state } = client(exe);
    const collected = join(root, `gc-${seq++}`);
    const gc = (at: string) => `[GC]::Collect(); [GC]::WaitForPendingFinalizers(); [GC]::Collect(); [IO.File]::AppendAllText('${collected}', '${at};')\n`;
    const script = swap(
      swap(EVIDENCE_HOLDER, "$held = [Text.Encoding]", `${gc("read")}$held = [Text.Encoding]`),
      "[Console]::Out.WriteLine($(if",
      `${gc("compare")}[Console]::Out.WriteLine($(if`
    );
    const tried: string[] = [];
    const attempt = (when: string) => {
      for (const [name, act] of [["write", () => writeFileSync(exe, "M", { flag: "r+" })], ["rename", () => (renameSync(exe, `${exe}.gone`), renameSync(`${exe}.gone`, exe))]] as const) {
        try {
          act();
          tried.push(`${when} ${name} done`);
        } catch (e) {
          tried.push(`${when} ${name} ${(e as NodeJS.ErrnoException).code}`);
        }
      }
    };
    c.launchEvidence = async (path) => {
      const hold = (await holdLaunchEvidence(path, script))!;
      attempt("before the start");
      return {
        close: hold.close,
        confirm: async (pid, created) => {
          const proof = await hold.confirm(pid, created);
          attempt("after the compare");
          return proof;
        },
      };
    };
    expect(await c.ensureRunning(addon())).toMatchObject({ outcome: "launched" });
    await markerOf(exe, state.pid!);
    expect(readFileSync(collected, "utf-8")).toBe("read;compare;");
    expect(tried).toEqual(["before the start write EBUSY", "before the start rename EBUSY", "after the compare write EBUSY", "after the compare rename EBUSY"]);
    expect(record(state.pid!)).toMatchObject({ exeSha256: sha(low), exeVersion: "1.2.3.4" });
  }, 90_000);

  it("disposes the held stream on confirmation timeout and launches once without evidence", async () => {
    const { exe } = laneCopy(low);
    const { c, state } = client(exe);
    const marker = join(root, `disposed-${seq++}`);
    const script = swap(
      swap(EVIDENCE_HOLDER, "[Console]::Out.WriteLine($(if", "[void][Console]::In.ReadLine()\n    [Console]::Out.WriteLine($(if"),
      "$stream.Dispose()", `$stream.Dispose(); if ($file.IsClosed) { [IO.File]::WriteAllText('${marker}', 'disposed') }`
    );
    c.launchEvidence = async (path) => {
      const hold = (await holdLaunchEvidence(path, script))!;
      return {
        close: hold.close,
        async confirm(pid, created) {
          const proof = await hold.confirm(pid, created);
          await vi.waitFor(() => expect(readFileSync(marker, "utf-8")).toBe("disposed"), { timeout: 5000 });
          return proof;
        },
      };
    };
    expect(await c.ensureRunning(addon())).toMatchObject({ outcome: "launched" });
    expect(state.spawns).toBe(1);
    expect(record(state.pid!).exeSha256).toBeUndefined();
    expect(record(state.pid!).exeVersion).toBeUndefined();
    expect(readFileSync(marker, "utf-8")).toBe("disposed");
  }, 90_000);

  it("hands over an exe of the bound's size and not one byte more", async () => {
    const { exe } = laneCopy(low);
    const size = readFileSync(exe).length;
    const limit = (max: number) => swap(EVIDENCE_HOLDER, `-gt ${MAX_EVIDENCE_EXE_BYTES})`, `-gt ${max})`);
    const hold = await holdLaunchEvidence(exe, limit(size));
    expect(hold).toBeDefined();
    hold!.close();
    expect(await holdLaunchEvidence(exe, limit(size - 1))).toBeUndefined();
    expect(MAX_EVIDENCE_EXE_BYTES > 68_519_480 && MAX_EVIDENCE_EXE_BYTES <= 256 * 1024 * 1024).toBe(true);
  }, 60_000);

  it("records the version of the file it held, not one of another exe", async () => {
    const versions: unknown[] = [];
    for (const of of [low, newer]) {
      const { exe } = laneCopy(of);
      const { c, state } = client(exe);
      expect(await c.ensureRunning(addon())).toMatchObject({ outcome: "launched" });
      await markerOf(exe, state.pid!);
      expect(record(state.pid!).exeSha256).toBe(sha(of));
      versions.push(record(state.pid!).exeVersion);
    }
    expect(versions).toEqual(["1.2.3.4", "5.6.7.8"]);
  }, 90_000);

  it("gives no evidence for a file whose bytes hold no version", async () => {
    const file = join(root, `plain-${seq++}.exe`);
    writeFileSync(file, "x");
    expect(await holdLaunchEvidence(file)).toBeUndefined();
    await vi.waitFor(() => renameSync(file, `${file}.after`), { timeout: 10_000, interval: 100 });
  }, 60_000);

  it.each([
    ["the post-spawn image query fails", swap(EVIDENCE_HOLDER, "OpenProcess(0x1000, false, pid)", "IntPtr.Zero")],
    ["the exe cannot be held", "exit 1"],
    ["the exe is over the transfer bound", swap(EVIDENCE_HOLDER, `-gt ${MAX_EVIDENCE_EXE_BYTES})`, "-gt 100)")],
  ])("starts once without evidence when %s: owned, closable, probe refused (I4b)", async (_name, script) => {
    const { dir, exe } = laneCopy(low);
    const { c, state } = client(exe);
    c.launchEvidence = (path) => holdLaunchEvidence(path, script);
    expect(await c.ensureRunning(addon())).toMatchObject({ outcome: "launched" });
    await markerOf(exe, state.pid!);
    expect([state.spawns, runsIn(dir).length]).toEqual([1, 1]);
    expect(record(state.pid!).exeSha256).toBeUndefined();
    expect((await ownershipOf(state.pid!)(1)).state).toBe("owned");
    expect(await probeLaunched(state.pid!, profileOf(low))).toEqual({ ok: false, text: "refused: no launch evidence: restart Workbench through the MCP" });
    let close!: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;
    registerWbLaunch({ registerTool: (n: string, _d: unknown, h: typeof close) => { if (n === "wb_close") close = h; } } as unknown as McpServer, configFor(exe), c);
    const reply = await close({ save: false, force: true });
    expect(reply.isError).not.toBe(true);
    expect(reply.content[0].text).toContain(`**Workbench closed.** PID ${state.pid}:`);
    expect(isAlive(state.pid!)).toBe(false);
  }, 90_000);

  function junctioned() {
    const a = laneCopy(low);
    const b = laneCopy(other);
    const link = join(root, `link${seq++}`);
    symlinkSync(a.dir, link, "junction");
    junctions.add(link);
    const retarget = () => {
      rmdirSync(link);
      symlinkSync(b.dir, link, "junction");
    };
    return { a, b, exe: join(link, `${PREFIX}w.exe`), retarget };
  }

  it("starts nothing when a parent junction is retargeted between hash and the last decision (I4c)", async () => {
    const j = junctioned();
    const { c, state } = client(j.exe);
    c.launchEvidence = async (path) => {
      const hold = await holdLaunchEvidence(path);
      j.retarget();
      return hold;
    };
    await expect(c.ensureRunning(addon())).rejects.toThrow("exe changed during the launch");
    expect([state.spawns, runsIn(j.a.dir), runsIn(j.b.dir)]).toEqual([0, [], []]);
  }, 90_000);

  it("records no hash when the file that starts is not the held one (I4c)", async () => {
    const j = junctioned();
    const { c, state } = client(j.exe);
    const real = c.startLock;
    c.startLock = async () => {
      const lock = await real();
      if (lock === "busy") return lock;
      return { ...lock, spawn: (r) => (j.retarget(), lock.spawn({ ...r, id: fileId(r.exe)! })) };
    };
    await c.ensureRunning(addon()).catch(() => undefined);
    expect((await markerOf(j.b.exe, state.pid!)).marker).toBe("other");
    expect([record(state.pid!).exeSha256, record(state.pid!).exeVersion]).toEqual([undefined, undefined]);
  }, 90_000);

  async function substituted(launched: string, put: string) {
    const { exe } = laneCopy(launched);
    const { c, state } = client(exe);
    expect(await c.ensureRunning(addon())).toMatchObject({ outcome: "launched" });
    await markerOf(exe, state.pid!);
    const before = sha(exe);
    await vi.waitFor(() => renameSync(exe, `${exe}.moved`), { timeout: 10_000, interval: 100 });
    writeFileSync(exe, readFileSync(put));
    expect([sha(exe), before === sha(put)]).toEqual([sha(put), false]);
    expect(await probeLaunched(state.pid!, profileOf(put))).toEqual({
      ok: false,
      text: `refused: unknown Workbench build (sha256 ${before}, version 1.2.3.4): no native profile`,
    });
  }

  it("refuses an unprofiled exe after the profiled one is put at its path (I4)", async () => {
    await substituted(other, low);
  }, 90_000);

  it("refuses a twin that differs only in initial writable data (I4)", async () => {
    const profiled = readFileSync(low);
    const { list } = sections(profiled);
    const rsrc = list.find((h) => profiled.toString("ascii", h, h + 5) === ".rsrc")!;
    profiled.writeUInt32LE((profiled.readUInt32LE(rsrc + 36) | 0x80000000) >>> 0, rsrc + 36);
    const twin = Buffer.from(profiled);
    const last = twin.readUInt32LE(rsrc + 20) + twin.readUInt32LE(rsrc + 16) - 1;
    expect(twin.readUInt32LE(rsrc + 16)).toBeGreaterThan(twin.readUInt32LE(rsrc + 8));
    twin[last] ^= 0xff;
    const [a, b] = [join(root, `writable-${seq++}.exe`), join(root, `twin-${seq++}.exe`)];
    writeFileSync(a, profiled);
    writeFileSync(b, twin);
    await substituted(b, a);
  }, 90_000);
});
