import { dirname, join, win32 } from "node:path";
import { readdirSync, realpathSync, statSync } from "node:fs";
import type { Config } from "../config.js";
import { findGproj, findWorkbenchExe } from "./game-paths.js";
import { VANILLA_GUID, readInfo, subdirs } from "../pak/stack.js";
import { workbenchProfileDir } from "../workbench/cli.js";
import { INSTANCE_FILE, WORKBENCH_INSTANCES, createdOf, isPort, ownCreated, pidInstanceFile, readInstance, type Instance } from "./instances.js";
import { laneMismatch, setLanePeerCheck, setLiveAddonCheck } from "./lane-acting.js";
import type { BoundPeer } from "../workbench/client.js";
import { realSpellingOf } from "./safe-path.js";
import { STOCK_WORKBENCH_EXE } from "./workbench-image.js";
import * as wb from "./workbench-proc.js";
import type { ProcInfo } from "./workbench-proc.js";

const LOCAL_HOSTS = ["127.0.0.1", "localhost", "::1"];

type LaneConfig = Pick<Config, "workbenchHost" | "workbenchPort" | "workbenchLaneExe" | "workbenchLaneExes"> & Partial<Pick<Config, "workbenchPath" | "lane" | "profile">>;

function isFullPath(p: string): boolean {
  const rest = /^[A-Za-z]:[\\/]([^]*)$/.exec(p)?.[1];
  return rest !== undefined && rest.split(/[\\/]/).every((s) => s !== "" && s !== "..");
}

function winArgs(cmd: string): string[] {
  const [program = "", quoted, bare] = cmd.match(/^(?:"([^"]*)"?|([^ \t]*))/) ?? [];
  const args = [quoted ?? bare ?? ""];
  let arg: string | undefined;
  let quotes = 0;
  for (const [token, slashes, marks] of cmd.slice(program.length).matchAll(/(\\*)("+)|[ \t]+|\\+|[^\\" \t]+/g)) {
    if (!marks) {
      if (!quotes && /^[ \t]/.test(token)) {
        if (arg !== undefined) args.push(arg);
        arg = undefined;
      } else arg = (arg ?? "") + token;
      continue;
    }
    arg = (arg ?? "") + "\\".repeat(slashes.length >> 1);
    let rest = marks.length;
    if (slashes.length % 2) {
      arg += '"';
      rest--;
    } else {
      quotes++;
      rest--;
    }
    for (; rest > 0; rest--) {
      if (++quotes === 3) {
        arg += '"';
        quotes = 0;
      }
    }
    if (quotes === 2) quotes = 0;
  }
  if (arg !== undefined) args.push(arg);
  return args;
}

const hasControl = (cmd: string): boolean => /(?!\t)\p{Cc}/u.test(cmd);

const flagValues = (args: string[], flag: string): (string | undefined)[] =>
  args.flatMap((a, i) => (i && a.toLowerCase() === flag.toLowerCase() ? [args[i + 1]] : []));

type NoneReason = "no-listener" | "non-local-host" | "non-win32" | "invalid-port" | "own-exe-undeterminable";

export type LaneProcess =
  | { answer: "owned"; pid: number; exe: string; cmd: string; created: number }
  | { answer: "foreign"; pid?: number; reason: string }
  | { answer: "ambiguous"; reason: string; pids?: number[] }
  | { answer: "none"; noneReason: NoneReason; reason: string };

