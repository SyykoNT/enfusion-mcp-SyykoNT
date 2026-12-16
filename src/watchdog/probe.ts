import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isDialog, isUnreadWin, isUnsure, leakAssertButton, LEAK_TEXT, type DialogProbe, type WinInfo } from "./signals.js";
import { helper, psArgs } from "./win-helper.js";
import { isDialogWindow } from "../dialogs/model.js";
import { WORKBENCH_INSTANCES, pidInstanceFile, readInstance } from "../utils/instances.js";

export interface ProbeSample {
  t: number;
  alive: boolean;
  start?: number;
  ws?: number;
  cpu?: number;
  wins?: WinInfo[];
  crs?: { pid: number; ppid: number }[];
  crsUnread?: string;
  port?: number | null;
}

const WIN32 = `Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public class EmcpWatch {
  public delegate bool P(IntPtr h, IntPtr l);
  [DllImport("kernel32")] public static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
  [DllImport("kernel32")] static extern bool GetProcessTimes(IntPtr p,out long c,out long e,out long k,out long u);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr p,uint wait);
  public static long Born(IntPtr p){long c,e,k,u;return WaitForSingleObject(p,0)==258 && GetProcessTimes(p,out c,out e,out k,out u)?(c-116444736000000000L)/10000:-1;}
  [DllImport("user32.dll")] public static extern bool EnumWindows(P f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, P f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  public static string Text(IntPtr h) { var s = new StringBuilder(4096); GetWindowText(h, s, 4096); return s.ToString(); }
  public static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  public static List<IntPtr> Top(uint pid) { var r = new List<IntPtr>(); EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) r.Add(h); return true; }, IntPtr.Zero); return r; }
  public static List<IntPtr> Kids(IntPtr parent) { var r = new List<IntPtr>(); EnumChildWindows(parent, (h, l) => { r.Add(h); return true; }, IntPtr.Zero); return r; }
}
"@
function Kids($h) { @(foreach ($k in [EmcpWatch]::Kids($h)) { [ordered]@{ hwnd = $k.ToInt64(); cls = [EmcpWatch]::Cls($k); text = [EmcpWatch]::Text($k) } }) }
function Say($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 5)); [Console]::Out.Flush() }
function Own($h, $o) {
  $ow = [EmcpWatch]::GetWindow($h, 4)
  $o.enabled = [EmcpWatch]::IsWindowEnabled($h)
  $o.owner = $ow.ToInt64()
  $o.ownerEnabled = $null
  if ($ow -ne [IntPtr]::Zero) { [uint32]$op = 0; [void][EmcpWatch]::GetWindowThreadProcessId($ow, [ref]$op); if ($op -eq $WbPid) { $o.ownerEnabled = [EmcpWatch]::IsWindowEnabled($ow) } }
}
`;

export const PROBE_SCRIPT = `$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
${WIN32}
while ($true) {
  $p = Get-Process -Id $WbPid
  if (-not $p) { Say ([ordered]@{ t = [DateTimeOffset]::Now.ToUnixTimeMilliseconds(); alive = $false }); break }
  $wins = @(foreach ($h in [EmcpWatch]::Top([uint32]$WbPid)) {
    $o = [ordered]@{ hwnd = $h.ToInt64(); cls = [EmcpWatch]::Cls($h); text = [EmcpWatch]::Text($h); visible = $true; hung = [EmcpWatch]::IsHungAppWindow($h) }
    Own $h $o
    if ($o.cls -ceq '#32770') { $o.children = Kids $h }
    $o
  })
  $crs = @(Get-CimInstance Win32_Process -Filter "Name='CrashReporter.exe'" | ForEach-Object { [ordered]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId } })
  $listener = (Get-NetTCPConnection -LocalPort $Port -State Listen | Select-Object -First 1).OwningProcess
  Say ([ordered]@{ t = [DateTimeOffset]::Now.ToUnixTimeMilliseconds(); alive = $true; start = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds(); ws = $p.WorkingSet64; cpu = $p.TotalProcessorTime.TotalSeconds; wins = $wins; crs = $crs; port = $listener })
  Start-Sleep -Seconds 5
}
`;

