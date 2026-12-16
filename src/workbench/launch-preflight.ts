import { execFile } from "node:child_process";
import { readFileSync, readdirSync, statSync, type Dirent } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.js";
import { WORKBENCH_INSTANCES, authorizingRecord, isWitnessed, pidInstanceFile, readInstance, readListeners, type Instance, type ReporterWitness, type workbenchOwnership } from "../utils/instances.js";
import { sleep } from "../utils/process.js";
import { workbenchImages } from "../utils/workbench-image.js";
import { LOCAL_HOSTS } from "../watchdog/auto-attach.js";
import { isLiftedLane, laneMismatch } from "../utils/lane-acting.js";
import { endExactProcess, fileId, launchExe } from "../utils/lane-process.js";
import { sweepCrashes, WATCH_DIR } from "../watchdog/wb-watch.js";
import { copyProfileCrash } from "../watchdog/profile-crash-copy.js";
import { parseCrashLog } from "../watchdog/signals.js";
import { crashLogsDir, laneWorkbenchLogs } from "./cli.js";

export const STOCK_IDENTITY = "Arma Reforger Workbench";
const DEFAULT_NET_API_PORT = 5775;
const END_WAIT_MS = 10_000;
const END_POLL_MS = 500;
const TAIL_LINES = 15;
const TAIL_WIDTH = 300;

export interface NetApiValues {
  enabled?: number;
  port?: number;
}

export interface ProcRow {
  pid: number;
  ppid: number;
  name: string;
  path?: string;
  created?: number;
}

const run = (file: string, args: string[], timeout: number) =>
  new Promise<string>((done, fail) =>
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, out) => (err ? fail(err) : done(String(out))))
  );

const madeAt = (path: string): number => {
  const s = statSync(path);
  return s.birthtimeMs || s.mtimeMs;
};

export function parseNetApiKey(out: string): NetApiValues {
  if (!/^HKEY_CURRENT_USER\\/m.test(out)) throw new Error("reg query returned no key");
  const value = (name: string) => {
    const m = out.match(new RegExp(`^\\s+${name}\\s+REG_\\w+\\s+(\\S*)\\s*$`, "m"));
    return m ? Number(m[1] || NaN) : undefined;
  };
  return { enabled: value("NetAPI_Enabled"), port: value("NetAPI_Port") };
}

export function parseProcRows(out: string): ProcRow[] {
  const raw = JSON.parse(out.trim() || "[]");
  return (Array.isArray(raw) ? raw : [raw]).map((r) => ({
    pid: r.ProcessId, ppid: r.ParentProcessId, name: String(r.Name ?? ""), path: r.ExecutablePath ?? undefined, created: r.Created ?? undefined,
  }));
}

async function readProcesses(pids: number[]): Promise<ProcRow[]> {
  const filter = ["ProcessId=$PID", "Name='CrashReporter.exe'", ...pids.map((p) => `ProcessId=${Math.trunc(p)}`)].join(" OR ");
  const ps =
    `$ErrorActionPreference='Stop';$r=@(Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,` +
    `@{n='Created';e={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}});ConvertTo-Json -Compress -InputObject @{self=$PID;rows=$r}`;
  const out = await run("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")], 10_000);
  const { self, rows } = JSON.parse(out.trim());
  const all = parseProcRows(JSON.stringify(rows));
  if (!all.some((r) => r.pid === self)) throw new Error("the process query returned no rows");
  return all.filter((r) => r.pid !== self);
}

