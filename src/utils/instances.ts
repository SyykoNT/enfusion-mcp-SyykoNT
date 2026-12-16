import { lineEndingOf, withLineEnding } from "./rewrite-file.js";
import { execFile } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { closeSync, futimesSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { argValue, fullImage, isHeld, processInfo, processInfoAsync, signalHeld, sleep, validCreation, type ProcInfo } from "./process.js";
import { MCP_HOME } from "../config.js";
import { LinkRefused, homeReplace, inHome } from "./held-files.js";
import { laneMismatch } from "./lane-acting.js";

export interface Instance {
  kind: "server" | "client" | "workbench";
  name: string;
  pid: number;
  ownerPid: number;
  ownerStartedAt: number;
  startedAt: number;
  exe: string;
  port?: number;
  profileDir?: string;
  netApiPort?: number;
  gproj?: string;
  exeSha256?: string;
  exeVersion?: string;
  created?: number;
  ownerCreated?: number;
  profile?: string;
  lane?: string;
  runNonce?: string;
  logsDir?: string;
  grantHash?: string;
  grantSalt?: string;
  desktop?: string;
}

export type InstanceClass = "own" | "orphan" | "foreign" | "stale";

export type LaunchGrant = { grantHash: string; grantSalt?: string };

const grantDigest = (salt: string, proof: string) =>
  createHmac("sha256", Buffer.from(salt, "hex")).update(proof).digest();

export function launchGrant(proof?: string): LaunchGrant {
  if (!proof) return { grantHash: "none" };
  const grantSalt = randomBytes(16).toString("hex");
  return { grantSalt, grantHash: grantDigest(grantSalt, proof).toString("hex") };
}

export function grantMatches({ grantSalt, grantHash }: Pick<Instance, "grantSalt" | "grantHash">, proof?: string): boolean {
  if (!proof) return grantHash === "none" && grantSalt === undefined;
  if (typeof grantSalt !== "string" || !/^[a-f0-9]{32}$/.test(grantSalt) ||
      typeof grantHash !== "string" || !/^[a-f0-9]{64}$/.test(grantHash)) return false;
  return timingSafeEqual(grantDigest(grantSalt, proof), Buffer.from(grantHash, "hex"));
}

export interface Entry {
  proc: ProcInfo;
  cls: InstanceClass;
  inst?: Instance;
  file?: string;
  incomplete?: true;
}

export const INSTANCE_FILE = "emcp-instance.json";

export const OWNER = { pid: process.pid, startedAt: Math.round(Date.now() - process.uptime() * 1000) };

export const pidInstanceFile = (root: string, pid: number) => join(root, `${pid}.${INSTANCE_FILE}`);

export const WORKBENCH_INSTANCES = join(MCP_HOME, "instances");

const isPid = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= 0xffff_ffff;
export const isPort = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= 65535;

export type RecordRead<T> =
  | { kind: "record"; record: T; text: string }
  | { kind: "absent" | "malformed" | "unreadable" };

export function readRecord<T>(file: string, decode: (text: string) => T | undefined): RecordRead<T> {
  let text: string;
  try {
    const fileInfo = lstatSync(file);
    if (!fileInfo.isFile() || fileInfo.nlink !== 1) return { kind: "malformed" };
    text = readFileSync(file, "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return { kind: code === "ENOENT" ? "absent" : code === "EISDIR" ? "malformed" : "unreadable" };
  }
  try {
    const record = decode(text);
    if (record !== undefined) return { kind: "record", record, text };
  } catch {
  }
  return { kind: "malformed" };
}

export const sameInstanceRecord = isDeepStrictEqual;

export function readLaunchRecord(file: string, pid: number): RecordRead<Instance> {
  return readRecord(file, (text) => {
    const r = JSON.parse(text) as Instance | null;
    if (!r || r.kind !== "workbench" || r.pid !== pid || !isPid(r.pid) ||
        !isPid(r.ownerPid) || !validCreation(r.ownerCreated) || !validCreation(r.ownerStartedAt) ||
        !validCreation(r.created) || !validCreation(r.startedAt) || !fullImage(r.exe) || !isPort(r.port) ||
        typeof r.name !== "string" || [r.lane, r.profile].some((v) => v !== undefined && (typeof v !== "string" || !v))) return;
    return r;
  });
}

export function createdOf(info: ProcInfo | undefined, pid: number): number | undefined {
  return isPid(pid) && info?.pid === pid && Number.isFinite(info.created) ? info.created : undefined;
}

let ownCreation: number | undefined;
export function ownCreated(): number | undefined {
  return (ownCreation ??= createdOf(processInfo(process.pid), process.pid));
}

export type Snapshot = ReadonlyMap<number, ProcInfo | undefined>;

function ownerEnded(pid: number, created: number, seen?: Snapshot): boolean {
  if (!seen?.has(pid)) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  const live = createdOf(seen?.has(pid) ? seen.get(pid) : processInfo(pid), pid);
  return live !== undefined && live !== created;
}

const OWNERSHIP_FIELDS = ["kind", "pid", "created", "ownerPid", "ownerCreated", "profile", "port", "lane"] as const;

export function workbenchIdentity(
  pid: number,
  root: string,
  proc: ProcInfo | undefined,
  owner?: OwnershipDeps["owner"],
  profile?: string,
  seen?: Snapshot,
  strictRecord = false,
  read = readInstance
): { owned: boolean; why: string; record?: Instance } {
  const no = (why: string) => ({ owned: false, why });
  if (!proc || proc.pid !== pid) return no("the process could not be read");
  const r = read(pidInstanceFile(root, pid));
  if (!r) return no("no launch record (not started by wb_launch)");
  const bad =
    r.kind !== "workbench" ? "kind"
    : !(isPid(pid) && r.pid === pid) ? "pid"
    : !Number.isFinite(r.created) ? "created"
    : !Number.isFinite(r.startedAt) ? "startedAt"
    : !isPid(r.ownerPid) ? "ownerPid"
    : !Number.isFinite(r.ownerStartedAt) ? "ownerStartedAt"
    : !Number.isFinite(r.ownerCreated) ? "ownerCreated"
    : typeof r.exe !== "string" ? "exe"
    : undefined;
  if (bad) return no(`the launch record has a missing or wrong "${bad}"`);
  if (!(proc.created === r.created)) return no("the process start time differs from the launch record (PID reused)");
  if (r.profile !== profile) return no(r.profile === undefined ? "started outside a profile" : `started by profile "${r.profile}"`);
  const me = owner && Number.isSafeInteger(owner.pid) && Number.isFinite(owner.created) ? owner : undefined;
  const mine = me ? r.ownerPid === me.pid && r.ownerCreated === me.created : r.ownerPid === process.pid && r.ownerCreated === ownCreated();
  if (!mine && !ownerEnded(r.ownerPid, r.ownerCreated!, seen)) return no("started by another MCP that is still running, or whose end could not be shown");
  const after = read(pidInstanceFile(root, pid));
  if (!after || (strictRecord ? !sameInstanceRecord(after, r) : OWNERSHIP_FIELDS.some((k) => after[k] !== r[k]))) return no("the launch record changed or could not be read again");
  return { owned: true, why: mine ? "started by this MCP" : "started by an MCP that has ended", record: after };
}

export function authorizingRecord(
  run: { pid: number; created: number | undefined },
  to: { lane?: string } & Pick<OwnershipDeps, "root" | "owner" | "profile" | "seen" | "strictRecord">,
  read = readInstance
): { record: Instance; why?: undefined } | { why: string; record?: undefined } {
  const { pid, created } = run;
  const root = to.root ?? WORKBENCH_INSTANCES;
  const id = workbenchIdentity(pid, root, created === undefined ? undefined : { pid, ppid: 0, cmd: "", created }, to.owner, to.profile, to.seen, to.strictRecord, read);
  if (!id.owned) return { why: id.why };
  const record = id.record!;
  const why = laneMismatch(to, record);
  if (why) return { why };
  const now = read(pidInstanceFile(root, pid));
  return now && (to.strictRecord ? sameInstanceRecord(now, record) : OWNERSHIP_FIELDS.every((k) => now[k] === record[k])) ? { record } : { why: "the launch record changed or could not be read again" };
}

export interface ReporterWitness {
  pid: number;
  created: number;
  parentPid: number;
  parentCreated: number;
}

const witnessFile = (root: string, reporterPid: number) => join(root, `${reporterPid}.emcp-reporter.json`);

export const writeWitness = (w: ReporterWitness, root = WORKBENCH_INSTANCES): void | Promise<void> => writeJsonReplacing(witnessFile(root, w.pid), w, { what: "reporter witness" });

export function isWitnessed(w: ReporterWitness, root = WORKBENCH_INSTANCES): boolean {
  const seen = readInstance(witnessFile(root, w.pid)) as unknown as ReporterWitness | undefined;
  return !!seen && Number.isFinite(w.created) && (["pid", "created", "parentPid", "parentCreated"] as const).every((k) => seen[k] === w[k]);
}

export function isOwned(pid: number, root = WORKBENCH_INSTANCES, proc = processInfo(pid), profile?: string, seen?: Snapshot): boolean {
  return workbenchIdentity(pid, root, proc, undefined, profile, seen).owned;
}

export interface OwnershipDeps {
  strictRecord?: boolean;
  platform?: NodeJS.Platform;
  listeners?: () => Promise<string>;
  connection?: (c: ServedConnection) => Promise<string>;
  proc?: (pid: number) => Promise<ProcInfo | undefined>;
  root?: string;
  owner?: { pid: number; created: number };
  seen?: Snapshot;
  profile?: string;
}

const LISTENERS_PS =
  "$ErrorActionPreference='Stop';Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress";

export const readListeners = () =>
  new Promise<string>((done) =>
    execFile(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(LISTENERS_PS, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 10_000 },
      (err, out) => done(err ? "" : String(out))
    )
  );

export interface ServedConnection {
  address: string;
  port: number;
  peerAddress: string;
  peerPort: number;
}

export const readConnection = ({ port, peerPort }: ServedConnection) =>
  new Promise<string>((done) => {
    const ps =
      `$ErrorActionPreference='Stop';Get-NetTCPConnection -State Established -LocalPort ${Number(port)} -RemotePort ${Number(peerPort)} | ` +
      "Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,OwningProcess | ConvertTo-Json -Compress";
    execFile(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 10_000 },
      (err, out) => done(err ? "" : String(out))
    );
  });

const isAddress = (a: unknown): a is string => typeof a === "string" && isIP(a) !== 0 && !a.includes("%");

function sameAddress(a: string, b: string): boolean {
  const list = new BlockList();
  list.addAddress(a, `ipv${isIP(a) as 4 | 6}`);
  return list.check(b, `ipv${isIP(b) as 4 | 6}`);
}

export async function connectionPid(c: ServedConnection, read: (c: ServedConnection) => Promise<string> = readConnection): Promise<number | string> {
  const failed = "who serves this connection could not be read";
  if (!isPort(c.port) || !isPort(c.peerPort)) return failed;
  let data: unknown;
  try {
    data = JSON.parse(await read(c));
  } catch {
    return failed;
  }
  if (!isAddress(c.address) || !isAddress(c.peerAddress)) return failed;
  const pids: number[] = [];
  for (const row of Array.isArray(data) ? data : [data]) {
    const { LocalAddress, LocalPort, RemoteAddress, RemotePort, OwningProcess } = (row ?? {}) as Record<string, unknown>;
    if ((isPort(LocalPort) && LocalPort !== c.port) || (isPort(RemotePort) && RemotePort !== c.peerPort)) continue;
    if (!isPort(LocalPort) || !isPort(RemotePort) || !isAddress(LocalAddress) || !isAddress(RemoteAddress) || !isPid(OwningProcess)) return failed;
    if (sameAddress(c.address, LocalAddress) && sameAddress(c.peerAddress, RemoteAddress)) pids.push(OwningProcess);
  }
  return pids.length === 1 ? pids[0] : failed;
}

export function pidsOn(json: string, port: number): number[] | string {
  const failed = "the listener read failed";
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return failed;
  }
  const rows: unknown[] = Array.isArray(data) ? data : data && typeof data === "object" ? [data] : [];
  if (!rows.length) return failed;
  const pids = new Set<number>();
  for (const row of rows) {
    const { LocalPort, OwningProcess } = (row ?? {}) as Record<string, unknown>;
    if (isPort(LocalPort) && LocalPort !== port) continue;
    if (!isPort(LocalPort) || !isPid(OwningProcess)) return `the listener read has a bad row: ${JSON.stringify(row)}`;
    pids.add(OwningProcess);
  }
  return [...pids];
}