function realFile(path: unknown): string | undefined {
  if (typeof path !== "string" || !isFullPath(path)) return undefined;
  try {
    const real = realpathSync.native(path);
    return isFullPath(real) && statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

export function fileId(path: string): string | undefined {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.dev}:${s.ino}`;
  } catch {
    return undefined;
  }
}
const idOfFile = (path: unknown): string | undefined => {
  const real = realFile(path);
  return real === undefined ? undefined : fileId(real);
};

function ownExeOf(config: LaneExes): { exe: string; id: string; spawn: string; why?: undefined } | { why: string; exe?: undefined; id?: undefined; spawn?: undefined } {
  const { lane, workbenchLaneExe: entry, workbenchPath } = config;
  const named = !!lane && lane !== "W1";
  if (!entry && named) return { why: `the lanes file has no exe for lane ${lane}` };
  const found = typeof workbenchPath === "string" ? findWorkbenchExe(workbenchPath) : null;
  const stock = idOfFile(found);
  if (named && !stock) return { why: "the stock Workbench exe was not found, so the lane exe cannot be told from it" };
  const spawn = entry ?? found;
  const exe = realFile(spawn);
  const id = exe === undefined ? undefined : fileId(exe);
  if (!spawn || !exe || !id) return { why: entry ? "the lane exe is not an existing file by full path" : "the stock Workbench exe was not found" };
  if (lane === "W1" && id !== stock) return { why: "the W1 exe in the lanes file is not the stock Workbench" };
  const others = (config.workbenchLaneExes ?? []).filter((e) => idOfFile(e) === id).length - (entry ? 1 : 0);
  if (others > 0 || (named && id === stock)) return { why: "another lane uses the same exe" };
  return { exe, id, spawn };
}

type LaneExes = Pick<Config, "workbenchLaneExe" | "workbenchLaneExes"> & Partial<Pick<Config, "workbenchPath" | "lane">>;

export function launchExe(config: LaneExes): { exe: string; id: string; image?: string; why?: undefined } | { why: string; exe?: undefined; id?: undefined; image?: undefined } {
  const own = ownExeOf(config);
  return own.why === undefined ? { exe: own.spawn, id: own.id, image: own.exe } : { why: own.why };
}

export function projectOfCmd(cmd: string | undefined): string | undefined {
  const gproj = gprojArg(cmd ?? "");
  return gproj && isFullPath(gproj) ? gproj : undefined;
}

function gprojArg(cmd: string): string | undefined {
  const values = hasControl(cmd) ? [] : flagValues(winArgs(cmd), "-gproj");
  return values.length === 1 && values[0] && !values[0].startsWith("-") ? values[0] : undefined;
}

export function profileProjectOfCmd(cmd: string): string | undefined {
  if (hasControl(cmd)) return undefined;
  const args = winArgs(cmd);
  const values = args.slice(1).flatMap((arg, i) =>
    /^-gproj$/i.test(arg) ? [args[i + 2]] : /^-gproj=/i.test(arg) ? [arg.slice(7)] : []);
  return values.length === 1 && values[0] && isFullPath(values[0]) ? values[0] : undefined;
}

interface Observations {
  host: string;
  platform: NodeJS.Platform;
  port: number;
  own?: { exe?: string; why?: string };
  listeners?: number[] | string;
  otherLane?: string;
  written?: Instance;
  proc?: ProcInfo;
  image?: string;
  record?: { owned: boolean; why: string; port?: number; of?: Instance; otherLane?: string };
}

const isLocal = (host: string) => LOCAL_HOSTS.includes(host.toLowerCase());

function decide(o: Observations): LaneProcess {
  const none = (noneReason: NoneReason, reason: string): LaneProcess => ({ answer: "none", noneReason, reason });
  if (!isLocal(o.host)) return none("non-local-host", `the NET API host ${o.host} is not this PC`);
  if (o.platform !== "win32") return none("non-win32", "the lane Workbench can be told only on Windows");
  if (!isPort(o.port)) return none("invalid-port", `${o.port} is not a port`);
  if (!o.own?.exe) return none("own-exe-undeterminable", `this lane's Workbench exe cannot be told: ${o.own?.why ?? "it was not looked up"}`);

  const pids = o.listeners ?? "the listener read failed";
  if (typeof pids === "string") return { answer: "ambiguous", reason: pids.split(":")[0] };
  if (!pids.length) return none("no-listener", `nothing listens on port ${o.port}`);
  if (pids.length > 1) return { answer: "ambiguous", reason: `several processes listen on port ${o.port} (PIDs ${pids.join(", ")})`, pids: [...pids] };

  const [pid] = pids;
  const foreign = (why: string): LaneProcess => ({ answer: "foreign", pid, reason: `port ${o.port} is held by PID ${pid}: ${why}` });
  const { proc } = o;
  if (o.otherLane) return foreign(o.otherLane);
  if (!proc || proc.pid !== pid) return foreign("the process could not be read");
  if (!proc.exe) return foreign("its image path could not be read");
  if (!Number.isFinite(proc.created)) return foreign("its start time could not be read");
  if (o.image !== o.own.exe) return foreign("its image is not this lane's Workbench exe");

  if (!o.record?.owned) return foreign(o.record?.why ?? "the launch record could not be checked");
  if (o.record.port !== o.port) return foreign(`the launch record is not for port ${o.port}`);
  if (o.record.otherLane) return foreign(o.record.otherLane);
  return { answer: "owned", pid, created: proc.created, exe: o.own.exe, cmd: proc.cmd };
}

async function observe(config: LaneConfig): Promise<Observations> {
  const o: Observations = { host: String(config.workbenchHost), platform: process.platform, port: config.workbenchPort };
  if (!isLocal(o.host) || o.platform !== "win32" || !isPort(o.port)) return o;
  o.own = ownExeOf(config);
  if (!o.own.exe) return o;
  o.listeners = wb.pidsOn(await Promise.resolve().then(() => wb.readListeners()).catch(() => ""), o.port);
  if (typeof o.listeners === "string" || o.listeners.length !== 1) return o;
  const [pid] = o.listeners;
  const written = o.written = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid));
  o.otherLane = written && laneMismatch(config, written);
  if (o.otherLane) return o;
  o.proc = await Promise.resolve().then(() => wb.processInfoAsync(pid)).catch(() => undefined);
  if (o.proc?.pid !== pid) return o;
  o.image = realFile(o.proc.exe);
  if (o.image !== o.own.exe || !Number.isFinite(o.proc.created)) return o;
  try {
    const id = wb.launchRecord(pid, o.proc, config.profile);
    o.record = { owned: id.owned, why: id.why, port: id.record?.port, of: id.record, otherLane: id.record && laneMismatch(config, id.record) };
  } catch {
    o.record = { owned: false, why: "the launch record could not be checked" };
  }
  return o;
}

