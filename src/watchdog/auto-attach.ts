import { join } from "node:path";
import type { Config } from "../config.js";
import { homeRemove, inHome, sha256 } from "../utils/held-files.js";
import { WORKBENCH_INSTANCES, isOwned } from "../utils/instances.js";
import { isAlive, netstat, processInfoAsync, readProcessIdentity, sleep, type ProcInfo } from "../utils/process.js";
import { isWatcherCmd, watchAction } from "../tools/wb-watch-tool.js";
import { isWorkbenchCmd } from "../utils/workbench-image.js";
import { UNREADABLE, WATCH_DIR, actingRecord, autoBlocked, readStates, startWatcher, watcherBase, watcherOf, type StartWatcher } from "./wb-watch.js";
import { portOwner } from "./signals.js";

export interface AttachDeps {
  stateDir: string;
  workbenchLaneExes?: Config["workbenchLaneExes"];
  platform: NodeJS.Platform;
  netstat(): Promise<string>;
  proc(pid: number): Promise<ProcInfo | undefined>;
  select?: (pid: number) => ReturnType<typeof readProcessIdentity>;
  owned(pid: number, proc: ProcInfo): boolean;
  refusal?(pid: number, startTime: number): string | undefined;
  alive(pid: number): boolean;
  start(w: StartWatcher): number | Promise<number>;
  base: Omit<StartWatcher, "pid" | "owned" | "host" | "port">;
  settleMs?: number;
}

export interface AttachResult {
  ok: boolean;
  text: string;
  run?: { pid: number; created: number };
}

export const LOCAL_HOSTS = ["127.0.0.1", "localhost", "::1"];

export function attachDeps(config: Config): AttachDeps {
  return {
    stateDir: WATCH_DIR,
    workbenchLaneExes: config.workbenchLaneExes,
    platform: process.platform,
    netstat,
    proc: (pid) => processInfoAsync(pid, true),
    select: readProcessIdentity,
    owned: (pid, proc) => isOwned(pid, WORKBENCH_INSTANCES, proc, config.profile),
    refusal: (pid, startTime) => actingRecord({ pid, startTime, lane: config.lane, ownerProfile: config.profile }).why,
    alive: isAlive,
    start: startWatcher,
    base: watcherBase(config),
  };
}

const NO_ANSWERS = "dialogs are not answered in profile mode (HTTP profiles)";

const reportsOnly = (why: string) => `it only reports and presses nothing, because ${why}`;

function watchedText(dir: string, pid: number, watcher: number, profileMode?: boolean, noAct?: string): string {
  const s = readStates(dir).states.find((x) => x.pid === pid);
  const presses = profileMode
    ? NO_ANSWERS
    : noAct
    ? reportsOnly(noAct)
    : !s
    ? "wb_watch status shows what it presses"
    : s.dismiss === "watched" || (s.dismiss === "owned" && s.owned)
      ? 'it presses Ignore on the "Resources are leaking!" assert about 5 s after it shows'
      : `it does not press Ignore on the leak assert (dismissLeakAssert = ${s.dismiss})`;
  return `Workbench PID ${pid} is watched by watcher PID ${watcher}${s?.auto ? " (attached automatically)" : ""}: ${presses}.`;
}

export async function ensureWatched(port: number, host: string, d: AttachDeps): Promise<AttachResult> {
  let run: AttachResult["run"];
  const r = await attach(port, host, d, (seen) => (run = seen));
  return run ? { ...r, run } : r;
}