export const probe = {
  platform: process.platform as NodeJS.Platform,
  listeners: readListeners,
  netApi: async (key: string): Promise<NetApiValues> => parseNetApiKey(await run("reg", ["query", key], 5_000)),
  processes: readProcesses,
  alive: (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== "ESRCH";
    }
  },
  kill: async (pid: number, timeoutMs: number, seen: { created?: number; path?: string } = {}, refuse?: () => string | undefined): Promise<string | void> => {
    const { created, path } = seen;
    if (created === undefined || !path) return "its creation time or image path could not be read";
    return endExactProcess({ pid, created, exe: path }, Math.max(1, Math.ceil(timeoutMs)), refuse).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
  },
  record: (pid: number): Instance | undefined => readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid)),
  witnessed: (w: ReporterWitness): boolean => isWitnessed(w),
  refusal: (parent: number, created: number, config: Pick<Config, "lane" | "profile">): string | undefined =>
    authorizingRecord({ pid: parent, created }, { lane: config.lane, profile: config.profile }).why,
  saveCrashes: async (config: Config, since: number, limits: { capMs?: number } = {}): Promise<string> => {
    const dest = crashLogsDir(config);
    if (!dest) throw new Error("no usable crash logs folder");
    const logs = laneWorkbenchLogs(config);
    const r = await sweepCrashes(logs, dest, WATCH_DIR, { workbenchLaneExes: config.workbenchLaneExes, ...limits });
    const left = (r.skipped ?? []).filter((name) => {
      try {
        return madeAt(join(logs, name)) >= since - 2000;
      } catch {
        return true;
      }
    });
    const leftOut = left.length ? `log folders were left out of the copy because a Workbench is running: ${left.join(", ")}` : "";
    const bad = [...r.errors, ...(r.capped ? [`the copy stopped at its time cap before ${(r.unreached ?? []).join(", ")}`] : [])];
    const why = [
      r.rootError ? `the crash logs folder ${logs} could not be read (${r.rootError})` : "",
      bad.length ? `the crash logs could not be copied (${bad.join("; ")})` : "",
      leftOut,
    ].filter(Boolean);
    if (why.length) throw new Error(why.join("; "));
    return r.saved.length ? `crash logs were copied to ${dest}` : `there were no new crash logs to copy to ${dest}`;
  },
  wait: sleep as (ms: number) => Promise<unknown>,
};

export type PreflightProbe = typeof probe & { copyProfileCrash?: typeof copyProfileCrash };

export const checkable = (p: PreflightProbe, host: string) => p.platform === "win32" && LOCAL_HOSTS.includes(host.toLowerCase());

export function netApiKey(config: Pick<Config, "laneIdentity" | "workbenchLaneExe">): string | undefined {
  const identity = config.laneIdentity ?? (config.workbenchLaneExe ? undefined : STOCK_IDENTITY);
  return identity && `HKCU\\Software\\Bohemia Interactive\\${identity}\\Workbench`;
}

export function netApiProblem(v: NetApiValues, port: number, key: string): string | undefined {
  if (v.enabled === undefined) {
    return `NET API values missing: ${key} has no NetAPI_Enabled value (a settings key this Workbench has not written yet). Start it once by hand and turn on File > Options > General > Net API.`;
  }
  if (v.enabled !== 1) return `NET API off: NetAPI_Enabled in ${key} is ${v.enabled}. Turn it on in Workbench: File > Options > General > Net API.`;
  if ((v.port ?? DEFAULT_NET_API_PORT) === port) return undefined;
  return `NET API port mismatch: NetAPI_Port in ${key} is ${v.port ?? `absent (so ${DEFAULT_NET_API_PORT})`}, but this MCP uses port ${port}.`;
}

export async function checkNetApi(
  config: Pick<Config, "laneIdentity" | "workbenchLaneExe">,
  port: number,
  p: PreflightProbe
): Promise<{ problem?: string; unchecked?: string }> {
  const key = netApiKey(config);
  if (!key) return { unchecked: "this lane's exe has no identity in the lanes file, so its registry key is unknown" };
  try {
    return { problem: netApiProblem(await p.netApi(key), port, key) };
  } catch (e) {
    return { unchecked: `${key} could not be read (${e instanceof Error ? e.message.split("\n")[0] : String(e)})` };
  }
}

export interface PreflightInput {
  config: Config;
  host: string;
  port: number;
  probe: PreflightProbe;
  owner: (inTime: () => boolean) => ReturnType<typeof workbenchOwnership>;
}

interface Snapshot {
  pids: number[];
  rows: ProcRow[];
  held?: string;
}

export function portPids(listeners: string, port: number): number[] {
  const data: unknown = listeners ? JSON.parse(listeners) : [];
  const rows = (Array.isArray(data) ? data : [data]) as { LocalPort?: unknown; OwningProcess?: unknown }[];
  if (!rows.length) throw new Error("the listener read failed");
  const pids = new Set<number>();
  for (const r of rows) {
    if (Number.isInteger(r?.LocalPort) && r.LocalPort !== port) continue;
    if (r?.LocalPort !== port || !Number.isInteger(r.OwningProcess)) throw new Error(`the listener read has a bad row: ${JSON.stringify(r)}`);
    pids.add(r.OwningProcess as number);
  }
  return [...pids];
}