export const laneProcess = async (config: LaneConfig): Promise<LaneProcess> => decide(await observe(config));

export const answerText = (r: LaneProcess): string =>
  r.answer === "owned" ? `owned (PID ${r.pid})` : `${r.answer}${r.answer === "none" ? ` (${r.noneReason})` : ""}: ${r.reason}`;

export interface WorkbenchRun {
  pid: number;
  created: number;
  own: boolean | undefined;
  gproj?: string;
  cmd?: string;
}

function recordedExes(): string[] {
  let files: string[];
  try {
    files = readdirSync(WORKBENCH_INSTANCES);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`the launch records cannot be listed (${(e as Error).message})`);
  }
  return files.filter((f) => f.endsWith(INSTANCE_FILE)).flatMap((f) => {
    const r = readInstance(join(WORKBENCH_INSTANCES, f));
    return r?.kind === "workbench" && typeof r.exe === "string" ? [r.exe] : [];
  });
}

export const RESERVED_PIDS = Object.freeze([0, 4] as const);

function laneImage(config: LaneExes) {
  const found = typeof config.workbenchPath === "string" ? findWorkbenchExe(config.workbenchPath) : null;
  const ids = new Set<string>();
  const names = new Set([STOCK_WORKBENCH_EXE.toLowerCase()]);
  for (const exe of [found, ...(config.workbenchLaneExes ?? []), config.workbenchLaneExe]) {
    if (!exe) continue;
    const real = realFile(exe);
    const id = real === undefined ? undefined : fileId(real);
    if (real === undefined || id === undefined) {
      throw new Error(`the configured Workbench exe ${exe} cannot be resolved, so the running Workbenches cannot be told`);
    }
    ids.add(id);
    for (const spelling of [exe, real]) names.add(win32.basename(spelling).toLowerCase());
  }
  for (const exe of recordedExes()) {
    const id = idOfFile(exe);
    if (id !== undefined) ids.add(id);
  }
  return (row: wb.ImageRow, _index: number, rows?: wb.ImageRow[]) => {
    if (RESERVED_PIDS.some((pid) => row.pid === pid)) return false;
    if (row.unread) {
      const ownSession = rows?.find((r) => r.pid === process.pid)?.session;
      if (row.session === 0 && ownSession !== undefined && ownSession > 0 && row.sameProcess === true) return false;
      throw new Error(`PID ${row.pid} was opened but its image could not be read, so it cannot be told whether it is a Workbench (name ${row.name || "unknown"}, parent ${row.parent ?? "unknown"}, session ${row.session ?? "unknown"}, MCP session ${ownSession ?? "unknown"})`);
    }
    const named = names.has(row.name.toLowerCase());
    if (row.exe === undefined && !named) return false;
    const id = row.exe === undefined ? undefined : fileId(row.exe);
    if (id === undefined) throw new Error(`the image of PID ${row.pid} cannot be read, so it cannot be told whether it is a Workbench`);
    if (ids.has(id)) return true;
    if (named) {
      throw new Error(`PID ${row.pid} is named like a Workbench exe but runs a file that is none of the configured ones, so it cannot be told what it is`);
    }
    return false;
  };
}

