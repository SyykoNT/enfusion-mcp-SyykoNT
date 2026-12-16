import { execFileSync } from "node:child_process";
import { isIPv4 } from "node:net";
import { WORKBENCH_INSTANCES, connectionPid, workbenchIdentity, type ServedConnection } from "./instances.js";
import { WIN_PROCESS_QUERY, type ProcInfo } from "./process.js";
import { encoded, helper } from "./ps-helper.js";
import { START_DESKTOP } from "../watchdog/win-helper.js";

export { pidsOn, readListeners } from "./instances.js";
export { type ProcInfo } from "./process.js";

export async function processInfoAsync(pid: number): Promise<ProcInfo | undefined> {
  const row = (await readImageRows((r) => r.pid === Math.trunc(pid)).catch(() => []))[0];
  return row && { pid: row.pid, ppid: 0, cmd: row.cmd ?? "", created: row.created, ...(row.exe ? { exe: row.exe } : {}) };
}

export const launchRecord = (pid: number, proc: ProcInfo, profile?: string) => workbenchIdentity(pid, WORKBENCH_INSTANCES, proc, undefined, profile);

export interface ImageRow {
  pid: number;
  name: string;
  created: number;
  exe?: string;
  unread?: true;
  parent?: number;
  session?: number;
  sameProcess?: true;
  cmd?: string;
}

const QUERY_OPTS = { windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 } as const;

