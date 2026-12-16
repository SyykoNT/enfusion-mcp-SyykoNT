import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import type { Config } from "../config.js";
import { findWorkbenchExe, myGamesDir } from "./game-paths.js";
import { INSTANCE_FILE, OWNER, createdOf, linkOnPath, pidInstanceFile, readInstance, recordFailure, recordOrReport, scan, signalPlanned, writeJsonReplacing, type Entry, type Instance } from "./instances.js";
import { gameImageRows, isHeld, limitProcess, processInfo, spawnDetached, type ProcInfo, type SpawnIdentity } from "./process.js";

const CLIENTS = ["ArmaReforgerSteam.exe", "ArmaReforgerSteamDiag.exe"];
const SERVERS = ["ArmaReforgerServer.exe", "ArmaReforgerServerDiag.exe"];
const GAMES = [...CLIENTS, ...SERVERS];
const CRASH = ["CrashReporter.exe"];
const validPid = (pid: number) => Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffff_ffff;
const win = process.platform === "win32";
const canonical = (p: string) => win ? p.toLowerCase() : p;
const equal = (a: string, b: string) => canonical(a) === canonical(b);
const named = (exe: string, names: string[]) => /^[\x20-\x7e]+$/.test(win32.basename(exe)) && names.some((n) => n.toLowerCase() === win32.basename(exe).toLowerCase());

function resolvedFile(path: string): { path: string; id: string } | undefined {
  try {
    const real = realpathSync.native(path);
    const st = statSync(real, { bigint: true });
    return st.isFile() ? { path: real, id: `${st.dev}:${st.ino}` } : undefined;
  } catch {
    return undefined;
  }
}

function workbenchFiles(config: Config) {
  const stock = config.workbenchPath && findWorkbenchExe(config.workbenchPath);
  if (!stock || (config.lane && config.lane !== "W1" && !config.workbenchLaneExe)) return undefined;
  const paths = [stock, config.workbenchLaneExe, ...(config.workbenchLaneExes ?? [])].filter((p): p is string => p !== undefined);
  const files = paths.map(resolvedFile);
  if (files.some((f) => !f)) return undefined;
  return { paths, ids: new Set(files.map((f) => f!.id)) };
}

export async function gameRows(config: Config, kind: "client" | "server" | "crash", read = gameImageRows): Promise<{ rows: ProcInfo[]; unknown: ProcInfo[] }> {
  const exclusions = workbenchFiles(config);
  if (!exclusions) return { rows: [], unknown: [] };
  const names = kind === "client" ? CLIENTS : kind === "server" ? SERVERS : CRASH;
  const rows: ProcInfo[] = [];
  const unknown: ProcInfo[] = [];
  for (const p of await read(names)) {
    if (!validPid(p.pid)) throw new Error("the game process list has an invalid PID");
    if (p.exe && !named(p.exe, names)) continue;
    const image = p.exe && resolvedFile(p.exe);
    if (!image) {
      if (kind !== "crash") unknown.push(p);
      continue;
    }
    if (exclusions.ids.has(image.id) || exclusions.paths.some((exe) => named(p.exe!, [win32.basename(exe)]))) continue;
    if (!named(image.path, names)) continue;
    if (kind === "crash" && !validPid(p.ppid)) continue;
    if (createdOf(p, p.pid) === undefined) unknown.push(p);
    else rows.push(p);
  }
  if (kind !== "crash" || !rows.length) return { rows, unknown };
  const parents = [...(await gameRows(config, "client", read)).rows, ...(await gameRows(config, "server", read)).rows];
  return { rows: rows.filter((r) => parents.some((p) => p.pid === r.ppid && p.created <= r.created)), unknown };
}

export const gameReadRefusal = (config: Config): string | undefined =>
  workbenchFiles(config) ? undefined : "Game processes cannot be distinguished from Workbench: a configured Workbench executable or the stock executable is missing.";

function destination(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync.native(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || dirname(abs) === abs) throw e;
    return join(destination(dirname(abs)), basename(abs));
  }
}

