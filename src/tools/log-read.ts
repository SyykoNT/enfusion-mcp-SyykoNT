import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { logLine, noClient, pinLog, profileLogPathRefusal, type LogPin, type ResolveWorkbench } from "../workbench/own-log.js";
import type { Config } from "../config.js";
import { checkLaneLogRoot, laneWorkbenchLogs } from "../workbench/cli.js";
import { myGamesDir } from "../utils/game-paths.js";
import { fenced, isUnderRoots, resolveLogFile } from "../utils/logwatch.js";
import { runWorker } from "../utils/worker-run.js";
import { newCarry, parseLogChunk } from "../watchdog/signals.js";
import { laneLogNames, laneLogRoute, laneLogSelection, laneLogSession, logRoots } from "./log-watch.js";
import { clientLogSessions } from "./game.js";
import { inlineFlags } from "../utils/user-regex.js";

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });
const json = (o: unknown) => `\`\`\`json\n${JSON.stringify(o, null, 2)}\n\`\`\``;

const DEADLINE_MS = 10_000;
const CHUNK = 4 * 1024 * 1024;
const MAX_SHOW = 2000;

function namedRoots(config: Config): Record<string, string> {
  return { workbench: laneWorkbenchLogs(config), game: join(myGamesDir(), "ArmaReforger", "logs"), server: config.serverProfilePath };
}

const clientLogsWhere = (config: Config) => `${join(config.clientProfilesRoot, "game", "*", "logs")} or ${namedRoots(config).game}`;

const same = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
const logsDir = (root: string) => (existsSync(join(root, "logs")) ? join(root, "logs") : root);

function sessions(root: string): string[] {
  const dir = logsDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith("logs_"))
    .map((e) => e.name)
    .sort()
    .reverse();
}

const startTime = (name: string) => {
  const m = /^logs_(\d{4}-\d\d-\d\d)_(\d\d)-(\d\d)-(\d\d)/.exec(name);
  return m ? `${m[1]} ${m[2]}:${m[3]}:${m[4]}` : undefined;
};

interface Reload {
  line: number;
  offset: number;
  time?: string;
  endLine?: number;
}

const MARKER = Buffer.from("Reloading game scripts");
function lastReload(file: string, pin?: LogPin): Reload | undefined {
  const fd = pin ? pin.open() : openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    let last: Reload | undefined;
    let base = 0;
    let line = 1;
    let carry = Buffer.alloc(0);
    for (let at = 0; at < size; ) {
      const b = Buffer.alloc(Math.min(CHUNK, size - at));
      at += readSync(fd, b, 0, b.length, at);
      const data = carry.length ? Buffer.concat([carry, b]) : b;
      const end = at >= size ? data.length : data.lastIndexOf(10) + 1;
      let p = 0;
      const countTo = (stop: number) => {
        for (let lf = data.indexOf(10, p); lf >= 0 && lf < stop; lf = data.indexOf(10, lf + 1)) {
          line++;
          p = lf + 1;
        }
      };
      for (let m = data.indexOf(MARKER); m >= 0 && m < end; m = data.indexOf(MARKER, m + 1)) {
        countTo(m);
        const s = data.lastIndexOf(10, m) + 1;
        let e = data.indexOf(10, m);
        if (e < 0 || e > end) e = end;
        const l = data.toString("utf8", s, e).replace(/\r$/, "");
        const kind = parseLogChunk(`${l}\n`, newCarry(0)).events[0]?.kind;
        if (kind === "reloadStart") last = { line, offset: base + s, time: /^\d\d:\d\d:\d\d\.\d{3}/.exec(l)?.[0] };
        else if (kind === "reloadEnd" && last && last.endLine === undefined) last.endLine = line;
        m = e;
      }
      countTo(end);
      carry = Buffer.from(data.subarray(end));
      base += end;
    }
    return last;
  } finally {
    closeSync(fd);
  }
}