const ROWS_DEFINITIONS = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
using System;
using System.Collections;
using System.Runtime.InteropServices;
public static class EmcpName {
  ${WIN_PROCESS_QUERY}
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct PROCESSENTRY32W {
    public uint dwSize, cntUsage, th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID, cntThreads, th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32FirstW(IntPtr snapshot, ref PROCESSENTRY32W entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32NextW(IntPtr snapshot, ref PROCESSENTRY32W entry);
  public static string Query(int pid) {
    IntPtr process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87 ? "" : null;
    try {
      System.Text.StringBuilder path = new System.Text.StringBuilder(32768);
      uint length = 32768;
      if (QueryFullProcessImageNameW(process, 0, path, ref length)) return path.ToString();
      uint code;
      if (!GetExitCodeProcess(process, out code)) return "?";
      if (code != 259) return "";
      long creation, exit, kernel, user;
      if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)) return "?";
      return "?" + ((creation - 116444736000000000L) / 10000);
    } finally { CloseHandle(process); }
  }
  public static Hashtable Names() {
    IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) throw new Exception("no process snapshot");
    try {
      Hashtable names = new Hashtable();
      PROCESSENTRY32W entry = new PROCESSENTRY32W();
      entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
      for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry)) names[(int)entry.th32ProcessID] = entry.szExeFile;
      if (Marshal.GetLastWin32Error() != 18) throw new Exception("the process snapshot was cut short");
      return names;
    } finally { CloseHandle(snapshot); }
  }
}
'@
function rows($only) {
  $names = $null
  $all = foreach ($p in Get-CimInstance Win32_Process) {
  if ($only -and $only -notcontains [int]$p.ProcessId) { continue }
  $exe = [EmcpName]::Query([int]$p.ProcessId)
  if ($exe -ceq '') { continue }
  $name = $p.Name
  $unread = $null -ne $exe -and $exe.StartsWith('?')
  if ($unread) { $marker = $exe; $exe = $null }
  elseif ($null -eq $exe) {
    if ($null -eq $names) { $names = [EmcpName]::Names() }
    $name = $names[[int]$p.ProcessId]
    if ($null -eq $name) { continue }
  }
  $row = @{ ProcessId = $p.ProcessId; SessionId = $p.SessionId; Name = $name; Unread = $unread; ExecutablePath = $exe; CommandLine = $p.CommandLine; Created = if (!$unread -or $null -ne $p.CreationDate) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } }
  if ($unread) {
    $row.ParentProcessId = $p.ParentProcessId
    $row.SameProcess = $null -ne $row.Created -and $marker -ceq "?$($row.Created)"
  }
  [pscustomobject]$row
}
  ConvertTo-Json -Compress -InputObject @($all)
}
`;
const READ_REQUEST = "function request($line) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json }";

export const ROWS_SCRIPT = `${ROWS_DEFINITIONS}rows`;
const ROWS_READER = `${ROWS_DEFINITIONS}${READ_REQUEST}
while ($null -ne ($line = [Console]::In.ReadLine())) { rows (request $line).only }`;
const READER_IDLE_MS = 5_000;

export function parseRows(out: string): ImageRow[] {
  const text = out.trim();
  if (!text.startsWith("[")) throw new Error("the process list could not be read");
  return (JSON.parse(text) as Record<string, unknown>[]).map((r) => {
    if (!Number.isSafeInteger(r?.ProcessId)) throw new Error("the process list has a bad row");
    return {
      pid: r.ProcessId as number,
      name: String(r.Name ?? ""),
      created: Number.isFinite(r.Created) ? (r.Created as number) : NaN,
      ...(r.ExecutablePath ? { exe: String(r.ExecutablePath) } : {}),
      ...(Number.isSafeInteger(r.SessionId) && (r.SessionId as number) >= 0 ? { session: r.SessionId as number } : {}),
      ...(r.Unread ? { unread: true as const,
        ...(Number.isSafeInteger(r.ParentProcessId) && (r.ParentProcessId as number) >= 0 ? { parent: r.ParentProcessId as number } : {}),
        ...(r.Unread === true && r.SameProcess === true && Number.isSafeInteger(r.Created) ? { sameProcess: true as const } : {}),
      } : {}),
      ...(r.CommandLine ? { cmd: String(r.CommandLine) } : {}),
    };
  });
}

type ImageFilter = (row: ImageRow, index: number, rows: ImageRow[]) => boolean;
export const readImageRowsSync = (keep: ImageFilter): ImageRow[] =>
  parseRows(String(execFileSync("powershell", encoded(ROWS_SCRIPT), { ...QUERY_OPTS, stdio: ["ignore", "pipe", "ignore"] }))).filter(keep);

let reader: ReturnType<typeof helper> | undefined;
let readerIdle: ReturnType<typeof setTimeout> | undefined;
let lastRead: Promise<unknown> = Promise.resolve();

function rowsLine(only?: number[]): Promise<string> {
  const result = lastRead.then(async () => {
    clearTimeout(readerIdle);
    const h = reader?.alive() ? reader : (reader = helper(ROWS_READER));
    const line = (await h.send({ only })) ? await h.next(Date.now() + QUERY_OPTS.timeout) : undefined;
    if (line === undefined) {
      h.kill();
      reader = undefined;
      throw new Error("the process list could not be read");
    }
    readerIdle = setTimeout(() => {
      h.close();
      reader = undefined;
    }, READER_IDLE_MS);
    readerIdle.unref();
    return line;
  });
  lastRead = result.catch(() => {});
  return result;
}

export const readImageRows = (keep: ImageFilter, only?: number[]): Promise<ImageRow[]> => rowsLine(only).then((out) => parseRows(out).filter(keep));

const NATIVE = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class Emcp {
  [StructLayout(LayoutKind.Sequential)] public struct INFO { public uint attrs, c1, c2, a1, a2, w1, w2, volume, sizeHigh, sizeLow, links, indexHigh, indexLow; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetFileInformationByHandle(SafeFileHandle file, out INFO info);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
  public static int LastError() { return Marshal.GetLastWin32Error(); }
}
'@
`;

