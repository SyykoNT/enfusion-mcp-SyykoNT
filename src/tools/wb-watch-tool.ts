import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import { laneActingRefusal } from "../utils/lane-acting.js";
import { join } from "node:path";
import type { AuthMode, Config } from "../config.js";
import { authorizingRecord, createdOf, isOwned } from "../utils/instances.js";
import { fullImage, isAlive, processInfo, processVerdict, readProcessIdentity, sameProcessImage, sleep, validCreation, type ProcInfo } from "../utils/process.js";
import { endExactProcess } from "../utils/lane-process.js";
import { UNREADABLE, WATCH_DIR, actingRecord, formatReport, hms, noautoFile, olderLine, readStates, readWatchLock, readWatchState, recentStates, renderable, startWatcher, watcherBase, watcherOf, type StartWatcher } from "../watchdog/wb-watch.js";
import { homeAppend, homeRemove, homeReplace } from "../utils/held-files.js";
import { isWorkbenchCmd } from "../utils/workbench-image.js";
import { answerDialog, probeDialogs } from "../watchdog/probe.js";
import { appendLockLine, authDetails, loadSetOf, type LoadSet } from "../watchdog/auth.js";
import { authLine, authText, dialogKind, parseAuthWindow, textHash, type AuthLog, type WinInfo } from "../watchdog/signals.js";

const RECOVERY_LIMIT = "autoRecover only observes and reports when manual action is needed.";

export interface WatchArgs {
  action: "status" | "start" | "stop" | "answer";
  pid?: number;
  dismissLeakAssert?: "owned" | "watched" | "never";
  authorizeScripts?: "owned" | "watched" | "never";
  autoRecover?: boolean;
  choice?: "yes" | "no";
  reason?: string;
}

export interface WatchToolDeps {
  stateDir: string;
  workbenchLaneExes?: Config["workbenchLaneExes"];
  proc(pid: number): ProcInfo | undefined;
  owned(pid: number): boolean;
  refusal?(pid: number, startTime: number): string | undefined;
  alive(pid: number): boolean;
  start(w: StartWatcher): number | Promise<number>;
  kill(run: { pid: number; created: number; exe: string }): string | void | Promise<string | undefined>;
  identity?: typeof readProcessIdentity;
  select?: (pid: number) => ReturnType<typeof readProcessIdentity>;
  base: Omit<StartWatcher, "pid" | "owned">;
  settleMs?: number;
}

export const isWatcherCmd = (cmd: string | undefined, pid: number) => !!cmd?.includes("wb-watch") && new RegExp(`--pid\\s+${pid}(\\s|$)`).test(cmd);

const ourWatcher = async (d: WatchToolDeps, pid: number, watcher: number, state = readWatchState(d.stateDir, pid)) => {
  if (state.kind !== "record" || state.record.watcherPid !== watcher) return;
  const p = d.proc(watcher);
  if (p?.pid !== watcher || !fullImage(p.exe) || !validCreation(p.created) || !isWatcherCmd(p.cmd, pid)) return;
  const candidate = { pid: watcher, created: p.created, exe: p.exe };
  if (!d.select) return candidate;
  const exact = await d.select(watcher);
  if (processVerdict(candidate, exact) === "live" && (!state.record.watcher ||
      processVerdict(state.record.watcher, exact) === "live") && exact.state === "present") return exact.identity;
};