const PAGE_WORKER = `
const { parentPort, workerData: d } = require("node:worker_threads");
const fs = require("node:fs");
const pos = new Float64Array(d.shared);
const level = d.level ? new RegExp(d.level) : null;
const re = d.regex ? new RegExp(d.regex, d.flags) : null;
const fd = d.fd ?? fs.openSync(d.file, "r");
const size = fs.fstatSync(fd).size;
let at = d.offset, n = d.line, found = 0, buf = Buffer.alloc(0);
while (found < d.limit) {
  let lf = buf.indexOf(10);
  if (lf < 0) {
    const readAt = at + buf.length;
    if (readAt >= size) {
      if (!buf.length) break;
      lf = buf.length;
    } else {
      const b = Buffer.alloc(Math.min(${CHUNK}, size - readAt));
      const got = fs.readSync(fd, b, 0, b.length, readAt);
      buf = Buffer.concat([buf, b.subarray(0, got)]);
      continue;
    }
  }
  let t = buf.toString("utf8", 0, lf);
  if (t.endsWith("\\r")) t = t.slice(0, -1);
  const next = at + Math.min(lf + 1, buf.length);
  if ((!level || level.test(t)) && (!re || re.test(t))) {
    found++;
    parentPort.postMessage({ n, text: t.length > ${MAX_SHOW} ? t.slice(0, ${MAX_SHOW}) + " [cut: " + t.length + " chars]" : t, next });
  }
  buf = buf.subarray(lf + 1);
  at = next;
  n++;
  pos[0] = at;
  pos[1] = n;
}
if (d.fd === undefined) fs.closeSync(fd);
parentPort.postMessage({ done: true, end: at >= size });
`;

interface PageMsg {
  n: number;
  text: string;
  next: number;
  done?: undefined;
}
type Msg = PageMsg | { done: true; end: boolean };

const LEVEL_WORDS = new Map([["error", "E"], ["errors", "E"], ["warning", "W"], ["warnings", "W"], ["warn", "W"], ["info", "I"], ["debug", "D"]]);

