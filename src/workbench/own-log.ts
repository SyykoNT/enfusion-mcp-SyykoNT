import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { basename, dirname, join, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkLogEntries, plainLogTree, type Config } from "../config.js";
import { authorizingRecord, createdOf, INSTANCE_FILE, linkOnPath, pidInstanceFile, readInstance, WORKBENCH_INSTANCES, workbenchOwnership, type Instance } from "../utils/instances.js";
import { processInfoAsync } from "../utils/process.js";
import { workbenchImages } from "../utils/workbench-image.js";
import { laneMismatch } from "../utils/lane-acting.js";
import { recordedLogs, stamp } from "../watchdog/wb-watch.js";
import { LOCAL_HOSTS } from "../watchdog/auto-attach.js";
import { workbenchProfileDir } from "./cli.js";
import type { WorkbenchClient } from "./client.js";

export interface Chosen {
  folder: string;
  why: string;
  bestEffort?: true;
  withheld?: number;
  pid: number;
  created: number;
  gproj?: string;
  valid(): boolean;
}
export interface Undecided { undecided: string; candidates: string[]; pending?: boolean | "starting" }
type Choice = Chosen | Undecided;
export type ResolveWorkbench = (count?: number) => Promise<Choice[]>;
export const noClient: ResolveWorkbench = async () => [{ undecided: "no session client", candidates: [] }];
export const profileLogPathRefusal = "Explicit log paths and Workbench sessions are not available under a profile. Select the current Workbench run by source, or use stdio for an explicit log.";
export const sharedWarning = "shared log root: a Workbench started in the same second and already ended cannot be ruled out; lines may also be missing; a lane logs folder gives a proven log";
const countOthers = (n: number) => n ? `; ${n} other Workbench process${n === 1 ? "" : "es"} not shown` : "";
export function logLine(c: Choice): string {
  if ("undecided" in c) return `Workbench log not decided: ${c.undecided}. Candidates: ${c.candidates.join(", ") || "none"}`;
  const line = c.bestEffort ? `Workbench log: ${c.folder} (start-time match, ${sharedWarning})${c.why === "start-time match" ? "" : `\n${c.why}`}` : `Workbench log: ${c.folder} (${c.why})`;
  return line + countOthers(c.withheld ?? 0);
}

