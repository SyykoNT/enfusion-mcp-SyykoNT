import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, symlinkSync } from "node:fs";
import { availableParallelism, freemem, platform } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { MCP_HOME, SERVER_DOWNLOAD_DIR, type Config } from "../config.js";
import { findGproj, myGamesDir } from "../utils/game-paths.js";
import { addonsDirsError, ownRun, readGproj } from "../workbench/cli.js";
import { VANILLA_GUID, closure, duplicateAddonError, installedAddons, type AddonInfo } from "../pak/stack.js";
import { DISABLE_CRASH_REPORTER, NO_THROW, argValue, clientProcesses, isAlive, limitProcess, newestDir, refusedArg, serverProcesses, sleep, validCreation } from "../utils/process.js";
import { INSTANCE_FILE, OWNER, confirmStarted, instanceTable, isUnder, linkOnPath, planStop, leftAloneLine, notEndedLine, endEntry, scan, startedNote, writeJsonReplacing, type Ended, type Entry, type Instance } from "../utils/instances.js";
import { homeHeld, homeMkdir, homeRemove, inHome, removeIn } from "../utils/held-files.js";
import { DEFAULT_FAIL_PATTERNS, fenced, LogCursor, resolveLogFile, runErrors, waitFor } from "../utils/logwatch.js";
import { profileLaunchLog, watchLaunch } from "../watchdog/launch.js";
import { untilPopup } from "../watchdog/popups.js";
import { findMissionHeader } from "./server-params.js";
import { beAfter, beBefore, beOff } from "../utils/battleye.js";
import { isLiftedLane } from "../utils/lane-acting.js";
import { launchAddonRefusal } from "../utils/launch-addons.js";
import { exactEntry, gameCollision, gameEntryStillMatches, gameReadRefusal, gameRows, leftIdentity, limitGameEntry, ownGameEntries, publishGameStart, publishStartJson, spawnResult, START_BUSY, START_UNKNOWN, stopGameEntry, takeGameStart, wasEnded, type StartHolder } from "../utils/generic-proc.js";

export const MISSION_ROOT = join(MCP_HOME, "mission-server");
export const ONLINE = /Entered online game state/;
const GAME_STATE = /OnGameStateChanged = GAME\b/;
const PLAYERS = /Players connected: (\d+) \//g;
export const MIN_FREE_GB_CLIENT = 4;
const STALL_SEC = 60;
const DEFAULT_JOIN_SEC = 120;
export const SETTLE_MS = 3000;

export function playersConnected(log: string): number {
  const all = [...log.matchAll(PLAYERS)];
  return all.length ? Number(all[all.length - 1][1]) : 0;
}

async function waitPlayers(logFile: string, offset: number, count: number, serverPid: number, seconds: number, signal: AbortSignal): Promise<boolean> {
  const w = await waitFor({ log: () => logFile, patterns: [{ name: "joined", regex: new RegExp(`Players connected: ${count} /`) }], failPatterns: [], from: offset, pid: serverPid, timeoutMs: seconds * 1000, signal });
  return w.status === "matched";
}

function peerReady(log: string, offset: number, count: () => number) {
  const cursor = new LogCursor(log, offset);
  return () => cursor.read().some(line => playersConnected(line) >= count());
}

const KICKED_DUP = /Kicked from game\. group=\d+ reason=2\b/;
const DUP_CAUSE = /DUPLICATE_PLAYER_IDENTITY/;
const SERVER_DUP = /Another connected player with the same identity found/;
export const DUP_WARNING = "Warning: the game accepts one client per Steam account on this PC (seen on 1.9.0.42); extra peers may be dropped as duplicate identities.";
const dupLine = (p: { n: number; pid: number }) =>
  `Peer ${p.n} (PID ${p.pid}) was dropped by the server as a duplicate player identity: this game build accepts one client per Steam account on this PC.`;

export function droppedAsDuplicate(peerLog: string, serverSince = ""): boolean {
  return (KICKED_DUP.test(peerLog) && DUP_CAUSE.test(peerLog)) || SERVER_DUP.test(serverSince);
}

async function waitJoins(port: number, logFile: string, offset: number, count: number, peers: { n: number; pid: number }[], serverPid: number, seconds: number, signal: AbortSignal, serverForm = false) {
  const end = Date.now() + seconds * 1000;
  const peerLog = (n: number) => {
    const f = resolveLogFile({ dir: join(portDir(port), `peer${n}`), file: "console" });
    return f ? readFileSync(f, "utf-8") : "";
  };
  for (;;) {
    if (signal.aborted) return { joined: false, dropped: [] };
    const since = serverForm ? readFileSync(logFile).subarray(offset).toString("utf-8") : "";
    const dropped = peers.filter((p) => droppedAsDuplicate(peerLog(p.n), since));
    if (dropped.length === peers.length) return { joined: false, dropped };
    if (await waitPlayers(logFile, offset, count - dropped.length, serverPid, Math.max(0, Math.min(1, (end - Date.now()) / 1000)), signal)) return { joined: true, dropped };
    if (!isAlive(serverPid) || Date.now() >= end) return { joined: false, dropped };
  }
}

export interface PeerState {
  n: number;
  pid: number;
  ageSec?: number;
  failLine?: string;
}

export const firstFailure = (text: string) => text.split(/\r?\n/).find((l) => DEFAULT_FAIL_PATTERNS.some((re) => re.test(l)));

export function peerProblems(counted: number, peers: PeerState[], serverLog = "Entered online game state"): string[] {
  const serverFail = firstFailure(serverLog);
  const out = serverFail
    ? [`the server is hung or crashed: ${serverFail.trim()}`]
    : ONLINE.test(serverLog) ? [] : ["the server is not online yet (no \"Entered online game state\" in its log)"];
  out.push(...peers.filter((p) => p.failLine).map((p) => `peer ${p.n} (PID ${p.pid}) is hung or crashed: ${p.failLine!.trim()}`));
  if (counted < peers.length) {
    const detail = peers
      .map((p) => `peer ${p.n} (PID ${p.pid}) ${p.ageSec === undefined ? "has no log" : p.ageSec > STALL_SEC ? `looks hung, log silent for ${p.ageSec} s` : `still loading, log written ${p.ageSec} s ago`}`)
      .join(", ");
    out.push(`the server has counted ${counted} of ${peers.length} earlier peer(s) (${detail})`);
  }
  return out;
}
const OWN_FLAGS = /^-(profile|addr|addonsdir|addons|server|client|gproj|config|missionheader|bindport|addonsrepair|addonsverify)$/i;

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

export interface Run {
  server?: { pid: number; created: number; netApiPort: number };
  port: number;
  gproj: string;
  world: string;
  header?: string;
  addonsDirs: string[];
  addons: string[];
  deps?: string[];
  cpu?: { server: number; client: number | number[]; peers?: Record<number, number> };
  dropped?: number;
}

export const parseHexMask = (v?: string) => (v && /^(0x)?[0-9a-f]{1,8}$/i.test(v) ? parseInt(v.replace(/^0x/i, ""), 16) : 0);

export const windowsOnly = (what: string) => (platform() === "win32" ? undefined : `${what} works on Windows only`);

export function coreError(name: string, m: number, cores = availableParallelism()): string | undefined {
  const top = 31 - Math.clz32(m);
  return top >= cores ? `${name} 0x${m.toString(16)} names core ${top}, but this PC has ${cores} logical cores (0 to ${cores - 1})` : undefined;
}