export async function workbenchOwnership(
  port: number,
  deps: OwnershipDeps = {}
): Promise<{ state: "owned" | "foreign" | "none"; pid?: number; pids?: number[]; proc?: ProcInfo; record?: Instance; listeners?: "several" | "unread"; why: string; exeSha256?: string; exeVersion?: string }> {
  if ((deps.platform ?? process.platform) !== "win32") return { state: "foreign", why: "ownership can be checked only on Windows" };
  if (!isPort(port)) return { state: "foreign", why: `${port} is not a port` };
  const pids = pidsOn(await (deps.listeners ?? readListeners)().catch(() => ""), port);
  if (typeof pids === "string") return { state: "foreign", listeners: "unread", why: pids };
  if (!pids.length) return { state: "none", why: `nothing listens on port ${port}` };
  if (pids.length > 1) return { state: "foreign", pids, listeners: "several", why: `ambiguous: PIDs ${pids.join(", ")} all listen on port ${port}` };
  const pid = pids[0];
  const proc = await (deps.proc ?? processInfoAsync)(pid).catch(() => undefined);
  const id = workbenchIdentity(pid, deps.root ?? WORKBENCH_INSTANCES, proc, deps.owner, deps.profile, deps.seen, deps.strictRecord);
  if (!id.owned) return { state: "foreign", pid, proc, why: id.why };
  if (!(id.record!.port === port)) return { state: "foreign", pid, proc, why: `the launch record is not for port ${port}` };
  return { state: "owned", pid, proc, why: id.why, ...(deps.strictRecord && { record: id.record }), exeSha256: id.record!.exeSha256, exeVersion: id.record!.exeVersion };
}

