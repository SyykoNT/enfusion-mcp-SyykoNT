import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readLaneEntry, type Config } from "../config.js";
import { netApiKey, netApiProblem, probe, STOCK_IDENTITY, type NetApiValues } from "../workbench/launch-preflight.js";
import { isStockImage } from "./workbench-image.js";

const DEFAULT_NET_API_PORT = 5775;
const STAMPS_FILE = fileURLToPath(new URL("../../data/stamps.json", import.meta.url));

export interface DataStamps { api?: string; wiki?: string }

export function readDataStamps(file = STAMPS_FILE): DataStamps {
  try {
    const j = JSON.parse(readFileSync(file, "utf-8"));
    return { ...(typeof j.api === "string" && { api: j.api }), ...(typeof j.wiki === "string" && { wiki: j.wiki }) };
  } catch {
    return {};
  }
}

const covers = (stamp: string, build: string) => build === stamp || build.startsWith(`${stamp}.`);

export function dataStampLines(tools: string | undefined, stamps: DataStamps, native: string[]): string[] {
  const line = (what: string, stamp: string | undefined) => {
    if (!stamp) return `⚠ ${what}: no build stamp`;
    if (!tools) return `- ${what}: built from game build ${stamp} (installed Tools build unknown)`;
    return covers(stamp, tools)
      ? `✅ ${what}: built from game build ${stamp}`
      : `⚠ ${what}: built from game build ${stamp}, which differs from the installed Tools build ${tools}; answers may miss or misname what changed`;
  };
  const nativeText = native.length ? native.join(", ") : "none";
  return [
    line("API index", stamps.api),
    line("Wiki snapshot", stamps.wiki),
    !tools || native.includes(tools)
      ? `- Native profile: ${nativeText}`
      : `⚠ Native profile: ${nativeText}; no profile for the installed Tools build ${tools}, so native reads are refused`,
  ];
}

type ReadNetApi = (key: string) => Promise<NetApiValues>;

async function keyLines(key: string | undefined, mcpPort: number | undefined, read: ReadNetApi, seen?: Set<number>): Promise<string> {
  if (!key) return `registry key unknown (no identity in the lanes file)${mcpPort === undefined ? "" : `; the lanes file gives port ${mcpPort}`}`;
  let v: NetApiValues;
  try {
    v = await read(key);
  } catch (e) {
    return `${key} could not be read (${e instanceof Error ? e.message.split("\n")[0] : String(e)})`;
  }
  const listen = v.port ?? DEFAULT_NET_API_PORT;
  seen?.add(listen);
  const problem = mcpPort === undefined ? (v.enabled === 1 ? undefined : netApiProblem(v, listen, key)) : netApiProblem(v, mcpPort, key);
  return `${key}\\NetAPI_Enabled = ${v.enabled ?? "absent"}, ${key}\\NetAPI_Port = ${v.port ?? `absent (default ${DEFAULT_NET_API_PORT})`}: ` +
    `${v.enabled === 1 ? `Workbench listens on ${listen}` : "Workbench does not listen"}${problem ? `. ⚠ ${problem}` : ""}`;
}

export async function netApiLines(
  config: Config,
  read: ReadNetApi = probe.netApi,
  lanesFile = process.env.ENFUSION_LANES_FILE,
  seen?: Set<number>,
): Promise<string[]> {
  seen?.add(config.workbenchPort);
  const lines: string[] = [];
  if (lanesFile && config.laneNames?.length) {
    for (const name of config.laneNames) {
      const self = name === config.lane;
      let text: string;
      try {
        const entry = readLaneEntry(lanesFile, name, () => config).entry!;
        seen?.add(entry.netApiPort);
        const identity = entry.identity ?? (isStockImage(entry.exe) ? STOCK_IDENTITY : undefined);
        text = await keyLines(netApiKey({ laneIdentity: identity, workbenchLaneExe: entry.exe }), self ? config.workbenchPort : entry.netApiPort, read, seen);
      } catch (e) {
        text = `lanes file entry could not be read (${(e as Error).message})`;
      }
      lines.push(`- Lane ${name}${self ? " (this MCP)" : ""}: ${text}`);
    }
  } else {
    lines.push(`- NET API registry: ${await keyLines(netApiKey(config), config.workbenchPort, read, seen)}`);
  }
  lines.push("⚠ The NET API listener has no authentication and may listen on every interface: anyone who reaches its port can drive Workbench. Keep the port closed to other machines.");
  return lines;
}

export interface FirewallRow { program: string; action: string; enabled: boolean; remote: string[]; protocol?: string; ports?: string[]; profile?: string; scoped?: boolean }

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