export function cpuMasks(server?: string, client?: string, cores = availableParallelism(), peers = 1): Run["cpu"] | string {
  if (server === undefined && client === undefined) return undefined;
  const elsewhere = windowsOnly("cpuMask (serverCpuMask, clientCpuMask)");
  if (elsewhere) return elsewhere;
  const s = parseHexMask(server);
  const parts = (client ?? "").split(",");
  if (parts.length !== 1 && parts.length !== peers) return `clientCpuMask has ${parts.length} masks but peers is ${peers}: give one mask for every client or exactly one per peer`;
  const cs = parts.map((p) => parseHexMask(p.trim()));
  if (!s || cs.includes(0)) return "serverCpuMask and clientCpuMask must both be given as hex masks, for example 0x3000 and 0x0C00";
  const list = cs.length > 1;
  const all: [string, number][] = [["serverCpuMask", s], ...cs.map((m, i): [string, number] => [list ? `clientCpuMask peer ${i + 1}` : "clientCpuMask", m])];
  const bad = all.map(([name, m]) => coreError(name, m, cores)).find(Boolean);
  if (bad) return bad;
  for (let j = 1; j < all.length; j++) {
    const i = all.findIndex(([, m], k) => k < j && m & all[j][1]);
    if (i >= 0) return `${all[j][0]} 0x${all[j][1].toString(16)} shares cores with ${all[i][0]} 0x${all[i][1].toString(16)}: game clients must run on other cores`;
  }
  return { server: s, client: list ? cs : cs[0] };
}

export function joinMask(cpu: Run["cpu"], mask: string | undefined, running: PeerState[], cores = availableParallelism()): number | undefined | string {
  if (!cpu) return mask === undefined ? undefined : "clientCpuMask needs a run started with serverCpuMask and clientCpuMask: this run has no CPU masks";
  if (mask === undefined) {
    return Array.isArray(cpu.client) ? "This run was started with one clientCpuMask per peer: join needs its own clientCpuMask, or the new client would share cores" : cpu.client;
  }
  const m = parseHexMask(mask);
  if (!m) return "clientCpuMask must be a hex mask, for example 0x0C00";
  const bad = coreError("clientCpuMask", m, cores);
  if (bad) return bad;
  if (m & cpu.server) return `clientCpuMask 0x${m.toString(16)} shares cores with serverCpuMask 0x${cpu.server.toString(16)}: game clients must run on other cores`;
  for (const p of running) {
    const theirs = cpu.peers?.[p.n] ?? (typeof cpu.client === "number" ? cpu.client : 0);
    if (m & theirs) return `clientCpuMask 0x${m.toString(16)} shares cores with running peer ${p.n} (0x${theirs.toString(16)}): game clients must run on other cores`;
  }
  return m;
}

export function serverArgs(r: Run, profile: string, extra: string[] = []): string[] {
  return [
    "-gproj", r.gproj, "-server", r.header ?? r.world,
    "-addonsDir", r.addonsDirs.join(","), "-addons", r.addons.join(","),
    "-addr", `127.0.0.1:${r.port}`, "-profile", profile, NO_THROW, "-maxFPS", "60", DISABLE_CRASH_REPORTER, "-addonDownloadDir", SERVER_DOWNLOAD_DIR, ...extra,
  ];
}

export function peerArgs(r: Run, profile: string): string[] {
  return [
    "-gproj", r.gproj, "-addonsDir", r.addonsDirs.join(","), "-addons", r.addons.join(","),
    "-window", "-forceupdate", "-nofocus", "-client", `127.0.0.1:${r.port}`, "-rpl-reconnect", "-rpl-timeout-disable", "-profile", profile, NO_THROW, DISABLE_CRASH_REPORTER,
  ];
}

export interface StartArgs {
  world: string;
  missionHeader?: string;
  addons?: string[];
  addonsDirs?: string[];
  port: number;
}

export function isMissionHeader(h?: string): boolean {
  if (!h || !/^\{[0-9A-Fa-f]{16}\}[\w ./-]+\.conf$/i.test(h)) return false;
  const rest = h.slice(h.indexOf("}") + 1);
  return !rest.startsWith("/") && !rest.split("/").includes("..");
}