export async function workbenchRuns(config: LaneExes & Partial<Pick<Config, "workbenchPort">>): Promise<WorkbenchRun[]> {
  const own = ownExeOf(config);
  const rows = await wb.readImageRows(laneImage(config));
  return rows.map((r) => {
    const id = r.exe === undefined ? undefined : fileId(r.exe);
    const gproj = projectOfCmd(r.cmd);
    const record = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, r.pid));
    const startedHere = record?.created === r.created && record.port === config.workbenchPort;
    const isOwn = id === undefined || own.id === undefined ? undefined : id === own.id ? true : startedHere ? undefined : false;
    return { pid: r.pid, created: r.created, own: isOwn, ...(gproj ? { gproj } : {}), ...(r.cmd ? { cmd: r.cmd } : {}) };
  });
}

export function addonsDirsOfCmd(cmd: string): string[] | undefined {
  if (hasControl(cmd)) return undefined;
  const dirs: string[] = [];
  for (const value of flagValues(winArgs(cmd), "-addonsDir")) {
    if (!value || value.startsWith("-")) return undefined;
    for (const entry of value.split(",").map((d) => d.trim()).filter(Boolean)) {
      const dir = entry.replace(/[\\/]+$/, "");
      if (!isFullPath(dir) || dir.includes('"')) return undefined;
      dirs.push(dir);
    }
  }
  return dirs;
}