export const PRESS_CHECKS = `function Owned($h) {
  [uint32]$owner=0
  ([EmcpWatch]::GetWindowThreadProcessId($h,[ref]$owner) -ne 0 -and $owner -eq $WbPid)
}
function WindowOk($h) {
  if (!$pin -or $pin -eq [IntPtr]::Zero -or $Created -le 0 -or [EmcpWatch]::Born($pin) -ne $Created -or !(Owned $h) -or ![EmcpWatch]::IsWindowVisible($h)) { throw 'the window could not be read as Workbench-owned' }
}
function OwnedElement($e) { try { return ($e.Current.ProcessId -eq $WbPid) } catch { return $false } }
function CheckedKids($h) {
  foreach ($k in [EmcpWatch]::Kids($h)) {
    if (!(Owned $k)) { continue }
    $kid=[ordered]@{hwnd=$k.ToInt64();cls=[EmcpWatch]::Cls($k);text=[EmcpWatch]::Text($k)}
    if (Owned $k) { $kid }
  }
}`;
export const DISMISS_SCRIPT = `$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference='Stop'
${WIN32}
${PRESS_CHECKS}
function Post($buttonHandle) { [EmcpWatch]::PostMessage($buttonHandle, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) }
try {
$pin=[EmcpWatch]::OpenProcess(0x101000,$false,$WbPid)
$h = [IntPtr][long]$Hwnd
WindowOk $h
if ([EmcpWatch]::Cls($h) -cne '#32770') { throw 'the window is not a dialog box of that Workbench' }
$kids = @(CheckedKids $h)
if ($Button -eq 0) { $title=[EmcpWatch]::Text($h); WindowOk $h; Say ([ordered]@{ hwnd = $Hwnd; cls = '#32770'; text = $title; visible = $true; children = $kids }); exit 0 }
$btn = $kids | Where-Object { $_.hwnd -eq $Button -and $_.cls -ceq 'Button' -and $_.text -ceq '&Ignore' } | Select-Object -First 1
$leak = $kids | Where-Object { $_.text.Contains('${LEAK_TEXT}') } | Select-Object -First 1
if (-not $btn -or -not $leak) { throw 'not the leak assert or no owned &Ignore button' }
WindowOk $h
if (!(Owned ([IntPtr][long]$Button))) { throw 'the Ignore button could not be read as Workbench-owned' }
if (!(Post ([IntPtr][long]$Button))) { throw 'the Ignore message was not posted' }
'posted'
} catch { 'unknown: ' + $_.Exception.Message; exit 2 }
`;

export const DIALOG_SCRIPT = `$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
${WIN32}
$titles = @('Opening world', 'Script Authorization Required')
$ae = [System.Windows.Automation.AutomationElement]
$descend = [System.Windows.Automation.TreeScope]::Descendants
function Names($el, $type) {
  $c = New-Object System.Windows.Automation.PropertyCondition($ae::ControlTypeProperty, $type)
  @(foreach ($e in $el.FindAll($descend, $c)) { $e.Current.Name })
}
$wins = @(foreach ($h in [EmcpWatch]::Top([uint32]$WbPid)) {
  $o = [ordered]@{ hwnd = $h.ToInt64(); cls = [EmcpWatch]::Cls($h); text = [EmcpWatch]::Text($h); visible = $true }
  Own $h $o
  if (($o.owner -ne 0 -and $o.ownerEnabled -eq $false -and $o.enabled) -or $o.cls -ceq '#32770' -or $titles -contains $o.text -or $o.text.StartsWith('Validating ')) {
    if ($o.cls -ceq '#32770') { $o.children = Kids $h }
    else {
      $el = $ae::FromHandle($h)
      $o.children = @(foreach ($t in (Names $el ([System.Windows.Automation.ControlType]::Text))) { [ordered]@{ hwnd = 0; cls = 'Text'; text = $t } })
      $o.buttons = @(Names $el ([System.Windows.Automation.ControlType]::Button))
    }
    $o
  }
})
Say ([ordered]@{ wins = $wins })
`;

export const TITLES_SCRIPT = `$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public class EmcpTitles {
  public delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(P f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static List<string[]> Top(uint pid) {
    var r = new List<string[]>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h)) { var t = new StringBuilder(4096); GetWindowText(h, t, 4096); var c = new StringBuilder(256); GetClassName(h, c, 256); r.Add(new string[] { c.ToString(), t.ToString() }); }
      return true;
    }, IntPtr.Zero);
    return r;
  }
}
"@
$wins = @(foreach ($w in [EmcpTitles]::Top([uint32]$WbPid)) { [ordered]@{ cls = $w[0]; text = $w[1] } })
[Console]::Out.WriteLine(([ordered]@{ wins = $wins } | ConvertTo-Json -Compress -Depth 5))
`;

