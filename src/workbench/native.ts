import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { createHelper } from "../watchdog/win-helper.js";
import { psArgs } from "../watchdog/win-helper.js";
import type { workbenchOwnership } from "../utils/instances.js";
import { peBufferVersion } from "../utils/pe-version.js";

export interface NativeValue {
  name: string;
  rva: number;
  encoding: "ascii";
  expect: string;
}

export interface NativeProfile {
  exe: string;
  version: string;
  sha256: string;
  timeDateStamp: number;
  sizeOfImage: number;
  values: NativeValue[];
}

export interface Profiles {
  profiles: Map<string, NativeProfile>;
  bad: string[];
}

export const PROFILE_DIR = fileURLToPath(new URL("../../data/native/", import.meta.url));

const SHA256 = /^[0-9a-f]{64}$/i;
const VERSION = /^\d+(\.\d+){3}$/;
const MAX_EXPECT = 256;

const keysAre = (v: unknown, keys: string[]): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join() === [...keys].sort().join();
const uint32 = (v: unknown, min: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= 0xffff_ffff;

function checkProfile(p: unknown): NativeProfile | string {
  if (!keysAre(p, ["exe", "version", "sha256", "timeDateStamp", "sizeOfImage", "values"])) return "missing or extra field";
  if (typeof p.exe !== "string" || !p.exe) return "exe";
  if (typeof p.version !== "string" || !VERSION.test(p.version)) return "version";
  if (typeof p.sha256 !== "string" || !SHA256.test(p.sha256)) return "sha256";
  if (!uint32(p.timeDateStamp, 0)) return "timeDateStamp";
  if (!uint32(p.sizeOfImage, 1)) return "sizeOfImage";
  if (!Array.isArray(p.values) || p.values.length !== 1) return "values must hold exactly one entry";
  const v: unknown = p.values[0];
  if (!keysAre(v, ["name", "rva", "encoding", "expect"])) return "missing or extra field in a value";
  if (typeof v.name !== "string" || !v.name) return "name";
  if (!uint32(v.rva, 0)) return "rva";
  if (v.encoding !== "ascii") return "encoding";
  if (typeof v.expect !== "string" || !v.expect || v.expect.length > MAX_EXPECT || /[^\x00-\x7f]/.test(v.expect)) return "expect";
  if (v.rva > p.sizeOfImage - v.expect.length) return "rva plus length is past sizeOfImage";
  return p as unknown as NativeProfile;
}

export function loadProfiles(dir = PROFILE_DIR, files?: string[]): Profiles {
  const profiles = new Map<string, NativeProfile>();
  const bad: string[] = [];
  const seen = new Map<string, string[]>();
  try {
    files ??= readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".json")).sort();
  } catch {
    return { profiles, bad: ["the profile folder cannot be read"] };
  }
  for (const file of files) {
    let raw: unknown;
    let p: NativeProfile | string;
    try {
      raw = JSON.parse(readFileSync(join(dir, file), "utf-8"));
      p = checkProfile(raw);
    } catch {
      p = "not readable JSON";
    }
    const claimed = (raw as { sha256?: unknown } | null | undefined)?.sha256;
    if (typeof claimed === "string" && SHA256.test(claimed)) seen.set(claimed.toUpperCase(), [...(seen.get(claimed.toUpperCase()) ?? []), file]);
    if (typeof p === "string") bad.push(`${file}: ${p}`);
    else profiles.set(p.sha256.toUpperCase(), p);
  }
  for (const [hash, named] of seen) {
    if (named.length < 2) continue;
    profiles.delete(hash);
    for (const file of named) bad.push(`${file}: the same sha256 as another profile`);
  }
  return { profiles, bad };
}

export interface LaunchEvidence {
  exeSha256: string;
  exeVersion: string;
}

export interface EvidenceHold {
  confirm(pid: number, created: number): Promise<LaunchEvidence | undefined>;
  close(): void;
}

export const MAX_EVIDENCE_EXE_BYTES = 128 * 1024 * 1024;

