import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { closeSync, createReadStream, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename, dirname, join } from "node:path";
import type { Config } from "../config.js";
import { workbenchProfileDir } from "../workbench/cli.js";
import { formatLogTime, mergeSummaries, parseLogHeader, parseLogTime, parseScriptErrors, type ScriptErrorGroup, type ScriptErrorSummary } from "../workbench/script-errors.js";
import { findGproj, myGamesDir } from "../utils/game-paths.js";
import { serverLogsDir } from "./server.js";
import { dstProfileDirs } from "./server-params.js";
import { clientLogSessions } from "./game.js";
import { logLine, noClient, pinLog, profileLogPathRefusal, type LogPin, type ResolveWorkbench } from "../workbench/own-log.js";

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

interface Session {
  pin?: LogPin;
  name: string;
  file: string;
}

function logRoot(config: Config, source: "workbench" | "server"): string {
  if (source === "server") return serverLogsDir(config);
  return join(workbenchProfileDir(config), "logs");
}

function logFileIn(dir: string): string | null {
  return ["error.log", "console.log"].map((f) => join(dir, f)).find((f) => existsSync(f)) ?? null;
}

function newestSessions(root: string, count: number): Session[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith("logs_"))
    .map((e) => e.name)
    .sort()
    .reverse()
    .map((name) => ({ name, file: logFileIn(join(root, name)) }))
    .filter((s): s is Session => !!s.file)
    .slice(0, count);
}

function sessionsAt(path: string, count: number): Session[] | string {
  if (!existsSync(path)) return `Not found: ${path}`;
  if (statSync(path).isFile()) return path.toLowerCase().endsWith(".log") ? [{ name: basename(dirname(path)), file: path }] : `Not a .log file: ${path}`;
  const own = logFileIn(path);
  return own ? [{ name: basename(path), file: own }] : newestSessions(path, count);
}

function projectAddons(config: Config): { name: string; dir: string }[] {
  try {
    return readdirSync(config.projectPath, { withFileTypes: true })
      .filter((e) => e.isDirectory() && findGproj(join(config.projectPath, e.name)))
      .map((e) => ({ name: e.name, dir: join(config.projectPath, e.name) }));
  } catch {
    return [];
  }
}

function logStart(file: string, pin?: LogPin): number | undefined {
  const header = headerLine(file, pin);
  return header === undefined ? undefined : parseLogHeader(header);
}

export function pinnedLogHeader(pin: LogPin, endOffset: number): string | undefined {
  return headerLine(pin.file, pin, endOffset);
}

function headerLine(file: string, pin?: LogPin, endOffset = 1024): string | undefined {
  const fd = pin ? pin.open() : openSync(file, "r");
  try {
    const buf = Buffer.alloc(Math.min(1024, endOffset));
    return buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0)).split(/\r?\n/).slice(0, 4).find((l) => parseLogHeader(l) !== undefined);
  } finally {
    closeSync(fd);
  }
}

const n = (x: number) => x.toLocaleString("en-US");
const groupsOf = (x: number) => `${n(x)} group${x === 1 ? "" : "s"}`;

