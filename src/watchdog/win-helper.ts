import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { CREATE_FILE } from "./create-file.js";
import { imageOfPid, processRecord } from "../utils/process.js";
import type { ProbeSample } from "./probe.js";
import type { WinInfo } from "./signals.js";

export const psArgs = (script: string) => ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];

export const START_DESKTOP = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class EmcpDesktop {
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
  delegate bool Window(IntPtr hwnd, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr desktop, Window visit, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  public static bool Matches(IntPtr desktop, uint spawned) {
    bool found = false;
    EnumDesktopWindows(desktop, delegate(IntPtr hwnd, IntPtr data) {
      uint pid;
      found = GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == spawned;
      return !found;
    }, IntPtr.Zero);
    return found;
  }
}
'@
$deskName = 'Emcp-' + [Guid]::NewGuid().ToString('N')
$deskHandle = [EmcpDesktop]::CreateDesktopW($deskName, [IntPtr]::Zero, [IntPtr]::Zero, 0, 0x0043, [IntPtr]::Zero)
if ($deskHandle -eq [IntPtr]::Zero) { throw 'the private desktop could not be created' }
$si.desktop = [Runtime.InteropServices.Marshal]::StringToHGlobalUni($deskName)
`;

const flat = (script: string) => script.replace(/^ *(?:#|\/\/) .*\r?\n/gm, "").replace(/^ +/gm, "");

export const WALK_SCRIPT = flat(`function Caps {if($maxDepth -lt 0 -or $maxDepth -gt 25 -or $maxNodes -lt 1 -or $maxNodes -gt 2000){throw 'maxDepth must be 0 to 25 and maxNodes 1 to 2000'}}
function Size($o){1;foreach($k in $o.children){Size $k}}
function Late {if($clock.ElapsedMilliseconds -lt $budgetMs){return $false};$script:truncated=$script:incomplete=$true;$true}
function Blank {[ordered]@{type='';name='';automationId='';className='';enabled=$false;patterns=@();runtimeId=@();children=@()}}
function Foreign($el){
  $by=$null
  try{$by=$el.Current.ProcessId}catch{}
  if($null -ne $by -and $by -eq $boundTo){return $false}
  $script:foreign++
  $true
}
function Node($el,$depth){
  $script:count++
  $o=Blank
  if(!(Late)){$c=$el.Current}
  if(!(Late)){$o.type=$c.ControlType.ProgrammaticName}
  if(!(Late)){$o.name=$c.Name}
  if(!(Late)){$o.automationId=$c.AutomationId}
  if(!(Late)){$o.className=$c.ClassName}
  if(!(Late)){$o.enabled=$c.IsEnabled}
  $p=$r=@()
  if(!(Late)){$p=$el.GetSupportedPatterns()}
  if(!(Late)){$r=$el.GetRuntimeId()}
  $o.runtimeId=@($r)
  $q=@(foreach($i in $p){$i.ProgrammaticName})
  if(@($o.type,$o.name,$o.automationId,$o.className,$o.enabled,$p,$r)+$q+$o.runtimeId -contains $null){$script:truncated=$script:incomplete=$true}
  $o.patterns=@($q -replace 'PatternIdentifiers\\.Pattern$')
  if($o.type){$o.type=$o.type -replace '^ControlType\\.'}
  if($o.type -ceq 'CheckBox'){
    $o.toggle='unread'
    if(!(Late)){
      try{
        $s=$el.GetCurrentPattern([TogglePattern]::Pattern).Current.ToggleState
        if($null -ne $s -and @('on','off','indeterminate') -contains "$s"){$o.toggle="$s".ToLowerInvariant()}
      }catch{}
    }
  }
  $kids=New-Object Collections.ArrayList
  $k=$null
  if(!(Late)){$k=$walker.GetFirstChild($el)}
  while($null -ne $k){
    if ($script:count -ge $maxNodes -or $depth -ge $maxDepth) { $script:truncated = $true; if ($depth -lt $maxDepth) { $script:incomplete = $true }; break }
    if(Late){break}
    try{if(Foreign $k){$script:count++}else{[void]$kids.Add((Node $k ($depth+1)))}}catch{$script:truncated=$script:incomplete=$true}
    if(Late){break}
    try{$k=$walker.GetNextSibling($k)}catch{$script:truncated=$script:incomplete=$true;break}
  }
  $o.children=$kids.ToArray()
  $o
}
function Walk($el){
  Caps
  $script:count=$script:foreign=0
  $script:truncated=$script:incomplete=$false
  $root=if((Late) -or (Foreign $el)){Blank}else{Node $el 0}
  [void](Late)
  $out=[ordered]@{root=$root;nodes=@(Size $root).Count;truncated=$script:truncated}
  $out.incomplete=$script:incomplete;$out.foreign=$script:foreign
  $out
}
`);

export const SIZE_SCRIPT = flat(`function CheckSize($w, $ht) {
  if ($w -lt 1 -or $ht -lt 1) { throw 'refused: the window has no size' }
  if ([long]$w * $ht -gt 16000000) { throw ('refused: the window is ' + $w + ' x ' + $ht + ' pixels, over the 16000000 pixel cap') }
}
`);

export const PRESS_SCRIPT = flat(`function Press($el, $root, $up, $a, $wb) {
  $ErrorActionPreference='Stop'
  $under = $false
  try {
    if ($root.Current.ProcessId -ne $wb) { throw 'unread' }
    $top = $root.GetRuntimeId() -join ','
    for ($e = $el; $null -ne $e; $e = $up.GetParent($e)) {
      if ($e.Current.ProcessId -ne $wb) { break }
      if (($e.GetRuntimeId() -join ',') -ceq $top) { $under=$true; break }
    }
  } catch { $under = $false }
  if (-not $under) { throw 'refused: the element is not confirmed to be under that window' }
  try { switch -CaseSensitive ($a.action) {
    'invoke' { $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
    'toggle' { $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle() }
    'expand' { $el.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand() }
    'collapse' { $el.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Collapse() }
    'select' { $el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() }
    'set_value' { $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($a.value) }
  } } catch { throw ('the pattern call failed: ' + $_.Exception.Message) }
}
`);

const PROBE_CSHARP = `using System;
using System.Runtime.InteropServices;
public static class EmcpProbe {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsWow64Process2(IntPtr process, out ushort processMachine, out ushort nativeMachine);
  [DllImport("psapi.dll", SetLastError = true)] static extern bool EnumProcessModulesEx(IntPtr process, [Out] IntPtr[] modules, int size, out int needed, uint filter);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, [Out] byte[] buffer, IntPtr size, out IntPtr read);
  static Exception Failed(string what) { return new Exception(what + " failed (Windows error " + Marshal.GetLastWin32Error() + ")"); }
  static void Same(IntPtr process, long created) {
    uint wait = WaitForSingleObject(process, 0);
    if (wait == 0xFFFFFFFF) throw Failed("WaitForSingleObject");
    long c = 0, e, k, u;
    if (wait == 0x102 && !GetProcessTimes(process, out c, out e, out k, out u)) throw Failed("GetProcessTimes");
    if (wait != 0x102 || (c - 116444736000000000L) / 10000 != created) throw new Exception("process changed during the probe");
  }
  static byte[] Bytes(IntPtr process, long address, int length) {
    var buffer = new byte[length];
    IntPtr got;
    bool ok = ReadProcessMemory(process, new IntPtr(address), buffer, new IntPtr(length), out got);
    int error = Marshal.GetLastWin32Error();
    if (ok && got.ToInt64() == length) return buffer;
    string code = ok ? "" : " (Windows error " + error + ")";
    if (!ok && got == IntPtr.Zero) throw new Exception("ReadProcessMemory failed" + code);
    throw new Exception("short read " + got.ToInt64() + " of " + length + " bytes" + code);
  }
  public static string Read(int pid, long created, long stamp, long size, long rva, int length) {
    try {
      if (!Environment.Is64BitProcess) throw new Exception("unsupported architecture (the helper is not a 64-bit process)");
      uint access = 0x0400 | 0x0010 | 0x00100000;
      IntPtr process = OpenProcess(access, false, pid);
      if (process == IntPtr.Zero) throw Failed("OpenProcess");
      try {
        Same(process, created);
        ushort machine, host;
        if (!IsWow64Process2(process, out machine, out host)) throw new Exception("unsupported architecture (it could not be read, Windows error " + Marshal.GetLastWin32Error() + ")");
        if (machine != 0 || host != 0x8664) throw new Exception("unsupported architecture (the target is not a native AMD64 process)");
        byte[] value;
        try {
          var modules = new IntPtr[1];
          int needed;
          if (!EnumProcessModulesEx(process, modules, IntPtr.Size, out needed, 2)) throw Failed("EnumProcessModulesEx");
          if (needed < IntPtr.Size || modules[0] == IntPtr.Zero) throw new Exception("the main module base is unavailable");
          long image = modules[0].ToInt64();
          var page = Bytes(process, image, 4096);
          int pe = BitConverter.ToInt32(page, 0x3C);
          if (page[0] != 'M' || page[1] != 'Z' || pe < 64 || pe > 4096 - 88 || pe + 84 > BitConverter.ToUInt32(page, pe + 84))
            throw new Exception("profile mismatch (no PE header inside the header page)");
          if (BitConverter.ToUInt32(page, pe) != 0x4550 || BitConverter.ToUInt16(page, pe + 24) != 0x20B || BitConverter.ToUInt32(page, pe + 8) != stamp || BitConverter.ToUInt32(page, pe + 80) != size)
            throw new Exception("profile mismatch (TimeDateStamp or SizeOfImage in memory differs)");
          value = Bytes(process, image + rva, length);
        } catch {
          Same(process, created);
          throw;
        }
        Same(process, created);
        return BitConverter.ToString(value).Replace("-", "");
      } finally { CloseHandle(process); }
    } catch (Exception e) { return "err:" + e.Message; }
  }
}
`;

export const HELPER_SCRIPT = flat(`using namespace System.Windows.Automation
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
using D = System.Runtime.InteropServices.DllImportAttribute;
using H = System.IntPtr;
public class EmcpHelper {
${CREATE_FILE}
  const string U="user32.dll"; const CharSet W=CharSet.Unicode;
  public delegate bool P(H h,H l);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int L,T,R,B; }
  [D("kernel32",EntryPoint="SetLastError")] static extern void Reset(int e);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool EnumWindows(P f, IntPtr l);
  [D(U,CharSet=W,SetLastError=true)] public static extern H OpenDesktop(string name,uint flags,bool inherit,uint access);
  [D(U,SetLastError=true)] public static extern bool CloseDesktop(H desktop);
  [D(U,SetLastError=true)] static extern bool EnumDesktopWindows(H desktop,P f,H l);
  [D(U)] static extern bool EnumChildWindows(H p,P f,H l);
  [D(U,CharSet=W,SetLastError=true)] static extern int GetWindowText(H h,StringBuilder s,int n);
  [D(U,CharSet=W,SetLastError=true)] static extern H SendMessageTimeout(H h,uint msg,H count,StringBuilder text,uint flags,uint ms,out H result);
  [D(U,CharSet=W,SetLastError=true)] static extern int GetWindowTextLength(H h);
  [D(U,CharSet=W)] static extern int GetClassName(H h,StringBuilder s,int n);
  [D(U)] static extern uint GetWindowThreadProcessId(H h,out uint p);
  [D(U,EntryPoint="GetWindowLongW",SetLastError=true)] static extern int GetWindowLong(H h,int index);
  [D(U)] public static extern bool IsWindowVisible(H h);
  [D(U)] public static extern bool IsHungAppWindow(H h);
  [D(U)] public static extern bool IsWindowEnabled(H h);
  [D(U)] public static extern bool IsIconic(H h);
  [D(U,SetLastError=true)] static extern H GetWindow(H h,uint c);
  [D(U)] public static extern H GetForegroundWindow();
  [D(U)] public static extern bool GetWindowRect(H h,out Rect r);
  [D(U)] public static extern bool PrintWindow(H h,H dc,uint flags);
  [D(U)] public static extern bool SetProcessDPIAware();
  [D("kernel32")] public static extern H OpenProcess(uint a,bool i,uint p);
  [D("kernel32")] public static extern bool CloseHandle(H h);
  [D("kernel32")] static extern uint WaitForSingleObject(H h,uint ms);
  [D("kernel32")] static extern bool GetProcessTimes(H h,out long c,out long e,out long k,out long u);
  [D("kernel32",CharSet=W)] static extern bool QueryFullProcessImageName(H h,uint f,StringBuilder s,ref uint n);
  public static string Image(H h){var s=new StringBuilder(32768);uint n=32768;return QueryFullProcessImageName(h,0,s,ref n)?s.ToString():null;}
  public static long Started(H h){long c,e,k,u;return WaitForSingleObject(h,0)==258&&GetProcessTimes(h,out c,out e,out k,out u)?c:0;}
  public static bool Cut;
  static int Got(int n){Cut|=n==0&&Marshal.GetLastWin32Error()!=0;return n;}
  public static bool OwnerUnread;
  public static H Owner(H h){Reset(0);var o=GetWindow(h,4);OwnerUnread=o==H.Zero&&Marshal.GetLastWin32Error()!=0;return o;}
  public static string Text(H h) {
    for(int i=0;;i++){
      Reset(0);
      int n=Got(GetWindowTextLength(h))+2;
      var s=new StringBuilder(n);
      Reset(0);
      bool full=Got(GetWindowText(h,s,n))>=n-1;
      if(!full||i==1){Cut|=full;return s.ToString();}
    }
  }
  public static string Cls(H h){var s=new StringBuilder(258);Cut|=GetClassName(h,s,258)==0;return s.ToString();}
  public static uint OwnerPid(H h){uint p;return GetWindowThreadProcessId(h,out p)==0?0:p;}
  public static uint? ThreadId(H h,uint pid){uint p;var t=GetWindowThreadProcessId(h,out p);return t==0||p!=pid?(uint?)null:t;}
  public static uint? ExStyle(H h){Reset(0);int s=GetWindowLong(h,-20);return s==0&&Marshal.GetLastWin32Error()!=0?(uint?)null:unchecked((uint)s);}
  public static List<string> MainTitles(uint pid,string desktop) {
    H desk=OpenDesktop(desktop,0,false,0x41);
    if(desk==H.Zero) throw new Exception("the Workbench desktop could not be opened");
    try {
      var titles=new List<string>();
      bool unread=false;
      bool listed=EnumDesktopWindows(desk,(h,l)=>{
        uint by=OwnerPid(h);
        if(by==0){unread=true;return false;}
        if(by!=pid || !IsWindowVisible(h)) return true;
        if(OwnerPid(h)!=pid){unread=true;return false;}
        var text=new StringBuilder(32768);
        Reset(0);
        int n=GetWindowText(h,text,text.Capacity);
        if((n==0&&Marshal.GetLastWin32Error()!=0)||n>=text.Capacity-1||OwnerPid(h)!=pid){unread=true;return false;}
        titles.Add(text.ToString());
        return true;
      },H.Zero);
      if(!listed||unread) throw new Exception("the Workbench window titles could not be read");
      return titles;
    } finally { CloseDesktop(desk); }
  }
  public static List<IntPtr> Top(uint pid) { var r = new List<IntPtr>(); var ok = true; Reset(0); if (!EnumWindows((h, l) => { var p = OwnerPid(h); ok &= p != 0; if (p == pid && IsWindowVisible(h)) r.Add(h); return true; }, IntPtr.Zero)) { var e = Marshal.GetLastWin32Error(); if (e != 0) throw new Exception("refused: the window list could not be read (EnumWindows failed, error " + e + ")"); } if (!ok) throw new Exception("refused: the window list could not be read (a process id read failed)"); return r; }
  public static string ControlText(H h) {
    var text=new StringBuilder(512);
    H result;
    if(SendMessageTimeout(h,0xd,(H)text.Capacity,text,2,100,out result)==H.Zero) Cut=true;
    return text.ToString();
  }
  public static List<H> PrivateTop(uint pid,string desktop,H held) {
    H desk=held==H.Zero?OpenDesktop(desktop,0,false,0x41):held;
    if(desk==H.Zero) throw new Exception("the Workbench desktop could not be opened");
    try {
      var windows=new List<H>();
      bool unread=false;
      bool listed=EnumDesktopWindows(desk,(h,l)=>{
        uint by=OwnerPid(h);
        if(by==0){unread=true;return false;}
        if(by==pid && IsWindowVisible(h)) windows.Add(h);
        return true;
      },H.Zero);
      if(!listed||unread||(held==H.Zero&&windows.Count==0)) throw new Exception("the Workbench window list on the private desktop could not be read");
      return windows;
    } finally { if(held==H.Zero) CloseDesktop(desk); }
  }
  public static List<H> Kids(H p){var r=new List<H>();EnumChildWindows(p,(h,l)=>{r.Add(h);return true;},H.Zero);return r;}
}
"@
[void][EmcpHelper]::SetProcessDPIAware()
$ae = [AutomationElement]
$walker = [TreeWalker]::ControlViewWalker

