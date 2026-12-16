import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  rmSync, statSync, writeSync, fstatSync, lstatSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { MCP_HOME, checkLogEntries, loadConfig, parseAuthMode, plainLogTree, type AuthMode, type Config } from "../config.js";
import { logger } from "../utils/logger.js";
import { crashLogsDir, laneWorkbenchLogs } from "../workbench/cli.js";
import { crashReporters, fullImage, isAlive, processInfo, processVerdict, readProcessIdentity, sameProcessImage, sleep, spawnDetached, validCreation, type ProcInfo } from "../utils/process.js";
import {
  PROGRAM_METHODS,
  decide, dialogText, isDialog, isUnreadWin, likelyTrigger, leakAssertButton, loadedProjects, newCarry, parseCrashLog, parseLogChunk,
  type Dismiss, type LogCarry, type Signals, type WatchStateName,
} from "./signals.js";
import { answerDialog, dismissLeakAssert, holdProcess, probeDialogs, startProbe, type HeldProcess, type ProbeSample } from "./probe.js";
import { isDialogWindow } from "../dialogs/model.js";
import {
  authLine, authText, crashLine, decideAuth, dialogKind, parseAuthWindow, recentPresses, textHash,
  type AuthLog, type CrashLog, type WinInfo,
} from "./signals.js";
import { authDetails, copyCrashFiles, loadSetOf, type LoadSet } from "./auth.js";
import { findWorkbenchPids, isStockImage } from "../utils/workbench-image.js";
import { laneActingRefusal, laneMismatch } from "../utils/lane-acting.js";
import { saveCrashFolders, sweepLine, type SweepResult } from "./crash-sweep.js";
import { driftLine, loadSnapshot, lostBlocks, profileRoots, saveSnapshot, takeSnapshot, type SettingsSnapshot } from "./settings-drift.js";
import { lineEndingOf, rewriteFile, withLineEnding } from "../utils/rewrite-file.js";
import { homeAppend, homeMkdir, homeOpen, homeRemove, homeReplace, homeWriteExclusive, inHome, sha256 } from "../utils/held-files.js";
import { authorizingRecord, ownCreated, pidInstanceFile, readLaunchRecord, readRecord, sameInstanceRecord, writeWitness, WORKBENCH_INSTANCES, type Instance, type OwnershipDeps } from "../utils/instances.js";

export const WATCH_DIR = join(MCP_HOME, "watch");

export const VM_EXCEPTION = "Virtual machine exception";

export interface EventCursor {
  since: number;
  offset: number;
  file?: string;
  positioned?: boolean;
  torn?: boolean;
}

export function newEventCursor(dir = WATCH_DIR): EventCursor {
  const since = Date.now();
  try {
    const { dev, ino, size } = statSync(join(dir, "events.jsonl"), { bigint: true });
    return { since, offset: Number(size), file: `${dev}:${ino}`, positioned: true };
  } catch (e) {
    return { since, offset: 0, positioned: (e as NodeJS.ErrnoException).code === "ENOENT" };
  }
}
const SELF = fileURLToPath(import.meta.url);
const TICK_MS = 5000;

export interface WatchOpts {
  noDialogControls?: true;
  pid: number;
  startTime?: number;
  exe?: string;
  owned: boolean;
  stateDir: string;
  logsRoot?: string;
  logsId?: string;
  dismiss: Dismiss;
  autoRecover: boolean;
  recoverAfterMin: number;
  scriptAuth?: AuthMode;
  authScope?: Dismiss;
  crashDir?: string;
  settingsRoots?: string[];
  auto?: boolean;
  lane?: string;
  host: string;
  port: number;
  owner?: OwnershipDeps["owner"];
  ownerProfile?: string;
  profileMode?: boolean;
}

export interface WatchIdentity {
  host?: string;
  port?: number;
  started?: number;
  profile?: string;
}

const isLocalHost = (host: unknown) => typeof host === "string" && ["127.0.0.1", "localhost", "::1"].includes(host.toLowerCase());

export interface Endpoint {
  host: string;
  port: number;
  profile?: string;
}

export interface RunId {
  pid: number;
  started: number;
}

const positive = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;

function runOn(record: unknown, to: Endpoint): RunId | undefined {
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
  const r = record as WatchIdentity & { pid?: unknown };
  return positive(r.pid) && positive(r.started) && r.port === to.port && isLocalHost(r.host) && isLocalHost(to.host) && r.profile === to.profile
    ? { pid: r.pid, started: r.started }
    : undefined;
}

export function verifiedRun(states: unknown[], to: Endpoint): RunId | undefined {
  return states.reduce<RunId | undefined>((latest, s) => {
    const run = runOn(s, to);
    return run && (!latest || run.started > latest.started) ? run : latest;
  }, undefined);
}

export function attributed(record: unknown, to: Endpoint, run: RunId | undefined): boolean {
  const r = runOn(record, to);
  return !!r && !!run && r.pid === run.pid && r.started === run.started;
}

type WatchAnswer = "leak_assert" | "vm_exception" | "script_authorization" | "program_run";

const STALE_STATE_MS = 30_000;

function watchAnswers(o: WatchOpts): WatchAnswer[] {
  if (o.profileMode || o.noDialogControls || laneActingRefusal(o)) return [];
  const acts = (scope: Dismiss) => scope === "watched" || (scope === "owned" && o.owned);
  return [
    ...(acts(o.dismiss) ? ["leak_assert" as const] : []),
    ...(o.owned ? ["vm_exception" as const] : []),
    ...((o.scriptAuth ?? "rules") !== "off" && acts(o.authScope ?? "watched") ? ["script_authorization" as const, ...(o.scriptAuth === "all" ? ["program_run" as const] : [])] : []),
  ];
}

export function watcherAnswers(run: { pid: number; created: number }, dialogs: WinInfo[], dir = WATCH_DIR): boolean {
  const read = readWatchState(dir, run.pid);
  if (read.kind !== "record") return false;
  const { answers, leftOpen = [], process: watched, watcherPid, updated } = read.record;
  if (!Array.isArray(answers) || !Array.isArray(leftOpen) || watched?.created !== run.created || Date.now() - updated > STALE_STATE_MS || watcherOf(dir, run.pid) !== watcherPid) return false;
  const kind = (w: WinInfo) => {
    if (w.text === VM_EXCEPTION) return "vm_exception";
    const k = dialogKind(w);
    return k === "script_authorization" && PROGRAM_METHODS.some((m) => dialogText(w).includes(m)) ? "program_run" : k;
  };
  return dialogs.every((w) => !leftOpen.includes(w.hwnd) && (answers as string[]).includes(kind(w)));
}

export interface WatchState extends WatchIdentity {
  stockImage?: true;
  pid: number;
  watcherPid: number;
  owned: boolean;
  auto?: boolean;
  state: WatchStateName;
  since: number;
  kind?: string;
  dialog?: { title: string; text: string };
  reloadOpenSince?: number;
  trigger?: string[];
  crash?: { reason?: string; file?: string; line?: number };
  lastLines: string[];
  workingSet?: number;
  workingSetDelta5m?: number;
  cpuDelta5m?: number;
  portOwner?: number | null;
  crashReporters?: { pid: number; ppid: number }[];
  actions: string[];
  logDir?: string;
  dismiss: Dismiss;
  answers?: WatchAnswer[];
  leftOpen?: number[];
  autoRecover: boolean;
  updated: number;
  process?: { pid: number; created: number; exe: string };
  watcher?: { pid: number; created: number; exe: string };
  recoveryObservation?: string;
}