export function registerScriptErrors(server: McpServer, config: Config, ownLog: ResolveWorkbench = noClient): void {
  server.registerTool(
    "script_errors",
    {
      description:
        "Summarize script runtime errors in Workbench, game client or dedicated server logs: Virtual Machine Exception blocks " +
        "(reason, class, function, stack) and other SCRIPT (E) lines, grouped with counts, first and last time and the addon " +
        "that owns each top frame. Reads log files only. Compile errors are left to `mod compile`. " +
        "dstServer and dstPeers read the logs of Workbench's Dedicated Server Tool runs, from the Profile names in its saved settings.",
      inputSchema: {
        source: z
          .enum(["workbench", "game", "server", "dstServer", "dstPeers"])
          .default("workbench")
          .describe("Which log root to read; dstPeers merges the newest sessions of every peer of the Dedicated Server Tool"),
        logPath: z.string().optional().describe("A .log file, a log folder or a logs root (folder of logs_* folders) instead of source"),
        sessions: z.number().int().min(1).max(50).default(1).describe("Newest N log folders, aggregated"),
        since: z.string().regex(/^\d\d:\d\d(:\d\d)?$/).optional().describe("HH:MM[:SS] local time: only entries from then on (one session only)"),
        addonName: z.string().optional().describe("Addon folder name under the project path: groups whose stack touches its files are listed first"),
        kinds: z.array(z.enum(["vme", "error"])).optional().describe("vme = VM exceptions, error = other SCRIPT (E) lines; default both"),
        limit: z.number().int().min(1).max(100).default(15).describe("Groups listed"),
        frames: z.number().int().min(1).max(20).default(5).describe("Stack frames shown per group"),
      },
    },
    async (a) => {
      const profiled = config.profile !== undefined;
      if (profiled && a.logPath !== undefined) return text(profileLogPathRefusal, true);
      try {
        if (a.since && a.sessions > 1) return text("since applies to one session; drop sessions or since", true);
        let root: string;
        let found: Session[] | string;
        const provenance: string[] = [];
        if (!a.logPath && a.source === "workbench") {
          const runs = await ownLog(a.sessions);
          found = []; root = "workbench";
          for (const c of runs) {
            provenance.push(logLine(c));
            if ("undecided" in c) return text(logLine(c), true);
            const pin = pinLog(c.folder, "error", c.valid) ?? pinLog(c.folder, "console", c.valid);
            if (!pin) return text(`${logLine(c)}\nNo error.log or console.log`, true);
            found.push({ name: basename(c.folder), file: pin.file, pin });
          }
          if (runs.length < a.sessions) provenance.push(`${runs.length} of ${a.sessions} requested sessions found`);
        } else if (!a.logPath && (a.source === "dstServer" || a.source === "dstPeers")) {
          const dst = dstProfileDirs(config);
          if (a.source === "dstServer" && !dst.server) {
            return text(`The Dedicated Server Tool has no Profile set in ${dst.settings}, so its server writes to a default profile (location unverified). Set Profile in the tool (the guide uses "server"), or pass logPath.`, true);
          }
          const dirs = a.source === "dstServer" ? [dst.server!] : dst.peers;
          if (!dirs.length) return text(`No profile folder for an enabled Dedicated Server Tool peer (${dst.settings}): none has run, none is enabled, or each writes to the default client profile (source game).`, true);
          root = dirs.join(", ");
          found = dirs.flatMap((d) => newestSessions(join(d, "logs"), a.sessions).map((s) => ({ ...s, name: `${basename(d)}/${s.name}` })));
        } else if (!a.logPath && a.source === "game") {
          root = `${join(config.clientProfilesRoot, "game", "*", "logs")} or ${join(myGamesDir(), "ArmaReforger", "logs")}`;
          found = clientLogSessions(config).map((d) => ({ name: basename(d), file: logFileIn(d) })).filter((s): s is Session => !!s.file).slice(0, a.sessions);
        } else {
          root = a.logPath ?? logRoot(config, a.source as "workbench" | "server");
          found = sessionsAt(root, a.sessions);
        }
        if (typeof found === "string") return text(found, true);
        if (!found.length) return text(`No logs in ${root}`, true);
        if (a.logPath && a.source === "workbench") provenance.push(...found.map(s => `Workbench log: ${dirname(s.file)} (explicit)`));

        const t0 = Date.now();
        let bytes = 0;
        const parts: ScriptErrorSummary[] = [];
        for (const s of found) {
          bytes += statSync(s.file).size;
          const input = createReadStream(s.file, { fd: s.pin?.open(), flags: "r", encoding: "utf-8" });
          parts.push(await parseScriptErrors(createInterface({ input, crlfDelay: Infinity }), { kinds: a.kinds, frames: a.frames, since: a.since, session: s.name }));
        }
        const sum = mergeSummaries(parts);
        const secs = ((Date.now() - t0) / 1000).toFixed(1);

        const addons = projectAddons(config);
        const owners = new Map<string, string[]>();
        const ownersOf = (file: string) => {
          const k = file.toLowerCase();
          if (!owners.has(k)) owners.set(k, addons.filter((ad) => existsSync(join(ad.dir, file))).map((ad) => ad.name));
          return owners.get(k)!;
        };
        const isOwn = (g: ScriptErrorGroup) => !!a.addonName && g.frames.some((f) => ownersOf(f.file).some((o) => o.toLowerCase() === a.addonName!.toLowerCase()));
        const groups = sum.groups.map((g) => ({ g, own: isOwn(g) })).sort((x, y) => Number(y.own) - Number(x.own) || y.g.count - x.g.count);

        const vmeGroups = sum.groups.filter((g) => g.kind === "vme").length;
        const sessionLabel = found.length === 1 ? `${found[0].name}, ${basename(found[0].file)}` : `${found[found.length - 1].name} to ${found[0].name}`;
        const out = [
          ...provenance,
          `## Script runtime errors: ${a.logPath ? root : a.source}, ${found.length} session${found.length > 1 ? "s" : ""} (${sessionLabel}, ${(bytes / 1e6).toFixed(1)} MB, ${secs} s)`,
          `${n(sum.vme)} VM exceptions in ${groupsOf(vmeGroups)}; ${n(sum.errors)} other SCRIPT errors in ${groupsOf(sum.groups.length - vmeGroups)}.`,
        ];
        if (a.since) {
          const start = logStart(found[0].file, found[0].pin);
          const at = start === undefined ? undefined : parseLogTime(undefined, `${a.since.length === 5 ? a.since + ":00" : a.since}.000`, start);
          out.push(at === undefined ? `Since: ${a.since} (no start time in the log header)` : `Since: ${formatLogTime(at, true)} (log started ${formatLogTime(start!, true)})`);
        }
        if (a.addonName && !addons.some((ad) => ad.name.toLowerCase() === a.addonName!.toLowerCase())) {
          out.push(`Note: no addon "${a.addonName}" with a .gproj under ${config.projectPath}, so no group is marked own.`);
        }
        return text(out.concat(scriptErrorLines(groups, a.limit, found.length > 1, config.projectPath, ownersOf)).join("\n"));
      } catch (e) {
        return text(profiled ? "script_errors failed: log evidence could not be read" : `script_errors failed: ${e instanceof Error ? e.message : String(e)}`, true);
      }
    }
  );
}