function Int($v, $n) { if ($v -isnot [int] -and $v -isnot [long]) { throw ($n + ' must be an integer') }; [long]$v }
function Bool($v, $n) { if ($v -isnot [bool]) { throw ($n + ' must be true or false') }; $v }
function Names($el,$type){
  $f=$el.FindAll([TreeScope]::Descendants,(New-Object PropertyCondition($ae::ControlTypeProperty,$type)))
  if($null -eq $f){throw}
  foreach($e in $f){if(!(Foreign $e)){$e.Current.Name}}
}
function Born($p) {
  $t = [EmcpHelper]::Started($p)
  if ($t -le 0) { throw 'exited or unread' }
  [DateTimeOffset]::FromFileTime($t).ToUnixTimeMilliseconds()
}
function Pin($wb, $want) {
  $p = [EmcpHelper]::OpenProcess(0x101000, $false, [uint32]$wb)
  $born = $null
  if ($p -ne [IntPtr]::Zero) { try { $born = Born $p } catch {} }
  if ($null -eq $born -or ($null -ne $want -and $born -ne $want)) {
    if ($p -ne [IntPtr]::Zero) { [void][EmcpHelper]::CloseHandle($p) }
    throw 'refused: the process with that PID is not the one that was checked (it exited, was replaced or could not be read)'
  }
  $p
}
function Win($h){
  [EmcpHelper]::Cut=$false
  $o=[ordered]@{hwnd=$h.ToInt64();cls=[EmcpHelper]::Cls($h);text=[EmcpHelper]::Text($h)}
  if([EmcpHelper]::Cut){$o.cut=$true}
  $o
}
function NewClock { [Diagnostics.Stopwatch]::StartNew() }
function Ask { if (Late) { throw 'late' } }
function Visit($el) {
  Ask
  $k = $walker.GetFirstChild($el)
  while ($null -ne $k) {
    if ($script:left -eq 0) { throw 'cap' }
    $script:left--
    Ask
    if(Foreign $k){Ask;$k=$walker.GetNextSibling($k);continue}
    Ask
    $type = $k.Current.ControlType.ProgrammaticName
    if ($null -eq $type) { $script:truncated = $true }
    elseif (@('ControlType.Text', 'ControlType.Button') -ccontains $type) {
      Ask
      $name = $k.Current.Name
      if ($null -eq $name) { $script:truncated = $true }
      elseif ($type -ceq 'ControlType.Text') { [void]$texts.Add([ordered]@{ hwnd = 0; cls = 'Text'; text = $name }) }
      else { [void]$buttons.Add($name) }
    }
    Visit $k
    Ask
    $k = $walker.GetNextSibling($k)
  }
}
function Still($wb, $h, $o) { [EmcpHelper]::Cut = $false; $p = [EmcpHelper]::OwnerPid($h); if ([EmcpHelper]::Cut) { $o.cut = $true }; $p -eq $wb -and [EmcpHelper]::IsWindowVisible($h) }
function Held($wb, $h) { $m = @{}; (Still $wb $h $m) -and -not $m.cut }
function Check($wb, $h) { if (-not (Held $wb $h)) { throw 'unread' } }
function BoundWin($wb, $h) {
  try {
    Check $wb $h; $cls = [EmcpHelper]::Cls($h); $cut = [EmcpHelper]::Cut
    $o = [ordered]@{ hwnd = $h.ToInt64(); cls = $cls; text = '' }
    if ($cut) { $o.cut = $true }
    $o.visible = $true
    Check $wb $h; $o.hung = [EmcpHelper]::IsHungAppWindow($h)
    Check $wb $h; $ow = [EmcpHelper]::Owner($h); if ([EmcpHelper]::OwnerUnread) { throw 'unread' }
    Check $wb $h; $o.enabled = [EmcpHelper]::IsWindowEnabled($h)
    $o.owner = $ow.ToInt64()
    $o.ownerEnabled = $null
    if ($o.owner) {
      [EmcpHelper]::Cut = $false
      $by = [EmcpHelper]::OwnerPid($ow)
      if (!$by) { throw 'unread' }
      if ($by -eq $wb) { $o.ownerEnabled = [EmcpHelper]::IsWindowEnabled($ow) }
    }
    Check $wb $h
    $o
  } catch { [ordered]@{ hwnd = $h.ToInt64(); cls = ''; text = ''; unread = $true } }
}
function Bounded($h, $o, $wb) {
  $texts = New-Object Collections.ArrayList
  $buttons = New-Object Collections.ArrayList
  $script:left = 200
  $script:truncated = $false
  $budgetMs = 1000
  $clock = NewClock
  Check $wb $h
  try { Ask; $el = $ae::FromHandle($h); if ($null -eq $el) { throw 'none' }; Ask; if(!(Foreign $el)){Visit $el} } catch { $script:truncated = $true }
  $o.children = $texts.ToArray()
  $o.buttons = $buttons.ToArray()
  if ($script:truncated) { $o.namesTruncated = $true }
}
function AddNames($wb, $all) {
  $blocked = @($all | Where-Object { $d = $_; $d.owner -eq 0 -and $d.enabled -eq $false -and -not @($all | Where-Object { $_.owner -eq $d.hwnd -and $_.enabled -eq $true }).Count }).Count
  foreach ($o in $all) {
    if ($o.unread) { continue }
    if ($o.cls -ceq '#32770') { continue }
    $old = ($o.owner -ne 0 -and $o.ownerEnabled -eq $false -and $o.enabled) -or @('Opening world', 'Script Authorization Required') -contains $o.text -or $o.text.StartsWith('Validating ')
    if (-not $old -and -not ($blocked -and $o.owner -eq 0 -and $o.enabled -is [bool] -and $o.enabled)) { continue }
    $h = [IntPtr]$o.hwnd
    $boundTo=$wb
    $script:foreign=0
    try {
      Check $wb $h
      if (!$old) { Bounded $h $o $wb }
      else {
        try {
          $el = $ae::FromHandle($h)
          if(Foreign $el){$o.children=@();$o.buttons=@()}
          else{
            $o.children = @(foreach ($t in @(Names $el ([System.Windows.Automation.ControlType]::Text))) { [ordered]@{ hwnd = 0; cls = 'Text'; text = $t } })
            $o.buttons = @(Names $el ([System.Windows.Automation.ControlType]::Button))
          }
        } catch { $o.namesTruncated = $true }
      }
      if($script:foreign){$o.foreign=$script:foreign}
      Check $wb $h
    } catch { $o.Clear();$o.hwnd=$h.ToInt64();$o.cls=$o.text='';$o.unread=$true }
  }
}
function Wins($wb, $names, $bound, $desktop, $launch, $desk=[IntPtr]::Zero) {
  try {
    $top = if ($desktop) { [EmcpHelper]::PrivateTop([uint32]$wb, $desktop, $desk) } else { [EmcpHelper]::Top([uint32]$wb) }
  } catch { throw $_.Exception.GetBaseException().Message }
  $all = @(foreach ($h in $top) {
    if($bound){BoundWin $wb $h; continue}
    try {
      Check $wb $h; $cls=[EmcpHelper]::Cls($h); $cut=[EmcpHelper]::Cut
      Check $wb $h; $o=[ordered]@{hwnd=$h.ToInt64();cls=$cls;text=[EmcpHelper]::Text($h);visible=$true}
      if($cut -or [EmcpHelper]::Cut){$o.cut=$true}
      if($launch){
        Check $wb $h; $exStyle=[EmcpHelper]::ExStyle($h)
        if($null -ne $exStyle){$o.exStyle=$exStyle}
        Check $wb $h; $ow=[EmcpHelper]::Owner($h)
        if(![EmcpHelper]::OwnerUnread){$o.owner=$ow.ToInt64()}
      }
      if(!$launch){
        Check $wb $h; $o.hung=[EmcpHelper]::IsHungAppWindow($h)
        Check $wb $h; $ow=[EmcpHelper]::Owner($h); $ownerUnread=[EmcpHelper]::OwnerUnread
        Check $wb $h; $o.enabled=[EmcpHelper]::IsWindowEnabled($h)
        Check $wb $h; $threadId=[EmcpHelper]::ThreadId($h,$wb)
        Check $wb $h; $exStyle=[EmcpHelper]::ExStyle($h)
        if($null -ne $threadId){$o.threadId=$threadId}
        if($null -ne $exStyle){$o.exStyle=$exStyle}
        $o.owner=$ow.ToInt64(); $o.ownerEnabled=$null
        if($o.owner){
          $by=[EmcpHelper]::OwnerPid($ow)
          if(!$by){$ownerUnread=$true}
          elseif($by -eq $wb){
            $o.ownerEnabled=[EmcpHelper]::IsWindowEnabled($ow)
            $ownerUnread=[EmcpHelper]::OwnerPid($ow) -ne $wb
          }
        }
        if($ownerUnread){$o.ownerUnread=$true;$o.owner=$o.ownerEnabled=$null}
      }
      if($o.cls -ceq '#32770' -or ($launch -and ($launch -ceq 'headless' -or $o.text -match 'error|assert|missing addon|crash|exception|fatal'))){
        Check $wb $h
        $dropped=0
        $kids=@(foreach($k in [EmcpHelper]::Kids($h)){
          if([EmcpHelper]::OwnerPid($k) -ne $wb){$dropped++;continue}
          $child=Win $k
          if($launch -and $child.cls -in @('Static','Button')){
            if([EmcpHelper]::OwnerPid($k) -ne $wb){$dropped++;continue}
            [EmcpHelper]::Cut=$false
            $child.text=[EmcpHelper]::ControlText($k)
            if([EmcpHelper]::Cut){$child.cut=$true}
          }
          if([EmcpHelper]::OwnerPid($k) -ne $wb){$dropped++;continue}
          $child
        })
        if($dropped){$o.foreignChildren=$dropped}
        if($dropped -or $kids.Count){$o.children=$kids}
      }
      Check $wb $h
      $o
    } catch {
      if($launch){throw ('launch window read failed: ' + $_.Exception.Message)}
      [ordered]@{ hwnd=$h.ToInt64();cls='';text='';unread=$true }
    }
  })
  if ($names -and -not $bound) { AddNames $wb $all }
  if ($desktop) {
    foreach ($h in $top) { Check $wb $h }
    foreach ($w in $all) { if ($w.unread -or $w.ownerUnread) { throw 'unread' } }
  }
  $all
}
function Sample($wb, $port) {
  $p = Get-Process -Id $wb
  $t = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  if (-not $p) { return [ordered]@{ t = $t; alive = $false } }
  $wins = @(Wins $wb $false)
  $listener = (Get-NetTCPConnection -LocalPort $port -State Listen | Select-Object -First 1).OwningProcess
  $r = [ordered]@{ t = $t; alive = $true; start = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds(); ws = $p.WorkingSet64; cpu = $p.TotalProcessorTime.TotalSeconds; wins = $wins; port = $listener }
  try { $r.crs = @(Get-CimInstance Win32_Process -Filter "Name='CrashReporter.exe'" -ErrorAction Stop | ForEach-Object { [ordered]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId } }) }
  catch { $r.crsUnread = "refused: the CrashReporter list could not be read ($($_.Exception.Message))" }
  $r
}
function LaunchWindows($a) {
  if ($a.launch -cnotin @('headless','visible') -or ($a.desktop -and $a.desktop -cnotmatch '\\AEmcp-[0-9a-f]{32}\\z')) { throw 'invalid launch window request' }
  $desk = [IntPtr]::Zero
  try {
    if ($a.desktop) {
      $desk = [EmcpHelper]::OpenDesktop($a.desktop,0,$false,0x41)
      if ($desk -eq [IntPtr]::Zero) { throw 'the private desktop could not be read' }
    }
    @{ rows = @(foreach ($run in $a.runs) {
      $pidRead = Int $run.pid 'pid'
      $pin = $null
      try {
        $pin = Pin $pidRead $(if ($null -ne $run.created) { Int $run.created 'created' })
        @{ pid = $pidRead; created = (Born $pin); wins = @(Wins $pidRead $false $false $a.desktop $a.launch $desk) }
      } catch {
        @{ pid = $pidRead; unavailable = $_.Exception.Message }
      } finally {
        if ($pin) { [void][EmcpHelper]::CloseHandle($pin) }
      }
    }) }
  } finally {
    if ($desk -ne [IntPtr]::Zero) { [void][EmcpHelper]::CloseDesktop($desk) }
  }
}
function Reporters($ppid) {
  $ErrorActionPreference = 'Stop'
  if ($ppid -lt 1) { throw 'pid must be a positive integer' }
  @{ crs = @(Get-CimInstance Win32_Process -Filter "Name='CrashReporter.exe' AND ParentProcessId=$ppid" | % { [ordered]@{pid=[int]$_.ProcessId;ppid=[int]$_.ParentProcessId;created=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()} }) }
}
function Target($a) {
  $wb = Int $a.pid 'pid'
  $h = [IntPtr](Int $a.hwnd 'hwnd')
  if ([EmcpHelper]::OwnerPid($h) -ne $wb -or -not [EmcpHelper]::IsWindowVisible($h)) { throw 'refused: the window is gone or is not a visible window of that process' }
  $h
}
${WALK_SCRIPT}${SIZE_SCRIPT}${PRESS_SCRIPT}function Tree($a){
  $boundTo=Int $a.pid 'pid';$h=[IntPtr](Int $a.hwnd 'hwnd')
  $maxDepth=Int $a.maxDepth maxDepth
  $maxNodes=Int $a.maxNodes maxNodes
  Caps
  $budgetMs=[Math]::Min((Int $a.budgetMs 'budgetMs'), 6500)
  if($budgetMs -le 0){throw 'no time left'}
  $clock=[Diagnostics.Stopwatch]::StartNew()
  if(-not (Held $boundTo $h)){return [ordered]@{root=(Blank);nodes=1;truncated=$true;incomplete=$true;foreign=0}}
  Walk ($ae::FromHandle($h))
}
function Act($a) {
  if ($a.action -isnot [string] -or @('invoke', 'toggle', 'expand', 'collapse', 'select', 'set_value') -cnotcontains $a.action) { throw 'refused: unknown action' }
  if ($a.action -ceq 'set_value' -and ($a.value -isnot [string] -or $a.value.Length -gt 1024)) { throw 'refused: value must be a string of at most 1024 characters' }
  if ($a.runtimeId -isnot [array]) { throw 'runtimeId must be an array' }
  $want = @(foreach ($n in $a.runtimeId) { Int $n 'runtimeId' }) -join ','
  $h = Target $a
  $boundTo=$a.pid
  $script:foreign=0
  $root = $ae::FromHandle($h)
  $found = @(if(!(Foreign $root)){$root.FindAll([TreeScope]::Subtree, [Condition]::TrueCondition) | Where-Object { !(Foreign $_) -and ($_.GetRuntimeId() -join ',') -ceq $want }})
  if($script:foreign){throw "refused: the window holds $script:foreign element(s) of another process or with an unreadable process id; nothing was pressed"}
  if ($found.Count -ne 1) { throw 'refused: no element with that runtime id under that window' }
  $el = $found[0]
  [void](Target $a)
  Press $el $root ([TreeWalker]::RawViewWalker) $a $boundTo
  try { Check $boundTo $h; @{done=$a.action} } catch { @{done=$a.action;unconfirmed='the window could not be read as Workbench-owned'} }
}
function MemProbe($a) {
  if (-not ('EmcpProbe' -as [type])) {
    Add-Type -TypeDefinition @'
${PROBE_CSHARP}'@
  }
  $r = [EmcpProbe]::Read((Int $a.pid 'pid'), (Int $a.created 'created'), (Int $a.timeDateStamp 'timeDateStamp'), (Int $a.sizeOfImage 'sizeOfImage'), (Int $a.rva 'rva'), (Int $a.length 'length'))
  if ($r.StartsWith('err:')) { throw $r.Substring(4) }
  @{ bytes = $r }
}
function Capture($a) {
  $h = Target $a
  if ([EmcpHelper]::IsIconic($h)) { throw 'refused: the window is minimized' }
  $r = New-Object EmcpHelper+Rect
  [void](Target $a)
  [void][EmcpHelper]::GetWindowRect($h, [ref]$r)
  $w = $r.R - $r.L
  $ht = $r.B - $r.T
  CheckSize $w $ht
  $bmp = New-Object System.Drawing.Bitmap($w, $ht)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $dc = $g.GetHdc()
    try {
      [void](Target $a)
      $ok = [EmcpHelper]::PrintWindow($h, $dc, 2)
      [void](Target $a)
    } finally { $g.ReleaseHdc($dc) }
    if (-not $ok) { throw 'the window could not be captured' }
    $mem = New-Object IO.MemoryStream
    $bmp.Save($mem, [System.Drawing.Imaging.ImageFormat]::Png)
    [ordered]@{ width = $w; height = $ht; png = [Convert]::ToBase64String($mem.ToArray()) }
  } finally { $g.Dispose(); $bmp.Dispose() }
}