export interface WatchDeps {
  stockImage?: boolean;
  launchPort?(): number | undefined;
  sample(): ProbeSample | undefined;
  identity(pid: number): ReturnType<typeof readProcessIdentity>;
  now(): number;
  dismiss(pid: number, hwnd: number): Promise<string>;
  readAuth?(pid: number, hwnd: number): Promise<WinInfo | undefined>;
  answer?(pid: number, hwnd: number, choice: 1 | 2 | 3 | 4, hash: number): Promise<string>;
  loadSet?(): LoadSet | undefined;
  crashReporters?(): ProcInfo[];
  instances?: string;
  witness?(): Promise<void>;
  still?(): Promise<boolean>;
}

export const NOT_VERIFIED = "the process with this PID is not shown to have the creation time and exe this watcher was started for, under a launch record of this lane and session";

const exeId = (path: string | undefined): string | undefined => {
  try {
    const s = path ? statSync(path, { bigint: true }) : undefined;
    return s && `${s.dev}:${s.ino}`;
  } catch {
    return undefined;
  }
};

type Acting = Pick<WatchOpts, "pid" | "startTime" | "lane" | "ownerProfile" | "owner">;

export const actingRecord = (o: Acting, root = WORKBENCH_INSTANCES) =>
  authorizingRecord({ pid: o.pid, created: o.startTime }, { lane: o.lane, profile: o.ownerProfile, owner: o.owner, root });

export function watchedRun(o: Acting & Pick<WatchOpts, "exe">, hold: (pid: number) => HeldProcess = holdProcess, root = WORKBENCH_INSTANCES) {
  const held = Number.isFinite(o.startTime) ? hold(o.pid) : undefined;
  const attached = actingRecord(o, root).record;
  const want = attached && exeId(o.exe ?? attached.exe);
  const check = async (): Promise<"running" | "exited" | undefined> => {
    const r = await held?.read();
    if (!r || r.created !== o.startTime || !attached || !actingRecord(o, root).record) return undefined;
    if (r.exited) return "exited";
    return want !== undefined && exeId(r.image) === want ? "running" : undefined;
  };
  return {
    still: async (): Promise<boolean> => (await check()) === "running",
    close: () => held?.close(),
  };
}

export async function witnessReporters(o: Pick<WatchOpts, "pid" | "startTime">, still: () => Promise<boolean>, list: () => ProcInfo[], root?: string): Promise<void> {
  if (!(await still())) return;
  const mine = list().filter((r) => r.ppid === o.pid && r.pid !== o.pid && r.created >= o.startTime!);
  if (!mine.length || !(await still())) return;
  for (const r of mine) await writeWitness({ pid: r.pid, created: r.created, parentPid: o.pid, parentCreated: o.startTime! }, root);
}

export function findLogDir(logsRoot: string, startMs: number): string | undefined {
  let names: string[];
  try {
    names = readdirSync(logsRoot);
  } catch {
    return undefined;
  }
  const near = names.filter((n) => {
    const m = n.match(/^logs_(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)$/);
    return !!m && Math.abs(new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() - startMs) <= 3000;
  });
  return near.length === 1 ? join(logsRoot, near[0]) : undefined;
}

export function cFilesBetween(dirs: string[], from: number, to: number): { path: string; mtimeMs: number }[] {
  const out: { path: string; mtimeMs: number }[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".c")) {
        const t = statSync(p).mtimeMs;
        if (t >= from && t <= to) out.push({ path: p, mtimeMs: t });
      }
    }
  };
  for (const d of dirs) walk(join(d, "Scripts"));
  return out;
}

const readText = (p: string) => {
  try {
    return readFileSync(p, "utf-8");
  } catch {
    return undefined;
  }
};