async function endWatcher(d: WatchToolDeps, pid: number, run: NonNullable<Awaited<ReturnType<typeof ourWatcher>>>): Promise<string | void> {
  const watcher = run.pid;
  const before = readWatchState(d.stateDir, pid);
  if (before.kind !== "record" && before.kind !== "absent") return "watch state is unknown; its files were kept";
  const current = await ourWatcher(d, pid, watcher, before);
  if (!current || current.created !== run.created || current.exe !== run.exe) return "the watcher identity changed before it could be ended";
  const why = await d.kill(run);
  if (why) return why;
  const verdict = processVerdict(run, await (d.identity ?? readProcessIdentity)(watcher));
  const state = readWatchState(d.stateDir, pid);
  if (state.kind !== "record" && state.kind !== "absent") return "watch state is unknown; its files were kept";
  if (verdict !== "absent" && verdict !== "replaced") return "the watcher end was not confirmed; its files were kept";
  if (state.kind === "record" && (state.record.watcherPid !== watcher || (state.record.watcher &&
      processVerdict(run, { state: "present", identity: state.record.watcher }) !== "live"))) {
    return "the watch state names another watcher; its files were kept";
  }
  const drop = async (file: string) => {
    try {
      await homeRemove(file);
    } catch {
    }
  };
  await drop(join(d.stateDir, `${pid}.json`));
  const lock = join(d.stateDir, `${pid}.lock`);
  const held = readWatchLock(lock);
  if (held.kind === "record" && held.record === watcher) await drop(lock);
}

export async function watchAction(a: WatchArgs, d: WatchToolDeps, o: { auto?: boolean; proc?: ProcInfo } = {}): Promise<{ text: string; isError?: boolean }> {
  const fail = (text: string) => ({ text, isError: true });
  if (a.action === "status") {
    const { states, errors } = readStates(d.stateDir);
    if (!states.length && !errors.length) {
      return {
        text:
          "No Workbench is watched. wb_launch watches what it starts, and the next live call attaches a watcher to the Workbench on the NET API port " +
          "(unless ENFUSION_WB_AUTOWATCH is off); wb_watch start pid=<n> attaches one now.",
      };
    }
    const now = Date.now();
    const { shown, hidden } = recentStates(states.filter((s) => !renderable(s)));
    const reports = shown.map((s) => formatReport(s, now, d.alive));
    return { text: [...reports, ...(hidden ? [olderLine(hidden)] : []), ...errors].join("\n\n") };
  }
  if (!a.pid) return fail(`pid is required for ${a.action}.`);
  const pid = a.pid;
  const watcher = watcherOf(d.stateDir, pid, d.alive);
  if (watcher === UNREADABLE) return fail(o.auto ? `the watch lock for PID ${pid} cannot be read right now.` : `Nothing changed: the watch lock for PID ${pid} cannot be read right now. Try again; wb_watch status shows what runs.`);

  if (a.action === "stop") {
    if (!watcher) return fail(`No watcher runs for Workbench PID ${pid}.`);
    const state = readWatchState(d.stateDir, pid);
    if (state.kind !== "record" && state.kind !== "absent") return fail("Watch state is unknown; its files were kept.");
    const run = await ourWatcher(d, pid, watcher, state);
    if (!run) return fail(`PID ${watcher} holds the watch lock for ${pid} but is not its watcher. Not stopped; check wb_watch status.`);
    const created = d.proc(pid)?.created;
    if (created) await homeReplace(noautoFile(d.stateDir, pid), String(created));
    const why = await endWatcher(d, pid, run);
    if (why) return fail(`Watcher PID ${watcher} was not stopped: ${why}.`);
    return { text: `Stopped watcher PID ${watcher} for Workbench PID ${pid}.` };
  }

  const proc = o.proc ?? d.proc(pid);
  if (!proc || proc.pid !== pid || !isWorkbenchCmd(proc.cmd, d)) return fail(`PID ${pid} is not a Workbench process.`);
  const exact = await d.select?.(pid);
  const selected = exact
    ? exact.state === "present" && exact.identity.pid === pid && isWorkbenchCmd(`"${exact.identity.exe}"`, d) ? exact.identity : undefined
    : validCreation(proc.created) && fullImage(proc.exe) ? { pid, created: proc.created, exe: proc.exe } : undefined;
  if (d.select && !selected) return fail(`The exact creation time and image of Workbench PID ${pid} could not be verified.`);
  const incumbent = watcher && !o.auto ? readWatchState(d.stateDir, pid) : undefined;
  if (incumbent && incumbent.kind !== "record" && incumbent.kind !== "absent") return fail("Watch state is unknown; its files were kept.");
  const replace = incumbent?.kind === "record" && incumbent.record.auto && watcher && await ourWatcher(d, pid, watcher, incumbent);
  if (watcher && !replace) return fail(o.auto ? `another watcher (PID ${watcher}) holds Workbench PID ${pid}.` : `already watched by watcher PID ${watcher}`);
  if (replace) {
    const why = await endWatcher(d, pid, replace);
    if (why) return fail(`Watcher PID ${watcher} was not stopped: ${why}.`);
  }
  let markerNote = "";
  if (!o.auto) {
    try {
      await homeRemove(noautoFile(d.stateDir, pid));
    } catch (e) {
      markerNote = ` The stop marker could not be removed (${(e as NodeJS.ErrnoException).code ?? "error"}), so the automatic attach stays off for this Workbench run if the marker names it.`;
    }
  }
  const noAct = d.refusal?.(pid, proc.created);
  const owned = !noAct && d.owned(pid);
  const noDialogControls = !!selected && (selected.created !== proc.created || !fullImage(proc.exe) || !sameProcessImage(selected.exe, proc.exe));
  const w = await d.start({
    ...d.base, pid, owned, startTime: selected?.created, exe: selected?.exe,
    ...(noDialogControls && { noDialogControls: true }),
    dismiss: a.dismissLeakAssert ?? "watched", authScope: a.authorizeScripts ?? "watched", autoRecover: !!a.autoRecover && owned,
    ...(o.auto && !owned ? { auto: true } : {}),
  });
  const text =
    `Watching Workbench PID ${pid} (${owned ? "owned" : "not owned: never closed or killed"}) with watcher PID ${w}. ` +
    `dismissLeakAssert = ${a.dismissLeakAssert ?? "watched"}, authorizeScripts = ${a.authorizeScripts ?? "watched"}. ${RECOVERY_LIMIT} Check it with wb_watch status.${markerNote}` +
    (noAct ? ` This watcher only reports: it presses, recovers and ends nothing, because ${noAct}.`
      : noDialogControls ? " This watcher only reports: the dialog controls could not verify the same run." : "");
  if (!replace) return { text };
  const until = Date.now() + (d.settleMs ?? 2000);
  let holder = watcherOf(d.stateDir, pid, d.alive);
  while (holder !== w && Date.now() < until) {
    await sleep(100);
    holder = watcherOf(d.stateDir, pid, d.alive);
  }
  if (holder === UNREADABLE) return fail(`Stopped the automatic watcher PID ${watcher}, but the watch lock for PID ${pid} cannot be read right now; check wb_watch status.${markerNote}`);
  if (holder === w) return { text: `Replaced the automatic watcher PID ${watcher} with watcher PID ${w}. ${text}` };
  return fail(
    holder
      ? `Stopped the automatic watcher PID ${watcher}, but another watcher (PID ${holder}) took Workbench PID ${pid} first; check wb_watch status.${markerNote}`
      : `Stopped the automatic watcher PID ${watcher}, but the new watcher PID ${w} did not take Workbench PID ${pid} within ${(d.settleMs ?? 2000) / 1000} s. Check wb_watch status.${markerNote}`
  );
}

