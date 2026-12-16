import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { openSync, closeSync, existsSync, readdirSync, statSync } from "node:fs";
import { constants, setPriority } from "node:os";
import { join } from "node:path";

const IS_WIN = process.platform === "win32";

export const DISABLE_CRASH_REPORTER = "-disableCrashReporter";

export const NO_THROW = "-noThrow";

export function limitProcess(pid: number, mask: number): boolean {
  if (!IS_WIN || !Number.isInteger(pid) || !Number.isInteger(mask) || mask < 1) return false;
  try {
    setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL);
    execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).ProcessorAffinity = ${mask}`], { windowsHide: true, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const isLiteralName = (name: string) => name !== "" && name === name.trim() && !name.startsWith("-") && !/[*?"\\/\p{Cc}]/u.test(name);

export function findPids(image: string, checked = false): number[] {
  if (!isLiteralName(image)) return [];
  try {
    if (IS_WIN) {
      const out = execFileSync("tasklist", ["/fo", "csv", "/nh", "/fi", `imagename eq ${image}`], {
        encoding: "utf-8",
        windowsHide: true,
      });
      if (checked) {
        const rows = out.trim().split(/\r?\n/);
        if (rows.length === 1 && /^INFO: No tasks are running which match the specified criteria\.$/i.test(rows[0])) return [];
        if (!rows.every((row) => /^"[^"]+","[1-9]\d*","[^"]*","[^"]*","[^"]*"$/.test(row))) {
          throw new Error("process list unreadable");
        }
      }
      return [...out.matchAll(/^"[^"]+","(\d+)"/gm)].map((m) => Number(m[1]));
    }
    const name = image.replace(/\.exe$/i, "");
    if (/[.^$*+?()[\]{}|\\]/.test(name)) return [];
    const out = execFileSync("pgrep", ["-x", "--", name], { encoding: "utf-8" });
    return out.split(/\s+/).filter(Boolean).map(Number);
  } catch (e) {
    if (checked) throw e;
    return [];
  }
}

export async function runningImages(images: readonly string[]): Promise<{ pid: number; image: string }[]> {
  if (!IS_WIN) return [];
  const known = new Set(images.filter(isLiteralName).map((name) => name.toLowerCase()));
  const filters = ["ArmaReforger*", ...[...known].filter((name) => !name.startsWith("armareforger"))];
  const lists = await Promise.all(filters.map((name) => new Promise<string>((done, fail) =>
    execFile("tasklist", ["/fo", "csv", "/nh", "/fi", `imagename eq ${name}`], { windowsHide: true, timeout: 5000 }, (err, out) => err ? fail(err) : done(String(out))))));
  return lists.flatMap((out) => [...out.matchAll(/^"([^"]+)","(\d+)"/gm)])
    .filter((m) => known.has(m[1].toLowerCase()))
    .map((m) => ({ pid: Number(m[2]), image: m[1] }));
}

export function imageOfPid(pid: number, timeoutMs: number): Promise<string | undefined> {
  return new Promise((done) =>
    execFile("tasklist", ["/fo", "csv", "/nh", "/fi", `PID eq ${Math.trunc(pid)}`], { windowsHide: true, timeout: timeoutMs }, (err, out) =>
      done(err ? undefined : String(out).match(/^"([^"]+)","\d+"/m)?.[1])
    )
  );
}

export function killPids(pids: number[], force = false, tree = false): void {
  for (const pid of pids) {
    try {
      if (IS_WIN) {
        execFileSync("taskkill", ["/PID", String(pid), ...(tree ? ["/T"] : []), ...(force ? ["/F"] : [])], { windowsHide: true, stdio: "ignore" });
      } else {
        process.kill(pid, force ? "SIGKILL" : "SIGTERM");
      }
    } catch {
    }
  }
}

export interface ProcInfo {
  pid: number;
  ppid: number;
  cmd: string;
  created: number;
  exe?: string;
}

export function parseProcJson(out: string): ProcInfo[] {
  const t = out.trim();
  if (!t) return [];
  const raw = JSON.parse(t);
  return (Array.isArray(raw) ? raw : [raw]).map((r) => ({
    pid: r.ProcessId,
    ppid: r.ParentProcessId,
    cmd: r.CommandLine ?? "",
    created: r.Created,
    ...(typeof r.ExecutablePath === "string" && r.ExecutablePath ? { exe: r.ExecutablePath } : {}),
  }));
}

function cimArgs(filter: string, image = false, utf8 = image): string[] {
  const ps =
    (utf8 ? "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" : "") +
    `Get-CimInstance Win32_Process -Filter "${filter.replace(/[`$"\u201C\u201D\u201E]/g, "`$&")}" | Select-Object ProcessId,ParentProcessId,CommandLine,${image ? "ExecutablePath," : ""}` +
    `@{n='Created';e={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress`;
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")];
}

