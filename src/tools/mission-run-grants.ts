import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { lstat, realpath, stat } from "node:fs/promises";
import { freemem } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { Config } from "../config.js";
import { beBefore } from "../utils/battleye.js";
import { exactEntry, gameReadRefusal, gameRows, ownGameEntries, START_BUSY, type StartHolder } from "../utils/generic-proc.js";
import { attributesOf, hold } from "../utils/held-files.js";
import { argValue, gameImageRows, processVerdict, readProcessIdentity, validCreation, type ProcessIdentity } from "../utils/process.js";
import { checkGrants, parseLockStatus, type CheckedArgs, type LockStatus } from "./mission-run-plan.js";
import { laneStartBusy, MIN_FREE_GB_CLIENT } from "./mission-server.js";

type Settings = Pick<Config, "lockScript" | "lockSession">;
type GrantSlot = Exclude<ReturnType<typeof checkGrants>, string>[number];
type Status = { statusText: string; status: LockStatus; script: string };
export type VerifiedPin = ProcessIdentity & { grant: GrantSlot };

function powershell(args: string[], remainingMs: number): Promise<string> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) return Promise.reject(new Error("SystemRoot is not set to an absolute path"));
  const timeout = Math.min(2_147_483_647, Math.floor(remainingMs));
  if (!Number.isFinite(timeout) || timeout < 1) return Promise.reject(new Error("run deadline reached"));
  return new Promise((done, fail) => {
    execFile(join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", ...args], { windowsHide: true, timeout },
      (error, out, stderr) => error || stderr.trim() ? fail(error ?? new Error("PowerShell wrote to stderr")) : done(out));
  });
}

export async function runStatus(config: Settings, remainingMs: number): Promise<Status | string> {
  const { lockScript, lockSession } = config;
  if (!lockScript) return "ENFUSION_LOCK_SCRIPT is not set";
  if (!lockSession?.trim()) return "ENFUSION_LOCK_SESSION is not set";
  if (!Number.isFinite(remainingMs) || remainingMs < 1) return "run deadline reached";
  if (!isAbsolute(lockScript) || extname(lockScript).toLowerCase() !== ".ps1") {
    return "ENFUSION_LOCK_SCRIPT must be an absolute .ps1 path";
  }
  const started = performance.now();
  const refused = "ENFUSION_LOCK_SCRIPT must name a readable regular file without reparse points";
  const path = resolve(lockScript);
  let folder: Awaited<ReturnType<typeof hold>>;
  try {
    if (!(await lstat(path)).isFile()) return refused;
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      if (!(await lstat(dir)).isDirectory()) return refused;
      if (dirname(dir) === dir) break;
    }
    folder = await hold(dirname(path));
    if (!folder) return refused;
    await folder.guard(basename(path));
    const attrs = await attributesOf(path);
    if (attrs === undefined || !Number.isInteger(attrs) || (attrs & 0x400)) return refused;
    const script = await realpath(path);
    let statusText: string;
    try {
      statusText = await powershell(["-ExecutionPolicy", "Bypass", "-File", script, "status"], remainingMs - (performance.now() - started));
    } catch {
      return "lock status failed, timed out or wrote to stderr";
    }
    if (performance.now() - started >= remainingMs) return "run deadline reached";
    const warning = statusText.split(/\r?\n/).find((line) => line.startsWith("WARNING:"));
    if (warning) return `lock status refused: ${warning}`;
    const status = parseLockStatus(statusText);
    return typeof status === "string" ? status : { statusText, status, script };
  } catch {
    return refused;
  } finally {
    await folder?.release().catch(() => {});
  }
}

export async function proveGrants(config: Settings, args: Pick<CheckedArgs, "grants" | "clients">, deadline: number) {
  const read = await runStatus(config, deadline - Date.now());
  if (typeof read === "string") return read;
  const grants = checkGrants(read.status, config.lockSession!, args.grants, args.clients + 1, deadline);
  return typeof grants === "string" ? grants : { ...read, grants };
}

const lockStartMatches = (start: number | null, created: number) =>
  start !== null && start === Math.floor(created / 1_000) * 1_000;
