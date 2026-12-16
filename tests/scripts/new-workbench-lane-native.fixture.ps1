param([string]$Case, [string]$Root, [string]$ExpectedJob)

$ErrorActionPreference = 'Stop'
if ($Case -like 'setup*' -and $env:EMCP_GRANTED_IMAGE_TESTS -notmatch '^[1-9][0-9]*$') {
    throw 'The native setup fixture requires EMCP_GRANTED_IMAGE_TESTS with a lock grant id.'
}
if ($Case -like 'setup-*' -and $ExpectedJob -and [Console]::ReadLine() -cne 'run') {
    throw 'Fixture host did not receive its placement acknowledgment.'
}
if ($Case -like 'setup-*') {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public sealed class LaneFixtureJob : SafeHandleZeroOrMinusOneIsInvalid {
    LaneFixtureJob() : base(true) {}
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long PerProcessTime, PerJobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern LaneFixtureJob CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern LaneFixtureJob OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(LaneFixtureJob job, int kind, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(LaneFixtureJob job, int kind, out ExtendedLimits limits, int size, IntPtr used);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(LaneFixtureJob job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr process, LaneFixtureJob job, out bool inJob);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern int GetProcessId(IntPtr process);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    protected override bool ReleaseHandle() { return CloseHandle(handle); }
    const int ExtendedLimitInformation = 9;
    const uint KillOnClose = 0x2000, Breakaway = 0x800, SilentBreakaway = 0x1000;
    static readonly int LimitSize = Marshal.SizeOf(typeof(ExtendedLimits));
    public static LaneFixtureJob Create(string name) {
        var job = CreateJobObject(IntPtr.Zero, name);
        if (job.IsInvalid) throw new Win32Exception();
        var limits = new ExtendedLimits();
        limits.Basic.Flags = KillOnClose;
        if (SetInformationJobObject(job, ExtendedLimitInformation, ref limits, LimitSize)) return job;
        var error = new Win32Exception();
        job.Dispose();
        throw error;
    }
    public static LaneFixtureJob OpenForQuery(string name) {
        var job = OpenJobObject(4, false, name);
        if (job.IsInvalid) throw new Win32Exception();
        return job;
    }
    public void AssertNoBreakaway() {
        ExtendedLimits limits;
        if (!QueryInformationJobObject(this, ExtendedLimitInformation, out limits, LimitSize, IntPtr.Zero))
            throw new Win32Exception();
        if ((limits.Basic.Flags & (Breakaway | SilentBreakaway)) != 0)
            throw new InvalidOperationException("Fixture job allows breakaway.");
    }
    public void PlaceHost(IntPtr host) {
        if (!AssignProcessToJobObject(this, host)) throw new Win32Exception();
    }
    public bool Contains(IntPtr process) {
        bool member;
        if (!IsProcessInJob(process, this, out member)) throw new Win32Exception();
        return member;
    }
    public static string CreationFileTimeUtc(IntPtr process) {
        long creation, exit, kernel, user;
        if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)) throw new Win32Exception();
        return creation.ToString(System.Globalization.CultureInfo.InvariantCulture);
    }
}
'@
    if (-not $ExpectedJob) {
        $name = 'Local\LaneFixture-' + [Guid]::NewGuid().ToString('N')
        $expected = [LaneFixtureJob]::Create($name)
        try {
            $expected.AssertNoBreakaway()
            $hostJob = $expected
            if ($Case -eq 'setup-job-missing') {
                $hostJob = [LaneFixtureJob]::Create("$name-other")
                $hostJob.AssertNoBreakaway()
            }
            $start = [Diagnostics.ProcessStartInfo]::new(
                (Join-Path $PSHOME 'powershell.exe'),
                "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Case $Case -Root `"$Root`" -ExpectedJob $name")
            $start.UseShellExecute = $false
            $start.CreateNoWindow = $true
            $start.RedirectStandardInput = $true
            $start.RedirectStandardOutput = $true
            $start.RedirectStandardError = $true
            $fixtureHost = [Diagnostics.Process]::Start($start)
            try {
                $stdout = $fixtureHost.StandardOutput.ReadToEndAsync()
                $stderr = $fixtureHost.StandardError.ReadToEndAsync()
                $hostJob.PlaceHost($fixtureHost.Handle)
                if (-not $hostJob.Contains($fixtureHost.Handle) -or
                    $expected.Contains($fixtureHost.Handle) -ne ($Case -ne 'setup-job-missing')) {
                    throw 'Fixture host placement did not match the test case.'
                }
                $fixtureHost.StandardInput.WriteLine('run')
                $fixtureHost.StandardInput.Close()
                if (-not $fixtureHost.WaitForExit(20000) -or -not $stdout.Wait(1000) -or -not $stderr.Wait(1000)) {
                    throw 'Fixture host or its output did not finish.'
                }
                if ($fixtureHost.ExitCode -ne 0 -or $stdout.Result -or $stderr.Result) {
                    throw "Fixture host exit $($fixtureHost.ExitCode): $($stdout.Result)$($stderr.Result)"
                }
            } finally {
                if (-not $fixtureHost.HasExited) {
                    $fixtureHost.Kill()
                    if (-not $fixtureHost.WaitForExit(1000)) { throw 'Fixture host did not exit.' }
                }
                $fixtureHost.Dispose()
            }
        } finally {
            if ($hostJob -and $hostJob -ne $expected) { $hostJob.Dispose() }
            $expected.Dispose()
        }
        return
    }
}

$repo = [IO.Path]::GetFullPath("$PSScriptRoot\..\..")
$errors = $null
$script = [Management.Automation.Language.Parser]::ParseFile(
    "$repo\scripts\new-workbench-lane.ps1", [ref]$null, [ref]$errors)
if ($errors) { throw ($errors -join "`n") }
foreach ($statement in $script.EndBlock.Statements) {
    if ($statement -is [Management.Automation.Language.FunctionDefinitionAst]) {
        . ([scriptblock]::Create($statement.Extent.Text))
    }
}

function Assert-Fails([scriptblock]$Call, [string]$Pattern) {
    try { $null = & $Call }
    catch {
        if ($_.Exception.ToString() -notmatch $Pattern) { throw }
        return
    }
    throw "Expected refusal: $Pattern"
}

if ($Case -eq 'image') {
    Import-LaneFileHolder $repo
    Import-LaneLaunch
    $name = 'benign.exe'
    $path = Join-Path $Root $name
    [IO.File]::Copy("$env:SystemRoot\System32\cmd.exe", $path)
    $folder = Open-LaneFolder $Root
    try {
        $entry = [Held]::Look($folder.Handle, $name, $false)
        $hash = [Held]::Inspect($folder.Handle, $name, $true)[1]
        Assert-Fails { [LaneLaunch+Image]::new($path, 'wrong-id', $hash) } 'identity'
        Assert-Fails { [LaneLaunch+Image]::new($path, $entry[1], ('0' * 64)) } 'digest'
        $alias = Join-Path $Root 'alias.exe'
        $null = New-Item -ItemType HardLink -Path $alias -Target $path
        Assert-Fails { [LaneLaunch+Image]::new($path, $entry[1], $hash) } 'link count'
        [IO.File]::Delete($alias)
        $guard = [LaneLaunch+Image]::new($path, $entry[1], $hash)
        try {
            Assert-Fails { [IO.File]::Open($path, 'Open', 'Write', 'ReadWrite').Dispose() } 'being used'
            Assert-Fails { [IO.File]::Move($path, "$path.moved") } 'being used|access.*denied'
            $child = $guard.Start(' /d /c exit 23', $Root, [IntPtr]::Zero, {
                Assert-LaneImagePath $folder $name $entry[1]
            })
            try {
                if ($child.Wait(3000) -ne 23) { throw 'Benign child did not return the expected status.' }
            } finally { $child.Dispose() }
        } finally { $guard.Dispose() }
    } finally { [Held]::Release($folder.Handle) }
} elseif ($Case -eq 'registry') {
    foreach ($scenario in 'occupied', 'inaccessible', 'child-occupied', 'deleted', 'fresh') {
        $retained = [Collections.Generic.List[string]]::new()
        $calls = [Collections.Generic.List[string]]::new()
        $registry = @{
            Create = {
                param($parent, $name, $access)
                $calls.Add("create:$parent,$name,$access")
                if ($scenario -eq 'inaccessible') { throw 'Access denied' }
                if ($name -eq 'Workbench') { return @{ Item1 = 18; Item2 = 1 + [int]($scenario -eq 'child-occupied') } }
                @{ Item1 = 17; Item2 = 1 + [int]($scenario -eq 'occupied') }
            }
            Close = { param($key) $calls.Add("close:$key") }
            Read = {
                param($key, $name)
                $calls.Add("read:$key,$name")
                if ($scenario -eq 'deleted') { throw 'Windows error 1018' }
                if ($name -eq 'NetAPI_Port') { 'DWord:5776' } else { 'DWord:1' }
            }
            Set = { param($key, $name, $value) $calls.Add("set:$key,$name,$value") }
        }
        $reserve = { New-LaneRegistryKey 'Lane2Reforger Workbench' $registry $retained }
        $expected = 'create:-2147483647,Software\Bohemia Interactive\Lane2Reforger Workbench,4'
        switch ($scenario) {
            'inaccessible' { Assert-Fails $reserve 'Access denied' }
            'occupied' { Assert-Fails $reserve 'not newly created'; $expected += '|close:17' }
            'child-occupied' {
                Assert-Fails $reserve 'subkey was not newly created'
                $expected += '|create:17,Workbench,3|close:18|close:17'
            }
            default {
                $reservation = & $reserve
                $expected += '|create:17,Workbench,3'
                if ($scenario -eq 'deleted') {
                    Assert-Fails { Read-LaneRegistryKey $reservation.Handle $registry } '1018'
                    $expected += '|read:18,NetAPI_Port'
                } else {
                    Set-LaneRegistryKey $reservation.Handle $registry 5776
                    if ((Read-LaneRegistryKey $reservation.Handle $registry) -cne 'DWord:5776 DWord:1') { throw 'Wrong DWORDs.' }
                    $expected += '|set:18,NetAPI_Port,5776|set:18,NetAPI_Enabled,1|read:18,NetAPI_Port|read:18,NetAPI_Enabled'
                }
                Close-LaneRegistryKey $reservation.Handle $registry
                $expected += '|close:18|close:17'
            }
        }
        if (($calls -join '|') -cne $expected) { throw "Wrong registry call sequence for ${scenario}: $($calls -join '|')" }
    }
} elseif ($Case -eq 'socket') {
    Import-LaneLaunch
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading.Tasks;
public sealed class LaneSocketFixture : IDisposable {
    readonly TcpListener listener;
    public int Port { get { return ((IPEndPoint)listener.LocalEndpoint).Port; } }
    public bool Pending() { return listener.Pending(); }
    public bool Asked;
    public LaneSocketFixture() {
        listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
    }
    public Task Serve(string status, string reply, bool late, bool close) {
        return Task.Run(() => {
            using (var client = listener.AcceptTcpClient())
            using (var stream = client.GetStream())
            using (var request = new MemoryStream()) {
                stream.ReadTimeout = 2000;
                stream.CopyTo(request);
                using (var reader = new BinaryReader(new MemoryStream(request.ToArray()))) {
                    if (reader.ReadInt32() != 1) throw new Exception("Wrong NET API message kind.");
                    Func<string> frame = () => Encoding.UTF8.GetString(reader.ReadBytes(reader.ReadInt32()));
                    if (frame() != "LaneBootstrap" || frame() != "JsonRPC" ||
                        frame() != "{\"APIFunc\":\"IsWorkbenchRunning\"}" ||
                        reader.BaseStream.Position != reader.BaseStream.Length) throw new Exception("Wrong request.");
                }
                Asked = true;
                if (late) System.Threading.Thread.Sleep(2200);
                try {
                    foreach (string value in status == "Ok" ? new[] { status, reply } : new[] { status }) {
                        byte[] bytes = Encoding.UTF8.GetBytes(value);
                        stream.Write(BitConverter.GetBytes(bytes.Length), 0, 4);
                        stream.Write(bytes, 0, bytes.Length);
                    }
                } catch (IOException) { if (!late) throw; }
                // Keep the accepted row observable after the reply.
                if (!close && !late) System.Threading.Thread.Sleep(450);
            }
        });
    }
    public void Dispose() { listener.Stop(); }
}
'@
    foreach ($scenario in 'ok', 'wrong-owner', 'expired', 'negative-status', 'negative-json', 'malformed', 'gone', 'late', 'closed') {
        $local = [LaneSocketFixture]::new()
        try {
            Assert-Fails { [LaneSocket]::AssertFree($local.Port) } 'already listening'
            $bind = ($scenario -ne 'wrong-owner')
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $reply = switch ($scenario) {
                'negative-json' { '{"IsRunning":false}' }
                'malformed' { '{"IsRunning":false,"IsRunning":true}' }
                default { '{"IsRunning":true,"ScriptsCompiled":true}' }
            }
            if ($bind -and $scenario -ne 'expired') {
                $status = if ($scenario -eq 'negative-status') { 'Error' } else { 'Ok' }
                $serve = $local.Serve($status, $reply, ($scenario -eq 'late'), ($scenario -eq 'closed'))
            }
            $expectedPid = if ($bind) { $PID } else { $PID + 1 }
            $deadline = if ($scenario -eq 'expired') { 0 } else { 2500 }
            $counter = @{ Calls = 0 }
            $ok = [LaneSocket]::Probe($local.Port, $expectedPid, {
                $counter.Calls++
                if ($scenario -eq 'closed' -and $local.Asked) {
                    if (-not $serve.Wait(1000)) { throw 'The accepted fixture socket did not close.' }
                    Start-Sleep -Milliseconds 70
                }
                $scenario -ne 'gone' -or $counter.Calls -lt 5
            }, $clock, $deadline)
            if ($ok -ne ($scenario -eq 'ok')) { throw "Unexpected socket observation: $scenario, observed $ok." }
            if (-not $bind -and $local.Pending()) { throw 'The probe connected to the foreign listener.' }
            if ($bind -and $scenario -ne 'expired') {
                try {
                    if (-not $serve.Wait(3000) -or -not $local.Asked) { throw 'Probe did not send the expected request.' }
                } catch { throw "Socket fixture ${scenario}: $($_.Exception.ToString())" }
            }
        } finally { $local.Dispose() }
    }
} elseif ($Case -like 'setup*') {
    $fixtureTools = Join-Path $Root 'tools'
    $fixtureGame = Join-Path $Root 'game'
    $fixtureAddons = Join-Path $Root 'projects'
    $fixtureProject = Join-Path $fixtureAddons 'addon.gproj'
    foreach ($folder in "$fixtureTools\Workbench\addons", "$fixtureTools\Workbench\licenses",
        "$fixtureTools\Workbench\platforms", $fixtureGame, $fixtureAddons) {
        $null = [IO.Directory]::CreateDirectory($folder)
    }
    [IO.File]::WriteAllText("$fixtureGame\ArmaReforgerSteam.exe", 'not an executable')
    [IO.File]::WriteAllText($fixtureProject, 'fake project')
    $benign = Join-Path $Root 'fixture.exe'
    Add-Type -OutputType ConsoleApplication -OutputAssembly $benign -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class SetupFixture {
    [DllImport("kernel32.dll")]
    static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")]
    static extern IntPtr GetThreadDesktop(uint threadId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr obj, int index, StringBuilder value, int bytes, out int needed);

    public static int Main(string[] args) {
        string root = Environment.GetEnvironmentVariable("EMCP_FIXTURE_ROOT");
        int pid = Process.GetCurrentProcess().Id;
        File.WriteAllText(Path.Combine(root, "entered-" + pid), "");
        if (Environment.GetEnvironmentVariable("SteamAppId") != "1874910" ||
            Environment.GetEnvironmentVariable("SteamGameId") != "1874910" ||
            !File.Exists("ArmaReforgerSteam.exe") || args.Length != 4 || args[0] != "-gproj" ||
            !File.Exists(args[1]) || args[2] != "-addonsDir" || !Directory.Exists(args[3])) return 13;
        string mode = Environment.GetEnvironmentVariable("EMCP_FIXTURE_MODE");
        if (mode == "retry") mode = File.ReadAllText(Path.Combine(root, "mode"));
        var desktop = new StringBuilder(128);
        int needed;
        if (!GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, desktop, 256, out needed)) return 14;
        File.WriteAllText(Path.Combine(root, "resumed-" + pid), desktop.ToString());
        if (mode == "drop") { Thread.Sleep(7000); return 15; }
        bool negative = mode == "retry";
        var listener = new TcpListener(IPAddress.Loopback, int.Parse(Environment.GetEnvironmentVariable("EMCP_FIXTURE_PORT")));
        listener.Start();
        while (true) {
            using (var client = listener.AcceptTcpClient())
            using (var stream = client.GetStream()) {
                if (stream.ReadByte() != 1) continue;
                var sink = new byte[512];
                while (stream.Read(sink, 0, sink.Length) != 0) {}
                using (var write = new BinaryWriter(stream)) {
                    var peer = (IPEndPoint)client.Client.RemoteEndPoint;
                    var local = (IPEndPoint)client.Client.LocalEndPoint;
                    File.WriteAllText(Path.Combine(root, "tuple"), local + "|" + peer);
                    foreach (var text in new[] { "Ok", negative ? "{\"IsRunning\":false}" : "{\"IsRunning\":true}" }) {
                        byte[] bytes = Encoding.UTF8.GetBytes(text);
                        write.Write(bytes.Length);
                        write.Write(bytes);
                    }
                    if (negative) File.WriteAllText(Path.Combine(root, "negative"), local + "|" + peer);
                    if (!negative && !String.IsNullOrEmpty(mode)) {
                        var timer = Stopwatch.StartNew();
                        while (!File.Exists(Path.Combine(root, "release")) && timer.ElapsedMilliseconds < 7000) Thread.Sleep(10);
                        if (mode == "owner-exit") return 16;
                    } else {
                        Thread.Sleep(400);
                    }
                }
            }
            if (!negative && mode == "peer-close") File.WriteAllText(Path.Combine(root, "closed"), "");
            negative = false;
        }
    }
}
'@
    $exe = "$fixtureTools\Workbench\ArmaReforgerWorkbenchSteamDiag.exe"
    [IO.File]::Copy($benign, $exe)
    $socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $socket.Start()
    $testPort = $socket.LocalEndpoint.Port
    $socket.Stop()
    $env:EMCP_FIXTURE_PORT = $testPort
    $env:EMCP_FIXTURE_ROOT = $Root
    $env:EMCP_FIXTURE_MODE = $Case.Substring(5).TrimStart('-')
    $fixtureRoot = $Root
    $registryState = @{ Values = @{}; Closed = @(); Seeds = 0 }
    $seen = [Collections.Generic.List[object]]::new()
    $children = [Collections.Generic.List[Diagnostics.Process]]::new()
    function New-StockLaneImage([byte[]]$Stock, [string]$Lane) { return ,$Stock }
    function Get-LaneRegistryAdapter {
        @{
            Create = {
                param($parent, $name, $access)
                if ($name -eq 'Workbench' -and $parent -eq 17) { return @{ Item1 = 18; Item2 = 1 } }
                if ($name -eq 'Software\Bohemia Interactive\Lane9Reforger Workbench') { return @{ Item1 = 17; Item2 = 1 } }
                throw 'Unexpected fake registry create.'
            }
            Read = {
                param($token, $name)
                if ($token -ne 18) { throw 'Wrong key.' }
                if ($Case -eq 'setup-retry' -and $registryState.Seeds -eq 1 -and $seen.Count -eq 1 -and
                    [IO.File]::Exists((Join-Path $fixtureRoot "resumed-$($seen[0].ProcessId)"))) { return 'absent' }
                "DWord:$($registryState.Values[$name])"
            }
            Set = {
                param($token, $name, $value)
                if ($token -ne 18) { throw 'Wrong key.' }
                if ($name -eq 'NetAPI_Port') {
                    if ($registryState.Seeds -ne 0 -and ($children.Count -ne 1 -or -not $children[0].HasExited)) {
                        throw 'Retry seed preceded initial exit.'
                    }
                    $registryState.Seeds++
                }
                $registryState.Values[$name] = $value
            }
            Close = { param($token) $registryState.Closed += $token }
        }
    }
    $destination = Join-Path $Root 'lane'
    $freshConfig = Join-Path $Root 'fresh.json'
    $digest = (Get-FileHash -LiteralPath $benign).Hash
    $expectedImage = Join-Path $destination ('LaneW{0}Workbench.exe' -f 9)
    $observer = if ($Case -ne 'setup') {
        $job = [LaneFixtureJob]::OpenForQuery($ExpectedJob)
        $job.AssertNoBreakaway()
        {
            param($event)
            $seen.Add($event)
            $fields = @('Phase', 'Attempt', 'ProcessId', 'CreationFileTimeUtc', 'ImagePath', 'ImageSha256', 'DesktopName')
            if ($event.Phase -ceq 'ListenerVerified') { $fields += 'LocalAddress', 'LocalPort', 'PeerAddress', 'PeerPort' }
            if ((($event.PSObject.Properties.Name | Sort-Object) -join ',') -cne (($fields | Sort-Object) -join ',') -or
                $event.Attempt -isnot [int] -or $event.ProcessId -isnot [int] -or
                $event.CreationFileTimeUtc -isnot [string] -or $event.CreationFileTimeUtc -cnotmatch '\A[0-9]+\z' -or
                $event.ImagePath -cne $expectedImage -or $event.ImageSha256 -cne $digest) {
                throw 'Wrong bootstrap event schema or image.'
            }
            $marker = Join-Path $Root "resumed-$($event.ProcessId)"
            if ($event.Phase -ceq 'Suspended') {
                $child = [Diagnostics.Process]::GetProcessById($event.ProcessId)
                $children.Add($child)
                if ([LaneFixtureJob]::GetProcessId($child.Handle) -ne $event.ProcessId -or
                    [LaneFixtureJob]::CreationFileTimeUtc($child.Handle) -cne $event.CreationFileTimeUtc -or
                    [IO.File]::Exists((Join-Path $Root "entered-$($event.ProcessId)")) -or
                    $event.Attempt -ne $children.Count -or
                    $event.Attempt -ne $registryState.Seeds) { throw 'Wrong or already resumed birth.' }
                if (-not $job.Contains($child.Handle)) {
                    if ($Case -ne 'setup-job-missing') { throw 'Fixture child did not inherit the expected job.' }
                    return $false
                }
                if ($Case -eq 'setup-job-missing') { throw 'Out-of-job fixture child inherited the expected job.' }
                if ($Case -eq 'setup-retry') {
                    if ($event.Attempt -eq 2 -and -not $children[0].HasExited) { throw 'Retry preceded initial exit.' }
                    $mode = if ($event.Attempt -eq 1) { 'drop' } else { 'retry' }
                    [IO.File]::WriteAllText((Join-Path $Root 'mode'), $mode)
                }
                switch ($Case) {
                    'setup-null' { return $null }
                    'setup-false' { return $false }
                    'setup-string' { return 'true' }
                    'setup-extra' { return $true, $true }
                    'setup-warning' { Write-Warning 'Extra fixture record.' }
                    'setup-error' { Write-Error 'Nonterminating fixture error.' -ErrorAction SilentlyContinue }
                    'setup-suspended-throw' { throw 'Suspended fixture threw.' }
                    'setup-image-changed' {
                        $null = New-Item -ItemType HardLink -Path (Join-Path $Root 'alias.exe') -Target $event.ImagePath
                    }
                }
                return $true
            }
            if ($event.Phase -cne 'ListenerVerified' -or $event.Attempt -ne $children.Count -or
                ($Case -eq 'setup-retry' -and -not [IO.File]::Exists((Join-Path $Root 'negative')))) {
                throw 'Wrong listener phase or attempt, or retry did not send a negative reply first.'
            }
            $birth = $seen[$seen.Count - 2]
            foreach ($field in $fields[1..6]) {
                if ($event.$field -cne $birth.$field) { throw "Listener changed birth field: $field" }
            }
            $child = $children[$event.Attempt - 1]
            $tuple = "$($event.LocalAddress):$($event.LocalPort)|$($event.PeerAddress):$($event.PeerPort)"
            if (-not $job.Contains($child.Handle) -or $child.HasExited -or
                [LaneFixtureJob]::GetProcessId($child.Handle) -ne $event.ProcessId -or
                [LaneFixtureJob]::CreationFileTimeUtc($child.Handle) -cne $event.CreationFileTimeUtc -or
                [IO.File]::ReadAllText($marker) -cne $event.DesktopName -or
                $event.LocalPort -isnot [int] -or $event.PeerPort -isnot [int] -or $event.LocalPort -ne $testPort -or
                $tuple -cne [IO.File]::ReadAllText((Join-Path $Root 'tuple')) -or
                ($Case -eq 'setup-retry' -and $tuple -ceq [IO.File]::ReadAllText((Join-Path $Root 'negative')))) {
                throw 'Wrong listener tuple, desktop or owner.'
            }
            $network = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
            if (-not ($network.GetActiveTcpConnections() | Where-Object {
                $_.State -in 'Established', 'CloseWait' -and "$($_.LocalEndPoint)|$($_.RemoteEndPoint)" -ceq $tuple
            })) { throw 'The fixture listener connection is no longer open.' }
            switch ($Case) {
                'setup-listener-false' { return $false }
                'setup-listener-throw' { throw [IO.IOException]::new('Listener fixture threw.') }
                'setup-owner-exit' {
                    [IO.File]::WriteAllText((Join-Path $Root 'release'), '')
                    if (-not $child.WaitForExit(1000)) { throw 'Fixture child did not exit.' }
                }
                'setup-peer-close' {
                    [IO.File]::WriteAllText((Join-Path $Root 'release'), '')
                    $wait = [Diagnostics.Stopwatch]::StartNew()
                    while (-not [IO.File]::Exists((Join-Path $Root 'closed'))) {
                        if ($wait.ElapsedMilliseconds -ge 1000) { throw 'Fixture peer did not close.' }
                        Start-Sleep -Milliseconds 10
                    }
                }
                'setup-deadline' { Start-Sleep -Milliseconds 2100 }
            }
            return $true
        }.GetNewClosure()
    }
    $expectedFailure = switch ($Case) {
        { $_ -in 'setup-job-missing','setup-null','setup-false','setup-string','setup-extra','setup-warning','setup-error' } {
            'did not acknowledge Suspended'
        }
        'setup-suspended-throw' { 'Suspended fixture threw' }
        'setup-image-changed' { 'link count changed' }
        'setup-listener-false' { 'did not acknowledge ListenerVerified' }
        'setup-listener-throw' { 'Listener fixture threw' }
        { $_ -in 'setup-peer-close','setup-owner-exit','setup-deadline' } { 'observation changed or expired during\s+acknowledgment' }
    }
    try {
        $observerArgs = @{}
        if ($observer) { $observerArgs.BootstrapObserver = $observer }
        $setup = {
            Invoke-LaneSetup -Lane 9 -ToolsPath $fixtureTools -GamePath $fixtureGame -Gproj $fixtureProject `
                -AddonsDir $fixtureAddons -Port $testPort -Destination $destination -LanesFile $freshConfig -Root $repo `
                @observerArgs
        }
        if ($expectedFailure) {
            Assert-Fails $setup $expectedFailure
            if ([IO.File]::Exists($freshConfig)) { throw 'Refused observer run published lanes JSON.' }
        } else {
            $fresh = @(& $setup)
            if ($fresh.Count -ne 1 -or $fresh[0].LanesFile -cne $freshConfig -or $fresh[0].Sha256 -ine $digest) {
                throw 'The wired setup did not return only the normal verified result.'
            }
        }
        $phases = switch ($Case) {
            'setup' { '' }
            'setup-retry' { 'Suspended,Suspended,ListenerVerified' }
            { $expectedFailure -match 'Suspended|link count' } { 'Suspended' }
            default { 'Suspended,ListenerVerified' }
        }
        if (($seen.Phase -join ',') -cne $phases) { throw "Wrong observer sequence: $($seen.Phase -join ',')." }
        foreach ($child in $children) {
            if (-not $child.HasExited -or ($phases -ceq 'Suspended' -and
                [IO.File]::Exists((Join-Path $Root "entered-$($child.Id)")))) { throw 'Refused child entered or survived.' }
        }
    } finally {
        foreach ($child in $children) { $child.Dispose() }
        if ($job) { $job.Dispose() }
    }
    $expectedSeeds = if ($Case -eq 'setup-retry') { 2 } else { 1 }
    if ($registryState.Seeds -ne $expectedSeeds) { throw 'Wrong number of bootstrap seeds.' }
    if (($registryState.Closed -join ',') -ne '18,17') { throw 'Owned fake registry handles were not closed.' }
    $listenerRows = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if ($listenerRows.Port -contains $testPort) { throw 'The wired setup did not stop its own child.' }
} else {
    throw "Unknown case '$Case'."
}