function cimQuery(filter: string, image = false, utf8 = image): ProcInfo[] {
  if (!IS_WIN) return [];
  try {
    const out = execFileSync("powershell", cimArgs(filter, image, utf8), {
      encoding: "utf-8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseProcJson(out);
  } catch {
    return [];
  }
}

export const processInfo = (pid: number): ProcInfo | undefined => cimQuery(`ProcessId=${Math.trunc(pid)}`, true)[0];

export function launchProcessSnapshot(): Promise<ProcInfo[]> {
  const ps = `$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;
Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,@{n='Created';e={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress`;
  return new Promise((done, fail) =>
    execFile("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 2000 }, (err, out) => {
        if (err) return fail(new Error("the launch process list could not be read"));
        try { done(parseProcJson(out)); } catch { fail(new Error("the launch process list could not be read")); }
      }));
}

export function processInfoAsync(pid: number, image = false): Promise<ProcInfo | undefined> {
  if (!IS_WIN) return Promise.resolve(undefined);
  return new Promise((done) =>
    execFile("powershell", cimArgs(`ProcessId=${Math.trunc(pid)}`, image), { windowsHide: true, timeout: 10_000 }, (err, out) => {
      try {
        done(err ? undefined : parseProcJson(String(out))[0]);
      } catch {
        done(undefined);
      }
    })
  );
}

export const netstat = () =>
  new Promise<string>((done) => execFile("netstat", ["-ano", "-p", "TCP"], { windowsHide: true, timeout: 10_000 }, (err, out) => done(err ? "" : String(out))));

export const serverProcesses = () => cimQuery("Name='ArmaReforgerServerDiag.exe' OR Name='ArmaReforgerServer.exe'", false, true);
export const clientProcesses = () => cimQuery("Name='ArmaReforgerSteamDiag.exe' OR Name='ArmaReforgerSteam.exe'", false, true);
export const crashReporters = () => cimQuery("Name='CrashReporter.exe'");
export const workbenchCommandLines = (images: string[]) => {
  const names = images.filter(isLiteralName);
  if (!names.length) return [];
  return cimQuery(names.map((name) => `Name='${name.replace(/'/g, "\\'")}'`).join(" OR ")).map((p) => ({ pid: p.pid, gproj: argValue(p.cmd, "-gproj") ?? "" }));
};

export type RunPs = (script: string) => Promise<string>;

const runPs = (script: string, timeoutMs = 10_000) =>
  new Promise<string>((done, fail) => {
    if (!IS_WIN) return fail(new Error("only Windows can be checked"));
    execFile("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, timeout: timeoutMs }, (err, out) =>
      err ? fail(err) : done(String(out))
    );
  });

async function processRows(filter: string, run: RunPs): Promise<{ pid: number; created: number }[]> {
  const out = (
    await run(
      `$ErrorActionPreference='Stop';ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter "${filter.replace(/[`$"“”„]/g, "`$&")}" | ` +
        `Select-Object ProcessId,@{n='Created';e={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}})`
    )
  ).trim();
  if (!out.startsWith("[")) throw new Error("the process list could not be read");
  return (JSON.parse(out) as { ProcessId?: unknown; Created?: unknown }[]).map((r) => {
    if (!Number.isSafeInteger(r?.ProcessId) || !Number.isFinite(r.Created)) throw new Error("the process list has a bad row");
    return { pid: r.ProcessId as number, created: r.Created as number };
  });
}

export async function listProcesses(images: string[], run: RunPs = runPs): Promise<{ pid: number; created: number }[]> {
  const names = images.filter(isLiteralName);
  if (!names.length) throw new Error("no process image to look for");
  return processRows(names.map((name) => `Name='${name.replace(/'/g, "\\'")}'`).join(" OR "), run);
}

export async function steamInSession(run: RunPs = runPs): Promise<boolean> {
  const out = (await run(`$ErrorActionPreference='Stop';$s=(Get-Process -Id $PID).SessionId;@(Get-CimInstance Win32_Process -Filter "Name='steam.exe' AND SessionId=$s").Count`)).trim();
  if (!/^\d+$/.test(out)) throw new Error("the process list could not be read");
  return Number(out) > 0;
}

export async function gameImageRows(names: readonly string[], run: RunPs = runPs): Promise<ProcInfo[]> {
  if (!names.length || names.some((n) => !/^[A-Za-z][A-Za-z0-9]*\.exe$/.test(n))) throw new Error("invalid game image query");
  const filter = names.map((n) => `Name='${n}'`).join(" OR ");
  const out = await run(
    `[Console]::OutputEncoding=[Text.Encoding]::UTF8;$ErrorActionPreference='Stop';ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,ParentProcessId,CommandLine,ExecutablePath,` +
      `@{n='Created';e={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}})`
  );
  if (!out.trimStart().startsWith("[")) throw new Error("the game process list could not be read");
  return parseProcJson(out);
}

export type ProcessProbe = { state: "alive"; created: number } | { state: "absent" } | { state: "error" };

export type ProcessIdentity = { pid: number; created: number; exe: string };
export type IdentityRead = { state: "present"; identity: ProcessIdentity } | { state: "absent" | "unknown" };

export const validCreation = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
export const fullImage = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[a-z]:[\\/]|\\\\)/i.test(value) && !value.includes("\0");