const runPs = (deadline: number) => (script: string) =>
  powershell(["-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], deadline - Date.now());

async function readAffinity(pid: number, created: number, deadline: number): Promise<number | undefined> {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0xffffffff || !validCreation(created)) return undefined;
  try {
    const out = await runPs(deadline)(
      `$ErrorActionPreference='Stop';$p=Get-Process -Id ${pid};` +
      `$start=([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds();$mask=$p.ProcessorAffinity.ToInt64();` +
      `if ($start -eq ${created} -and -not $p.HasExited) { $mask }`
    );
    const mask = Number(out.trim());
    return Number.isSafeInteger(mask) && mask > 0 ? mask : undefined;
  } catch {
    return undefined;
  }
}

async function udpBusy(port: number): Promise<boolean> {
  const socket = createSocket("udp4");
  return new Promise((done) => {
    socket.once("error", () => { socket.close(); done(true); });
    socket.once("listening", () => { socket.close(() => done(false)); });
    socket.bind(port, "127.0.0.1");
  });
}

function usesPort(cmd: string, port: number): boolean {
  return ["-addr", "-bindPort", "-client"].some((flag) => {
    const value = argValue(cmd, flag) ?? cmd.match(new RegExp(`(?:^|\\s)${flag}=(?:"([^"]*)"|(\\S+))`, "i"))?.slice(1).find(Boolean);
    return Number(value?.match(/(?:^|:)(\d+)$/)?.[1]) === port;
  });
}

export async function recheckGrant(config: Config, lock: Pick<StartHolder, "alive">, grant: GrantSlot, port: number,
  deadline: number, started: readonly VerifiedPin[] = []): Promise<string | undefined> {
  if (!lock.alive()) return START_BUSY;
  const why = gameReadRefusal(config);
  if (why) return why;
  try {
    for (const kind of ["server", "client"] as const) {
      const { rows, unknown } = await gameRows(config, kind, (names) => gameImageRows(names, runPs(deadline)));
      for (const row of [...rows, ...unknown]) {
        if (started.some((pin) => processVerdict(pin, row.exe
          ? { state: "present", identity: { ...row, exe: row.exe } } : { state: "unknown" }) === "live")) continue;
        if (!row.cmd) return `port ${port} cannot be verified: unreadable command line for PID ${row.pid}`;
        if (usesPort(row.cmd, port)) return `port ${port} is busy: PID ${row.pid}`;
      }
    }
    if (!started.length && await udpBusy(port)) return `port ${port} is busy or could not be bound`;
  } catch {
    return `port ${port} could not be verified`;
  }
  const read = await runStatus(config, deadline - Date.now());
  if (typeof read === "string") return read;
  const foreign = [];
  for (const p of read.status.processes) {
    if (p.heldBy !== grant.id) continue;
    const pin = started.find((s) => p.pid === s.pid && s.grant.id === grant.id &&
      p.affinity === s.grant.mask && lockStartMatches(p.start, s.created));
    if (!pin || processVerdict(pin, await readProcessIdentity(pin.pid, runPs(deadline))) !== "live") foreign.push(p);
    else if (pin.grant.slot === grant.slot) return `grant ${grant.id} slot ${grant.slot} is already in use`;
  }
  const count = read.status.grants.find((g) => g.id === grant.id)?.slots.length ?? 1;
  const slots = checkGrants({ ...read.status, processes: foreign }, config.lockSession!, [grant.id], count, deadline);
  if (typeof slots === "string") return slots;
  if (!slots.some((s) => s.slot === grant.slot && s.mask === grant.mask)) return `grant ${grant.id} does not hold ${grant.slot} with that mask`;
  if (!lock.alive()) return START_BUSY;
  if (Date.now() >= deadline) return "run deadline reached";
}

export async function verifyPinned(config: Settings, process: ProcessIdentity, grant: GrantSlot, deadline: number): Promise<VerifiedPin | string> {
  const verdict = processVerdict(process, await readProcessIdentity(process.pid, runPs(deadline)));
  if (verdict !== "live") return `PID ${process.pid} identity: ${verdict}`;
  if (await readAffinity(process.pid, process.created, deadline) !== grant.mask) {
    return `PID ${process.pid} affinity is unreadable or does not match ${grant.slot}`;
  }
  const read = await runStatus(config, deadline - Date.now());
  if (typeof read === "string") return read;
  const current = read.status.grants.find((g) => g.id === grant.id);
  if (!current || current.session !== config.lockSession || current.expired || current.until <= deadline || !current.slots.includes(grant.slot) ||
      !read.status.processes.some((p) => p.pid === process.pid && p.heldBy === grant.id &&
        lockStartMatches(p.start, process.created) && p.affinity === grant.mask)) {
    return `PID ${process.pid} is not verified as held by grant ${grant.id} on ${grant.slot}`;
  }
  return { ...process, grant };
}

export async function gates(config: Config, args: Pick<CheckedArgs, "serverExe" | "clientExe" | "clients">,
  grants: readonly GrantSlot[], deadline: number): Promise<string | undefined> {
  for (const exe of [args.serverExe, ...(args.clients ? [args.clientExe] : [])]) {
    if (!(await stat(exe).catch(() => undefined))?.isFile()) return `Not found: ${exe}`;
  }
  const why = gameReadRefusal(config);
  if (why) return why;
  try {
    const read = (names: readonly string[]) => gameImageRows(names, runPs(deadline));
    const servers = await gameRows(config, "server", read);
    const clients = await gameRows(config, "client", read);
    const busy = laneStartBusy([...ownGameEntries(servers.rows, config, "server"), ...ownGameEntries(clients.rows, config, "client")]
      .filter((e) => exactEntry(e, config) && !e.incomplete), [...servers.unknown, ...clients.unknown]);
    if (busy) return busy;
    const mask = grants.reduce((all, grant) => all | grant.mask, 0);
    for (const client of clients.rows) {
      const affinity = await readAffinity(client.pid, client.created, deadline);
      if (affinity === undefined) return `Client PID ${client.pid} affinity could not be read`;
      if (affinity & mask) return `Client PID ${client.pid} affinity overlaps the granted slots`;
    }
  } catch {
    return "game processes could not be read";
  }
  const needed = MIN_FREE_GB_CLIENT * args.clients + 2;
  const free = freemem() / 2 ** 30;
  if (free < needed) return `Not enough free RAM: ${free.toFixed(1)} GB free, ${needed} GB needed`;
  if (Date.now() >= deadline) return "run deadline reached";
  return beBefore() ?? (Date.now() >= deadline ? "run deadline reached" : undefined);
}