export function scriptErrorLines(groups: { g: ScriptErrorGroup; own: boolean }[], limit: number, sessions: boolean,
  projectPath: string, ownersOf: (file: string) => string[]): string[] {
        const out: string[] = [];
        groups.slice(0, limit).forEach(({ g, own }, i) => {
          const days = new Date(g.first).toDateString() !== new Date(g.last).toDateString();
          const head = `${i + 1}. ${n(g.count)}x  ${formatLogTime(g.first, days)} to ${formatLogTime(g.last, days)}  `;
          out.push("");
          if (g.kind === "error") {
            out.push(head + g.message);
            if (g.examples.length > 1) for (const x of g.examples) out.push(`   e.g. ${x}`);
          } else {
            out.push(head + [g.className, g.func].filter(Boolean).join(".") + (own ? "  [own]" : ""));
            out.push(`   Reason: ${g.reason}`);
            const top = g.frames[0];
            if (top) {
              const [first, ...also] = ownersOf(top.file);
              const where = first
                ? `${first}, local: ${join(projectPath, first)}${also.length ? `; also in ${also.join(", ")}` : ""}`
                : g.attribution ? "source not verified here" : "packed (vanilla or Workshop)";
              out.push(`   Top frame: ${top.file}:${top.line} (${where})`);
              out.push(`   Stack: ${g.frames.map((f) => `${basename(f.file)}:${f.line} ${f.func}`).join(" < ")}`);
            }
          }
          if (sessions) out.push(`   Sessions: ${g.sessions.length} (${g.sessions.slice(0, 5).join(", ")}${g.sessions.length > 5 ? ", ..." : ""})`);
          if (g.firstLine !== undefined) out.push(`   First line: ${g.firstLine}`);
          if (g.lateFrames) {
            out.push("   open at verdict cutoff");
            if (g.lateFrames.length) out.push(`   Frames after the verdict, not counted: ${g.lateFrames.map((f) => `${f.file}:${f.line} ${f.func}`).join(" < ")}`);
          }
          if (g.afterVerdict) out.push("   after the verdict, not counted");
        });
        if (groups.length > limit) out.push("", `${groups.length - limit} more groups not listed (raise limit).`);
        return out;
}