const CREATE = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class EmcpStart {
  [StructLayout(LayoutKind.Sequential)] public struct STARTUPINFO { public int cb; public IntPtr reserved, desktop, title; public int x, y, xSize, ySize, xChars, yChars, fill, flags; public short show, reserved2; public IntPtr reserved3, input, output, error; }
  [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref STARTUPINFO startup, out PROCESS_INFORMATION process);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint length, uint flags);
}
'@
`;

export const START_HOLDER = String.raw`
$ErrorActionPreference = 'Stop'
${READ_REQUEST}
$mutex = New-Object System.Threading.Mutex($false, 'Global\EnfusionMcpWorkbenchStart')
try { $got = $mutex.WaitOne(60000) } catch [System.Threading.AbandonedMutexException] { $got = $true }
if (-not $got) { [Console]::Out.WriteLine('busy'); exit 0 }
[Console]::Out.WriteLine('held')
$line = [Console]::In.ReadLine()
if ($line) {
  [Console]::Out.WriteLine('received')
  #before-start
  try {
    $r = request $line
    function quote([string]$a) {
      if ($a -ne '' -and $a -notmatch '[ \t"]') { return $a }
      return '"' + (($a -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
    }
    $env:SteamAppId = '1874910'
    $env:SteamGameId = '1874910'
    $env:ENFUSION_WORKBENCH_GRANT = $null
    ${NATIVE}
    ${CREATE}
    $file = [Emcp]::CreateFileW($r.exe, [uint32]2147483648, 1, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero)
    if ($file.IsInvalid) { throw "the exe could not be opened (Windows error $([Emcp]::LastError()))" }
    $i = New-Object Emcp+INFO
    if (-not [Emcp]::GetFileInformationByHandle($file, [ref]$i)) { throw 'the exe could not be read' }
    $id = "{0}:{1}" -f $i.volume, (([uint64]$i.indexHigh -shl 32) -bor [uint64]$i.indexLow)
    if ($id -ne $r.id) { throw 'the file at the exe path is not the one that was checked' }
    $image = New-Object System.Text.StringBuilder 32768
    $n = [EmcpStart]::GetFinalPathNameByHandleW($file, $image, 32768, 0)
    if ($n -eq 0 -or $n -ge 32768 -or -not $image.ToString().StartsWith('\\?\') -or $image.ToString().Substring(5, 2) -ne ':\') { throw 'the path of the checked exe could not be read' }
    $words = (@($r.exe) + @($r.args) | ForEach-Object { quote $_ }) -join ' '
    $si = New-Object EmcpStart+STARTUPINFO
    $si.cb = [System.Runtime.InteropServices.Marshal]::SizeOf($si)
    $pi = New-Object EmcpStart+PROCESS_INFORMATION
    if ($r.hidden) {
      ${START_DESKTOP}
    }
    if (-not [EmcpStart]::CreateProcessW($image.ToString().Substring(4), (New-Object System.Text.StringBuilder $words), [IntPtr]::Zero, [IntPtr]::Zero, $false, 0, [IntPtr]::Zero, $r.cwd, [ref]$si, [ref]$pi)) {
      throw "the process could not be created (Windows error $([Emcp]::LastError()))"
    }
  } catch {
    [Console]::Out.WriteLine('failed ' + ($_.Exception.Message -replace '\s+', ' '))
    $mutex.ReleaseMutex()
    exit 0
  }
  #after-start
  $created = '-'
  $c = [long]0; $e = [long]0; $k = [long]0; $u = [long]0
  if ([Emcp]::GetProcessTimes($pi.process, [ref]$c, [ref]$e, [ref]$k, [ref]$u)) {
    $rest = [long]0
    $created = [Math]::DivRem([long]($c - 116444736000000000), [long]10000, [ref]$rest)
  }
  $ran = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($image.ToString().Substring(4)))
  if ($r.hidden) {
    [Console]::Out.WriteLine("checking $($pi.pid) $created $deskName")
    try {
      $clock = [Diagnostics.Stopwatch]::StartNew()
      while (-not [EmcpDesktop]::Matches($deskHandle, $pi.pid)) {
        if ($clock.ElapsedMilliseconds -gt 30000 -or [Emcp]::WaitForSingleObject($pi.process, 100) -ne 258) { throw 'desktop not verified' }
      }
      if ($created -eq '-' -or [Emcp]::WaitForSingleObject($pi.process, 0) -ne 258) { throw 'process not verified' }
    } catch {
      $status = 'unresolved'
      try {
        [void][Emcp]::TerminateProcess($pi.process, 1)
        if ([Emcp]::WaitForSingleObject($pi.process, 5000) -eq 0) { $status = 'ended' }
      } finally { [Console]::Out.WriteLine("$status $($pi.pid) $created") }
      exit 0
    }
    $ran += " $deskName"
  }
  [Console]::Out.WriteLine("spawned $($pi.pid) $created $ran")
}
$mutex.ReleaseMutex()
`;

export interface StartRequest {
  exe: string;
  id: string;
  args: string[];
  cwd: string;
  hidden?: true;
}

export type SpawnReport =
  | { kind: "spawned"; pid: number; created?: number; image?: string; desktop?: string }
  | { kind: "desktop-error"; ended: boolean; pid: number; created?: number }
  | { kind: "failed"; why: string }
  | { kind: "unknown" };

export interface StartHolder {
  alive(): boolean;
  spawn(request: StartRequest, checking?: (run: { pid: number; created: number; desktop: string }) => Promise<never> | undefined): Promise<SpawnReport>;
  close(): void;
}

const REPORT_TIMEOUT_MS = 60_000;

export async function startHolder(o: { waitMs?: number; script?: string } = {}): Promise<StartHolder | "busy"> {
  const h = helper(o.script ?? START_HOLDER);
  const first = await h.next(Date.now() + (o.waitMs ?? 30_000));
  if (first !== "held") {
    h.kill();
    if (first === "busy" || (first === undefined && !h.ended())) return "busy";
    throw new Error("the start lock holder ended without taking the lock");
  }
  return {
    alive: h.alive,
    close: h.close,
    async spawn(request, onChecking) {
      if (!h.alive()) return { kind: "failed", why: "the start lock holder had ended" };
      if (!(await h.send(request))) return { kind: "failed", why: "the start lock holder ended before the request reached it" };
      const deadline = Date.now() + REPORT_TIMEOUT_MS;
      let report = await h.next(deadline);
      if (report === "received") report = await h.next(deadline);
      const checking = /^checking (\d+) (\d+|-)(?: (Emcp-[a-f0-9]{32}))?$/.exec(report ?? "");
      if (checking) {
        const failure = checking[2] !== "-" && checking[3] ? onChecking?.({ pid: Number(checking[1]), created: Number(checking[2]), desktop: checking[3] }) : undefined;
        try {
          report = failure ? await Promise.race([h.next(deadline), failure]) : await h.next(deadline);
        } finally {
          h.close();
        }
      }
      h.close();
      const spawned = /^spawned (\d+) (\d+|-)(?: ([A-Za-z0-9+/=]+))?(?: (Emcp-[a-f0-9]{32}))?$/.exec(report ?? "");
      if (spawned && (!request.hidden || spawned[4])) {
        const [, pid, created, image, desktop] = spawned;
        return { kind: "spawned", pid: Number(pid), ...(created === "-" ? {} : { created: Number(created) }), ...(image ? { image: Buffer.from(image, "base64").toString("utf-8") } : {}), ...(desktop && { desktop }) };
      }
      const stopped = /^(ended|unresolved) (\d+) (\d+|-)$/.exec(report ?? "");
      if (stopped) return { kind: "desktop-error", ended: stopped[1] === "ended", pid: Number(stopped[2]), created: stopped[3] === "-" ? undefined : Number(stopped[3]) };
      if (checking) return { kind: "desktop-error", ended: false, pid: Number(checking[1]), created: checking[2] === "-" ? undefined : Number(checking[2]) };
      if (report?.startsWith("failed ")) return { kind: "failed", why: report.slice(7) };
      if (!h.ended()) h.kill();
      return { kind: "unknown" };
    },
  };
}

export const RUN_HOLDER = String.raw`
$ErrorActionPreference = 'Stop'
${READ_REQUEST}
${NATIVE}
$r = request ([Console]::In.ReadLine())
$access = if ($r.close) { 0x101001 } else { 0x101000 }
$p = [Emcp]::OpenProcess($access, $false, [int]$r.pid)
if ($p -eq [IntPtr]::Zero) {
  if ([Emcp]::LastError() -eq 87) { [Console]::Out.WriteLine('gone') } else { [Console]::Out.WriteLine("err the process could not be opened (Windows error $([Emcp]::LastError()))") }
  exit 0
}
function state([uint32]$ms) {
  $w = [Emcp]::WaitForSingleObject($p, $ms)
  if ($w -eq 0) { return 'exited' }
  if ($w -eq 258) { return 'running' }
  return 'unknown'
}
try {
  if ((state 0) -eq 'exited') { [Console]::Out.WriteLine('gone'); exit 0 }
  $c = [long]0; $e = [long]0; $k = [long]0; $u = [long]0
  if (-not [Emcp]::GetProcessTimes($p, [ref]$c, [ref]$e, [ref]$k, [ref]$u)) { [Console]::Out.WriteLine('err the creation time could not be read'); exit 0 }
  $rest = [long]0
  $created = [Math]::DivRem([long]($c - 116444736000000000), [long]10000, [ref]$rest)
  if ($created -ne [long]$r.created) { [Console]::Out.WriteLine('other'); exit 0 }
  [Console]::Out.WriteLine('held')
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    try {
      $q = request $line
      if ($q.op -eq 'state') {
        [Console]::Out.WriteLine((state 0))
      } elseif ($r.close -and $q.op -eq 'kill') {
        if ((state 0) -eq 'exited') { [Console]::Out.WriteLine('gone'); continue }
        if ([Emcp]::TerminateProcess($p, 1)) { [Console]::Out.WriteLine("killed ok $(state 10000)") }
        else { $code = [Emcp]::LastError(); [Console]::Out.WriteLine("killed $code $(state 0)") }
      } else { throw 'unknown request' }
    } catch {
      [Console]::Out.WriteLine('err ' + ($_.Exception.Message -replace '\s+', ' '))
    }
  }
} finally { [void][Emcp]::CloseHandle($p) }
`;

export interface BoundRun {
  check(socket: ServedSocket): Promise<string | undefined>;
  release(): void;
}

export interface ServedSocket {
  localAddress?: string;
  localPort?: number;
  remoteAddress?: string;
  remotePort?: number;
}

export const CLOSE_SOCKET = String.raw`
$ErrorActionPreference = 'Stop'
${READ_REQUEST}
Add-Type -TypeDefinition @'
using System;
using System.Net.Sockets;
using System.Threading.Tasks;
public static class CloseSocket {
  public static string Approval(Socket s) {
    var line = Task.Run(() => Console.ReadLine());
    while (!line.IsCompleted) if (s.Poll(10000, SelectMode.SelectRead)) return null;
    return line.Result;
  }
}
'@
[Console]::Out.WriteLine('ready')
$q = request ([Console]::In.ReadLine())
$s = New-Object Net.Sockets.TcpClient ([Net.Sockets.AddressFamily]::InterNetwork)
try {
  $s.Connect([Net.IPAddress]::Loopback, [int]$q.port)
  $c = $s.Client
  [Console]::Out.WriteLine("connected $($c.LocalEndPoint.Address) $($c.LocalEndPoint.Port) $($c.RemoteEndPoint.Address) $($c.RemoteEndPoint.Port)")
  $line = [CloseSocket]::Approval($c)
  if (-not $line) { [Console]::Out.WriteLine('refused bytes or EOF arrived before the request was written'); return }
  $go = request $line
  $buf = [Convert]::FromBase64String($go.bytes)
  $stream = $s.GetStream()
  if ($c.Poll(0, [Net.Sockets.SelectMode]::SelectRead)) { [Console]::Out.WriteLine('refused bytes or EOF arrived before the request was written'); return }
  $stream.EndWrite($stream.BeginWrite($buf, 0, $buf.Length, $null, $null))
  [Console]::Out.WriteLine('sent')
  $c.Shutdown([Net.Sockets.SocketShutdown]::Send)
  $body = New-Object IO.MemoryStream
  $chunk = New-Object byte[] 8192
  while (($n = $stream.Read($chunk, 0, $chunk.Length)) -gt 0) {
    if ($body.Length + $n -gt $q.limit) { throw 'reply exceeded size limit' }
    $body.Write($chunk, 0, $n)
  }
  [Console]::Out.WriteLine('reply ' + [Convert]::ToBase64String($body.ToArray()))
} catch { [Console]::Out.WriteLine('error ' + ($_.Exception.Message -replace '\s+', ' ')) }
finally { $s.Close() }
`;

export type WireReply = { kind: "reply"; bytes: Buffer } | { kind: "refused" | "write-failed"; why: string } | { kind: "lost"; why: string; timeout?: true };
export async function closeSocket(port: number, bytes: Buffer, timeout: number, limit: number,
  verify: (s: ServedSocket) => Promise<string | undefined>, authorize: () => string | undefined, script = CLOSE_SOCKET,
  opts: { checkUntil?: number; onSent?: () => void } = {}): Promise<WireReply> {
  const h = helper(script);
  let step: "refused" | "write-failed" | "lost" = "refused";
  const failed = (line?: string): WireReply => {
    const why = line?.replace(/^(error|refused) /, "") ?? "the connection timed out or the socket helper ended";
    return { kind: step, why: step === "write-failed" ? `write attempted, delivery unknown (${why})` : why };
  };
  try {
    if (await h.next(Math.min(Date.now() + 15_000, opts.checkUntil ?? Infinity)) !== "ready") return failed("the socket helper did not start");
    const until = opts.checkUntil ?? Date.now() + timeout;
    if (!(await h.send({ port, limit }))) return failed();
    const first = await h.next(until);
    const pair = /^connected (127\.0\.0\.1) (\d+) (127\.0\.0\.1) (\d+)$/.exec(first ?? "");
    if (!pair || Number(pair[4]) !== port) return failed(first);
    const next = h.next(until);
    const check = await Promise.race([
      verify({ localAddress: pair[1], remoteAddress: pair[3], localPort: Number(pair[2]), remotePort: Number(pair[4]) }).then((why) => ({ why })),
      next.then((line) => ({ why: line ?? "socket check timed out" })),
    ]);
    const why = check.why ?? (opts.checkUntil !== undefined && Date.now() >= until ? "socket check timed out" : authorize());
    if (why !== undefined || Date.now() >= until) return failed(why);
    step = "write-failed";
    const queued = await h.send({ bytes: bytes.toString("base64") });
    const sent = await next;
    if (sent?.startsWith("refused ")) step = "refused";
    if (sent !== "sent") return failed(sent ?? (queued ? undefined : "the socket helper lost the request"));
    step = "lost";
    const answerUntil = opts.checkUntil === undefined ? until : Date.now() + timeout;
    opts.onSent?.();
    const answer = await h.next(answerUntil);
    if (opts.checkUntil !== undefined && answer === undefined && Date.now() >= answerUntil) {
      return { kind: "lost", why: `no reply within ${timeout}ms`, timeout: true };
    }
    if (answer?.startsWith("reply ")) return { kind: "reply", bytes: Buffer.from(answer.slice(6), "base64") };
    const lost = failed(answer);
    return lost.kind === "lost" && answer === undefined && Date.now() >= answerUntil ? { ...lost, timeout: true } : lost;
  } catch (e) {
    return failed(e instanceof Error ? e.message : String(e));
  } finally {
    h.kill();
  }
}

export async function boundRun(
  run: { pid: number; created: number },
  read?: (c: ServedConnection) => Promise<string>
): Promise<BoundRun | undefined> {
  const h = await holdCloseRun(run, RUN_HOLDER, false, read);
  return h.kind === "held" ? { check: h.holder.check, release: h.holder.close } : undefined;
}

export type RunState = "running" | "exited" | "unknown";

export type KillReport = { issued: false } | { issued: true; error?: string; state: RunState };

export interface RunHolder {
  state(): Promise<RunState>;
  check(socket: ServedSocket): Promise<string | undefined>;
  kill(): Promise<KillReport>;
  close(): void;
}

export type HeldRun = { kind: "held"; holder: RunHolder } | { kind: "gone" } | { kind: "other" } | { kind: "failed"; why: string };

export async function holdCloseRun(run: { pid: number; created: number }, script = RUN_HOLDER, close = true, read?: (c: ServedConnection) => Promise<string>): Promise<HeldRun> {
  const h = helper(script);
  const first = (await h.send({ ...run, close })) ? await h.next(Date.now() + 60_000) : undefined;
  if (first !== "held") {
    h.close();
    if (first === "gone" || first === "other") return { kind: first };
    return { kind: "failed", why: first?.replace(/^err /, "") ?? "the helper gave no answer" };
  }
  let last: Promise<unknown> = Promise.resolve();
  const ask = (request: object, ms: number): Promise<string | undefined> => {
    const answer = last.then(async () => {
      const line = h.alive() && (await h.send(request)) ? await h.next(Date.now() + ms) : undefined;
      if (line === undefined) h.kill();
      return line;
    });
    last = answer;
    return answer;
  };
  const seen = (word: string | undefined): RunState => (word === "running" || word === "exited" ? word : "unknown");
  return {
    kind: "held",
    holder: {
      state: async () => seen(await ask({ op: "state" }, 15_000)),
      async check(s) {
        const { localAddress, localPort, remoteAddress, remotePort } = s;
        if (!isIPv4(localAddress ?? "") || !isIPv4(remoteAddress ?? "")) return "the connection is not an IPv4 one";
        const served = await connectionPid({ address: remoteAddress!, port: remotePort!, peerAddress: localAddress!, peerPort: localPort! }, read);
        if (typeof served === "string") return served;
        if (served !== run.pid) return `PID ${served} serves this connection, not PID ${run.pid}`;
        return h.alive() ? undefined : "the handle on the process was lost";
      },
      async kill() {
        const line = await ask({ op: "kill" }, 30_000);
        if (line === "gone") return { issued: false };
        const done = /^killed (ok|\d+) (\w+)$/.exec(line ?? "");
        if (!done) return { issued: true, error: line?.replace(/^err /, "") ?? "the helper gave no answer", state: "unknown" };
        return { issued: true, ...(done[1] === "ok" ? {} : { error: `Windows error ${done[1]}` }), state: seen(done[2]) };
      },
      close: h.close,
    },
  };
}

export const END_HOLDER = String.raw`
$ErrorActionPreference = 'Stop'
${READ_REQUEST}
${NATIVE}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class EmcpImage {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder path, ref uint length);
}
'@
$r = request ([Console]::In.ReadLine())
$p = [Emcp]::OpenProcess(0x101001, $false, [int]$r.pid)
if ($p -eq [IntPtr]::Zero) {
  if ([Emcp]::LastError() -eq 87) { [Console]::Out.WriteLine('gone') } else { [Console]::Out.WriteLine("err it could not be opened (Windows error $([Emcp]::LastError()))") }
  exit 0
}
try {
  if ([Emcp]::WaitForSingleObject($p, 0) -eq 0) { [Console]::Out.WriteLine('gone'); exit 0 }
  $c = [long]0; $e = [long]0; $k = [long]0; $u = [long]0
  if (-not [Emcp]::GetProcessTimes($p, [ref]$c, [ref]$e, [ref]$k, [ref]$u)) { [Console]::Out.WriteLine('err its creation time could not be read'); exit 0 }
  $rest = [long]0
  $created = [Math]::DivRem([long]($c - 116444736000000000), [long]10000, [ref]$rest)
  $image = New-Object System.Text.StringBuilder 32768
  $length = [uint32]32768
  if (-not [EmcpImage]::QueryFullProcessImageNameW($p, 0, $image, [ref]$length)) { [Console]::Out.WriteLine('err its image path could not be read'); exit 0 }
  if ($created -ne [long]$r.created -or $image.ToString() -ne $r.exe) { [Console]::Out.WriteLine('other'); exit 0 }
  [Console]::Out.WriteLine('held')
  $go = [Console]::In.ReadLine()
  if (-not $go -or (request $go).end -ne $true) { exit 0 }
  if (-not [Emcp]::TerminateProcess($p, 1) -and [Emcp]::WaitForSingleObject($p, 0) -ne 0) { [Console]::Out.WriteLine("err terminate failed (Windows error $([Emcp]::LastError()))"); exit 0 }
  [Console]::Out.WriteLine('ended')
} finally { [void][Emcp]::CloseHandle($p) }
`;

export async function endProcess(run: { pid: number; created: number; exe: string }, timeoutMs: number, refuse?: () => string | undefined): Promise<string | undefined> {
  const h = helper(END_HOLDER);
  try {
    if (!(await h.send(run))) return "the helper did not take the request";
    const deadline = Date.now() + timeoutMs;
    let reply = await h.next(deadline);
    if (reply === "held") {
      const why = refuse?.();
      if (why !== undefined) return why;
      if (!(await h.send({ end: true }))) return "the helper did not take the request";
      reply = await h.next(deadline);
    }
    if (reply === "ended") return undefined;
    if (reply === "gone") return "it had already exited";
    if (reply === "other") return "the process with this PID is not the one that was observed";
    return reply?.replace(/^err /, "") ?? "the helper gave no answer in time";
  } finally {
    h.close();
  }
}
