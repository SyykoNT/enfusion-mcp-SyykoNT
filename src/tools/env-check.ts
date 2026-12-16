import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.js";
import { findWorkbenchExe, findGproj } from "../utils/game-paths.js";
import { forbiddenReason, realPathOf } from "../utils/safe-path.js";
import { serverProcesses, clientProcesses } from "../utils/process.js";
import { findWorkbenchPids, STOCK_WORKBENCH_EXE } from "../utils/workbench-image.js";
import { crashLogsFolder } from "../workbench/cli.js";
import { peFileVersion } from "../utils/pe-version.js";
import { gameGuidMap } from "../pak/rdb.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { portPids } from "../workbench/launch-preflight.js";
import { noLaneExeHint } from "../utils/lane-exe-hint.js";
import { workbenchBuildNotice } from "../utils/workbench-build-notice.js";
import { buildReport } from "../utils/build-report.js";
import { dataStampLines, envFactsProbe, firewallLines, netApiLines, readDataStamps } from "../utils/env-facts.js";
import { loadProfiles } from "../workbench/native.js";

export interface BuildInfo { version: string; commit: string; builtAt: string }

const BUILD_INFO_FILE = fileURLToPath(new URL("../build-info.json", import.meta.url));

export function readBuildInfo(file = BUILD_INFO_FILE): BuildInfo | undefined {
  try {
    const j = JSON.parse(readFileSync(file, "utf-8"));
    if (typeof j.version === "string" && typeof j.commit === "string" && typeof j.builtAt === "string") return j;
  } catch {}
  return undefined;
}

const canRead = (p: string) => { try { realPathOf(p); return true; } catch { return false; } };

const packageVersion = (): string => createRequire(import.meta.url)("../../package.json").version;

export const buildInfo = readBuildInfo();

export const serverVersion = (info: BuildInfo | undefined): string => (info ? `${info.version}+${info.commit}` : packageVersion());

