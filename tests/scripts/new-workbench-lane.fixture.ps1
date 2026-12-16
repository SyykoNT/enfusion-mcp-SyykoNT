param([string]$Case, [string]$Root)

$ErrorActionPreference = 'Stop'
$parseErrors = $null
$repo = [IO.Path]::GetFullPath("$PSScriptRoot\..\..")
$script = [Management.Automation.Language.Parser]::ParseFile(
    "$repo\scripts\new-workbench-lane.ps1", [ref]$null, [ref]$parseErrors)
if ($parseErrors) { throw ($parseErrors -join "`n") }
foreach ($statement in $script.EndBlock.Statements) {
    if ($statement -is [Management.Automation.Language.FunctionDefinitionAst]) {
        . ([scriptblock]::Create($statement.Extent.Text))
    }
}

function Assert-Equal($Actual, $Expected) {
    if ($Actual -cne $Expected) { throw "Expected '$Expected', got '$Actual'." }
}

function Assert-Refused([scriptblock]$Action, [string]$Message) {
    $emitted = @()
    try { & $Action | ForEach-Object { $emitted += ,$_ } }
    catch {
        Assert-Equal $emitted.Count 0
        if ($_.Exception.Message -notmatch $Message) { throw }
        return
    }
    throw 'Expected a refusal.'
}

function Convert-FixtureJunction([string]$Path, [string]$Target) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class LaneFixtureJunction {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(string p, uint a, uint s, IntPtr sec, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] i, int il, byte[] o, int ol, out int ret, IntPtr ov);
  public static void Set(string dir, byte[] data) {
    using (SafeFileHandle h = CreateFileW(dir, 0x100, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      int n;
      if (h.IsInvalid || !DeviceIoControl(h, 0x900A4, data, data.Length, null, 0, out n, IntPtr.Zero))
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
  }
}
'@
    $sub = [Text.Encoding]::Unicode.GetBytes("\??\$Target")
    $print = [Text.Encoding]::Unicode.GetBytes($Target)
    $m = [IO.MemoryStream]::new()
    $w = [IO.BinaryWriter]::new($m)
    $w.Write([uint32]2684354563); $w.Write([uint16](12 + $sub.Length + $print.Length)); $w.Write([uint16]0)
    $w.Write([uint16]0); $w.Write([uint16]$sub.Length); $w.Write([uint16]($sub.Length + 2)); $w.Write([uint16]$print.Length)
    $w.Write([byte[]]$sub); $w.Write([uint16]0); $w.Write([byte[]]$print); $w.Write([uint16]0)
    [LaneFixtureJunction]::Set($Path, $m.ToArray())
    $w.Dispose()
}

$ascii = [Text.Encoding]::ASCII
$text = '3|Arma Reforger Workbench|Z!|Arma Reforger Workbench'
$stock = $ascii.GetBytes($text)
$hash = (Get-FileHash -InputStream ([IO.MemoryStream]::new($stock))).Hash
$offsets = @(2, 29)

