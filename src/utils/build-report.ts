import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { basename, dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.js";
import { git, gitFailure } from "../release/git.js";
import { attributesOf, hold, LinkRefused } from "./held-files.js";

type Tools = Map<string, string>;
type Build = { version: string; commit: string; builtAt: string; tools?: [string, string][] };
type RecordData = { host: string; pc: string; writtenAt: string; mcpJs: string; lanes: string[]; build: Build | null };

const MAX_RECORD = 64 * 1024;
const clone = fileURLToPath(new URL("../../", import.meta.url));
const clean = (s: string) => Array.from(s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")).slice(0, 80).join("").replace(/\|/g, "&#124;");
const object = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);
const allowed = (x: Record<string, unknown>, keys: string[]) => {
  if (Object.keys(x).some(k => !keys.includes(k))) throw new Error("unexpected field");
};
const strings = (x: Record<string, unknown>, keys: string[]) => {
  if (keys.some(k => typeof x[k] !== "string")) throw new Error("missing or invalid field");
};

function decodeRecord(bytes: Buffer): RecordData {
  if (bytes.length > MAX_RECORD) throw new Error("too large");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error("invalid UTF-8"); }
  let x: unknown;
  try { x = JSON.parse(text); }
  catch { throw new Error("invalid JSON"); }
  if (!object(x)) throw new Error("invalid record");
  allowed(x, ["host", "pc", "writtenAt", "mcpJs", "lanes", "build"]);
  strings(x, ["host", "pc", "writtenAt", "mcpJs"]);
  if (!Array.isArray(x.lanes) || !x.lanes.length || x.lanes.length > 16 ||
      x.lanes.some(l => typeof l !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(l)) ||
      new Set(x.lanes).size !== x.lanes.length) throw new Error("invalid lanes");
  if (x.build !== null) {
    if (!object(x.build)) throw new Error("missing or invalid build");
    allowed(x.build, ["version", "commit", "builtAt", "tools"]);
    strings(x.build, ["version", "commit", "builtAt"]);
    if (Object.hasOwn(x.build, "tools")) {
      const tools = x.build.tools;
      if (!Array.isArray(tools) || tools.some(t => !Array.isArray(t) || t.length !== 2 || t.some(s => typeof s !== "string"))) {
        throw new Error("invalid tools");
      }
      if (new Map(tools).size !== tools.length) throw new Error("duplicate tool");
    }
  }
  return x as RecordData;
}

const driveProbe = String.raw`
$ErrorActionPreference = 'Stop'
$drive = $env:EMCP_BUILD_REPORT_DRIVE
Add-Type @'
using System.Runtime.InteropServices;
using System.Text;
public static class BuildReportDrive {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
  public static extern uint QueryDosDevice(string drive, StringBuilder target, int capacity);
}
'@
$target = New-Object Text.StringBuilder 32768
if ([BuildReportDrive]::QueryDosDevice($drive, $target, $target.Capacity) -and
    $target.ToString().StartsWith('\Device\', [StringComparison]::OrdinalIgnoreCase) -and
    [IO.DriveInfo]::new($drive).DriveType -eq 'Fixed') { 'fixed local' }
`;

function fixedDrive(root: string): boolean {
  if (process.platform !== "win32" || !/^[a-z]:\\$/i.test(root)) return false;
  try {
    return execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", driveProbe], {
        env: { ...process.env, EMCP_BUILD_REPORT_DRIVE: root.slice(0, 2) },
        encoding: "utf8", windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
      }).trim() === "fixed local";
  } catch { return false; }
}