export class RecordPathRefused extends Error {}

export function linkOnPath(dir: string): string | undefined {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (lstatSync(d, { throwIfNoEntry: false })?.isSymbolicLink()) return d;
    if (dirname(d) === d) return undefined;
  }
}

export function writeJsonReplacing(file: string, value: unknown, opts: { what?: string; keepTimes?: boolean } = {}): void | Promise<void> {
  const what = opts.what ?? "launch record";
  const parent = dirname(file);
  const link = linkOnPath(parent);
  if (link) throw new RecordPathRefused(`${link} is a junction or symbolic link, so no ${what} is written under it (${file})`);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (opts.keepTimes && !st) throw new RecordPathRefused(`${what} is missing (${file}), so it is not recreated`);
  const text = withLineEnding(JSON.stringify(value, null, 2), st?.isFile() ? lineEndingOf(file) : undefined);
  const wrongKind = () => new RecordPathRefused(`${file} is ${st!.isSymbolicLink() ? "a junction or symbolic link" : "not a regular file"}, so no ${what} is written there`);
  if (inHome(file)) {
    if (st && !st.isFile()) throw wrongKind();
    return homeReplace(file, text, { keepTimes: opts.keepTimes })!.catch((e) => {
      throw e instanceof LinkRefused ? new RecordPathRefused(`${e.message}, so no ${what} is written there (${file})`) : e;
    });
  }
  mkdirSync(parent, { recursive: true });
  if (st && !st.isFile()) throw wrongKind();
  const dir = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  mkdirSync(dir);
  try {
    const tmp = join(dir, "record");
    const fd = openSync(tmp, "wx");
    try {
      writeFileSync(fd, text, "utf-8");
      if (opts.keepTimes && st) futimesSync(fd, st.atime, st.mtime);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } finally {
    try {
      if (!linkOnPath(dir)) rmSync(dir, { recursive: true, force: true });
    } catch {
    }
  }
}

export function writeInstance(file: string, inst: Instance): void | Promise<void> {
  return writeJsonReplacing(file, inst);
}

export function confirmStarted(inst: Instance, created: number | undefined): boolean {
  const { pid } = inst;
  const proc = processInfo(pid);
  return sameProcess(proc, pid, created, inst.exe) && soundRecord({ ...inst, created }, proc!) && inst.ownerPid === OWNER.pid && inst.ownerStartedAt === OWNER.startedAt;
}

function sameProcess(proc: ProcInfo | undefined, pid: number, created: number | undefined, exe: string): boolean {
  return Number.isFinite(created) && createdOf(proc, pid) === created && sameExe(proc!.cmd, exe);
}

function samePlanned(file: string | undefined, planned: Instance | undefined): boolean {
  const now: unknown = file ? readInstance(file) : undefined;
  if (!planned || !now || typeof now !== "object") return false;
  const keys = Object.keys(planned);
  return Object.keys(now).length === keys.length && keys.every((k) => k in now && (now as Record<string, unknown>)[k] === (planned as unknown as Record<string, unknown>)[k]);
}

type Signalled = "sent" | "not sent" | "exited" | "changed";

export function signalPlanned(e: Entry, force: boolean): Signalled {
  const { pid } = e.proc;
  const inst = e.inst!;
  if (!samePlanned(e.file, inst)) return "changed";
  return signalHeld(pid, inst.created!, force) ? "sent" : isHeld(pid, inst.created) ? "not sent" : "exited";
}

export function entryGone(e: Entry): boolean {
  return !isHeld(e.proc.pid, e.inst!.created);
}

export type Ended = "stopped" | "exited" | "changed" | "running";

export async function endEntry(e: Entry, force: boolean): Promise<Ended> {
  const o = signalPlanned(e, force);
  if (o === "changed" || o === "exited") return o;
  for (let i = 0; i < 20 && !entryGone(e); i++) await sleep(500);
  return !entryGone(e) ? "running" : o === "sent" ? "stopped" : "exited";
}

export function startedNote(inst: Instance, created: number | undefined, recorded: boolean, stopWith: string): string {
  const { pid } = inst;
  if (!confirmStarted(inst, created)) {
    return `The process could not be confirmed as the one this call started, and it was not ended (PID ${pid}).${recorded ? "" : " Check that the process at that PID is the one you started before you end it by hand."}`;
  }
  return recorded
    ? `The process was not ended (PID ${pid}). End it with \`${stopWith}\`.`
    : `The process was not ended (PID ${pid}). It has no launch record, so it must be ended by hand.`;
}

function sameExe(cmd: string, exe: string): boolean {
  const first = /^\s*(?:"([^"]+)"|(\S+))/.exec(typeof cmd === "string" ? cmd : "");
  const token = first?.[1] ?? first?.[2];
  if (!token || typeof exe !== "string" || !exe) return false;
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return norm(token) === norm(exe);
}

