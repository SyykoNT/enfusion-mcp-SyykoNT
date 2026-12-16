import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WORLD_STALE_TOOLS, type WorkbenchClient } from "../workbench/client.js";
import type { Config } from "../config.js";
import { existsSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { WATCH_DIR, attributed, formatReport, olderLine, readWatchDisplay, recentStates, type WatchState } from "../watchdog/wb-watch.js";
import { scopedWatchRun } from "../workbench/status.js";
import { argValue, isAlive } from "../utils/process.js";
import { noLaneExeHint } from "../utils/lane-exe-hint.js";
import { isLiftedLane, LANE_TOOLS } from "../utils/lane-acting.js";

export interface DiagnoseDeps {
  watchDir: string;
  alive?: (pid: number) => boolean;
}

function watchReport(s: WatchState, alive: (pid: number) => boolean): string {
  const report = formatReport(s, Date.now(), alive);
  if (s.state === "exited" || s.state === "crashed") return report.replace(/^(Workbench PID \d+ \()owned\b/, "$1was owned");
  return report.replace(/^(Workbench PID \d+ \((?:not )?owned)([^)\n]*\): WATCHER DEAD)/, "$1 at last report$2");
}

function loadedAddonLine(own: { pid: number; cmd: string } | undefined, hint: string): string {
  if (!own) return "- **Loaded addon:** no Workbench was identified on this NET API port, so no -gproj is read" + hint;
  const { pid } = own;
  const gproj = argValue(own.cmd, "-gproj");
  if (!gproj) return `- **Loaded addon:** local PID ${pid} has no -gproj on its command line`;
  if (!isAbsolute(gproj)) return `- **Loaded addon:** local PID ${pid} has a relative -gproj (\`${gproj}\`), unresolved because its working folder is not known`;
  const dir = join(dirname(gproj), "Scripts", "WorkbenchGame", "EnfusionMCP");
  try {
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith("EMCP_") && f.endsWith(".c")).length : 0;
    return `- **Loaded addon (local PID ${pid}, from its -gproj):** ${files ? `${files} .c files` : "no handler files"} → \`${dir}\``;
  } catch (e) {
    return `- **Loaded addon:** cannot read \`${dir}\` for local PID ${pid} (${(e as NodeJS.ErrnoException).code ?? "error"})`;
  }
}

