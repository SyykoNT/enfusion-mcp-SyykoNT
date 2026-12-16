import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Config } from "../config.js";
import { checkLaneLogRoot, laneWorkbenchLogs } from "../workbench/cli.js";
import { myGamesDir } from "../utils/game-paths.js";
import { isContained, realPathOf } from "../utils/safe-path.js";
import { dstProfileDirs } from "./server-params.js";
import { missionLogRoots } from "./mission-server.js";
import { newestClientLog } from "./game.js";
import { DEFAULT_FAIL_PATTERNS, isUnderRoots, resolveLogFile, scan, waitFor, type LogSpec } from "../utils/logwatch.js";
import { isAlive, processInfoAsync, sleep } from "../utils/process.js";
import { flag } from "../utils/generic-proc.js";
import { untilPopup } from "../watchdog/popups.js";
import { folderTime, logLine, noClient, pinLog, pinLogFile, profileLogPathRefusal, type Chosen, type LogPin, type ResolveWorkbench, type Undecided } from "../workbench/own-log.js";
import { userRegex } from "../utils/user-regex.js";

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

const regex = (s: string) => {
  try {
    return userRegex(s);
  } catch (e) {
    throw new Error(`Invalid regex "${s}": ${(e as Error).message}`);
  }
};

export function logRoots(config: Config): string[] {
  const dst = dstProfileDirs(config);
  return [
    ...(dst.server ? [join(dst.server, "logs")] : []),
    ...dst.peers.map((p) => join(p, "logs")),
    ...missionLogRoots(),
    config.serverProfilePath,
    laneWorkbenchLogs(config),
    join(myGamesDir(), "ArmaReforger", "logs"),
    config.clientProfilesRoot,
    ...(config.logRoots ?? []),
  ];
}

type LaneLogs = NonNullable<Config["laneLogs"]>;
const spelling = (p: string) => process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);

export function laneLogRoute(logs: LaneLogs, path: string): "direct" | "alias" | undefined {
  const root = spelling(logs.root);
  if (isContained(root, spelling(path))) return "direct";
  let canonical: string;
  try { canonical = realPathOf(logs.root); } catch { return; }
  const chain = [resolve(path)];
  while (dirname(chain[0]) !== chain[0]) chain.unshift(dirname(chain[0]));
  for (const part of chain) {
    try {
      const real = realPathOf(part);
      if (isContained(root, real) || isContained(canonical, real)) return "alias";
    } catch { break; }
  }
}

export function laneLogNames(logs: LaneLogs): string[] {
  checkLaneLogRoot(logs);
  return readdirSync(logs.root).filter(name => Number.isFinite(folderTime(name))).sort().reverse();
}

export function laneLogSession(logs: LaneLogs, name: string) {
  if (!Number.isFinite(folderTime(name)) || /[/\\]/.test(name)) throw new Error("Expected a dated Workbench log session name");
  const dir = join(logs.root, name);
  const entry = () => {
    checkLaneLogRoot(logs);
    const s = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (s && !s.isDirectory()) throw new Error(`Unsafe Workbench log session: ${dir}`);
    return s;
  };
  const id = entry();
  if (!id) return;
  const valid = () => {
    const s = entry();
    return !!s && s.dev === id.dev && s.ino === id.ino && s.birthtimeNs === id.birthtimeNs;
  };
  return { dir, valid, mtimeMs: Number(id.mtimeNs) / 1e6 };
}