function overlap(a: string, b: string): boolean {
  const x = canonical(destination(a));
  const y = canonical(destination(b));
  const xf = resolvedFile(x);
  if (xf && xf.id === resolvedFile(y)?.id) return true;
  const under = (from: string, to: string) => {
    const rel = relative(from, to);
    return rel !== ".." && !rel.startsWith(`..${win ? "\\" : "/"}`) && !isAbsolute(rel);
  };
  return under(x, y) || under(y, x);
}

export const flag = (cmd: string, name: string) => {
  const m = cmd.match(new RegExp(`(?:^|\\s)${name}(?:\\s+|=)(?:"([^"]*)"|(\\S+))`, "i"));
  return m?.[1] ?? m?.[2];
};
const addressPort = (arg?: string) => Number(arg?.match(/(?:^|:)(\d+)$/)?.[1]);

async function listening(port: number): Promise<number | undefined> {
  const out = await new Promise<string>((done, fail) =>
    execFile("netstat", ["-ano"], { windowsHide: true, timeout: 10_000 }, (e, stdout) => e ? fail(e) : done(stdout))
  );
  for (const line of out.split(/\r?\n/)) {
    const [protocol, local, remote, stateOrPid, tcpPid] = line.trim().split(/\s+/);
    if (addressPort(local) !== port) continue;
    if (protocol === "UDP" && validPid(Number(stateOrPid))) return Number(stateOrPid);
    if (protocol === "TCP" && addressPort(remote) === 0 && validPid(Number(tcpPid))) return Number(tcpPid);
  }
}

export interface GameDestinations { paths: string[]; port?: number }

export async function gameCollision(
  config: Config,
  target: GameDestinations,
  read = gameImageRows,
  listener = listening,
): Promise<string | undefined> {
  if (!win) return undefined;
  const exclusions = workbenchFiles(config);
  for (const p of await read(GAMES)) {
    if (p.exe && !named(p.exe, GAMES)) continue;
    if (!validPid(p.pid) || !p.cmd) return "a running game or server command line could not be read";
    const image = p.exe && resolvedFile(p.exe);
    if (image && exclusions?.ids.has(image.id)) continue;
    const profile = flag(p.cmd, "-profile");
    const configFile = flag(p.cmd, "-config") ?? flag(p.cmd, "-cfg");
    const record = profile ? join(profile, INSTANCE_FILE) : undefined;
    const byProfile = record ? readInstance(record) : undefined;
    const byPid = readInstance(pidInstanceFile(config.clientProfilesRoot, p.pid));
    const inst = [byProfile, byPid].find((i) => i && i.pid === p.pid &&
      (i.created === undefined ? Number.isFinite(p.created) && Math.abs(i.startedAt - p.created) <= 10_000 : i.created === p.created));
    const gameProfile = !profile && (!p.exe || named(p.exe, CLIENTS)) ? join(myGamesDir(), "ArmaReforger") : undefined;
    for (const dest of [profile, gameProfile, configFile, inst?.profileDir, record, byPid?.pid === p.pid ? pidInstanceFile(config.clientProfilesRoot, p.pid) : undefined]) {
      if (!dest) continue;
      if (!isAbsolute(dest) || target.paths.some((t) => overlap(dest, t))) return `${dest} is already in use by PID ${p.pid}, or cannot be ruled out`;
    }
    if (target.port === undefined) continue;
    let port = inst?.kind === "server" ? inst.port : undefined;
    if (configFile) {
      try {
        port ??= (JSON.parse(readFileSync(configFile, "utf-8")) as { bindPort?: number }).bindPort ?? 2001;
      } catch {
        return `the game port of server PID ${p.pid} could not be read`;
      }
    }
    if (target.port === port || target.port === addressPort(flag(p.cmd, "-addr")) || target.port === addressPort(flag(p.cmd, "-bindPort"))) {
      return `game port ${target.port} is already in use by PID ${p.pid}`;
    }
  }
  if (target.port !== undefined) {
    const pid = await listener(target.port);
    if (pid !== undefined) return `game port ${target.port} is already in use by PID ${pid}`;
  }
}