function loadedAddons(config: Pick<Config, "projectPath">, gproj: string, dirs: string[], pid: number): Map<string, string> {
  const inDirs = dirs.flatMap(subdirs).flatMap((root) => {
    const found = findGproj(root);
    if (!found) return [];
    try {
      return [{ root, gproj: found, guid: readInfo(found).guid }];
    } catch {
      return [{ root, gproj: found, guid: "" }];
    }
  });
  const loaded: { root: string; why: string }[] = [{ root: win32.dirname(gproj), why: `Workbench PID ${pid} has this addon open` }];
  let unresolved: string | undefined;
  const seen = new Set<string>();
  const queue = [gproj];
  for (const next of queue) {
    let info: ReturnType<typeof readInfo> | undefined;
    try {
      info = readInfo(next);
    } catch {
    }
    if (!info || info.warning) {
      unresolved ??= `${next} cannot be read`;
      continue;
    }
    for (const dep of info.deps) {
      if (dep === VANILLA_GUID || seen.has(dep)) continue;
      seen.add(dep);
      const found = inDirs.filter((a) => a.guid === dep);
      if (!found.length) unresolved ??= `dependency ${dep} is in none of its -addonsDir folders`;
      for (const a of found) {
        loaded.push({ root: a.root, why: `Workbench PID ${pid} loaded this addon as a dependency` });
        queue.push(a.gproj);
      }
    }
  }
  const out = new Map<string, string>();
  const add = (root: string, why: string) => {
    const s = statSync(root, { bigint: true, throwIfNoEntry: false });
    const id = s && `${s.dev}:${s.ino}`;
    if (id && !out.has(id)) out.set(id, `${why} (${root}).`);
  };
  for (const a of loaded) add(a.root, a.why);
  if (!dirs.length) {
    const why = `Workbench PID ${pid} was started without -addonsDir and may have loaded this from a default folder`;
    const beside = subdirs(win32.dirname(win32.dirname(gproj)));
    for (const root of [...beside, ...subdirs(config.projectPath)]) if (findGproj(root)) add(root, why);
    add(join(workbenchProfileDir(config as Config), "addons"), why);
  }
  if (unresolved) {
    const why = `The dependencies of Workbench PID ${pid} cannot all be resolved (${unresolved}), so no addon under its -addonsDir folders is written`;
    for (const root of [...dirs, ...inDirs.map((a) => a.root)]) add(root, why);
  }
  return out;
}

export function loadedConflict(config: Pick<Config, "projectPath">, runs: { pid: number; gproj?: string; cmd?: string }[], paths: string[]): string | undefined {
  const unknown = "so a write into its addon cannot be ruled out.";
  for (const r of runs) {
    const gproj = r.gproj;
    if (!gproj || !fileId(dirname(gproj))) return `The project of Workbench PID ${r.pid} cannot be read, ${unknown}`;
    const dirs = addonsDirsOfCmd(r.cmd ?? "");
    if (!dirs) return `The -addonsDir of Workbench PID ${r.pid} cannot be read, so a write into an addon it loaded cannot be ruled out.`;
    let loaded: Map<string, string>;
    try {
      loaded = loadedAddons(config, gproj, dirs, r.pid);
    } catch (e) {
      return `An addon of Workbench PID ${r.pid} cannot be identified (${(e as Error).message}), ${unknown}`;
    }
    for (const path of paths) {
      try {
        const real = realSpellingOf(path);
        for (let d = real; ; d = dirname(d)) {
          const s = statSync(d, { bigint: true, throwIfNoEntry: false });
          const why = s && loaded.get(`${s.dev}:${s.ino}`);
          if (why) return why;
          if (dirname(d) === d) break;
        }
        const s = statSync(real, { throwIfNoEntry: false });
        if (s?.isFile() && s.nlink > 1) return `${path} has a second hard link, which may lie in the addon of Workbench PID ${r.pid}.`;
      } catch {
        return `${path} cannot be read, ${unknown}`;
      }
    }
  }
  return undefined;
}

function liveAddonReason(config: LaneExes & Pick<Config, "projectPath">, paths: string[]): string | undefined {
  let rows: wb.ImageRow[];
  try {
    rows = wb.readImageRowsSync(laneImage(config));
  } catch (e) {
    return `The running Workbenches could not be read (${(e as Error).message.split("\n")[0]}), so a write into one's addon cannot be ruled out.`;
  }
  return loadedConflict(config, rows.map((r) => ({ pid: r.pid, gproj: projectOfCmd(r.cmd), cmd: r.cmd })), paths);
}
setLiveAddonCheck(liveAddonReason);

export interface LanePin {
  readonly pid: number;
  readonly created: number;
  readonly ownerPid: number;
  readonly ownerStartedAt: number;
  readonly ownerCreated: number;
  readonly port: number;
  readonly lane?: string;
  readonly profile: string | undefined;
}
const pins = new WeakSet<LanePin>();
const peers = new WeakMap<object, LanePin>();