switch ($Case) {
    'patch' {
        foreach ($lane in 2, 9) {
            $candidate = New-LaneImage $stock $lane $hash $offsets
            Assert-Equal ($candidate -is [byte[]]) $true
            $expected = $ascii.GetBytes("3|Lane${lane}Reforger Workbench|Z!|Lane${lane}Reforger Workbench")
            Assert-Equal ([Convert]::ToBase64String($candidate)) ([Convert]::ToBase64String($expected))
            Assert-Equal ($ascii.GetString($stock)) $text
        }
    }
    'refuse' {
        Assert-Refused { New-StockLaneImage $stock 2 } 'Unsupported Workbench SHA-256'
        $wrong = $stock.Clone()
        $wrong[0] = 0
        Assert-Refused { New-LaneImage $wrong 2 $hash $offsets } 'Unsupported Workbench SHA-256'
        Assert-Refused { New-LaneImage $stock 2 $hash @(2, -1) } 'out of bounds'
        Assert-Refused { New-LaneImage $stock 2 $hash @(2, 30) } 'out of bounds'
        Assert-Refused { New-LaneImage $stock 2 $hash @(1, 29) } 'does not match'
        Assert-Refused { New-LaneImage $stock 2 $hash @(2, 2) } 'overlap'
        Assert-Refused { New-LaneImage $stock 2 $hash @(2) } 'layout'
        Assert-Refused { New-LaneImage $stock 2 $hash @(2, 29, 30) } 'layout'
        foreach ($lane in 1, 10, 2.5, '') {
            Assert-Refused { New-LaneImage $stock $lane $hash $offsets } 'lane number from 2 to 9'
        }
        $wrongCase = $stock.Clone()
        $wrongCase[29] = 97
        $wrongCaseHash = (Get-FileHash -InputStream ([IO.MemoryStream]::new($wrongCase))).Hash
        Assert-Refused { New-LaneImage $wrongCase 2 $wrongCaseHash $offsets } 'does not match at offset 29'
        Assert-Equal ($ascii.GetString($stock)) $text
    }
    { $_ -in 'write', 'print', 'unknown', 'occupied', 'existing-config', 'config-invalid', 'config-collision',
        'config-changed', 'config-changed-after', 'protected', 'link', 'substituted', 'occupied-key' } {
        Import-LaneFileHolder $repo
        $tools = Join-Path $Root 'tools'
        $source = Join-Path $tools 'Workbench'
        $output = Join-Path $Root 'output'
        $dest = Join-Path $output 'lane'
        $expectedExeName = 'LaneW{0}Workbench.exe' -f 2
        $expectedExe = "$dest\$expectedExeName"
        $config = Join-Path $output 'lanes.json'
        foreach ($dir in "$source\addons\test", "$source\platforms", "$source\licenses", $output) {
            [void][IO.Directory]::CreateDirectory($dir)
        }
        $stockPath = Join-Path $source 'ArmaReforgerWorkbenchSteamDiag.exe'
        [IO.File]::WriteAllBytes($stockPath, $stock)
        [IO.File]::WriteAllText("$source\platforms\fake.dll", 'qt')
        [IO.File]::WriteAllText("$source\licenses\fake.txt", 'license')
        [IO.File]::WriteAllText("$source\addons\test\fake.pak", 'addon')
        [IO.File]::WriteAllText("$source\top.dll", 'support')
        $calls = [Collections.Generic.List[string]]::new()
        $parameters = @{
            Lane = '2'; ToolsPath = $tools; Destination = $dest; LanesFile = $config; Root = $repo
            PatchImage = { param($bytes, $n) New-LaneImage $bytes $n $hash $offsets }
            ReserveIdentity = { param($identity) $calls.Add($identity); @{ Disposition = 1; Handle = 'owned-key' } }
        }
        switch ($Case) {
            { $_ -in 'write', 'print' } {
                if ($Case -eq 'print') { $parameters.Remove('LanesFile') }
                $result = New-FreshLaneFiles @parameters
                Assert-Equal $result.Key 'owned-key'
                Assert-Equal ([IO.File]::ReadAllText($expectedExe)) '3|Lane2Reforger Workbench|Z!|Lane2Reforger Workbench'
                Assert-Equal $result.Sha256 (Get-FileHash -LiteralPath $expectedExe).Hash.ToLowerInvariant()
                Assert-Equal ([IO.File]::ReadAllText("$dest\top.dll")) 'support'
                Assert-Equal ([IO.File]::ReadAllText("$dest\platforms\fake.dll")) 'qt'
                Assert-Equal ([IO.File]::ReadAllText("$dest\licenses\fake.txt")) 'license'
                Assert-Equal ([IO.File]::ReadAllText("$dest\addons\test\fake.pak")) 'addon'
                Assert-Equal (Get-Content -LiteralPath "$dest\lane.json" -Raw | ConvertFrom-Json).managed.$expectedExeName $result.Sha256
                $entry = $result.Config.Entry | ConvertFrom-Json
                $stdio = ($result.Config.Stdio | ConvertFrom-Json).mcpServers.'enfusion-mcp-W2'
                Assert-Equal $entry.W2.exe $expectedExe
                Assert-Equal $entry.W2.netApiPort 5776
                Assert-Equal $stdio.command 'cmd'
                Assert-Equal ($stdio.args -join ' ') '/c enfusion-mcp-syykont'
                Assert-Equal $stdio.env.ENFUSION_WORKBENCH_LANE 'W2'
                if ($Case -eq 'write') {
                    Assert-Equal $stdio.env.ENFUSION_LANES_FILE $config
                    Assert-Equal ([IO.File]::ReadAllText($config)) $result.Config.Entry
                } else {
                    Assert-Equal $stdio.env.ENFUSION_LANES_FILE 'C:\REPLACE-ME\workbench-lanes.json'
                    Assert-Equal ($result.Config.Instructions -match 'manually') $true
                    Assert-Equal ([IO.File]::Exists($config)) $false
                }
                Assert-Equal ($calls -join ',') 'Lane2Reforger Workbench'
            }
            'unknown' {
                $parameters.PatchImage = { param($bytes, $n) New-StockLaneImage $bytes $n }
                Assert-Refused { New-FreshLaneFiles @parameters } 'Unsupported Workbench SHA-256'
            }
            'occupied' {
                [void][IO.Directory]::CreateDirectory($dest)
                [IO.File]::WriteAllText("$dest\foreign.txt", 'foreign')
                Assert-Refused { New-FreshLaneFiles @parameters } 'destination already exists'
                Assert-Equal (@([IO.Directory]::GetFileSystemEntries($dest)).Count) 1
                Assert-Equal ([IO.File]::ReadAllText("$dest\foreign.txt")) 'foreign'
            }
            'existing-config' {
                $original = '{"W3":{"exe":"C:\\lanes\\w3.exe","identity":"Third","netApiPort":5777,"logsDir":"C:\\logs\\W3"}}'
                [IO.File]::WriteAllText($config, $original)
                $result = New-FreshLaneFiles @parameters
                $generated = Join-Path $output 'lanes-with-W2.json'
                Assert-Equal $result.LanesFile $generated
                Assert-Equal $result.OriginalLanesFile $config
                Assert-Equal ([IO.File]::ReadAllText($config)) $original
                $merged = [IO.File]::ReadAllText($generated) | ConvertFrom-Json
                Assert-Equal $merged.W2.exe $expectedExe
                Assert-Equal $merged.W3.exe 'C:\lanes\w3.exe'
                Assert-Equal $merged.W3.identity 'Third'
                Assert-Equal $merged.W3.netApiPort 5777
                Assert-Equal $merged.W3.logsDir 'C:\logs\W3'
                Assert-Equal (($result.Config.Stdio | ConvertFrom-Json).mcpServers.'enfusion-mcp-W2'.env.ENFUSION_LANES_FILE) $generated
            }
            'config-invalid' {
                foreach ($original in '[]', '{"W3":{"foreign":true}}',
                    '{"W3":{"exe":"C:\\w3.exe","netApiPort":5776}}',
                    '{"W3":{"exe":"C:\\w3.exe","netApiPort":5777},"W3":{}}',
                    '{"W3":{"exe":"C:\\w3.exe","netApiPort":5778,"netApiPort":5777}}',
                    '{"W3":{"exe":"C:\\w3.exe","netApiPort":5777},"W4":{"exe":"c:\\W3.exe","netApiPort":5778}}') {
                    [IO.File]::WriteAllText($config, $original)
                    Assert-Refused { New-FreshLaneFiles @parameters } 'Invalid UTF-8 lanes JSON'
                    Assert-Equal ([IO.File]::ReadAllText($config)) $original
                }
                [IO.File]::WriteAllBytes($config, [byte[]](0xff, 0xff))
                Assert-Refused { New-FreshLaneFiles @parameters } 'Invalid UTF-8 lanes JSON'
                Assert-Equal ([Convert]::ToBase64String([IO.File]::ReadAllBytes($config))) '//8='
            }
            'config-collision' {
                [IO.File]::WriteAllText($config, '{}')
                $sibling = Join-Path $output 'lanes-with-W2.json'
                [IO.File]::WriteAllText($sibling, 'foreign')
                Assert-Refused { New-FreshLaneFiles @parameters } 'Generated lanes file already exists'
                Assert-Equal ([IO.File]::ReadAllText($sibling)) 'foreign'
                Assert-Equal ([IO.File]::ReadAllText($config)) '{}'
            }
            { $_ -in 'config-changed', 'config-changed-after' } {
                $sourceConfig = $config
                [IO.File]::WriteAllText($sourceConfig, '{ }')
                $changed = "{`t}"
                if ($Case -ceq 'config-changed') {
                    $parameters.Initialize = { [IO.File]::WriteAllText($sourceConfig, $changed) }
                } else {
                    $realWrite = ${function:Write-NewLaneFile}
                    function Write-NewLaneFile($Folder, [string]$Name, [byte[]]$Bytes, [scriptblock]$BeforePublish, [switch]$Identify) {
                        & $realWrite @PSBoundParameters
                        if ($Name -eq 'lanes-with-W2.json') { [IO.File]::WriteAllText($sourceConfig, $changed) }
                    }
                }
                Assert-Refused { New-FreshLaneFiles @parameters } 'original lanes file changed.*not overwritten'
                Assert-Equal ([IO.File]::ReadAllText($sourceConfig)) $changed
                Assert-Equal ([IO.File]::Exists((Join-Path $output 'lanes-with-W2.json'))) ($Case -ceq 'config-changed-after')
            }
            'protected' {
                $game = Join-Path $Root 'game'
                [void][IO.Directory]::CreateDirectory($game)
                $parameters.GamePath = $game
                foreach ($path in "$tools\lane", "$game\lane", "$Root\steamapps\lane", "$Root\Arma Reforger\addons\lane") {
                    $parameters.Destination = $path
                    Assert-Refused { New-FreshLaneFiles @parameters } 'protected'
                    Assert-Equal ([IO.Directory]::Exists($path)) $false
                }
            }
            { $_ -in 'link', 'substituted' } {
                $foreign = Join-Path $Root 'foreign'
                [void][IO.Directory]::CreateDirectory($foreign)
                $parameters.Remove('LanesFile')
                if ($Case -eq 'link') {
                    [IO.Directory]::Delete($output)
                    $null = New-Item -ItemType Junction -Path $output -Target $foreign
                    Assert-Refused { New-FreshLaneFiles @parameters } 'reparse'
                } else {
                    $parameters.ReserveIdentity = {
                        Convert-FixtureJunction $output $foreign
                        $calls.Add('substituted')
                        @{ Disposition = 1; Handle = 'owned-key' }
                    }
                    Assert-Refused { New-FreshLaneFiles @parameters } 'could not be created.*Windows error'
                    Assert-Equal ($calls -join ',') 'substituted'
                    $calls.Clear()
                }
                Assert-Equal (@([IO.Directory]::GetFileSystemEntries($foreign)).Count) 0
            }
            'occupied-key' {
                $parameters.ReserveIdentity = { @{ Disposition = 2; Handle = 'replacement-key' } }
                Assert-Refused { New-FreshLaneFiles @parameters } 'not newly created'
            }
        }
        if ($Case -notin 'write', 'print', 'existing-config', 'config-changed', 'config-changed-after') {
            Assert-Equal $calls.Count 0
            if ($Case -ne 'occupied') { Assert-Equal ([IO.Directory]::Exists($dest)) $false }
            if ($Case -notin 'config-invalid', 'config-collision') { Assert-Equal ([IO.File]::Exists($config)) $false }
        }
        Assert-Equal ([IO.File]::ReadAllText($stockPath)) $text
    }
    { $_ -like 'boot-*' } {
        $fake = @{ Time = 0; Runs = 0; Active = ''; Seeds = 0; Reads = 0; Stopped = [Collections.Generic.List[string]]::new() }
        $want = 'DWord:5776 DWord:1'
        $ops = @{
            Now = { $fake.Time }
            Pause = { $fake.Time += 10 }
            Seed = { param($key) Assert-Equal $key 'owned-key'; Assert-Equal $fake.Active ''; $fake.Seeds++ }
            Start = { $fake.Runs++; $fake.Active = "owned-$($fake.Runs)"; @{ Handle = $fake.Active; Pid = 100 } }
            Stop = { param($owned) Assert-Equal $owned $fake.Active; $fake.Stopped.Add($owned); $fake.Active = '' }
            Alive = { param($owned) $owned -ceq $fake.Active -and -not $fake.Reused -and ($Case -ne 'boot-exited' -or -not $fake.Reads) }
            Probe = {
                param($deadline)
                $pidSeen = if ($Case -eq 'boot-foreign') { 101 } else { 100 }
                if ($Case -eq 'boot-reused-pid') { $fake.Reused = $true }
                @{ Pid = $pidSeen; IsRunning = ($Case -ne 'boot-no-reply') }
            }
            Read = {
                param($key)
                Assert-Equal $key 'owned-key'
                if ($Case -eq 'boot-recycled-key' -and $fake.Stopped.Count) { return $null }
                if ($fake.Active) {
                    $fake.Reads++
                    switch ($Case) {
                        'boot-missing' { return $null }
                        'boot-error' { throw 'Read failed.' }
                        'boot-late' { $fake.Time += 100; return 'absent absent' }
                        { $_ -in 'boot-drop', 'boot-recycled-key' } { if ($fake.Runs -eq 1) { return 'absent absent' } }
                    }
                }
                if ($Case -eq 'boot-drop' -and $fake.Runs -eq 1 -and $fake.Seeds -eq 1) { return 'absent absent' }
                $want
            }
        }
        switch ($Case) {
            'boot-kept' { Invoke-FreshLaneBootstrap $ops 'owned-key' 5776 30 }
            'boot-drop' { Invoke-FreshLaneBootstrap $ops 'owned-key' 5776 30 }
            'boot-recycled-key' { Assert-Refused { Invoke-FreshLaneBootstrap $ops 'owned-key' 5776 30 } 'key changed before retry' }
            'boot-missing' { Assert-Refused { Invoke-FreshLaneBootstrap $ops 'owned-key' 5776 30 } 'key disappeared' }
            'boot-error' { Assert-Refused { Invoke-FreshLaneBootstrap $ops 'owned-key' 5776 30 } 'Read failed' }
            'boot-late' { Assert-Refused { Invoke-FreshLaneBootstrap $ops 'owned-key' 5776 30 } 'Timed out' }
            'boot-foreign' { Assert-Refused { Invoke-FreshLaneBootstrap $ops 'owned-key' 5776 30 } 'Timed out' }
            'boot-no-reply' { Assert-Refused { Invoke-FreshLaneBootstrap $ops 'owned-key' 5776 30 } 'Timed out' }
            'boot-reused-pid' { Assert-Refused { Invoke-FreshLaneBootstrap $ops 'owned-key' 5776 30 } 'exited during the NET API probe' }
            'boot-exited' { Assert-Refused { Invoke-FreshLaneBootstrap $ops 'owned-key' 5776 30 } 'exited during' }
        }
        if ($Case -eq 'boot-drop') {
            Assert-Equal ($fake.Stopped -join ',') 'owned-1,owned-2'
            Assert-Equal $fake.Seeds 2
        } else {
            Assert-Equal ($fake.Stopped -join ',') 'owned-1'
            Assert-Equal $fake.Seeds 1
        }
    }
    default { throw "Unknown test case '$Case'." }
}
