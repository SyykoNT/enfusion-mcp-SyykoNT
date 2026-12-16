#requires -Version 5.1

[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$Lane,
    [string]$Destination,
    [string]$ToolsPath = "${env:ProgramFiles(x86)}\Steam\steamapps\common\Arma Reforger Tools",
    [string]$GamePath,
    [string]$Gproj,
    [string]$AddonsDir,
    [string]$LanesFile,
    [int]$Port,
    [scriptblock]$BootstrapObserver
)

$ErrorActionPreference = 'Stop'

function Get-LaneBytesSha256([byte[]]$Bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash($Bytes)).Replace('-', '') }
    finally { $sha.Dispose() }
}

function New-LaneImage {
    param(
        [byte[]]$Stock,
        [string]$Lane,
        [string]$ExpectedHash,
        [long[]]$Offsets
    )
    if ($Lane -notmatch '\A[2-9]\z') { throw 'A lane number from 2 to 9 is required.' }
    if ((Get-LaneBytesSha256 $Stock) -cne $ExpectedHash) {
        throw 'Unsupported Workbench SHA-256. Look for a release that supports this exact Workbench build.'
    }

    $ascii = [Text.Encoding]::ASCII
    $original = 'Arma Reforger Workbench'
    $replacement = $ascii.GetBytes("Lane${Lane}Reforger Workbench")
    $length = $original.Length
    if ($replacement.Length -ne $length -or $Offsets.Count -ne 2) { throw 'Invalid Workbench identity layout.' }
    foreach ($offset in $Offsets) {
        if ($offset -lt 0 -or $offset -gt ($Stock.Length - $length)) {
            throw 'Workbench identity offset is out of bounds.'
        }
        if ($ascii.GetString($Stock, [int]$offset, $length) -cne $original) {
            throw "Workbench identity does not match at offset $offset."
        }
    }
    if ([Math]::Abs($Offsets[0] - $Offsets[1]) -lt $length) { throw 'Workbench identity sites overlap.' }

    $candidate = $Stock.Clone()
    foreach ($offset in $Offsets) { [Array]::Copy($replacement, 0, $candidate, $offset, $length) }
    return ,$candidate
}

function New-StockLaneImage([byte[]]$Stock, [string]$Lane) {
    New-LaneImage $Stock $Lane 'A81DD4CA52EBBCA584D56FE4968C4A12F2F80F2AC7A0C0A176B68EA23294C9B6' @(46271800, 46275167)
}

function Import-LaneFileHolder([string]$Root) {
    if ('Held' -as [type]) { return }
    $helper = Join-Path $Root 'dist\utils\lane-copy-files.js'
    $definition = & node $helper
    if ($LASTEXITCODE -ne 0 -or -not $definition) { throw 'Cannot load the packaged lane file helper. Install the package or build the checkout first.' }
    . ([scriptblock]::Create($definition -join "`n"))
}

function Get-LanePath([string]$Path) {
    if ($Path -notmatch '\A[A-Za-z]:\\[^<>:"/|?*\x00-\x1f]+(?<![.\\ ])\z' -or
        ($Path.Substring(3) -split '\\' | Where-Object { -not $_ -or $_ -match '[. ]$|~' })) {
        throw "Use a plain absolute path on a local drive: '$Path'."
    }
    return $Path
}