export const EVIDENCE_HOLDER = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class EmcpEvidence {
  [StructLayout(LayoutKind.Sequential)] public struct ID { public ulong volume, low, high; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, out ID info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder path, ref uint length);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static SafeFileHandle Hold(string path) { return CreateFileW(path, 0x80000000, 1, IntPtr.Zero, 3, 0, IntPtr.Zero); }
  public static bool Runs(SafeFileHandle held, int pid, long created) {
    IntPtr process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return false;
    try {
      long c, e, k, u;
      if (!GetProcessTimes(process, out c, out e, out k, out u) || (c - 116444736000000000L) / 10000 != created) return false;
      var image = new StringBuilder(32768);
      uint length = 32768;
      if (!QueryFullProcessImageNameW(process, 0, image, ref length)) return false;
      using (var other = CreateFileW(image.ToString(), 0x80, 7, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
        ID a, b;
        return !other.IsInvalid && GetFileInformationByHandleEx(held, 18, out a, 24) && GetFileInformationByHandleEx(other, 18, out b, 24)
          && a.volume == b.volume && a.low == b.low && a.high == b.high;
      }
    } finally { CloseHandle(process); }
  }
}
'@
$path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))
$file = [EmcpEvidence]::Hold($path)
if ($file.IsInvalid) { exit 1 }
$stream = New-Object IO.FileStream($file, [IO.FileAccess]::Read)
try {
  if ($stream.Length -gt ${MAX_EVIDENCE_EXE_BYTES}) { exit 1 }
  $bytes = New-Object IO.MemoryStream
  $stream.CopyTo($bytes)
  $held = [Text.Encoding]::ASCII.GetBytes('held ' + [Convert]::ToBase64String($bytes.ToArray()) + [char]10)
  $out = [Console]::OpenStandardOutput()
  $out.Write($held, 0, $held.Length)
  $out.Flush()
  $line = [Console]::In.ReadLine()
  if ($line -match '^(\d+) (\d+)$') {
    [Console]::Out.WriteLine($(if ([EmcpEvidence]::Runs($file, [int]$Matches[1], [long]$Matches[2])) { 'same' } else { 'differs' }))
    [void][Console]::In.ReadLine()
  }
} finally { $stream.Dispose() }
`;

const HOLD_TIMEOUT_MS = 20_000;
const CONFIRM_TIMEOUT_MS = 10_000;

export async function holdLaunchEvidence(exe: string, script = EVIDENCE_HOLDER): Promise<EvidenceHold | undefined> {
  if (process.platform !== "win32") return undefined;
  try {
    const real = realpathSync.native(exe);
    const child = spawn("powershell", psArgs(script), { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const lines: string[] = [];
    let ended = false;
    let wake = () => {};
    child.on("error", () => ((ended = true), wake()));
    child.on("close", () => ((ended = true), wake()));
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", (l) => (lines.push(l), wake()));
    const next = async (ms: number) => {
      const timer = setTimeout(() => {
        ended = true;
        child.stdin.end();
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }, 1000).unref();
        wake();
      }, ms);
      while (!lines.length && !ended) await new Promise<void>((r) => (wake = r));
      clearTimeout(timer);
      return lines.shift();
    };
    const close = () => void child.stdin.end();
    child.stdin.write(`${Buffer.from(real, "utf-8").toString("base64")}\n`);
    const held = await next(HOLD_TIMEOUT_MS);
    const bytes = held?.startsWith("held ") ? Buffer.from(held.slice(5), "base64") : undefined;
    const version = bytes && peBufferVersion(bytes);
    if (!bytes || !version) {
      close();
      return undefined;
    }
    const hash = createHash("sha256").update(bytes).digest("hex").toUpperCase();
    return {
      async confirm(pid, created) {
        child.stdin.write(`${Math.trunc(pid)} ${Math.trunc(created)}\n`);
        return (await next(CONFIRM_TIMEOUT_MS)) === "same" ? { exeSha256: hash, exeVersion: version } : undefined;
      },
      close,
    };
  } catch {
    return undefined;
  }
}

export interface ProbeDeps {
  port: number;
  ownership: (port: number) => ReturnType<typeof workbenchOwnership>;
  battleye: () => string | undefined;
  helper: Pick<ReturnType<typeof createHelper>, "memprobe">;
  profiles: Profiles;
}

export async function probeWorkbench(d: ProbeDeps): Promise<{ ok: boolean; text: string }> {
  const ignored = d.profiles.bad.length ? `\nIgnored profile(s): ${d.profiles.bad.join("; ")}.` : "";
  const no = (text: string) => ({ ok: false, text: text + ignored });

  const o = await d.ownership(d.port);
  if (o.state === "none") return no(`not running: ${o.why}`);
  if (o.state !== "owned" || !o.pid || !o.proc) return no(`refused: ${o.why}`);
  const { exeSha256: sha, exeVersion: version } = o;
  if (typeof sha !== "string" || !SHA256.test(sha) || typeof version !== "string" || !VERSION.test(version)) {
    return no("refused: no launch evidence: restart Workbench through the MCP");
  }
  const profile = d.profiles.profiles.get(sha.toUpperCase());
  if (!profile) return no(`refused: unknown Workbench build (sha256 ${sha}, version ${version}): no native profile`);
  if (profile.version !== version) return no(`refused: profile mismatch (the launch record says version ${version}, the profile ${profile.version})`);

  const value = profile.values[0];
  const expect = Buffer.from(value.expect, "ascii");
  const r = await d.helper.memprobe(
    { pid: o.pid, created: o.proc.created, timeDateStamp: profile.timeDateStamp, sizeOfImage: profile.sizeOfImage, rva: value.rva, length: expect.length },
    d.battleye
  );
  if ("unavailable" in r) {
    const late = /did not answer|still waiting|time ran out/.test(r.unavailable);
    return no(`refused: ${late ? "timed out: " : ""}${r.unavailable}`);
  }
  if (typeof r.bytes !== "string" || !/^[0-9A-F]*$/i.test(r.bytes) || r.bytes.length !== 2 * expect.length) return no("refused: the helper reply holds no value");
  if (!Buffer.from(r.bytes, "hex").equals(expect)) return no(`attached, value mismatch at ${value.name}`);
  return {
    ok: true,
    text: `matched ${profile.version} (sha256 ${profile.sha256.slice(0, 8).toUpperCase()}...), attached read-only, ${value.name} at RVA 0x${value.rva.toString(16).toUpperCase()}: expected value read${ignored}`,
  };
}