export function recordFailure(inst: Instance, created: number | undefined, e: unknown): string {
  const why = e instanceof RecordPathRefused ? e.message : `the launch record could not be written (${e instanceof Error ? e.message : String(e)})`;
  return `${why}. ${startedNote(inst, created, false, "")}`;
}

export function recordOrReport(file: string, inst: Instance, created: number | undefined): string | undefined | Promise<string | undefined> {
  const failed = (e: unknown) => recordFailure(inst, created, e);
  try {
    return writeInstance(file, inst)?.then(() => undefined, failed);
  } catch (e) {
    return failed(e);
  }
}

export function readInstance(file: string): Instance | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as Instance;
  } catch {
    return undefined;
  }
}

export function diagnosticRecordAllows(pid: number, created: number, port: number, root = WORKBENCH_INSTANCES, ownerCreated = () => ownCreation): boolean {
  const file = pidInstanceFile(root, pid);
  try {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return true;
    if (!entry.isFile()) return false;
    const r = readInstance(file);
    return r?.kind === "workbench" && r.pid === pid && r.created === created && r.port === port &&
      r.ownerPid === OWNER.pid && r.ownerStartedAt === OWNER.startedAt && Number.isFinite(r.ownerCreated) && r.ownerCreated! > 0 && r.ownerCreated === ownerCreated() &&
      r.profile === undefined && !laneMismatch({}, r);
  } catch {
    return false;
  }
}