const isReporter = (r: ProcRow) => r.name.toLowerCase() === "crashreporter.exe";

function leftReporters(i: Pick<PreflightInput, "config" | "port" | "probe">, rows: ProcRow[], admits?: (r: Instance) => boolean): { reporter: ProcRow; since: number }[] {
  const own = isLiftedLane(i.config) ? launchExe(i.config).id : undefined;
  return rows.flatMap((r) => {
    if (!isReporter(r)) return [];
    const rec = i.probe.record(r.ppid);
    const ours = !!rec && rec.kind === "workbench" && rec.pid === r.ppid && rec.port === i.port && rec.profile === i.config.profile &&
      Number.isFinite(rec.created) && Number.isFinite(r.created) && r.created! >= rec.created! - 1000 &&
      (i.config.profile === undefined || !laneMismatch(i.config, rec)) &&
      (!isLiftedLane(i.config) || (own !== undefined && fileId(String(rec.exe)) === own));
    return ours && (!admits || admits(rec)) && !i.probe.alive(r.ppid) ? [{ reporter: r, since: rec.created! }] : [];
  });
}

const seenLive = (p: Pick<PreflightProbe, "witnessed">, x: { reporter: ProcRow; since: number }) =>
  p.witnessed({ pid: x.reporter.pid, created: x.reporter.created ?? NaN, parentPid: x.reporter.ppid, parentCreated: x.since });

const unaccounted = (pids: number[], left: ProcRow[]) => pids.filter((pid) => !left.some((r) => r.pid === pid || r.ppid === pid));

export const witnessedReporters = (i: Pick<PreflightInput, "config" | "port" | "probe">, rows: ProcRow[], admits: (r: Instance) => boolean) =>
  leftReporters(i, rows, admits).filter((x) => seenLive(i.probe, x));

export async function leftoverHoldsPort(i: PreflightInput): Promise<boolean> {
  if (!checkable(i.probe, i.host)) return false;
  try {
    const pids = portPids(await i.probe.listeners(), i.port);
    const left = leftReporters(i, await i.probe.processes(pids)).filter((x) => seenLive(i.probe, x)).map((x) => x.reporter);
    return pids.length > 0 && left.length > 0 && !unaccounted(pids, left).length;
  } catch {
    return false;
  }
}