export function createWatcher(o: WatchOpts, deps: WatchDeps) {
  const statePath = join(o.stateDir, `${o.pid}.json`);
  let logDir: string | undefined;
  let offset = 0;
  let carry: LogCarry | undefined;
  let head = "";
  let crashMtime = 0;
  let triggerFor: number | undefined;
  let clickAt: number | undefined;
  let badSince: number | undefined;
  let attempts = 0;
  let nextObservation = 0;
  let handoff = false;
  let pinned: { text: string; at: number } | undefined;
  let firstIdentity: ReturnType<typeof processVerdict> | undefined;
  let initialObservation: { at: number; result: { message: string; retry?: true } } | undefined;
  let authDone: number | undefined;
  let vmDone: number | undefined;
  const declined = new Set<number>();
  let unreadHandles = new Set<number>();
  let crashDone = false;
  let settingsAtAttach: SettingsSnapshot | undefined;
  const pressLog = new Map<string, number[]>();
  const startTime = o.startTime;
  const expected = validCreation(startTime) && fullImage(o.exe) ? { pid: o.pid, created: startTime, exe: o.exe } : undefined;
  const sig: Omit<Signals, "now" | "alive"> = {};
  const mem: { t: number; ws: number; cpu: number }[] = [];
  let writing: Promise<unknown> | undefined;
  let failed: { error: unknown } | undefined;
  const write = (act: () => void | Promise<void>) => {
    if (!inHome(o.stateDir)) return void act();
    writing = (writing ?? Promise.resolve()).then(act).catch((error) => void (failed ??= { error }));
  };
  const flush = (): void | Promise<void> => {
    const pending = writing;
    return pending?.then(() => {
      if (pending !== writing) return flush();
      const f = failed;
      failed = undefined;
      if (f) throw f.error;
    });
  };
  let identity: WatchIdentity = {};
  const verified = () => {
    if (identity.port !== undefined || !expected || !isLocalHost(o.host)) return;
    identity = { host: o.host, port: o.port, started: expected.created, ...(o.ownerProfile === undefined ? {} : { profile: o.ownerProfile }) };
    Object.assign(st, identity);
  };
  const event = (line: Record<string, unknown>) => {
    if (identity.port !== undefined) save();
    const text = JSON.stringify({ ...line, ...identity }) + "\n";
    write(() => homeAppend(join(o.stateDir, "events.jsonl"), text));
  };
  const note = (t: number, action: string, kind?: "auth" | "crash" | "dialog" | "settings") => {
    st.actions.push(action);
    event({ t, pid: o.pid, action, ...(kind ? { kind } : {}) });
  };
  const st: WatchState = {
    pid: o.pid, watcherPid: process.pid, owned: o.owned, ...(o.auto ? { auto: true } : {}), state: "unknown", since: deps.now(),
    ...(deps.stockImage ? { stockImage: true as const } : {}),
    lastLines: [], actions: [], dismiss: o.dismiss, autoRecover: o.autoRecover, updated: deps.now(),
  };
  if ((o.auto && !o.noDialogControls) || deps.launchPort?.() === o.port) verified();

  const observe = async (identity: NonNullable<typeof expected>, now: number): Promise<{ message: string; retry?: true }> => {
    const file = pidInstanceFile(deps.instances ?? WORKBENCH_INSTANCES, o.pid);
    const read = readLaunchRecord(file, o.pid);
    if (read.kind === "unreadable") return { message: "launch record unreadable", retry: true };
    if (read.kind !== "record") return { message: `launch record ${read.kind}` };
    const r = read.record;
    if (pinned && !sameInstanceRecord(JSON.parse(pinned.text), r)) return { message: "launch record changed" };
    if (r.profile !== o.ownerProfile || laneMismatch(o, r) || r.port !== o.port || r.created !== identity.created || !sameProcessImage(r.exe, identity.exe)) {
      return { message: "launch record does not match the selected run" };
    }
    if (r.ownerPid !== o.owner?.pid || r.ownerCreated !== o.owner?.created) {
      const owner = await deps.identity(r.ownerPid);
      if (owner.state === "unknown") return { message: "launch owner could not be read", retry: true };
      if (owner.state === "present") return { message: "launch owner PID is occupied; its end is not proved" };
    }
    const live = processVerdict(identity, await deps.identity(o.pid));
    if (live === "unknown") return { message: "Workbench identity unreadable", retry: true };
    if (live !== "live") return { message: `Workbench identity ${live}` };
    const after = readLaunchRecord(file, o.pid);
    if (after.kind === "unreadable") return { message: "launch record unreadable", retry: true };
    if (after.kind !== "record" || !sameInstanceRecord(after.record, r)) return { message: "launch record changed" };
    pinned ??= Object.freeze({ text: read.text, at: now });
    return { message: "verified live Workbench; watcher recovery is observation only" };
  };

  const handleAuth = async (win: WinInfo, now: number) => {
    if (o.profileMode) return note(now, `AUTH ${hms(now)} PID ${o.pid} Script Authorization not answered: profile mode`, "auth");
    const mode = o.scriptAuth ?? "rules";
    const scope = o.authScope ?? "watched";
    const seen = await deps.readAuth!(o.pid, win.hwnd);
    const text = seen ? authText(seen) : "";
    const parsed = seen ? parseAuthWindow(seen) : undefined;
    if (seen) st.dialog = { title: win.text, text: text.replace(/\s+/g, " ").slice(0, 300) };
    const set = deps.loadSet?.();
    const found = parsed && set?.find(parsed.script);
    const key = parsed ? `${parsed.script}:${parsed.line}|${parsed.method}` : "unreadable";
    const d = decideAuth({
      mode, inScope: scope === "watched" || (scope === "owned" && o.owned), parsed,
      inLoadSet: parsed && set ? !!found : undefined, presses: recentPresses(pressLog.get(key), now),
    });
    let { choice, reason } = d;
    if (choice !== "report") {
      const r = deps.still && !(await deps.still()) ? `refused: ${NOT_VERIFIED}` : await deps.answer!(o.pid, win.hwnd, { yes: 1, no: 2, yes_to_all: 3 }[choice] as 1 | 2 | 3, textHash(text));
      if (r.startsWith("answered")) pressLog.set(key, [...(pressLog.get(key) ?? []), now]);
      else {
        reason = `${reason}; the answer was refused: ${r}`;
        choice = "report";
      }
    }
    const answered = choice !== "report";
    if (!answered) declined.add(win.hwnd);
    const entry: AuthLog = { time: hms(now), pid: o.pid, choice, parsed, mode, reason, ...authDetails(set, parsed, answered, now) };
    note(now, authLine(entry), "auth");
  };

  const copyLogs = (now: number) => (o.crashDir ? copyCrashFiles(logDir, o.crashDir, stamp(now), o.pid) : { copied: [], missing: ["no crash logs folder is set"] });

  const handleCrash = async (now: number) => {
    if (o.profileMode) {
      return note(now, `CRASH ${hms(now)} PID ${o.pid}: crash copy and CrashReporter cleanup not run in profile mode`, "crash");
    }
    const copy = await copyLogs(now);
    const entry: CrashLog = { time: hms(now), pid: o.pid, reason: st.crash?.reason, ...copy, reporters: [] };
    note(now, crashLine(entry).replace(/none$/, "not ended (manual handoff)"), "crash");
  };

  const save = () => {
    const text = JSON.stringify(st, null, 2);
    write(() =>
      homeReplace(statePath, withLineEnding(text, lineEndingOf(statePath)), { outside: () => void rewriteFile(statePath, text) })
    );
  };

  const readLog = (now: number) => {
    const file = join(logDir!, "console.log");
    if (!existsSync(file)) return;
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      if (size < offset) offset = 0;
      if (size === offset) return;
      const buf = Buffer.alloc(size - offset);
      readSync(fd, buf, 0, buf.length, offset);
      offset = size;
      const text = buf.toString("utf-8");
      if (head.length < 65_536) head += text.slice(0, 65_536 - head.length);
      const r = parseLogChunk(text, carry ?? newCarry(startTime ?? now));
      carry = r.carry;
      if (r.lastAt) sig.lastLogAt = r.lastAt;
      st.lastLines = [...st.lastLines, ...r.lines].slice(-5);
      for (const e of r.events) {
        if (e.kind === "reloadStart") sig.reloadOpenSince = e.at;
        if (e.kind === "reloadEnd") {
          sig.reloadOpenSince = undefined;
          if (clickAt !== undefined) {
            note(e.at, `reload finished ${hms(e.at)}`);
            clickAt = undefined;
          }
        }
        if (e.kind === "appHangs") sig.hangAt = Math.max(sig.hangAt ?? 0, e.at);
        if (e.kind === "shutdown") sig.shutdownSeen = true;
      }
    } finally {
      closeSync(fd);
    }
  };

  const statFolder = () => {
    for (const n of readdirSync(logDir!)) {
      const t = statSync(join(logDir!, n)).mtimeMs;
      if (n === "crash.log" && t !== crashMtime) {
        crashMtime = t;
        const c = parseCrashLog(readText(join(logDir!, n)) ?? "");
        sig.crash = { at: t, reason: c.reason, assert: c.assert };
        st.crash = { reason: c.reason, file: c.file, line: c.line };
      }
      if (/\.mdmp$/i.test(n)) sig.dumpAt = Math.max(sig.dumpAt ?? 0, t);
      if (/^FREEZE_.*\.mdmp$/i.test(n)) sig.hangAt = Math.max(sig.hangAt ?? 0, t);
    }
  };

  return {
    init(watcher?: WatchState["watcher"]) {
      st.watcher = watcher;
      save();
      if (!o.auto) return flush();
      const t = deps.now();
      const action = `WATCH ${hms(t)} PID ${o.pid} attached automatically (not owned: no matching wb_launch record): ${o.profileMode ? "dialogs are not answered in profile mode" : `Ignore on the leak assert, Script Authorization by ENFUSION_SCRIPT_AUTH=${o.scriptAuth ?? "rules"}`}`;
      event({ t, pid: o.pid, action, kind: "watch" });
      return flush();
    },
    async sweep(run: () => SweepResult | Promise<SweepResult> | undefined) {
      if (o.profileMode) return;
      const t = deps.now();
      try {
        const r = await run();
        if (r?.errors.length) logger.warn(`Crash folder sweep: ${r.errors.join("; ")}`);
        const line = r && o.crashDir ? sweepLine(r, o.crashDir) : undefined;
        if (line) note(t, `SWEEP ${hms(t)} PID ${o.pid}: ${line}`, "crash");
      } catch (e) {
        note(t, `crash folder sweep failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      save();
      return flush();
    },
    drift(when: "attach" | "exit"): void | Promise<void> {
      if (!o.settingsRoots?.length) return;
      const t = deps.now();
      try {
        const now = takeSnapshot(o.settingsRoots);
        const before = when === "attach" ? loadSnapshot(o.stateDir) : settingsAtAttach;
        for (const l of lostBlocks(before ?? {}, now)) note(t, driftLine(hms(t), l.file, l.names), "settings");
        const unsaved = (e: unknown) => note(t, `settings check failed: ${e instanceof Error ? e.message : String(e)}`);
        write(() => saveSnapshot(o.stateDir, now)?.catch(unsaved));
        if (when === "attach") settingsAtAttach = now;
      } catch (e) {
        note(t, `settings check failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      save();
      return flush();
    },
    async tick(): Promise<WatchState> {
      const now = deps.now();
      const current = await deps.identity(o.pid);
      const verdict = expected ? processVerdict(expected, current) : current.state === "absent" ? "absent" : "unknown";
      if (firstIdentity === undefined && verdict !== "unknown") firstIdentity = verdict;
      const live = expected && verdict === "live" && firstIdentity === "live" ? expected : undefined;
      const ended = verdict === "absent" || verdict === "replaced";
      if (live) st.process = live;
      if (live && o.owned && !o.profileMode && !o.ownerProfile && !initialObservation) {
        const result = await observe(live, now);
        initialObservation = { at: now, result };
      }
      const s = live ? deps.sample() : undefined;
      if (live && s?.start === startTime && s?.port === o.pid) verified();
      if (live && deps.witness && s?.crs?.some((c) => c.ppid === o.pid)) {
        try {
          await deps.witness();
        } catch (e) {
          logger.warn(`Could not write down the CrashReporter of Workbench PID ${o.pid}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (o.logsId && o.logsRoot) {
        logDir = recordedLogs({ root: o.logsRoot, id: o.logsId }, { ...o, created: startTime }, deps.instances, true, true);
        st.logDir = logDir;
        if (!logDir && !st.actions.some(line => line.endsWith("log evidence unavailable"))) note(now, "log evidence unavailable");
      } else if (!o.profileMode && !logDir && startTime && o.logsRoot) logDir = findLogDir(o.logsRoot, startTime);
      if (logDir) {
        st.logDir = logDir;
        readLog(now);
        statFolder();
      }

      if (s?.wins) {
        const unread = new Set(s.wins.filter(isUnreadWin).map((w) => w.hwnd));
        for (const hwnd of unread) if (!unreadHandles.has(hwnd)) note(now, `DIALOG ${hms(now)} PID ${o.pid} window ${hwnd} could not be read as Workbench-owned; not answered`, "dialog");
        unreadHandles = unread;
      }
      const win = s?.wins?.find(isDialog);
      if (!win) sig.dialog = undefined;
      else if (sig.dialog?.hwnd !== win.hwnd) {
        const button = leakAssertButton(win);
        sig.dialog = { hwnd: win.hwnd, kind: button ? "leak_assert" : dialogKind(win) === "script_authorization" ? "script_authorization" : "other", since: now, button };
        st.dialog = { title: win.text, text: dialogText(win) };
      }
      if (!win) st.dialog = undefined;
      const authWin = live ? s?.wins?.find((w) => isDialog(w) && dialogKind(w) === "script_authorization") : undefined;
      if (authWin && authWin.hwnd !== authDone && deps.readAuth && deps.answer) {
        authDone = authWin.hwnd;
        try {
          await handleAuth(authWin, now);
        } catch (e) {
          declined.add(authWin.hwnd);
          note(now, `script authorization check failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const vmWin = live && o.owned ? s?.wins?.find((w) => w.text === VM_EXCEPTION && isDialogWindow(w, "workbench", s.wins)) : undefined;
      if (live && s?.wins && !s.wins.some((w) => w.hwnd === vmDone || w.unread)) vmDone = undefined;
      if (vmWin && vmWin.hwnd !== vmDone && deps.answer) {
        vmDone = vmWin.hwnd;
        if (o.profileMode) note(now, `DIALOG ${hms(now)} PID ${o.pid} Ignore not pressed on "${VM_EXCEPTION}": profile mode`, "dialog");
        else {
          const r = deps.still && !(await deps.still()) ? `refused: ${NOT_VERIFIED}` : await deps.answer(o.pid, vmWin.hwnd, 4, 0);
          if (!r.startsWith("answered")) declined.add(vmWin.hwnd);
          note(now, `DIALOG ${hms(now)} PID ${o.pid} ${r.startsWith("answered") ? `Ignore pressed on "${VM_EXCEPTION}"` : `Ignore not pressed on "${VM_EXCEPTION}": ${r}`}`, "dialog");
        }
      }
      sig.hungSince = s?.wins?.some((w) => w.hung && w !== win) ? (sig.hungSince ?? now) : undefined;

      if (s?.ws !== undefined && s.cpu !== undefined) {
        mem.push({ t: now, ws: s.ws, cpu: s.cpu });
        while (mem.length > 1 && now - mem[1].t >= 300_000) mem.shift();
        st.workingSet = s.ws;
        st.workingSetDelta5m = s.ws - mem[0].ws;
        st.cpuDelta5m = Math.round(s.cpu - mem[0].cpu);
      }
      if (s?.alive) {
        st.portOwner = s.port ?? null;
        st.crashReporters = s.crs;
      }

      let d = !live && !ended ? { state: "unknown" as const, kind: verdict === "image-mismatch" ? "image mismatch" : "identity unverified", actions: [] }
        : decide({ ...sig, now, alive: !ended }, { owned: o.owned, dismiss: o.dismiss });
      if (verdict === "replaced" || (!expected && ended)) {
        d = { state: "exited", kind: verdict === "replaced" ? "PID replaced" : "PID absent", actions: [] };
        st.crash = undefined;
      }
      const bad = d.state === "not_responding" || d.state === "stalled";
      if (bad) badSince ??= now;
      else if (live) badSince = undefined;
      const due = badSince !== undefined && now >= badSince + o.recoverAfterMin * 60_000 && now >= nextObservation;
      if (!ended && !handoff && o.autoRecover && o.owned && due) {
        const result: { message: string; retry?: true } = o.profileMode || o.ownerProfile ? { message: "profile mode" }
          : verdict === "unknown" ? { message: "Workbench identity unreadable", retry: true }
          : !live ? { message: "Workbench image does not match the selection" }
          : s?.port && s.port !== o.pid ? { message: "NET API port belongs to another process" }
          : initialObservation && (initialObservation.at === now || (!initialObservation.result.retry && !pinned)) ? initialObservation.result
          : await observe(live, now);
        attempts++;
        nextObservation = now + 60_000;
        handoff = !result.retry || attempts === 3;
        st.recoveryObservation = handoff ? `Manual handoff: ${result.message}. No recovery action taken.` : `Observation ${attempts}: ${result.message}; will retry.`;
        note(now, st.recoveryObservation);
      }

      if (sig.reloadOpenSince !== undefined && triggerFor !== sig.reloadOpenSince && head) {
        triggerFor = sig.reloadOpenSince;
        const dirs = loadedProjects(head, readText);
        st.trigger = likelyTrigger(cFilesBetween(dirs, triggerFor - 5000, triggerFor + 1000), triggerFor);
      }
      st.reloadOpenSince = sig.reloadOpenSince;

      for (const a of d.actions) {
        if (a.type === "click") {
          if (o.profileMode) {
            sig.clicked = a.hwnd;
            note(now, `DIALOG ${hms(now)} PID ${o.pid} Ignore not pressed: profile mode`, "dialog");
            continue;
          }
          sig.clicked = a.hwnd;
          const r = deps.still && !(await deps.still()) ? `refused: ${NOT_VERIFIED}` : await deps.dismiss(o.pid, a.hwnd);
          if (r !== "clicked") declined.add(a.hwnd);
          const on = (st.dialog?.text || st.dialog?.title || "dialog").slice(0, 120);
          note(now, `DIALOG ${hms(now)} PID ${o.pid} ${r === "clicked" ? `Ignore pressed on "${on}"` : r.startsWith("unconfirmed:") ? r : `Ignore not pressed: ${r}`}`, "dialog");
          if (r === "clicked") {
            clickAt = now;
            if (sig.crash) sig.crash.assert = false;
            if (d.state === "blocked_dialog") d = { ...d, state: "ok", kind: undefined };
          }
        }
      }
      if (clickAt !== undefined && now - clickAt > 120_000) {
        note(now, `no "Reloading game scripts took" within 120 s of the click`);
        clickAt = undefined;
      }

      if (d.state !== st.state || d.kind !== st.kind) {
        st.state = d.state;
        st.kind = d.kind;
        st.since = now;
        event({ t: now, pid: o.pid, state: d.state, kind: d.kind });
      }
      for (const hwnd of declined) if (s?.wins && !s.wins.some((w) => w.hwnd === hwnd)) declined.delete(hwnd);
      st.leftOpen = [...declined];
      st.answers = live && s?.wins?.length && (!deps.still || (await deps.still())) ? watchAnswers(o) : [];
      st.updated = now;
      save();
      if (d.state === "crashed" && !crashDone) {
        crashDone = true;
        try {
          await handleCrash(now);
        } catch (e) {
          note(now, `crash handling failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        save();
      }
      await flush();
      return st;
    },
  };
}

export const readWatchLock = (file: string) => readRecord(file, (text) => {
  const pid = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  return Number.isInteger(pid) && pid > 0 && pid <= 0xffff_ffff ? pid : undefined;
});

export async function claimWatch(dir: string, pid: number, alive = isAlive, self = process.pid): Promise<{ ok: true } | { ok: false; by: number }> {
  const file = join(dir, `${pid}.lock`);
  for (let i = 0; i < 2; i++) {
    try {
      if (inHome(file)) {
        if (!(await homeWriteExclusive(file, String(self)))) throw Object.assign(new Error(`${file} is there`), { code: "EEXIST" });
      } else {
        const fd = openSync(file, "wx");
        writeSync(fd, String(self));
        closeSync(fd);
      }
      const check = readWatchLock(file);
      const last = check.kind === "record" ? check.record : 0;
      return last === self ? { ok: true } : { ok: false, by: last };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const first = readWatchLock(file);
      if (first.kind === "absent") continue;
      if (first.kind !== "record") return { ok: false, by: 0 };
      const by = first.record;
      if (by !== self && alive(by)) return { ok: false, by };
      const now = readWatchLock(file);
      if (now.kind === "absent") continue;
      if (now.kind !== "record") return { ok: false, by: 0 };
      if (now.record !== by) continue;
      if (inHome(file)) await homeRemove(file, sha256(now.text));
      else rmSync(file, { force: true });
    }
  }
  return { ok: false, by: 0 };
}

export const UNREADABLE = "unreadable";

export function watcherOf(dir: string, pid: number, alive = isAlive): number | typeof UNREADABLE | undefined {
  const lock = readWatchLock(join(dir, `${pid}.lock`));
  if (lock.kind === "absent") return undefined;
  if (lock.kind !== "record") return UNREADABLE;
  return alive(lock.record) ? lock.record : undefined;
}

export const noautoFile = (dir: string, pid: number) => join(dir, `${pid}.noauto`);

export function autoBlocked(dir: string, pid: number, startTime: number): boolean {
  const t = Number(readText(noautoFile(dir, pid)));
  return !!t && Math.abs(t - startTime) <= 10_000;
}

export async function sweepCrashes(
  logsRoot: string,
  destRoot: string,
  stateDir = WATCH_DIR,
  deps: { workbenchLaneExes?: Config["workbenchLaneExes"]; alive?: (pid: number) => boolean; pids?: () => number[]; startOf?: (pid: number) => number | undefined; now?: () => number; capMs?: number } = {}
): Promise<SweepResult> {
  const refuse = (why: string): SweepResult => ({ saved: [], errors: [why], capped: false });
  let names: string[] = [];
  try {
    names = readdirSync(stateDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return refuse("Could not list watcher state for the crash sweep");
  }
  const skipDirs: string[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const pid = Number(name.slice(0, -5));
    const file = join(stateDir, name);
    if (!validCreation(pid) || pid > 0xffff_ffff) return refuse(`Invalid watcher state PID: ${file}`);
    const read = readRecord(file, (text) => {
      const row = JSON.parse(text) as WatchState | null;
      if (row?.pid !== pid) return;
      if (validWatchState(row, pid) && (row.state === "crashed" || row.state === "exited")) return true;
      if (typeof row.logDir === "string" && isAbsolute(row.logDir) && !/[\p{Cc}]/u.test(row.logDir)) return resolve(row.logDir);
    });
    if (read.kind === "record" && read.record === true) continue;
    try {
      if (deps.alive) {
        if (deps.alive(pid) === false) continue;
      } else if (pid <= 0x7fff_ffff) {
        process.kill(pid, 0);
      }
    } catch (error) {
      if (!deps.alive && (error as NodeJS.ErrnoException).code === "ESRCH") continue;
    }
    if (read.kind !== "record" || typeof read.record !== "string") return refuse(`Cannot protect the log folder for watcher state: ${file}`);
    skipDirs.push(read.record);
  }
  const starts = (deps.pids ?? (() => findWorkbenchPids(deps, process.platform === "win32")))()
    .map((p) => (deps.startOf ?? ((x) => processInfo(x)?.created))(p))
    .map((start) => validCreation(start) ? start : 0);
  return saveCrashFolders(logsRoot, destRoot, {
    skipDirs,
    liveSince: starts.length ? Math.min(...starts) : undefined,
    now: deps.now,
    capMs: deps.capMs,
  });
}

export async function sweepForStart(config: Config, logsRoot = laneWorkbenchLogs(config)): Promise<string | undefined> {
  const root = crashLogsDir(config);
  if (!root) return "Crash folders were not saved: no usable crash logs folder (env_check says why). Set ENFUSION_CRASH_LOGS_DIR to a folder of your own.";
  try {
    const r = await sweepCrashes(logsRoot, root, WATCH_DIR, { workbenchLaneExes: config.workbenchLaneExes });
    if (!r.errors.length) return sweepLine(r, root);
    logger.warn(`Crash folder sweep: ${r.errors.join("; ")}`);
    return [sweepLine(r, root), `Could not save ${r.errors.length} crash file(s); see the MCP log`].filter(Boolean).join("\n");
  } catch (e) {
    logger.warn(`Crash folder sweep failed: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

export async function runWatcher(
  o: WatchOpts,
  over: Partial<WatchDeps> & {
    probe?: typeof startProbe; wait?: (ms: number) => Promise<unknown>; sweep?: () => SweepResult | Promise<SweepResult> | undefined;
    hold?: (pid: number) => HeldProcess;
  } = {}
): Promise<number> {
  const held = laneActingRefusal(o, "starting the watcher");
  if (held) {
    process.stderr.write(`${held}\n`);
    return 1;
  }
  await homeMkdir(o.stateDir);
  const claim = await claimWatch(o.stateDir, o.pid);
  if (!claim.ok) {
    process.stderr.write(claim.by ? `already watched by watcher PID ${claim.by}\n` : "already watched (lock being written)\n");
    return 3;
  }
  const lockFile = join(o.stateDir, `${o.pid}.lock`);
  const run = o.profileMode || o.noDialogControls ? undefined : watchedRun(o, over.hold, over.instances);
  const still = async () => !!run && (await run.still());
  const holdsLock = () => {
    const read = readWatchLock(lockFile);
    return read.kind === "unreadable" || (read.kind === "record" && read.record === process.pid);
  };
  let latest: ProbeSample | undefined;
  let loadSet: LoadSet | undefined;
  const probe = (over.probe ?? startProbe)(o.pid, o.port, (s) => (latest = s));
  const w = createWatcher(o, {
    stockImage: !o.profileMode && isStockImage(o.exe),
    launchPort: () => {
      if (o.profileMode) return undefined;
      const r = readLaunchRecord(pidInstanceFile(over.instances ?? WORKBENCH_INSTANCES, o.pid), o.pid);
      return r.kind === "record" && r.record.created === o.startTime && r.record.profile === o.ownerProfile &&
        !laneMismatch(o, r.record) && fullImage(o.exe) && sameProcessImage(r.record.exe!, o.exe) ? r.record.port : undefined;
    },
    sample: () => latest,
    identity: readProcessIdentity,
    now: Date.now,
    dismiss: (pid, hwnd) => dismissLeakAssert(pid, hwnd, o.startTime),
    readAuth: async (pid, hwnd) => {
      const r = (await probeDialogs([pid]))[0];
      return "dialogs" in r ? r.dialogs.find((w) => w.hwnd === hwnd) : undefined;
    },
    answer: (pid, hwnd, choice, hash) => answerDialog(pid, hwnd, choice, hash, o.startTime),
    loadSet: () => (loadSet ??= loadSetOf(loadConfig(), processInfo(o.pid)?.cmd ?? "")),
    witness: () => witnessReporters(o, still, over.crashReporters ?? crashReporters, over.instances),
    ...over,
    still,
  });
  try {
    if (!holdsLock()) return 3;
    const self = await (over.identity ?? readProcessIdentity)(process.pid);
    await w.init(self.state === "present" && self.identity.pid === process.pid ? self.identity : undefined);
    await w.drift("attach");
    let swept = false;
    for (;;) {
      const s = await w.tick();
      if (!swept) {
        swept = true;
        await w.sweep(over.sweep ?? (() => (o.crashDir && o.logsRoot ? sweepCrashes(o.logsRoot, o.crashDir, o.stateDir, { workbenchLaneExes: loadConfig().workbenchLaneExes }) : undefined)));
      }
      if (s.state === "exited" || s.state === "crashed") {
        await w.drift("exit");
        return 0;
      }
      await (over.wait ?? sleep)(TICK_MS);
      if (!holdsLock()) return 3;
    }
  } finally {
    probe.stop();
    run?.close();
    const current = readWatchLock(lockFile);
    if (current.kind === "record" && current.record === process.pid) {
      try {
        await homeRemove(lockFile, sha256(current.text));
      } catch {
      }
    }
  }
}

export interface StartWatcher {
  noDialogControls?: true;
  pid: number;
  startTime?: number;
  exe?: string;
  owned: boolean;
  dismiss?: Dismiss;
  autoRecover?: boolean;
  logsRoot?: string;
  logsId?: string;
  host: string;
  port: number;
  stateDir?: string;
  scriptAuth?: AuthMode;
  authScope?: Dismiss;
  crashDir?: string;
  settingsRoots?: string[];
  auto?: boolean;
  lane?: string;
  ownerProfile?: string;
  profileMode?: boolean;
}

export const watcherBase = (config: Config): Pick<StartWatcher, "logsRoot" | "logsId" | "scriptAuth" | "crashDir" | "settingsRoots" | "lane" | "ownerProfile" | "profileMode"> => ({
  lane: config.lane, logsRoot: laneWorkbenchLogs(config), logsId: config.laneLogs?.id, scriptAuth: config.scriptAuth ?? "rules", crashDir: crashLogsDir(config), settingsRoots: profileRoots(config), ownerProfile: config.profile, profileMode: config.profile !== undefined,
});

export function startWatcher(w: StartWatcher): number | Promise<number> {
  const stateDir = w.stateDir ?? WATCH_DIR;
  if (!inHome(stateDir)) mkdirSync(stateDir, { recursive: true });
  const args = [SELF, "--pid", String(w.pid), "--state-dir", stateDir, "--host", w.host, "--port", String(w.port), "--dismiss", w.dismiss ?? "watched"];
  if (w.startTime) args.push("--start-time", String(w.startTime));
  if (w.exe) args.push("--exe", w.exe);
  if (w.owned) args.push("--owned");
  const created = w.owned ? ownCreated() : undefined;
  if (Number.isFinite(created)) args.push("--owner-pid", String(process.pid), "--owner-created", String(created));
  if (w.ownerProfile) args.push("--owner-profile", w.ownerProfile);
  if (w.profileMode) args.push("--profile-mode");
  if (w.noDialogControls) args.push("--no-dialog-controls");
  if (w.auto) args.push("--auto");
  if (laneActingRefusal(w)) args.push("--lane", w.lane!);
  if (w.autoRecover) args.push("--auto-recover");
  if (w.logsRoot) args.push("--logs-root", w.logsRoot);
  if (w.logsId) args.push("--logs-id", w.logsId);
  if (w.scriptAuth) args.push("--auth", w.scriptAuth);
  if (w.authScope) args.push("--auth-scope", w.authScope);
  if (w.crashDir) args.push("--crash-dir", w.crashDir);
  for (const r of w.settingsRoots ?? []) args.push("--settings-root", r);
  const log = join(stateDir, `${w.pid}.log`);
  return homeOpen(log, () => spawnDetached(process.execPath, args, dirname(SELF), log));
}

function validStateIdentity(s: WatchState | null, pid: number): s is WatchState {
  if (!s || s.pid !== pid || !positive(pid) || pid > 0xffff_ffff ||
      !validCreation(s.watcherPid) || s.watcherPid > 0xffff_ffff) return false;
  for (const [row, id] of [[s.process, s.pid], [s.watcher, s.watcherPid]] as const) {
    if (row !== undefined && (!row || row.pid !== id || !validCreation(row.created) || !fullImage(row.exe))) return false;
  }
  return true;
}

function validStateFields(s: WatchState): boolean {
  return typeof s.state === "string" && Object.hasOwn(LABEL, s.state) &&
    typeof s.owned === "boolean" && typeof s.autoRecover === "boolean" &&
    (s.auto === undefined || typeof s.auto === "boolean") &&
    Number.isSafeInteger(s.since) && s.since >= 0 && Number.isSafeInteger(s.updated) && s.updated >= 0 &&
    ["owned", "watched", "never"].includes(s.dismiss) && strings(s.lastLines) && strings(s.actions);
}

function validWatchState(s: WatchState | null, pid: number): s is WatchState {
  return validStateIdentity(s, pid) && validStateFields(s);
}

function readStateFile(file: string, name: string, pid: number) {
  return readRecord(file, (text) => {
    const s = JSON.parse(text) as WatchState | null;
    return name === `${pid}.json` && validStateIdentity(s, pid) ? s : undefined;
  });
}

export const readWatchState = (dir: string, pid: number) => {
  const name = `${pid}.json`;
  const read = readStateFile(join(dir, name), name, pid);
  return read.kind !== "record" || validStateFields(read.record) ? read : { kind: "malformed" as const };
};

function stateNames(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return [];
  }
}

export function readStates(dir = WATCH_DIR): { states: WatchState[]; errors: string[] } {
  const states: WatchState[] = [];
  const errors: string[] = [];
  for (const name of stateNames(dir)) {
    const file = join(dir, name);
    const read = readStateFile(file, name, Number(name.slice(0, -5)));
    if (read.kind === "record" && validStateFields(read.record)) states.push(read.record);
    else if (read.kind !== "absent") errors.push(`watch state ${read.kind === "record" ? "malformed" : read.kind}: ${file}`);
  }
  return { states, errors };
}

export function readWatchDisplay(dir = WATCH_DIR) {
  return stateNames(dir).flatMap((name) => {
    const read = readStateFile(join(dir, name), name, Number(name.slice(0, -5)));
    if (read.kind !== "record") return [];
    const s = read.record;
    return [{
      pid: s.pid, host: s.host, port: s.port, started: s.started, profile: s.profile, stockImage: s.stockImage === true,
      report: () => validStateFields(s) && !renderable(s) ? s : undefined,
    }];
  });
}

const SHOWN_FINISHED = 3;
export function recentStates(states: WatchState[], now = Date.now()): { shown: WatchState[]; hidden: number } {
  const old = new Set(states.filter((s) => (s.state === "exited" || s.state === "crashed") && !isAlert(s, now)).sort((a, b) => b.updated - a.updated).slice(SHOWN_FINISHED));
  return { shown: states.filter((s) => !old.has(s)), hidden: old.size };
}

export const olderLine = (n: number) => `and ${n} older finished watcher${n === 1 ? "" : "s"} (exited or crashed) not shown`;

const BAD: WatchStateName[] = ["blocked_dialog", "not_responding", "stalled"];

export const isAlert = (s: WatchState, now = Date.now(), alive = isAlive) =>
  (BAD.includes(s.state) && alive(s.watcherPid)) || (s.state === "crashed" && now - s.updated < 1_800_000);

const pad = (n: number) => String(n).padStart(2, "0");
export const hms = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
export const stamp = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
};

export function recordedLogRun(logs: NonNullable<Config["laneLogs"]>, run: Pick<WatchOpts, "pid" | "port" | "lane" | "ownerProfile" | "owner" | "exe"> & { created: number | undefined }, root = WORKBENCH_INSTANCES, typedRead = true) {
  try {
    const saved = lstatSync(pidInstanceFile(root, run.pid));
    if (!saved.isFile() || saved.nlink !== 1) return;
    for (let p = root; ; p = dirname(p)) {
      if (!lstatSync(p).isDirectory()) return;
      if (dirname(p) === p) break;
    }
    const { record } = authorizingRecord(run, { lane: run.lane, profile: run.ownerProfile, owner: run.owner, root, strictRecord: true }, typedRead ? (file) => {
      const read = readLaunchRecord(file, run.pid);
      if (read.kind !== "record") throw new Error(`launch record ${read.kind}`);
      return read.record;
    } : undefined);
    const exe = exeId(run.exe);
    if (!record || record.port !== run.port || !exe || exeId(record.exe) !== exe ||
        !/^[0-9a-f]{32}$/.test(record.runNonce ?? "") || record.startedAt > record.created! + 1000) return;
    const dir = join(logs.root, `logs_${stamp(record.startedAt)}`);
    if (record.logsDir !== dir) return;
    return { record, dir };
  } catch {}
}

export function recordedLogs(logs: NonNullable<Config["laneLogs"]>, run: Parameters<typeof recordedLogRun>[1], root = WORKBENCH_INSTANCES, checkAttributes = true, typedRead = false): string | undefined {
  try {
    const saved = recordedLogRun(logs, run, root, typedRead);
    if (!saved) return;
    const { dir } = saved;
    for (let p = dir; ; p = dirname(p)) {
      const s = lstatSync(p, { bigint: true });
      if (!s.isDirectory() || (p === logs.root && `${s.dev}:${s.ino}` !== logs.id)) return;
      if (dirname(p) === p) break;
    }
    const marker = join(logs.root, ".emcp-lane"), m = lstatSync(marker);
    if (checkAttributes) plainLogTree(dir, marker);
    if (!m.isFile() || m.nlink !== 1 || m.size > 32 || readFileSync(marker, "utf8").replace(/\r?\n$/, "") !== `${run.lane} logsDir`) return;
    if (checkAttributes) checkLogEntries(dir);
    const s = lstatSync(join(dir, "console.log"));
    if (s.isFile() && s.nlink === 1) return dir;
  } catch {}
}
export const dur = (ms: number) => {
  const m = Math.floor(ms / 60_000);
  return m < 1 ? `${Math.round(ms / 1000)} s` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
const gb = (b: number) => `${(b / 2 ** 30).toFixed(1)} GB`;

export function alertLine(s: WatchState, now = Date.now()): string {
  const since = `since ${hms(s.since)} (${dur(now - s.since)})`;
  switch (s.state) {
    case "blocked_dialog": return `Workbench PID ${s.pid} blocked by ${s.kind ?? "a dialog"} ${since}`;
    case "not_responding": return `Workbench PID ${s.pid} not responding ${since}`;
    case "stalled": return `Workbench PID ${s.pid} stalled (script reload not finished, no log line for 10 min) ${since}`;
    case "crashed": return `Workbench PID ${s.pid} crashed at ${hms(s.since)}${s.crash?.reason ? `: ${s.crash.reason}` : ""}`;
    default: return `Workbench PID ${s.pid} ${s.state} ${since}`;
  }
}

const LABEL: Record<WatchStateName, string> = {
  unknown: "UNKNOWN", ok: "OK", busy: "BUSY", blocked_dialog: "BLOCKED by dialog", not_responding: "NOT RESPONDING", stalled: "STALLED", exited: "EXITED", crashed: "CRASHED",
};

const strings = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === "string");
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export function renderable(s: WatchState): string | undefined {
  if (typeof s.state !== "string" || !Object.hasOwn(LABEL, s.state)) return "state";
  if (!Number.isFinite(s.since)) return "since";
  if (!Number.isFinite(s.updated)) return "updated";
  if (!strings(s.actions)) return "actions";
  if (!strings(s.lastLines)) return "lastLines";
  for (const key of ["owned", "auto", "stockImage", "autoRecover"] as const)
    if (s[key] !== undefined && typeof s[key] !== "boolean") return key;
  for (const key of ["dismiss", "kind", "logDir"] as const)
    if (s[key] !== undefined && typeof s[key] !== "string") return key;
  if (s.trigger !== undefined && !strings(s.trigger)) return "trigger";
  const { dialog, crash } = s;
  if (dialog !== undefined && (!object(dialog) || typeof dialog.title !== "string" ||
    (dialog.text !== undefined && typeof dialog.text !== "string"))) return "dialog";
  if (crash !== undefined && (!object(crash) ||
    (crash.reason !== undefined && typeof crash.reason !== "string") ||
    (crash.file !== undefined && typeof crash.file !== "string") ||
    (crash.line !== undefined && !Number.isFinite(crash.line)))) return "crash";
  for (const key of ["reloadOpenSince", "workingSet", "workingSetDelta5m", "cpuDelta5m"] as const)
    if (s[key] !== undefined && !Number.isFinite(s[key])) return key;
  if (s.portOwner !== undefined && s.portOwner !== null && !Number.isFinite(s.portOwner)) return "portOwner";
  if (s.crashReporters !== undefined && (!Array.isArray(s.crashReporters) ||
    !s.crashReporters.every((r) => object(r) && Number.isFinite(r.pid) && Number.isFinite(r.ppid)))) return "crashReporters";
  return undefined;
}

export function formatReport(s: WatchState, now = Date.now(), alive = isAlive): string {
  const who = `${s.owned ? "owned" : "not owned"}${s.auto ? ", attached automatically" : ""}`;
  const state = `${LABEL[s.state]}${s.kind ? ` (${s.kind})` : ""}`;
  const dead = s.state !== "exited" && s.state !== "crashed" && !alive(s.watcherPid);
  const lines = [
    `Workbench PID ${s.pid} (${who}): ` +
      (dead ? `WATCHER DEAD (last state ${state} at ${hms(s.updated)})` : `${state} since ${hms(s.since)} (${dur(now - s.since)})`),
  ];
  if (dead) lines.push(`  watcher PID ${s.watcherPid} is not running; a process with Workbench PID ${s.pid} ${alive(s.pid) ? "is running" : "is not running"}. The lines below are its last report.`);
  if (s.dialog) lines.push(`  dialog: "${s.dialog.title}" ${s.dialog.text ? `"${s.dialog.text}"` : ""}`.trimEnd());
  if (s.crash?.reason) lines.push(`  crash.log: ${s.crash.reason}${s.crash.line ? ` (line ${s.crash.line})` : ""}`);
  if (s.reloadOpenSince) lines.push(`  open operation: script reload started ${hms(s.reloadOpenSince)}, not finished`);
  if (s.trigger?.length) lines.push(`  likely trigger: ${s.trigger.join(", ")}`);
  if (s.workingSet !== undefined) {
    lines.push(`  memory ${gb(s.workingSet)} (${(s.workingSetDelta5m ?? 0) >= 0 ? "+" : ""}${gb(s.workingSetDelta5m ?? 0)} in 5 min), CPU +${s.cpuDelta5m ?? 0} s`);
  }
  if (s.portOwner !== undefined) lines.push(`  NET API port owner: ${s.portOwner ? `PID ${s.portOwner}` : "none"}`);
  if (s.crashReporters?.length) lines.push(`  CrashReporter: ${s.crashReporters.map((c) => `PID ${c.pid} (parent ${c.ppid})`).join(", ")}`);
  if (s.lastLines.length) {
    lines.push("  last log lines:");
    for (const l of s.lastLines) lines.push(`    ${l}`);
  }
  lines.push(`  actions: ${s.actions.length ? s.actions.join("; ") : `none (dismissLeakAssert = ${s.dismiss}${s.dismiss === "owned" && !s.owned ? "; this PID is not owned" : ""})`}`);
  if (s.state === "blocked_dialog") {
    lines.push(
      s.kind === "script_authorization"
        ? "  advice: a Script Authorization dialog is open. If it asks to run a program, answer it with wb_watch answer (yes or no), following the rules in that tool's description; otherwise answer it in Workbench or ask whoever uses it."
        : "  advice: answer the dialog in Workbench (for the leak assert click Ignore, never Abort or Retry), or ask whoever uses it. Do not save .c files in its loaded projects."
    );
  }
  if (s.logDir) lines.push(`  logs: ${s.logDir}`);
  return lines.join("\n");
}

export function alerts(dir: string, session: string, event = "PostToolUse", now = Date.now(), alive = isAlive): string | Promise<string> {
  const active = readStates(dir).states.filter((s) => !renderable(s) && isAlert(s, now, alive));
  const seenFile = join(dir, `seen-${session.replace(/[^\w.-]/g, "_")}.json`);
  const previous = readText(seenFile);
  const seen = new Set<string>(JSON.parse(previous ?? "[]"));
  const key = (s: WatchState) => `${s.pid}:${s.state}:${s.since}`;
  const fresh = active.filter((s) => !seen.has(key(s)));
  const next = JSON.stringify(active.map(key));
  const out = () => {
    if (!fresh.length) return "";
    const text = fresh.map((s) => `${alertLine(s, now)}. Run wb_watch status for details.`).join("\n");
    return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
  };
  const written = next === previous ? undefined : homeReplace(seenFile, next);
  return written ? written.then(out) : out();
}

const decimal = (v = ""): number | undefined => {
  const n = /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return validCreation(n) ? n : undefined;
};

export function parseOwner(pid?: string, created?: string): WatchOpts["owner"] {
  const p = decimal(pid), c = decimal(created);
  return p !== undefined && p <= 0xffff_ffff && c !== undefined ? { pid: p, created: c } : undefined;
}

export async function main(argv: string[], run: typeof runWatcher = runWatcher): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      pid: { type: "string" }, "start-time": { type: "string" }, exe: { type: "string" }, owned: { type: "boolean" }, auto: { type: "boolean" },
      session: { type: "string" }, lock: { type: "string" }, "state-dir": { type: "string" }, "logs-root": { type: "string" }, "logs-id": { type: "string" },
      dismiss: { type: "string" }, "auto-recover": { type: "boolean" }, "recover-after-min": { type: "string" },
      host: { type: "string" }, port: { type: "string" }, event: { type: "string" },
      auth: { type: "string" }, "auth-scope": { type: "string" }, "crash-dir": { type: "string" },
      "settings-root": { type: "string", multiple: true },
      "owner-pid": { type: "string" }, "owner-created": { type: "string" }, "owner-profile": { type: "string" },
      "profile-mode": { type: "boolean" }, "no-dialog-controls": { type: "boolean" }, lane: { type: "string" },
    },
  });
  const stateDir = values["state-dir"] ?? WATCH_DIR;
  if (positionals[0] === "alerts") {
    if (!values.session) throw new Error("alerts needs --session <id>");
    const out = await alerts(stateDir, values.session, values.event);
    if (out) process.stdout.write(out + "\n");
    return 0;
  }
  const pid = decimal(values.pid);
  const dismiss = (values.dismiss ?? "watched") as Dismiss;
  if (pid === undefined || pid > 0xffff_ffff) throw new Error("--pid <workbench pid> is required");
  if (!["owned", "watched", "never"].includes(dismiss)) throw new Error("--dismiss must be owned, watched or never");
  const authScope = (values["auth-scope"] ?? "watched") as Dismiss;
  if (!["owned", "watched", "never"].includes(authScope)) throw new Error("--auth-scope must be owned, watched or never");
  return run({
    pid, stateDir, dismiss,
    startTime: decimal(values["start-time"]), exe: fullImage(values.exe) ? values.exe : undefined,
    owned: !!values.owned, auto: !!values.auto, lane: values.lane, logsRoot: values["logs-root"],
    logsId: values["logs-id"],
    autoRecover: !!values["auto-recover"], recoverAfterMin: Number(values["recover-after-min"] ?? 5),
    host: values.host ?? "127.0.0.1", port: Number(values.port ?? 5775),
    scriptAuth: parseAuthMode(values.auth).mode, authScope, crashDir: values["crash-dir"],
    settingsRoots: values["settings-root"], owner: parseOwner(values["owner-pid"], values["owner-created"]), ownerProfile: values["owner-profile"],
    profileMode: values["profile-mode"],
    ...(values["no-dialog-controls"] && { noDialogControls: true }),
  });
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === SELF.toLowerCase()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`wb-watch: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    }
  );
}