export async function lanePin(config: LaneConfig) {
  const o = await observe(config);
  const r = decide(o);
  const pid = Array.isArray(o.listeners) && o.listeners.length === 1 ? o.listeners[0] : undefined;
  const created = pid === undefined ? undefined : createdOf(o.proc, pid);
  const written = o.record?.of ?? o.written;
  const observation = {
    pid, created,
    noListener: r.answer === "none" && r.noneReason === "no-listener",
    foreignOwner: created !== undefined && written?.kind === "workbench" && written.pid === pid && written.created === created &&
      written.port === o.port && Number.isSafeInteger(written.ownerPid) && written.ownerPid > 0 && Number.isFinite(written.ownerCreated) &&
      (written.ownerPid !== process.pid || written.ownerCreated !== ownCreated()),
  };
  const no = (why: string) => ({ observation, pin: undefined, refusal: `this lane's Workbench is ${why}` });
  if (r.answer !== "owned") return no(answerText(r));
  const record = o.record?.of;
  const { ownerPid, ownerStartedAt, ownerCreated } = record ?? {};
  if (![ownerPid, ownerStartedAt, ownerCreated].every((n) => Number.isFinite(n))) return no("owned, but its launch record names no complete owner");
  const pin: LanePin = Object.freeze({
    pid: r.pid, created: r.created, ownerPid: ownerPid!, ownerStartedAt: ownerStartedAt!, ownerCreated: ownerCreated!, port: o.port, lane: config.lane, profile: config.profile,
  });
  pins.add(pin);
  return { observation, pin, refusal: undefined };
}

function pinRecordRefusal(pin: LanePin): string | undefined {
  const r = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pin.pid));
  if (!r || r.kind !== "workbench") return "the launch record could not be read";
  const same = (["pid", "created", "ownerPid", "ownerStartedAt", "ownerCreated", "port", "lane", "profile"] as const).every((k) => r[k] === pin[k]);
  return same ? undefined : "the launch record is not the one this call was pinned to";
}

export function laneBoundPeer(pin: LanePin): BoundPeer {
  if (!pins.has(pin)) throw new Error("Refused: not a pin of the lane route. Nothing was sent.");
  const peer: BoundPeer = Object.freeze({ pid: pin.pid, created: pin.created, refuse: () => pinRecordRefusal(pin) });
  peers.set(peer, pin);
  return peer;
}

export const pinOfPeer = (peer: object): LanePin | undefined => peers.get(peer);
setLanePeerCheck((peer, profile, lane) => {
  const pin = peers.get(peer);
  return !!pin && pin.profile === profile && pin.lane === lane;
});

export async function closeCandidates(config: LaneExes, port: number, pids: number[]): Promise<Map<number, number>> {
  const own = ownExeOf(config).id;
  if (own === undefined) return new Map();
  const recorded = pids.filter((pid) => {
    const r = readInstance(pidInstanceFile(WORKBENCH_INSTANCES, pid));
    return r?.port === port && !laneMismatch(config, r) && idOfFile(r.exe) === own;
  });
  if (!recorded.length) return new Map();
  const rows = await wb.readImageRows((r) => recorded.includes(r.pid), recorded);
  return new Map(rows.filter((r) => r.exe !== undefined && fileId(r.exe) === own).map((r) => [r.pid, r.created]));
}

export const holdRun = (run: { pid: number; created: number }): ReturnType<typeof wb.boundRun> => wb.boundRun(run);

export const endExactProcess = (run: { pid: number; created: number; exe: string }, timeoutMs: number, refuse?: () => string | undefined): Promise<string | undefined> =>
  wb.endProcess(run, timeoutMs, refuse);

export const closeSocket = wb.closeSocket;
export const holdCloseRun = (run: { pid: number; created: number }) => wb.holdCloseRun(run);
export type { RunHolder, RunState, KillReport, HeldRun } from "./workbench-proc.js";

export type { BoundRun, SpawnReport, StartHolder, StartRequest } from "./workbench-proc.js";

export const holdStart = (o: Parameters<typeof wb.startHolder>[0] = {}): ReturnType<typeof wb.startHolder> => wb.startHolder(o);