export const ANSWER_SCRIPT = `$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
${WIN32}
${PRESS_CHECKS}
function InvokeButton($b) { $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
$want = switch ($Choice) { 1 { 'Yes' } 2 { 'No' } 3 { 'Yes to All' } 4 { 'Ignore' } default { $null } }
if (-not $want) { 'refused: choice must be 1, 2, 3 or 4'; exit 2 }
$title = if ($Choice -eq 4) { 'Virtual machine exception' } else { 'Script Authorization Required' }
$h = [IntPtr][long]$Hwnd
try {
$ErrorActionPreference='Stop'
$pin=[EmcpWatch]::OpenProcess(0x101000,$false,$WbPid)
WindowOk $h
if ([EmcpWatch]::Text($h) -cne $title) { 'refused: not the ' + $title + ' dialog'; exit 2 }
$ae = [System.Windows.Automation.AutomationElement]
$descend = [System.Windows.Automation.TreeScope]::Descendants
$el = $ae::FromHandle($h)
if (!(OwnedElement $el)) { throw 'the root element could not be read as Workbench-owned' }
function Found($type) {
  $c = New-Object System.Windows.Automation.PropertyCondition($ae::ControlTypeProperty, $type)
  foreach($e in $el.FindAll($descend, $c)) { if (OwnedElement $e) { $e } }
}
$text = (@(Found ([System.Windows.Automation.ControlType]::Text) | ForEach-Object { $_.Current.Name }) -join [string][char]10)
[uint64]$hash = 2166136261
foreach ($c in $text.ToCharArray()) { $hash = (($hash -bxor [uint64][int]$c) * 16777619) -band 4294967295 }
if ($Choice -ne 4 -and $hash -ne [uint64]$TextHash) { 'refused: the dialog text changed'; exit 2 }
$btn = @(Found ([System.Windows.Automation.ControlType]::Button) | Where-Object { $_.Current.Name -ceq $want })
if ($btn.Count -ne 1) { throw ('no single owned button named ' + $want) }
WindowOk $h
if (!(OwnedElement $btn[0])) { throw 'the button could not be read as Workbench-owned' }
try {
  InvokeButton $btn[0]
  'answered ' + $want
} catch { 'unknown: the Invoke call failed (' + $_.Exception.Message + '); it may have run'; exit 2 }
} catch { 'unknown: ' + $_.Exception.Message; exit 2 }
`;