export const START_UNKNOWN = "Start outcome unknown: a process may be running. No retry or launch record was written.";
export const START_BUSY = "Game start lock is busy after 30 s. Nothing was written or started.";

export interface StartHolder {
  alive(): boolean;
  close(): void;
  spawn(request: { exe: string; args: string[]; cwd: string; hide?: boolean }): Promise<
    { kind: "spawned"; pid: number; created?: number } | { kind: "failed"; why: string }>;
}

export async function takeGameStart(port = 45963): Promise<StartHolder | "busy"> {
  const listener = createServer((socket) => socket.destroy());
  const deadline = performance.now() + 30_000;
  for (;;) {
    const held = await new Promise<boolean>((resolve, reject) => {
      const error = (e: NodeJS.ErrnoException) => {
        listener.off("listening", ready);
        if (e.code === "EADDRINUSE" || e.code === "EACCES") resolve(false);
        else reject(e);
      };
      const ready = () => { listener.off("error", error); resolve(true); };
      listener.once("error", error).once("listening", ready).listen({ host: "127.0.0.1", port, exclusive: true });
    });
    if (held) break;
    const left = deadline - performance.now();
    if (left <= 0) return "busy";
    await new Promise(done => setTimeout(done, Math.min(left, 100)));
  }
  return {
    alive: () => listener.listening,
    close: () => { if (listener.listening) listener.close(); },
    async spawn({ exe, args, cwd, hide }) {
      if (!listener.listening) return { kind: "failed", why: "the start lock was released" };
      const id: SpawnIdentity = {};
      try {
        const pid = spawnDetached(exe, args, cwd, undefined, id, hide);
        return { kind: "spawned", pid, created: id.created };
      } catch (e) { return { kind: "failed", why: (e as Error).message }; }
    },
  };
}

export async function publishStartJson(lock: StartHolder, file: string, value: unknown, what: string): Promise<void> {
  if (!lock.alive()) throw new Error(START_UNKNOWN);
  await writeJsonReplacing(file, value, { what });
}

export async function publishGameStart(lock: StartHolder, file: string, record: Instance, created = record.created): Promise<string | undefined> {
  if (!lock.alive()) throw new Error(START_UNKNOWN);
  let link: string | undefined;
  try {
    link = linkOnPath(file);
  } catch (e) {
    return recordFailure(record, created, e);
  }
  const previous = link ? undefined : readInstance(file);
  if (previous && validPid(previous.pid) && (previous.pid !== record.pid || previous.created !== record.created)) {
    const live = processInfo(previous.pid);
    const profile = live && flag(live.cmd, "-profile");
    if (live && (previous.created === undefined
      ? previous.pid !== record.pid && !!profile && Number.isFinite(previous.startedAt) && Math.abs(previous.startedAt - live.created) <= 10_000 &&
        (previous.profileDir === undefined || overlap(previous.profileDir, profile))
      : previous.created === live.created)) {
      return `${file} belongs to another running process (PID ${previous.pid}).`;
    }
  }
  if (!lock.alive()) throw new Error(START_UNKNOWN);
  return recordOrReport(file, record, created);
}

export function spawnResult(result: Awaited<ReturnType<StartHolder["spawn"]>>): { pid: number; created?: number } {
  if (result.kind === "failed") throw new Error(`Nothing was started: ${result.why}`);
  return result;
}

export function exactEntry(entry: Entry, config: Config): boolean {
  const { inst, proc } = entry;
  if (!proc.exe || !inst || typeof inst.exe !== "string") return false;
  const image = resolvedFile(proc.exe);
  const original = resolvedFile(inst.exe);
  const exclusions = workbenchFiles(config);
  return !!inst && !!entry.file && inst.netApiPort === config.workbenchPort && Number.isSafeInteger(inst.created) &&
    (inst.created as number) > 0 && inst.created === proc.created && validPid(proc.pid) && inst.pid === proc.pid &&
    !!image && !!original && image.id === original.id && equal(image.path, original.path) &&
    named(proc.exe, inst.kind === "client" ? CLIENTS : SERVERS) &&
    !!exclusions && !exclusions.ids.has(image.id);
}