export function registerEnvCheck(server: McpServer, config: Config, client: WorkbenchClient): void {
  server.registerTool(
    "env_check",
    {
      description:
        "Health check of the whole modding setup: game, Arma Reforger Tools (Workbench Diag exe), dedicated server, SteamCMD, " +
        "project/packed/profile folders, running processes, Workbench NET API (registry values per lane, firewall inbound rule; read only), " +
        "game version and resource database, the game build the bundled data was made from, with the " +
        "fix for anything missing. Paths come from the ENFUSION_* environment variables (or ~/.enfusion-mcp/config.json, edited by hand). Run this first on a new machine.",
      inputSchema: {},
    },
    async () => {
      const ok = (b: boolean) => (b ? "✅" : "❌");
      const unstamped = existsSync(BUILD_INFO_FILE) ? "build-info.json unreadable" : "no build-info.json: built without scripts/build-info.mjs";
      const lines: string[] = ["## Environment", "", buildInfo ? `- MCP build: ${serverVersion(buildInfo)}, built ${buildInfo.builtAt}` : `- MCP build: ${packageVersion()} (${unstamped})`];
      const gameExe = join(config.gamePath, "ArmaReforgerSteam.exe");
      const gameDiag = join(config.gamePath, "ArmaReforgerSteamDiag.exe");
      const wbExe = findWorkbenchExe(config.workbenchPath);
      const laneExe = config.workbenchLaneExe;
      const laneExeFound = !!laneExe && existsSync(laneExe);
      const laneExeNote = laneExe ? `; ${ok(laneExeFound)} lane ${config.lane} exe: ${laneExeFound ? "FOUND" : "NOT FOUND"}, ${laneExe}` : "";
      const serverExe = join(config.serverPath, process.platform === "win32" ? "ArmaReforgerServer.exe" : "ArmaReforgerServer");
      const steamcmd = join(config.steamcmdPath, process.platform === "win32" ? "steamcmd.exe" : "steamcmd.sh");

      const ver = (exe: string) => { const v = peFileVersion(exe); return v ? ` (v${v})` : ""; };
      const crash = crashLogsFolder(config);
      const unreadable = !!crash.refused && !canRead(crash.refused.setting);
      const crashLine = crash.refused
        ? `${ok(false)} Crash logs folder: ENFUSION_CRASH_LOGS_DIR (crashLogsDir) "${crash.refused.setting}" is refused, ${unreadable ? "it cannot be read (missing drive or no access)" : `it ${forbiddenReason(crash.refused.setting, crash.refused.root)}`}; ${crash.dir ? `using ${unreadable ? "the default " : ""}${crash.dir}` : "no crash logs folder is set"}`
        : `${ok(!!crash.dir)} Crash logs folder: ${crash.dir ?? "none (its default location is not allowed): set ENFUSION_CRASH_LOGS_DIR"}`;

      lines.push(
        `${ok(existsSync(gameExe))} Game: ${config.gamePath}${ver(gameExe)}`,
        `${ok(existsSync(gameDiag))} Game Diag exe (needed for game launch connect/world)`,
        `${ok(!!wbExe)} Workbench: ${wbExe ?? `${config.workbenchPath}: install "Arma Reforger Tools" from Steam`}${laneExeNote}`,
        `${ok(existsSync(serverExe))} Dedicated server: ${existsSync(serverExe) ? `${config.serverPath}${ver(serverExe)}` : "not installed: `server install`"}`,
        `${ok(existsSync(steamcmd))} SteamCMD: ${existsSync(steamcmd) ? config.steamcmdPath : "not downloaded (server install does it)"}`,
        crashLine,
      );
      let guidCount = 0;
      try { guidCount = gameGuidMap(config.gamePath).size; } catch {}
      lines.push(`${ok(guidCount > 0)} Base-game resource database: ${guidCount} resources with GUIDs`);

      const addons = existsSync(config.projectPath)
        ? readdirSync(config.projectPath, { withFileTypes: true }).filter((e) => e.isDirectory() && findGproj(join(config.projectPath, e.name))).map((e) => e.name)
        : [];
      const holders = await client.preflightProbe?.listeners().then((l) => portPids(l, config.workbenchPort)).catch(() => undefined);
      const running = findWorkbenchPids(config).length > 0 || !!holders?.length;
      lines.push(
        "",
        `${ok(existsSync(config.projectPath))} Addons (projectPath): ${config.projectPath}: ${addons.length} addon(s)${addons.length ? `: ${addons.slice(0, 15).join(", ")}` : ""}`,
        `- Packed builds: ${config.packedPath}${existsSync(config.packedPath) ? ` (${readdirSync(config.packedPath).length})` : " (created on first build)"}`,
        `- Server profile: ${config.serverProfilePath}`,
        "",
        "## Running",
        `- Workbench: ${running ? "yes" : "no"}${holders?.length ? ` (PID ${holders.join(", ")} on port ${config.workbenchPort})` : ""} · NET API: ${(await client.ping()) ? "responding" : "not reachable"} (${config.workbenchHost}:${config.workbenchPort})${running ? "" : noLaneExeHint(config)}`,
        `- Game: ${clientProcesses().length ? "yes" : "no"}`,
        `- Dedicated server: ${serverProcesses().length ? "yes" : "no"}`,
      );
      if (wbExe && process.platform === "win32" && config.profile === undefined &&
          !process.env.ENFUSION_HTTP_PORT && process.env.ENFUSION_UPDATE_CHECK === "1") {
        const direct = join(config.workbenchPath, STOCK_WORKBENCH_EXE);
        if (wbExe === direct || !existsSync(direct)) {
          const notice = await workbenchBuildNotice(wbExe, buildInfo?.version ?? packageVersion());
          if (notice) lines.push("", `- Workbench build notice: ${notice}`);
        }
      }
      lines.push("", "## Data and Tools build", ...dataStampLines(wbExe ? peFileVersion(wbExe) : undefined,
        readDataStamps(config.dataDir && join(config.dataDir, "stamps.json")), [...new Set([...loadProfiles().profiles.values()].map((p) => p.version))]));
      if (process.platform === "win32") {
        const ports = new Set<number>([5775]);
        lines.push("", "## Workbench NET API (read-only)", ...await netApiLines(config, envFactsProbe.netApi, undefined, ports));
        const exes = [...new Set([...(wbExe ? [wbExe] : []), ...(config.workbenchLaneExes ?? [])])];
        if (exes.length) {
          try { lines.push(...firewallLines(exes, await envFactsProbe.firewall(exes), [...ports])); }
          catch (e) { lines.push(`- Firewall rules could not be read (${(e as Error).message.split("\n")[0]})`); }
        }
      }
      lines.push("", "## Builds");
      try { lines.push(...await buildReport(config)); }
      catch { lines.push("- Build report unavailable"); }
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );
}