export const WIN_PROCESS_QUERY = String.raw`
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, System.Text.StringBuilder path, ref uint length);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);`;

const IDENTITY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class EmcpIdentity {
  ${WIN_PROCESS_QUERY}
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  public static object Read(uint pid) {
    IntPtr p = OpenProcess(0x101000, false, unchecked((int)pid));
    if (p == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87 ? "" : null;
    try {
      uint state = WaitForSingleObject(p, 0);
      if (state == 0) return "";
      if (state != 258) return null;
      long creation, exit, kernel, user;
      if (!GetProcessTimes(p, out creation, out exit, out kernel, out user)) return null;
      var path = new System.Text.StringBuilder(32768);
      uint length = 32768;
      if (!QueryFullProcessImageNameW(p, 0, path, ref length)) return null;
      state = WaitForSingleObject(p, 0);
      if (state == 0) return "";
      if (state != 258) return null;
      return new { ProcessId = pid, NativeCreated = (creation - 116444736000000000L) / 10000, ExecutablePath = path.ToString() };
    } finally { CloseHandle(p); }
  }
}
'@
$row = [EmcpIdentity]::Read($target)
if ($row -is [string]) { '[]' } elseif ($null -eq $row) { 'null' } else { ConvertTo-Json -Compress -InputObject @($row) }`;

export async function readProcessIdentity(pid: number, run: RunPs = runPs): Promise<IdentityRead> {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0xffff_ffff) return { state: "unknown" };
  try {
    const out = await run(`$target = ${pid}\n${IDENTITY_SCRIPT}`);
    const rows = JSON.parse(out);
    if (!Array.isArray(rows)) return { state: "unknown" };
    if (rows.length === 0) return { state: "absent" };
    const row = rows[0];
    if (rows.length !== 1 || row?.ProcessId !== pid || !validCreation(row.NativeCreated) || !fullImage(row.ExecutablePath)) return { state: "unknown" };
    return { state: "present", identity: { pid, created: row.NativeCreated, exe: row.ExecutablePath } };
  } catch {
    return { state: "unknown" };
  }
}

const imageKey = (path: string): string => path.replace(/\\/g, "/").replace(/[A-Z]/g, (c) => c.toLowerCase());
export const sameProcessImage = (a: string, b: string): boolean => imageKey(a) === imageKey(b);

export function processVerdict(expected: ProcessIdentity, read: IdentityRead): "live" | "absent" | "replaced" | "unknown" | "image-mismatch" {
  if (read.state !== "present") return read.state;
  const { identity } = read;
  if (identity.pid !== expected.pid) return "unknown";
  if (identity.created !== expected.created) return "replaced";
  return sameProcessImage(identity.exe, expected.exe) ? "live" : "image-mismatch";
}

export async function probeProcess(pid: number, run: RunPs = runPs): Promise<ProcessProbe> {
  try {
    const row = (await processRows(`ProcessId=${Math.trunc(pid)}`, run)).find((r) => r.pid === pid);
    return row ? { state: "alive", created: row.created } : { state: "absent" };
  } catch {
    return { state: "error" };
  }
}

export interface ProcessRecord {
  pid: number;
  ppid: number;
  name: string;
  created: string;
}

export async function processRecord(pid: number, timeoutMs: number, run: RunPs = (s) => runPs(s, timeoutMs)): Promise<ProcessRecord | undefined> {
  try {
    const r = JSON.parse(
      await run(
        `Get-CimInstance Win32_Process -Filter "ProcessId=${Math.trunc(pid)}" | Select-Object ProcessId,ParentProcessId,` +
          `@{n='Name';e={$_.Name -creplace '[^\\x20-\\x7e]','?'}},@{n='Created';e={$_.CreationDate.ToUniversalTime().Ticks.ToString()}} | ConvertTo-Json -Compress`
      )
    );
    return { pid: r.ProcessId, ppid: r.ParentProcessId, name: r.Name, created: r.Created };
  } catch {
    return undefined;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const WRITE_PATH_FLAGS = /^-(profile|logsdir|addondownloaddir|addontempdir|savedir|cfg|backendlocalstorage|createdb|scriptauthorizeall|diagmenu|packaddon\w*|publishaddon\w*)$/i;

export function refusedArg(args: string[], own?: RegExp): string | undefined {
  return args.find((a) => {
    const m = a.replace(/[\u00AD\u034F\u180E\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFE0F\uFEFF]/g, "").trim().match(/^['"\u2018\u2019]*[-/\\+\u2010-\u2015\u2212\u2E3A\u2E3B\uFE58\uFE63\uFF0D]+([^=:,\s'"\u2019]*)/);
    const flag = m ? `-${m[1]}` : "";
    return WRITE_PATH_FLAGS.test(flag) || !!own?.test(flag) || /["\r\n]/.test(a);
  });
}

export function argValue(cmd: string, flag: string): string | undefined {
  const m = cmd.match(new RegExp(`(?:^|\\s)${flag}\\s+(?:"([^"]*)"|(\\S+))`, "i"));
  return m ? (m[1] ?? m[2]) : undefined;
}