export function classify(inst: Instance | undefined, proc: ProcInfo, ownerCreated?: number, owner = OWNER): InstanceClass {
  if (!inst) return "foreign";
  if (!Number.isFinite(inst.startedAt)) return "stale";
  if (inst.pid !== proc.pid || !Number.isFinite(inst.created) || inst.created !== proc.created) return "stale";
  if (inst.ownerPid === owner.pid && inst.ownerStartedAt === owner.startedAt) return "own";
  if (ownerCreated === undefined || ownerCreated > inst.ownerStartedAt + 5_000) return "orphan";
  return "foreign";
}

function soundRecord(inst: unknown, proc: ProcInfo, kind?: Instance["kind"]): boolean {
  const r = (inst ?? {}) as Record<string, unknown>;
  const ok = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0;
  return (
    (kind ? r.kind === kind : r.kind === "client" || r.kind === "server") &&
    ok(r.pid) && r.pid === proc.pid && ok(r.created) &&
    ok(r.ownerPid) && r.ownerPid !== r.pid &&
    ok(r.ownerStartedAt) && ok(r.startedAt) && (r.ownerStartedAt as number) < (r.startedAt as number)
  );
}

function ownerCreatedOf(pid: number): number | undefined {
  if (!(Number.isSafeInteger(pid) && pid > 0)) return 0;
  const row = processInfo(pid);
  return row ? (createdOf(row, pid) ?? 0) : undefined;
}