export async function preflight(i: PreflightInput): Promise<{ refuse?: string; notes: string[]; effects?: string[] }> {
  const notes: string[] = [];
  const effects: string[] = [];
  const { probe: p, port, config } = i;
  if (!checkable(p, i.host)) return { notes };
  const done = () => ({ notes, ...(effects.length ? { effects } : {}) });
  const refused = (why: string) => ({ refuse: [`Refused: ${why}`, ...notes].join("\n\n"), ...done() });

  const net = await checkNetApi(config, port, p);
  if (net.problem) return refused(`${net.problem} Nothing was written or started.`);
  if (net.unchecked) notes.push(`NET API setting not checked: ${net.unchecked}`);
  const profile = config.profile !== undefined;
  const notFree = "The lane's NET API port could not be verified free. Check the lane in stdio before trying again.";

  let deadline: number | undefined;
  const expired = () => deadline !== undefined && Date.now() >= deadline;

  const inspect = async (): Promise<Snapshot | typeof LATE> => {
    if (expired()) return LATE;
    const pids = portPids(await p.listeners(), port);
    if (expired()) return LATE;
    if (profile && pids.length) return { pids, rows: [], held: notFree };
    const rows = await p.processes(pids);
    const readable = pids.flatMap((pid) => rows.find((r) => r.pid === pid) ?? []);
    const live = readable.filter((r) => !isReporter(r));
    const describe = (list: ProcRow[]) => list.map((r) => `PID ${r.pid} (${r.name}${r.path ? `, ${r.path}` : ""})`).join(", ");
    const names = describe(live);
    const also = (list: ProcRow[]) => (list.length ? `; ${describe(list)} also listens on it` : "");
    const missed: number[] = [];
    for (const pid of pids) {
      if (rows.some((r) => r.pid === pid)) continue;
      if (expired()) return LATE;
      if (p.alive(pid)) missed.push(pid);
    }
    if (missed.length) throw new Error(`PID ${missed.join(", ")} is running but could not be read${also(readable)}`);
    let held: string | undefined;
    if (live.length) {
      const images = workbenchImages(config).map((n) => n.toLowerCase());
      const wb = live.find((r) => images.includes(r.name.toLowerCase()));
      let label = "";
      if (wb) {
        if (expired()) return LATE;
        const o = await i.owner(() => !expired());
        if (expired()) return LATE;
        if (o.listeners || o.pid !== wb.pid || o.proc?.pid !== wb.pid) {
          throw new Error(`${names} holds it, and whose Workbench it is could not be told (${o.why})${also(readable.filter(isReporter))}`);
        }
        label = `, a Workbench that is ${o.state === "owned" ? "owned" : "foreign"}`;
      }
      held = `port ${port} is held by ${names}${label}.`;
    }
    return { pids, rows, held };
  };
  let latest: Snapshot | undefined;
  let fresh = false;
  let left: ProcRow[] = [];
  const asked: ProcRow[] = [];
  let copied = "";
  const running = () => left.filter((r) => latest!.rows.some((x) => x.pid === r.pid && isReporter(x) && x.created === r.created));
  const ended = () => {
    for (const r of asked) {
      const who = `CrashReporter PID ${r.pid}, left by Workbench PID ${r.ppid}`;
      effects.push(`an end request was sent to ${who}`);
      if (!fresh) notes.push(`Sent an end request to ${who}; ${copied}. It was not read again, so whether it is gone is not known.`);
      else if (!running().includes(r)) notes.push(`Ended ${who}; ${copied}.`);
    }
  };
  try {
    const first = (latest = (await inspect()) as Snapshot);
    if (first.held) return refused(`${first.held} Nothing was written or started.`);

    let found = leftReporters(i, first.rows);
    if (profile) {
      const unavailable = "crash copy is not available for this profile launch yet";
      if (!isLiftedLane(config) || !config.laneLogs) {
        if (found.some(({ reporter, since }) => p.refusal(reporter.ppid, since, config) === undefined)) notes.push(unavailable);
        return done();
      }
      let stop = false, verified = false;
      const processed = new Set<string>();
      found.sort((a, b) => a.reporter.ppid - b.reporter.ppid || a.since - b.since);
      for (const { reporter, since } of found) {
        const pid = reporter.ppid, key = `${pid}:${since}`;
        if (processed.has(key)) continue;
        processed.add(key);
        if (p.refusal(pid, since, config) !== undefined) continue;
        const verdict = await (p.copyProfileCrash ?? copyProfileCrash)(config, port, { pid, created: since }, () => launchExe(config).exe);
        if (verdict.unproven && !notes.includes(unavailable)) notes.push(unavailable);
        if (verdict.note) notes.push(verdict.note);
        effects.push(...(verdict.effects ?? []));
        stop ||= !!verdict.stop;
        verified ||= !!verdict.verified;
      }
      if (stop) return refused("crash logs of this profile's previous run on this lane could not all be saved, so nothing was started to keep them. No CrashReporter was ended. Check the lane from a stdio session.");
      if (verified) notes.push("No CrashReporter was ended.");
      return done();
    }
    if (isLiftedLane(config) && found.length) {
      notes.push(`CrashReporter PID ${found.map((x) => x.reporter.pid).join(", ")} was left: on lanes W2 to W9 wb_launch copies no crash logs and ends nothing. Close it by hand.`);
      found = [];
    }
    const seen = found.filter((x) => seenLive(p, x));
    const unseen = found.filter((x) => !seen.includes(x));
    if (unseen.length) {
      notes.push(`CrashReporter PID ${unseen.map((x) => x.reporter.pid).join(", ")} was left: no watcher saw it under Workbench PID ${unseen.map((x) => x.reporter.ppid).join(", ")} while that ran. Close it by hand.`);
    }
    left = seen.map((x) => x.reporter);
    const since = new Map(seen.map((x) => [x.reporter.pid, x.since]));
    const other = found.length ? unaccounted(first.pids, left) : [];
    if (other.length) {
      return refused(`port ${port} is also listed for PID ${other.join(", ")}, which no leftover of this lane's Workbench accounts for. Nothing was copied, ended, written or started.`);
    }
    if (left.length) {
      try {
        copied = await p.saveCrashes(config, Math.min(...since.values()));
        effects.push(copied);
      } catch (e) {
        effects.push("a crash log copy was started and did not finish");
        return refused(
          `CrashReporter PID ${left.map((r) => r.pid).join(", ")} was not ended: ${e instanceof Error ? e.message : String(e)}. ` +
            "No CrashReporter was ended and nothing was started."
        );
      }
    }

    const limit = `${END_WAIT_MS / 1000} s`;
    let late: "a read" | "an end request" | undefined;
    for (const r of left) {
      if (expired()) break;
      const read = await within(p.processes([r.pid]), deadline);
      if (read === LATE) {
        late = "a read";
        notes.push(`CrashReporter PID ${r.pid} was not ended: it could not be read again within ${limit} of the first end request.`);
        break;
      }
      const now = read.find((x) => x.pid === r.pid);
      if (!now || !isReporter(now) || now.created !== r.created) {
        notes.push(`CrashReporter PID ${r.pid} was not ended: it could not be read again as the same process.`);
        continue;
      }
      if (expired()) break;
      deadline ??= Date.now() + END_WAIT_MS;
      const kept = await within(p.kill(r.pid, deadline - Date.now(), now, () => p.refusal(r.ppid, since.get(r.pid)!, config)), deadline);
      if (typeof kept === "string") {
        notes.push(`CrashReporter PID ${r.pid} was not ended: ${kept}.`);
        continue;
      }
      asked.push(r);
      if (kept === LATE) {
        late = "an end request";
        break;
      }
    }
    if (!asked.length && !late && !first.pids.length) return done();

    while (!late && !expired()) {
      const read = await within(inspect(), deadline);
      if (read === LATE) {
        late = "a read";
        break;
      }
      latest = read;
      fresh = true;
      if (read.held) {
        ended();
        return refused(read.held);
      }
      if (expired()) break;
      if (!running().length && !read.pids.length) {
        ended();
        return done();
      }
      if (deadline === undefined) break;
      await p.wait(Math.max(0, Math.min(END_POLL_MS, deadline - Date.now())));
    }

    ended();
    const { pids, rows } = latest;
    const why: string[] = [];
    const up = running();
    if (up.length) why.push(`CrashReporter PID ${up.map((x) => x.pid).join(", ")} is still running`);
    if (pids.length) {
      const who = pids.map((pid) => `PID ${pid}${rows.some((x) => x.pid === pid) ? " (CrashReporter)" : ", which is no longer running"}`).join(" and ");
      const reporters = rows.filter(isReporter).map((x) => x.pid);
      const found = reporters.length ? `CrashReporter PID ${reporters.join(", ")} found` : "no CrashReporter found";
      why.push(`port ${port} is still listed for ${who}; ${found}. Only a CrashReporter left by a Workbench wb_launch started on this port, and seen under it while it ran, is ended`);
    }
    if (!why.length) why.push(`the CrashReporter's exit and the free port were not confirmed within ${limit}`);
    if (late === "a read") why.push(`a read did not finish within ${limit}, so what is named here is from an earlier read`);
    else if (asked.length && !fresh) {
      why.push(`${late ? `an end request did not finish within ${limit}` : `the ${limit} ran out`}, so what is named here is from the read before the end request`);
    } else if (late) why.push(`an end request did not finish within ${limit}`);
    const after = deadline === undefined ? "" : `${limit} after the end request, `;
    return refused(`${after}${why.join("; ")}.`);
  } catch (e) {
    ended();
    return refused(profile ? notFree : `could not check port ${port}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
const LATE = Symbol("late");

async function within<T>(read: Promise<T>, deadline: number | undefined): Promise<T | typeof LATE> {
  if (deadline === undefined) return read;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read, new Promise<typeof LATE>((done) => (timer = setTimeout(done, Math.max(0, deadline - Date.now()), LATE)))]);
  } finally {
    clearTimeout(timer);
  }
}

export interface CompileError {
  file?: string;
  line?: number;
  message?: string;
  module?: string;
}

const STAMPED_ERROR = /SCRIPT\s+\(E\): @"([^"]+?\.c),(\d+)": (.*)/;
const BARE_ERROR = /(?<![@"])(scripts\/[^"():]*?\.c)\((\d+)\): (.*)/i;
const CANT_COMPILE = /Can't compile "([^"]+)" script module/;

export function findCompileError(lines: string[]): CompileError | undefined {
  let found: CompileError | undefined;
  let module: string | undefined;
  for (const l of lines) {
    module ??= CANT_COMPILE.exec(l)?.[1];
    const m = found ? null : (STAMPED_ERROR.exec(l) ?? BARE_ERROR.exec(l));
    if (m) found = { file: m[1], line: Number(m[2]), message: m[3].split(/\d\d:\d\d:\d\d\.\d{3}/)[0].trim() };
    if (found && module) break;
  }
  return found && { ...found, module };
}

export type NoAnswerCause = "exited" | "handler compile error" | "NET API off" | "still loading";

export function classifyNoAnswer(i: {
  alive: boolean;
  lastCode?: string;
  seenListening: boolean;
  netApiProblem?: string;
  lines: string[];
}): { cause: NoAnswerCause; error?: CompileError } {
  if (!i.alive) return { cause: "exited" };
  const error = findCompileError(i.lines);
  if (error || i.lastCode === "API_ERROR") return { cause: "handler compile error", error };
  if (!i.seenListening && i.netApiProblem) return { cause: "NET API off" };
  return { cause: "still loading" };
}

export function runLogDir(logsRoot: string, launchedAt: number): string | undefined {
  let entries: Dirent[];
  try {
    entries = readdirSync(logsRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }
  let best: { dir: string; made: number } | undefined;
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith("logs_")) continue;
    const dir = join(logsRoot, e.name);
    try {
      const made = madeAt(dir);
      if (made >= launchedAt - 2000 && (!best || made > best.made)) best = { dir, made };
    } catch {
    }
  }
  return best?.dir;
}

export function runLog(logsRoot: string, launchedAt: number, recordedFolder?: string): { lines: string[]; tail: string; crash?: string } {
  const dir = recordedFolder ?? runLogDir(logsRoot, launchedAt);
  if (!dir) return { lines: [], tail: `no log folder for this run found under ${logsRoot}` };
  const file = join(dir, "console.log");
  let crash: string | undefined;
  try {
    const c = parseCrashLog(readFileSync(join(dir, "crash.log"), "utf-8"));
    if (c.reason) crash = `${c.reason}${c.file ? ` (${c.file}${c.line ? `:${c.line}` : ""})` : ""}`;
  } catch {
    crash = undefined;
  }
  let lines: string[];
  try {
    lines = readFileSync(file, "utf-8").split(/\r?\n/);
  } catch (e) {
    return { lines: [], crash, tail: `${file} could not be read (${e instanceof Error ? e.message : String(e)})` };
  }
  if (lines[lines.length - 1] === "") lines.pop();
  const last = lines.slice(-TAIL_LINES).map((l) => l.slice(0, TAIL_WIDTH));
  return { lines, crash, tail: `Last log lines (${file}):\n\`\`\`\n${last.join("\n")}\n\`\`\`` };
}

export interface NoAnswerRun {
  pid?: number;
  seconds: number;
  exitCode?: number | null;
  crash?: string;
  logsRoot?: string;
  netApiProblem?: string;
  worldPath?: boolean;
}

export function noAnswerText(r: { cause: NoAnswerCause; error?: CompileError }, run: NoAnswerRun): string {
  const who = `Workbench (PID ${run.pid})`;
  let text: string;
  if (r.cause === "exited") {
    text = run.pid
      ? `${who} exited ${run.seconds}s after launch, before its NET API answered (exit code ${run.exitCode ?? "unknown"}). ` +
        (run.crash ? `Crash reason: ${run.crash}. ` : "No crash reason was logged. ") +
        (run.logsRoot ? `Check its log folder (${run.logsRoot}) and, if it crashed, CrashReporter.` : "Log evidence unavailable; check CrashReporter.")
      : `Workbench did not connect: the start returned no PID, so no process is running.`;
  } else if (r.cause === "handler compile error") {
    const e = r.error;
    text =
      `${who} did not connect within ${run.seconds}s: ${e?.module ? "the scripts do not compile, so " : ""}the handler scripts did not load. ` +
      (e
        ? `First compile error: ${e.file}:${e.line}: ${e.message}${e.module ? `. Can't compile "${e.module}"` : ""}. Fix it, then try again.`
        : `No compile error was found in the log. Check the Script Editor, then try again.`) +
      ` It is still running and was left running.`;
  } else if (r.cause === "NET API off") {
    text = `${who} did not connect within ${run.seconds}s and its port never listened. ${run.netApiProblem} It is still running and was left running.`;
  } else {
    text =
      `${who} did not connect within ${run.seconds}s. It is still running and was left running.` +
      (run.worldPath ? " A dialog may be open in Workbench while the world loads; check the Workbench window." : "");
  }
  return `**No answer: ${r.cause}.** ${text}`;
}