export function planRun(a: StartArgs, config: Pick<Config, "projectPath" | "addonsDir">, myGames = myGamesDir): Run | string {
  if (!isAbsolute(a.world) || !/\.ent$/i.test(a.world) || !existsSync(a.world)) return `world must be an existing absolute .ent path: ${a.world}`;
  const found = findMissionHeader(a.world);
  if (!found.addon) return `No .gproj above ${a.world}: the world must be inside an unpacked addon.`;
  const gproj = findGproj(found.addon)!;
  const world = relative(found.addon, a.world).replace(/\\/g, "/");
  if (/[",]/.test(world)) return `World path has a quote or comma: ${world}`;
  if (a.missionHeader !== undefined && !isMissionHeader(a.missionHeader)) return `missionHeader must be a {GUID}path .conf: ${a.missionHeader}`;
  if (a.missionHeader === undefined && found.header && !isMissionHeader(found.header)) return `The Mission Header ${found.header} for this world cannot be passed to the server (it needs a {GUID} from its .meta and a path of letters, digits, spaces and . _ / -). Rename it, or pass missionHeader.`;
  const header = a.missionHeader ?? found.header;
  const addons = a.addons ?? [readGproj(gproj).id];
  if (!addons.length || addons.some((id) => !/^[\w.-]+$/.test(id))) return `addons must be addon IDs (letters, digits, . _ -): ${addons.join(", ")}`;
  const dirs = a.addonsDirs ??
    (config.addonsDir
      ? config.addonsDir.split(",").map((d) => d.trim()).filter(Boolean)
      : [config.projectPath, join(myGames(), "ArmaReforgerWorkbench", "addons")].filter((d) => existsSync(d)));
  if (!dirs.some((d) => isUnder(found.addon!, d))) dirs.push(dirname(found.addon));
  const bad = addonsDirsError(dirs);
  if (bad) return bad;
  return { port: a.port, gproj, world, header, addonsDirs: dirs, addons };
}

export function checkExtra(extra: string[]): string | undefined {
  const bad = refusedArg(extra, OWN_FLAGS);
  return bad
    ? `extraArgs may not contain ${bad} (the tool sets -profile, -addr, -addonsDir, -addons, -server, -client, -gproj itself; no -addonsRepair or -addonsVerify; no write-path flags such as -logsDir, -addonDownloadDir, -addonTempDir, -saveDir, -cfg; no quotes)`
    : undefined;
}

const portDir = (port: number) => join(MISSION_ROOT, String(port));
const depsDir = (port: number) => join(portDir(port), "deps");
const isLink = (p: string) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

export function clearDeps(dir: string): string | Promise<string> {
  const kept: string[] = [];
  let unverifiedRemoval = false;
  const failed = (e: unknown) => `Could not clear ${dir}: ${e instanceof Error ? e.message : String(e)}`;
  const said = () => (kept.length ? `Kept in ${dir}: ${kept.join(", ")} (${unverifiedRemoval ? "in-home links cannot be removed by verified identity off Windows; real files and folders are also kept" : "real files or folders; mission_server removes only the links it made"}).` : "");
  const links = () => readdirSync(dir).filter((e) => !e.startsWith(".emcp-pin-") && (isLink(join(dir, e)) || void kept.push(e)));
  if (inHome(dir)) {
    return (async () => {
      const entry = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
      if (entry?.isSymbolicLink()) {
        if (!(await homeRemove(dir, undefined, { kind: "link", ino: String(entry.ino) }))) {
          kept.push(basename(dir));
          unverifiedRemoval = process.platform !== "win32";
        }
      }
      else if (existsSync(dir)) {
        await homeHeld(dir, async (held) => {
          for (const e of readdirSync(dir)) {
            if (e.startsWith(".emcp-pin-")) continue;
            const st = lstatSync(join(dir, e), { bigint: true, throwIfNoEntry: false });
            if (!st) continue;
            if (!st.isSymbolicLink()) kept.push(e);
            else if (await removeIn(held!, dir, e, undefined, { kind: "link", ino: String(st.ino) }) === "changed") {
              kept.push(e);
              unverifiedRemoval = process.platform !== "win32";
            }
          }
        });
        if (!kept.length && !(await homeRemove(dir, undefined, { kind: "folder" }))) kept.push(basename(dir));
      }
      return said();
    })().catch(failed);
  }
  try {
    if (isLink(dir)) {
      rmSync(dir);
      return "";
    }
    if (!existsSync(dir)) return "";
    for (const e of links()) rmSync(join(dir, e));
    if (!kept.length) rmdirSync(dir);
  } catch (e) {
    return failed(e);
  }
  return said();
}

function missingDeps(config: Config, run: Run, dirs: string[]): { guid: string; name?: string }[] {
  const listed = { ...ownRun(config), addonsDir: dirs.join(","), projectPath: "", workshopPath: undefined };
  const names: Record<string, string> = {}, out = new Set<string>();
  for (const t of [run.gproj, ...run.addons]) {
    let c: ReturnType<typeof closure>;
    try {
      c = closure(listed, t);
    } catch {
      continue;
    }
    for (const a of c.order) Object.assign(names, a.depNames);
    for (const g of c.missing) if (g !== VANILLA_GUID) out.add(g);
  }
  return [...out].map((guid) => ({ guid, name: names[guid] }));
}

export function fillDeps(config: Config, run: Run, dir: string, myGames = myGamesDir): Filled | Promise<Filled> {
  const cleared = clearDeps(dir);
  return typeof cleared === "string" ? linkDeps(config, run, dir, myGames, cleared) : cleared.then((kept) => linkDeps(config, run, dir, myGames, kept));
}

type Filled = { dirs: string[]; linked: AddonInfo[]; missing: { guid: string; name?: string }[]; kept: string };

function linkDeps(config: Config, run: Run, dir: string, myGames: () => string, kept: string): Filled | Promise<Filled> {
  const linked: AddonInfo[] = [];
  let caches: Map<string, AddonInfo>[] | undefined;
  const next = (): Filled | Promise<Filled> => {
    for (;;) {
      const dirs = linked.length ? [...run.addonsDirs, dir] : run.addonsDirs;
      const missing = missingDeps(config, run, dirs);
      if (missing.length) {
        caches ??= [config.workshopPath, join(myGames(), "ArmaReforgerWorkbench", "addons")].filter((c): c is string => !!c && existsSync(c))
          .map((c) => installedAddons({ ...ownRun(config), addonsDir: undefined, projectPath: c, workshopPath: undefined }));
      }
      const found = missing.map((m) => caches!.map((c) => c.get(m.guid)).find(Boolean)).filter((a): a is AddonInfo => !!a && !linked.some((l) => l.guid === a.guid));
      if (!found.length) return { dirs, linked, missing, kept };
      const link = () => {
        for (const a of found) {
          symlinkSync(a.dir, join(dir, basename(a.dir)), "junction");
          linked.push(a);
        }
      };
      if (inHome(dir)) return Promise.resolve(homeHeld(dir, link)).then(next);
      mkdirSync(dir, { recursive: true });
      link();
    }
  };
  return next();
}

export function missionLogRoots(): string[] {
  const list = (d: string) => (existsSync(d) ? readdirSync(d) : []);
  return list(MISSION_ROOT)
    .filter((port) => /^\d+$/.test(port))
    .flatMap((port) => list(join(MISSION_ROOT, port)).filter((p) => /^(server|peer\d+)$/.test(p)).map((p) => join(MISSION_ROOT, port, p, "logs")));
}
const readRun = (port: number): Run | undefined => {
  try {
    return JSON.parse(readFileSync(join(portDir(port), "run.json"), "utf-8")) as Run;
  } catch {
    return undefined;
  }
};
function runReport(port: number): string {
  const dir = portDir(port);
  if (!existsSync(dir)) return "";
  let since = 0;
  try {
    since = statSync(join(dir, "run.json")).mtimeMs - 5000;
  } catch {
  }
  const names = ["server", ...readdirSync(dir).filter((d) => /^peer\d+$/.test(d)).sort()];
  const parts = names.flatMap((n) => {
    const log = newestDir(join(dir, n, "logs"), since);
    const r = log ? runErrors(log) : "";
    return r ? [`**${n}**\n${r}`] : [];
  });
  return parts.length ? `\n\n${parts.join("\n\n")}` : "";
}
export function launchReceipt({ kind, pid, created }: Pick<Instance, "kind" | "pid" | "created">): string {
  return Number.isSafeInteger(pid) && pid > 0 && validCreation(created)
    ? `Launch recorded: ${kind} PID ${pid}, OS creation time ${created}. No background process watcher.`
    : "No background process watcher. Exact launch identity unavailable.";
}

const stopping = new Set<number>();

const mine = (root = MISSION_ROOT): Entry[] => [...scan(serverProcesses()), ...scan(clientProcesses())].filter((e) => e.file && isUnder(e.file, root));

async function laneMine(config: Config, root = MISSION_ROOT): Promise<Entry[]> {
  if (!isLiftedLane(config)) return mine(root);
  const servers = await gameRows(config, "server");
  const clients = await gameRows(config, "client");
  return [
    ...ownGameEntries([...servers.rows, ...servers.unknown], config, "server"),
    ...ownGameEntries([...clients.rows, ...clients.unknown], config, "client"),
  ].filter((e) => e.file && isUnder(e.file, root));
}

export function laneStartBusy(entries: Entry[], unreadable: { pid: number }[] = []): string | undefined {
  const lines = entries.map(({ proc, inst }) => {
    const profile = argValue(proc.cmd, "-profile") ?? inst?.profileDir;
    const port = inst?.port ?? (argValue(proc.cmd, "-addr") ?? argValue(proc.cmd, "-client"))?.match(/:(\d+)$/)?.[1];
    return `This lane's run is already running (PID ${proc.pid}${profile ? `, profile ${profile}` : ""}${port ? `, port ${port}` : ""}).`;
  });
  lines.push(...unreadable.map(({ pid }) => `The image for PID ${pid} could not be read; it may be this lane's run.`));
  if (entries.length) lines.push("Stop the running instance before starting another.");
  return lines.length ? lines.join("\n") : undefined;
}

function peerStates(port: number): PeerState[] {
  return mine(portDir(port))
    .filter((e) => e.cls === "own" && e.inst?.kind === "client")
    .map((e) => {
      const log = resolveLogFile({ dir: e.inst!.profileDir ?? "", file: "console" });
      const text = log ? readFileSync(log, "utf-8") : "";
      return {
        n: Number(/peer(\d+)$/.exec(e.inst!.name)?.[1] ?? 0),
        pid: e.proc.pid,
        ageSec: log ? Math.round((Date.now() - statSync(log).mtimeMs) / 1000) : undefined,
        failLine: firstFailure(text),
      };
    })
    .sort((a, b) => a.n - b.n);
}

interface Launched {
  role: string;
  pid: number;
  inst: Instance;
  created?: number;
}
type Peer = { n: number; pid: number; args: string[]; inst: Instance; created?: number; pinned?: boolean };
const asPeer = (q: Peer): Launched => ({ role: `peer ${q.n}`, pid: q.pid, inst: q.inst, created: q.created });

function failedCheck(heading: string, check: string, started: Launched[], port: number): string {
  return `**${heading}**\nCheck failed: ${check}\n${leftLines(started, port)}`;
}

function leftLines(started: Launched[], port: number): string {
  const alive = started.filter((s) => isAlive(s.pid));
  const sure = alive.filter((s) => confirmStarted(s.inst, s.created));
  const unsure = alive.filter((s) => !sure.includes(s));
  return (
    `Left running: ${sure.length ? sure.map((s) => `${s.role} PID ${s.pid}`).join(", ") : "none"}` +
    (unsure.length ? `\nNot confirmed: ${unsure.map((s) => `PID ${s.pid}`).join(", ")} (check that the process at that PID is the one you started before you end it by hand)` : "") +
    (sure.length ? `\nStop them with: mission_server stop (port ${port}; this stops the whole run on that port)` : "")
  );
}

const leftRunning = (started: Launched[], port: number) => (started.length ? `\n${leftLines(started, port)}` : "");

const linkedMessage = (link: string, what: string) => `${link} is a junction or symbolic link, so no ${what} profile folder is made under it.`;

function nextPeer(port: number): number {
  const dir = portDir(port);
  const used = existsSync(dir) ? readdirSync(dir).map((f) => /^peer(\d+)$/.exec(f)?.[1]).filter(Boolean).map(Number) : [];
  return Math.max(0, ...used) + 1;
}

function planPeer(r: Run, n: number) {
  const profile = join(portDir(r.port), `peer${n}`);
  return { n, profile, args: peerArgs(r, profile) };
}

async function startPeer(r: Run, config: Config, watches: ReturnType<typeof watchLaunch>[], ready: () => boolean, mask?: number, server?: Entry, checked?: ReturnType<typeof planPeer>): Promise<Peer | string> {
  const free = freemem() / 2 ** 30;
  if (free < MIN_FREE_GB_CLIENT) {
    return `Not enough free RAM for another game client: ${free.toFixed(1)} GB free, ${MIN_FREE_GB_CLIENT} GB needed (about 2 GB per Arma process).`;
  }
  const exe = join(config.gamePath, "ArmaReforgerSteamDiag.exe");
  if (!existsSync(exe)) return `Not found: ${exe} (set ENFUSION_GAME_PATH)`;
  const lock = await takeGameStart();
  if (lock === "busy") return START_BUSY;
  try {
    const n = nextPeer(r.port);
    if (checked && checked.n !== n) return "Peer profile numbering changed after preflight. No peer was started.";
    const { profile, args } = checked ?? planPeer(r, n);
    const link = linkOnPath(profile);
    if (link) return linkedMessage(link, "client");
    const collision = await gameCollision(config, { paths: [profile, join(profile, INSTANCE_FILE)] });
    if (collision) return `Peer not started: ${collision}. Nothing was written or started.`;
    if (server && !gameEntryStillMatches(server, config)) return "The mission server could not be confirmed. No peer was started.";
    if (!checked) {
      const missing = launchAddonRefusal(config.gamePath, args);
      if (missing) return `Peer not started: ${missing}`;
    }
    await homeMkdir(profile);
    const started = Date.now();
    const result = await lock.spawn({ exe, args, cwd: config.gamePath });
    if (result.kind === "failed") return `Peer not started: ${result.why}`;
    const { pid, created } = spawnResult(result);
    watches.push(watchLaunch({ pid, created, exe }, { log: profileLaunchLog(profile, started), ready }));
    const instance = join(profile, INSTANCE_FILE);
    const inst: Instance = {
      kind: "client", name: `mission-${r.port}-peer${n}`, pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: started, created, exe, port: r.port, profileDir: profile, netApiPort: config.workbenchPort,
    };
    const unrecorded = await publishGameStart(lock, instance, inst);
    if (unrecorded) return `Client (PID ${pid}) not recorded: ${unrecorded}`;
    return { n, pid, args, inst, created, pinned: mask ? (server ? await limitGameEntry(inst, instance, config, mask) : limitProcess(pid, mask)) : undefined };
  } finally {
    lock?.close();
  }
}

async function saveRun(port: number, run: Run, pin?: { entry: Entry; config: Config }): Promise<string | undefined> {
  const lock = pin ? await takeGameStart() : undefined;
  if (lock === "busy") return "the game start lock is busy; run.json was not changed";
  try {
    if (pin && (!lock?.alive() || !gameEntryStillMatches(pin.entry, pin.config))) return "the original mission server or start lock is no longer confirmed; run.json was not changed";
    await writeJsonReplacing(join(portDir(port), "run.json"), run, { what: "run.json", keepTimes: true });
    return undefined;
  } catch (e) {
    return `run.json could not be updated (${e instanceof Error ? e.message : String(e)})`;
  } finally {
    lock?.close();
  }
}

function recordPeer(port: number, run: Run, n: number, mask: number, pin?: { entry: Entry; config: Config }): Promise<string | undefined> {
  run.cpu!.peers = { ...run.cpu!.peers, [n]: mask };
  return saveRun(port, run, pin);
}

const hex = (m: number) => `0x${m.toString(16)}`;

export function registerMissionServer(server: McpServer, config: Config, myGames = myGamesDir): void {
  server.registerTool(
    "mission_server",
    {
      description:
        "Default action: status. Run a mission on a local dedicated server without Workbench (it does not use Workbench's Dedicated Server Tool, and a pass here is not a pass there): an ArmaReforgerServerDiag server on the mission world and " +
        "its Mission Header, with unpacked addons from -addonsDir, on its own loopback port and profile, plus Diag game clients that join it. " +
        "start (server, waits until it accepts clients, then peers), join (one more client, the guide's Start only clients), status, stop (only its own processes; refused under an HTTP profile). " +
        "`game stop`, `server stop` and `mission_server stop` never end a process started by an earlier MCP session; they name each one with its PID, to be ended by hand. " +
        "Starts processes on this PC, so ask the user before start or join; port picks the loopback port, and serverCpuMask and clientCpuMask choose the cores. " +
        "A start is refused, before anything is spawned, when the world's addon, an addon in addons or one of their dependencies exists as two copies with the same GUID in the listed folders. Workshop downloads (folders with ServerData.json) are not counted as a copy. " +
        "Dependencies that no listed folder holds are linked (junctions; the next start on that port removes them) from the Workshop caches into the run's own folder; a start is refused when one is found nowhere. " +
        "Every client needs at least 4 GB free RAM; join refuses while an earlier peer is hung or not counted by the server; if not all peers join in time, start ends nothing: the reply lists the peers it started that still run, and says mission_server stop ends them. " +
        "serverCpuMask and clientCpuMask (hex, both or neither, no shared core) pin the server and the clients at BelowNormal priority; " +
        "clientCpuMask is one mask for every client, or a comma-separated list with exactly peers masks (peer n on mask n, no two sharing a core, the server's included); " +
        "join takes its own clientCpuMask, which must not share a core with the server or a running peer, and a run started with one mask per peer needs it. " +
        "When a mission_server cpuMask or BattlEye check fails after launch, the call ends nothing: the reply names the check and each process left running and, when one is listed, says that mission_server stop can be asked to end them. " +
        "The Crash Reporter is switched off for everything it starts (-disableCrashReporter), and every server and client it starts runs with -noThrow (Bohemia documents it as disabling error dialogs). " +
        "The start, join and status replies report the run's script exceptions (VM exceptions) and crash.log, for the server and each peer, when there are any. " +
        "Launch replies report the recorded PID and OS creation time for the server or peers when available. There is no background process watcher; use status and run logs for diagnostics and stop for a manual stop.",
      inputSchema: {
        action: actionArg(["start", "join", "status", "stop"], "status"),
        world: z.string().optional().describe("(start) Absolute path of the mission .ent inside an unpacked addon"),
        missionHeader: z.string().optional().describe("(start) Header .conf as {GUID}path; default the one in the world's addon whose World is this .ent. Without one the world starts bare"),
        addons: z.array(z.string()).optional().describe("(start) Addon IDs for -addons; default the world's addon (the server resolves its dependencies)"),
        addonsDirs: z.array(z.string()).optional().describe("(start) Folders for -addonsDir (read only), each an existing absolute folder, not a drive root (on Windows with a drive letter, no UNC), with no quote or comma; default ENFUSION_ADDONS_DIR, else the project folder and the Workbench addons folder; [] is an empty list (no default), so only the world's addon folder is listed"),
        port: z.number().int().min(1024).max(65535).optional().describe("Loopback game port (-addr 127.0.0.1:<port>), one run per port; start and join default to 2521, status lists only this port, stop without it stops every run of this tool"),
        peers: z.number().int().min(0).max(4).default(0).describe("(start) Game clients to start once the server is online"),
        extraArgs: z.array(z.string()).optional().describe("(start) Extra server args, e.g. ['-jobsysShortWorkerCount','2']"),
        timeoutSec: z.number().int().min(10).max(600).default(180).describe("(start) How long to wait for the server to come online"),
        joinTimeoutSec: z.number().int().min(1).max(600).default(DEFAULT_JOIN_SEC).describe("(start, join) How long to wait for clients to be counted by the server; start leaves the peers it started running and lists them when they are not"),
        serverCpuMask: z.string().optional().describe("(start) Hex CPU mask for the server, e.g. 0x3000; needs clientCpuMask"),
        clientCpuMask: z.string().optional().describe("(start) Hex CPU mask for every game client, e.g. 0x0C00, or a comma-separated list with exactly peers masks, e.g. 0x0030,0x00C0 (one per peer); no mask may share a core with serverCpuMask or another. (join) The new client's own mask, required when start gave a list"),
        adoptOrphans: z.boolean().optional().describe("(stop) A stop always names each process this tool started from an MCP session that has ended, on this lane (same NET API port), with its PID and never ends it. adoptOrphans adds only the Left alone lines for such processes of another lane or with no lane in the record"),
      },
    },
    async (a) => {
      const lane = isLiftedLane(config);
      if (a.action === "stop" && config.profile !== undefined) return text("**Not stopped.** mission_server stop does not run in profile mode (HTTP profiles); end it by hand.", true);
      const refused = lane && a.action !== "status" && gameReadRefusal(config);
      if (refused) return text(refused, true);
      let lock: StartHolder | undefined;
      const watches: ReturnType<typeof watchLaunch>[] = [];
      const raceWatches = <T>(wait: Promise<T>) => Promise.race([wait, ...watches.map(w => w.failed)]);
      const guard = a.action === "start" || a.action === "join" ? untilPopup(config, (p) => p.own && !p.workbench && mine(portDir(a.port ?? 2521)).some((e) => e.proc.pid === p.pid)) : undefined;
      const watchSignal = () => AbortSignal.any([...watches.map(w => w.signal), ...(guard ? [guard.signal] : [])]);
      const notJoined = () => guard?.popup() ? ` because ${guard.popup()!.image} (PID ${guard.popup()!.pid}) shows a popup` : ` within ${a.joinTimeoutSec} s`;
      const finishWatches = () => Promise.all(watches.map(w => w.finish()));
      const watchNotes = () => [...new Set(watches.map(w => w.warning()).filter(Boolean))].map(w => `\n${w}`).join("");
      try {
        const port = a.port ?? 2521;
        if (a.action === "start") {
          if (!a.world) return text("start needs world", true);
          const planned = planRun({ world: a.world, missionHeader: a.missionHeader, addons: a.addons, addonsDirs: a.addonsDirs, port }, config, myGames);
          if (typeof planned === "string") return text(planned, true);
          const cpu = cpuMasks(a.serverCpuMask, a.clientCpuMask, undefined, a.peers);
          if (typeof cpu === "string") return text(cpu, true);
          const run: Run = { ...planned, cpu };
          const extraErr = checkExtra(a.extraArgs ?? []);
          if (extraErr) return text(extraErr, true);
          const exe = join(config.serverPath, "ArmaReforgerServerDiag.exe");
          if (!existsSync(exe)) return text(`Not found: ${exe} (set ENFUSION_SERVER_PATH)`, true);
          const start = await takeGameStart();
          if (start === "busy") return text(START_BUSY, true);
          lock = start;
          const taken = !lane && serverProcesses().find((p) => argValue(p.cmd, "-addr")?.endsWith(`:${port}`));
          if (taken) return text(`Port ${port} is already used by server PID ${taken.pid}. Pick another port or stop that run (only this tool's own runs are stopped by mission_server stop).`, true);
          const existing = await laneMine(config, portDir(port));
          if (existing.length) {
            const busy = lane && laneStartBusy(existing.filter((e) => exactEntry(e, config) && !e.incomplete));
            return text(busy || `A mission_server run on port ${port} is still running: stop it first.`, true);
          }

          const beRunning = beBefore();
          if (beRunning) return text(`${beRunning}. Nothing was started.`, true);

          const profile = join(portDir(port), "server");
          const destinations = { paths: [portDir(port), profile, join(profile, INSTANCE_FILE), join(portDir(port), "run.json")], port };
          const collision = await gameCollision(config, destinations);
          if (collision) return text(`**Mission server not started**: ${collision}. Nothing was written or started.`, true);
          if (!lock.alive()) return text("Game start lock ended before the first write. Nothing was written or started.", true);
          const link = linkOnPath(profile);
          if (link) return text(`${linkedMessage(link, "server")} Nothing was started.`, true);
          const runLink = linkOnPath(join(portDir(port), "run.json"));
          if (runLink) return text(`${runLink} is a junction or symbolic link, so run.json is not written through it. Nothing was started.`, true);

          let livePid: number | undefined;
          const hadPortDir = existsSync(portDir(port));
          let keepDeps = false;
          let kept = "", cleared = "";
          const reply = await (async () => {
            const filled = await fillDeps(config, run, depsDir(port), myGames);
            kept = filled.kept;
            const keptNote = filled.kept ? `\n${filled.kept}` : "";
            if (filled.missing.length) {
              const list = filled.missing.map((m) => (m.name ? `${m.name} (${m.guid})` : m.guid)).join(", ");
              return text(`Missing ${filled.missing.length > 1 ? "dependencies" : "dependency"}: ${list}, not in the listed folders or the Workshop caches. Nothing was started.${keptNote}`, true);
            }
            run.addonsDirs = filled.dirs;
            if (filled.linked.length) run.deps = filled.linked.map((d) => d.name);
            const dup = duplicateAddonError([run.gproj], run.addonsDirs, { ids: run.addons, via: "addonsDirs" });
            if (dup) return text(`${dup}${keptNote}`, true);

            const args = serverArgs(run, profile, a.extraArgs);
            const missing = launchAddonRefusal(config.serverPath, args);
            if (missing) return text(`**Mission server not started**: ${missing}`, true);
            const firstPeer = a.peers > 0 ? nextPeer(port) : 0;
            const plannedPeers = Array.from({ length: a.peers }, (_, i) => planPeer(run, firstPeer + i));
            for (const peer of plannedPeers) {
              const missing = launchAddonRefusal(config.gamePath, peer.args);
              if (missing) return text(`**Mission server not started** (peer ${peer.n}): ${missing}`, true);
            }
            await homeMkdir(profile);
            await homeMkdir(SERVER_DOWNLOAD_DIR);
            const launch = async (oldLog?: string | null) => {
              if (!lock) {
                const retry = await takeGameStart();
                if (retry === "busy") throw new Error(START_BUSY);
                lock = retry;
                const conflict = await gameCollision(config, destinations);
                if (conflict) {
                  keepDeps = true;
                  throw new Error(`Server not restarted: ${conflict}`);
                }
              }
              const started = Date.now();
              const spawning = await lock.spawn({ exe, args, cwd: config.serverPath, hide: lane });
              const { pid, created } = spawnResult(spawning);
              const watch = watchLaunch({ pid, created, exe }, { headless: true, online: ONLINE, log: profileLaunchLog(profile, started) });
              watches.push(watch);
              livePid = pid;
              stopping.delete(pid);
              const instance = join(profile, INSTANCE_FILE);
              const inst: Instance = {
                kind: "server", name: `mission-${port}`, pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: started, created, exe, port, profileDir: profile, netApiPort: config.workbenchPort,
              };
              try {
                if (!lock.alive()) {
                  keepDeps = true;
                  throw new Error(START_UNKNOWN);
                }
                const unrecorded = await publishGameStart(lock, instance, inst, created);
                if (unrecorded) return { pid, inst, created, unrecorded };
                try {
                  if (lane && created !== undefined) run.server = { pid, created, netApiPort: config.workbenchPort };
                  await publishStartJson(lock, join(portDir(port), "run.json"), run, "run.json");
                } catch (e) {
                  return { pid, inst, created, runFailed: `run.json could not be written (${e instanceof Error ? e.message : String(e)})` };
                }
              } finally {
                lock.close();
                lock = undefined;
              }
              const serverPinned = run.cpu ? (lane ? await limitGameEntry(inst, instance, config, run.cpu.server) : limitProcess(pid, run.cpu.server)) : undefined;
              if (run.cpu && !serverPinned) return { pid, inst, created, serverPinned };
              const w = await watch.race(waitFor({
                log: () => {
                  const f = resolveLogFile({ dir: profile, file: "console", newerThan: started - 5000 });
                  return f && f === oldLog ? null : f;
                },
                patterns: [{ name: "online", regex: ONLINE }],
                failPatterns: DEFAULT_FAIL_PATTERNS,
                from: "start",
                pid,
                signal: watch.signal,
                timeoutMs: a.timeoutSec * 1000,
              }));
              await watch.finish();
              return { pid, inst, created, serverPinned, w };
            };
            let s = await launch();
            const retried = s.w?.status === "exited" && !s.unrecorded && !stopping.has(s.pid) && !firstFailure(s.w.file ? readFileSync(s.w.file, "utf-8") : "");
            if (retried) s = await launch(s.w!.file);
            if (s.unrecorded) return text(`**Server not recorded** (pid ${s.pid}): ${s.unrecorded} No peers were started.${keptNote}`, true);
            if (s.runFailed) return text(`**Run not recorded** (server PID ${s.pid}): ${s.runFailed}. ${startedNote(s.inst, s.created, true, "mission_server stop")} No peers were started.${keptNote}`, true);
            const { pid, serverPinned } = s;
            const server: Launched = { role: "server", pid, inst: s.inst, created: s.created };
            const entry = lane && (await laneMine(config, portDir(port))).find((e) => e.cls === "own" && e.proc.pid === pid && e.proc.created === s.created);
            const pin = entry ? { entry, config } : undefined;
            if (run.cpu && !serverPinned) {
              keepDeps = true;
              return text(`${failedCheck("Server start failed", `serverCpuMask 0x${run.cpu.server.toString(16)} could not be applied to server PID ${pid}`, [server], port)}\nNo peers were started.${keptNote}${runReport(port)}`, true);
            }
            const w = s.w!;
            const cpuNote = run.cpu
              ? `\nCPU: server ${hex(run.cpu.server)} ${serverPinned ? "applied" : "NOT applied"}, clients ${Array.isArray(run.cpu.client) ? `${run.cpu.client.map(hex).join(", ")} (one per peer)` : hex(run.cpu.client)}, BelowNormal`
              : "";
            const depsNote = run.deps ? `\nDependencies from the Workshop cache: ${run.deps.length} (${run.deps.slice(0, 5).join(", ")}${run.deps.length > 5 ? ", ..." : ""})` : "";
            const retryNote = retried ? "\nServer exited during preload with no error line; started once more." : "";
            const headWith = (note: string) => `Server PID ${pid} on 127.0.0.1:${port}\nCommand: ${basename(exe)} ${args.join(" ")}\nLog: ${w.file ?? "(none yet)"}${cpuNote}${depsNote}${keptNote}${note}\n${launchReceipt(s.inst)}`;
            const head = headWith(retryNote);
            const peers: string[] = [];
            const startedPeers: Peer[] = [];
            const failHead = headWith("");
            const runSaveFailed = (why: string) => {
              keepDeps = true;
              return text(`${failedCheck("Run not continued", why, [server, ...startedPeers.map(asPeer)], port)}\n\n${failHead}\n${peers.join("\n")}${runReport(port)}`, true);
            };
            if (w.status !== "matched") {
              const why = w.status === "failed" ? "stopped on: the log line below" : guard?.popup() ? "it shows a popup" : w.status === "exited" ? "the server exited" : `not online within ${a.timeoutSec} s`;
              const failLine = w.status === "failed" ? `\n\n${fenced(w.fatal[0].line.trim())}` : "";
              return text(`**Server not ready** (${why}). No peers started.${isAlive(pid) ? " It is still running: mission_server stop." : ""}${failLine}\n\n${head}${runReport(port)}`, true);
            }
            const beServer = beAfter([pid]);
            if (!beServer.ok) {
              keepDeps = true;
              return text(`${failedCheck("Server start failed", beServer.why, [server], port)}\nNo peers were started.\n\n${failHead}${runReport(port)}`, true);
            }
            if (lane && a.peers > 0 && !entry) return text(`**Run not continued**: server PID ${pid} could not be confirmed. No peers were started.${keptNote}`, true);
            let beCount = beServer.n;
            const offset = statSync(w.file!).size;
            let expectedPeers = 0;
            for (let i = 0; i < a.peers; i++) {
              if (guard?.popup()) break;
              const mask = run.cpu && (Array.isArray(run.cpu.client) ? run.cpu.client[i] : run.cpu.client);
              await Promise.all(watches.map(w => w.check()));
              expectedPeers = i + 1;
              const p = await startPeer(run, config, watches, peerReady(w.file!, statSync(w.file!).size, () => expectedPeers), mask, entry || undefined, plannedPeers[i]);
              if (typeof p === "string") {
                const stopped = leftRunning(startedPeers.map(asPeer), port);
                return text(`**Server online**, but a peer could not start: ${p}${stopped}\n\n${head}\n${peers.join("\n")}${runReport(port)}`, true);
              }
              startedPeers.push(p);
              if (p.pinned === false) {
                keepDeps = true;
                return text(`${failedCheck("Run not continued", `clientCpuMask ${hex(mask!)} could not be applied to peer ${p.n} (PID ${p.pid})`, [server, ...startedPeers.map(asPeer)], port)}\n\n${failHead}\n${peers.join("\n")}${runReport(port)}`, true);
              }
              const saveErr = mask ? await recordPeer(port, run, p.n, mask, pin) : undefined;
              if (saveErr) return runSaveFailed(saveErr);
              peers.push(`Peer ${p.n}: PID ${p.pid}${mask ? ` (pinned ${hex(mask)})` : ""}`);
              peers.push(launchReceipt(p.inst));
              await raceWatches(sleep(2000));
            }
            if (a.peers === 0) {
              if (isAlive(pid)) await sleep(SETTLE_MS);
              if (!isAlive(pid)) {
                return text(`**Server exited** after it went online, matched log line:\n${fenced(w.matched[0].line.trim())}\n\n${head}${runReport(port)}`, true);
              }
            }
            const { joined, dropped } = a.peers > 0 ? await raceWatches(waitJoins(port, w.file!, offset, a.peers, startedPeers, pid, a.joinTimeoutSec, watchSignal())) : { joined: false, dropped: [] };
            await finishWatches();
            if (dropped.length) {
              run.dropped = dropped.length;
              const saveErr = await saveRun(port, run, pin);
              if (saveErr) return runSaveFailed(saveErr);
            }
            const stay = startedPeers.filter((p) => !dropped.includes(p));
            if (joined) {
              const bePeers = beAfter(stay.map((p) => p.pid));
              if (!bePeers.ok) {
                keepDeps = true;
                return text(`${failedCheck("Run not continued", bePeers.why, [server, ...startedPeers.map(asPeer)], port)}\n\n${failHead}\n${peers.join("\n")}${runReport(port)}`, true);
              }
              beCount += bePeers.n;
            }
            const droppedStop = joined && dropped.length ? leftRunning(startedPeers.filter((p) => dropped.includes(p)).map(asPeer), port) : "";
            const stopped = a.peers > 0 && !joined ? leftRunning(startedPeers.map(asPeer), port) : "";
            const dropNote = dropped.length ? ` (${dropped.length} dropped as duplicate identity)` : "";
            const dropLines = dropped.map((p) => `\n${dupLine(p)}`).join("");
            const joinLine = a.peers === 0 ? "" : joined
              ? dropped.length
                ? `\nPeers joined: players connected ${a.peers - dropped.length} of ${a.peers}${dropNote}.${dropLines}${droppedStop}`
                : `\nAll ${a.peers} peer(s) joined (Players connected: ${a.peers}).`
              : `\nNot all peers joined${dropped.length === a.peers ? "" : notJoined()}: players connected ${playersConnected(readFileSync(w.file!, "utf-8"))} of ${a.peers}${dropNote}.${dropLines}${stopped}`;
            return text(
              `**Server online** after ${w.elapsedSec.toFixed(0)} s, matched log line:\n${fenced(w.matched[0].line.trim())}${run.header ? "" : "\nNo Mission Header: the world started without one."}${joinLine}${a.peers > 0 && !joined ? "" : `\n${beOff(beCount)}`}\n\n${head}` +
                (peers.length ? `\n\n${peers.join("\n")}\nPeer command: ArmaReforgerSteamDiag.exe ${peerArgs(run, "<peer profile>").join(" ")}` : "") + runReport(port),
              a.peers > 0 && !joined
            );
          })().finally(async () => {
            if (keepDeps || (livePid !== undefined && isAlive(livePid))) return;
            const cleanupLock = lock ?? await takeGameStart().catch(() => "busy" as const);
            if (cleanupLock === "busy") return;
            try {
              if (await gameCollision(config, destinations).catch(() => "collision check failed") || !cleanupLock.alive() || linkOnPath(portDir(port))) return;
              cleared = await clearDeps(depsDir(port));
              if (!hadPortDir && livePid === undefined) {
                try {
                  await homeRemove(portDir(port));
                } catch {
                }
              }
            } finally {
              if (cleanupLock !== lock) cleanupLock.close();
            }
          });
          await finishWatches();
          const warn = a.peers > 1 ? `${DUP_WARNING}\n` : "";
          const tail = (cleared && cleared !== kept ? `\n${cleared}` : "") + watchNotes();
          return warn || tail ? { ...reply, content: [{ type: "text" as const, text: `${warn}${reply.content[0].text}${tail}` }] } : reply;
        }

        if (a.action === "join") {
          const run = readRun(port);
          const entries = await laneMine(config, portDir(port));
          const srv = entries.find((e) => e.inst?.kind === "server" && e.cls === "own");
          if (lane && !srv && entries.some((e) => e.inst?.netApiPort !== config.workbenchPort)) return text(`**Join refused**: port ${port} belongs to another lane. No client was started.`, true);
          if (!run || !srv) return text(`No mission_server run of this MCP session on port ${port}.`, true);
          if (lane && (run.server?.pid !== srv.proc.pid || run.server.created !== srv.proc.created || run.server.netApiPort !== config.workbenchPort)) {
            return text(`**Join refused**: run.json on port ${port} does not record this instance. No client was started.`, true);
          }
          const running = peerStates(port);
          const mask = joinMask(run.cpu, a.clientCpuMask, running);
          if (typeof mask === "string") return text(`join refused: ${mask}. No client was started.`, true);
          const log = resolveLogFile({ dir: join(portDir(port), "server"), file: "console" });
          if (!log) return text(`No server log for port ${port} yet.`, true);
          const serverText = readFileSync(log, "utf-8");
          const before = playersConnected(serverText);
          const problems = peerProblems(before, peerStates(port), serverText);
          if (problems.length) return text(`join refused: ${problems.join("; ")}. No client was started; mission_server stop ends this run.`, true);
          const beRunning = beBefore();
          if (beRunning) return text(`join refused: ${beRunning}. No client was started.`, true);
          const runLink = mask ? linkOnPath(join(portDir(port), "run.json")) : undefined;
          if (runLink) return text(`join refused: ${runLink} is a junction or symbolic link, so run.json is not written through it. No client was started.`, true);
          const offset = statSync(log).size;
          const warn = running.length ? `${DUP_WARNING}\n` : "";
          const p = await startPeer(run, config, watches, peerReady(log, offset, () => before + 1), mask, lane ? srv : undefined);
          if (typeof p === "string") {
            await finishWatches();
            return text(`${warn}${p}${runReport(port)}${watchNotes()}`, true);
          }
          if (p.pinned === false) {
            await finishWatches();
            return text(`${warn}${failedCheck("Peer not joined", `clientCpuMask ${hex(mask!)} could not be applied to the new peer ${p.n} (PID ${p.pid})`, [asPeer(p)], port)}${runReport(port)}${watchNotes()}`, true);
          }
          const saveErr = mask ? await recordPeer(port, run, p.n, mask, lane ? { entry: srv, config } : undefined) : undefined;
          if (saveErr) {
            await finishWatches();
            return text(`${warn}${failedCheck("Peer not joined", saveErr, [asPeer(p)], port)}${runReport(port)}${watchNotes()}`, true);
          }
          const { joined, dropped } = await raceWatches(waitJoins(port, log, offset, before + 1, [p], srv.proc.pid, a.joinTimeoutSec, watchSignal(), true));
          await finishWatches();
          const bePeer = joined ? beAfter([p.pid]) : { ok: true as const, n: 0 };
          if (!bePeer.ok) {
            return text(`${warn}${failedCheck("Peer not joined", bePeer.why, [asPeer(p)], port)}${runReport(port)}${watchNotes()}`, true);
          }
          const stopped = joined ? "" : leftRunning([asPeer(p)], port);
          return text(
            warn +
              (joined
                ? `**Peer ${p.n} joined** (PID ${p.pid}): players connected ${before + 1}.\n${beOff(bePeer.n, "the client was not running")}`
                : `**Peer ${p.n} did not join**${dropped.length ? "" : notJoined()} (PID ${p.pid}): players connected ${playersConnected(readFileSync(log, "utf-8"))}.${dropped.length ? `\n${dupLine(p)}` : ""}${stopped}`) +
              `\nCommand: ArmaReforgerSteamDiag.exe ${p.args.join(" ")}${mask ? `\nCPU: peer ${p.n} ${hex(mask)} applied, BelowNormal` : ""}\n${launchReceipt(p.inst)}` + runReport(port) + watchNotes(),
            !joined
          );
        }

        if (a.action === "status") {
          const entries = mine(a.port ? portDir(a.port) : MISSION_ROOT);
          const ports = existsSync(MISSION_ROOT) ? readdirSync(MISSION_ROOT).filter((d) => /^\d+$/.test(d) && (!a.port || d === String(a.port))) : [];
          const rows = ports.map((port) => {
            const log = resolveLogFile({ dir: join(MISSION_ROOT, port, "server"), file: "console" });
            const t = log ? readFileSync(log, "utf-8") : "";
            const players = `, players connected ${playersConnected(t)}`;
            const game = GAME_STATE.test(t) ? `online, GAME reached${players}` : ONLINE.test(t) ? `online, no GAME state yet${players}` : "not online";
            const live = entries.filter((e) => e.file && isUnder(e.file, join(MISSION_ROOT, port)));
            const r = readRun(Number(port));
            const deps = r?.deps?.length;
            const depsNote = (deps ? `, dependencies from the Workshop cache: ${deps}` : "") + (r?.dropped ? `, peers dropped as duplicate identity in the last start: ${r.dropped}` : "");
            return (live.some((e) => e.inst?.kind !== "client")
              ? `- port ${port}: ${live.length} process(es) running, ${game}${depsNote}${log ? `, log ${log}` : ""}`
              : live.length ? `- port ${port}: server not running, ${live.length} peer process(es) still running; last run was ${game}${depsNote}${log ? `, log ${log}` : ""}`
              : `- port ${port}: nothing running; last run was ${game}${depsNote}${log ? `, log ${log}` : ""}`) + runReport(Number(port));
          });
          return text(`**mission_server**\n${rows.length ? rows.join("\n") : a.port ? `No run on port ${a.port}.` : "No runs yet."}${entries.length ? `\n\n${instanceTable(entries)}` : ""}`);
        }

        const entries = await laneMine(config, a.port ? portDir(a.port) : MISSION_ROOT);
        const plan = planStop(entries, { adoptOrphans: a.adoptOrphans, roots: [MISSION_ROOT], netApiPort: config.workbenchPort });
        const { stop } = plan;
        const left = leftAloneLine(plan);
        const notEnded = notEndedLine([...plan.orphans.filter((e) => e.inst?.kind === "client"), ...plan.orphans.filter((e) => e.inst?.kind !== "client")], (e) => `${e.inst?.name} (PID ${e.proc.pid})`);
        if (lane) {
          const other = entries.filter((e) => e.inst?.netApiPort !== config.workbenchPort);
          const otherPorts = [...new Set(other.map((e) => e.inst?.port))].map((p) => `${p ?? "no port"} (PID ${other.filter((e) => e.inst?.port === p).map((e) => e.proc.pid).join(", ")})`);
          const note = otherPorts.length ? `\nLeft alone on another lane: ${otherPorts.join(", ")}.` : "";
          if (a.port && other.length) return text(`**Stop refused**: port ${a.port} belongs to another lane.${note}`, true);
          const stopLock = await takeGameStart();
          if (stopLock === "busy") return text(`Game start lock is busy. Nothing was stopped.${note}`, true);
          lock = stopLock;
          const skipped = entries.filter((e) => !stop.includes(e) && e.inst?.netApiPort === config.workbenchPort && e.inst.ownerPid === OWNER.pid);
          const lines = skipped.map((e) => `PID ${e.proc.pid}: ${leftIdentity(e.proc.pid, e.inst?.created)}`);
          let ended = 0;
          const ordered = [...stop].sort((a, b) => Number(a.inst?.kind === "server") - Number(b.inst?.kind === "server"));
          for (const e of ordered) {
            if (!lock.alive()) {
              lines.push(`PID ${e.proc.pid}: the game start lock ended; left alone`);
              continue;
            }
            stopping.add(e.proc.pid);
            const result = await stopGameEntry(e, config, true, 0);
            if (wasEnded(result)) ended++;
            lines.push(`PID ${e.proc.pid}: ${result}`);
          }
          return lines.length
            ? text(`**Stopped ${ended} of ${lines.length}**:\n${lines.join("\n")}${notEnded}${note}${left}`, ended !== lines.length || plan.orphans.length > 0)
            : text(`No mission_server process of this MCP session is running.${notEnded}${note}${left}`, plan.orphans.length > 0);
        }

        if (!stop.length) return text(`No mission_server process of this MCP session is running.${notEnded}${left}`, plan.orphans.length > 0);
        const order = [...stop.filter((e) => e.inst?.kind === "client"), ...stop.filter((e) => e.inst?.kind !== "client")];
        const res: Ended[] = [];
        for (const e of order) {
          stopping.add(e.proc.pid);
          res.push(await endEntry(e, true));
        }
        const of = (r: Ended) => order.filter((_, i) => res[i] === r);
        const names = (r: Ended) => of(r).map((e) => `${e.inst?.name} (PID ${e.proc.pid})`).join(", ");
        const line = (r: Ended, what: string) => (of(r).length ? `\n${what}: ${names(r)}` : "");
        return text(
          `**Stopped ${of("stopped").length} of ${order.length}**${of("stopped").length ? `: ${names("stopped")}` : ""}` +
            line("exited", "Had already exited") + line("changed", "Not stopped (launch record changed)") +
            (of("running").length ? `\nStill running: ${of("running").map((e) => e.proc.pid).join(", ")}` : "") + notEnded + left,
          !!(of("running").length || of("changed").length || plan.orphans.length)
        );
      } catch (e) {
        return text(`mission_server failed: ${e instanceof Error ? e.message : String(e)}`, true);
      } finally {
        guard?.stop();
        for (const watch of watches) watch.stop();
        lock?.close();
      }
    }
  );
}