const coversPort = (spec: string, port: number) => {
  if (spec === "Any") return true;
  const [lo, hi = lo] = spec.split("-").map(Number);
  return port >= lo && port <= hi;
};
const reaches = (r: FirewallRow, port: number) =>
  ["TCP", "Any", "6"].includes(r.protocol ?? "Any") && (r.ports ?? ["Any"]).some((spec) => coversPort(spec, port));
const everyProfile = (profile = "Any") => profile === "Any" || ["Domain", "Private", "Public"].every((p) => profile.includes(p));

export function firewallLines(exes: string[], rows: FirewallRow[], ports: number[]): string[] {
  return exes.map((exe) => {
    const mine = rows.filter((r) => r.enabled && (r.program === "Any" || r.program.toLowerCase() === exe.toLowerCase()));
    const open = ports.filter((p) => !mine.some((r) => r.action === "Block" && !r.scoped && r.remote.includes("Any") && everyProfile(r.profile) && reaches(r, p)));
    if (!open.length) return `✅ Firewall: ${exe}: TCP ${ports.join(", ")} inbound blocked from every address on every profile`;
    const from = (p: number) => [...new Set(mine.filter((r) => r.action === "Allow" && reaches(r, p)).flatMap((r) => r.remote))];
    const allowed = open.filter((p) => from(p).length);
    if (!allowed.length) return `✅ Firewall: ${exe}: no enabled inbound rule allows TCP ${open.join(", ")} (the default inbound policy applies)`;
    const remote = [...new Set(allowed.flatMap(from))];
    const wide = allowed.filter((p) => !from(p).every((a) => LOOPBACK.has(a.toLowerCase())));
    return !wide.length
      ? `✅ Firewall: ${exe}: TCP ${allowed.join(", ")} inbound allowed only from ${remote.join(", ")}`
      : `⚠ Firewall: ${exe}: inbound ${wide.map((p) => `TCP ${p} allowed from ${from(p).join(", ")}`).join("; ")}; with no NET API auth, block remote addresses for this exe`;
  });
}

export const FIREWALL_SCRIPT =
  "$ErrorActionPreference='Stop';$want=@((ConvertFrom-Json $env:EMCP_FW_EXES)|ForEach-Object{$_.ToLowerInvariant()});$a=@{};" +
  "Get-NetFirewallApplicationFilter -PolicyStore ActiveStore|ForEach-Object{$a[$_.InstanceID]=[Environment]::ExpandEnvironmentVariables([string]$_.Program)};" +
  "$rows=@(Get-NetFirewallRule -PolicyStore ActiveStore -Direction Inbound -Enabled True|Where-Object{$p=[string]$a[$_.InstanceID];$p -eq 'Any' -or $want -contains $p.ToLowerInvariant()}|ForEach-Object{" +
  "$pf=$_|Get-NetFirewallPortFilter;$af=$_|Get-NetFirewallAddressFilter;$scoped=$false;" +
  "if([string]$_.Action -eq 'Block'){$sf=$_|Get-NetFirewallSecurityFilter;" +
  "$scoped=(@($pf.RemotePort) -join ',') -ne 'Any' -or (@($af.LocalAddress) -join ',') -ne 'Any' -or [string]($_|Get-NetFirewallInterfaceTypeFilter).InterfaceType -ne 'Any' -or " +
  "(@(($_|Get-NetFirewallInterfaceFilter).InterfaceAlias) -join ',') -ne 'Any' -or [string]($_|Get-NetFirewallApplicationFilter).Package -notin @('','Any') -or " +
  "[string]($_|Get-NetFirewallServiceFilter).Service -ne 'Any' -or [string]$sf.LocalUser -ne 'Any' -or [string]$sf.RemoteUser -ne 'Any' -or [string]$sf.RemoteMachine -ne 'Any'};" +
  "[pscustomobject]@{program=[string]$a[$_.InstanceID];action=[string]$_.Action;enabled=$true;profile=[string]$_.Profile;" +
  "protocol=[string]$pf.Protocol;ports=@($pf.LocalPort|ForEach-Object{[string]$_});remote=@($af.RemoteAddress);scoped=$scoped}});" +
  "ConvertTo-Json -Compress -Depth 3 -InputObject $rows";

export const readFirewall = (exes: string[]): Promise<FirewallRow[]> =>
  new Promise((done, fail) =>
    execFile("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(FIREWALL_SCRIPT, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 20_000, env: { ...process.env, EMCP_FW_EXES: JSON.stringify(exes) } },
      (err, out) => {
        if (err) return fail(err);
        try {
          const raw = JSON.parse(String(out).trim() || "[]");
          done((Array.isArray(raw) ? raw : [raw]).map((r) => ({ ...r, remote: [r.remote ?? []].flat().map(String), ports: [r.ports ?? []].flat().map(String) })));
        } catch (e) { fail(e); }
      }));

export const envFactsProbe = { netApi: (key: string) => probe.netApi(key), firewall: readFirewall };