function Test-SameLaneTree([string]$First, [string]$Second) {
    $isUnder = [StringComparison]::OrdinalIgnoreCase
    $First.Equals($Second, $isUnder) -or $First.StartsWith("$Second\", $isUnder) -or $Second.StartsWith("$First\", $isUnder)
}

function Assert-LaneOutput([string]$Path, [string[]]$Protected) {
    if ($Path -match '(?i)\\(?:steamapps|Arma Reforger(?: Tools| Server| Modding)?|ArmaReforger(?:Workbench)?)(?:\\|$)') {
        throw "Refused protected lane output: '$Path'."
    }
    foreach ($root in $Protected) {
        if ($root -and (Test-SameLaneTree $Path (Get-LanePath $root))) {
            throw "Refused protected or overlapping lane output: '$Path'."
        }
    }
}

function Open-LaneFolder([string]$Path, [string]$Expected = '') {
    $result = [Held]::Open($Path, '', $false, $false, $Expected, $false)
    if ($result[0] -cne 'ok') { throw "Required existing folder is missing: '$Path'." }
    @{ Handle = [int]$result[1]; Id = $result[2]; Path = $Path }
}

function Read-LaneFile($Folder, [string]$Name) {
    $entry = [Held]::Look($Folder.Handle, $Name, $true)
    if ($entry[0] -cne 'file' -or $entry[2] -cne '1') { throw "Expected a regular single-link source file: '$Name'." }
    return ,([Convert]::FromBase64String($entry[3]))
}

function Import-LaneLaunch {
    if ('LaneLaunch' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Collections.Generic;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class LaneLaunch {
    [StructLayout(LayoutKind.Sequential)]
    struct FileId { public ulong volume, low, high; }
    [StructLayout(LayoutKind.Sequential)]
    struct Info {
        public uint attributes, createdLow, createdHigh, accessedLow, accessedHigh, writtenLow, writtenHigh;
        public uint volume, sizeHigh, sizeLow, links, idHigh, idLow;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Startup {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x, y, width, height, columns, rows, fill, flags;
        public short show, reservedBytes;
        public IntPtr reservedData, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Child {
        public IntPtr process, thread;
        public int pid, tid;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, out FileId info, int size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, int length, int flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd, ref Startup startup, out Child child);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(SafeWaitHandle process, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(SafeWaitHandle process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(SafeWaitHandle process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr process, out ulong created, out ulong exited,
        out ulong kernel, out ulong user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder path, ref int size);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
    [DllImport("user32.dll")]
    static extern bool CloseDesktop(IntPtr desktop);

    static Exception Error(string action) {
        int code = Marshal.GetLastWin32Error();
        return new IOException(action + " Windows error " + code + ".", new Win32Exception(code));
    }

    public sealed class Image : IDisposable {
        readonly FileStream stream;
        readonly string identity;
        readonly string resolved;
        readonly string nativePath;
        readonly string digest;

        public Image(string path, string expectedId, string expectedHash) {
            stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            try {
                identity = expectedId;
                Check();
                string dos = FinalPath(0);
                if (!String.Equals(dos, @"\\?\" + path, StringComparison.OrdinalIgnoreCase))
                    throw new IOException("The guarded executable does not resolve to the checked local path.");
                resolved = dos.Substring(4);
                nativePath = FinalPath(2);
                using (var sha = SHA256.Create()) {
                    digest = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
                    if (!String.Equals(digest, expectedHash, StringComparison.OrdinalIgnoreCase))
                        throw new IOException("The guarded executable digest changed.");
                }
                Check();
            } catch { stream.Dispose(); throw; }
        }

        string FinalPath(int kind) {
            var final = new StringBuilder(32768);
            uint size = GetFinalPathNameByHandleW(stream.SafeFileHandle, final, final.Capacity, kind);
            if (size == 0 || size >= final.Capacity) throw Error("Could not resolve the guarded executable.");
            return final.ToString();
        }

        public void Check() {
            Info info;
            FileId id;
            var handle = stream.SafeFileHandle;
            if (!GetFileInformationByHandle(handle, out info) ||
                !GetFileInformationByHandleEx(handle, 18, out id, 24))
                throw Error("Could not identify the guarded executable.");
            string actual = id.volume.ToString("x") + ":" + id.high.ToString("x16") + id.low.ToString("x16");
            if (actual != identity || info.links != 1 || (info.attributes & 0x410) != 0)
                throw new IOException("The guarded executable identity, type or link count changed.");
        }

        void VerifyLoadedImage(IntPtr process, Action verifyPath) {
            Check();
            verifyPath();
            var loaded = new StringBuilder(32768);
            int size = loaded.Capacity;
            if (!QueryFullProcessImageNameW(process, 1, loaded, ref size))
                throw Error("Could not identify the loaded child image.");
            if (!String.Equals(nativePath, loaded.ToString(), StringComparison.OrdinalIgnoreCase))
                throw new IOException("The loaded child image does not match the guarded executable path.");
        }

        public ProcessOwner Start(string arguments, string cwd, IntPtr environment, Action verifyPath,
            Action<int, string, string, string, string> observe = null) {
            Check();
            verifyPath();
            var command = new StringBuilder("\"" + resolved + "\"" + arguments);
            Startup startup = new Startup { size = Marshal.SizeOf(typeof(Startup)), flags = 1, show = 0 };
            string name = "LaneSetup-" + Guid.NewGuid().ToString("N");
            IntPtr desktop = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
            if (desktop == IntPtr.Zero) throw Error("Could not create a private desktop for the guarded child.");
            try {
                startup.desktop = Marshal.StringToHGlobalUni(name);
                Child child;
                // Hidden, suspended, Unicode environment. Recheck before any child code can run.
                if (!CreateProcessW(resolved, command, IntPtr.Zero, IntPtr.Zero, false, 0x08000404,
                    environment, cwd, ref startup, out child)) throw Error("Could not create the guarded child.");
                var owner = new ProcessOwner(child.process, child.pid, desktop);
                desktop = IntPtr.Zero;
                try {
                    VerifyLoadedImage(child.process, verifyPath);
                    if (observe != null) {
                        ulong created, exited, kernel, user;
                        if (!GetProcessTimes(child.process, out created, out exited, out kernel, out user))
                            throw Error("Could not read the owned child's creation time.");
                        if (!owner.Alive()) throw new IOException("The suspended child exited before observation.");
                        observe(child.pid, created.ToString(CultureInfo.InvariantCulture), resolved, digest, name);
                        VerifyLoadedImage(child.process, verifyPath);
                        if (!owner.Alive()) throw new IOException("The suspended child exited during observation.");
                    }
                    if (ResumeThread(child.thread) != 1) throw Error("Could not resume the guarded child.");
                    return owner;
                } catch { owner.Dispose(); throw; }
                finally { CloseHandle(child.thread); }
            } finally {
                Marshal.FreeHGlobal(startup.desktop);
                if (desktop != IntPtr.Zero) CloseDesktop(desktop);
            }
        }

        public void Dispose() { stream.Dispose(); }
    }

    public sealed class ProcessOwner : IDisposable {
        readonly SafeWaitHandle handle;
        readonly IntPtr desktop;
        public int Pid { get; private set; }
        internal ProcessOwner(IntPtr process, int pid, IntPtr desktopHandle) {
            handle = new SafeWaitHandle(process, true); Pid = pid; desktop = desktopHandle;
        }
        public bool Alive() {
            uint state = WaitForSingleObject(handle, 0);
            if (state == 258) return true;
            if (state != 0) throw Error("Could not inspect the owned child.");
            return false;
        }
        public uint Wait(uint ms) {
            uint code;
            if (WaitForSingleObject(handle, ms) != 0 || !GetExitCodeProcess(handle, out code))
                throw Error("Could not verify the owned child exited.");
            return code;
        }
        public void Dispose() {
            if (handle.IsClosed) return;
            try {
                if (Alive() && !TerminateProcess(handle, 1) && Alive()) throw Error("Could not stop the owned child.");
                Wait(5000);
            } finally { handle.Dispose(); CloseDesktop(desktop); }
        }
    }
}

public static class LaneRegistry {
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    static extern int RegCreateKeyExW(IntPtr parent, string path, int reserved, string type, int options,
        int access, IntPtr security, out IntPtr key, out int disposition);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    static extern int RegQueryValueExW(IntPtr key, string name, IntPtr reserved, out int type,
        out int value, ref int size);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    static extern int RegSetValueExW(IntPtr key, string name, int reserved, int type, ref int value, int size);
    [DllImport("advapi32.dll")]
    static extern int RegCloseKey(IntPtr key);

    static void Check(int result) {
        if (result != 0) throw new IOException("Lane registry operation failed (Windows error " + result + ").");
    }
    public static Tuple<IntPtr, int> Create(IntPtr parent, string name, int access) {
        IntPtr key;
        int disposition;
        Check(RegCreateKeyExW(parent, name, 0, null, 0, access, IntPtr.Zero, out key, out disposition));
        return Tuple.Create(key, disposition);
    }
    public static string Read(IntPtr key, string name) {
        int type, value, size = 4;
        int result = RegQueryValueExW(key, name, IntPtr.Zero, out type, out value, ref size);
        if (result == 2) return "absent";
        Check(result);
        return type == 4 && size == 4 ? "DWord:" + value.ToString() : "unexpected";
    }
    public static void Set(IntPtr key, string name, int value) {
        Check(RegSetValueExW(key, name, 0, 4, ref value, 4));
    }
    public static void Close(IntPtr key) { Check(RegCloseKey(key)); }
}

public static class LaneSocket {
    [DllImport("iphlpapi.dll")]
    static extern int GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int kind, uint reserved);

    sealed class Row {
        public IPAddress Local, Remote;
        public int LocalPort, RemotePort, Pid, State;
    }

    static int Port(byte[] table, int offset) { return (table[offset] << 8) + table[offset + 1]; }
    static IPAddress Address(byte[] table, int offset, int length) {
        byte[] bytes = new byte[length];
        Buffer.BlockCopy(table, offset, bytes, 0, length);
        var address = new IPAddress(bytes);
        return address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address;
    }
    static List<Row> Rows(int family) {
        int size = 0;
        int result = GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, 5, 0);
        if (result != 122 || size < 4 || size > 8388608) throw new IOException("Could not size the TCP owner table.");
        var memory = Marshal.AllocHGlobal(size);
        try {
            result = GetExtendedTcpTable(memory, ref size, false, family, 5, 0);
            if (result == 122) return null;
            if (result != 0) throw new IOException("TCP owner table failed (Windows error " + result + ").");
            int count = Marshal.ReadInt32(memory);
            bool ipv4 = family == 2;
            int width = ipv4 ? 24 : 56;
            if (count < 0 || count > (size - 4) / width) throw new IOException("Invalid TCP owner table.");
            byte[] bytes = new byte[4 + count * width];
            Marshal.Copy(memory, bytes, 0, bytes.Length);
            var rows = new List<Row>(count);
            for (int o = 4; o < bytes.Length; o += width) {
                rows.Add(new Row {
                    Local = Address(bytes, o + (ipv4 ? 4 : 0), ipv4 ? 4 : 16),
                    Remote = Address(bytes, o + (ipv4 ? 12 : 24), ipv4 ? 4 : 16),
                    LocalPort = Port(bytes, o + (ipv4 ? 8 : 20)),
                    RemotePort = Port(bytes, o + (ipv4 ? 16 : 44)),
                    Pid = BitConverter.ToInt32(bytes, o + (ipv4 ? 20 : 52)),
                    State = BitConverter.ToInt32(bytes, o + (ipv4 ? 0 : 48))
                });
            }
            return rows;
        } finally { Marshal.FreeHGlobal(memory); }
    }

    static List<Row> ReadTable() {
        for (int i = 0; i < 3; i++) {
            var rows = Rows(2);
            var v6 = Rows(23);
            if (rows != null && v6 != null) { rows.AddRange(v6); return rows; }
        }
        throw new IOException("The TCP owner table changed too quickly to verify.");
    }

    public static void AssertFree(int port) {
        foreach (var row in ReadTable())
            if (row.State == 2 && row.LocalPort == port) throw new IOException("The selected lane port is already listening.");
        using (var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp)) {
            socket.ExclusiveAddressUse = true;
            socket.Bind(new IPEndPoint(IPAddress.Any, port));
        }
    }

    static bool Owns(List<Row> rows, int port, int pid, IPEndPoint peer, bool open = false) {
        int listeners = 0, accepted = 0;
        foreach (var row in rows) {
            if (row.LocalPort != port) continue;
            if (row.State == 2 && (row.Local.Equals(IPAddress.Any) || row.Local.Equals(IPAddress.IPv6Any) ||
                                  row.Local.Equals(IPAddress.Loopback))) {
                if (row.Pid != pid) return false;
                listeners++;
            }
            if (peer != null && (row.State == 5 || row.State == 8 || (!open && row.State == 9)) &&
                row.Local.Equals(IPAddress.Loopback) && row.Remote.Equals(peer.Address) && row.RemotePort == peer.Port) {
                if (row.Pid != pid) return false;
                accepted++;
            }
        }
        return listeners == 1 && (peer == null || accepted == 1);
    }

    static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    const string Space = @"[ \t\r\n]*";
    const string Running = @"""IsRunning""" + Space + ":" + Space + "true";
    const string Compiled = @"""ScriptsCompiled""" + Space + ":" + Space + "(?:true|false)";
    const string Comma = Space + "," + Space;
    static readonly Regex Affirmative = new Regex(@"\A" + Space + @"\{" + Space + "(?:" +
        Running + "(?:" + Comma + Compiled + ")?|" + Compiled + Comma + Running + ")" + Space + @"\}" + Space + @"\z");
    static byte[] Read(NetworkStream stream, int count, Stopwatch clock, long deadline) {
        var bytes = new byte[count];
        for (int offset = 0; offset < count;) {
            int left = (int)(deadline - clock.ElapsedMilliseconds);
            if (left <= 0) throw new IOException("NET API observation expired.");
            stream.ReadTimeout = left;
            int received = stream.Read(bytes, offset, count - offset);
            if (received == 0) throw new IOException("Incomplete NET API reply.");
            offset += received;
        }
        return bytes;
    }
    static string Frame(NetworkStream stream, Stopwatch clock, long deadline, int max) {
        int length = BitConverter.ToInt32(Read(stream, 4, clock, deadline), 0);
        if (length <= 0 || length > max) throw new IOException("Invalid NET API reply length.");
        return Utf8.GetString(Read(stream, length, clock, deadline));
    }

    public static bool Probe(int port, int pid, Func<bool> alive, Stopwatch clock, long deadline,
        Action<string, int, string, int> observe = null) {
        deadline = Math.Min(deadline, clock.ElapsedMilliseconds + 2000);
        if (!alive() || !Owns(ReadTable(), port, pid, null) || clock.ElapsedMilliseconds >= deadline || !alive()) return false;
        using (var client = new TcpClient(AddressFamily.InterNetwork)) {
            IPEndPoint local, peer;
            try {
                int left = (int)(deadline - clock.ElapsedMilliseconds);
                if (left <= 0) return false;
                var connected = client.ConnectAsync(IPAddress.Loopback, port);
                if (!connected.Wait(left)) return false;
                local = (IPEndPoint)client.Client.RemoteEndPoint;
                peer = (IPEndPoint)client.Client.LocalEndPoint;
                while (!Owns(ReadTable(), port, pid, peer)) {
                    if (clock.ElapsedMilliseconds >= deadline || client.Available != 0 || !alive()) return false;
                    Thread.Sleep(10);
                }
                if (client.Available != 0 || !alive()) return false;
                using (var request = new MemoryStream())
                using (var writer = new BinaryWriter(request)) {
                    writer.Write(1);
                    foreach (string text in new[] { "LaneBootstrap", "JsonRPC", "{\"APIFunc\":\"IsWorkbenchRunning\"}" }) {
                        byte[] bytes = Utf8.GetBytes(text);
                        writer.Write(bytes.Length);
                        writer.Write(bytes);
                    }
                    left = (int)(deadline - clock.ElapsedMilliseconds);
                    if (left <= 0 || !alive()) return false;
                    var stream = client.GetStream();
                    stream.WriteTimeout = left;
                    stream.Write(request.ToArray(), 0, (int)request.Length);
                    client.Client.Shutdown(SocketShutdown.Send);
                    if (Frame(stream, clock, deadline, 16) != "Ok") return false;
                    string reply = Frame(stream, clock, deadline, 4096);
                    if (!Affirmative.IsMatch(reply) || client.Available != 0 || clock.ElapsedMilliseconds >= deadline || !alive()) return false;
                    if (!Owns(ReadTable(), port, pid, peer, observe != null) || clock.ElapsedMilliseconds >= deadline || !alive())
                        return false;
                    if (observe == null) return true;
                    if (client.Client.Poll(0, SelectMode.SelectRead)) return false;
                }
            } catch (AggregateException e) {
                if (e.InnerException is SocketException) return false;
                throw;
            } catch (SocketException) { return false; }
              catch (IOException) { return false; }
              catch (DecoderFallbackException) { return false; }
            // Observer failures and lost evidence after acknowledgment are not ordinary probe misses.
            observe(local.Address.ToString(), local.Port, peer.Address.ToString(), peer.Port);
            if (clock.ElapsedMilliseconds >= deadline || !alive() ||
                !Owns(ReadTable(), port, pid, peer, true) || client.Client.Poll(0, SelectMode.SelectRead) ||
                clock.ElapsedMilliseconds >= deadline || !alive())
                throw new IOException("The owned NET API observation changed or expired during acknowledgment.");
            return true;
        }
    }
}
'@
}

function Get-LaneRegistryAdapter {
    @{
        Create = { param($parent, $name, $access) [LaneRegistry]::Create($parent, $name, $access) }
        Read = { param($key, $name) [LaneRegistry]::Read($key, $name) }
        Set = { param($key, $name, $value) [LaneRegistry]::Set($key, $name, $value) }
        Close = { param($key) [LaneRegistry]::Close($key) }
    }
}

function New-LaneRegistryKey([string]$Identity, $Registry, $Retained) {
    if ($Identity -cnotmatch '\ALane[2-9]Reforger Workbench\z') { throw 'Invalid fresh lane registry identity.' }
    $path = "Software\Bohemia Interactive\$Identity"
    $root = & $Registry.Create ([IntPtr](-2147483647)) $path 4
    $child = $null
    $keep = $false
    try {
        if ($root.Item2 -ne 1) { throw 'Lane registry identity was not newly created.' }
        $Retained.Add("HKCU\$path")
        $child = & $Registry.Create $root.Item1 'Workbench' 3
        if ($child.Item2 -ne 1) { throw 'Lane Workbench subkey was not newly created.' }
        $Retained.Add("HKCU\$path\Workbench")
        $keep = $true
        @{ Disposition = 1; Handle = @{ Root = $root.Item1; Branch = $child.Item1 } }
    } finally {
        if (-not $keep) {
            try { if ($child) { & $Registry.Close $child.Item1 } }
            finally { & $Registry.Close $root.Item1 }
        }
    }
}

function Close-LaneRegistryKey($Key, $Registry) {
    try { & $Registry.Close $Key.Branch }
    finally { & $Registry.Close $Key.Root }
}

function Read-LaneRegistryKey($Key, $Registry) {
    $portValue = & $Registry.Read $Key.Branch 'NetAPI_Port'
    $enabled = & $Registry.Read $Key.Branch 'NetAPI_Enabled'
    "$portValue $enabled"
}

function Set-LaneRegistryKey($Key, $Registry, [int]$Port) {
    & $Registry.Set $Key.Branch 'NetAPI_Port' $Port
    & $Registry.Set $Key.Branch 'NetAPI_Enabled' 1
}

function Assert-LaneImagePath($Folder, [string]$Name, [string]$ExpectedId) {
    $checked = Open-LaneFolder $Folder.Path $Folder.Id
    try {
        $entry = [Held]::Look($checked.Handle, $Name, $false)
        if ($entry[0] -cne 'file' -or $entry[1] -cne $ExpectedId -or $entry[2] -cne '1') {
            throw 'The verified executable path or link count changed.'
        }
    } finally { [Held]::Release($checked.Handle) }
}

function Write-NewLaneFile($Folder, [string]$Name, [byte[]]$Bytes, [scriptblock]$BeforePublish, [switch]$Identify) {
    [Held]::Stage($Folder.Handle)
    try {
        for ($i = 0; $i -lt $Bytes.Length; $i += $count) {
            $count = [Math]::Min(4194304, $Bytes.Length - $i)
            $chunk = [byte[]]::new($count)
            [Array]::Copy($Bytes, $i, $chunk, 0, $count)
            [Held]::Fill($Folder.Handle, $chunk)
        }
        if ($BeforePublish) { & $BeforePublish }
    } catch {
        [Held]::Abandon($Folder.Handle)
        throw
    }
    $published = [Held]::Publish($Folder.Handle, $Name, $false, 0, 0)
    if ($published -ceq 'taken') { throw "Lane output already exists: '$Name'." }
    try {
        if ($Identify) { $id = [Held]::Look($Folder.Handle, $Name, $false)[1] }
        $actual = [Held]::Inspect($Folder.Handle, $Name, $true)
        if ($actual[0] -ne $Bytes.Length -or $actual[1] -ine (Get-LaneBytesSha256 $Bytes)) {
            throw 'Lane output readback did not match.'
        }
        if ($Identify) {
            Assert-LaneImagePath $Folder $Name $id
            return @{ Id = $id; Digest = $actual[1] }
        }
    } catch {
        throw "Published but could not verify '$(Join-Path $Folder.Path $Name)': $($_.Exception.Message)"
    }
    return $actual[1]
}

function Get-LaneSupport([string]$Path, $Folder, [string]$Prefix = '') {
    foreach ($entry in ([IO.DirectoryInfo]::new($Path)).EnumerateFileSystemInfos()) {
        if ($entry.Attributes -band [IO.FileAttributes]::Directory) {
            if (-not $Prefix) { continue }
            $sub = Open-LaneFolder $entry.FullName $Folder.Id
            try {
                $relative = "$Prefix$($entry.Name)"
                @{ Path = $relative; Directory = $true }
                Get-LaneSupport $entry.FullName $sub "$relative\"
            } finally { [Held]::Release($sub.Handle) }
        } elseif ($Prefix -or $entry.Name -ine 'ArmaReforgerWorkbenchSteamDiag.exe') {
            @{ Path = "$Prefix$($entry.Name)"; Bytes = (Read-LaneFile $Folder $entry.Name) }
        }
    }
    if (-not $Prefix) {
        foreach ($required in 'addons', 'platforms', 'licenses') {
            $subPath = Join-Path $Path $required
            $sub = Open-LaneFolder $subPath $Folder.Id
            try {
                @{ Path = $required; Directory = $true }
                Get-LaneSupport $subPath $sub "$required\"
            } finally { [Held]::Release($sub.Handle) }
        }
    }
}

function Confirm-LaneBootstrapEvent([scriptblock]$Observer, [hashtable]$Record) {
    $observerErrors = @()
    $reply = @(Invoke-Command -ScriptBlock $Observer -ArgumentList ([pscustomobject]$Record) `
        -ErrorAction Stop -ErrorVariable observerErrors *>&1)
    if ($observerErrors.Count -or $reply.Count -ne 1 -or $reply[0] -isnot [bool] -or -not $reply[0]) {
        throw "Bootstrap observer did not acknowledge $($Record.Phase)."
    }
}

function Invoke-FreshLaneBootstrap($Ops, $Key, [int]$Port, [int]$WaitMs = 120000) {
    $expected = "DWord:$Port DWord:1"
    $null = & $Ops.Seed $Key
    if ((& $Ops.Read $Key) -cne $expected) { throw 'Could not verify the seeded lane key.' }
    for ($attempt = 1; $attempt -le 2; $attempt++) {
        $process = & $Ops.Start $attempt
        if ($null -eq $process.Handle -or $process.Pid -le 0) { throw 'Start did not return an owned process handle and PID.' }
        $kept = $false
        $dropped = $false
        try {
            $deadline = (& $Ops.Now) + $WaitMs
            while ((& $Ops.Now) -lt $deadline) {
                if (-not (& $Ops.Alive $process.Handle)) { throw 'The owned Workbench exited before verification.' }
                if ((& $Ops.Now) -ge $deadline) { break }
                $state = & $Ops.Read $Key
                if ((& $Ops.Now) -ge $deadline) { break }
                if (-not (& $Ops.Alive $process.Handle)) { throw 'The owned Workbench exited during verification.' }
                if ($null -eq $state) { throw 'The owned lane key disappeared.' }
                if ($state -ceq 'absent absent') {
                    if ($attempt -ne 1) { throw 'The retry dropped the lane values again.' }
                    $dropped = $true
                    break
                }
                if ($state -ceq $expected) {
                    $observation = & $Ops.Probe $deadline $process
                    if ((& $Ops.Now) -ge $deadline) { break }
                    if (-not (& $Ops.Alive $process.Handle)) { throw 'The owned Workbench exited during the NET API probe.' }
                    if ($observation.Pid -eq $process.Pid -and $observation.IsRunning -is [bool] -and $observation.IsRunning) {
                        if ((& $Ops.Now) -ge $deadline) { break }
                        $after = & $Ops.Read $Key
                        if ((& $Ops.Now) -ge $deadline) { break }
                        if ($after -cne $expected -or -not (& $Ops.Alive $process.Handle)) { throw 'The lane changed during the NET API probe.' }
                        $kept = $true
                        break
                    }
                }
                $null = & $Ops.Pause
            }
            if (-not ($kept -or $dropped)) { throw 'Timed out without verifying a drop or an owned NET API listener.' }
        } finally {
            $null = & $Ops.Stop $process.Handle
        }
        if ($kept) {
            if ((& $Ops.Read $Key) -cne $expected) { throw 'The lane key changed after the verified Workbench exited.' }
            return
        }
        if ((& $Ops.Read $Key) -cne 'absent absent') { throw 'The lane key changed before retry.' }
        $null = & $Ops.Seed $Key
        if ((& $Ops.Read $Key) -cne $expected) { throw 'Could not verify the reseeded lane key.' }
    }
}

function Get-LaneConfig([string]$Lane, [string]$Exe, [int]$Port, [string]$LanesFile) {
    $entry = @{ "W$Lane" = @{ exe = $Exe; netApiPort = $Port; identity = "Lane${Lane}Reforger Workbench" } }
    if (-not $LanesFile) { $LanesFile = 'C:\REPLACE-ME\workbench-lanes.json' }
    @{
        Entry = ConvertTo-Json -InputObject $entry -Depth 4
        Stdio = ConvertTo-Json -Depth 6 -InputObject @{ mcpServers = @{ "enfusion-mcp-W$Lane" = @{
            command = 'cmd'; args = @('/c', 'enfusion-mcp-syykont')
            env = @{ ENFUSION_WORKBENCH_LANE = "W$Lane"; ENFUSION_LANES_FILE = $LanesFile }
        } } }
        Instructions = 'Without -LanesFile, merge this entry into your lanes file manually and replace the placeholder with its absolute path.'
    }
}

function Get-LaneConfigSnapshot($Folder, [string]$Name) {
    $status = [Held]::Inspect($Folder.Handle, $Name, $false)
    if ($status.Count -eq 0) { throw 'The original lanes file disappeared.' }
    if ([long]$status[0] -gt 65536) { throw 'The original lanes file exceeds 64 KiB.' }
    $entry = [Held]::Look($Folder.Handle, $Name, $true)
    if ($entry[0] -cne 'file' -or $entry[2] -cne '1') { throw 'Expected a regular single-link lanes file.' }
    $bytes = [Convert]::FromBase64String($entry[3])
    if ($bytes.Length -ne [long]$status[0]) { throw 'The original lanes file changed size.' }
    @{ Id = $entry[1]; Size = $bytes.Length; Digest = (Get-LaneBytesSha256 $bytes); Encoded = $entry[3] }
}

function Assert-LaneConfigSnapshot($Folder, [string]$Name, $Snapshot) {
    $checked = Open-LaneFolder $Folder.Path $Folder.Id
    try {
        $actual = Get-LaneConfigSnapshot $checked $Name
        if ($actual.Id -cne $Snapshot.Id -or $actual.Size -ne $Snapshot.Size -or $actual.Digest -cne $Snapshot.Digest) {
            throw 'The original lanes file changed. It was not overwritten.'
        }
    } finally { [Held]::Release($checked.Handle) }
}

function Merge-LaneConfig($Snapshot, [string]$Entry, [string]$Root) {
    $update = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Entry))
    $helper = Join-Path $Root 'dist\utils\lane-copy-files.js'
    $merged = @($Snapshot.Encoded, $update) | & node $helper --merge
    if ($LASTEXITCODE -ne 0 -or -not $merged) {
        throw 'Invalid UTF-8 lanes JSON, unsupported entry fields or conflicting lanes.'
    }
    return ,([Convert]::FromBase64String($merged))
}

function New-FreshLaneFiles {
    param(
        [string]$Lane, [string]$ToolsPath, [string]$GamePath, [string]$Destination,
        [int]$Port, [string]$LanesFile, [scriptblock]$PatchImage, [scriptblock]$ReserveIdentity,
        [scriptblock]$Initialize, [scriptblock]$CloseIdentity, [scriptblock]$Preflight,
        [string[]]$ExtraProtected, [string]$Root
    )
    if ($Lane -notmatch '\A[2-9]\z') { throw 'A lane number from 2 to 9 is required.' }
    if ($Port -eq 0) { $Port = 5774 + [int]$Lane }
    if ($Port -lt 1 -or $Port -gt 65535 -or $Port -eq 5775) { throw 'Invalid lane port; 5775 is reserved for stock Workbench.' }
    $ToolsPath = Get-LanePath $ToolsPath
    if (-not $GamePath) { $GamePath = Join-Path (Split-Path -LiteralPath $ToolsPath) 'Arma Reforger' }
    $GamePath = Get-LanePath $GamePath
    $Destination = Get-LanePath $Destination
    $protected = @($ToolsPath, $GamePath, $env:ENFUSION_WORKSHOP_PATH) + $ExtraProtected
    Assert-LaneOutput $Destination $protected
    if ($LanesFile) {
        $LanesFile = Get-LanePath $LanesFile
        Assert-LaneOutput $LanesFile ($protected + $Destination)
    }

    $folders = @{}
    $owned = [Collections.Generic.List[string]]::new()
    $reservation = $null
    $snapshot = $null
    try {
        $source = Open-LaneFolder (Join-Path $ToolsPath 'Workbench')
        $folders[':source'] = $source
        $stockName = 'ArmaReforgerWorkbenchSteamDiag.exe'
        $stock = Read-LaneFile $source $stockName
        $candidate = & $PatchImage $stock $Lane
        $destParent = Open-LaneFolder (Split-Path -LiteralPath $Destination)
        $folders[':parent'] = $destParent
        $destName = Split-Path -Leaf $Destination
        if ([Held]::Look($destParent.Handle, $destName, $false)[0] -cne 'missing') { throw 'Lane destination already exists.' }
        $exeName = "LaneW${Lane}Workbench.exe"
        $generated = $LanesFile
        if ($LanesFile) {
            $configParent = Open-LaneFolder (Split-Path -LiteralPath $LanesFile)
            $folders[':config'] = $configParent
            $configName = Split-Path -Leaf $LanesFile
            if ([Held]::Look($configParent.Handle, $configName, $false)[0] -cne 'missing') {
                $snapshot = Get-LaneConfigSnapshot $configParent $configName
                $outputName = "$([IO.Path]::GetFileNameWithoutExtension($configName))-with-W$Lane.json"
                $generated = Get-LanePath (Join-Path $configParent.Path $outputName)
                Assert-LaneOutput $generated ($protected + $Destination)
                if ([Held]::Look($configParent.Handle, $outputName, $false)[0] -cne 'missing') {
                    throw "Generated lanes file already exists: '$generated'."
                }
            } else {
                $outputName = $configName
            }
        }
        $config = Get-LaneConfig $Lane (Join-Path $Destination $exeName) $Port $generated
        $utf8 = [Text.UTF8Encoding]::new($false)
        $configBytes = if ($snapshot) { ,(Merge-LaneConfig $snapshot $config.Entry $Root) } else { ,($utf8.GetBytes($config.Entry)) }
        $support = @(Get-LaneSupport (Join-Path $ToolsPath 'Workbench') $source)
        if ($support.Path -contains $exeName -or $support.Path -contains 'lane.json') {
            throw 'A source support file conflicts with a managed lane output.'
        }
        if ($Preflight) { & $Preflight $GamePath $Port }
        $before = $owned.Count
        $reservation = & $ReserveIdentity "Lane${Lane}Reforger Workbench" $owned
        if ($reservation.Disposition -ne 1 -or $null -eq $reservation.Handle) {
            throw 'Lane registry identity was not newly created.'
        }
        if ($owned.Count -eq $before) { $owned.Add("HKCU\Software\Bohemia Interactive\Lane${Lane}Reforger Workbench") }
        $id = [Held]::Make($destParent.Handle, $destName)
        if (-not $id) { throw 'Lane destination became occupied.' }
        $owned.Add($Destination)
        $folders[''] = Open-LaneFolder $Destination "$($destParent.Id),$id"
        $managed = [ordered]@{}
        $image = Write-NewLaneFile $folders[''] $exeName $candidate -Identify
        $managed[$exeName] = $image.Digest
        $owned.Add((Join-Path $Destination $exeName))
        foreach ($item in $support) {
            $name = Split-Path -Leaf $item.Path
            $parent = [IO.Path]::GetDirectoryName($item.Path)
            $folder = $folders[$parent]
            $path = Join-Path $Destination $item.Path
            if ($item.Directory) {
                $id = [Held]::Make($folder.Handle, $name)
                if (-not $id) { throw "Lane support directory became occupied: '$path'." }
                $owned.Add($path)
                $folders[$item.Path] = Open-LaneFolder $path "$($folder.Id),$id"
            } else {
                $managed[$item.Path] = Write-NewLaneFile $folder $name $item.Bytes
                $owned.Add($path)
            }
        }
        $manifest = @{ lane = "W$Lane"; netApiPort = $Port; managed = $managed } | ConvertTo-Json -Depth 5
        $null = Write-NewLaneFile $folders[''] 'lane.json' ($utf8.GetBytes($manifest))
        $owned.Add((Join-Path $Destination 'lane.json'))
        if ($Initialize) {
            & $Initialize $folders[''] $exeName $image $reservation.Handle $Port $GamePath
        }
        if ($generated) {
            $check = if ($snapshot) { { Assert-LaneConfigSnapshot $configParent $configName $snapshot } }
            $null = Write-NewLaneFile $configParent $outputName $configBytes -BeforePublish $check
            $owned.Add($generated)
            if ($snapshot) { Assert-LaneConfigSnapshot $configParent $configName $snapshot }
            $bound = Open-LaneFolder $configParent.Path $configParent.Id
            try {
                $output = [Held]::Inspect($bound.Handle, $outputName, $true)
                if ($output[1] -ine (Get-LaneBytesSha256 $configBytes)) { throw 'The published lanes file changed.' }
            } finally { [Held]::Release($bound.Handle) }
        }
        @{ Sha256 = $image.Digest; Config = $config; Key = $reservation.Handle; LanesFile = $generated; OriginalLanesFile = $(if ($snapshot) { $LanesFile }) }
    } catch {
        if ($owned.Count) { throw "$($_.Exception.Message) Retained outputs: $($owned -join '; ')." }
        throw
    } finally {
        try { if ($CloseIdentity -and $reservation) { & $CloseIdentity $reservation.Handle } }
        finally { foreach ($folder in $folders.Values) { [Held]::Release($folder.Handle) } }
    }
}

function Assert-LaneNotRunning([string]$Name, [int]$Port) {
    $running = [Diagnostics.Process]::GetProcessesByName([IO.Path]::GetFileNameWithoutExtension($Name))
    try { if ($running.Count) { throw 'A process is already running with this lane executable name.' } }
    finally { foreach ($match in $running) { $match.Dispose() } }
    [LaneSocket]::AssertFree($Port)
}

function New-LaneChildEnvironment {
    $variables = [Collections.Generic.SortedDictionary[string, string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in [Environment]::GetEnvironmentVariables().GetEnumerator()) {
        $variables[[string]$entry.Key] = [string]$entry.Value
    }
    $variables['SteamAppId'] = '1874910'
    $variables['SteamGameId'] = '1874910'
    $block = ($variables.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join "`0"
    [Runtime.InteropServices.Marshal]::StringToHGlobalUni("$block`0")
}

function Invoke-LaneSetup {
    param(
        [string]$Lane, [string]$Destination, [string]$ToolsPath, [string]$GamePath,
        [string]$Gproj, [string]$AddonsDir, [string]$LanesFile, [int]$Port, [string]$Root,
        [scriptblock]$BootstrapObserver
    )
    if (-not [Environment]::Is64BitProcess) { throw 'Use 64-bit Windows PowerShell or PowerShell.' }
    if ([bool]$Gproj -ne [bool]$AddonsDir) { throw 'Specify both -Gproj and -AddonsDir, or omit both.' }
    $arguments = ''
    if ($Gproj) {
        $Gproj = Get-LanePath $Gproj
        $AddonsDir = Get-LanePath $AddonsDir
        if ($Gproj -inotmatch '\.gproj\z' -or $AddonsDir.Contains(',') -or
            -not $Gproj.StartsWith("$AddonsDir\", [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Use a .gproj inside the supplied addon search folder, without commas in the folder path.'
        }
        $protectedProjectRoots = @($ToolsPath, $GamePath, $env:ENFUSION_WORKSHOP_PATH)
        Assert-LaneOutput $Gproj $protectedProjectRoots
        $arguments = " -gproj `"$Gproj`" -addonsDir `"$AddonsDir`""
    }
    Import-LaneFileHolder $Root
    Import-LaneLaunch
    $registry = Get-LaneRegistryAdapter
    $inputs = @{}
    $prepare = {
        param($directory, $apiPort)
        Assert-LaneNotRunning "LaneW${Lane}Workbench.exe" $apiPort
        $inputs.Game = Open-LaneFolder $directory
        $gameExe = [Held]::Look($inputs.Game.Handle, 'ArmaReforgerSteam.exe', $false)
        if ($gameExe[0] -cne 'file' -or $gameExe[2] -cne '1') { throw 'GamePath must point at the installed Arma Reforger game folder.' }
        $inputs.GameId = $gameExe[1]
        if ($Gproj) {
            $inputs.Addons = Open-LaneFolder $AddonsDir
            $inputs.Project = Open-LaneFolder (Split-Path -LiteralPath $Gproj) $inputs.Addons.Id
            $project = [Held]::Look($inputs.Project.Handle, (Split-Path -Leaf $Gproj), $false)
            if ($project[0] -cne 'file' -or $project[2] -cne '1') { throw 'The supplied .gproj must be a regular single-link file.' }
            $inputs.ProjectId = $project[1]
        }
    }
    $initialize = {
        param($folder, $name, $image, $key, $apiPort, $directory)
        $path = Join-Path $folder.Path $name
        Assert-LaneImagePath $folder $name $image.Id
        $guard = [LaneLaunch+Image]::new($path, $image.Id, $image.Digest)
        $environment = [IntPtr]::Zero
        try {
            $environment = New-LaneChildEnvironment
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $ops = @{
                Now = { $clock.ElapsedMilliseconds }
                Pause = { Start-Sleep -Milliseconds 200 }
                Read = { param($ownedKey) Read-LaneRegistryKey $ownedKey $registry }
                Seed = { param($ownedKey) Set-LaneRegistryKey $ownedKey $registry $apiPort }
                Alive = { param($owner) $owner.Alive() }
                Stop = { param($owner) $owner.Dispose() }
                Start = {
                    param([int]$attempt)
                    Assert-LaneNotRunning $name $apiPort
                    $birth = @{}
                    $onSuspended = if ($BootstrapObserver) {
                        [Action[int,string,string,string,string]] {
                            param($childPid, $created, $path, $digest, $desktop)
                            $birth.Record = @{
                                Phase = 'Suspended'; Attempt = $attempt; ProcessId = $childPid
                                CreationFileTimeUtc = $created; ImagePath = $path; ImageSha256 = $digest
                                DesktopName = $desktop
                            }
                            Confirm-LaneBootstrapEvent $BootstrapObserver $birth.Record
                        }
                    }
                    $owner = $guard.Start($arguments, $directory, $environment, {
                        Assert-LaneImagePath $folder $name $image.Id
                        Assert-LaneImagePath $inputs.Game 'ArmaReforgerSteam.exe' $inputs.GameId
                        if ($Gproj) { Assert-LaneImagePath $inputs.Project (Split-Path -Leaf $Gproj) $inputs.ProjectId }
                    }, $onSuspended)
                    @{ Handle = $owner; Pid = $owner.Pid; Birth = $birth.Record }
                }
                Probe = {
                    param($deadline, $process)
                    $onListener = if ($BootstrapObserver) {
                        [Action[string,int,string,int]] {
                            param($localAddress, $localPort, $peerAddress, $peerPort)
                            $record = $process.Birth.Clone()
                            $record.Phase = 'ListenerVerified'
                            $record.LocalAddress = $localAddress
                            $record.LocalPort = $localPort
                            $record.PeerAddress = $peerAddress
                            $record.PeerPort = $peerPort
                            Confirm-LaneBootstrapEvent $BootstrapObserver $record
                        }
                    }
                    if ([LaneSocket]::Probe($apiPort, $process.Pid, { $process.Handle.Alive() }, $clock, $deadline, $onListener)) {
                        @{ Pid = $process.Pid; IsRunning = $true }
                    }
                }
            }
            Invoke-FreshLaneBootstrap $ops $key $apiPort
        } finally {
            [Runtime.InteropServices.Marshal]::FreeHGlobal($environment)
            $guard.Dispose()
        }
    }
    try {
        New-FreshLaneFiles -Lane $Lane -Destination $Destination -ToolsPath $ToolsPath -GamePath $GamePath -LanesFile $LanesFile `
            -Port $Port -Root $Root -ExtraProtected @($AddonsDir) -Preflight $prepare -Initialize $initialize `
            -PatchImage ${function:New-StockLaneImage} `
            -ReserveIdentity { param($identity, $retained) New-LaneRegistryKey $identity $registry $retained } `
            -CloseIdentity { param($key) Close-LaneRegistryKey $key $registry }
    } finally {
        foreach ($field in 'Project', 'Addons', 'Game') { if ($inputs[$field]) { [Held]::Release($inputs[$field].Handle) } }
    }
}

try {
    if ($PSBoundParameters.ContainsKey('Port') -and ($Port -lt 1 -or $Port -gt 65535 -or $Port -eq 5775)) {
        throw 'Invalid lane port; 5775 is reserved for stock Workbench.'
    }
    $result = Invoke-LaneSetup -Lane $Lane -Destination $Destination -ToolsPath $ToolsPath -GamePath $GamePath `
        -Gproj $Gproj -AddonsDir $AddonsDir -LanesFile $LanesFile -Port $Port -Root (Split-Path -Parent $PSScriptRoot) `
        -BootstrapObserver $BootstrapObserver
    "Verified the lane copy (SHA-256 $($result.Sha256)) and owned NET API reply. The bootstrap process is closed."
    if ($result.OriginalLanesFile) { "Original lanes file unchanged: $($result.OriginalLanesFile)" }
    if ($result.LanesFile) { "Use this lanes file: $($result.LanesFile)" }
    else { $result.Config.Instructions; $result.Config.Entry }
    $result.Config.Stdio
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