type Start = { pid: number; created: number };
type Client = Pick<WorkbenchClient, "port" | "ownership"> & { reloadProbe: Pick<WorkbenchClient["reloadProbe"], "proc" | "processes"> };
const near = (a: number, b: number) => Math.abs(a - b) <= 3000;
export function folderTime(folder: string) {
  const m = /^logs_(\d{4}-\d\d-\d\d)_(\d\d)-(\d\d)-(\d\d)$/.exec(basename(folder));
  if (!m) return NaN;
  const ms = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}`);
  return `logs_${stamp(ms)}` === basename(folder) ? ms : NaN;
}

function entries(root: string) {
  try { return readdirSync(root, { withFileTypes: true }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
}
function absent(file: string) {
  try { lstatSync(file); return false; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return true; throw e; }
}

export async function ownWorkbenchLog(client: Client | undefined, config: Config, count = 1, deps = { recordedLogs, plainLogTree }): Promise<Choice[]> {
  const profiled = config.profile !== undefined;
  let folders: string[] = [];
  const no = (undecided: string, pending: Undecided["pending"] = false): Undecided => ({ undecided, candidates: profiled ? [] : folders.slice(0, 10), pending });
  try {
    if (!client || !LOCAL_HOSTS.includes(config.workbenchHost?.toLowerCase())) return [no("no local Workbench client")];
    const auth = { ...client.ownership(), profile: config.profile, strictRecord: true, lane: config.lane };
    const root = auth.root ?? WORKBENCH_INSTANCES;
    const describeStarts = (why: string, starts: { pid: number; created: number | undefined }[], undated = 0) => {
      if (!profiled) return `${why}: PIDs ${starts.map(s => s.pid).join(", ")}`;
      const own = starts.filter(s => {
        try {
          const file = lstatSync(pidInstanceFile(root, s.pid), { throwIfNoEntry: false });
          return file?.isFile() && file.nlink === 1 && !linkOnPath(root) && authorizingRecord(s, auth).record;
        } catch { return false; }
      });
      return `${why}${own.length ? `: PIDs ${own.map(s => s.pid).join(", ")}` : ""}${countOthers(starts.length - own.length + undated)}`;
    };
    const shared = join(workbenchProfileDir(config), "logs");
    const state = await workbenchOwnership(client.port, auth);
    const logs = config.laneLogs;
    const list = (dir: string) => entries(dir).filter(e => !e.isFile() && /^logs_\d/.test(e.name)).map(e => join(dir, e.name)).sort().reverse();
    if (!profiled) folders = list(logs?.root ?? shared);
    const records: Instance[] = [];
    const undated: { name: string; mtime: number }[] = [];
    const loadRecords = () => {
      for (const e of entries(root)) {
        if (!e.name.endsWith(`.${INSTANCE_FILE}`)) continue;
        const f = join(root, e.name), s = lstatSync(f);
        if (!s.isFile() || s.nlink !== 1 || linkOnPath(root)) throw new Error("unreadable launch record");
        const r = readInstance(f);
        if (typeof r?.kind === "string" && r.kind !== "workbench") continue;
        if (r?.kind === "workbench" && Number.isSafeInteger(r.pid) && e.name === `${r.pid}.${INSTANCE_FILE}` && Number.isFinite(r.created)) records.push(r);
        else undated.push({ name: e.name, mtime: s.mtimeMs });
      }
    };
    let loaded = false;
    const history = () => { if (!loaded) { loadRecords(); loaded = true; } return records; };
    const sharedStat = () => statSync(shared, { bigint: true, throwIfNoEntry: false });
    let sharedId: BigIntStats | null | undefined;
    const choose = async (target: Start, r?: Instance, finished = false): Promise<Choice> => {
      const file = pidInstanceFile(root, target.pid);
      const current = () => {
        const s = lstatSync(file, { throwIfNoEntry: false });
        return r ? !!s?.isFile() && s.nlink === 1 && !linkOnPath(root) && isDeepStrictEqual(r, readInstance(file)) : absent(file);
      };
      if (!current()) return no(`the launch record changed${profiled ? countOthers(1) : ""}`);
      if (r && logs) {
        const get = () => deps.recordedLogs(logs, { ...target, exe: config.workbenchLaneExe, port: client.port, lane: config.lane, ownerProfile: auth.profile, owner: auth.owner }, root);
        const folder = get();
        if (!folder) {
          if (!finished && config.workbenchLaneExe && r.startedAt <= target.created + 1000 && current() &&
              r.logsDir === join(logs.root, `logs_${stamp(r.startedAt)}`) && /^[a-f0-9]{32}$/.test(r.runNonce ?? "") && !lstatSync(join(r.logsDir, "console.log"), { throwIfNoEntry: false })) {
            const exe = statSync(config.workbenchLaneExe, { bigint: true }), saved = statSync(r.exe, { bigint: true });
            const id = lstatSync(logs.root, { bigint: true }), marker = join(logs.root, ".emcp-lane"), m = lstatSync(marker);
            const dir = lstatSync(r.logsDir, { throwIfNoEntry: false });
            deps.plainLogTree(dir ? r.logsDir : logs.root, marker);
            if (dir) checkLogEntries(r.logsDir);
            if (exe.dev === saved.dev && exe.ino === saved.ino && `${id.dev}:${id.ino}` === logs.id && m.isFile() && m.nlink === 1 && m.size <= 32 &&
                readFileSync(marker, "utf8").replace(/\r?\n$/, "") === `${config.lane} logsDir`) return no("the owned run has no log yet", true);
          }
          return no("log evidence unavailable for the owned run");
        }
        return { folder, pid: target.pid, created: target.created, gproj: r.gproj, why: finished ? "finished run (launch record)" : "launch record", valid: () => current() && get() === folder };
      }
      if (sharedId === undefined) sharedId = sharedStat() ?? null;
      folders = list(shared);
      const matches = folders.filter(f => near(folderTime(f), target.created));
      folders = [...matches, ...folders.filter(f => !matches.includes(f))];
      const live = await client.reloadProbe.processes();
      const starts = new Map<string, Start>();
      for (const s of [...live, ...history()]) starts.set(`${s.pid}:${s.created}`, { pid: s.pid, created: s.created! });
      const peers = [...starts.values()].filter(s => matches.some(f => near(folderTime(f), s.created)) || near(s.created, target.created));
      if (matches.length !== 1) return no(profiled
        ? describeStarts(`found ${matches.length} matching folders`, peers)
        : `found ${matches.length} matching folders; PIDs ${peers.map(p => p.pid).join(", ")}`, !finished && !matches.length);
      const folder = matches[0];
      const competing = undated.filter(r => r.mtime >= folderTime(folder) - 3000);
      const close = [...starts.values()].filter(s => near(folderTime(folder), s.created));
      if (competing.length) return no(profiled
        ? describeStarts("possible competing starts in undated launch records", close, competing.filter(r => !close.some(s => r.name === `${s.pid}.${INSTANCE_FILE}`)).length)
        : `possible competing starts in undated launch records: ${competing.map(r => r.name).join(", ")}`);
      if (close.length !== 1 || close[0].pid !== target.pid || close[0].created !== target.created) return no(describeStarts("ambiguous start times", close));
      const sameSharedRoot = () => {
        const s = sharedStat();
        return !!sharedId && !!s?.isDirectory() && s.dev === sharedId.dev && s.ino === sharedId.ino;
      };
      const checkedFolder = () => {
        const s = lstatSync(folder, { bigint: true });
        if (!s.isDirectory()) return;
        deps.plainLogTree(join(realpathSync.native(shared), basename(folder)));
        return s;
      };
      if (!sameSharedRoot()) return no("the shared log root was replaced");
      const id = checkedFolder();
      if (!id) return no("linked log folder");
      const valid = () => {
        if (!current() || !sameSharedRoot()) return false;
        const s = checkedFolder();
        return !!s && s.dev === id.dev && s.ino === id.ino && s.birthtimeNs === id.birthtimeNs;
      };
      return { folder, pid: target.pid, created: target.created, gproj: r?.gproj, bestEffort: true, why: finished ? "finished run, start-time match" : r ? "start-time match" : "no launch record; matched this listener's start time, start-time match", valid };
    };

    const chosen: Choice[] = [];
    if (state.state !== "none") {
      if (profiled && state.state === "foreign") {
        if (state.pids) {
          const starts = await Promise.all(state.pids.map(async pid => ({
            pid, created: createdOf(await (auth.proc ?? processInfoAsync)(pid).catch(() => undefined), pid),
          })));
          return [no(describeStarts("ambiguous Workbench listeners", starts))];
        }
        return [no(state.pid === undefined ? "the Workbench listener could not be verified" : `the listener is not an owned Workbench${countOthers(1)}`)];
      }
      const proc = state.proc;
      if (!proc || !Number.isFinite(proc.created)) return [no(state.why)];
      const image = proc.exe ? workbenchImages(config).some(n => n.toLowerCase() === win32.basename(proc.exe!).toLowerCase())
        : (await client.reloadProbe.processes()).some(s => s.pid === proc.pid && s.created === proc.created);
      if (!image) return [no("not a verified Workbench image")];
      if (state.state === "owned") {
        const a = authorizingRecord(proc, auth);
        if (!a.record || !isDeepStrictEqual(a.record, state.record)) return [no(profiled ? `the launch record could not be verified${countOthers(1)}` : a.why ?? "the launch record changed")];
        if (!workbenchImages(config).some(n => n.toLowerCase() === win32.basename(a.record!.exe).toLowerCase())) return [no("not a Workbench launch record")];
        chosen.push(await choose(proc, a.record));
      } else {
        if (auth.profile !== undefined || !state.why.startsWith("no launch record")) return [no(state.why)];
        const file = pidInstanceFile(root, proc.pid);
        if (!absent(file)) return [no("an unreadable or malformed launch record exists")];
        const check = await workbenchOwnership(client.port, auth);
        if (check.state !== "foreign" || check.pid !== proc.pid || check.proc?.created !== proc.created || !absent(file)) return [no("the listener or launch record changed")];
        chosen.push(await choose(proc));
      }
      if (count === 1 || "undecided" in chosen[0]) return chosen;
    }
    const before = chosen.length && "created" in chosen[0] ? chosen[0].created : Infinity;
    const withheld = profiled ? history().filter(r => r.created! < before && r.port === client.port && !laneMismatch(config, r) && r.profile !== auth.profile).length : 0;
    if (withheld && chosen.length && "created" in chosen[0]) chosen[0].withheld = withheld;
    for (const r of history().filter(r => r.created! < before && r.port === client.port && r.profile === auth.profile).sort((a,b) => b.created! - a.created!)) {
      if (laneMismatch(config, r)) continue;
      const run = { pid: r.pid, created: r.created! };
      const a = authorizingRecord(run, auth);
      if (!a.record || !isDeepStrictEqual(a.record, r)) return chosen.length ? chosen : [no(profiled ? `the launch record could not be verified${countOthers(1)}` : a.why ?? "the launch record changed")];
      if (!workbenchImages(config).some(n => n.toLowerCase() === win32.basename(r.exe).toLowerCase())) return chosen.length ? chosen : [no("not a Workbench launch record")];
      const p = await client.reloadProbe.proc(r.pid);
      if (p.state === "error") return chosen.length ? chosen : [no("the recorded process could not be read")];
      if (p.state === "alive" && p.created === run.created) return chosen.length ? chosen : [no("a Workbench of this lane is starting", "starting")];
      const c = await choose(run, r, true);
      if ("undecided" in c && chosen.length) continue;
      if (withheld && !chosen.length && "created" in c) c.withheld = withheld;
      chosen.push(c);
      if ("undecided" in c || chosen.length === count) break;
    }
    return chosen.length ? chosen : [no(`no recorded Workbench run${countOthers(withheld)}`, true)];
  } catch (e) { return [no(profiled ? "Workbench log evidence could not be read" : (e as Error).message)]; }
}

export interface LogPin {
  file: string;
  bornMs?: number;
  open(): number;
}

export function pinLog(folder: string, name: "error" | "console" | "script", valid: () => boolean): LogPin | undefined {
  return pinLogFile(join(folder, `${name}.log`), valid);
}

export function pinLogFile(file: string, valid: () => boolean): LogPin | undefined {
  const refused = () => new Error(`Workbench log not decided: the log file was replaced or is unsafe. Candidates: ${dirname(file)}`);
  if (!file.toLowerCase().endsWith(".log")) throw refused();
  if (!valid()) throw refused();
  const entry = () => lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const pin = entry();
  if (!pin) return;
  if (!pin.isFile() || pin.nlink !== 1n) throw refused();
  const same = (st?: BigIntStats) => st?.isFile() && st.nlink === 1n && st.dev === pin.dev && st.ino === pin.ino && st.birthtimeNs === pin.birthtimeNs;
  return { file, bornMs: Number(pin.birthtimeNs) / 1e6, open() {
    if (!valid() || !same(entry())) throw refused();
    let fd: number;
    try { fd = openSync(file, "r"); } catch { throw refused(); }
    try {
      if (!same(fstatSync(fd, { bigint: true }))) throw refused();
      return fd;
    } catch (e) {
      closeSync(fd);
      throw e;
    }
  } };
}