export function registerLogRead(server: McpServer, config: Config, ownLog: ResolveWorkbench = noClient): void {
  server.registerTool(
    "log_sessions",
    {
      description:
        "List the log sources the log tools may read (Workbench, game client, dedicated and mission servers, Dedicated Server Tool " +
        "profiles, ENFUSION_LOG_ROOTS) and each one's newest logs_* session folders with start time and .log file sizes. Read only.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(5).describe("Session folders per source, newest first"),
      },
    },
    async (a) => {
      try {
        const limit = a.limit ?? 5;
        const named = Object.entries(namedRoots(config));
        const out = logRoots(config).map((root) => {
          const source = named.find(([, r]) => same(r, root))?.[0] ?? "root";
          const lane = config.laneLogs;
          if (lane && laneLogRoute(lane, root)) {
            const empty = { source, root, exists: false, sessionsTotal: 0, sessions: [] };
            if (!same(root, lane.root)) return empty;
            try {
              const list = laneLogNames(lane).flatMap(name => {
                try {
                  const s = laneLogSession(lane, name);
                  return s ? [{ ...s, name }] : [];
                } catch { return []; }
              });
              const sessions = list.slice(0, limit).flatMap(({ dir, name, valid }) => {
                if (!valid()) return [];
                const files = readdirSync(dir).filter(f => f.toLowerCase().endsWith(".log")).flatMap(f => {
                  if (!valid()) return [];
                  const entry = lstatSync(join(dir, f), { throwIfNoEntry: false });
                  return entry?.isFile() && entry.nlink === 1 ? [{ name: f, size: entry.size }] : [];
                });
                return valid() ? [{ name, start: startTime(name), files }] : [];
              });
              checkLaneLogRoot(lane);
              return { source, root, exists: true, sessionsTotal: list.length, sessions };
            } catch { return empty; }
          }
          const game = source === "game";
          const list = game ? clientLogSessions(config) : sessions(root).map((name) => join(logsDir(root), name));
          return {
            source,
            root,
            exists: existsSync(root),
            sessionsTotal: list.length,
            sessions: list.slice(0, limit).map((dir) => {
              const name = basename(dir);
              const files = readdirSync(dir, { withFileTypes: true })
                .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".log"))
                .map((e) => ({ name: e.name, size: statSync(join(dir, e.name)).size }));
              return { name, start: startTime(name), files, ...(game ? { dir } : {}) };
            }),
          };
        });
        const found = out.filter((r) => r.exists).length;
        return text(`${out.length} log sources, ${found} exist, ${out.length - found} missing\n\n${json(out)}`);
      } catch (e) {
        return text(`log_sessions failed: ${e instanceof Error ? e.message : String(e)}`, true);
      }
    }
  );

  server.registerTool(
    "log_read",
    {
      description:
        "Read one Workbench, game or server log a page at a time, by default from the last script reload, with level and regex " +
        "filters. Give path (a .log file or a logs_* folder under an allowed log root) or source (workbench, game, server, or a " +
        "root as log_sessions lists it) plus an optional session. Each reply has a cursor for the next page. Read only.",
      inputSchema: {
        path: z.string().optional().describe("A .log file or a logs_* session folder under an allowed log root"),
        source: z.string().optional().describe("workbench, game, server, or a root path as log_sessions lists it"),
        session: z.string().optional().describe("(source) logs_* folder name; default this session's run for Workbench, newest for other sources"),
        file: z.enum(["console", "script", "error"]).default("console").describe("Log file in the session folder"),
        from: z.string().default("reload").describe("reload (the last script reload start; whole log when none), start, or a cursor from an earlier reply"),
        level: z.array(z.preprocess((v) => LEVEL_WORDS.get(String(v).toLowerCase()) ?? v, z.string().regex(/^[A-Za-z]$/))).optional().describe('Keep lines with these tags, for example ["E", "W"] for (E) and (W)'),
        regex: z.string().optional().describe("Keep lines matching this JavaScript regex (a leading (?i) is accepted)"),
        caseSensitive: z.boolean().default(false).describe("Regex is case-insensitive unless true"),
        limit: z.number().int().min(1).max(1000).default(200).describe("Lines per page"),
      },
    },
    async (a) => {
      const profiled = config.profile !== undefined;
      if (profiled && (a.path !== undefined || (a.source === "workbench" && a.session !== undefined) ||
          (a.source !== undefined && !["workbench", "game", "server"].includes(a.source)))) return text(profileLogPathRefusal, true);
      try {
        const file = a.file ?? "console";
        const from = a.from ?? "reload";
        const limit = a.limit ?? 200;
        const { source: regex, flags } = inlineFlags(a.regex ?? "", a.caseSensitive ? "" : "i");
        if (a.regex !== undefined) {
          try {
            new RegExp(regex, flags);
          } catch (e) {
            return text(`Invalid regex: ${(e as Error).message}`, true);
          }
        }
        const cursor = /^(\d+):(\d+)$/.exec(from);
        if (from !== "reload" && from !== "start" && !cursor) return text(`from must be reload, start or a cursor such as 1234:56, not "${from}"`, true);

        const roots = logRoots(config);
        let log: string | null;
        let pin: LogPin | undefined;
        let provenance: string | undefined;
        const lane = config.laneLogs;
        const lanePath = a.path || (a.source === "workbench" && a.session !== undefined ? laneWorkbenchLogs(config) :
          a.source && !["workbench", "game", "server"].includes(a.source) ? a.source : undefined);
        if (lane && lanePath && laneLogRoute(lane, lanePath)) {
          if (!a.path && !same(lanePath, lane.root)) return text(`Use the configured Workbench logsDir path: ${lane.root}`, true);
          pin = laneLogSelection(lane, { dir: lanePath, file }, a.path ? undefined : a.session)() ?? undefined;
          log = pin?.file ?? null;
          if (log) provenance = `Workbench log: ${dirname(log)} (explicit)`;
        } else if (a.path) {
          if (!isUnderRoots(a.path, roots)) return text(`Path is not under an allowed log root: ${a.path}`, true);
          const isFile = statSync(a.path).isFile();
          if (isFile && !a.path.toLowerCase().endsWith(".log")) return text(`Not a .log file: ${a.path}`, true);
          log = isFile ? a.path : resolveLogFile({ dir: a.path, file });
        } else if (a.source === "workbench" && a.session === undefined) {
          const [c] = await ownLog();
          provenance = logLine(c);
          if ("undecided" in c) return text(provenance, true);
          pin = pinLog(c.folder, file, c.valid);
          if (!pin) return text(`${provenance}\nNo ${file}.log there`, true);
          log = pin.file;
        } else if (a.source === "game") {
          const list = clientLogSessions(config);
          const dir = a.session ? list.find((d) => basename(d) === a.session) : list[0];
          if (!list.length) return text(`No logs_* session folders in ${clientLogsWhere(config)}`, true);
          if (!dir) return text(`Unknown session "${a.session}" in ${clientLogsWhere(config)}`, true);
          log = resolveLogFile({ dir, file });
        } else if (a.source) {
          const root = namedRoots(config)[a.source] ?? roots.find((r) => same(r, a.source!));
          if (!root) return text(`Unknown source "${a.source}": use workbench, game, server, or a root as log_sessions lists it`, true);
          const list = sessions(root);
          const session = a.session ?? list[0];
          if (!session) return text(`No logs_* session folders in ${logsDir(root)}`, true);
          if (!list.includes(session)) return text(`Unknown session "${session}" in ${logsDir(root)}`, true);
          log = resolveLogFile({ dir: join(logsDir(root), session), file });
        } else {
          return text("Give path or source", true);
        }
        if (!log) return text(`No ${file}.log there`, true);
        if (!pin && lane && (a.path || (a.source && !["workbench", "game", "server"].includes(a.source))) && laneLogRoute(lane, log)) {
          return text(`Use the configured Workbench logsDir path: ${lane.root}`, true);
        }
        if (!pin && !isUnderRoots(log, roots)) return text(`Path is not under an allowed log root: ${log}`, true);
        if (!pin && a.source === "workbench") provenance = `Workbench log: ${dirname(log)} (explicit)`;

        let start = { offset: 0, line: 1 };
        let reload: Reload | undefined;
        let note: string;
        if (cursor) {
          start = { offset: Number(cursor[1]), line: Number(cursor[2]) };
          note = `from cursor ${from}`;
        } else if (from === "start") {
          note = "from the start";
        } else if ((reload = lastReload(log, pin))) {
          start = { offset: reload.offset, line: reload.line };
          note = `from the last script reload at line ${reload.line}${reload.time ? ` (${reload.time})` : ""}, ` +
            (reload.endLine ? `ended at line ${reload.endLine}` : "no end line after it (still running, or it stopped)");
        } else {
          note = "no script reload in this log: from the start";
        }

        const shared = new SharedArrayBuffer(16);
        new Float64Array(shared).set([start.offset, start.line]);
        const level = a.level?.length ? `\\((${a.level.map((l) => l.toUpperCase()).join("|")})\\)` : undefined;
        const fd = pin?.open();
        const run = await runWorker<Msg>(PAGE_WORKER, { file: log, fd, offset: start.offset, line: start.line, limit, level, regex: a.regex === undefined ? undefined : regex, flags, shared }, DEADLINE_MS)
          .finally(() => { if (fd !== undefined) closeSync(fd); });
        const lines = run.messages.filter((m): m is PageMsg => !m.done);
        const done = run.messages.find((m) => m.done) as { end: boolean } | undefined;
        const pos = new Float64Array(shared);
        const lastLine = lines.at(-1);
        const next = lastLine && lastLine.next > pos[0] ? { offset: lastLine.next, line: lastLine.n + 1 } : { offset: pos[0], line: pos[1] };
        const end = done?.end ?? false;
        const filtered = !!(level || a.regex);
        const summary = [
          ...(provenance ? [provenance] : []),
          log,
          note,
          `${lines.length} lines${filtered ? " matched the filter" : ""} in this page` +
            (lines.length ? ` (lines ${lines[0].n} to ${lastLine!.n})` : ""),
          run.partial
            ? `partial: true, stopped at the ${DEADLINE_MS / 1000} s limit while reading line ${next.line}; continue with from "${next.offset}:${next.line}"`
            : end
              ? "end of log"
              : `next page: from "${next.offset}:${next.line}"`,
        ].join("\n");
        const body = lines.length ? `\n\n${fenced(lines.map((l) => `${l.n}: ${l.text}`).join("\n"))}` : "";
        const meta = {
          file: log,
          reload: reload ?? null,
          matched: lines.length,
          partial: run.partial,
          end,
          cursor: end ? null : `${next.offset}:${next.line}`,
        };
        return text(`${summary}${body}\n\n${json(meta)}`);
      } catch (e) {
        return text(profiled ? "log_read failed: log evidence could not be read" : `log_read failed: ${e instanceof Error ? e.message : String(e)}`, true);
      }
    }
  );
}