export interface AnswerDeps {
  stateDir: string;
  alive(pid: number): boolean;
  dialogs(pid: number): Promise<WinInfo[]>;
  press(pid: number, hwnd: number, choice: 1 | 2, hash: number, created?: number): Promise<string>;
  refusal(pid: number, created?: number): string | undefined;
  created(pid: number): number | undefined;
  loadSet(pid: number): LoadSet | undefined;
  mode: AuthMode;
  profileMode?: boolean;
  lock?: string;
  now(): number;
}

export async function answerAction(a: WatchArgs, d: AnswerDeps): Promise<{ text: string; isError?: boolean }> {
  if (d.profileMode) return { text: "Nothing was pressed: wb_watch answer does not run in profile mode (HTTP profiles); answer the dialog from a stdio session or by hand.", isError: true };
  const fail = (text: string) => ({ text, isError: true });
  if (!a.pid) return fail("pid is required for answer.");
  if (a.choice !== "yes" && a.choice !== "no") return fail("choice must be yes or no (Yes to All and No to All are never pressed here).");
  if (!a.reason?.trim()) return fail("reason is required: name the rule that decided the answer.");
  const held = watcherOf(d.stateDir, a.pid, d.alive);
  if (held === UNREADABLE) return fail(`Nothing was pressed: the watch lock for PID ${a.pid} cannot be read right now. Try again.`);
  if (!held) return fail(`Workbench PID ${a.pid} is not watched. Start a watcher first: wb_watch start pid=${a.pid}.`);
  const w = (await d.dialogs(a.pid)).find((x) => dialogKind(x) === "script_authorization");
  if (!w) return fail(`No Script Authorization dialog is open in Workbench PID ${a.pid}; nothing was pressed.`);
  const parsed = parseAuthWindow(w);
  const created = d.created(a.pid);
  const other = d.refusal(a.pid, created);
  if (other) return fail(`Nothing was pressed: ${other}.`);
  if (!Number.isSafeInteger(created) || created! <= 0) return fail("Not answered: unknown: the Workbench creation time is not known");
  const r = await d.press(a.pid, w.hwnd, a.choice === "yes" ? 1 : 2, textHash(authText(w)), created);
  if (!r.startsWith("answered")) return fail(`Not answered: ${r}`);
  const now = d.now();
  const entry: AuthLog = {
    time: hms(now), pid: a.pid, choice: a.choice, parsed, mode: d.mode, explicit: true, reason: a.reason.trim(),
    ...authDetails(d.loadSet(a.pid), parsed, true, now),
  };
  const line = authLine(entry);
  const read = readWatchState(d.stateDir, a.pid);
  const s = read.kind === "record" && read.record.watcherPid === held && read.record.started === created ? read.record : undefined;
  await homeAppend(join(d.stateDir, "events.jsonl"), JSON.stringify({ t: now, pid: a.pid, action: line, kind: "auth", host: s?.host, port: s?.port, started: s?.started, profile: s?.profile }) + "\n");
  const why = appendLockLine(d.lock, line);
  return { text: `${line}${why ? `\n(lock line not written: ${why})` : ""}` };
}