export function exactEntries(entries: Entry[], config: Config): Entry[] {
  return entries.map((e) => exactEntry(e, config) ? e : { ...e, cls: "foreign" });
}

const sameRecord = (a: Instance, b?: Instance) =>
  !!b && a.pid === b.pid && a.created === b.created && a.startedAt === b.startedAt && a.ownerPid === b.ownerPid &&
  a.ownerStartedAt === b.ownerStartedAt && a.netApiPort === b.netApiPort && a.kind === b.kind && a.exe === b.exe;

export function gameEntryStillMatches(entry: Entry, config: Config): boolean {
  const { inst, file, proc } = entry;
  if (!file || !inst || linkOnPath(file) || !sameRecord(inst, readInstance(file))) return false;
  const fresh = processInfo(proc.pid);
  return !!fresh && exactEntry({ ...entry, proc: fresh }, config);
}

export async function limitGameEntry(record: Instance, file: string, config: Config, mask: number): Promise<boolean> {
  const proc = processInfo(record.pid);
  const entry = proc && { proc, inst: record, file, cls: "own" as const };
  if (!entry || !exactEntry(entry, config)) return false;
  return isHeld(proc.pid, proc.created) && gameEntryStillMatches(entry, config) && limitProcess(proc.pid, mask);
}

export async function stopGameEntry(entry: Entry, config: Config, force: boolean, graceMs: number): Promise<string> {
  const { pid, created } = entry.proc;
  const finish = (force: boolean) => gameEntryStillMatches(entry, config) && signalPlanned(entry, force) === "sent";
  if (!isHeld(pid, created) || !gameEntryStillMatches(entry, config)) return leftIdentity(pid, created);
  const wait = async (ms: number) => {
    for (const until = Date.now() + ms; isHeld(pid, created) && Date.now() < until;) {
      await new Promise(done => setTimeout(done, Math.min(500, until - Date.now())));
    }
    return !isHeld(pid, created);
  };
  if (!force) {
    const asked = finish(false);
    if (await wait(Math.abs(graceMs))) return asked ? "closed on request" : "exited";
    if (graceMs < 0) return asked ? "close requested; exit not confirmed" : "close request not sent";
  }
  if (!finish(true)) return leftIdentity(pid, created);
  return await wait(10_000) ? "ended" : "still running";
}

export const wasEnded = (result: string) => result === "closed on request" || result === "ended";

export function leftIdentity(pid: number, created?: number): string {
  const current = createdOf(processInfo(pid), pid);
  if (current !== undefined && created !== undefined && current !== created) return "PID now belongs to another process and was left alone";
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return "exited";
  }
  return "creation time or launch record could not be confirmed; left alone";
}

export function unseenGameRecords(files: string[], entries: Entry[], config: Config, kind?: Instance["kind"], name?: string): string[] {
  const seen = new Set(entries.map((e) => e.proc.pid));
  return files.flatMap((file) => {
    if (linkOnPath(file)) return [];
    const inst = readInstance(file);
    if (!inst || !validPid(inst.pid) || seen.has(inst.pid) || inst.netApiPort !== config.workbenchPort ||
      inst.ownerPid !== OWNER.pid || inst.ownerStartedAt !== OWNER.startedAt || (kind && inst.kind !== kind) || (name && inst.name !== name)) return [];
    const result = leftIdentity(inst.pid, inst.created);
    seen.add(inst.pid);
    return result === "exited" ? [] : [`PID ${inst.pid}: ${result}`];
  });
}

export function ownGameEntries(rows: ProcInfo[], config: Config, kind: "client" | "server", clientRoot?: string): Entry[] {
  return exactEntries(scan(rows, { kind, clientRoot }), config);
}