function ownDetails(s: WatchState): WatchState {
  const other = (part: string) =>
    [...part.matchAll(/(?:\bPIDs? |\bprocess |\(parent )(\d+(?:, \d+)*)/g)].some((m) => m[1].split(", ").some((n) => Number(n) !== s.pid));
  return {
    ...s,
    portOwner: s.portOwner === s.pid || s.portOwner === null ? s.portOwner : undefined,
    crashReporters: undefined,
    state: s.state === "crashed" ? "exited" : s.state,
    kind: s.state === "crashed" ? undefined : s.kind,
    logDir: undefined,
    lastLines: [],
    crash: undefined,
    actions: (s.actions ?? []).filter((a) => !/^CRASH /i.test(a)).map((a) => a.split("; ").filter((part) => !other(part) && !/\bCrashReporter\b/i.test(part)).join("; ")).filter(Boolean),
  };
}

function laneLine(c: Config): string {
  const source = {
    env: "ENFUSION_WORKBENCH_PORT",
    lane: "lanes file",
    "lane-default": "W1 default",
    config: "config file",
    "wb-port": `.wb-port at ${c.wbPortFile}`,
    default: "default",
  }[c.workbenchPortSource ?? "default"];
  const port = `port ${c.workbenchPort} from ${source}`;
  if (!c.lane) return `- **Lane:** none (${port})`;
  const hint = noLaneExeHint(c);
  const exe = c.workbenchLaneExe ? `exe \`${c.workbenchLaneExe}\`` : hint ? "no lane exe configured" : "stock exe";
  return `- **Lane:** ${c.lane} (${port}; ${exe}${c.laneIdentity ? `; identity ${c.laneIdentity}` : ""})${hint}`;
}

export function registerWbDiagnose(
  server: McpServer,
  client: WorkbenchClient,
  deps: DiagnoseDeps = { watchDir: WATCH_DIR },
  config?: Config,
  toolCount?: () => number
): void {
  server.registerTool(
    "wb_diagnose",
    {
      description:
        "Run a full diagnostic of the EnfusionMCP ↔ Workbench connection. " +
        "Reports config, handler script locations, and NET API status without auto-launching Workbench. " +
        "Use this when wb_launch fails or wb_connect returns errors.",
      inputSchema: {},
    },
    async () => {
      const r = await client.diagnose();
      const identified = r.netApi === "timeout" ? { run: r.timeoutRun } : await client.ownRun();
      const own = identified.run;

      const lines: string[] = ["## EnfusionMCP Diagnostic Report\n"];

      lines.push("### Configuration");
      lines.push(`- **NET API:** ${r.host}:${r.port}`);
      const profile = config?.profile !== undefined;
      if (config) lines.push(laneLine(config), `- **Profile:** ${config.profile ?? "none"}`);
      if (toolCount) lines.push(`- **Toolset:** ${config?.toolset?.name ?? "all"}, ${toolCount()} tools`);
      if (profile) lines.push("- **Tools:** this session has a profile tool list; tools that are not on it need a stdio session.");
      if (r.workbenchExe) {
        const mark = r.workbenchExe.exists ? "FOUND" : "NOT FOUND";
        lines.push(`- **Workbench Exe:** ${mark}, \`${r.workbenchExe.path}\``);
      } else {
        lines.push("- **Workbench Exe:** config not loaded");
      }
      const laneExe = config?.workbenchLaneExe;
      if (laneExe) lines.push(`- **Lane Workbench Exe:** ${existsSync(laneExe) ? "FOUND" : "NOT FOUND"}, \`${laneExe}\``);
      if (r.projectPath) {
        const mark = r.projectPath.exists ? "EXISTS" : "NOT FOUND";
        lines.push(`- **Project Path:** ${mark}, \`${r.projectPath.path}\``);
      } else {
        lines.push("- **Project Path:** not configured");
      }
      lines.push(`- **Default Mod:** ${r.defaultMod ?? "(not set)"}`);

      lines.push("\n### Handler Scripts");
      {
        const mark = r.bundledScripts.exists ? "FOUND" : "MISSING";
        lines.push(`- **Bundled source:** ${mark}, \`${r.bundledScripts.path}\``);
      }
      {
        const mark = r.standaloneAddon.exists
          ? `EXISTS (${r.standaloneAddon.fileCount} .c files), should be absent when injecting into a mod`
          : "not present (correct)";
        lines.push(`- **Standalone addon:** ${mark}, \`${r.standaloneAddon.path}\``);
      }
      if (profile) lines.push("- process probes not run under a profile");
      else lines.push(loadedAddonLine(own, noLaneExeHint(config)));
      if (r.handlerScanError) {
        lines.push(`- **Installed in mods:** not checked: ${r.handlerScanError}`);
      } else if (r.installedMods.length === 0) {
        lines.push("- **Installed in mods:** none found, handlers not injected into any mod");
      } else {
        for (const m of r.installedMods) {
          lines.push(`- **Installed:** ${m.fileCount} .c files → \`${m.handlerDir}\``);
        }
      }

      const answers = r.netApi === "up_with_handlers" || r.netApi === "up_no_handlers";
      const copies = answers || profile ? await client.globalHandlerLines(identified) : ["Handler copies in other addons: not checked (the Workbench did not answer)."];
      for (const line of copies) lines.push(`- ${line}`);

      lines.push("\n### NET API Connection");
      let blocked = false;
      switch (r.netApi) {
        case "up_with_handlers":
          lines.push(`- **Status:** CONNECTED. EMCP_WB_Ping responded. ${profile ? "The handlers are loaded." : (await client.worldStaleLine("EMCP_WB_GetState", {})) ? WORLD_STALE_TOOLS : isLiftedLane(config) ? LANE_TOOLS : "All wb_* tools are available."}`);
          break;
        case "up_no_handlers":
          lines.push("- **Status:** PORT OPEN, HANDLERS NOT LOADED");
          lines.push("  - Workbench NET API is reachable but EMCP_WB_Ping is not registered.");
          lines.push("  - Handler scripts were not compiled. Check:");
          lines.push("    1. Are handlers installed in the mod listed above?");
          lines.push("    2. Does that mod have script errors preventing compilation?");
          lines.push("    3. Is Workbench open with that mod's .gproj loaded?");
          if (r.netApiError) lines.push(`  - Raw error: \`${r.netApiError}\``);
          break;
        case "absent_on_disk":
          if (r.netApiError) lines.push(`- ${r.netApiError}`);
          break;
        case "refused": {
          const held = await client.blockingDialog(true);
          if (held) {
            blocked = true;
            lines.push(`- **Status:** CONNECTION REFUSED. The Workbench this MCP started does not listen yet: a dialog blocks it.`, held.text);
            break;
          }
          lines.push("- **Status:** CONNECTION REFUSED. Workbench is not running or NET API is disabled.");
          lines.push("  - Start Workbench and enable NET API: File > Options > General > Net API");
          if (r.netApiError) lines.push(`  - Raw error: \`${r.netApiError}\``);
          break;
        }
        case "timeout":
          blocked = !!r.dialogs?.some((p) => "dialogs" in p && p.dialogs.length);
          lines.push(`- **Status:** TIMEOUT. ${blocked ? "A dialog blocks Workbench." : "Connection hung. Possible firewall or port conflict."}`);
          if (r.netApiError) lines.push(`  - Raw error: \`${r.netApiError}\``);
          if (r.trouble) lines.push(r.trouble);
          break;
        case "error":
          lines.push("- **Status:** ERROR");
          if (r.netApiError) lines.push(`  - Raw error: \`${r.netApiError}\``);
          break;
      }

      const problems: string[] = [];
      if (!r.bundledScripts.exists) {
        problems.push("Bundled handler scripts are missing from the package installation. Re-install enfusion-mcp.");
      }
      if (r.standaloneAddon.exists && r.installedMods.length > 0) {
        problems.push(
          "A standalone addon AND mod-injected handlers coexist: this causes duplicate class errors. " +
            (profile ? "Delete it by hand, or run wb_launch from a stdio session: " : "Run wb_launch to clean up the standalone addon automatically, or delete it manually: ") +
            `\`${r.standaloneAddon.path}\``
        );
      }
      if (r.netApi === "up_no_handlers" && r.installedMods.length === 0) {
        problems.push(
          "NET API is up but no handler scripts are installed anywhere. " +
            (profile ? "A profile session installs none: run wb_launch from a stdio session." : "Call wb_launch with a gprojPath to inject handlers into the correct mod.")
        );
      }

      if (problems.length > 0) {
        lines.push("\n### Issues Detected");
        for (const p of problems) {
          lines.push(`- ${p}`);
        }
      }

      const endpoint = { ...client.watchScope, host: r.host, port: r.port, profile: config?.profile };
      const watch = profile ? [] : readWatchDisplay(deps.watchDir);
      const latest = r.netApi === "timeout"
        ? own && scopedWatchRun(watch, endpoint, { pid: own.pid, started: own.created })
        : scopedWatchRun(watch, endpoint);
      const mine = watch.filter((s) => attributed(s, endpoint, latest)).flatMap((s) => {
        const report = s.report();
        return report ? [ownDetails(report)] : [];
      });
      const { shown, hidden } = recentStates(mine);
      lines.push("\n### Watchdog");
      if (profile) {
        lines.push("- Watch details are withheld under a profile. Use a stdio session to see them. On W1, wb_launch can start a profile-mode watcher after a verified start.");
      } else {
        if (!mine.length) lines.push("- No watch state for this session's Workbench. The next live call attaches a watcher to the Workbench on the NET API port unless ENFUSION_WB_AUTOWATCH is off; wb_watch start pid=<n> attaches one now.");
        for (const s of shown) lines.push("```", watchReport(s, deps.alive ?? isAlive), "```");
        if (hidden) lines.push(`- ${olderLine(hidden)}`);
      }

      return { content: [{ type: "text" as const, text: lines.join("\n") }], ...(blocked && { isError: true }) };
    }
  );
}