async function attach(port: number, host: string, d: AttachDeps, saw: (run: AttachResult["run"]) => void): Promise<AttachResult> {
  const no = (why: string, ok = false): AttachResult => ({ ok, text: `Workbench not watched: ${why}.` });
  if (!LOCAL_HOSTS.includes(host.toLowerCase())) return no(`the NET API host ${host} is not this PC`);
  if (d.platform !== "win32") return no("the watcher runs only on Windows");
  const pid = portOwner(await d.netstat(), port);
  if (!pid) return no(`no process listens on port ${port}`);
  const proc = await d.proc(pid);
  if (proc && Number.isFinite(proc.created)) saw({ pid, created: proc.created });
  if (!proc || !isWorkbenchCmd(proc.cmd, d)) return no(`port ${port} held by PID ${pid}, not a Workbench this MCP can watch`, !!proc);

  const holder = watcherOf(d.stateDir, pid, d.alive);
  if (holder === UNREADABLE) return no(`the watch lock for PID ${pid} cannot be read right now`);
  if (holder) {
    const h = await d.proc(holder);
    if (!h?.cmd) return no(`the watch lock of Workbench PID ${pid} names PID ${holder}, whose command line could not be read`, !!h);
    if (isWatcherCmd(h.cmd, pid)) return { ok: true, text: watchedText(d.stateDir, pid, holder, d.base.profileMode, d.refusal?.(pid, proc.created)) };
    const again = watcherOf(d.stateDir, pid, d.alive);
    if (again === UNREADABLE) return no(`the watch lock for PID ${pid} cannot be read right now`);
    if (again !== holder) return no(`the watch lock of Workbench PID ${pid} changed while it was checked; the next call checks again`);
    const lock = join(d.stateDir, `${pid}.lock`);
    await homeRemove(lock, inHome(lock) ? sha256(String(holder)) : undefined);
  }
  if (autoBlocked(d.stateDir, pid, proc.created)) return no(`watch stopped by the user for Workbench PID ${pid} (wb_watch start pid=${pid} attaches one)`, true);

  let started: StartWatcher | undefined;
  let watcher = 0;
  const r = await watchAction(
    { action: "start", pid },
    {
      stateDir: d.stateDir,
      workbenchLaneExes: d.workbenchLaneExes,
      proc: (p) => (p === pid ? proc : undefined),
      select: d.select,
      owned: (p) => d.owned(p, proc),
      refusal: d.refusal,
      alive: d.alive,
      start: async (w) => {
        started = w;
        return (watcher = await d.start(w));
      },
      kill: () => {
        throw new Error("an automatic attach never stops a watcher");
      },
      base: { ...d.base, host, port, stateDir: d.stateDir },
    },
    { auto: true, proc }
  );
  if (r.isError || !started) return { ok: false, text: `Workbench not watched: ${r.text}` };
  const until = Date.now() + (d.settleMs ?? 2000);
  let held = watcherOf(d.stateDir, pid, d.alive);
  while (held !== watcher && Date.now() < until) {
    await sleep(100);
    held = watcherOf(d.stateDir, pid, d.alive);
  }
  if (held !== watcher) {
    const why = held === UNREADABLE ? `the watch lock for PID ${pid} cannot be read right now; wb_watch status shows what runs` : held ? `another watcher (PID ${held}) holds Workbench PID ${pid}; wb_watch status shows it` : `watcher PID ${watcher} did not take Workbench PID ${pid}; wb_watch status shows what runs`;
    return { ok: true, text: `Workbench not watched: ${why}.` };
  }
  const noAct = d.refusal?.(pid, proc.created) ?? (started.noDialogControls ? "the dialog controls could not verify the same run" : undefined);
  return {
    ok: true,
    text:
      `Attached watcher PID ${watcher} to Workbench PID ${pid} (${started.owned ? "started by wb_launch" : "not owned: no matching wb_launch record"}): ` +
      `${d.base.profileMode ? NO_ANSWERS : noAct ? reportsOnly(noAct) : `it presses Ignore on the "Resources are leaking!" assert within about 10 s and answers Script Authorization by ENFUSION_SCRIPT_AUTH=${d.base.scriptAuth ?? "rules"}`}. ` +
      "A call that timed out may still finish: check the state before repeating it.",
  };
}