export function scan(
  procs: ProcInfo[],
  opts: { clientRoot?: string; kind?: Instance["kind"]; ownerCreated?: (pid: number) => number | undefined } = {}
): Entry[] {
  const lookup = opts.ownerCreated ?? ownerCreatedOf;
  const owners = new Map<number, number | undefined>();
  return procs.map((proc) => {
    const profile = argValue(proc.cmd, "-profile");
    const file = opts.clientRoot ? pidInstanceFile(opts.clientRoot, proc.pid) : profile ? join(profile, INSTANCE_FILE) : undefined;
    const inst = file ? readInstance(file) : undefined;
    const isOwn = inst?.ownerPid === OWNER.pid && inst.ownerStartedAt === OWNER.startedAt;
    if (inst && !isOwn && !owners.has(inst.ownerPid)) owners.set(inst.ownerPid, lookup(inst.ownerPid));
    const cls = classify(inst, proc, inst ? owners.get(inst.ownerPid) : undefined);
    const unsound = !!inst && !soundRecord(inst, proc, opts.kind);
    return { proc, cls: unsound ? "stale" : cls, ...(unsound ? { incomplete: true as const } : {}), inst, file: inst ? file : undefined };
  });
}

export function isUnder(path: string, root: string): boolean {
  const r = relative(resolve(root), resolve(path));
  return !r.startsWith("..") && !isAbsolute(r);
}