$utf8 = New-Object Text.UTF8Encoding $false
$reader = New-Object IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$writer = New-Object IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$writer.WriteLine('{"ready":"' + $script:EmcpHash + '"}')
$writer.Flush()
$ErrorActionPreference = 'SilentlyContinue'
while ($null -ne ($line = $reader.ReadLine())) {
  $id = $null
  $pin = $null
  try {
    if (-not $line.TrimStart().StartsWith('{')) { throw 'bad request' }
    $req = ConvertFrom-Json -InputObject $line -ErrorAction Stop
    $n = Int $req.id 'id'
    if ($n -lt 1 -or $n -gt 9007199254740991 -or $req.verb -isnot [string]) { throw 'bad request' }
    $id = $n
    $a = $req.args
    if ($req.PSObject.Properties['args'] -and ($null -eq $a -or $a.GetType().Name -cne 'PSCustomObject')) { throw 'args must be an object' }
    if (@('identity','windows','tree','act','capture') -ccontains $req.verb -and -not ($req.verb -ceq 'windows' -and $a.PSObject.Properties['launch'])) {
      $want=if($req.verb -ceq 'identity' -or $a.PSObject.Properties['created']){Int $a.created 'created'}
      $pin = Pin (Int $a.pid 'pid') $want
      if (@('tree','act','capture') -ccontains $req.verb) {
        $image=[IO.Path]::GetFileName([EmcpHelper]::Image($pin))
        if(!$image -or $a.images -isnot [array] -or $a.images -notcontains $image){throw 'refused: the process image is not a known Workbench, game or server image'}
      }
    }
    $result = switch -CaseSensitive ($req.verb) {
      'identity' { @{ image = [EmcpHelper]::Image($pin) } }
      'createFile' { [EmcpHelper]::CreateNew($a.path, [Convert]::FromBase64String($a.bytes)) }
      'windows' {
        if ($a.PSObject.Properties['launch']) {
          LaunchWindows $a
        } elseif ($a.PSObject.Properties['privateDesktop']) {
          if ($want -le 0 -or $a.privateDesktop -isnot [string] -or $a.privateDesktop -cnotmatch '\\AEmcp-[0-9a-f]{32}\\z' -or $a.PSObject.Properties['desktop']) { throw 'the private Workbench desktop or start time is not valid' }
          $desk = [EmcpHelper]::OpenDesktop($a.privateDesktop,0,$false,0x41)
          if ($desk -eq [IntPtr]::Zero) { throw 'the private desktop could not be read' }
          try { $wins = @(Wins $a.pid (Bool $a.names 'names') ($a.PSObject.Properties['bound'] -and (Bool $a.bound 'bound')) $a.privateDesktop $null $desk) }
          finally { [void][EmcpHelper]::CloseDesktop($desk) }
          if (!$wins.Count) { throw 'the Workbench window list on the private desktop could not be read' }
          [void](Born $pin)
          @{ wins = $wins }
        } elseif ($a.PSObject.Properties['desktop']) {
          if ($null -eq $want -or $a.desktop -cnotmatch '\\A(?:Default|Emcp-[0-9a-f]{32})\\z') { throw 'the Workbench desktop or start time is not valid' }
          @{ wins = @(foreach ($title in [EmcpHelper]::MainTitles([uint32]$a.pid, $a.desktop)) { @{ cls = ''; text = $title } }) }
        } else {
          @{ wins = @(Wins (Int $a.pid 'pid') (Bool $a.names 'names') ($a.PSObject.Properties['bound'] -and (Bool $a.bound 'bound'))) }
        }
      }
      'sample' { Sample (Int $a.pid 'pid') (Int $a.port 'port') }
      'crashReporters' { Reporters (Int $a.pid 'pid') }
      'tree' { Tree $a }
      'act' { Act $a }
      'capture' { Capture $a }
      'memprobe' { MemProbe $a }
      'foreground' { $h = [EmcpHelper]::GetForegroundWindow(); [ordered]@{ hwnd = $h.ToInt64(); pid = [EmcpHelper]::OwnerPid($h); title = [EmcpHelper]::Text($h) } }
      default { throw 'unknown verb' }
    }
    $json = ConvertTo-Json -InputObject @{ id = $id; ok = $true; result = $result } -Compress -Depth 64
    if (@('identity', 'tree', 'windows') -ccontains $req.verb) { $json = [regex]::Replace($json, '[^\\x00-\\x7E]', { param($m) '\\u{0:x4}' -f [int][char]$m.Value }) }
  } catch {
    $json = ConvertTo-Json -InputObject @{ id = $id; ok = $false; error = $_.Exception.Message } -Compress
  }
  if ($pin) { [void][EmcpHelper]::CloseHandle($pin) }
  $writer.WriteLine($json)
  $writer.Flush()
}
`);

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const HELPER_BYTES = Buffer.from(HELPER_SCRIPT, "utf8");
const HELPER_SHA = sha256(HELPER_BYTES);
const FRAME = Buffer.concat([Buffer.from(String(HELPER_BYTES.length).padStart(16, "0"), "ascii"), HELPER_BYTES]);
const READY = JSON.stringify({ ready: HELPER_SHA });

const MAX_SCRIPT_BYTES = 1024 * 1024;

export const HELPER_LOADER = flat(`$EmcpIn=[Console]::OpenStandardInput()
function EmcpTake($n){$b=New-Object byte[] $n;$i=0;while($i -lt $n){$r=$EmcpIn.Read($b,$i,$n-$i);if($r -le 0){return};$i+=$r};,$b}
$EmcpHead=EmcpTake 16
if($null -eq $EmcpHead){exit 2}
$EmcpLen=[Text.Encoding]::ASCII.GetString($EmcpHead)
if($EmcpLen -cnotmatch '^[0-9]{16}$'){exit 2}
$EmcpLen=[long]$EmcpLen
if($EmcpLen -eq 0 -or $EmcpLen -gt ${MAX_SCRIPT_BYTES}){exit 2}
$EmcpBytes=EmcpTake $EmcpLen
if($null -eq $EmcpBytes){exit 3}
$script:EmcpHash=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($EmcpBytes)).Replace('-','').ToLowerInvariant()
if($script:EmcpHash -cne '${HELPER_SHA}'){exit 4}
try{$EmcpText=(New-Object Text.UTF8Encoding($false,$true)).GetString($EmcpBytes)}catch{exit 5}
try{$EmcpRun=[ScriptBlock]::Create($EmcpText)}catch{exit 1}
& $EmcpRun
`);

const START_FAILURES: Record<number, string> = { 2: "bad header", 3: "short script", 4: "hash mismatch", 5: "invalid UTF-8" };
export const START_MS = 8000;
const MAX_READY_BYTES = 256;

export const IDLE_MS = 5 * 60_000;
export const TIMEOUT_MS = { windows: 8000, sample: 15_000, tree: 8000, act: 15_000, capture: 15_000, foreground: 8000, crashReporters: 8000, identity: 8000, memprobe: 8000, createFile: 15_000 };
export const MAX_REPLY_BYTES = 96 * 1024 * 1024;
export const MAX_RUNTIME_ID = 64;
export const MAX_IMAGES = 64;
export const MAX_IMAGE_NAME = 260;

export const KNOWN_IMAGES: readonly string[] = Object.freeze(["ArmaReforgerWorkbenchSteamDiag.exe", "ArmaReforgerSteam.exe", "ArmaReforgerSteamDiag.exe", "ArmaReforgerServer.exe", "ArmaReforgerServerDiag.exe"]);

const plain = (s: string) => !/\?|[^\x00-\x7f]/.test(s);
const named = (name: string | undefined, images: readonly string[]) =>
  !!name && plain(name) && images.some((known) => plain(known) && known.toLowerCase() === name.toLowerCase());

const REPORTER = ["CrashReporter.exe"];
const SPENT_MS = 1;

type Admission = false | { image: string } | { reporter: number };
const isKnownPid = async (pid: number, timeoutMs: number, images: readonly string[] = KNOWN_IMAGES, imageOf = imageOfPid, recordOf = processRecord, end = Date.now() + timeoutMs): Promise<Admission> => {
  const known = imageList(images);
  const within = async <T>(lookup: (id: number, ms: number) => Promise<T>, id: number) => {
    const left = end - Date.now();
    if (left <= SPENT_MS) return undefined;
    const result = await lookup(id, left);
    return Date.now() < end ? result : undefined;
  };
  const name = await within(imageOf, pid);
  if (!named(name, REPORTER)) return name && named(name, known) ? { image: name } : false;
  const read = async (id: number) => {
    const r = await within(recordOf, id);
    return r && r.pid === id && typeof r.name === "string" && Number.isSafeInteger(r.ppid) && r.ppid > 0 && typeof r.created === "string" && /^\d+$/.test(r.created) ? r : undefined;
  };
  const own = await read(pid);
  if (!own || !named(own.name, REPORTER)) return false;
  const parent = await read(own.ppid);
  if (!parent || named(parent.name, REPORTER) || !named(parent.name, known) || BigInt(own.created) < BigInt(parent.created)) return false;
  const reporter = Number((BigInt(own.created) - 621355968000000000n) / 10000n);
  return Number.isSafeInteger(reporter) && reporter > 0 ? { reporter } : false;
};

export type Unavailable = { unavailable: string };
export interface MemProbe {
  pid: number;
  created: number;
  timeDateStamp: number;
  sizeOfImage: number;
  rva: number;
  length: number;
}
export type Action = "invoke" | "toggle" | "expand" | "collapse" | "select" | "set_value";
export interface UiNode {
  type: string;
  name: string;
  automationId: string;
  className: string;
  enabled: boolean;
  patterns: string[];
  runtimeId: number[];
  children: UiNode[];
  toggle?: ToggleState;
}
export type ToggleState = "on" | "off" | "indeterminate" | "unread";

export type HelperWin = Omit<WinInfo, "children"> & { cut?: boolean; unread?: boolean; children?: HelperWin[] };

type Verb = keyof typeof TIMEOUT_MS;
interface Job {
  beforeWrite?: () => void;
  sent?: boolean;
  verb: Verb;
  args: Snapshot["args"];
  pid?: number;
  images?: readonly string[];
  gate?: () => string | undefined;
  deadline: number;
  timer?: NodeJS.Timeout;
  id?: number;
  waiting?: boolean;
  done(r: unknown): void;
}

const invalid = (verb: Verb): Unavailable => ({ unavailable: `${verb} was not sent: its arguments are not valid` });
const unchecked = (verb: Verb, pid: number) => `refused: PID ${pid} could not be checked within ${TIMEOUT_MS[verb] / 1000} s`;

const int = (v: unknown, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw new TypeError();
  return v;
};
const str = (v: unknown): string => {
  if (typeof v !== "string") throw new TypeError();
  return v;
};
const bool = (v: unknown): boolean => {
  if (typeof v !== "boolean") throw new TypeError();
  return v;
};
const list = <T>(v: unknown, item: (x: unknown) => T, max: number): readonly T[] => {
  if (!Array.isArray(v)) throw new TypeError();
  const n = int(v.length, 0, max);
  const copy: T[] = [];
  for (let i = 0; i < n; i++) copy.push(item(v[i]));
  return Object.freeze(copy);
};
const imageName = (v: unknown): string => {
  const name = str(v);
  if (name.length > MAX_IMAGE_NAME) throw new TypeError();
  return name;
};
const imageList = (v: unknown) => list(v, imageName, MAX_IMAGES);

function bookedWindowSnapshot(args: { pid: number; created?: number; names: boolean; bound?: boolean }): Snapshot {
  const { ARMA_BOOKED_DESKTOP: desktop, ARMA_BOOKED_LANE: lane, ENFUSION_WORKBENCH_GRANT: grant, ENFUSION_WORKBENCH_LANE: configured } = process.env;
  if (desktop === undefined && lane === undefined) return { args };
  if (desktop !== "ArmaBookedHidden" || !lane || !/^W[1-9]$/.test(lane) || lane !== configured?.trim().toUpperCase() || !grant?.trim()) throw new TypeError();
  return { args: async () => {
    const { pidInstanceFile, readInstance, WORKBENCH_INSTANCES } = await import("../utils/instances.js");
    const record = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, int(args.pid, 1, 0xffff_ffff)));
    if (record?.kind !== "workbench" || record.pid !== args.pid || record.lane !== lane ||
        typeof record.desktop !== "string" || record.desktop.length !== 37 || !/^Emcp-[0-9a-f]{32}$/.test(record.desktop) ||
        (args.created !== undefined && args.created !== record.created)) throw new TypeError();
    return { ...args, created: int(record.created, 1), privateDesktop: record.desktop };
  } };
}

interface Snapshot {
  args: object | (() => Promise<object>);
  pid?: number;
  images?: readonly string[];
  gate?: () => string | undefined;
}

export function createHelper(
  deps: {
    spawn?: typeof spawn;
    isKnownPid?: (pid: number, timeoutMs: number, images?: readonly string[]) => boolean | Promise<boolean>;
    imageOf?: typeof imageOfPid;
    recordOf?: typeof processRecord;
  } = {}
) {
  const queue: Job[] = [];
  let child: ReturnType<typeof spawn> | undefined;
  let boot: { until: number; timer: NodeJS.Timeout; why?: string } | undefined;
  let current: Job | undefined;
  let idle: NodeJS.Timeout | undefined;
  let lastId = 0;
  const exited = new WeakSet<object>();

  const drop = () => {
    const c = child;
    child = undefined;
    clearTimeout(boot?.timer);
    boot = undefined;
    c?.stdin!.end();
    c?.kill();
  };

  const finish = (job: Job, r: unknown) => {
    if (current !== job) return;
    current = undefined;
    clearTimeout(job.timer);
    queueMicrotask(pump);
    job.done(job.verb === "createFile" && job.sent && r && typeof r === "object" && "unavailable" in r ? { unknown: r.unavailable } : r);
  };

  const fail = (why: string) => {
    if (current?.id !== undefined) finish(current, { unavailable: why });
  };

  const expire = (job: Job) => {
    const s = TIMEOUT_MS[job.verb] / 1000;
    let why = `${job.verb} was still waiting for the helper after ${s} s`;
    if (current === job && job.id !== undefined) why = `the helper did not answer ${job.verb} within ${s} s`;
    else if (current === job && job.pid !== undefined && !(job.waiting && boot)) why = unchecked(job.verb, job.pid);
    if (current !== job) {
      const i = queue.indexOf(job);
      if (i < 0) return;
      queue.splice(i, 1);
      clearTimeout(job.timer);
      return job.done({ unavailable: why });
    }
    if (job.id !== undefined || (job.waiting && boot)) drop();
    finish(job, { unavailable: why });
  };

  const startFailed = (c: ReturnType<typeof spawn>, why: string) => {
    if (child !== c) return;
    drop();
    if (current?.waiting) finish(current, { unavailable: `the helper did not start (${why})` });
  };

  const start = () => {
    const c = (deps.spawn ?? spawn)("powershell", psArgs(HELPER_LOADER), { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    child = c;
    const until = Date.now() + START_MS;
    const named = (code?: number | null) => (code === null || code === undefined ? undefined : (START_FAILURES[code] ?? `exit ${code}`));
    const overdue = () => boot?.why ?? `no ready line within ${START_MS / 1000} s`;
    const timer = setTimeout(() => startFailed(c, overdue()), START_MS);
    timer.unref();
    boot = { until, timer };
    const unusable = (why: string) => {
      if (child === c && boot) boot.why ??= why;
    };
    const gone = (why: string) => {
      if (child !== c) return;
      drop();
      fail(why);
    };
    c.on("error", (e) => (boot ? startFailed(c, e.message) : gone(`the helper did not start: ${e.message}`)));
    c.on("exit", (code) => {
      exited.add(c);
      if (boot || current?.waiting) startFailed(c, named(code) ?? boot?.why ?? "it was ended");
    });
    c.on("close", (code) => {
      if (!boot) return gone("the helper ended before it answered");
      startFailed(c, named(code) ?? boot.why ?? "it was ended");
    });
    c.stdin!.on("error", () => unusable("stdin write failed"));
    c.stdout!.on("end", () => unusable("its output ended"));
    const started = (line: string) => {
      if (boot!.why !== undefined) return;
      if (line.replace(/\r$/, "") !== READY) return startFailed(c, line.startsWith('{"ready":') ? "wrong script" : "unexpected output");
      if (Date.now() >= boot!.until) return startFailed(c, overdue());
      if (current?.waiting && Date.now() >= current.deadline) return expire(current);
      clearTimeout(boot!.timer);
      boot = undefined;
    };
    const reply = (line: string) => {
      const job = current;
      if (job?.id === undefined) return;
      let r: { id?: unknown; ok?: boolean; result?: unknown; error?: unknown };
      try {
        r = JSON.parse(line);
      } catch {
        return;
      }
      if (r?.id !== job.id) return;
      if (Date.now() >= job.deadline) return expire(job);
      if (job.verb === "createFile" && r.ok && (!r.result || typeof r.result !== "object" || !("created" in r.result) || typeof r.result.created !== "boolean"))
        return finish(job, { unavailable: "the helper returned no create result" });
      finish(job, r.ok ? r.result : { unavailable: String(r.error) });
    };
    let parts: Buffer[] = [];
    let size = 0;
    const read = (chunk: Buffer) => {
      for (let from = 0; child === c; ) {
        const nl = chunk.indexOf(10, from);
        const end = nl < 0 ? chunk.length : nl;
        size += end - from;
        if (boot && size > MAX_READY_BYTES) return startFailed(c, "unexpected output");
        if (size > MAX_REPLY_BYTES) {
          parts = [];
          drop();
          return fail(`the helper sent a reply over ${MAX_REPLY_BYTES} bytes`);
        }
        parts.push(chunk.subarray(from, end));
        if (nl < 0) return;
        const line = Buffer.concat(parts).toString("utf8");
        parts = [];
        size = 0;
        from = nl + 1;
        if (boot) started(line);
        else reply(line);
      }
    };
    c.stdout!.on("data", (chunk: Buffer) => {
      const starting = child === c && !!boot;
      read(chunk);
      if (starting && child === c && !boot && current?.waiting) dispatch(current);
    });
    for (const h of [c, c.stdin, c.stdout]) (h as { unref?: () => void }).unref?.();
    try {
      c.stdin!.write(FRAME);
    } catch {
      unusable("stdin write failed");
    }
  };

  const send = (job: Job, admitted?: { image: string } | { reporter: number } | true): void => {
    if (job.deadline <= Date.now()) return expire(job);
    const late = () => finish(job, { unavailable: `${job.verb} was not sent: its time ran out before it could be written` });
    try {
      if (child && (exited.has(child) || !child.stdin!.writable)) drop();
      if (!child) start();
      if (current !== job) return;
      if (boot) {
        job.waiting = true;
        if (Date.now() >= job.deadline) {
          drop();
          late();
        }
        return;
      }
      const args = { ...job.args, ...(job.verb === "tree" ? { budgetMs: job.deadline - Date.now() - 1500 } : {}), ...(admitted ? { images: typeof admitted === "object" && "image" in admitted ? [admitted.image] : job.images } : {}) };
      if (typeof admitted === "object" && "reporter" in admitted) {
        if ("created" in args && args.created !== admitted.reporter) return finish(job, { unavailable: "refused: the CrashReporter creation time changed" });
        Object.assign(args, { images: REPORTER, created: admitted.reporter });
      }
      const line = `${JSON.stringify({ id: (job.id = ++lastId), verb: job.verb, args })}\n`;
      const refused = job.gate?.();
      if (current !== job) return;
      if (refused) return finish(job, { unavailable: refused });
      try { job.beforeWrite?.(); } catch (e) { return finish(job, { refusal: (e as Error).message }); }
      if (Date.now() >= job.deadline) return late();
      job.waiting = false;
      job.sent = true;
      child!.stdin!.write(line);
    } catch {
      if (current !== job) return;
      drop();
      finish(job, { unavailable: `${job.verb} could not be written` });
    }
  };

  const dispatch = (job: Job): void => {
    if (Date.now() >= job.deadline) return expire(job);
    if (typeof job.args === "function") {
      void job.args().then((args: object) => {
        if (current !== job) return;
        job.args = Object.freeze(args);
        dispatch(job);
      }, () => {
        if (Date.now() >= job.deadline) expire(job);
        else finish(job, invalid(job.verb));
      });
      return;
    }
    const { pid, images } = job;
    if (pid === undefined) return send(job);
    const check = () => {
      const left = Math.max(1, job.deadline - Date.now());
      if (deps.isKnownPid) return deps.isKnownPid(pid, left, images);
      return isKnownPid(pid, left, images, deps.imageOf, deps.recordOf, job.deadline);
    };
    void new Promise<Admission | boolean>((r) => r(check()))
      .catch(() => false as const)
      .then((ok) => {
        if (current !== job) return;
        if (ok) send(job, ok);
        else if (job.deadline - Date.now() <= SPENT_MS) expire(job);
        else finish(job, { unavailable: `refused: PID ${pid} is not a running Workbench, game client or dedicated server (or the process list could not be read)` });
      });
  };

  const pump = (): void => {
    if (current) return;
    clearTimeout(idle);
    const job = queue.shift();
    if (!job) {
      if (child) (idle = setTimeout(drop, IDLE_MS)).unref();
      return;
    }
    current = job;
    dispatch(job);
  };

  const request = <T>(verb: Verb, read: () => Snapshot, guardedPid?: unknown, beforeWrite?: () => void, budgetMs = TIMEOUT_MS[verb]): Promise<T | Unavailable> => {
    if (process.platform !== "win32") return Promise.resolve({ unavailable: "only Windows can be checked" });
    const deadline = Date.now() + budgetMs;
    let snapshot: Snapshot | undefined;
    try {
      snapshot = read();
    } catch {
    }
    if (typeof guardedPid === "number" && deadline - Date.now() <= SPENT_MS) return Promise.resolve({ unavailable: unchecked(verb, guardedPid) });
    if (!snapshot) return Promise.resolve(invalid(verb));
    const { args, pid, images, gate } = snapshot;
    return new Promise((done) => {
      const job: Job = { verb, args: Object.freeze(args), pid, images, gate, deadline, beforeWrite, done: (r) => done(r as T | Unavailable) };
      job.timer = setTimeout(() => expire(job), deadline - Date.now());
      queue.push(job);
      pump();
    });
  };

  const guarded = <T>(verb: Verb, pid: number, images: readonly string[] | undefined, args: () => object) =>
    request<T>(verb, () => {
      const id = int(pid, 1);
      return { pid: id, images: imageList(images === undefined ? KNOWN_IMAGES : images), args: { pid: id, ...args() } };
    }, pid);

  const instance = (created: number | undefined) => (created === undefined ? {} : { created: int(created, 0) });

  const flag = (bound: boolean) => (bool(bound) ? { bound } : {});

  return {
    windows: (pid: number, names = false, created?: number, bound = false, route?: "booked-read") =>
      request<{ wins: HelperWin[] }>("windows", () => {
        const args = { pid: int(pid, 1), names: bool(names), ...instance(created), ...flag(bound) };
        return route === "booked-read" ? bookedWindowSnapshot(args) : { args };
      }),
    privateWindows: (pid: number, created: number, privateDesktop: string) =>
      request<{ wins: HelperWin[] }>("windows", () => ({ args: { pid: int(pid, 1), names: true, created: int(created, 1), privateDesktop: str(privateDesktop) } })),
    mainTitles: (pid: number, created: number, desktop: string) =>
      request<{ wins: { cls: string; text: string }[] }>("windows", () => ({ args: { pid: int(pid, 1), created: int(created, 1), desktop } })),
    launchWindows: (runs: readonly { pid: number; created?: number }[], headless: boolean, desktop?: string) =>
      request<{ rows: ({ pid: number; created?: number; wins: HelperWin[] } | { pid: number; unavailable: string })[] }>("windows", () => ({
        args: { runs: runs.map(r => ({ pid: int(r.pid, 1), ...(r.created !== undefined && { created: int(r.created, 1) }) })), launch: bool(headless) ? "headless" : "visible", ...(desktop && { desktop: str(desktop) }) },
      }), undefined, undefined, 5000),
    identity: (pid: number, created: number) => request<{ image: string | null }>("identity", () => ({ args: { pid: int(pid, 1), created: int(created, 0) } })),
    sample: (pid: number, port: number) => request<ProbeSample>("sample", () => ({ args: { pid: int(pid, 1), port: int(port, 0, 65535) } })),
    crashReporters: (pid: number) => request<{ crs: { pid: number; ppid: number; created: number }[] }>("crashReporters", () => ({ args: { pid: int(pid, 1) } })),
    tree: (pid: number, hwnd: number, maxDepth = 12, maxNodes = 500, images?: readonly string[], created?: number) =>
      guarded<{ root: UiNode; nodes: number; truncated: boolean; incomplete?: boolean; foreign?: number }>("tree", pid, images, () => ({ hwnd: int(hwnd, 1), maxDepth: int(maxDepth, 0, 25), maxNodes: int(maxNodes, 1, 2000), ...instance(created) })),
    act: (pid: number, hwnd: number, runtimeId: number[], action: Action, value?: string, images?: readonly string[], created?: number) =>
      guarded<{ done: Action; unconfirmed?: string }>("act", pid, images, () => {
        const what = str(action);
        return { hwnd: int(hwnd, 1), runtimeId: list(runtimeId, (n) => int(n), MAX_RUNTIME_ID), action: what, ...(what === "set_value" ? { value: str(value) } : {}), ...instance(created) };
      }),
    capture: (pid: number, hwnd: number, images?: readonly string[], created?: number) =>
      guarded<{ width: number; height: number; png: string }>("capture", pid, images, () => ({ hwnd: int(hwnd, 1), ...instance(created) })),
    foreground: () => request<{ hwnd: number; pid: number; title: string }>("foreground", () => ({ args: {} })),
    memprobe: (a: MemProbe, gate: () => string | undefined) =>
      request<{ bytes: string }>("memprobe", () => ({
        gate,
        args: {
          pid: int(a.pid, 1),
          created: int(a.created, 0),
          timeDateStamp: int(a.timeDateStamp, 0, 0xffff_ffff),
          sizeOfImage: int(a.sizeOfImage, 1, 0xffff_ffff),
          rva: int(a.rva, 0, 0xffff_ffff),
          length: int(a.length, 1, 256),
        },
      })),
    createFile: (path: string, bytes: Buffer, beforeWrite: () => void) =>
      request<{ created: boolean; dev: string | null; ino: string | null; error: string | null } | { refusal: string } | { unknown: string }>(
        "createFile", () => ({ args: { path, bytes: bytes.toString("base64") } }), undefined, beforeWrite),
  };
}

export const helper = createHelper();
