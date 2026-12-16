import { isAbsolute, join } from "node:path";
import type { Config } from "../config.js";
import { refusedArg } from "../utils/process.js";
import { checkExtra, isMissionHeader, parseHexMask, peerArgs, serverArgs } from "./mission-server.js";

type Lane = "W1" | "W2" | "W3" | "W4" | "none";
type ClientWindow = "minimised" | "fullscreen";

export interface MissionRunArgs {
  lane: Lane;
  world: string;
  missionHeader?: string;
  stack?: string;
  addonsDirs?: string[];
  clients: number;
  clientWindow?: ClientWindow;
  grants: number[];
  serverExtraArgs?: string[];
  clientExtraArgs?: string[];
  port?: number;
  serverTimeoutSec?: number;
  joinTimeoutSec?: number;
  holdSec?: number;
}

export interface CheckedArgs extends MissionRunArgs {
  clientWindow: ClientWindow;
  serverExtraArgs: string[];
  clientExtraArgs: string[];
  serverTimeoutSec: number;
  joinTimeoutSec: number;
  holdSec: number;
  serverExe: string;
  clientExe: string;
  deadlineMs: number;
}

const integer = (n: number, min: number, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= min && n <= max;
const TEARDOWN_GRACE_MS = 5_000;
const DEFINE = "-scrDefine";

function extraError(extra: string[]): string | undefined {
  if (!Array.isArray(extra) || extra.some((t) => typeof t !== "string")) return "expected a list of tokens";
  const bad = checkExtra(extra);
  if (bad) return bad;
  for (let i = 0; i < extra.length; i++) {
    const t = extra[i];
    if (t === DEFINE) {
      const value = extra[i + 1];
      if (!value || /^[-/]|[,=\s]/.test(value)) return `${DEFINE} needs a name, got ${JSON.stringify(value)}`;
    } else if (/^[-/]+scr_?define/i.test(t) || refusedArg([t], /^-(?:window|scr_?define.*)$/i) || /['\x00-\x1f]/.test(t)) {
      return `refused token ${JSON.stringify(t)}`;
    }
  }
}

export function checkArgs(args: MissionRunArgs, config: Pick<Config, "lane" | "profile" | "serverPath" | "gamePath">): CheckedArgs | string {
  const lane = config.lane ?? "none";
  if (!/^(?:W[1-4]|none)$/.test(args.lane) || args.lane !== lane) return `lane ${args.lane} is not allowed for configured lane ${lane}`;
  if (typeof args.world !== "string" || !isAbsolute(args.world) || !/\.ent$/i.test(args.world) || /[",\x00-\x1f]/.test(args.world)) {
    return `world must be an absolute .ent path: ${args.world}`;
  }
  if (args.missionHeader !== undefined && !isMissionHeader(args.missionHeader)) return `missionHeader must be {GUID}path.conf: ${args.missionHeader}`;
  if (args.stack !== undefined && (!/^[\w.-]+$/.test(args.stack) || args.stack === "." || args.stack === "..")) return `invalid stack name: ${args.stack}`;
  if (args.stack !== undefined && args.addonsDirs !== undefined) return "stack and addonsDirs cannot be used together";
  if (args.addonsDirs !== undefined && (!Array.isArray(args.addonsDirs) || args.addonsDirs.some((d) => typeof d !== "string"))) {
    return "addonsDirs must be a list of paths";
  }
  if (!integer(args.clients, 0, 4)) return "clients must be an integer from 0 to 4";
  const { clientWindow = "minimised", serverExtraArgs = [], clientExtraArgs = [], serverTimeoutSec = 180, joinTimeoutSec = 120, holdSec = 30 } = args;
  if (clientWindow !== "minimised" && clientWindow !== "fullscreen") return "clientWindow must be minimised or fullscreen";
  if (clientWindow === "fullscreen" && config.profile !== undefined) return "fullscreen is not allowed in profile sessions";
  if (!Array.isArray(args.grants) || !integer(args.grants.length, 1, 5) || args.grants.some((id) => !integer(id, 1))
    || new Set(args.grants).size !== args.grants.length) return "grants must be 1 to 5 distinct positive grant IDs";
  for (const [name, tokens] of [["serverExtraArgs", serverExtraArgs], ["clientExtraArgs", clientExtraArgs]] as const) {
    const why = extraError(tokens);
    if (why) return `${name}: ${why}`;
  }
  if (args.port !== undefined && !integer(args.port, 1024, 65535)) return "port must be an integer from 1024 to 65535";
  for (const [name, value, min] of [["serverTimeoutSec", serverTimeoutSec, 10], ["joinTimeoutSec", joinTimeoutSec, 1], ["holdSec", holdSec, 5]] as const) {
    if (!integer(value, min, 600)) return `${name} must be an integer from ${min} to 600`;
  }
  return {
    lane: args.lane, world: args.world, missionHeader: args.missionHeader, stack: args.stack, addonsDirs: args.addonsDirs?.slice(),
    clients: args.clients, clientWindow, grants: args.grants.slice(), port: args.port, serverTimeoutSec, joinTimeoutSec, holdSec,
    serverExtraArgs: serverExtraArgs.slice(), clientExtraArgs: clientExtraArgs.slice(),
    serverExe: join(config.serverPath, "ArmaReforgerServerDiag.exe"), clientExe: join(config.gamePath, "ArmaReforgerSteamDiag.exe"),
    deadlineMs: (serverTimeoutSec + joinTimeoutSec + holdSec) * 1000 + TEARDOWN_GRACE_MS,
  };
}

const SLOT_MASKS = { C1: 0x000C, C2: 0x0030, C3: 0x00C0, C4: 0x0300, C5: 0x0C00, C6: 0x3000, C7: 0xC000 } as const;
type Slot = keyof typeof SLOT_MASKS;
type GrantSlot = { id: number; slot: Slot; mask: number };
type Grant = { id: number; session: string; slots: Slot[]; mask: number; until: number; expired: boolean };
type LockProcess = { pid: number; affinity: number | null; start: number | null; heldBy?: number };
export interface LockStatus {
  head: "HELD" | "FREE" | "UNACCOUNTED";
  grants: Grant[];
  processes: LockProcess[];
}

const TIME = String.raw`\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)`;
const HELD = new RegExp(String.raw`^(C[1-7]|W[1-9]\d{0,2}) held, id (\d+): (C[1-7](?:\+C[1-7])?|W[1-9]\d{0,2})(?: mask (0x[0-9A-F]{4}))? held by (.+) \(([^()]+)\) until (${TIME})( EXPIRED)?$`);
const PROCESS = new RegExp(String.raw`^process .+? (\d+) \((?:server|client|unverified|(?:workbench|crashreporter), lane (?:W[1-9]\d{0,2}|unknown))\), start (${TIME}|unreadable), affinity (0x[0-9A-F]{4,16}|unreadable), path .+: (?:held by id (\d+)|UNACCOUNTED(?: \(.+\))?|(?:STALE )?CrashReporter \d+ \(parent (?:\d+|unknown) (?:gone|unverified)\))$`);
const QUEUE = new RegExp(String.raw`^queue (workbench|server) [1-9]\d*: id [1-9]\d* .+ \([^()]+\) for ".+", last WAIT (${TIME})(?:, lane (W[1-9]\d{0,2}))?$`);

function lockTime(text: string): number {
  const local = text.slice(0, 19).replace(" ", "T");
  const time = Date.parse(`${local}${text.slice(20)}`);
  const calendar = new Date(`${local}Z`);
  return Number.isFinite(time) && Number.isFinite(+calendar) && calendar.toISOString() === `${local}.000Z` ? time : NaN;
}

export function parseLockStatus(text: string): LockStatus | string {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  const [first, freeze] = lines;
  const head = first === "HELD" || first === "FREE" ? first
    : /^UNACCOUNTED: (?:\S+ \d+)(?: \S+ \d+)*$/.test(first) ? "UNACCOUNTED" : undefined;
  if (first === "FROZEN" || freeze?.startsWith("freeze: FROZEN")) return "lock status is FROZEN";
  if (!head || !/^freeze: not frozen(?:, lifted at line [1-9]\d*: .+)?$/.test(freeze ?? "")) return "lock status unreadable: expected v2 header and freeze line";
  if (!/^free RAM: \d+\.\d GB$/.test(lines.at(-1) ?? "")) return "lock status unreadable: expected RAM footer and a complete process scan";

  const occupied = new Set<string>();
  const lanes = new Map<string, number | undefined>();
  const ports = new Map<string, number>();
  const workbenchIds = new Set<number>();
  const grants = new Map<number, Grant & { label: string; holder: string; untilText: string; seen: Slot[] }>();
  const processes = new Map<number, LockProcess>();
  let noProcesses = false;
  const unreadable = (i: number) => `lock status unreadable or contradictory at line ${i + 1}`;
  for (let i = 2; i < lines.length - 1; i++) {
    const line = lines[i];
    const held = HELD.exec(line);
    const free = /^(C[1-7]|W[1-9]\d{0,2}) free \((?:mask (0x[0-9A-F]{4})|NET API port (\d+))\)$/.exec(line);
    const port = /^port (\d+) \((W[1-9]\d{0,2})\): (?:free|PID (\d+))$/.exec(line);
    const proc = PROCESS.exec(line);
    const stub = /^test stub \(MCP suite\): .+ (\d+)$/.exec(line);
    const queue = QUEUE.exec(line);
    if (held || free) {
      const slot = (held ?? free)![1];
      if (occupied.has(slot)) return unreadable(i);
      occupied.add(slot);
      if (slot.startsWith("W")) {
        if (free && (free[2] || !integer(Number(free[3]), 1, 65535))) return unreadable(i);
        if (held) {
          const id = Number(held[2]);
          if (held[3] !== slot || held[4] || !integer(id, 1) || !Number.isFinite(lockTime(held[7]))
            || workbenchIds.has(id) || grants.has(id)) return unreadable(i);
          workbenchIds.add(id);
        }
        lanes.set(slot, free ? Number(free[3]) : undefined);
        continue;
      }
      const cpu = slot as Slot;
      if (free) {
        if (parseHexMask(free[2]) !== SLOT_MASKS[cpu]) return unreadable(i);
        continue;
      }
      const [, , idText, label, maskText, holder, session, untilText, expiry] = held!;
      const id = Number(idText);
      const slots = label.split("+") as Slot[];
      const mask = parseHexMask(maskText);
      const until = lockTime(untilText);
      if (!integer(id, 1) || workbenchIds.has(id) || !slots.includes(cpu) || (slots.length === 2 && slots[0] >= slots[1])
        || !Number.isFinite(until) || mask !== slots.reduce((m, s) => m | SLOT_MASKS[s], 0)) return unreadable(i);
      const old = grants.get(id);
      if (old && (old.label !== label || old.holder !== holder || old.session !== session || old.untilText !== untilText || old.expired !== !!expiry)) return unreadable(i);
      if (old) old.seen.push(cpu);
      else grants.set(id, { id, session, slots, mask, until, expired: !!expiry, label, holder, untilText, seen: [cpu] });
    } else if (port) {
      if (ports.has(port[2]) || !integer(Number(port[1]), 1, 65535) || (port[3] && !integer(Number(port[3]), 1, 0xffffffff))) return unreadable(i);
      ports.set(port[2], Number(port[1]));
    } else if (proc || stub) {
      const pid = Number((proc ?? stub)![1]);
      const start = proc && proc[2] !== "unreadable" ? lockTime(proc[2]) : null;
      const affinity = proc && proc[3] !== "unreadable" ? Number(proc[3]) : null;
      const heldBy = proc?.[4] ? Number(proc[4]) : undefined;
      if (noProcesses || processes.has(pid) || !integer(pid, 1, 0xffffffff) || (start !== null && !Number.isFinite(start))
        || (affinity !== null && !integer(affinity, 1)) || (heldBy !== undefined && !integer(heldBy, 1))) return unreadable(i);
      processes.set(pid, { pid, affinity, start, heldBy });
    } else if (line === "processes: none" && !noProcesses && !processes.size) {
      noProcesses = true;
    } else if (!(queue && Number.isFinite(lockTime(queue[2])) && (queue[1] === "workbench") === !!queue[3])
      && !/^end STALE CrashReporter \d+ \(parent \d+ gone\) before relaunching (?:W[1-9]\d{0,2}|any lane)$/.test(line)) {
      return unreadable(i);
    }
  }
  const heldCount = grants.size + workbenchIds.size;
  if ((!noProcesses && !processes.size) || !Object.keys(SLOT_MASKS).every((s) => occupied.has(s))
    || ports.size !== lanes.size || [...lanes].some(([w, port]) => !ports.has(w) || (port !== undefined && ports.get(w) !== port))
    || (head === "HELD" && !heldCount) || (head === "FREE" && heldCount)
    || [...grants.values()].some((g) => g.seen.length !== g.slots.length)
    || [...processes.values()].some((p) => p.heldBy !== undefined && !grants.has(p.heldBy) && !workbenchIds.has(p.heldBy))) {
    return "lock status unreadable or contradictory: incomplete slots, processes or ports, or inconsistent grants";
  }
  return {
    head,
    grants: [...grants.values()].map(({ id, session, slots, mask, until, expired }) => ({ id, session, slots, mask, until, expired })),
    processes: [...processes.values()],
  };
}

export function checkGrants(status: LockStatus, session: string, grantIds: readonly number[], needSlots: number, deadline: number): GrantSlot[] | string {
  if (!session || !Number.isFinite(deadline) || !integer(needSlots, 1, 5) || new Set(grantIds).size !== grantIds.length) return "invalid grant check";
  const slots: GrantSlot[] = [];
  for (const id of grantIds) {
    const g = status.grants.find((grant) => grant.id === id);
    if (!g) return `grant ${id} has no server slots`;
    if (g.session !== session) return `grant ${id} is held by another session`;
    if (g.expired) return `grant ${id} is EXPIRED`;
    if (g.until <= deadline) return `grant ${id} ends at or before the run deadline`;
    if (status.processes.some((p) => p.heldBy === id)) return `grant ${id} is in use`;
    for (const slot of g.slots) slots.push({ id, slot, mask: SLOT_MASKS[slot] });
  }
  return slots.length < needSlots ? `need ${needSlots} server slots; only ${slots.length} available` : slots.slice(0, needSlots);
}

type PortProbe = (port: number) => string | undefined | Promise<string | undefined>;
export interface PortProbes {
  serverAddr: PortProbe;
  clientAddr: PortProbe;
  liveRecords: PortProbe;
  udpBind: PortProbe;
}

export async function pickPort(explicit: number | undefined, probes: PortProbes): Promise<number | string> {
  if (explicit !== undefined && !integer(explicit, 1024, 65535)) return "invalid explicit port";
  for (let port = explicit ?? 2521; port <= (explicit ?? 2720); port++) {
    let holder: string | undefined;
    for (const probe of [probes.serverAddr, probes.clientAddr, probes.liveRecords, probes.udpBind]) {
      try {
        holder = await probe(port);
      } catch {
        return `port ${port} could not be verified by a port probe`;
      }
      if (holder) break;
    }
    if (!holder) return port;
    if (explicit !== undefined) return `port ${port} is busy: ${holder}`;
  }
  return "no free loopback port from 2521 to 2720";
}

export interface Resolved {
  gproj: string;
  world: string;
  header?: string;
  addonsDirs: string[];
  addons: string[];
  port: number;
  runDir: string;
  grants: GrantSlot[];
  stack?: { name: string; hash: string; mounted: string };
}

type PlannedPeer = {
  role: "server" | "client";
  n: number;
  exe: string;
  argv: readonly string[];
  mask: number;
  grantId: number;
  profile: string;
  window: "hidden" | ClientWindow;
};
export interface RunPlan {
  lane: Lane;
  port: number;
  runDir: string;
  deadlineMs: number;
  peers: PlannedPeer[];
}

export function buildPlan(checked: CheckedArgs, resolved: Resolved): RunPlan | string {
  const { port, runDir, grants } = resolved;
  const needed = checked.clients + 1;
  if (grants.length !== needed || new Set(grants.map((g) => g.slot)).size !== needed
    || grants.some((g) => !SLOT_MASKS[g.slot] || g.mask !== SLOT_MASKS[g.slot] || !checked.grants.includes(g.id))) return "resolved slots do not match the checked grants and peer count";
  if (!integer(port, 1024, 65535) || (checked.port !== undefined && port !== checked.port)) return "resolved port does not match the requested port";
  const peers: PlannedPeer[] = [];
  for (const [n, grant] of grants.entries()) {
    const label = n === 0 ? "server" : `client${n}`;
    const profile = join(runDir, label);
    const window = n === 0 ? "hidden" : checked.clientWindow;
    const base = n === 0 ? serverArgs(resolved, profile) : peerArgs(resolved, profile);
    const displayArgs = window === "fullscreen" ? base.filter((t, i) => i < 6 || (t !== "-window" && t !== "-nofocus")) : base;
    const argv = Object.freeze([...displayArgs, DEFINE, "ENABLE_DIAG", ...(n === 0 ? checked.serverExtraArgs : checked.clientExtraArgs)]);
    const defines = argv.flatMap((token, i) => token === DEFINE ? [argv[i + 1] ?? "(missing value)"] : []);
    if (defines.length !== 1 || defines[0] !== "ENABLE_DIAG") {
      return `${label} defines: ${defines.join(", ") || "(missing)"}; expected exactly one ENABLE_DIAG. Diag server and clients must compile the same script defines, and only one -scrDefine ENABLE_DIAG per peer is verified; a mismatch makes the server refuse the join with script protocol checksum does not match.`;
    }
    peers.push({ role: n === 0 ? "server" : "client", n, exe: n === 0 ? checked.serverExe : checked.clientExe, argv, mask: grant.mask, grantId: grant.id, profile, window });
  }
  return { lane: checked.lane, port, runDir, deadlineMs: checked.deadlineMs, peers };
}