export interface SpawnIdentity {
  created?: number;
}

const held = new Map<number, { child: ChildProcess; created?: number }>();
const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

export function isHeld(pid: number, created?: number): boolean {
  const h = held.get(pid);
  return !!h && running(h.child) && (created === undefined || h.created === created);
}

export function signalHeld(pid: number, created: number, force: boolean): boolean {
  if (!Number.isFinite(created) || !isHeld(pid, created)) return false;
  const child = held.get(pid)!.child;
  if (force) return child.kill("SIGKILL");
  if (!IS_WIN) return child.kill("SIGTERM");
  try {
    execFileSync("taskkill", ["/PID", String(pid)], { windowsHide: true, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function spawnDetached(exe: string, args: string[], cwd: string, logFile?: string, identity?: SpawnIdentity, hide = false): number {
  const fd = logFile ? openSync(logFile, "a") : "ignore";
  const child = spawn(exe, args, {
    cwd,
    detached: true,
    windowsHide: hide,
    stdio: ["ignore", fd, fd],
  });
  child.on("error", () => {});
  child.unref();
  if (typeof fd === "number") closeSync(fd);
  if (!child.pid) throw new Error(`Failed to start ${exe}`);
  if (identity) {
    const info = processInfo(child.pid);
    if (info?.pid === child.pid && Number.isFinite(info.created)) identity.created = info.created;
  }
  const pid = child.pid;
  held.set(pid, { child, created: identity?.created });
  child.once("exit", () => held.get(pid)?.child === child && held.delete(pid));
  return pid;
}

export function newestDir(dir: string, since = 0): string | null {
  if (!existsSync(dir)) return null;
  let best: { path: string; t: number } | null = null;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = join(dir, e.name);
    const t = statSync(p).mtimeMs;
    if (t >= since && (!best || t > best.t)) best = { path: p, t };
  }
  return best?.path ?? null;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