export function laneLogSelection(logs: LaneLogs, spec: LogSpec, session?: string): () => LogPin | null {
  const { dir, file = "console", newerThan = 0 } = spec;
  if (laneLogRoute(logs, dir) !== "direct") throw new Error(`Use the configured Workbench logsDir path: ${logs.root}`);
  checkLaneLogRoot(logs);
  const tail = relative(logs.root, resolve(dir));
  const [folder, name, ...extra] = tail ? tail.split(sep) : [];
  if (extra.length || (name && (!name.toLowerCase().endsWith(".log") || /[:*?<>|"\x00-\x1f]/.test(name)))) {
    throw new Error("Expected a .log file directly in a dated Workbench log session");
  }
  let chosen: ReturnType<typeof laneLogSession>;
  return () => {
    const named = folder ?? session;
    if (!chosen && named !== undefined) chosen = laneLogSession(logs, named);
    else if (!chosen) for (const n of laneLogNames(logs)) {
      const s = laneLogSession(logs, n);
      if (s && s.mtimeMs >= newerThan) { chosen = s; break; }
    }
    return chosen ? pinLogFile(join(chosen.dir, name ?? `${file}.log`), chosen.valid) ?? null : null;
  };
}

async function resolveBy(ownLog: ResolveWorkbench, deadline: number, late: Undecided = { undecided: "the log selection deadline expired", candidates: [], pending: true }) {
  const left = deadline - Date.now();
  if (left <= 0) return late;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const c = await Promise.race([ownLog().then(cs => cs[0]), new Promise<typeof late>(done => { timer = setTimeout(() => done(late), left); })]);
    return Date.now() < deadline ? c : late;
  } finally { clearTimeout(timer); }
}

export function registerLogWatch(server: McpServer, config: Config, ownLog = noClient): void {
  server.registerTool(
    "log_watch",
    {
      description:
        "Default action: scan. Wait for patterns in a dedicated server, game client or Workbench log, or scan one: 'wait' blocks until a pattern " +
        "(or all) matches, a fail pattern matches, the process exits or the timeout; 'scan' reads what is there now, extracts " +
        "named groups or [TAG] VERB k=v harness rows and checks assertions. Read only; returns a cursor to resume from.",
      inputSchema: {
        action: actionArg(["wait", "scan"], "scan"),
        source: z.enum(["server", "client", "workbench", "path", "dstServer", "dstPeers"]),
        instance: z.string().default("default").describe("(server/client) Instance name; (dstPeers) peer number, default 1"),
        path: z.string().optional().describe("(path) A .log file, a logs_* folder, or a folder with logs\\logs_* below it, under an allowed log root"),
        file: z.enum(["console", "script", "error"]).default("console").describe("File inside the log folder"),
        newerThan: z.union([z.string(), z.number()]).optional().describe("ISO time or epoch ms: use the newest log folder from then on; wait also waits for it to appear"),
        from: z.union([z.enum(["end", "start"]), z.number().int().min(0)]).optional().describe("Where to start: end (wait default), start (scan default) or a cursor from a previous result"),
        patterns: z.array(z.union([z.object({ name: z.string(), regex: z.string() }), z.string().transform((regex) => ({ name: regex, regex }))])).optional().describe("(wait) What to wait for"),
        match: z.enum(["any", "all"]).default("any").describe("(wait) all = every pattern must match, in any order"),
        failPatterns: z.array(z.string()).optional().describe("(wait) Stop with 'failed' on the first match. Default: (F):, Can't compile, Unable to start replication, Out of memory, Application hangs. [] disables"),
        extract: z.array(z.string()).optional().describe("(scan) Regexes with named groups; each match becomes a row"),
        harnessTag: z.string().optional().describe("(scan) Rows from [TAG] VERB k=v ... lines"),
        assert: z
          .object({ mustMatch: z.array(z.string()).optional(), mustNotMatch: z.array(z.string()).optional(), noScriptErrorsIn: z.array(z.string()).optional() })
          .optional()
          .describe("(scan) Pass or fail per check with the first offending line; noScriptErrorsIn takes addon folders"),
        pid: z.number().int().optional().describe("(wait) Return 'exited' when this process ends"),
        timeoutSec: z.number().min(1).default(60).describe("(wait) Upper bound, at most 600"),
        maxRows: z.number().int().min(1).max(2000).default(200).describe("(scan) Cap on rows"),
      },
    },
    async (a) => {
      const profiled = config.profile !== undefined;
      let guard: ReturnType<typeof untilPopup> | undefined;
      if (profiled && a.source === "path") return text(profileLogPathRefusal, true);
      try {
        if (a.timeoutSec > 600) return text("timeoutSec over 600: use test_run (TS-N1) for long runs", true);
        if ((a.source === "server" || a.source === "client") && a.instance !== "default") {
          return text(`Instance "${a.instance}" not found. Known instances: default`, true);
        }
        const roots = logRoots(config);
        let dir: string;
        let laneRoute: ReturnType<typeof laneLogRoute>;
        if (a.source === "path") {
          if (!a.path) return text("source=path needs path", true);
          laneRoute = config.laneLogs && laneLogRoute(config.laneLogs, a.path);
          if (!laneRoute) {
            if (!isUnderRoots(a.path, roots)) return text(`Path is not under an allowed log root: ${a.path}`, true);
            if (existsSync(a.path) && statSync(a.path).isFile() && !a.path.toLowerCase().endsWith(".log")) return text(`Not a .log file: ${a.path}`, true);
          }
          dir = a.path;
        } else if (a.source === "dstServer" || a.source === "dstPeers") {
          const dst = dstProfileDirs(config);
          const n = a.instance === "default" ? 1 : Number(a.instance);
          const found = a.source === "dstServer" ? dst.server : dst.peers[n - 1];
          if (!found) {
            return text(a.source === "dstServer"
              ? `The Dedicated Server Tool has no Profile set in ${dst.settings}; set Profile in the tool (the guide uses "server").`
              : `No Dedicated Server Tool peer ${a.instance === "default" ? 1 : a.instance} with a profile folder; peers found: ${dst.peers.length} (${dst.settings})`, true);
          }
          dir = found;
        } else {
          dir = a.source === "server" ? config.serverProfilePath
            : a.source === "client" ? `${join(config.clientProfilesRoot, "game", "*", "logs")} or ${join(myGamesDir(), "ArmaReforger", "logs")}`
            : laneWorkbenchLogs(config);
        }
        const newerThan = typeof a.newerThan === "string" ? Date.parse(a.newerThan) : a.newerThan;
        if (Number.isNaN(newerThan)) return text(`newerThan is not a time: ${a.newerThan}`, true);
        const spec: LogSpec = { dir, file: a.file, newerThan };
        const selectLane = laneRoute ? laneLogSelection(config.laneLogs!, spec) : undefined;
        const resolve = () => {
          const at = a.source === "client" ? newestClientLog(config, newerThan ?? 0) : dir;
          const f = at && resolveLogFile({ ...spec, dir: at });
          if (a.source === "path" && f && config.laneLogs && laneLogRoute(config.laneLogs, f)) {
            throw new Error(`Use the configured Workbench logsDir path: ${config.laneLogs.root}`);
          }
          return f && isUnderRoots(f, roots) ? f : null;
        };

        let chosen: Chosen | undefined, pin: LogPin | undefined, pending = false;
        let starting: Undecided | undefined, lastPending: Undecided | undefined;
        const started = Date.now(), deadline = started + a.timeoutSec * 1000;
        let followed: string | undefined;
        guard = a.action === "wait" ? untilPopup(config, async (p) => {
          if (a.source === "workbench") return chosen ? p.pid === chosen.pid : p.own && p.workbench && (p.created ?? 0) >= (newerThan ?? 0);
          if (a.source !== "path" && (p.workbench || /Server/i.test(p.image) !== (a.source === "server" || a.source === "dstServer"))) return false;
          const cmd = (await processInfoAsync(p.pid, true))?.cmd;
          if (!cmd) return false;
          const logs = flag(cmd, "-logsDir");
          const own = logs ?? flag(cmd, "-profile");
          if (followed) {
            if (logs && spelling(logs) === spelling(dirname(followed))) return true;
            return isContained(spelling(own ?? join(myGamesDir(), p.workbench ? "ArmaReforgerWorkbench" : "ArmaReforger")), spelling(followed)) && Math.abs(folderTime(dirname(followed)) - (p.created ?? NaN)) <= 10_000;
          }
          const dated = [dir, dirname(dir)].map(folderTime).find((time) => !Number.isNaN(time));
          if (dated !== undefined && !(Math.abs(dated - (p.created ?? NaN)) <= 10_000)) return false;
          const home = own ?? join(myGamesDir(), p.workbench ? "ArmaReforgerWorkbench" : "ArmaReforger");
          const bases = a.source === "client" ? [config.clientProfilesRoot, join(myGamesDir(), "ArmaReforger")] : [dir];
          return (p.created ?? 0) >= (newerThan ?? 0) && bases.some((b) => isContained(spelling(home), spelling(b)) || isContained(spelling(b), spelling(home)));
        }) : undefined;
        const prefix = () => chosen ? `${logLine(chosen)}\n` : "";
        const meta = () => chosen ? { workbenchLog: { folder: chosen.folder, why: chosen.why, ...(chosen.bestEffort && { bestEffort: true }) } } : {};
        if (a.source === "workbench") {
          if (a.action === "wait" && !a.patterns?.length) return text("wait needs patterns", true);
          for (;;) {
            const c = chosen ?? (a.action === "wait" ? await resolveBy(ownLog, deadline, lastPending ?? starting) : (await ownLog())[0]);
            starting = "undecided" in c && c.pending === "starting" ? c : undefined;
            lastPending = profiled && "undecided" in c && c.pending ? c : undefined;
            let why: string;
            if ("undecided" in c) {
              why = logLine(c);
              if (!c.pending) return text(why, true);
            } else if (newerThan !== undefined && c.created < newerThan) {
              why = `Workbench log not decided: run before newerThan. Candidates: ${c.folder}`;
            } else {
              chosen = c;
              pin = pinLog(c.folder, a.file, c.valid);
              if (pin && (a.action === "scan" || Date.now() < deadline)) break;
              why = `${logLine(c)}\n${pin ? "The wait deadline expired" : `No ${a.file}.log yet`}`;
            }
            if (a.action === "scan") return text(why, true);
            const exited = a.pid !== undefined && !isAlive(a.pid);
            const remaining = deadline - Date.now();
            const popup = guard?.popup();
            if (popup || exited || remaining <= 0) {
              const status = popup ? "popup" : exited ? "exited" : starting ? "timeout" : "no-log";
              return text(`${why}\n${status}\n\n\`\`\`json\n${JSON.stringify({ status, file: null, matched: [], fatal: [], cursor: 0, elapsedSec: (Date.now()-started)/1000, linesRead: 0, ...meta() }, null, 2)}\n\`\`\``);
            }
            pending = true;
            await sleep(Math.min(2000, remaining));
          }
        }
        if (a.action === "scan") {
          const opts = {
            from: a.from,
            extract: a.extract?.map(regex),
            harnessTag: a.harnessTag,
            maxRows: a.maxRows,
            assert: a.assert && {
              mustMatch: a.assert.mustMatch?.map(regex),
              mustNotMatch: a.assert.mustNotMatch?.map(regex),
              noScriptErrorsIn: a.assert.noScriptErrorsIn,
            },
          };
          if (selectLane) pin = selectLane() ?? undefined;
          const file = pin?.file ?? (selectLane ? null : resolve());
          if (!file) return text(`No ${a.file}.log found under ${dir}`, true);
          const r = { ...scan({ file, ...opts, pin }), ...meta() };
          const passed = r.assertions.filter((x) => x.pass).length;
          const summary = `scan: ${r.linesRead} lines, ${r.rowsTotal} rows${r.rowsTotal > r.rows.length ? ` (${r.rows.length} shown)` : ""}, E ${r.counts.E} W ${r.counts.W} F ${r.counts.F}` +
            (r.assertions.length ? `, assertions ${passed}/${r.assertions.length} pass` : "");
          return text(`${prefix()}${summary}\n\n\`\`\`json\n${JSON.stringify(r, null, 2)}\n\`\`\``);
        }

        if (!a.patterns?.length) return text("wait needs patterns", true);
        const log = pin ? () => pin!.file : selectLane ?? resolve;
        const result = await waitFor({
          log: () => {
            const f = log();
            followed = typeof f === "string" ? f : f?.file;
            return f;
          },
          pin, signal: guard?.signal,
          patterns: a.patterns.map((p) => ({ name: p.name, regex: regex(p.regex) })),
          match: a.match,
          failPatterns: a.failPatterns ? a.failPatterns.map(regex) : DEFAULT_FAIL_PATTERNS,
          from: a.from ?? (pending || (pin?.bornMs ?? 0) > started ? "start" : undefined),
          pid: a.pid,
          timeoutMs: pin ? Math.max(0, deadline - Date.now()) : a.timeoutSec * 1000,
        });
        const r = { ...result, ...(guard?.popup() && result.status === "exited" && { status: "popup" as const }), ...meta() };
        if (pin) r.elapsedSec = (Date.now() - started) / 1000;
        const summary = `${r.status}${r.matched.length ? `: ${r.matched.map((m) => m.name).join(", ")}` : ""} after ${r.elapsedSec.toFixed(1)} s, ${r.linesRead} lines read`;
        return text(`${prefix()}${summary}\n\n\`\`\`json\n${JSON.stringify(r, null, 2)}\n\`\`\``);
      } catch (e) {
        return text(profiled ? "log_watch failed: log evidence or options could not be read" : `log_watch failed: ${e instanceof Error ? e.message : String(e)}`, true);
      } finally {
        guard?.stop();
      }
    }
  );
}