export const HOLD_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class EmcpHold {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder path, ref uint length);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetExitCodeProcess(IntPtr process, out uint code);
}
"@
$p = [EmcpHold]::OpenProcess(0x1000, $false, $WbPid)
if ($p -eq [IntPtr]::Zero) { exit 0 }
while ($null -ne [Console]::In.ReadLine()) {
  $c = [long]0; $e = [long]0; $k = [long]0; $u = [long]0
  if (-not [EmcpHold]::GetProcessTimes($p, [ref]$c, [ref]$e, [ref]$k, [ref]$u)) { break }
  $rest = [long]0
  $created = [Math]::DivRem([long]($c - 116444736000000000), [long]10000, [ref]$rest)
  $path = New-Object System.Text.StringBuilder 32768
  $length = [uint32]32768
  $image = ''
  $code = [uint32]0
  if ([EmcpHold]::GetExitCodeProcess($p, [ref]$code) -and $code -ne 259) { $image = '-' }
  elseif ([EmcpHold]::QueryFullProcessImageNameW($p, 0, $path, [ref]$length)) { $image = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path.ToString())) }
  [Console]::Out.WriteLine("$created $image")
}
`;

export interface HeldProcess {
  read(): Promise<{ created: number; image?: string; exited?: boolean } | undefined>;
  close(): void;
}

export function holdProcess(pid: number, timeoutMs = 30_000): HeldProcess {
  const child = spawn("powershell", psArgs(withArgs(HOLD_SCRIPT, { WbPid: pid })), { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  child.on("error", () => {});
  child.stdin!.on("error", () => {});
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  return {
    async read() {
      child.stdin!.write("\n");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const next = await Promise.race([lines.next(), new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), timeoutMs)))]);
      clearTimeout(timer);
      const m = next && !next.done ? /^(\d+) (-|[A-Za-z0-9+/=]*)$/.exec(next.value) : null;
      if (!m) {
        child.kill();
        return undefined;
      }
      if (m[2] === "-") return { created: Number(m[1]), exited: true };
      return { created: Number(m[1]), ...(m[2] ? { image: Buffer.from(m[2], "base64").toString("utf-8") } : {}) };
    },
    close: () => void child.stdin!.end(),
  };
}

export function withArgs(script: string, args: Record<string, number>): string {
  const lines = Object.entries(args).map(([k, v]) => {
    if (!Number.isSafeInteger(v)) throw new Error(`${k} must be an integer`);
    return `$${k} = ${v}`;
  });
  return `${lines.join("\n")}\n${script}`;
}

export type PsRunner = (script: string, timeoutMs?: number) => Promise<{ code: number; out: string }>;

export const runPs: PsRunner = (script, timeoutMs = 30_000) =>
  new Promise((done) => {
    execFile("powershell", psArgs(script), { windowsHide: true, timeout: timeoutMs }, (err, out) =>
      done({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: String(out) })
    );
  });

const DIALOG_TIMEOUT_MS = 8000;
const WS_EX_DLGMODALFRAME = 0x1;
const WS_EX_TOOLWINDOW = 0x80;

export const isProgressWindow = (w: WinInfo & { cut?: boolean }, wins: WinInfo[]) =>
  w.text === "Arma Reforger Workbench" && /^Qt\d+QWindowIcon$/.test(w.cls) && !w.cut && wins.some((o) => o.hwnd === w.owner && !o.owner && o.enabled === false) && w.children?.length === 0 && w.buttons?.length === 0 && !w.namesTruncated && !w.foreign;

export const isHeadlessMainWindow = (w: WinInfo & { cut?: boolean }) =>
  w.text === "Arma Reforger Workbench" && /^Qt\d+QWindowIcon$/.test(w.cls) && w.owner === 0 && !w.cut && !w.children?.length && !w.foreignChildren &&
  typeof w.exStyle === "number" && (w.exStyle & WS_EX_TOOLWINDOW) !== 0 && (w.exStyle & WS_EX_DLGMODALFRAME) === 0;

function dialogList(pid: number, wins: WinInfo[]): DialogProbe {
  const unread = wins.filter(isUnreadWin).map((w) => w.hwnd);
  return { pid, dialogs: wins.filter((w) => !isProgressWindow(w, wins) && isDialogWindow(w, "workbench", wins, { refineAppModal: true })), ...(unread.length ? { unread } : {}) };
}

export function probeDialogs(pids: number[], run: PsRunner = runPs): Promise<DialogProbe[]> {
  return Promise.all(
    pids.map(async (pid): Promise<DialogProbe> => {
      try {
        if (run === runPs) {
          const record = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid));
          const desktop = record?.kind === "workbench" && record.pid === pid && record.desktop?.startsWith("Emcp-") ? record.desktop : undefined;
          const read = desktop && record?.created ? await helper.privateWindows(pid, record.created, desktop) : await helper.windows(pid, true);
          return "unavailable" in read ? { pid, unavailable: read.unavailable } : dialogList(pid, read.wins);
        }
        const r = await run(withArgs(DIALOG_SCRIPT, { WbPid: pid }), DIALOG_TIMEOUT_MS);
        if (r.code !== 0) return { pid, unavailable: `the check failed or took over ${DIALOG_TIMEOUT_MS / 1000} s (exit ${r.code})` };
        const wins = (JSON.parse(r.out.trim().split("\n").pop()!) as { wins?: WinInfo[] }).wins ?? [];
        return dialogList(pid, wins);
      } catch (e) {
        return { pid, unavailable: e instanceof Error ? e.message : String(e) };
      }
    })
  );
}

export type TitleProbe = { wins: { cls: string; text: string }[] } | { unavailable: string };

export async function probeMainTitles(pid: number, created: number, desktop: string): Promise<TitleProbe> {
  const read = await helper.mainTitles(pid, created, desktop);
  return "unavailable" in read ? read : titleList(read.wins);
}

function titleList(wins: unknown): TitleProbe {
  if (!Array.isArray(wins)) return { unavailable: "the title read gave no window list" };
  if (wins.some((w) => w && isUnreadWin(w))) return { unavailable: "a window of the Workbench could not be read as its own" };
  return { wins: wins.filter((w) => typeof w?.text === "string").map((w: WinInfo) => ({ cls: w.cls, text: w.text })) };
}

export async function probeTitles(pid: number, run: PsRunner = runPs): Promise<TitleProbe> {
  try {
    if (run === runPs) {
      const record = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid));
      const desktop = record?.kind === "workbench" && record.pid === pid && record.desktop?.startsWith("Emcp-") ? record.desktop : undefined;
      const read = desktop && record?.created ? await helper.privateWindows(pid, record.created, desktop) : await helper.windows(pid, false);
      return "unavailable" in read ? read : titleList(read.wins);
    }
    const r = await run(withArgs(TITLES_SCRIPT, { WbPid: pid }), DIALOG_TIMEOUT_MS);
    if (r.code !== 0) return { unavailable: `the title read failed or took over ${DIALOG_TIMEOUT_MS / 1000} s (exit ${r.code})` };
    return titleList((JSON.parse(r.out.trim().split("\n").pop()!) as { wins?: unknown }).wins);
  } catch (e) {
    return { unavailable: e instanceof Error ? e.message : String(e) };
  }
}

export async function answerDialog(pid: number, hwnd: number, choice: 1 | 2 | 3 | 4, hash: number, created?: number, run: PsRunner = runPs): Promise<string> {
  if (![1, 2, 3, 4].includes(choice)) return "refused: choice must be 1, 2, 3 or 4";
  if (!Number.isSafeInteger(created) || created! <= 0) return "unknown: the Workbench creation time is not known";
  const r = await run(withArgs(ANSWER_SCRIPT, { WbPid: pid, Hwnd: hwnd, Choice: choice, TextHash: hash, Created: created! }), 15_000);
  const line = r.out.replace(/\r?\n$/, "");
  return r.code === 0 && line === `answered ${["Yes", "No", "Yes to All", "Ignore"][choice - 1]}` ? line : unknownResult(line, r.code);
}

const unknownResult = (line: string, code: number) => line.startsWith("unknown: ") ? line : `unknown: ${line || `exit ${code}`}`;

export async function dismissLeakAssert(pid: number, hwnd: number, created?: number, run: PsRunner = runPs, windows = helper.windows): Promise<string> {
  if (!Number.isSafeInteger(created) || created! <= 0) return "unknown: the Workbench creation time is not known";
  const look = await run(withArgs(DISMISS_SCRIPT, { WbPid: pid, Hwnd: hwnd, Button: 0, Created: created! }));
  if (look.code !== 0) return unknownResult(look.out.trimEnd(), look.code);
  let button: number | undefined;
  try {
    button = leakAssertButton(JSON.parse(look.out) as WinInfo);
  } catch {
    return "refused: unreadable dialog check output";
  }
  if (!button) return "refused: not the leak assert or no &Ignore button";
  const post = await run(withArgs(DISMISS_SCRIPT, { WbPid: pid, Hwnd: hwnd, Button: button, Created: created! }));
  if (post.code !== 0 || post.out.replace(/\r?\n$/, "") !== "posted") return unknownResult(post.out.trimEnd(), post.code);
  const until = Date.now() + 2000;
  for (;;) {
    const read = await windows(pid, false, created).catch((e) => ({ unavailable: String(e) }));
    const w = "wins" in read ? read.wins.find((x) => x.hwnd === hwnd) : undefined;
    if ("wins" in read && (!w || (!isUnsure(w) && w.visible === false))) return "clicked";
    if (Date.now() >= until) return w && !isUnsure(w) && w.visible === true ? "unconfirmed: the Ignore message was posted but the dialog is still shown" :
      `unconfirmed: the Ignore message was posted; whether the dialog closed is unknown (${"unavailable" in read ? read.unavailable : "the window could not be read as Workbench-owned"})`;
    await new Promise((done) => setTimeout(done, 250));
  }
}

export function startProbe(pid: number, port: number, onSample: (s: ProbeSample) => void, spawnFn: typeof spawn = spawn): { stop(): void } {
  if (spawnFn === spawn) return sampleLoop(pid, port, onSample);
  let stopped = false;
  let child: ReturnType<typeof spawn> | undefined;
  const start = () => {
    child = spawnFn("powershell", psArgs(withArgs(PROBE_SCRIPT, { WbPid: pid, Port: port })), { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    child.on("error", () => {});
    createInterface({ input: child.stdout! }).on("line", (line) => {
      try {
        onSample(JSON.parse(line) as ProbeSample);
      } catch {
      }
    });
    child.on("exit", () => {
      if (!stopped) setTimeout(() => !stopped && start(), 5000).unref();
    });
  };
  start();
  return {
    stop() {
      stopped = true;
      child?.kill();
    },
  };
}

function sampleLoop(pid: number, port: number, onSample: (s: ProbeSample) => void): { stop(): void } {
  let stopped = false;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    const s = await helper.sample(pid, port);
    busy = false;
    if (stopped || "unavailable" in s) return;
    try {
      onSample(s);
    } catch {
    }
  };
  const timer = setInterval(tick, 5000);
  void tick();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