const RULES =
  "A Workbench script that asks to run a program (\"Script Authorization Required\", method Workbench.RunCmd or Workbench.RunProcess) is left open in the default mode, " +
  "and Workbench waits until someone answers. Answer yes only when all of these hold: the script is one the current task wrote or deliberately ran " +
  "(your own test script or plugin, in an addon you are working on); and the command line (shown from the script's source) is one the task needs, " +
  "such as starting the game or the Arma Reforger Server executable, or a known build or conversion tool that ships with the game or the Tools. " +
  "Answer no when any of these holds: the command line is not readable from the source, or is built at run time from values you cannot see; " +
  "the program is not one you recognise, or runs from a mod, Workshop or temp folder; it is a shell or script host running a script file " +
  "(cmd /c <file>.bat, powershell -File, wscript, cscript, mshta), or a network or download tool (curl, wget, bitsadmin, certutil -urlcache, Invoke-WebRequest); " +
  "the script is in a Workshop mod, or in an addon the task did not open on purpose; you are unsure. " +
  "Answer with action answer (yes or no only) and give the rule that decided it as reason. The answer, the dialog text, the command line and the reason are logged.";

export function registerWbWatch(server: McpServer, config: Config): void {
  server.registerTool(
    "wb_watch",
    {
      description:
        "Default action: status. Watch a Workbench between calls: notices a blocking dialog (such as the diag build's \"Resources are leaking!\" assert), " +
        "a hang, a script reload that never finishes, or a crash, names the likely trigger, and reports it here, in every live tool's footer " +
        "and in wb_diagnose. On W1 or with no lane, wb_launch watches each Workbench it starts, and any live call attaches a watcher by itself to the Workbench " +
        "on the NET API port, whoever started it (ENFUSION_WB_AUTOWATCH=off turns that off). A watcher presses, recovers and ends nothing " +
        "unless a wb_launch record names that very run, no other lane and this session's profile, written by this MCP or one that has ended; " +
        "otherwise it only reports, and answer presses nothing. A watcher never closes, kills or focuses a Workbench " +
        "that is not owned (started by wb_launch with a matching ownership record). status lists watched Workbench copies. On W1 or with no lane, start attaches a watcher (it replaces an automatic one); " +
        "stop ends a watcher, and that Workbench run is not watched again automatically. " +
        "Under an HTTP profile answer is refused and no watcher started by the session presses a button. " +
        "Automatic clicks: Ignore on the \"Resources are leaking!\" assert, and answers to \"Script Authorization Required\" by the setting ENFUSION_SCRIPT_AUTH " +
        "(rules, the default: Yes to a script call from an addon the Workbench loaded, No to a script that is not in one, a program run or an unreadable dialog left open; " +
        "all: Yes to All on every request; off: report only), in any Workbench it watches, scoped per watch by authorizeScripts; every answer is reported and logged. " +
        "When a Workbench crashes, its log files are copied to the crash logs folder and that Workbench's own CrashReporter is ended without sending a report, " +
        "only when the watcher saw that Workbench owned; with per-profile ownership active (an HTTP profile) it is left running. " +
        `answer presses Yes or No on an open Script Authorization dialog of a watched Workbench. ${RULES}`,
      inputSchema: {
        action: actionArg(["status", "start", "stop", "answer"], "status").describe("status: list watched Workbench copies; start: attach a watcher; stop: end one; answer: press Yes or No on an open Script Authorization dialog"),
        pid: z.number().int().positive().optional().describe("Workbench PID (start, stop and answer)"),
        dismissLeakAssert: z.enum(["owned", "watched", "never"]).optional().describe("Who gets the automatic Ignore on the leak assert: watched (default, any watched Workbench), owned, or never"),
        authorizeScripts: z.enum(["owned", "watched", "never"]).optional().describe("Who gets the automatic answer to Script Authorization Required (the mode is ENFUSION_SCRIPT_AUTH): watched (default, any watched Workbench), owned, or never"),
        autoRecover: z.boolean().optional().describe(`${RECOVERY_LIMIT} For a Workbench with a matching launch record, observation begins after 5 min not responding or stalled.`),
        choice: z.enum(["yes", "no"]).optional().describe("answer: the button to press"),
        reason: z.string().optional().describe("answer: the rule that decided it (required)"),
      },
    },
    async (a) => {
      const held = a.action === "status" ? undefined : laneActingRefusal(config, `wb_watch ${a.action}`);
      if (held) return { content: [{ type: "text" as const, text: held }], isError: true };
      const stateDir = WATCH_DIR;
      const r =
        a.action === "answer"
          ? await answerAction(a, {
              stateDir,
              alive: isAlive,
              dialogs: async (pid) => {
                const p = (await probeDialogs([pid]))[0];
                return "dialogs" in p ? p.dialogs : [];
              },
              press: answerDialog,
              created: (pid) => createdOf(processInfo(pid), pid),
              refusal: (pid, created) => authorizingRecord({ pid, created }, { lane: config.lane, profile: config.profile }).why,
              loadSet: (pid) => loadSetOf(config, processInfo(pid)?.cmd ?? ""),
              mode: config.scriptAuth ?? "rules",
              profileMode: config.profile !== undefined,
              lock: process.env.ENFUSION_WORKBENCH_LOCK,
              now: Date.now,
            })
          : await watchAction(a, {
              stateDir,
              workbenchLaneExes: config.workbenchLaneExes,
              proc: processInfo,
              select: readProcessIdentity,
              owned: (pid) => isOwned(pid, undefined, undefined, config.profile),
              refusal: (pid, startTime) => actingRecord({ pid, startTime, lane: config.lane, ownerProfile: config.profile }).why,
              alive: isAlive,
              start: startWatcher,
              kill: (run) => endExactProcess(run, 5000),
              base: { ...watcherBase(config), host: config.workbenchHost, port: config.workbenchPort },
            });
      return { content: [{ type: "text" as const, text: r.text }], ...(r.isError ? { isError: true as const } : {}) };
    }
  );
}