export async function readBuildRecord(path: string, localDrive = fixedDrive): Promise<RecordData | { error: string }> {
  try {
    const root = parse(path).root;
    if (/[<>:"|?*\x00-\x1f]/.test(path.slice(root.length)) ||
        path.slice(root.length).split(/[\\/]/).some(p => /[. ]$/.test(p)) ||
        !localDrive(root)) return { error: "path not local" };
    const parent = await hold(dirname(path));
    if (!parent) throw new Error("missing");
    try {
      const attrs = await attributesOf(path);
      if (attrs === undefined) throw new Error("missing");
      if (attrs & 0x400) throw new Error("path not local");
      if (attrs & 0x10) throw new Error("not a regular file");
      if (lstatSync(path).size > MAX_RECORD) throw new Error("too large");
      const file = await parent.look(basename(path), true);
      if (file.kind !== "file") throw new Error(file.kind === "missing" ? "missing" : "path not local");
      return decodeRecord(file.data);
    } finally { await parent.release(); }
  } catch (e) {
    if (e instanceof LinkRefused) return { error: "path not local" };
    if ((e as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT") return { error: "missing" };
    const message = e instanceof Error ? e.message : "";
    return { error: /^(?:path not local|missing|not a regular file|too large|invalid UTF-8|invalid JSON|invalid record|unexpected field|missing or invalid (?:field|build)|invalid lanes|invalid tools|duplicate tool)$/.test(message) ? message : "unreadable" };
  }
}

export function parseToolTable(src: string): Tools | undefined {
  const block = /^export const TOOL_TABLE: readonly Readonly<ToolClass>\[\] = Object\.freeze\(\r?\n  \(\r?\n    \[\r?\n([\s\S]*?)^    \] as \[string, LaneClass \| `lifted: \$\{LiftedWrites\}`, string\?\]\[\]\r?$/m.exec(src);
  if (!block) return;
  const tools: Tools = new Map();
  for (const line of block[1].split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = /^      \["([a-z0-9_]+)", "(none|read|acting|lifted: (?:net only|writes files|own check))"(?:, (?:"(?:[^"\\]|\\.)*"|[A-Z][A-Z0-9_]*))?\],$/.exec(line);
    if (!row || tools.has(row[1])) return;
    tools.set(row[1], row[2]);
  }
  return tools.size ? tools : undefined;
}

const release = (s: unknown) => typeof s === "string" && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(s) ? s : undefined;

function integration(ref: string) {
  const read = (...args: string[]) => {
    try { return { text: git(clone, ["--no-lazy-fetch", "-c", "protocol.allow=never", ...args]).trim() }; }
    catch (e) { return { why: `unavailable: ${clean(gitFailure(e))}` }; }
  };
  const resolved = read("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  const label = `- local integration ref ${clean(ref)}:`;
  const sha = resolved.text;
  if (!sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) {
    return { line: `${label} ${resolved.why ?? "unavailable: not a commit"}` };
  }
  const pkg = read("show", `${sha}:package.json`);
  let version: string | undefined;
  try { version = release(JSON.parse(pkg.text ?? "").version); } catch {}
  const table = read("show", `${sha}:src/http/allowlist.ts`);
  const tools = table.text === undefined ? undefined : parseToolTable(table.text);
  const date = read("log", "-1", "--format=%cI", sha);
  return {
    line: `${label} ${clean(version ?? "?")}+${clean(sha.slice(0, 8))}, committed ${date.text ? clean(date.text) : date.why ?? "unavailable: no date"}` +
      (version ? "" : `; version ${pkg.why ?? "unavailable: invalid package.json version"}`) +
      (table.why ? `; table ${table.why}` : ""),
    version, tools, resolved: true,
  };
}

function verdict(build: Build | null, ref: ReturnType<typeof integration> | undefined): string {
  if (ref && !ref.resolved) return " | UNVERIFIED (integration ref unavailable)";
  const version = release(build?.version);
  if (!version || build?.commit === "unknown" || build?.commit.endsWith("-dirty") ||
      (ref?.resolved && !ref.version)) return " | UNVERIFIED";
  if (ref?.version) {
    const base = ref.version.split(".").map(BigInt);
    const first = version.split(".").map((n, i) => BigInt(n) - base[i]).find(n => n !== 0n);
    if (first !== undefined && first < 0n) return " | BEHIND";
  }
  return "";
}

function differences(deployed: Tools, ref: Tools): string[] {
  return [...new Set([...deployed.keys(), ...ref.keys()])].sort().flatMap(name => {
    const old = ref.get(name), next = deployed.get(name), label = clean(name);
    return old === next ? [] : old === undefined ? [`+${label}`] :
      next === undefined ? [`-${label}`] : [`${label}: ${clean(old)} -> ${clean(next)}`];
  });
}

export async function buildReport(
  { buildRecords = [], integrationRef, laneNames }: Pick<Config, "buildRecords" | "integrationRef" | "laneNames">,
  localDrive = fixedDrive,
): Promise<string[]> {
  if (!buildRecords.length && !integrationRef) return ["- Build report not configured"];
  const lines: string[] = [];
  const ref = integrationRef ? integration(integrationRef) : undefined;
  if (ref) lines.push(ref.line);
  if (!buildRecords.length) return lines;

  lines.push("", "### last recorded on disk (not what running sessions loaded)");
  if (!laneNames) lines.push("- Lane inventory not checked");
  const records = [];
  const hosts = new Map<string, number>();
  const drives = new Map<string, boolean>();
  for (const path of buildRecords) {
    const record = await readBuildRecord(path, root => {
      const key = root.toLowerCase();
      if (!drives.has(key)) drives.set(key, localDrive(root));
      return drives.get(key)!;
    });
    if ("error" in record) {
      records.push({ error: `- ${clean(path)}: NOT RECORDED: ${record.error}` });
      continue;
    }
    const key = record.host.toLowerCase();
    hosts.set(key, (hosts.get(key) ?? 0) + 1);
    records.push({ record });
  }
  const diffs = new Map<string, string[]>();
  for (const result of records) {
    if (!result.record) { lines.push(result.error); continue; }
    const { pc, host, mcpJs, writtenAt, lanes, build } = result.record;
    const who = `${clean(pc)} (${clean(host)})`;
    const duplicate = (hosts.get(host.toLowerCase()) ?? 0) > 1 ? " | duplicate host" : "";
    lines.push(`- ${who}: MCP entry ${clean(mcpJs)}`);
    const id = build ? `${clean(build.version)}+${clean(build.commit)}` : "no build stamp";
    for (const lane of lanes) {
      lines.push(`- ${who} | ${clean(lane)} | ${id}${build ? `, built ${clean(build.builtAt)}` : ""} | recorded ${clean(writtenAt)}${verdict(build, ref)}${duplicate}`);
    }
    for (const lane of laneNames ?? []) {
      if (!lanes.includes(lane)) lines.push(`- ${who} | ${clean(lane)}: NOT RECORDED: not in record${duplicate}`);
    }
    if (ref?.resolved && build) {
      const key = JSON.stringify([build.version, build.commit]);
      const diff = !ref.tools ? ["tool diff unavailable: unreadable at ref"] :
        !build.tools ? ["tool diff unavailable: not stamped"] : differences(new Map(build.tools), ref.tools);
      const previous = diffs.get(key);
      if (!previous) diffs.set(key, diff);
      else if (JSON.stringify(previous) !== JSON.stringify(diff)) diffs.set(key, ["tool diff unavailable: conflicting records"]);
    }
    if (ref?.resolved && !build) diffs.set("null", ["tool diff unavailable: not stamped"]);
  }
  for (const [key, diff] of diffs) {
    if (!diff.length) continue;
    const id: [string, string] | null = JSON.parse(key);
    lines.push(`- ${id ? `${clean(id[0])}+${clean(id[1])}` : "no build stamp"}:`, ...diff.map(line => `  ${line}`));
  }
  return lines;
}