export function planStop(
  entries: Entry[],
  opts: { instance?: string; adoptOrphans?: boolean; roots: string[]; netApiPort: number }
): { stop: Entry[]; orphans: Entry[]; error?: string; otherLane: Entry[]; noLane: Entry[] } {
  const lane = (e: Entry) => (!Number.isSafeInteger(e.inst?.netApiPort) ? "none" : e.inst!.netApiPort === opts.netApiPort ? "mine" : "other");
  const inRoots = (e: Entry) => e.cls === "orphan" && opts.roots.some((r) => isUnder(e.file!, r));
  const rooted = (e: Entry) => inRoots(e) && !!opts.adoptOrphans;
  const adoptable = (e: Entry) => rooted(e) && lane(e) === "mine";
  const none = { orphans: [] as Entry[], otherLane: [] as Entry[], noLane: [] as Entry[] };
  if (opts.instance) {
    const named = entries.filter((x) => x.inst?.name === opts.instance);
    const e = named.find((x) => x.cls !== "stale");
    if (!e) {
      return { stop: [], error: named.some((x) => x.incomplete) ? `Instance "${opts.instance}" has an incomplete launch record, so it is not stopped.` : `Instance "${opts.instance}" not found.`, ...none };
    }
    if (e.cls === "foreign") return { stop: [], error: `Instance "${opts.instance}" belongs to another session (MCP pid ${e.inst!.ownerPid}). Not stopped.`, ...none };
    if (e.cls === "orphan" && lane(e) === "other") {
      return { stop: [], error: `Instance "${opts.instance}" was started on another lane (NET API port ${e.inst!.netApiPort}). Not stopped.`, ...none };
    }
    if (e.cls === "orphan" && lane(e) === "none") {
      return { stop: [], error: `Instance "${opts.instance}" has no lane in its launch record (written before lane scoping). Not stopped.`, ...none };
    }
    if (e.cls === "orphan" && !adoptable(e)) {
      return { stop: [], error: `Instance "${opts.instance}" was started by an MCP session that has ended (pid ${e.proc.pid}). Stop never ends it; pass adoptOrphans=true to have it named, and end it by hand.`, ...none };
    }
    return e.cls === "own" ? { stop: [e], ...none } : { stop: [], ...none, orphans: [e] };
  }
  return {
    stop: entries.filter((e) => e.cls === "own"),
    orphans: entries.filter((e) => inRoots(e) && lane(e) === "mine"),
    otherLane: entries.filter((e) => rooted(e) && lane(e) === "other"),
    noLane: entries.filter((e) => rooted(e) && lane(e) === "none"),
  };
}

export function notEndedLine(orphans: Entry[], show: (e: Entry) => string): string {
  return orphans.length ? `
Not ended (a process of an ended MCP session): ${orphans.map(show).join(", ")}. End it by hand.` : "";
}

export function leftAloneLine(p: { otherLane: Entry[]; noLane: Entry[] }): string {
  const pids = (es: Entry[]) => es.map((e) => e.proc.pid).join(", ");
  const parts = [
    ...(p.otherLane.length ? [`orphan(s) from another lane (pid ${pids(p.otherLane)})`] : []),
    ...(p.noLane.length ? [`orphan(s) with no lane in the record (pid ${pids(p.noLane)})`] : []),
  ];
  return parts.length ? `\nLeft alone (adoptOrphans): ${parts.join("; ")}.` : "";
}

export function notTouched(others: Entry[], what: string): string {
  const pids = (l: Entry[]) => l.map((e) => e.proc.pid).join(", ");
  const bad = others.filter((e) => e.incomplete);
  const rest = others.filter((e) => !e.incomplete);
  if (!others.length) return "";
  return `\nNot touched: ${others.length} ${what}(s) ` + [
    ...(rest.length ? [`not started by this MCP session (pid ${pids(rest)})`] : []),
    ...(bad.length ? [`with an incomplete launch record, left alone (pid ${pids(bad)})`] : []),
  ].join("; ") + ".";
}

export function instanceTable(entries: Entry[], now = Date.now()): string {
  if (!entries.length) return "";
  const rows = entries.map((e) => {
    const port = argValue(e.proc.cmd, "-addr") ?? argValue(e.proc.cmd, "-bindPort") ?? argValue(e.proc.cmd, "-client") ?? "";
    const owner = e.cls === "own" ? "this MCP" : e.inst ? `MCP pid ${e.inst.ownerPid}` : "";
    const uptime = e.proc.created ? `${Math.round((now - e.proc.created) / 60_000)} min` : "";
    return `| ${e.inst?.name ?? ""} | ${e.proc.pid} | ${e.incomplete ? "stale (incomplete launch record)" : e.cls} | ${port} | ${argValue(e.proc.cmd, "-profile") ?? ""} | ${owner} | ${uptime} |`;
  });
  return ["| instance | pid | class | port | profile | owner | uptime |", "|---|---|---|---|---|---|---|", ...rows].join("\n");
}
