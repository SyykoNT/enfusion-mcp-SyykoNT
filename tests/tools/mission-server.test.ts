import { describe, it, expect, onTestFinished, vi, beforeEach, afterEach } from "vitest";
import { appendFileSync, chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

const home = await vi.hoisted(async () => {
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-ms-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});

const fsReads = vi.hoisted(() => ({ paths: undefined as string[] | undefined }));
vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  const track = <T extends (...args: never[]) => unknown>(fn: T): T => new Proxy(fn, {
    apply(target, self, args) {
      fsReads.paths?.push(String(args[0]));
      return Reflect.apply(target, self, args);
    },
  });
  return { ...actual, existsSync: track(actual.existsSync), lstatSync: track(actual.lstatSync),
    readdirSync: track(actual.readdirSync), readFileSync: track(actual.readFileSync) };
});

const sys = vi.hoisted(() => ({
  servers: [] as { pid: number; ppid: number; cmd: string; created: number }[],
  clients: [] as { pid: number; ppid: number; cmd: string; created: number }[],
  killed: [] as number[],
  spawned: [] as string[][],
  onSpawn: undefined as undefined | ((args: string[], pid: number) => void),
  pids: [] as number[],
  limited: [] as [number, number][],
  killFlags: [] as (boolean | undefined)[][],
  signals: [] as [number, number, boolean][],
  sendFails: false,
  onSignal: undefined as undefined | ((pid: number) => void),
  killTakes: true,
  failPins: new Set<number>(),
  onLimit: undefined as undefined | (() => void),
  freeBytes: 64 * 2 ** 30,
  cores: 16,
  polls: 0,
  onPoll: undefined as undefined | ((n: number) => unknown),
  alive: undefined as undefined | ((pid: number) => boolean | undefined),
  sleeps: [] as number[],
  onSleep: undefined as undefined | ((ms: number) => void),
  platform: "win32",
  spawnRead: undefined as number | null | undefined,
}));
vi.mock("../../src/utils/generic-proc.js", async (orig) => {
  const actual = await orig<typeof import("../../src/utils/generic-proc.js")>();
  return { ...actual, publishGameStart: vi.fn(actual.publishGameStart), takeGameStart: (await import("../helpers/game-start.js")).fakeStart, gameCollision: async () => undefined };
});

vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  const stubs = { freemem: () => sys.freeBytes, availableParallelism: () => sys.cores, platform: () => sys.platform };
  return { ...actual, ...stubs, default: { ...actual, ...stubs } };
});
const shown = vi.hoisted(() => ({ abort: undefined as AbortController | undefined, popup: undefined as object | undefined }));
vi.mock("../../src/watchdog/popups.js", async (orig) => {
  const m = await orig<typeof import("../../src/watchdog/popups.js")>();
  return { ...m, untilPopup: (...a: Parameters<typeof m.untilPopup>) => shown.abort ? { signal: shown.abort.signal, popup: () => shown.popup, stop: () => {} } : m.untilPopup(...a) };
});
const exeOf = vi.hoisted(() => new Map<number, string>());
vi.mock("../../src/utils/logwatch.js", async (orig) => (await import("../helpers/addons-loaded.js")).addonsLoaded(orig));
vi.mock("../../src/utils/process.js", async (orig) => {
  const mocks = {
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  serverProcesses: () => sys.servers.filter((p) => !sys.killed.includes(p.pid)),
  clientProcesses: () => sys.clients.filter((p) => !sys.killed.includes(p.pid)),
  launchProcessSnapshot: async () => [],
  processInfo: (pid: number) => {
    if (sys.killed.includes(pid)) return undefined;
    const p = [...sys.servers, ...sys.clients].find((c) => c.pid === pid);
    const exe = exeOf.get(pid);
    return p && exe ? { ...p, cmd: p.cmd.replace(/^\S+/, `"${exe}"`) } : p;
  },
  killPids: (pids: number[], force?: boolean, tree?: boolean) => {
    sys.killFlags.push([force, tree]);
    if (!sys.killTakes) return 0;
    const all = [...pids];
    if (tree) for (let i = 0; i < all.length; i++) for (const c of [...sys.servers, ...sys.clients]) if (c.ppid === all[i] && !all.includes(c.pid)) all.push(c.pid);
    return sys.killed.push(...all);
  },
  isAlive: (pid: number) => sys.alive?.(pid) ?? !sys.killed.includes(pid),
  isHeld: (pid: number, created?: number) => {
    const p = [...sys.servers, ...sys.clients].find((c) => c.pid === pid);
    return !!p && !sys.killed.includes(pid) && (created === undefined || p.created === created);
  },
  signalHeld: (pid: number, created: number, force: boolean) => {
    const p = [...sys.servers, ...sys.clients].find((c) => c.pid === pid);
    if (!p || sys.killed.includes(pid) || p.created !== created) return false;
    sys.signals.push([pid, created, force]);
    if (sys.sendFails) return false;
    if (sys.killTakes) sys.killed.push(pid);
    sys.onSignal?.(pid);
    return true;
  },
  findPids: () => [],
  spawnDetached: (exe: string, args: string[], _cwd?: string, _log?: string, id?: { created?: number }) => {
    const pid = sys.pids.shift() ?? 99999;
    exeOf.set(pid, exe);
    sys.spawned.push(args);
    sys.onSpawn?.(args, pid);
    const read = sys.spawnRead === undefined ? [...sys.servers, ...sys.clients].find((c) => c.pid === pid)?.created : sys.spawnRead ?? undefined;
    if (id && read !== undefined) id.created = read;
    return pid;
  },
  limitProcess: (pid: number, mask: number) => (sys.limited.push([pid, mask]), sys.onLimit?.(), !sys.failPins.has(pid)),
  sleep: async (ms: number) => {
    if (ms === 500) {
      sys.polls++;
      const held = sys.onPoll?.(sys.polls);
      if (held instanceof Promise) await held;
    } else {
      sys.sleeps.push(ms);
      sys.onSleep?.(ms);
    }
  },
  };
  return mocks;
});

const { planRun, serverArgs, peerArgs, checkExtra, cpuMasks, joinMask, peerProblems, playersConnected, droppedAsDuplicate, registerMissionServer, fillDeps, clearDeps, MISSION_ROOT, SETTLE_MS, DUP_WARNING } = await import("../../src/tools/mission-server.js");
import type { Run } from "../../src/tools/mission-server.js";
const { SERVER_DOWNLOAD_DIR } = await import("../../src/config.js");
const PROC_WATCH_DIR = join(home, ".enfusion-mcp", "watch", "proc");
const { publishGameStart } = await import("../../src/utils/generic-proc.js");
const { INSTANCE_FILE, OWNER, pidInstanceFile, readInstance } = await import("../../src/utils/instances.js");
const AFTER_OWNER = OWNER.startedAt + 1000;
const NOT_THE_SPAWNED = [["X2: created 1 s after the recorded time", 1000], ["X3: created 1 ms after the recorded time", 1], ["X4: the creation time could not be read at the spawn", null]] as const;
const SPAWN_AT = AFTER_OWNER + 5000;
function notTheSpawned(delta: number | null) {
  sys.spawnRead = delta === null ? null : SPAWN_AT;
  sys.onSpawn = (_args, pid) => void sys.servers.push({ pid, ppid: 1, cmd: "x.exe", created: SPAWN_AT + (delta ?? 0) });
}
const { registerServer } = await import("../../src/tools/server.js");
const { registerGame } = await import("../../src/tools/game.js");
const { registerMod } = await import("../../src/tools/mod.js");
const { logRoots } = await import("../../src/tools/log-watch.js");
const { probe } = await import("../../src/utils/battleye.js");
const { isAlive } = await import("../../src/utils/process.js");

type Result = { content: { text: string }[]; isError?: boolean };
const VME_LOG = [
  "Log C:/x/logs_2026-11-09_12-14-01/console.log started at 2026-11-09 12:14:01 (2026-11-09 17:14:01 UTC)",
  "12:14:03.000 DEFAULT      : Entered online game state.",
  "12:14:18.032 SCRIPT    (E): Virtual Machine Exception",
  "",
  "Reason: NULL pointer to instance",
  "",
  "Class:      'SCR_CampaignMilitaryBaseComponent'",
  "Function: 'OnAllBasesInitialized'",
  "Stack trace:",
  "Scripts/Game/Components/Locations/SCR_CampaignMilitaryBaseComponent.c:2357 Function OnAllBasesInitialized",
  "Scripts/Game/Campaign/SCR_CampaignMilitaryBaseManager.c:274 Function OnAllBasesInitialized",
  "Scripts/Game/GameMode/SCR_GameModeCampaign.c:610 Function Start",
  "Scripts/Game/GameMode/SCR_GameModeCampaign.c:946 Function OnGameStart",
  "12:14:19.000 ENGINE       : after the first block",
  "12:14:40.500 SCRIPT    (E): Virtual Machine Exception",
  "Reason: Division by zero",
  "Class:      'SCR_Other'",
  "Function: 'Tick'",
  "Stack trace:",
  "Scripts/Game/SCR_Other.c:12 Function Tick",
  "12:14:41.000 ENGINE       : after the second block",
].join("\r\n");
const CRASH_LOG = Array.from({ length: 60 }, (_, i) => (i === 4 ? "Reason: Access violation" : `crash-line-${i + 1}`)).join("\n");
const expectReport = (t: string) => {
  expect(t).toContain("**Script exceptions in this run: 2**");
  expect(t).toContain("Reason: NULL pointer to instance\nClass: SCR_CampaignMilitaryBaseComponent\nFunction: OnAllBasesInitialized\nScripts/Game/Components/Locations/SCR_CampaignMilitaryBaseComponent.c:2357 Function OnAllBasesInitialized");
  expect(t).toMatch(/\*\*crash\.log\*\* [^\n]*crash\.log\n```\n(?:[^\n]*\n)*Reason: Access violation\n/);
  expect(t).toContain("crash-line-40\n");
  expect(t).not.toContain("crash-line-41");
};
const expectClean = (t: string) => {
  expect(t).not.toContain("Script exceptions in this run");
  expect(t).not.toContain("**crash.log**");
};

const expectNothingEnded = (alive: number[]) => {
  expect(sys.killFlags).toEqual([]);
  expect(sys.signals).toEqual([]);
  expect(sys.killed).toEqual([]);
  for (const pid of alive) expect(isAlive(pid), `PID ${pid} still runs`).toBe(true);
};
const plantChild = (parent: number) => void sys.clients.push({ pid: 9000 + parent, ppid: parent, cmd: "planted-child.exe", created: Date.now() });
const runFiles = (port: number) =>
  Object.fromEntries(["run.json", "server", "peer1", "peer2"].map((f) => {
    const file = join(MISSION_ROOT, String(port), f === "run.json" ? f : join(f, INSTANCE_FILE));
    return [f, existsSync(file) ? readFileSync(file, "utf-8") : null];
  }));
const expectEndsNothing = (r: Result, port: number, alive: number[], before: ReturnType<typeof runFiles>, spawns: number, lines: string[]) => {
  expect(r.isError).toBe(true);
  expect(sys.killFlags).toEqual([]);
  expect(sys.killed).toEqual([]);
  expect(sys.spawned).toHaveLength(spawns);
  for (const pid of alive) expect(isAlive(pid), `PID ${pid} still runs`).toBe(true);
  expect(before["run.json"]).not.toBeNull();
  expect(before.server).not.toBeNull();
  expect(runFiles(port)).toEqual(before);
  const text = r.content[0].text.replaceAll(home, "");
  expect(text.split("\n").slice(0, lines.length)).toEqual(lines);
  expect(text).not.toMatch(/stopped|ended/i);
};

function addon() {
  const root = mkdtempSync(join(tmpdir(), "emcp-ms-"));
  const dir = join(root, "Test Mission");
  mkdirSync(join(dir, "Worlds", "Map"), { recursive: true });
  mkdirSync(join(dir, "Missions", "Map"), { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), 'GameProject {\n ID "TestMission"\n GUID "1111111111111111"\n}\n');
  const world = join(dir, "Worlds", "Map", "Me_TVT_Test.ent");
  writeFileSync(world, "");
  writeFileSync(join(dir, "Missions", "Map", "Me_1102_TVT1_Test.conf"), 'SCR_MissionHeader {\n World "{AA800BA35E7062AE}Worlds/Map/Me_TVT_Test.ent"\n}');
  writeFileSync(join(dir, "Missions", "Map", "Me_1102_TVT1_Test.conf.meta"), 'MetaFileClass {\n Name "{1234567890ABCDEF}Missions/Map/Me_1102_TVT1_Test.conf"\n}');
  return { root, dir, world };
}
const config = (projectPath: string) => ({ projectPath, serverPath: home, gamePath: home }) as unknown as Config;
mkdirSync(join(home, "addons", "data"), { recursive: true });
writeFileSync(join(home, "addons", "data", "ArmaReforger.gproj"), 'GameProject {\n ID "ArmaReforger"\n GUID "58D0FB3206B6F859"\n}\n');

beforeEach(() => {
  vi.mocked(publishGameStart).mockClear();
  sys.servers = [];
  sys.clients = [];
  sys.killed = [];
  sys.killFlags = [];
  sys.signals = [];
  sys.sendFails = false;
  sys.onSignal = undefined;
  sys.killTakes = true;
  sys.spawned = [];
  sys.onSpawn = undefined;
  sys.pids = [];
  sys.limited = [];
  sys.failPins = new Set();
  sys.onLimit = undefined;
  sys.freeBytes = 64 * 2 ** 30;
  sys.cores = 16;
  sys.polls = 0;
  sys.onPoll = undefined;
  sys.alive = undefined;
  sys.sleeps = [];
  sys.onSleep = undefined;
  sys.platform = "win32";
  sys.spawnRead = undefined;
});
afterEach(() => {
  expect(PROC_WATCH_DIR.startsWith(home), "the delete below must never reach the real home").toBe(true);
  rmSync(PROC_WATCH_DIR, { recursive: true, force: true });
});

describe("mission_server run plan and command lines", () => {
  it("builds the server and peer command lines: header as -server {GUID}path, our port, absolute profiles", () => {
    const t = addon();
    const run = planRun({ world: t.world, port: 2521 }, config(join(t.root, "elsewhere")), () => join(t.root, "Docs", "My Games"));
    if (typeof run === "string") throw new Error(run);
    expect(run).toMatchObject({ world: "Worlds/Map/Me_TVT_Test.ent", header: "{1234567890ABCDEF}Missions/Map/Me_1102_TVT1_Test.conf", addons: ["TestMission"], gproj: join(t.dir, "addon.gproj") });
    expect(run.addonsDirs).toEqual([t.root]);
    const profile = join(MISSION_ROOT, "2521", "server");
    expect(serverArgs(run, profile, ["-jobsysShortWorkerCount", "2"])).toEqual([
      "-gproj", join(t.dir, "addon.gproj"), "-server", "{1234567890ABCDEF}Missions/Map/Me_1102_TVT1_Test.conf",
      "-addonsDir", t.root, "-addons", "TestMission", "-addr", "127.0.0.1:2521", "-profile", profile, "-noThrow", "-maxFPS", "60", "-disableCrashReporter", "-addonDownloadDir", SERVER_DOWNLOAD_DIR, "-jobsysShortWorkerCount", "2",
    ]);
    const peer = peerArgs(run, join(MISSION_ROOT, "2521", "peer1"));
    expect(peer.slice(peer.indexOf("-client"), peer.indexOf("-client") + 2)).toEqual(["-client", "127.0.0.1:2521"]);
    expect(peer).toEqual(expect.arrayContaining(["-window", "-forceupdate", "-nofocus", "-rpl-reconnect", "-rpl-timeout-disable"]));
  });

  it("defaults -addonsDir to ENFUSION_ADDONS_DIR when it is set, adding the world's own folder only when missing", () => {
    const t = addon();
    const extra = mkdtempSync(join(tmpdir(), "emcp-ms-mods-"));
    const run = planRun({ world: t.world, port: 2521 }, { projectPath: join(t.root, "elsewhere"), addonsDir: `${t.root}, ${extra}` });
    expect(typeof run !== "string" && run.addonsDirs).toEqual([t.root, extra]);
    expect(planRun({ world: t.world, port: 2521 }, { projectPath: t.root, addonsDir: `${t.root},${join(t.root, "No Such Folder")}` })).toMatch(/existing absolute folders/);
  });

  it("refuses a found Mission Header it cannot pass, instead of starting the bare world", () => {
    const t = addon();
    const conf = join(t.dir, "Missions", "Map", "Me_1102_TVT1_Test.conf");
    renameSync(conf, join(t.dir, "Missions", "Map", "Patrol (Night).conf"));
    writeFileSync(join(t.dir, "Missions", "Map", "Patrol (Night).conf.meta"), 'MetaFileClass {\n Name "{1234567890ABCDEF}Missions/Map/Patrol (Night).conf"\n}');
    const run = planRun({ world: t.world, port: 2521 }, config(t.root));
    expect(run).toMatch(/Missions\/Map\/Patrol \(Night\)\.conf/);
    expect(run).toMatch(/missionHeader/);
    expect(planRun({ world: t.world, port: 2521, missionHeader: "{1234567890ABCDEF}Missions/Other.conf" }, config(t.root))).toMatchObject({ header: "{1234567890ABCDEF}Missions/Other.conf" });
  });

  it("refuses inputs that would break or escape the command line", () => {
    const t = addon();
    const c = config(t.root);
    expect(planRun({ world: "Worlds/Map/Me_TVT_Test.ent", port: 2521 }, c)).toMatch(/existing absolute \.ent/);
    expect(planRun({ world: t.world, port: 2521, addons: ["Test;Evil"] }, c)).toMatch(/addon IDs/);
    expect(planRun({ world: t.world, port: 2521, addonsDirs: ["D:\\My,Mods"] }, c)).toMatch(/without quotes or commas/);
    expect(planRun({ world: t.world, port: 2521, missionHeader: "{1234567890ABCDEF}Missions/../../x.conf" }, c)).toMatch(/must be a \{GUID\}path/);
    expect(planRun({ world: t.world, port: 2521, missionHeader: "Missions/Other.conf" }, c)).toMatch(/must be a \{GUID\}path/);
    expect(planRun({ world: t.world, port: 2521, missionHeader: "{1234567890ABCDEF}Missions/Other.conf" }, c)).toMatchObject({ header: "{1234567890ABCDEF}Missions/Other.conf" });
    expect(checkExtra(["-jobsysShortWorkerCount", "2"])).toBeUndefined();
    expect(checkExtra(["-PROFILE", "x"])).toMatch(/may not contain -PROFILE/);
    expect(checkExtra(['-x "y'])).toMatch(/may not contain/);
  });
});

describe("mission_server never points a server at the Workshop cache", () => {
  it("refuses -config, -addonsDir, -addonsRepair and -addonsVerify in extraArgs, in any spelling", () => {
    for (const bad of ["-config", "-addonsDir", "-addonsRepair", "-addonsVerify", "-ADDONSREPAIR", "--addonsVerify", "/addonsRepair", "-addonsVerify=1", "–addonsRepair"]) {
      expect(checkExtra([bad])).toMatch(/may not contain/);
    }
    expect(checkExtra(["-addonsRepair"])).toContain("-addonsRepair or -addonsVerify");
  });

  it("serverArgs passes -addonDownloadDir with the MCP's downloads folder; peerArgs does not", () => {
    const run = { port: 2521, gproj: "g.gproj", world: "w.ent", addonsDirs: ["a"], addons: ["x"] };
    const server = serverArgs(run, "p");
    expect(server[server.indexOf("-addonDownloadDir") + 1]).toBe(SERVER_DOWNLOAD_DIR);
    expect(peerArgs(run, "p")).not.toContain("-addonDownloadDir");
  });
});

describe("mission_server start and stop", () => {
  const tool = (c: Config) => {
    let h: (a: Record<string, unknown>) => Promise<Result> = async () => ({ content: [] });
    registerMissionServer({ registerTool: (_n: string, _d: unknown, fn: typeof h) => (h = fn) } as unknown as McpServer, c);
    return h;
  };

  it.each<[string, (folder: string) => string]>([
    ["an empty entry", () => ""],
    ["a file", (d) => join(d, "Test Mission", "addon.gproj")],
    ...(process.platform === "win32"
      ? ([
          ["a root-relative path", (d) => d.slice(2)],
          ["three leading backslashes", (d) => `\\\\${d.slice(2)}`],
        ] as [string, (folder: string) => string][])
      : []),
  ])("start refuses %s in addonsDirs before anything is spawned or written", async (_name, make) => {
    const t = addon();
    const bad = make(t.root);
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    const r = await tool(config(home))({ action: "start", world: t.world, port: 2599, peers: 0, addonsDirs: [bad], timeoutSec: 10 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe(`addonsDirs must be existing absolute folders (not a drive root; on Windows with a drive letter, such as C:\\Mods) without quotes or commas: ${bad}`);
    expect(sys.spawned).toEqual([]);
    expect(existsSync(join(MISSION_ROOT, "2599"))).toBe(false);
  });

  it("refuses a port another server already uses and starts nothing", async () => {
    const t = addon();
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    sys.servers = [{ pid: 4242, ppid: 1, cmd: "ArmaReforgerServerDiag.exe -addr 127.0.0.1:2521 -profile C:\\other", created: 0 }];
    const r = await tool(config(t.root))({ action: "start", world: t.world, port: 2521, peers: 0, timeoutSec: 10 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("already used by server PID 4242");
    expect(sys.spawned).toEqual([]);
  });

  it("join starts one more peer and waits for the server's player count to go up (client half)", async () => {
    expect(playersConnected("01:08:48.165   NETWORK      : Players connected: 1 / 1\r\n01:11:35.079   NETWORK      : Players connected: 2 / 2\r\n")).toBe(2);
    expect(playersConnected("no players yet")).toBe(0);
    const t = addon();
    const port = 2525;
    const serverDir = join(MISSION_ROOT, String(port), "server");
    const log = join(serverDir, "logs", "logs_2026-11-02_01-08-26", "console.log");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, "01:08:36.211 DEFAULT      : Entered online game state.\r\n01:08:48.165   NETWORK      : Players connected: 1 / 1\r\n");
    writeFileSync(join(serverDir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: `mission-${port}`, pid: 701, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
    writeFileSync(join(MISSION_ROOT, String(port), "run.json"), JSON.stringify({ port, gproj: join(t.dir, "addon.gproj"), world: "Worlds/Map/Me_TVT_Test.ent", addonsDirs: [t.root], addons: ["TestMission"] }));
    mkdirSync(join(MISSION_ROOT, String(port), "peer1"), { recursive: true });
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    sys.servers = [{ pid: 701, ppid: 1, cmd: `x.exe -profile "${serverDir}"`, created: AFTER_OWNER }];
    sys.onSpawn = () => appendFileSync(log, "01:11:35.079   NETWORK      : Players connected: 2 / 2\r\n");
    const r = await tool(config(home))({ action: "join", port });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Peer 2 joined** (PID 99999): players connected 2.");
    expect(sys.spawned[0]).toEqual(expect.arrayContaining(["-client", `127.0.0.1:${port}`, "-profile", join(MISSION_ROOT, String(port), "peer2")]));
    const s = await tool(config(home))({ action: "status" });
    expect(s.content[0].text).toContain(`- port ${port}: 1 process(es) running, online, no GAME state yet, players connected 2`);
    expect(s.content[0].text).not.toContain("lobby");
  });

  it("P3: a junction at a joined peer's record path is not written through: its target is unchanged, the client is not ended and the reply names the link", async (ctx) => {
    const t = addon();
    const port = 2526;
    const serverDir = join(MISSION_ROOT, String(port), "server");
    const log = join(serverDir, "logs", "logs_2026-11-02_01-08-26", "console.log");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, "01:08:36.211 DEFAULT      : Entered online game state.\r\n01:08:48.165   NETWORK      : Players connected: 1 / 1\r\n");
    writeFileSync(join(serverDir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: `mission-${port}`, pid: 701, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
    writeFileSync(join(MISSION_ROOT, String(port), "run.json"), JSON.stringify({ port, gproj: join(t.dir, "addon.gproj"), world: "Worlds/Map/Me_TVT_Test.ent", addonsDirs: [t.root], addons: ["TestMission"] }));
    mkdirSync(join(MISSION_ROOT, String(port), "peer1"), { recursive: true });
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    sys.servers = [{ pid: 701, ppid: 1, cmd: `x.exe -profile "${serverDir}"`, created: AFTER_OWNER }];
    const target = mkdtempSync(join(home, "peer-link-target-"));
    writeFileSync(join(target, "keep.txt"), "keep");
    const record = join(MISSION_ROOT, String(port), "peer2", INSTANCE_FILE);
    onTestFinished(() => {
      if (lstatSync(record, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(record, { recursive: false, force: true });
    });
    let failed: NodeJS.ErrnoException | undefined;
    sys.onSpawn = (_args, pid) => {
      sys.clients.push({ pid, ppid: 1, cmd: "x.exe", created: Date.now() });
      try {
        symlinkSync(target, record, "junction");
      } catch (e) {
        failed = e as NodeJS.ErrnoException;
      }
    };
    const before = [readFileSync(join(target, "keep.txt"), "utf-8"), statSync(join(target, "keep.txt")).mtimeMs];
    const r = await tool(config(home))({ action: "join", port });
    if (failed) {
      if (["EPERM", "EACCES"].includes(failed.code ?? "")) return ctx.skip(`junctions cannot be created by this account (${failed.code})`);
      throw failed;
    }
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`Client (PID 99999) not recorded: ${record} is a junction or symbolic link, so no launch record is written there. The process was not ended (PID 99999). It has no launch record, so it must be ended by hand.`);
    expect(sys.killed).toEqual([]);
    expect(sys.killFlags).toEqual([]);
    expect(readdirSync(target)).toEqual(["keep.txt"]);
    expect([readFileSync(join(target, "keep.txt"), "utf-8"), statSync(join(target, "keep.txt")).mtimeMs]).toEqual(before);
  });

  it.each(NOT_THE_SPAWNED)("X5: a joined peer whose record failed, %s, is not ended and the reply says it could not be confirmed and gives the PID", async (_what, delta) => {
    const t = addon();
    const port = 2780 + NOT_THE_SPAWNED.findIndex(([, d]) => d === delta);
    const serverDir = join(MISSION_ROOT, String(port), "server");
    const log = join(serverDir, "logs", "logs_2026-11-02_01-08-26", "console.log");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, "01:08:36.211 DEFAULT      : Entered online game state.\r\n01:08:48.165   NETWORK      : Players connected: 1 / 1\r\n");
    writeFileSync(join(serverDir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: `mission-${port}`, pid: 701, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
    writeFileSync(join(MISSION_ROOT, String(port), "run.json"), JSON.stringify({ port, gproj: join(t.dir, "addon.gproj"), world: "Worlds/Map/Me_TVT_Test.ent", addonsDirs: [t.root], addons: ["TestMission"] }));
    mkdirSync(join(MISSION_ROOT, String(port), "peer1"), { recursive: true });
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    sys.servers = [{ pid: 701, ppid: 1, cmd: `x.exe -profile "${serverDir}"`, created: AFTER_OWNER }];
    const record = join(MISSION_ROOT, String(port), "peer2", INSTANCE_FILE);
    notTheSpawned(delta);
    const sv = sys.onSpawn!;
    sys.onSpawn = (args, pid) => (sv(args, pid), sys.clients.push(sys.servers.pop()!), mkdirSync(record, { recursive: true }));
    const r = await tool(config(home))({ action: "join", port });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`Client (PID 99999) not recorded: ${record} is not a regular file, so no launch record is written there. The process could not be confirmed as the one this call started, and it was not ended (PID 99999). Check that the process at that PID is the one you started before you end it by hand.`);
    expect(sys.killed).toEqual([]);
  });

  it("E-Q2b: a junction that replaces a joined peer's folder after the spawn is not written through: its target is unchanged and the client is not ended", async (ctx) => {
    const t = addon();
    const port = 2527;
    const serverDir = join(MISSION_ROOT, String(port), "server");
    const log = join(serverDir, "logs", "logs_2026-11-02_01-08-26", "console.log");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, "01:08:36.211 DEFAULT      : Entered online game state.\r\n01:08:48.165   NETWORK      : Players connected: 1 / 1\r\n");
    writeFileSync(join(serverDir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: `mission-${port}`, pid: 701, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
    writeFileSync(join(MISSION_ROOT, String(port), "run.json"), JSON.stringify({ port, gproj: join(t.dir, "addon.gproj"), world: "Worlds/Map/Me_TVT_Test.ent", addonsDirs: [t.root], addons: ["TestMission"] }));
    mkdirSync(join(MISSION_ROOT, String(port), "peer1"), { recursive: true });
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    sys.servers = [{ pid: 701, ppid: 1, cmd: `x.exe -profile "${serverDir}"`, created: AFTER_OWNER }];
    const target = mkdtempSync(join(home, "peer-dir-target-"));
    writeFileSync(join(target, "keep.txt"), "keep");
    const peerDir = join(MISSION_ROOT, String(port), "peer2");
    onTestFinished(() => {
      if (lstatSync(peerDir, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(peerDir, { recursive: false, force: true });
    });
    let failed: NodeJS.ErrnoException | undefined;
    sys.onSpawn = (_args, pid) => {
      sys.clients.push({ pid, ppid: 1, cmd: "x.exe", created: Date.now() });
      rmSync(peerDir, { recursive: true, force: true });
      try {
        symlinkSync(target, peerDir, "junction");
      } catch (e) {
        failed = e as NodeJS.ErrnoException;
      }
    };
    const r = await tool(config(home))({ action: "join", port });
    if (failed) {
      if (["EPERM", "EACCES"].includes(failed.code ?? "")) return ctx.skip(`junctions cannot be created by this account (${failed.code})`);
      throw failed;
    }
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`Client (PID 99999) not recorded: ${peerDir} is a junction or symbolic link, so no launch record is written under it`);
    expect(r.content[0].text).toContain("The process was not ended (PID 99999). It has no launch record, so it must be ended by hand.");
    expect(sys.killed).toEqual([]);
    expect(sys.killFlags).toEqual([]);
    expect(readdirSync(target)).toEqual(["keep.txt"]);
  });

  it("S2: a junction at the port folder refuses a join before the peer folder is made: nothing is spawned or created in its target and no record is written", async (ctx) => {
    const t = addon();
    const port = 2528;
    const target = mkdtempSync(join(home, "port-link-target-"));
    const serverDir = join(target, "server");
    const log = join(serverDir, "logs", "logs_2026-11-02_01-08-26", "console.log");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, "01:08:36.211 DEFAULT      : Entered online game state.\r\n01:08:48.165   NETWORK      : Players connected: 1 / 1\r\n");
    writeFileSync(join(serverDir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: `mission-${port}`, pid: 701, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
    writeFileSync(join(target, "run.json"), JSON.stringify({ port, gproj: join(t.dir, "addon.gproj"), world: "Worlds/Map/Me_TVT_Test.ent", addonsDirs: [t.root], addons: ["TestMission"] }));
    mkdirSync(join(target, "peer1"), { recursive: true });
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    const portDir = join(MISSION_ROOT, String(port));
    onTestFinished(() => {
      if (lstatSync(portDir, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(portDir, { recursive: false, force: true });
    });
    mkdirSync(MISSION_ROOT, { recursive: true });
    try {
      symlinkSync(target, portDir, "junction");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (["EPERM", "EACCES"].includes(code)) return ctx.skip(`junctions cannot be created by this account (${code})`);
      throw e;
    }
    sys.servers = [{ pid: 701, ppid: 1, cmd: `x.exe -profile "${join(portDir, "server")}"`, created: AFTER_OWNER }];
    const before = readdirSync(target, { recursive: true }).sort();
    const r = await tool(config(home))({ action: "join", port });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${portDir} is a junction or symbolic link, so no client profile folder is made under it.`);
    expect(sys.spawned).toEqual([]);
    expect(sys.killed).toEqual([]);
    expect(readdirSync(target, { recursive: true }).sort()).toEqual(before);
    expect(existsSync(join(target, "peer2"))).toBe(false);
  });

  it("status reads online from the log and says when nothing of a run is still running", async () => {
    const log = join(MISSION_ROOT, "2523", "server", "logs", "logs_2026-11-02_00-19-27");
    mkdirSync(log, { recursive: true });
    writeFileSync(join(log, "console.log"), "00:19:53.459 DEFAULT      : Entered online game state.\r\n");
    const r = await tool(config(home))({ action: "status" });
    expect(r.content[0].text).toContain("- port 2523: nothing running; last run was online, no GAME state yet, players connected 0");
    expect(r.content[0].text).not.toContain("lobby");
  });

  it("status does not call a run online when only a peer outlived its server", async () => {
    const dir = join(MISSION_ROOT, "2524");
    const log = join(dir, "server", "logs", "logs_2026-11-02_00-19-27");
    mkdirSync(log, { recursive: true });
    writeFileSync(join(log, "console.log"), "00:19:53.459 DEFAULT      : Entered online game state.\r\n00:19:54.000 DEFAULT      : Game successfully created.\r\n");
    mkdirSync(join(dir, "peer1"), { recursive: true });
    writeFileSync(join(dir, "peer1", INSTANCE_FILE), JSON.stringify({ kind: "client", name: "mission-2524-peer1", pid: 512, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
    sys.clients = [{ pid: 512, ppid: 1, cmd: `x.exe -profile "${join(dir, "peer1")}"`, created: AFTER_OWNER }];
    const t = (await tool(config(home))({ action: "status", port: 2524 })).content[0].text;
    expect(t).toContain("- port 2524: server not running, 1 peer process(es) still running; last run was online");
    expect(t).not.toMatch(/port 2524: \d+ process\(es\) running, online/);
  });

  it("stops only its own processes, clients before the server", async () => {
    const own = (pid: number, kind: "server" | "client", dir: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, INSTANCE_FILE), JSON.stringify({ kind, name: `${kind}-${pid}`, pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
      return { pid, ppid: 1, cmd: `x.exe -profile "${dir}"`, created: AFTER_OWNER };
    };
    const srv = own(501, "server", join(MISSION_ROOT, "2522", "server"));
    const peer = own(502, "client", join(MISSION_ROOT, "2522", "peer1"));
    const other = own(503, "server", join(home, ".enfusion-mcp", "server-profile"));
    const foreign = { pid: 504, ppid: 1, cmd: 'ArmaReforgerSteamDiag.exe -profile "C:\\Users\\x\\Documents\\My Games\\ArmaReforger"', created: 1000 };
    sys.servers = [srv, other];
    sys.clients = [peer, foreign];
    const records = [join(MISSION_ROOT, "2522", "server", INSTANCE_FILE), join(MISSION_ROOT, "2522", "peer1", INSTANCE_FILE)];
    const before = records.map((f) => readFileSync(f));
    const r = await tool(config(home))({ action: "stop" });
    expect(r.content[0].text).toContain("Stopped 2 of 2");
    expect(r.content[0].text).toContain("client-502 (PID 502), server-501 (PID 501)");
    expect(sys.killed).toEqual([502, 501]);
    expect(sys.signals).toEqual([[502, AFTER_OWNER, true], [501, AFTER_OWNER, true]]);
    expect(sys.killFlags).toEqual([]);
    expect(records.map((f, i) => readFileSync(f).equals(before[i]))).toEqual([true, true]);
    expect(existsSync(join(home, ".enfusion-mcp", "server-profile", INSTANCE_FILE))).toBe(true);
  });
});

const handler = (register: (s: McpServer, c: Config) => void, c: Config) => {
  let h: (a: Record<string, unknown>) => Promise<Result> = async () => ({ content: [] });
  register({ registerTool: (_n: string, _d: unknown, fn: typeof h) => (h = fn) } as unknown as McpServer, c);
  return h;
};

describe("write-path flags and the other server tools", () => {
  const addonPath = "D:\\example\\Mod Projects\\Example Framework";

  it("mission_server, server start and game launch refuse flags that point writes elsewhere (B1)", async () => {
    for (const bad of [["-logsDir", addonPath], ["-ADDONDOWNLOADDIR", "D:\\example\\Game Install\\addons"], ["-addonTempDir=C:\\x"], ["-cfg", "C:\\x.conf"], ["-saveDir", "C:\\x"]]) {
      expect(checkExtra(bad)).toMatch(/may not contain/);
    }
    const c = { ...config(home), serverPath: join(home, "srv"), serverProfilePath: join(home, "prof"), clientProfilesRoot: join(home, "cli") } as Config;
    const srv = await handler(registerServer, c)({ action: "start", extraArgs: ["-logsDir", addonPath] });
    expect(srv.isError).toBe(true);
    expect(srv.content[0].text).toContain("extraArgs may not contain -logsDir");
    const game = await handler(registerGame, c)({ action: "launch", extraArgs: ["-profile", addonPath], lines: 80 });
    expect(game.isError).toBe(true);
    expect(game.content[0].text).toContain("extraArgs may not contain -profile");
    expect(sys.spawned).toEqual([]);
  });

  it("refusedArg names the flag in every spelling the engine could read (recheck N10)", async () => {
    const { refusedArg } = await import("../../src/utils/process.js");
    const forms = [" -logsDir", "--logsDir", "/logsDir", "-logsDir C:\\x", "-LOGSDIR=C:\\x", "-diagMenu",
      "---logsDir", "//logsDir", "-logsDir:C:\\x", "\u2013logsDir", "\u2212profile", "\u200B-logsDir", "-\u200BlogsDir", "'-logsDir'", "\u2018-profile\u2019",
      "\\logsDir", "+logsDir", "-logsDir,C:\\x", "\u00AD-logsDir", "-\u034FlogsDir", "\u180E-logsDir",
      "\u200E-logsDir", "\u202E-logsDir", "-logs\uFE0FDir", "\u2E3AlogsDir"];
    for (const form of forms) expect(refusedArg([form])).toBe(form);
    expect(refusedArg(["-maxFPS", "60", "-jobsysShortWorkerCount", "2", "profile", "logsDir"])).toBeUndefined();
  });

  it("game launch checks connect and world before they reach the argv (recheck N12)", async () => {
    const c = { ...config(home), clientProfilesRoot: join(home, "cli") } as Config;
    const game = handler(registerGame, c);
    expect((await game({ action: "launch", connect: '127.0.0.1" -profile "C:\\x', lines: 80 })).content[0].text).toMatch(/^connect must be host or host:port/);
    expect((await game({ action: "launch", world: "worlds/../../x.ent", lines: 80 })).content[0].text).toMatch(/^world must be a \.ent resource path/);
    expect((await game({ action: "launch", world: "C:\\x\\y.ent", lines: 80 })).content[0].text).toMatch(/^world must be a \.ent resource path/);
    for (const connect of ["-scriptAuthorizeAll", "-createDB", "127.0.0.1:0", "127.0.0.1:70000"]) {
      expect((await game({ action: "launch", connect, lines: 80 })).content[0].text).toMatch(/^connect must be host or host:port/);
    }
    for (const world of ["-createDB.ent", "worlds/My World.ent", "C:x.ent", "/worlds/x.ent"]) {
      expect((await game({ action: "launch", world, lines: 80 })).content[0].text).toMatch(/^world must be a \.ent resource path/);
    }
    expect(sys.spawned).toEqual([]);
  });

  it("mission_server refuses .. and an absolute path after the GUID in a mission header", () => {
    const t = addon();
    const c = config(t.root);
    const GUID = "{1234567890ABCDEF}";
    for (const h of [`${GUID}../x.conf`, `${GUID}/abs.conf`, `${GUID}Missions/../x.conf`]) {
      expect(planRun({ world: t.world, port: 2521, missionHeader: h }, c), h).toMatch(/must be a \{GUID\}path/);
    }
    expect(planRun({ world: t.world, port: 2521, missionHeader: `${GUID}Missions/Some.conf` }, c)).toMatchObject({ header: `${GUID}Missions/Some.conf` });
  });

  it("game launch refuses .. and an absolute path after the GUID in a mission header", async () => {
    const game = handler(registerGame, { ...config(home), clientProfilesRoot: join(home, "cli") } as Config);
    const GUID = "{1234567890ABCDEF}";
    for (const h of [`${GUID}../x.conf`, `${GUID}/abs.conf`, `${GUID}Missions/../x.conf`]) {
      const r = await game({ action: "launch", world: h, lines: 80 });
      expect(r.isError, h).toBe(true);
      expect(r.content[0].text, h).toMatch(/^A mission header must be \{GUID\}path \.conf/);
    }
    expect((await game({ action: "launch", world: `${GUID}Missions/Some.conf`, lines: 80 })).content[0].text).not.toMatch(/^A mission header must be/);
  });

  it("server stop leaves a mission_server run to mission_server (N4); log_watch may read its logs folders (N1)", async () => {
    const write = (pid: number, dir: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: `s${pid}`, pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
      return { pid, ppid: 1, cmd: `x.exe -profile "${dir}"`, created: AFTER_OWNER };
    };
    const c = { ...config(home), serverProfilePath: join(home, "srv-profile") } as Config;
    sys.servers = [write(601, join(MISSION_ROOT, "2524", "server")), write(602, c.serverProfilePath)];
    const r = await handler(registerServer, c)({ action: "stop", graceSec: 0 });
    expect(r.content[0].text).toContain("Stopped 1 of 1");
    expect(sys.killed).toEqual([602]);
    expect(logRoots(c)).toContain(join(MISSION_ROOT, "2524", "server", "logs"));
    expect(logRoots(c)).not.toContain(MISSION_ROOT);
  });
});

describe("client gates after the 2026-11-02 freeze (join health, RAM, cores, stopping own peers)", () => {
  const handler = (c: Config) => {
    let h: (a: Record<string, unknown>) => Promise<Result> = async () => ({ content: [] });
    registerMissionServer({ registerTool: (_n: string, _d: unknown, fn: typeof h) => (h = fn) } as unknown as McpServer, c);
    return h;
  };
  const now = () => Date.now();
  const FAIL = "01:23:09.071 ENGINE    (F): Application hangs (force crash) 305 s";

  function run(port: number, counted: number, peers: { ageSec: number; log?: string }[], opts: { cpu?: Run["cpu"]; serverLog?: string } = {}) {
    const t = addon();
    const dir = join(MISSION_ROOT, String(port));
    const serverDir = join(dir, "server");
    const log = join(serverDir, "logs", "logs_x", "console.log");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, opts.serverLog ?? "00:00:01.000 DEFAULT      : Entered online game state.\r\n" + (counted ?`00:00:09.000   NETWORK      : Players connected: ${counted} / ${counted}\r\n` : ""));
    const inst = (kind: string, name: string, pid: number, profileDir: string) =>
      writeFileSync(join(profileDir, INSTANCE_FILE), JSON.stringify({ kind, name, pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x", profileDir }));
    inst("server", `mission-${port}`, 701, serverDir);
    writeFileSync(join(dir, "run.json"), JSON.stringify({ port, gproj: join(t.dir, "addon.gproj"), world: "Worlds/Map/Me_TVT_Test.ent", addonsDirs: [t.root], addons: ["TestMission"], cpu: opts.cpu }));
    sys.servers = [{ pid: 701, ppid: 1, cmd: `x.exe -profile "${serverDir}"`, created: AFTER_OWNER }];
    sys.clients = [];
    peers.forEach((p, i) => {
      const pd = join(dir, `peer${i + 1}`);
      const pl = join(pd, "logs", "logs_x", "console.log");
      mkdirSync(dirname(pl), { recursive: true });
      writeFileSync(pl, "00:00:02.000 ENGINE       : loading\r\n" + (p.log ?? ""));
      utimesSync(pl, new Date(now() - p.ageSec * 1000), new Date(now() - p.ageSec * 1000));
      inst("client", `mission-${port}-peer${i + 1}`, 710 + i, pd);
      sys.clients.push({ pid: 710 + i, ppid: 1, cmd: `x.exe -profile "${pd}"`, created: AFTER_OWNER });
    });
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    return { t, log };
  }

  it("cpuMasks: both or neither, hex, and no shared core", () => {
    expect(cpuMasks()).toBeUndefined();
    expect(cpuMasks("0x3000", "0x0C00")).toEqual({ server: 0x3000, client: 0xc00 });
    expect(cpuMasks("0x3000")).toMatch(/must both be given/);
    expect(cpuMasks("0x3000", "nonsense")).toMatch(/must both be given/);
    expect(cpuMasks("0x3000", "0x1000")).toMatch(/shares cores/);
  });

  it("peerProblems says which: a failed peer, or fewer counted than running, with each log's age", () => {
    expect(peerProblems(2, [{ n: 1, pid: 5, ageSec: 3 }, { n: 2, pid: 6, ageSec: 3 }])).toEqual([]);
    expect(peerProblems(2, [{ n: 1, pid: 5, ageSec: 3, failLine: FAIL }, { n: 2, pid: 6, ageSec: 3 }])[0]).toContain("peer 1 (PID 5) is hung or crashed: 01:23:09.071 ENGINE    (F): Application hangs");
    const slow = peerProblems(0, [{ n: 1, pid: 5, ageSec: 20 }, { n: 2, pid: 6, ageSec: 250 }, { n: 3, pid: 7 }]);
    expect(slow).toEqual(["the server has counted 0 of 3 earlier peer(s) (peer 1 (PID 5) still loading, log written 20 s ago, peer 2 (PID 6) looks hung, log silent for 250 s, peer 3 (PID 7) has no log)"]);
  });

  it("join refuses while the server has counted fewer players than peers run, and starts nothing (run 2)", async () => {
    run(2531, 0, [{ ageSec: 250 }, { ageSec: 250 }]);
    const r = await handler(config(home))({ action: "join", port: 2531, joinTimeoutSec: 1 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^join refused: the server has counted 0 of 2 earlier peer\(s\) \(peer 1 \(PID 710\) looks hung, log silent for 25\d s/);
    expect(r.content[0].text).toContain("No client was started");
    expect(sys.spawned).toEqual([]);
  });

  it("join refuses a peer whose log shows a hang or crash even when the server counted it", async () => {
    run(2532, 1, [{ ageSec: 5, log: FAIL + "\r\n" }]);
    const r = await handler(config(home))({ action: "join", port: 2532, joinTimeoutSec: 1 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("peer 1 (PID 710) is hung or crashed");
    expect(sys.spawned).toEqual([]);
  });

  it("join starts a client when the earlier peers are counted and healthy", async () => {
    const { log } = run(2533, 1, [{ ageSec: 5 }]);
    sys.pids = [720];
    sys.onSpawn = () => appendFileSync(log, "00:05:00.000   NETWORK      : Players connected: 2 / 2\r\n");
    const r = await handler(config(home))({ action: "join", port: 2533, joinTimeoutSec: 5 });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Peer 2 joined** (PID 720)");
  });

  it("join stops waiting when a process of the run shows a popup, and names it", async () => {
    run(2597, 1, [{ ageSec: 5 }]);
    sys.pids = [720];
    const abort = shown.abort = new AbortController();
    sys.onSpawn = () => { shown.popup = { image: "ArmaReforgerSteamDiag.exe", pid: 720 }; abort.abort(); };
    try {
      const start = Date.now();
      const r = await handler(config(home))({ action: "join", port: 2597, joinTimeoutSec: 60 });
      expect(Date.now() - start).toBeLessThan(10_000);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("**Peer 2 did not join** because ArmaReforgerSteamDiag.exe (PID 720) shows a popup");
    } finally {
      shown.abort = shown.popup = undefined;
    }
  });

  it("no client starts below 4 GB free RAM, in join and in start", async () => {
    run(2534, 0, []);
    sys.freeBytes = 3.5 * 2 ** 30;
    const j = await handler(config(home))({ action: "join", port: 2534, joinTimeoutSec: 1 });
    expect(j.isError).toBe(true);
    expect(j.content[0].text).toBe("Not enough free RAM for another game client: 3.5 GB free, 4 GB needed (about 2 GB per Arma process).");
    expect(sys.spawned).toEqual([]);

    const t = addon();
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    sys.pids = [801];
    sys.onSpawn = (args) => {
      const log = join(args[args.indexOf("-profile") + 1], "logs", "logs_x", "console.log");
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
    };
    const s = await handler(config(home))({ action: "start", world: t.world, port: 2535, peers: 1, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec: 1 });
    expect(s.isError).toBe(true);
    expect(s.content[0].text).toContain("**Server online**, but a peer could not start: Not enough free RAM");
    expect(sys.spawned).toHaveLength(1);
  });

  it("start ends nothing when the peers do not join in time: the peers it started are named as left running, the server and others are left alone", async () => {
    const t = addon();
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    sys.pids = [801, 802, 803];
    const foreign = { pid: 900, ppid: 1, cmd: 'ArmaReforgerSteamDiag.exe -profile "C:\\Users\\x\\Documents\\My Games\\ArmaReforger"', created: now() };
    sys.clients = [foreign];
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      if (args.includes("-server")) {
        const log = join(profile, "logs", "logs_x", "console.log");
        mkdirSync(dirname(log), { recursive: true });
        writeFileSync(log, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
      } else sys.clients.push({ pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: now() });
    };
    const r = await handler(config(home))({ action: "start", world: t.world, port: 2536, peers: 2, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec: 1 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Not all peers joined within 1 s: players connected 0 of 2.\nLeft running: peer 1 PID 802, peer 2 PID 803\nStop them with: mission_server stop (port 2536; this stops the whole run on that port)");
    expectNothingEnded([801, 802, 803]);
    expect(existsSync(join(MISSION_ROOT, "2536", "peer1", INSTANCE_FILE))).toBe(true);
    expect(existsSync(join(MISSION_ROOT, "2536", "server", INSTANCE_FILE))).toBe(true);
    expect(sys.clients.some((c) => c.pid === 900)).toBe(true);
  });

  it("clients never share the server's cores: refused up front, applied to the server and each client otherwise", async () => {
    const t = addon();
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    const go = (extra: Record<string, unknown>) =>
      handler(config(home))({ action: "start", world: t.world, port: 2537, peers: 1, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec: 2, ...extra });
    expect((await go({ serverCpuMask: "0x3000", clientCpuMask: "0x1000" })).content[0].text).toMatch(/shares cores/);
    expect((await go({ serverCpuMask: "0x3000" })).content[0].text).toMatch(/must both be given/);
    expect(sys.spawned).toEqual([]);

    sys.pids = [801, 802];
    let serverLog = "";
    sys.onSpawn = (args) => {
      const profile = args[args.indexOf("-profile") + 1];
      if (args.includes("-server")) {
        serverLog = join(profile, "logs", "logs_x", "console.log");
        mkdirSync(dirname(serverLog), { recursive: true });
        writeFileSync(serverLog, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
      } else appendFileSync(serverLog, "00:00:09.000   NETWORK      : Players connected: 1 / 1\r\n");
    };
    const ok = await go({ serverCpuMask: "0x3000", clientCpuMask: "0x0C00" });
    expect(ok.isError).toBeUndefined();
    expect(sys.limited).toEqual([[801, 0x3000], [802, 0xc00]]);
    expect(ok.content[0].text).toContain("CPU: server 0x3000 applied, clients 0xc00, BelowNormal");
  });

  function countingSpawns(logOf: () => string, firstPeer = 1) {
    let serverLog = "";
    let n = firstPeer - 1;
    sys.onSpawn = (args) => {
      if (args.includes("-server")) {
        serverLog = join(args[args.indexOf("-profile") + 1], "logs", "logs_x", "console.log");
        mkdirSync(dirname(serverLog), { recursive: true });
        writeFileSync(serverLog, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
      } else appendFileSync(serverLog || logOf(), `00:00:09.000   NETWORK      : Players connected: ${++n} / ${n}\r\n`);
    };
  }

  it("a clientCpuMask list pins peer n on mask n, and a single mask still serves every client (DST-1)", async () => {
    expect(cpuMasks("0x3000", "0x30", 16, 2)).toEqual({ server: 0x3000, client: 0x30 });
    expect(cpuMasks("0x3000", "0x30,0xC0", 16, 2)).toEqual({ server: 0x3000, client: [0x30, 0xc0] });
    const t = addon();
    sys.pids = [801, 802, 803];
    countingSpawns(() => "");
    const r = await startWithMasks(t, 2550, { peers: 2, clientCpuMask: "0x0030,0x00C0" });
    expect(r.isError).toBeUndefined();
    expect(sys.limited).toEqual([[801, 0x3000], [802, 0x30], [803, 0xc0]]);
    expect(r.content[0].text).toContain("CPU: server 0x3000 applied, clients 0x30, 0xc0 (one per peer), BelowNormal");
    expect(r.content[0].text).toContain("Peer 1: PID 802 (pinned 0x30)");
    expect(r.content[0].text).toContain("Peer 2: PID 803 (pinned 0xc0)");
    const saved = JSON.parse(readFileSync(join(MISSION_ROOT, "2550", "run.json"), "utf-8"));
    expect(saved.cpu).toEqual({ server: 0x3000, client: [0x30, 0xc0], peers: { 1: 0x30, 2: 0xc0 } });
  });

  it("a clientCpuMask list is refused before anything is spawned when its count, a mask or a shared core is wrong (DST-1)", async () => {
    const t = addon();
    const bad: [number, string, RegExp][] = [
      [2, "0x30,0xC0,0x300", /clientCpuMask has 3 masks but peers is 2/],
      [1, "0x30,0xC0", /clientCpuMask has 2 masks but peers is 1/],
      [2, "0x30,0x30", /^clientCpuMask peer 2 0x30 shares cores with clientCpuMask peer 1 0x30/],
      [2, "0x30,0x3000", /^clientCpuMask peer 2 0x3000 shares cores with serverCpuMask 0x3000/],
      [2, "0x30,0x30000", /^clientCpuMask peer 2 0x30000 names core 17/],
      [2, "0x30,nonsense", /must both be given/],
    ];
    for (const [peers, list, expected] of bad) {
      const r = await startWithMasks(t, 2551, { peers, clientCpuMask: list });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(expected);
    }
    expect(sys.spawned).toEqual([]);
    expect(existsSync(join(MISSION_ROOT, "2551"))).toBe(false);
  });

  it("join takes its own mask and refuses one that shares a core, or none on a per-peer run (DST-1)", async () => {
    const perPeer = { server: 0x3000, client: [0x30, 0xc0], peers: { 1: 0x30, 2: 0xc0 } };
    const { log } = run(2552, 2, [{ ageSec: 5 }, { ageSec: 5 }], { cpu: perPeer });
    const joinCall = (extra: Record<string, unknown> = {}) => handler(config(home))({ action: "join", port: 2552, joinTimeoutSec: 1, ...extra });
    const noMask = await joinCall();
    expect(noMask.isError).toBe(true);
    expect(noMask.content[0].text).toMatch(/^join refused: This run was started with one clientCpuMask per peer: join needs its own clientCpuMask/);
    expect((await joinCall({ clientCpuMask: "0xC0" })).content[0].text).toMatch(/^join refused: clientCpuMask 0xc0 shares cores with running peer 2 \(0xc0\)/);
    expect((await joinCall({ clientCpuMask: "0x3000" })).content[0].text).toMatch(/^join refused: clientCpuMask 0x3000 shares cores with serverCpuMask 0x3000/);
    expect(sys.spawned).toEqual([]);

    sys.pids = [730];
    countingSpawns(() => log, 3);
    const runFile = join(MISSION_ROOT, "2552", "run.json");
    const old = new Date(Date.now() - 60000);
    utimesSync(runFile, old, old);
    const ok = await joinCall({ clientCpuMask: "0x300" });
    expect(ok.isError).toBeUndefined();
    expect(sys.limited).toEqual([[730, 0x300]]);
    expect(ok.content[0].text).toContain("**Peer 3 joined**");
    expect(ok.content[0].text).toContain("CPU: peer 3 0x300 applied, BelowNormal");
    expect(JSON.parse(readFileSync(runFile, "utf-8")).cpu.peers).toEqual({ 1: 0x30, 2: 0xc0, 3: 0x300 });
    expect(Math.round(statSync(runFile).mtimeMs / 1000)).toBe(Math.round(old.getTime() / 1000));
  });

  it("joinMask: a joiner is checked against the peers of the run, the earlier joiners included (DST-1)", () => {
    const shared = { server: 0x3000, client: 0xc00 };
    expect(joinMask(shared, undefined, [], 16)).toBe(0xc00);
    expect(joinMask(shared, "0x300", [{ n: 1, pid: 5 }], 16)).toBe(0x300);
    expect(joinMask(shared, "0x400", [{ n: 1, pid: 5 }], 16)).toMatch(/shares cores with running peer 1 \(0xc00\)/);
    expect(joinMask({ ...shared, peers: { 2: 0x300 } }, "0x100", [{ n: 2, pid: 6 }], 16)).toMatch(/shares cores with running peer 2 \(0x300\)/);
    expect(joinMask({ ...shared, peers: { 2: 0x300 } }, "0x100", [], 16)).toBe(0x100);
    expect(joinMask(undefined, "0x300", [], 16)).toMatch(/this run has no CPU masks/);
    expect(joinMask(undefined, undefined, [], 16)).toBeUndefined();
    expect(joinMask(shared, "nonsense", [], 16)).toMatch(/must be a hex mask/);
    expect(joinMask(shared, "0x30000", [], 16)).toMatch(/names core 17/);
  });

  function fakeSpawns(counted: boolean) {
    let serverLog = "";
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      const proc = { pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: now() };
      if (args.includes("-server")) {
        serverLog = join(profile, "logs", "logs_x", "console.log");
        mkdirSync(dirname(serverLog), { recursive: true });
        writeFileSync(serverLog, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
        sys.servers.push(proc);
      } else {
        sys.clients.push(proc);
        if (counted) appendFileSync(serverLog, "00:00:09.000   NETWORK      : Players connected: 1 / 1\r\n");
      }
    };
  }
  const startWithMasks = (t: { world: string; root: string }, port: number, extra: Record<string, unknown> = {}) => {
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    return handler(config(home))({ action: "start", world: t.world, port, peers: 1, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec: 2, serverCpuMask: "0x3000", clientCpuMask: "0x0C00", ...extra });
  };

  it("cpuMasks refuses a core this PC does not have", async () => {
    expect(cpuMasks("0x3000", "0x0C00", 16)).toEqual({ server: 0x3000, client: 0xc00 });
    expect(cpuMasks("0x30000", "0x0C00", 16)).toBe("serverCpuMask 0x30000 names core 17, but this PC has 16 logical cores (0 to 15)");
    expect(cpuMasks("0x3000", "0x80000000", 16)).toMatch(/^clientCpuMask 0x80000000 names core 31, but this PC has 16/);
    expect(cpuMasks("0x3000", "0x0C00", 8)).toMatch(/^serverCpuMask 0x3000 names core 13, but this PC has 8 logical cores/);
    const t = addon();
    const r = await startWithMasks(t, 2540, { serverCpuMask: "0x30000" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("names core 17");
    expect(sys.spawned).toEqual([]);
  });

  it("on a platform other than Windows both cpu masks are refused before anything is written or spawned", async () => {
    sys.platform = "linux";
    const t = addon();
    const r = await startWithMasks(t, 2541);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("cpuMask (serverCpuMask, clientCpuMask) works on Windows only");
    expect(sys.spawned).toEqual([]);
    expect(existsSync(join(MISSION_ROOT, "2541"))).toBe(false);
    expect(cpuMasks("0x3000", "0x0C00", 16)).toBe("cpuMask (serverCpuMask, clientCpuMask) works on Windows only");
    expect(cpuMasks(undefined, undefined, 16)).toBeUndefined();
  });

  it("S4: a symbolic link at run.json refuses a join that would record a mask before any client is started: it is named and its target is unchanged", async (ctx) => {
    run(2553, 0, [], { cpu: { server: 0x3000, client: 0xc00 } });
    sys.pids = [731];
    const sentinel = join(mkdtempSync(join(home, "runjson-target-")), "sentinel.json");
    const link = join(MISSION_ROOT, "2553", "run.json");
    onTestFinished(() => {
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(link, { recursive: false, force: true });
    });
    const runJson = readFileSync(link, "utf-8");
    rmSync(link);
    writeFileSync(sentinel, runJson);
    const sentinelBytes = readFileSync(sentinel, "utf-8");
    try {
      symlinkSync(sentinel, link, "file");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (["EPERM", "EACCES"].includes(code)) return ctx.skip(`file links cannot be created by this account (${code})`);
      throw e;
    }
    const j = await handler(config(home))({ action: "join", port: 2553, joinTimeoutSec: 1 });
    expect(j.isError).toBe(true);
    expect(j.content[0].text).toBe(`join refused: ${link} is a junction or symbolic link, so run.json is not written through it. No client was started.`);
    expect(sys.spawned).toEqual([]);
    expect(sys.killed).toEqual([]);
    expect(readFileSync(sentinel, "utf-8")).toBe(sentinelBytes);
    expect(existsSync(join(MISSION_ROOT, "2553", "peer1"))).toBe(false);
  });

  it("S4: a hard link to run.json made before the save keeps its bytes: the save replaces the entry, run.json holds the new mask and keeps its mtime", async () => {
    const { log } = run(2556, 1, [{ ageSec: 5 }], { cpu: { server: 0x3000, client: 0xc00 } });
    const runFile = join(MISSION_ROOT, "2556", "run.json");
    const other = join(mkdtempSync(join(home, "runjson-hard-")), "other-name.json");
    linkSync(runFile, other);
    const old = new Date(Date.now() - 60000);
    utimesSync(runFile, old, old);
    const otherBytes = readFileSync(other, "utf-8");
    expect(readFileSync(runFile, "utf-8")).toBe(otherBytes);
    sys.pids = [741];
    countingSpawns(() => log, 2);
    const j = await handler(config(home))({ action: "join", port: 2556, joinTimeoutSec: 5, clientCpuMask: "0x300" });
    expect(j.isError, j.content[0].text).toBeUndefined();
    expect(sys.limited).toEqual([[741, 0x300]]);
    expect(readFileSync(other, "utf-8")).toBe(otherBytes);
    expect(JSON.parse(readFileSync(runFile, "utf-8")).cpu.peers).toEqual({ 2: 0x300 });
    expect(JSON.parse(otherBytes).cpu.peers).toBeUndefined();
    expect(Math.round(statSync(runFile).mtimeMs / 1000)).toBe(Math.round(old.getTime() / 1000));
    expect(Math.round(statSync(other).mtimeMs / 1000)).toBe(Math.round(old.getTime() / 1000));
    expect(readdirSync(join(MISSION_ROOT, "2556")).filter((f) => f.includes(".tmp"))).toEqual([]);
  });

  async function joinRecording(port: number, pid: number, sabotage: (runFile: string) => void) {
    run(port, 0, [], { cpu: { server: 0x3000, client: 0xc00 } });
    sys.pids = [pid];
    fakeSpawns(false);
    const spawn = sys.onSpawn!;
    const runFile = join(MISSION_ROOT, String(port), "run.json");
    sys.onSpawn = (args, p) => (spawn(args, p), plantChild(p), sabotage(runFile));
    const j = await handler(config(home))({ action: "join", port, joinTimeoutSec: 1 });
    return { j, text: j.content[0].text.replaceAll(home, ""), runFile };
  }

  it("a run.json that is gone when the peer's mask is saved in join is not recreated: Peer not joined with the reason, nothing is ended", async () => {
    const { j, text, runFile } = await joinRecording(2557, 751, (f) => rmSync(f));
    expect(j.isError).toBe(true);
    expect(text.split("\n").slice(0, 4)).toEqual([
      "**Peer not joined**",
      `Check failed: run.json could not be updated (run.json is missing (${runFile.replaceAll(home, "")}), so it is not recreated)`,
      "Left running: peer 1 PID 751",
      "Stop them with: mission_server stop (port 2557; this stops the whole run on that port)",
    ]);
    expect(existsSync(runFile)).toBe(false);
    expect(readdirSync(join(MISSION_ROOT, "2557")).filter((f) => f.includes(".tmp"))).toEqual([]);
    expect(sys.killFlags).toEqual([]);
    expect(sys.killed).toEqual([]);
    for (const pid of [701, 751, 9751]) expect(isAlive(pid), `PID ${pid} still runs`).toBe(true);
    expect(text).not.toMatch(/stopped|ended/i);
  });

  it("a save of the peer's mask that fails in join (a folder is at run.json) gives Peer not joined with the save reason and ends nothing", async () => {
    const { j, text, runFile } = await joinRecording(2558, 752, (f) => (rmSync(f), mkdirSync(f)));
    expect(j.isError).toBe(true);
    expect(text.split("\n").slice(0, 4)).toEqual([
      "**Peer not joined**",
      `Check failed: run.json could not be updated (${runFile.replaceAll(home, "")} is not a regular file, so no run.json is written there)`,
      "Left running: peer 1 PID 752",
      "Stop them with: mission_server stop (port 2558; this stops the whole run on that port)",
    ]);
    expect(lstatSync(runFile).isDirectory()).toBe(true);
    expect(readdirSync(runFile)).toEqual([]);
    expect(readdirSync(join(MISSION_ROOT, "2558")).filter((f) => f.includes(".tmp"))).toEqual([]);
    expect(sys.killFlags).toEqual([]);
    expect(sys.killed).toEqual([]);
    for (const pid of [701, 752, 9752]) expect(isAlive(pid), `PID ${pid} still runs`).toBe(true);
    expect(text).not.toMatch(/stopped|ended/i);
  });

  it("P1 (Q1): a server that cannot be pinned ends nothing and starts no peer: the reply names the check and the PID left running", async () => {
    const t = addon();
    sys.pids = [801, 802];
    sys.failPins = new Set([801]);
    fakeSpawns(false);
    const spawn = sys.onSpawn!;
    sys.onSpawn = (args, pid) => (spawn(args, pid), plantChild(pid));
    let before = runFiles(2541);
    sys.onLimit = () => (before = runFiles(2541));
    const r = await startWithMasks(t, 2541);
    expectEndsNothing(r, 2541, [801, 9801], before, 1, [
      "**Server start failed**",
      "Check failed: serverCpuMask 0x3000 could not be applied to server PID 801",
      "Left running: server PID 801",
      "Stop them with: mission_server stop (port 2541; this stops the whole run on that port)",
      "No peers were started.",
    ]);
  });

  it("P3 (Q1): a peer that cannot be pinned in start ends nothing: the server and every peer this call started are named as left running", async () => {
    const t = addon();
    sys.pids = [801, 802, 803];
    sys.failPins = new Set([803]);
    fakeSpawns(true);
    const spawn = sys.onSpawn!;
    sys.onSpawn = (args, pid) => (spawn(args, pid), plantChild(pid));
    let before = runFiles(2542);
    sys.onLimit = () => (before = runFiles(2542));
    const r = await startWithMasks(t, 2542, { peers: 2, clientCpuMask: "0x0C00,0x0300" });
    expectEndsNothing(r, 2542, [801, 802, 803, 9801, 9802, 9803], before, 3, [
      DUP_WARNING,
      "**Run not continued**",
      "Check failed: clientCpuMask 0x300 could not be applied to peer 2 (PID 803)",
      "Left running: server PID 801, peer 1 PID 802, peer 2 PID 803",
      "Stop them with: mission_server stop (port 2542; this stops the whole run on that port)",
    ]);
  });

  it("P5 (Q1): a client that cannot be pinned in join ends nothing: only the new peer is named as left running", async () => {
    run(2545, 0, [], { cpu: { server: 0x3000, client: 0xc00 } });
    plantChild(701);
    sys.pids = [730];
    sys.failPins = new Set([730]);
    fakeSpawns(false);
    const spawn = sys.onSpawn!;
    sys.onSpawn = (args, pid) => (spawn(args, pid), plantChild(pid));
    let before = runFiles(2545);
    sys.onLimit = () => (before = runFiles(2545));
    const j = await handler(config(home))({ action: "join", port: 2545, joinTimeoutSec: 1 });
    expectEndsNothing(j, 2545, [701, 730, 9701, 9730], before, 1, [
      "**Peer not joined**",
      "Check failed: clientCpuMask 0xc00 could not be applied to the new peer 1 (PID 730)",
      "Left running: peer 1 PID 730",
      "Stop them with: mission_server stop (port 2545; this stops the whole run on that port)",
    ]);
  });

  it("R1: a PID that another process took over is not listed as left running; the number is named as not confirmed and there is no stop line", async () => {
    const t = addon();
    sys.pids = [801];
    sys.failPins = new Set([801]);
    notTheSpawned(1000);
    let before = runFiles(2548);
    sys.onLimit = () => (before = runFiles(2548));
    const r = await startWithMasks(t, 2548);
    expectEndsNothing(r, 2548, [801], before, 1, [
      "**Server start failed**",
      "Check failed: serverCpuMask 0x3000 could not be applied to server PID 801",
      "Left running: none",
      "Not confirmed: PID 801 (check that the process at that PID is the one you started before you end it by hand)",
      "No peers were started.",
    ]);
    expect(r.content[0].text).not.toContain("Stop them with");
  });

  it("R2: a peer whose PID was taken over is not confirmed while the server is: only the server is named as left running, with its stop line", async () => {
    const t = addon();
    sys.pids = [801, 802];
    sys.failPins = new Set([802]);
    fakeSpawns(true);
    let before = runFiles(2549);
    sys.onLimit = () => {
      before = runFiles(2549);
      const c = sys.clients.find((x) => x.pid === 802);
      if (c) c.created += 1000;
    };
    const r = await startWithMasks(t, 2549);
    expectEndsNothing(r, 2549, [801, 802], before, 2, [
      "**Run not continued**",
      "Check failed: clientCpuMask 0xc00 could not be applied to peer 1 (PID 802)",
      "Left running: server PID 801",
      "Not confirmed: PID 802 (check that the process at that PID is the one you started before you end it by hand)",
      "Stop them with: mission_server stop (port 2549; this stops the whole run on that port)",
    ]);
  });

  it("Q2: a process that is already gone at the reply is not listed as left running; with none left there is no stop line", async () => {
    const t = addon();
    sys.pids = [801, 802];
    sys.failPins = new Set([802]);
    sys.alive = (pid) => (pid === 802 ? false : undefined);
    fakeSpawns(true);
    let before = runFiles(2546);
    sys.onLimit = () => (before = runFiles(2546));
    const r = await startWithMasks(t, 2546);
    expectEndsNothing(r, 2546, [801], before, 2, [
      "**Run not continued**",
      "Check failed: clientCpuMask 0xc00 could not be applied to peer 1 (PID 802)",
      "Left running: server PID 801",
      "Stop them with: mission_server stop (port 2546; this stops the whole run on that port)",
    ]);
    sys.spawned = [];
    sys.pids = [730];
    sys.failPins = new Set([730]);
    sys.alive = (pid) => (pid === 730 ? false : undefined);
    run(2547, 0, [], { cpu: { server: 0x3000, client: 0xc00 } });
    fakeSpawns(false);
    before = runFiles(2547);
    sys.onLimit = () => (before = runFiles(2547));
    const j = await handler(config(home))({ action: "join", port: 2547, joinTimeoutSec: 1 });
    expectEndsNothing(j, 2547, [701], before, 1, [
      "**Peer not joined**",
      "Check failed: clientCpuMask 0xc00 could not be applied to the new peer 1 (PID 730)",
      "Left running: none",
    ]);
    expect(j.content[0].text).not.toContain("Stop them with");
  });

  it("join also refuses when the server itself is not online or shows a failure", async () => {
    expect(peerProblems(0, [], "00:00:01.000 ENGINE       : loading")).toEqual(['the server is not online yet (no "Entered online game state" in its log)']);
    run(2543, 0, [], { serverLog: "00:00:01.000 ENGINE       : loading\r\n" });
    const a = await handler(config(home))({ action: "join", port: 2543, joinTimeoutSec: 1 });
    expect(a.isError).toBe(true);
    expect(a.content[0].text).toMatch(/^join refused: the server is not online yet/);
    run(2544, 0, [], { serverLog: "00:00:01.000 DEFAULT      : Entered online game state.\r\n" + FAIL + "\r\n" });
    const b = await handler(config(home))({ action: "join", port: 2544, joinTimeoutSec: 1 });
    expect(b.isError).toBe(true);
    expect(b.content[0].text).toContain("the server is hung or crashed: 01:23:09.071 ENGINE    (F): Application hangs");
    expect(sys.spawned).toEqual([]);
  });

  it("the Crash Reporter is switched off in every command line the tool builds", () => {
    const r = { port: 2521, gproj: "g", world: "w", addonsDirs: ["d"], addons: ["a"] };
    expect(serverArgs(r, "p")).toContain("-disableCrashReporter");
    expect(peerArgs(r, "p")).toContain("-disableCrashReporter");
  });

  it("game launch passes -disableCrashReporter too", async () => {
    writeFileSync(join(home, "ArmaReforgerSteam.exe"), "");
    const c = { ...config(home), clientProfilesRoot: join(home, "cli-crash") } as Config;
    let game: (a: Record<string, unknown>) => Promise<Result> = async () => ({ content: [] });
    registerGame({ registerTool: (_n: string, _d: unknown, fn: typeof game) => (game = fn) } as unknown as McpServer, c);
    const r = await game({ action: "launch", lines: 80 });
    expect(sys.spawned.at(-1)).toContain("-disableCrashReporter");
    expect(r.content[0].text).toContain("-disableCrashReporter");
  });
});

describe("-noThrow on every process the tools start, and the script error report in their replies", () => {
  const handler = (register: (s: McpServer, c: Config) => void, c: Config) => {
    let h: (a: Record<string, unknown>) => Promise<Result> = async () => ({ content: [] });
    register({ registerTool: (_n: string, _d: unknown, fn: typeof h) => (h = fn) } as unknown as McpServer, c);
    return h;
  };
  const once = (args: string[]) => args.filter((x) => x === "-noThrow");
  const now = () => Date.now();
  const portPart = (t: string, port: number) => t.split("\n- port ").find((x) => x.startsWith(`${port}:`)) ?? "";

  const serverWrites = (log: string, crash = true, exits = false) => {
    sys.onSpawn = (args, pid) => {
      if (!args.includes("-server")) return;
      const dir = join(args[args.indexOf("-profile") + 1], "logs", "logs_2026-11-09_12-14-01");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "console.log"), log);
      if (crash) writeFileSync(join(dir, "crash.log"), CRASH_LOG);
      if (exits) sys.killed.push(pid);
    };
  };
  const start = (t: { world: string; root: string }, port: number) => {
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    return handler(registerMissionServer, config(home))({ action: "start", world: t.world, port, peers: 0, addonsDirs: [t.root], timeoutSec: 10 });
  };

  it("serverArgs, peerArgs and both game launch exes pass -noThrow once", async () => {
    const r = { port: 2521, gproj: "g", world: "w", addonsDirs: ["d"], addons: ["a"] };
    expect(once(serverArgs(r, "p"))).toHaveLength(1);
    expect(once(peerArgs(r, "p"))).toHaveLength(1);
    writeFileSync(join(home, "ArmaReforgerSteam.exe"), "");
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    const game = handler(registerGame, { ...config(home), clientProfilesRoot: join(home, "cli-nothrow") } as Config);
    for (const extra of [{}, { connect: "127.0.0.1:2001" }]) {
      await game({ action: "launch", lines: 80, ...extra });
      expect(once(sys.spawned.at(-1)!)).toHaveLength(1);
    }
  });

  it("start prints the report when the server is online, and nothing new for a clean log", async () => {
    const t = addon();
    serverWrites(VME_LOG);
    const r = await start(t, 2561);
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Server online**");
    expect(r.content[0].text).toContain("-noThrow");
    expectReport(r.content[0].text);
    serverWrites("12:00:00.000 DEFAULT      : Entered online game state.\r\n", false);
    const clean = await start(t, 2562);
    expect(clean.content[0].text).toContain("**Server online**");
    expectClean(clean.content[0].text);
  });

  it("start prints the report when the server cannot be pinned", async () => {
    const t = addon();
    sys.pids = [902];
    sys.failPins = new Set([902]);
    serverWrites(VME_LOG);
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    const r = await handler(registerMissionServer, config(home))({ action: "start", world: t.world, port: 2564, peers: 0, addonsDirs: [t.root], timeoutSec: 10, serverCpuMask: "0x3000", clientCpuMask: "0x0C00" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("**Server start failed**\nCheck failed: serverCpuMask 0x3000 could not be applied to server PID 902");
    expectReport(r.content[0].text);
  });

  it("start prints the report when the server is not ready", async () => {
    const t = addon();
    sys.pids = [901];
    serverWrites(VME_LOG.replace(/^.*Entered online.*\r\n/m, ""), true, true);
    const r = await start(t, 2563);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("**Server not ready** (the server exited)");
    expectReport(r.content[0].text);
  });

  it("start with no peers waits a settle after the online line: a script exception and crash.log written just after it are in the reply", async () => {
    const t = addon();
    const at = VME_LOG.indexOf("12:14:18.032");
    let dir = "";
    sys.onSpawn = (args) => {
      if (!args.includes("-server")) return;
      dir = join(args[args.indexOf("-profile") + 1], "logs", "logs_2026-11-09_12-14-01");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "console.log"), VME_LOG.slice(0, at));
    };
    sys.onSleep = (ms) => {
      if (ms !== SETTLE_MS) return;
      appendFileSync(join(dir, "console.log"), VME_LOG.slice(at));
      writeFileSync(join(dir, "crash.log"), CRASH_LOG);
    };
    const r = await start(t, 2566);
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Server online**");
    expectReport(r.content[0].text);
    expect(sys.sleeps).toEqual([SETTLE_MS]);
  });

  it("start waits no settle when the server is not online, or exited after the online line", async () => {
    const online = "12:00:00.000 DEFAULT      : Entered online game state.\r\n";
    const cases: [string, string, boolean, string][] = [
      ["failure line", "01:23:09.071 ENGINE    (F): Application hangs (force crash) 305 s\r\n", false, "**Server not ready** (stopped on:"],
      ["exited before online", "00:00:01.000 ENGINE       : loading\r\n", true, "**Server not ready** (the server exited)"],
      ["exited after online", online, true, "**Server exited**"],
    ];
    let port = 2567;
    for (const [why, log, exits, reply] of cases) {
      sys.killed = [];
      sys.sleeps = [];
      serverWrites(log, false, exits);
      const r = await start(addon(), port++);
      expect(r.content[0].text, why).toContain(reply);
      expect(sys.sleeps, why).not.toContain(SETTLE_MS);
    }
  });

  it("start with peers keeps the join wait and the pause between peers, and adds no settle", async () => {
    const t = addon();
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    let log = "";
    sys.onSpawn = (args) => {
      const profile = args[args.indexOf("-profile") + 1];
      if (args.includes("-server")) {
        log = join(profile, "logs", "logs_x", "console.log");
        mkdirSync(dirname(log), { recursive: true });
        writeFileSync(log, "12:00:00.000 DEFAULT      : Entered online game state.\r\n");
      } else appendFileSync(log, "12:00:09.000   NETWORK      : Players connected: 1 / 1\r\n");
    };
    const r = await handler(registerMissionServer, config(home))({ action: "start", world: t.world, port: 2570, peers: 1, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec: 2 });
    expect(r.content[0].text).toContain("All 1 peer(s) joined");
    expect(sys.sleeps).toEqual([2000]);
  });

  it("join and status print the report for the server and each peer; a clean run prints nothing new", async () => {
    const t = addon();
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    const setup = (port: number, vme: boolean) => {
      const dir = join(MISSION_ROOT, String(port));
      const serverDir = join(dir, "server");
      const logDir = join(serverDir, "logs", "logs_x");
      mkdirSync(logDir, { recursive: true });
      mkdirSync(join(dir, "peer1", "logs", "logs_x"), { recursive: true });
      writeFileSync(join(logDir, "console.log"), (vme ? VME_LOG : "12:00:00.000 DEFAULT      : Entered online game state.\r\n") + "12:15:00.000   NETWORK      : Players connected: 1 / 1\r\n");
      writeFileSync(join(dir, "peer1", "logs", "logs_x", "console.log"), "12:00:00.000 ENGINE       : loading\r\n");
      if (vme) {
        writeFileSync(join(logDir, "crash.log"), CRASH_LOG);
        writeFileSync(join(dir, "peer1", "logs", "logs_x", "crash.log"), "peer crashed\n");
      }
      writeFileSync(join(serverDir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: `mission-${port}`, pid: 701, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
      writeFileSync(join(dir, "run.json"), JSON.stringify({ port, gproj: join(t.dir, "addon.gproj"), world: "Worlds/Map/Me_TVT_Test.ent", addonsDirs: [t.root], addons: ["TestMission"] }));
      sys.servers = [{ pid: 701, ppid: 1, cmd: `x.exe -profile "${serverDir}"`, created: AFTER_OWNER }];
      sys.clients = [];
      sys.onSpawn = () => appendFileSync(join(logDir, "console.log"), "12:15:30.000   NETWORK      : Players connected: 2 / 2\r\n");
    };
    const tool = handler(registerMissionServer, config(home));

    setup(2564, true);
    const join1 = await tool({ action: "join", port: 2564, joinTimeoutSec: 5 });
    expect(join1.content[0].text).toContain("**Peer 2 joined**");
    expectReport(join1.content[0].text);
    expect(join1.content[0].text).toMatch(/\*\*server\*\*\n\*\*Script exceptions/);
    expect(join1.content[0].text).toContain("**peer1**\n**crash.log**");
    const status = portPart((await tool({ action: "status" })).content[0].text, 2564);
    expectReport(status);
    expect(status).toContain("**peer1**\n**crash.log**");

    setup(2565, false);
    const clean = await tool({ action: "join", port: 2565, joinTimeoutSec: 5 });
    expect(clean.content[0].text).toContain("**Peer 2 joined**");
    expectClean(clean.content[0].text);
    expectClean(portPart((await tool({ action: "status" })).content[0].text, 2565));
  });

  it("the duplicate refusal in the descriptions says Workshop downloads are not counted", () => {
    for (const [register, tool] of [[registerMissionServer, "mission_server"], [registerMod, "mod"]] as const) {
      let def!: { description: string };
      (register as (s: McpServer, c: Config, ...rest: unknown[]) => void)({ registerTool: (_n: string, d: typeof def) => { def = d; } } as unknown as McpServer, config(home), {}, {});
      expect(def.description, tool).toMatch(/two copies with the same GUID[^.]*\. Workshop downloads \(folders with ServerData\.json\) are not counted as a copy\./);
    }
  });

  it("the descriptions of mission_server and game say -noThrow and the script exception report", () => {
    for (const [register, tool] of [[registerMissionServer, "mission_server"], [registerGame, "game"]] as const) {
      let def!: { description: string };
      register({ registerTool: (_n: string, d: typeof def) => { def = d; } } as unknown as McpServer, config(home));
      expect(def.description, tool).toMatch(/-noThrow.*script exceptions/);
    }
  });
});

describe("mission_server: publication", () => {
  const exes = () => {
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
  };
  function stubs(retry = false) {
    let serverLog = "";
    let peers = 0;
    let attempts = 0;
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      const proc = { pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: SPAWN_AT + sys.spawned.length };
      if (args.includes("-server")) {
        const exits = ++attempts === 1 && retry;
        if (attempts > 1) {
          rmSync(dirname(serverLog), { recursive: true, force: true });
          sys.killed = [];
        }
        serverLog = join(profile, "logs", `logs_${attempts}`, "console.log");
        mkdirSync(dirname(serverLog), { recursive: true });
        writeFileSync(serverLog, exits ? "00:00:01.000 ENGINE       : loading\r\n" : "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
        sys.servers = [proc];
        if (exits) sys.killed.push(pid);
      } else {
        sys.clients.push(proc);
        appendFileSync(serverLog, `00:00:09.000   NETWORK      : Players connected: ${++peers} / ${peers}\r\n`);
      }
    };
  }
  const ready = { timeoutSec: 10, joinTimeoutSec: 2 };

  const receipts = (r: Result) => r.content[0].text.match(/^Launch recorded:.*$/gm) ?? [];
  const receipt = ({ kind, pid, created }: Parameters<typeof publishGameStart>[2]) =>
    `Launch recorded: ${kind} PID ${pid}, OS creation time ${created}. No background process watcher.`;
  it.each([false, true])("reports the published server and two peers, then only the later peer (preload retry: %s)", async (retry) => {
    exes();
    const t = addon();
    onTestFinished(() => rmSync(t.root, { recursive: true, force: true }));
    const port = retry ? 2592 : 2581;
    sys.pids = [...(retry ? [801] : []), 801, 802, 803, 804];
    stubs(retry);
    const tool = handler2(config(home));
    const r = await tool({ action: "start", world: t.world, port, peers: 2, addonsDirs: [t.root], ...ready });
    expect(r.isError, r.content[0].text).toBeUndefined();
    expect(r.content[0].text).toContain("All 2 peer(s) joined");
    if (retry) expect(r.content[0].text).toContain("started once more");
    const j = await tool({ action: "join", port, joinTimeoutSec: 2 });
    expect(j.content[0].text).toContain("**Peer 3 joined** (PID 804)");

    const submitted = vi.mocked(publishGameStart).mock.calls.map(([, , record]) => record);
    expect(submitted.map(({ kind, pid, created }) => [kind, pid, created])).toEqual([
      ...(retry ? [["server", 801, SPAWN_AT + 1]] : []),
      ["server", 801, SPAWN_AT + 1 + Number(retry)],
      ["client", 802, SPAWN_AT + 2 + Number(retry)],
      ["client", 803, SPAWN_AT + 3 + Number(retry)],
      ["client", 804, SPAWN_AT + 4 + Number(retry)],
    ]);
    for (const record of submitted) expect(record.created).not.toEqual(record.startedAt);
    expect(receipts(r)).toEqual(submitted.slice(-4, -1).map(receipt));
    expect(receipts(j)).toEqual([receipt(submitted.at(-1)!)]);
  });

  it("a join interrupted by server exit uses the join result and never waits for the old watcher", async () => {
    exes();
    const t = addon();
    onTestFinished(() => rmSync(t.root, { recursive: true, force: true }));
    const port = 2593;
    sys.pids = [801, 802];
    stubs();
    const tool = handler2(config(home));
    const r = await tool({ action: "start", world: t.world, port, peers: 0, addonsDirs: [t.root], ...ready });
    expect(r.isError, r.content[0].text).toBeUndefined();
    sys.onSpawn = (_args, pid) => {
      sys.clients.push({ pid, ppid: 1, cmd: "x.exe", created: SPAWN_AT + 2 });
      sys.killed.push(801);
      putState(join(MISSION_ROOT, String(port), "server", INSTANCE_FILE), { pid: 801 });
    };
    const j = await withoutWatcherIO(() => tool({ action: "join", port, joinTimeoutSec: 2 }), () => join(MISSION_ROOT, String(port), "run.json"));
    expect(j.isError).toBe(true);
    expect(j.content[0].text).toContain("**Peer 1 did not join**");
    expect(sys.polls).toBe(0);
  });

  it("spawns nothing for a start that is refused or fails before the instance file is written", async () => {
    exes();
    const t = addon();
    const same = addon();
    const own = (pid: number, dir: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: "s", pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
      return { pid, ppid: 1, cmd: `x.exe -profile "${dir}"`, created: AFTER_OWNER };
    };
    sys.servers = [{ pid: 4242, ppid: 1, cmd: "ArmaReforgerServerDiag.exe -addr 127.0.0.1:2582 -profile C:\\other", created: 0 }, own(705, join(MISSION_ROOT, "2583", "server"))];
    const go = (port: number, extra: Record<string, unknown> = {}, c = config(home)) =>
      handler2(c)({ action: "start", world: t.world, port, peers: 0, addonsDirs: [t.root], timeoutSec: 10, ...extra });
    const refused: [string, () => Promise<Result>][] = [
      ["bad world", () => handler2(config(home))({ action: "start", world: "relative.ent", port: 2584 })],
      ["extraArgs", () => go(2585, { extraArgs: ["-profile", "x"] })],
      ["one cpu mask", () => go(2586, { serverCpuMask: "0x3000" })],
      ["no exe", () => go(2587, {}, { ...config(home), serverPath: join(home, "nowhere") } as Config)],
      ["port in use", () => go(2582)],
      ["run still running", () => go(2583)],
      ["duplicate addon", () => go(2588, { addonsDirs: [t.root, same.root] })],
    ];
    for (const [why, run] of refused) expect((await run()).isError, why).toBe(true);
    expect(sys.spawned).toEqual([]);
  });

  it("includes only the server receipt when a peer is refused for RAM", async () => {
    exes();
    const t = addon();
    sys.pids = [801];
    stubs();
    sys.freeBytes = 3.5 * 2 ** 30;
    const r = await handler2(config(home))({ action: "start", world: t.world, port: 2589, peers: 1, addonsDirs: [t.root], ...ready });
    expect(r.content[0].text).toContain("a peer could not start: Not enough free RAM");
    expect(receipts(r)).toEqual([receipt(vi.mocked(publishGameStart).mock.calls[0][2])]);
  });

  it("omits the receipt when the server's instance file cannot be written, although it was spawned", async () => {
    exes();
    const t = addon();
    sys.pids = [801];
    sys.onSpawn = (_args, pid) => void sys.servers.push({ pid, ppid: 1, cmd: "x.exe", created: Date.now() });
    mkdirSync(join(MISSION_ROOT, "2590", "server", INSTANCE_FILE), { recursive: true });
    const r = await handler2(config(home))({ action: "start", world: t.world, port: 2590, peers: 0, addonsDirs: [t.root], timeoutSec: 10 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Server not recorded** (pid 801): ${join(MISSION_ROOT, "2590", "server", INSTANCE_FILE)} is not a regular file, so no launch record is written there. The process was not ended (PID 801). It has no launch record, so it must be ended by hand. No peers were started.`);
    expect(r.content[0].text).not.toContain("Launch recorded:");
    expect(sys.spawned).toHaveLength(1);
    expect(sys.killed).toEqual([]);
    expect(sys.killFlags).toEqual([]);
    expect(existsSync(join(MISSION_ROOT, "2590", "run.json"))).toBe(false);
  });

  it("E-Q4: a server whose record failed and that is still running gets the neutral heading, is not ended and must be ended by hand", async () => {
    exes();
    const t = addon();
    sys.pids = [801];
    sys.onSpawn = (_args, pid) => void sys.servers.push({ pid, ppid: 1, cmd: "x.exe", created: Date.now() });
    mkdirSync(join(MISSION_ROOT, "2952", "server", INSTANCE_FILE), { recursive: true });
    const r = await handler2(config(home))({ action: "start", world: t.world, port: 2952, peers: 0, addonsDirs: [t.root], timeoutSec: 10 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Server not recorded** (pid 801): ${join(MISSION_ROOT, "2952", "server", INSTANCE_FILE)} is not a regular file, so no launch record is written there. The process was not ended (PID 801). It has no launch record, so it must be ended by hand. No peers were started.`);
    expect(sys.killed).toEqual([]);
  });

  it.each(NOT_THE_SPAWNED)("X5: a server whose record failed, %s, is not ended and the reply says it could not be confirmed and gives the PID", async (_what, delta) => {
    exes();
    const t = addon();
    sys.pids = [801];
    notTheSpawned(delta);
    const port = 2960 + NOT_THE_SPAWNED.findIndex(([, d]) => d === delta);
    const record = join(MISSION_ROOT, String(port), "server", INSTANCE_FILE);
    mkdirSync(record, { recursive: true });
    const r = await handler2(config(home))({ action: "start", world: t.world, port, peers: 0, addonsDirs: [t.root], timeoutSec: 10 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Server not recorded** (pid 801): ${record} is not a regular file, so no launch record is written there. The process could not be confirmed as the one this call started, and it was not ended (PID 801). Check that the process at that PID is the one you started before you end it by hand. No peers were started.`);
    expect(sys.killed).toEqual([]);
  });

  it("E-Q2b: a junction that replaces the server's folder after the spawn is not written through: its target is unchanged and the server just started is not ended", async (ctx) => {
    exes();
    const t = addon();
    sys.pids = [801];
    const target = mkdtempSync(join(home, "server-dir-target-"));
    writeFileSync(join(target, "keep.txt"), "keep");
    const serverDir = join(MISSION_ROOT, "2951", "server");
    onTestFinished(() => {
      if (lstatSync(serverDir, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(serverDir, { recursive: false, force: true });
    });
    let failed: NodeJS.ErrnoException | undefined;
    sys.onSpawn = (_args, pid) => {
      sys.servers.push({ pid, ppid: 1, cmd: "x.exe", created: Date.now() });
      rmSync(serverDir, { recursive: true, force: true });
      try {
        symlinkSync(target, serverDir, "junction");
      } catch (e) {
        failed = e as NodeJS.ErrnoException;
      }
    };
    const r = await handler2(config(home))({ action: "start", world: t.world, port: 2951, peers: 0, addonsDirs: [t.root], timeoutSec: 10 });
    if (failed) {
      if (["EPERM", "EACCES"].includes(failed.code ?? "")) return ctx.skip(`junctions cannot be created by this account (${failed.code})`);
      throw failed;
    }
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Server not recorded** (pid 801): ${serverDir} is a junction or symbolic link, so no launch record is written under it`);
    expect(r.content[0].text).toContain("The process was not ended (PID 801). It has no launch record, so it must be ended by hand. No peers were started.");
    expect(sys.killed).toEqual([]);
    expect(sys.killFlags).toEqual([]);
    expect(readdirSync(target)).toEqual(["keep.txt"]);
  });

  it("S2: a junction at the port folder refuses start before the server folder is made: nothing is spawned or created in its target and no record is written", async (ctx) => {
    exes();
    const t = addon();
    sys.pids = [802];
    const target = mkdtempSync(join(home, "port-start-target-"));
    writeFileSync(join(target, "keep.txt"), "keep");
    const portDir = join(MISSION_ROOT, "2953");
    onTestFinished(() => {
      if (lstatSync(portDir, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(portDir, { recursive: false, force: true });
    });
    mkdirSync(MISSION_ROOT, { recursive: true });
    try {
      symlinkSync(target, portDir, "junction");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (["EPERM", "EACCES"].includes(code)) return ctx.skip(`junctions cannot be created by this account (${code})`);
      throw e;
    }
    const r = await handler2(config(home))({ action: "start", world: t.world, port: 2953, peers: 0, addonsDirs: [t.root], timeoutSec: 10 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${portDir} is a junction or symbolic link, so no server profile folder is made under it. Nothing was started.`);
    expect(sys.spawned).toEqual([]);
    expect(sys.killed).toEqual([]);
    expect(readdirSync(target, { recursive: true })).toEqual(["keep.txt"]);
  });

  it("S4: a symbolic link at run.json refuses start before anything is made or spawned: it is named, nothing is written through it and no record is made", async (ctx) => {
    exes();
    const t = addon();
    sys.pids = [803];
    const sentinel = join(mkdtempSync(join(home, "runjson-target-")), "sentinel.json");
    writeFileSync(sentinel, "SENTINEL-BYTES");
    const portDir = join(MISSION_ROOT, "2954");
    const link = join(portDir, "run.json");
    onTestFinished(() => {
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(link, { recursive: false, force: true });
    });
    mkdirSync(portDir, { recursive: true });
    try {
      symlinkSync(sentinel, link, "file");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (["EPERM", "EACCES"].includes(code)) return ctx.skip(`file links cannot be created by this account (${code})`);
      throw e;
    }
    const r = await handler2(config(home))({ action: "start", world: t.world, port: 2954, peers: 0, addonsDirs: [t.root], timeoutSec: 10 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${link} is a junction or symbolic link, so run.json is not written through it. Nothing was started.`);
    expect(sys.spawned).toEqual([]);
    expect(sys.killed).toEqual([]);
    expect(readFileSync(sentinel, "utf-8")).toBe("SENTINEL-BYTES");
    expect(readdirSync(portDir)).toEqual(["run.json"]);
  });

});

let stateSeq = 0;
function putState(instance: string, over: Record<string, unknown> = {}) {
  const s = {
    pid: 31820, kind: "server", instance, ownerPid: 99999, watcherPid: 4242, state: "ended_vme", since: Date.now(), samples: 3, updated: Date.now(),
    dialog: { title: "Virtual machine exception", text: "NULL pointer to instance" }, saved: "C:\\crash\\server_x", ...over,
  };
  mkdirSync(PROC_WATCH_DIR, { recursive: true });
  writeFileSync(join(PROC_WATCH_DIR, `${s.pid}_${stateSeq++}.json`), JSON.stringify(s));
}

async function withoutWatcherIO(request: () => Promise<Result>, expectedRead: () => string) {
  const paths: string[] = [];
  fsReads.paths = paths;
  try {
    const result = await request();
    expect(paths).toContain(expectedRead());
    expect(paths.filter((path) => path.startsWith(PROC_WATCH_DIR))).toEqual([]);
    expect(result.content[0].text).not.toMatch(/^- Process watcher|ended after a VM exception/m);
    return result;
  } finally {
    fsReads.paths = undefined;
  }
}
describe("mission_server status: port", () => {
  const run = (port: number, crash: string) => {
    const serverDir = join(MISSION_ROOT, String(port), "server");
    const logDir = join(serverDir, "logs", "logs_x");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "console.log"), "12:00:00.000 DEFAULT      : Entered online game state.\r\n");
    writeFileSync(join(logDir, "crash.log"), crash);
    writeFileSync(join(serverDir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: `mission-${port}`, pid: port, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: 1000, exe: "x" }));
    return { log: join(logDir, "console.log"), proc: { pid: port, ppid: 1, cmd: `x.exe -profile "${serverDir}" -addr 127.0.0.1:${port}`, created: 1000 } };
  };
  const two = () => {
    const a = run(2610, "Reason: alpha-crash");
    const b = run(2611, "Reason: bravo-crash");
    sys.servers = [a.proc, b.proc];
    return { a, b };
  };

  it("with port, shows that port's row, log, errors and instance row, and nothing of another port", async () => {
    const { a, b } = two();
    putState(join(MISSION_ROOT, "2610", "server", INSTANCE_FILE), { pid: 2610 });
    putState(join(MISSION_ROOT, "2611", "server", INSTANCE_FILE), { pid: 2611 });
    writeFileSync(join(PROC_WATCH_DIR, "2610.lock"), "foreign lock");
    writeFileSync(join(PROC_WATCH_DIR, "2610_1000.json"), "{ malformed");
    const t = (await withoutWatcherIO(() => handler2(config(home))({ action: "status", port: 2610 }), () => a.log)).content[0].text;
    expect(t).toContain("- port 2610: 1 process(es) running, online, no GAME state yet");
    expect(t).toContain(a.log);
    expect(t).toContain("Reason: alpha-crash");
    expect(t).toContain("mission-2610");
    expect(t).not.toContain("port 2611");
    expect(t).not.toContain(b.log);
    expect(t).not.toContain("bravo-crash");
    expect(t).not.toContain("mission-2611");
  });

  it("without port, shows every port as before", async () => {
    const { a, b } = two();
    const t = (await handler2(config(home))({ action: "status" })).content[0].text;
    for (const [port, r, word] of [[2610, a, "alpha"], [2611, b, "bravo"]] as const) {
      expect(t).toContain(`- port ${port}: 1 process(es) running`);
      expect(t).toContain(r.log);
      expect(t).toContain(`${word}-crash`);
      expect(t).toContain(`mission-${port}`);
    }
  });

  it("a port with no folder says there is no run on it", async () => {
    two();
    const t = (await handler2(config(home))({ action: "status", port: 2612 })).content[0].text;
    expect(t).toContain("No run on port 2612.");
    expect(t).not.toContain("- port 261");
    expect(t).not.toContain("mission-26");
  });

  it("the port description says status filters by it", () => {
    let def!: { inputSchema: { port: { description: string } } };
    registerMissionServer({ registerTool: (_n: string, d: typeof def) => { def = d; } } as unknown as McpServer, config(home));
    expect(def.inputSchema.port.description).toContain("status lists only this port");
  });
});

function handler2(c: Config) {
  let h: (a: Record<string, unknown>) => Promise<Result> = async () => ({ content: [] });
  registerMissionServer({ registerTool: (_n: string, _d: unknown, fn: typeof h) => (h = fn) } as unknown as McpServer, c);
  return h;
}

describe("mission_server: independent exit evidence", () => {
  const exes = () => {
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
  };
  const serverState = (port: number, over: Record<string, unknown> = {}) => putState(join(MISSION_ROOT, String(port), "server", INSTANCE_FILE), { pid: 901, ...over });
  const start = (port: number) => {
    exes();
    const t = addon();
    return handler2(config(home))({ action: "start", world: t.world, port, peers: 0, addonsDirs: [t.root], timeoutSec: 10 });
  };

  it("start with no peers reports a server that is gone after the settle as exited, with crash.log and no watcher poll, as an error", async () => {
    sys.pids = [905];
    let dir = "";
    sys.onSpawn = (args) => {
      dir = join(args[args.indexOf("-profile") + 1], "logs", "logs_x");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "console.log"), "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
    };
    sys.onSleep = (ms) => {
      if (ms !== SETTLE_MS) return;
      writeFileSync(join(dir, "crash.log"), CRASH_LOG);
      sys.killed.push(905);
      serverState(2801, { pid: 905 });
    };
    const r = await withoutWatcherIO(() => start(2801), () => join(dir, "crash.log"));
    const t = r.content[0].text;
    expect(r.isError).toBe(true);
    expect(t).toContain("**Server exited**");
    expect(t).not.toContain("**Server online**");
    expect(t).toContain("Server PID 905 on 127.0.0.1:2801");
    expect(t).not.toMatch(/^- Process watcher|ended after a VM exception/m);
    expect(sys.polls).toBe(0);
    expect(t).toContain("Reason: Access violation");
    expect(sys.sleeps).toEqual([SETTLE_MS]);
  });

  it("start does not wait when the process is still running", async () => {
    sys.pids = [903];
    sys.onSpawn = (args) => {
      const log = join(args[args.indexOf("-profile") + 1], "logs", "logs_x", "console.log");
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, "01:23:09.071 ENGINE    (F): Application hangs (force crash) 305 s\r\n");
    };
    const r = await start(2603);
    expect(r.content[0].text).toContain("**Server not ready** (stopped on:");
    expect(sys.polls).toBe(0);
  });

  it("start does not wait when the wait ended on a failure line, even if the process is gone by then", async () => {
    sys.pids = [904];
    sys.onSpawn = (args, pid) => {
      const log = join(args[args.indexOf("-profile") + 1], "logs", "logs_x", "console.log");
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, "01:23:09.071 ENGINE    (F): Application hangs (force crash) 305 s\r\n");
      sys.killed.push(pid);
    };
    const r = await start(2606);
    expect(r.content[0].text).toContain("**Server not ready** (stopped on:");
    expect(r.content[0].text).not.toContain("Process watcher");
    expect(sys.polls).toBe(0);
  });

  it("start with peers that did not join ignores a peer's old watcher state", async () => {
    exes();
    const t = addon();
    sys.pids = [801, 802];
    let serverLog = "";
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      const proc = { pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: Date.now() };
      if (args.includes("-server")) {
        serverLog = join(profile, "logs", "logs_x", "console.log");
        mkdirSync(dirname(serverLog), { recursive: true });
        writeFileSync(serverLog, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
        sys.servers.push(proc);
      } else {
        sys.clients.push(proc);
        sys.killed.push(pid);
      }
    };
    putState(join(MISSION_ROOT, "2604", "peer1", INSTANCE_FILE), { pid: 802, kind: "client" });
    const r = await handler2(config(home))({ action: "start", world: t.world, port: 2604, peers: 1, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Not all peers joined");
    expect(r.content[0].text).not.toMatch(/^- Process watcher|ended after a VM exception/m);
    expect(sys.polls).toBe(0);
  });

  it("start with peers that did not join waits for nothing and shows no state when every process is still alive", async () => {
    exes();
    const t = addon();
    sys.pids = [801, 802];
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      const proc = { pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: Date.now() };
      if (args.includes("-server")) {
        const log = join(profile, "logs", "logs_x", "console.log");
        mkdirSync(dirname(log), { recursive: true });
        writeFileSync(log, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
        sys.servers.push(proc);
      } else {
        sys.clients.push(proc);
        putState(join(MISSION_ROOT, "2607", "peer1", INSTANCE_FILE), { pid, kind: "client" });
      }
    };
    const r = await handler2(config(home))({ action: "start", world: t.world, port: 2607, peers: 1, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Not all peers joined");
    expect(r.content[0].text).not.toContain("Process watcher");
    expect(sys.polls).toBe(0);
  });

});

describe("mission_server: log text is data, and join reports the run (MS-1)", () => {
  const tool = () => handler2(config(home));
  const exes = () => {
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
  };
  const serverLogs = (consoleText: string) => {
    sys.onSpawn = (args) => {
      const dir = join(args[args.indexOf("-profile") + 1], "logs", "logs_x");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "console.log"), consoleText);
    };
  };
  const start = (port: number) => {
    exes();
    const t = addon();
    return tool()({ action: "start", world: t.world, port, peers: 0, addonsDirs: [t.root], timeoutSec: 10 });
  };

  it("the line the start stopped on stays inside one code block, even with a closing fence in it", async () => {
    serverLogs("01:23:09.071 ENGINE    (F): Application hangs ``` **bold** [link](x)\r\n");
    const r = await start(2701);
    const t = r.content[0].text;
    expect(t).toContain("**Server not ready** (stopped on: the log line below).");
    expect(t).toContain("```\n01:23:09.071 ENGINE    (F): Application hangs ''' **bold** [link](x)\n```");
    expect(t.match(/```/g)).toHaveLength(2);
  });

  it("the matched online line stays inside one code block, even with a closing fence in it", async () => {
    serverLogs("12:00:00.000 DEFAULT      : Entered online game state. ``` **bold** [link](x)\r\n");
    const r = await start(2702);
    const t = r.content[0].text;
    expect(t).toContain("**Server online** after");
    expect(t).toContain("```\n12:00:00.000 DEFAULT      : Entered online game state. ''' **bold** [link](x)\n```");
    expect(t.match(/```/g)).toHaveLength(2);
  });

  const runningServer = (port: number, cpu?: { server: number; client: number }) => {
    exes();
    const t = addon();
    const dir = join(MISSION_ROOT, String(port));
    const serverDir = join(dir, "server");
    const logDir = join(serverDir, "logs", "logs_x");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "console.log"), VME_LOG + "\r\n12:15:00.000   NETWORK      : Players connected: 1 / 1\r\n");
    writeFileSync(join(logDir, "crash.log"), CRASH_LOG);
    writeFileSync(join(serverDir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: `mission-${port}`, pid: 701, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
    writeFileSync(join(dir, "run.json"), JSON.stringify({ port, gproj: join(t.dir, "addon.gproj"), world: "Worlds/Map/Me_TVT_Test.ent", addonsDirs: [t.root], addons: ["TestMission"], cpu }));
    sys.servers = [{ pid: 701, ppid: 1, cmd: `x.exe -profile "${serverDir}"`, created: AFTER_OWNER }];
    sys.clients = [];
  };

  it("join includes the run report when the new client cannot start", async () => {
    runningServer(2703);
    sys.freeBytes = 1 * 2 ** 30;
    const r = await tool()({ action: "join", port: 2703, joinTimeoutSec: 1 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Not enough free RAM for another game client");
    expect(sys.spawned).toEqual([]);
    expectReport(r.content[0].text);
  });

  it("join includes the run report when the client CPU mask cannot be applied", async () => {
    runningServer(2704, { server: 0x3000, client: 0xc00 });
    sys.pids = [730];
    sys.failPins = new Set([730]);
    const r = await tool()({ action: "join", port: 2704, joinTimeoutSec: 1 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Check failed: clientCpuMask 0xc00 could not be applied to the new peer 1 (PID 730)");
    expectReport(r.content[0].text);
  });

  it("start with addonsDirs [] lists only the folder that holds the world's addon, sibling addons included", async () => {
    exes();
    const t = addon();
    mkdirSync(join(t.root, "Sibling Addon"));
    serverLogs("12:00:00.000 DEFAULT      : Entered online game state.\r\n");
    const r = await tool()({ action: "start", world: t.world, port: 2705, peers: 0, addonsDirs: [], timeoutSec: 10 });
    expect(r.isError).toBeUndefined();
    expect(sys.spawned).toHaveLength(1);
    const argv = sys.spawned[0];
    expect(argv.filter((x) => x === "-addonsDir")).toHaveLength(1);
    expect(argv[argv.indexOf("-addonsDir") + 1]).toBe(t.root);
  });
});

describe("BattlEye check on every start (MP-1)", () => {
  const handler = (register: (s: McpServer, c: Config) => void, c: Config) => {
    let h: (a: Record<string, unknown>) => Promise<Result> = async () => ({ content: [] });
    register({ registerTool: (_n: string, _d: unknown, fn: typeof h) => (h = fn) } as unknown as McpServer, c);
    return h;
  };
  const now = () => Date.now();
  const clean = { services: () => [] as string[], processes: () => [] as string[], modules: () => [] as string[] | undefined, alive: () => true };
  const OFF = (count: string) => `BattlEye: off (service not running; no BattlEye module in ${count})`;
  const exes = () => ["ArmaReforgerServerDiag.exe", "ArmaReforgerSteamDiag.exe", "ArmaReforgerSteam.exe"].forEach((f) => writeFileSync(join(home, f), ""));
  let clients = 0;
  const game = () => handler(registerGame, { ...config(home), clientProfilesRoot: join(home, `cli-be-${clients++}`) } as Config);
  let serverLog = "";

  beforeEach(() => Object.assign(probe, clean));

  const stubSpawns = (foreign = 900) => {
    sys.servers = [];
    sys.clients = [{ pid: foreign, ppid: 1, cmd: 'ArmaReforgerSteamDiag.exe -profile "C:\\elsewhere"', created: now() }];
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      const cmd = `x.exe -profile "${profile}"`;
      if (args.includes("-server")) {
        serverLog = join(profile, "logs", "logs_x", "console.log");
        mkdirSync(dirname(serverLog), { recursive: true });
        writeFileSync(serverLog, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
        sys.servers.push({ pid, ppid: 1, cmd, created: now() });
      } else {
        sys.clients.push({ pid, ppid: 1, cmd, created: now() });
        appendFileSync(serverLog, "00:00:05.000   NETWORK      : Players connected: 1 / 1\r\n");
      }
    };
  };
  const startRun = (port: number, peers: number) => {
    exes();
    const t = addon();
    return handler(registerMissionServer, config(home))({ action: "start", world: t.world, port, peers, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec: 2 });
  };
  const joinTarget = (port: number) => {
    exes();
    const t = addon();
    const serverDir = join(MISSION_ROOT, String(port), "server");
    serverLog = join(serverDir, "logs", "logs_x", "console.log");
    mkdirSync(dirname(serverLog), { recursive: true });
    writeFileSync(serverLog, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
    writeFileSync(join(serverDir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: `mission-${port}`, pid: 701, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x", profileDir: serverDir }));
    writeFileSync(join(MISSION_ROOT, String(port), "run.json"), JSON.stringify({ port, gproj: join(t.dir, "addon.gproj"), world: "Worlds/Map/Me_TVT_Test.ent", addonsDirs: [t.root], addons: ["TestMission"] }));
    sys.servers = [{ pid: 701, ppid: 1, cmd: `x.exe -profile "${serverDir}"`, created: AFTER_OWNER }];
    sys.clients = [];
    sys.pids = [710];
    sys.onSpawn = (args, pid) => {
      sys.clients.push({ pid, ppid: 1, cmd: `x.exe -profile "${args[args.indexOf("-profile") + 1]}"`, created: now() });
      appendFileSync(serverLog, "00:00:05.000   NETWORK      : Players connected: 1 / 1\r\n");
    };
  };

  it("D1: a running BattlEye service or process refuses start, join and game launch before anything is spawned", async () => {
    for (const found of [{ services: () => ["BEService_x64"] }, { processes: () => ["BEService.exe"] }]) {
      Object.assign(probe, clean, found);
      const what = found.services ? "service BEService_x64" : "process BEService.exe";
      const s = await startRun(2901, 1);
      expect(s.isError).toBe(true);
      expect(s.content[0].text).toBe(`BattlEye is running (${what}). Nothing was started.`);
      joinTarget(2902);
      const j = await handler(registerMissionServer, config(home))({ action: "join", port: 2902, joinTimeoutSec: 1 });
      expect(j.isError).toBe(true);
      expect(j.content[0].text).toBe(`join refused: BattlEye is running (${what}). No client was started.`);
      const g = await game()({ action: "launch", lines: 80 });
      expect(g.isError).toBe(true);
      expect(g.content[0].text).toBe(`BattlEye is running (${what}). Nothing was started.`);
      expect(sys.spawned).toEqual([]);
    }
    expect(existsSync(join(MISSION_ROOT, "2901"))).toBe(false);
  });

  it("R2: a throwing process query refuses start, join and game launch and spawns nothing", async () => {
    probe.processes = () => { throw new Error("tasklist gave no process list"); };
    const msg = "The BattlEye check could not run (tasklist gave no process list)";
    const s = await startRun(2912, 0);
    expect(s.isError).toBe(true);
    expect(s.content[0].text).toBe(`${msg}. Nothing was started.`);
    joinTarget(2913);
    const j = await handler(registerMissionServer, config(home))({ action: "join", port: 2913, joinTimeoutSec: 2 });
    expect(j.content[0].text).toBe(`join refused: ${msg}. No client was started.`);
    const g = await game()({ action: "launch", lines: 80 });
    expect(g.content[0].text).toBe(`${msg}. Nothing was started.`);
    expect(sys.spawned).toEqual([]);
  });

  it("R4: a server with 0 peers that is gone at the check gets BattlEye: not checked and no BattlEye: off line", async () => {
    stubSpawns();
    sys.pids = [804];
    probe.modules = () => undefined;
    probe.alive = () => false;
    const r = await startRun(2914, 0);
    expect(r.content[0].text).toContain("BattlEye: not checked (no started process was running at the check)");
    expect(r.content[0].text).not.toContain("BattlEye: off");
  });

  it("D2: a check that cannot run refuses on Windows with the reason and spawns nothing; elsewhere the start goes on", async () => {
    probe.services = () => { throw new Error("powershell is blocked"); };
    const s = await startRun(2903, 0);
    expect(s.isError).toBe(true);
    expect(s.content[0].text).toBe("The BattlEye check could not run (powershell is blocked). Nothing was started.");
    const g = await game()({ action: "launch", lines: 80 });
    expect(g.content[0].text).toBe("The BattlEye check could not run (powershell is blocked). Nothing was started.");
    expect(sys.spawned).toEqual([]);

    sys.platform = "linux";
    const l = await game()({ action: "launch", lines: 80 });
    expect(l.isError).toBeUndefined();
    expect(l.content[0].text).toContain("BattlEye: not checked (Windows only)");
    expect(sys.spawned).toHaveLength(1);
  });

  it("P2 (Q1): a BattlEye module in the server ends nothing and starts no peer: the reply names the check and the PID left running", async () => {
    stubSpawns();
    sys.pids = [801, 802];
    const spawn = sys.onSpawn!;
    sys.onSpawn = (args, pid) => (spawn(args, pid), plantChild(pid));
    let before = runFiles(2904);
    probe.modules = (pid) => ((before = runFiles(2904)), pid === 801 ? ["ntdll.dll", "BEServer_x64.dll"] : []);
    const r = await startRun(2904, 1);
    expectEndsNothing(r, 2904, [801, 900, 9801], before, 1, [
      "**Server start failed**",
      "Check failed: BattlEye module loaded in PID 801 (BEServer_x64.dll)",
      "Left running: server PID 801",
      "Stop them with: mission_server stop (port 2904; this stops the whole run on that port)",
      "No peers were started.",
    ]);
  });

  it("P4 (Q1): a BattlEye module in a peer ends nothing: the server and the peers this call started are named as left running, a foreign client is not", async () => {
    stubSpawns();
    sys.pids = [801, 802];
    const spawn = sys.onSpawn!;
    sys.onSpawn = (args, pid) => (spawn(args, pid), plantChild(pid));
    let before = runFiles(2905);
    probe.modules = (pid) => ((before = runFiles(2905)), pid === 802 ? ["BEClient_x64.dll"] : ["ntdll.dll"]);
    const r = await startRun(2905, 1);
    expectEndsNothing(r, 2905, [801, 802, 900, 9801, 9802], before, 2, [
      "**Run not continued**",
      "Check failed: BattlEye module loaded in PID 802 (BEClient_x64.dll)",
      "Left running: server PID 801, peer 1 PID 802",
      "Stop them with: mission_server stop (port 2905; this stops the whole run on that port)",
    ]);
  });

  it("D3: a module list that cannot be read counts as a failed check, and the run is left running", async () => {
    stubSpawns();
    sys.pids = [801];
    probe.modules = () => { throw new Error("Windows would not list its modules"); };
    const r = await startRun(2906, 0);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Check failed: The BattlEye check could not list the modules of PID 801 (Windows would not list its modules)\nLeft running: server PID 801");
    expect(sys.killFlags).toEqual([]);
    expect(sys.killed).toEqual([]);
  });

  it("P6 (Q1): a BattlEye module in the peer a join started ends nothing: only that peer is named as left running", async () => {
    joinTarget(2907);
    plantChild(701);
    const spawn = sys.onSpawn!;
    sys.onSpawn = (args, pid) => (spawn(args, pid), plantChild(pid));
    let before = runFiles(2907);
    probe.modules = () => ((before = runFiles(2907)), ["BEClient_x64.dll"]);
    const r = await handler(registerMissionServer, config(home))({ action: "join", port: 2907, joinTimeoutSec: 2 });
    expectEndsNothing(r, 2907, [701, 710, 9701, 9710], before, 1, [
      "**Peer not joined**",
      "Check failed: BattlEye module loaded in PID 710 (BEClient_x64.dll)",
      "Left running: peer 1 PID 710",
      "Stop them with: mission_server stop (port 2907; this stops the whole run on that port)",
    ]);
  });

  it("D3: game launch does not end the client it started when it loaded a BattlEye module: the reply gives the PID and `game stop`", async () => {
    sys.pids = [610];
    sys.clients = [{ pid: 610, ppid: 1, cmd: "x.exe", created: now() }];
    probe.modules = () => ["BEClient_x64.dll"];
    exes();
    const r = await game()({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("**Game launch failed** (pid 610): BattlEye module loaded in PID 610 (BEClient_x64.dll). The process was not ended (PID 610). End it with `game stop`.");
    expect(sys.killed).toEqual([]);
  });

  it("F3: a module list Windows would not give for a live client does not end that client: the reply gives the PID and `game stop`", async () => {
    sys.pids = [612];
    sys.clients = [{ pid: 612, ppid: 1, cmd: "x.exe", created: now() }];
    probe.modules = () => undefined;
    exes();
    const r = await game()({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("**Game launch failed** (pid 612): could not list the modules of PID 612. The process was not ended (PID 612). End it with `game stop`.");
    expect(sys.killed).toEqual([]);
  });

  it("F4: a client already gone at the check gets no BattlEye: off line, from game launch and from join", async () => {
    probe.modules = () => undefined;
    probe.alive = () => false;
    sys.pids = [613];
    exes();
    const g = await game()({ action: "launch", lines: 80 });
    expect(g.content[0].text).toContain("BattlEye: not checked (the client was not running at the check)");
    expect(g.content[0].text).not.toContain("BattlEye: off");

    joinTarget(2911);
    const j = await handler(registerMissionServer, config(home))({ action: "join", port: 2911, joinTimeoutSec: 2 });
    expect(j.content[0].text).toContain("BattlEye: not checked (the client was not running at the check)");
    expect(j.content[0].text).not.toContain("BattlEye: off");
  });

  it("D4: a clean start says BattlEye: off with the number of processes listed", async () => {
    stubSpawns();
    sys.pids = [801, 802];
    const listed: number[] = [];
    probe.modules = (pid) => (listed.push(pid), ["ntdll.dll", "KERNEL32.DLL"]);
    const r = await startRun(2908, 1);
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain(OFF("2 processes"));
    expect(listed).toEqual([801, 802]);

    sys.pids = [803];
    const solo = await startRun(2909, 0);
    expect(solo.content[0].text).toContain(OFF("1 process"));

    joinTarget(2910);
    const j = await handler(registerMissionServer, config(home))({ action: "join", port: 2910, joinTimeoutSec: 2 });
    expect(j.isError).toBeUndefined();
    expect(j.content[0].text).toContain(OFF("1 process"));

    sys.pids = [611];
    const g = await game()({ action: "launch", lines: 80 });
    expect(g.content[0].text).toContain(OFF("1 process"));
  });
});

describe("mission_server start: dependencies from the Workshop cache, and the preload retry", () => {
  const B = "BBBB000000000002", C = "CCCC000000000003", D = "DDDD000000000004";
  const gproj = (id: string, guid: string, deps: string[]) =>
    `GameProject {\n ID "${id}"\n GUID "${guid}"\n${deps.length ? ` Dependencies {\n  ${deps.map((d) => `"${d}"`).join(" ")}\n }\n` : ""}}\n`;
  const workshop = (cache: string, name: string, guid: string, deps: [string, string][] = []) => {
    const dir = join(cache, `${name.replace(/ /g, "")}_${guid}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), gproj(name.replace(/ /g, ""), guid, deps.map(([g]) => g)));
    writeFileSync(join(dir, "ServerData.json"), JSON.stringify({ id: guid, name, revision: { version: "1.0.0" } }));
    writeFileSync(join(dir, "meta"), JSON.stringify({ meta: { versions: [{ version: "1.0.0", dependencies: deps.map(([assetId, assetName]) => ({ assetId, assetName })) }] } }));
    return dir;
  };
  const fixture = (deps: string[]) => {
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    const t = addon();
    writeFileSync(join(t.dir, "addon.gproj"), gproj("TestMission", "1111111111111111", deps));
    const workshopPath = mkdtempSync(join(tmpdir(), "emcp-ms-ws-"));
    const projectPath = mkdtempSync(join(tmpdir(), "emcp-ms-proj-"));
    const myGames = mkdtempSync(join(tmpdir(), "emcp-ms-mg-"));
    const wb = join(myGames, "ArmaReforgerWorkbench", "addons");
    mkdirSync(wb, { recursive: true });
    return { ...t, workshopPath, projectPath, myGames, wb, c: { ...config(home), workshopPath, projectPath } as Config };
  };
  const tool = (f: ReturnType<typeof fixture>) => {
    let h: (a: Record<string, unknown>) => Promise<Result> = async () => ({ content: [] });
    registerMissionServer({ registerTool: (_n: string, _d: unknown, fn: typeof h) => (h = fn) } as unknown as McpServer, f.c, () => f.myGames);
    return h;
  };
  const listing = (...roots: string[]) =>
    roots.flatMap((r) => (readdirSync(r, { recursive: true }) as string[]).sort().map((f) => `${f}|${statSync(join(r, f)).size}|${statSync(join(r, f)).mtimeMs}`));
  const server = (o: { log?: (n: number) => string; exits?: (n: number) => boolean } = {}) => {
    let n = 0;
    sys.onSpawn = (args, pid) => {
      n++;
      const profile = args[args.indexOf("-profile") + 1];
      const log = join(profile, "logs", `logs_${n}`, "console.log");
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, o.log?.(n) ?? "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
      if (o.exits?.(n)) sys.killed.push(pid);
      else sys.servers.push({ pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: Date.now() });
    };
  };
  const deps = (port: number) => join(MISSION_ROOT, String(port), "deps");
  const win = process.platform === "win32";
  const depB = `FakeDepB_${B}`, depC = `FakeDepC_${C}`;
  const retained = (port: number, ...entries: string[]) =>
    `Kept in ${deps(port)}: ${entries.join(", ")} (in-home links cannot be removed by verified identity off Windows; real files and folders are also kept).`;
  const expectCleanup = (r: Result, port: number, ...links: string[]) => {
    if (win) {
      expect(existsSync(deps(port))).toBe(false);
      expect(r.content[0].text).not.toContain("Kept in");
    } else {
      expect(r.content[0].text.split("\n").at(-1)).toBe(retained(port, ...links));
      expect(readdirSync(deps(port)).sort()).toEqual(links);
      for (const link of links) expect(lstatSync(join(deps(port), link)).isSymbolicLink()).toBe(true);
    }
  };
  const start = (f: ReturnType<typeof fixture>, port: number, extra: Record<string, unknown> = {}) =>
    tool(f)({ action: "start", world: f.world, port, peers: 0, addonsDirs: [f.root], timeoutSec: 10, ...extra });

  it("D1: links exactly the missing B and C from the cache, passes the deps folder once, and says how many; status shows the count", async () => {
    const f = fixture([B, C]);
    const b = workshop(f.workshopPath, "Fake Dep B", B, [[C, "Fake Dep C"]]);
    workshop(f.workshopPath, "Fake Dep C", C);
    workshop(f.wb, "Other C", C);
    server();
    sys.pids = [811];
    const r = await start(f, 2701);
    expect(r.isError, r.content[0].text).toBeUndefined();
    expect(readdirSync(deps(2701)).sort()).toEqual([`FakeDepB_${B}`, `FakeDepC_${C}`]);
    expect(readFileSync(join(deps(2701), `FakeDepB_${B}`, "addon.gproj"), "utf-8")).toBe(readFileSync(join(b, "addon.gproj"), "utf-8"));
    const args = sys.spawned[0];
    expect(args[args.indexOf("-addonsDir") + 1]).toBe(`${f.root},${deps(2701)}`);
    expect(r.content[0].text.match(/^Dependencies from the Workshop cache: .*$/gm)).toEqual(["Dependencies from the Workshop cache: 2 (Fake Dep B, Fake Dep C)"]);
    const s = await tool(f)({ action: "status", port: 2701 });
    expect(s.content[0].text).toContain("online, no GAME state yet, players connected 0, dependencies from the Workshop cache: 2");
  });

  it("fills again for what a linked addon needs: A needs B, B needs C, both come from the cache", async () => {
    const f = fixture([B]);
    workshop(f.workshopPath, "Fake Dep B", B, [[C, "Fake Dep C"]]);
    workshop(f.workshopPath, "Fake Dep C", C);
    server();
    const r = await start(f, 2702);
    expect(r.isError, r.content[0].text).toBeUndefined();
    expect(readdirSync(deps(2702)).sort()).toEqual([`FakeDepB_${B}`, `FakeDepC_${C}`]);
  });

  it("D2: names missing dependencies before spawning and reports any retained link", async () => {
    const f = fixture([B, C]);
    workshop(f.workshopPath, "Fake Dep B", B, [[C, "Fake Dep C"], [D, "Fake Dep D"]]);
    server();
    const r = await start(f, 2703);
    expect(r.isError).toBe(true);
    const missing = `Missing dependencies: Fake Dep C (${C}), Fake Dep D (${D}), not in the listed folders or the Workshop caches. Nothing was started.`;
    expect(r.content[0].text).toBe(win ? missing : `${missing}\n${retained(2703, depB)}`);
    expect(sys.spawned).toEqual([]);
    expectCleanup(r, 2703, depB);
    const g = fixture([C]);
    const one = await start(g, 2739);
    expect(one.content[0].text).toBe(`Missing dependency: ${C}, not in the listed folders or the Workshop caches. Nothing was started.`);
    expect(sys.spawned).toEqual([]);
  });

  it("D3: a second copy of A in the cache is not linked and adds no duplicate; listing the whole cache is still refused", async () => {
    const f = fixture([B, C]);
    workshop(f.workshopPath, "Fake Dep B", B);
    workshop(f.workshopPath, "Fake Dep C", C);
    mkdirSync(join(f.workshopPath, "TestMissionCopy"));
    writeFileSync(join(f.workshopPath, "TestMissionCopy", "addon.gproj"), gproj("TestMission", "1111111111111111", [B, C]));
    server();
    const r = await start(f, 2704);
    expect(r.isError, r.content[0].text).toBeUndefined();
    expect(readdirSync(deps(2704)).sort()).toEqual([`FakeDepB_${B}`, `FakeDepC_${C}`]);
    const whole = await start(f, 2705, { addonsDirs: [f.root, f.workshopPath] });
    expect(whole.isError).toBe(true);
    expect(whole.content[0].text).toMatch(/^Refused: addon GUID 1111111111111111 \(TestMission\) is in 2 folders/);
    expect(existsSync(deps(2705))).toBe(false);
  });

  it("D4 and D6: stop leaves dependency links; starts clean up only by verified identity and leave the caches and listed folder unchanged", async () => {
    const f = fixture([B, C]);
    workshop(f.workshopPath, "Fake Dep B", B);
    workshop(f.workshopPath, "Fake Dep C", C);
    const before = listing(f.workshopPath, f.wb, f.projectPath, f.root);
    server();
    await start(f, 2706);
    expect(readdirSync(deps(2706))).toHaveLength(2);
    const stopped = await tool(f)({ action: "stop", port: 2706 });
    expect(stopped.content[0].text).toContain("Stopped 1 of 1");
    expect(readdirSync(deps(2706))).toHaveLength(2);
    expect(listing(f.workshopPath, f.wb, f.projectPath, f.root)).toEqual(before);
    const copy = addon();
    const refused = await start(f, 2707, { addonsDirs: [f.root, copy.root] });
    expect(refused.content[0].text).toMatch(/^Refused: addon GUID 1111111111111111/);
    expectCleanup(refused, 2707, depB, depC);
    server({ log: () => "00:00:01.000 ENGINE    (F): Fake fatal\r\n", exits: () => true });
    const failed = await start(f, 2708);
    expect(failed.content[0].text).toContain("**Server not ready** (stopped on: the log line below)");
    expectCleanup(failed, 2708, depB, depC);
    server();
    sys.pids = [821, 822];
    await start(f, 2709);
    sys.killed.push(821);
    sys.servers = [];
    const stale = mkdtempSync(join(tmpdir(), "emcp-ms-stale-"));
    writeFileSync(join(stale, "keep.txt"), "x");
    symlinkSync(stale, join(deps(2709), "Stale"), "junction");
    const again = await start(f, 2709);
    if (win) {
      expect(again.isError, again.content[0].text).toBeUndefined();
      expect(readdirSync(deps(2709)).sort()).toEqual([depB, depC]);
    } else {
      expect(again.isError).toBe(true);
      expect(again.content[0].text).toMatch(/^mission_server failed: EEXIST: .*symlink /);
      expect(again.content[0].text).toContain(join(deps(2709), depB));
      expect(sys.pids).toEqual([822]);
      expect(readdirSync(deps(2709)).sort()).toEqual([depB, depC, "Stale"]);
      for (const link of [depB, depC, "Stale"]) expect(lstatSync(join(deps(2709), link)).isSymbolicLink()).toBe(true);
    }
    expect(readFileSync(join(stale, "keep.txt"), "utf-8")).toBe("x");
    expect(listing(f.workshopPath, f.wb, f.projectPath, f.root)).toEqual(before);
  });

  it("G1: a replaced start removes a deps junction only by verified identity; a stop leaves it alone", async () => {
    const f = fixture([B, C]);
    workshop(f.workshopPath, "Fake Dep B", B);
    workshop(f.workshopPath, "Fake Dep C", C);
    const target = mkdtempSync(join(tmpdir(), "emcp-ms-target-"));
    writeFileSync(join(target, "keep.txt"), "x");
    mkdirSync(join(target, "sub"));
    writeFileSync(join(target, "sub", "inner.txt"), "y");
    const intact = () => {
      expect(readFileSync(join(target, "keep.txt"), "utf-8")).toBe("x");
      expect(readFileSync(join(target, "sub", "inner.txt"), "utf-8")).toBe("y");
    };
    mkdirSync(join(MISSION_ROOT, "2720"), { recursive: true });
    symlinkSync(target, deps(2720), "junction");
    server();
    sys.pids = [861];
    if (!win) {
      const refused = await start(f, 2720);
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toBe(`mission_server failed: refused: ${deps(2720)} is a junction, link or other reparse point`);
      expect(sys.spawned).toEqual([]);
      expect(lstatSync(deps(2720)).isSymbolicLink()).toBe(true);
      intact();
      unlinkSync(deps(2720));
    }
    const r = await start(f, 2720);
    expect(r.isError, r.content[0].text).toBeUndefined();
    expect(r.content[0].text).not.toContain("Kept in");
    intact();
    expect(readdirSync(deps(2720)).sort()).toEqual([`FakeDepB_${B}`, `FakeDepC_${C}`]);
    if (win) expect(await clearDeps(deps(2720))).toBe("");
    else renameSync(deps(2720), `${deps(2720)}-before-stop`);
    symlinkSync(target, deps(2720), "junction");
    const stopped = await tool(f)({ action: "stop", port: 2720 });
    expect(stopped.isError).toBeUndefined();
    expect(stopped.content[0].text).toBe("**Stopped 1 of 1**: mission-2720 (PID 861)");
    expect(lstatSync(deps(2720)).isSymbolicLink()).toBe(true);
    intact();
    expect(await clearDeps(deps(2720))).toBe(win ? "" : retained(2720, "deps"));
    if (win) expect(existsSync(deps(2720))).toBe(false);
    else expect(lstatSync(deps(2720)).isSymbolicLink()).toBe(true);
    intact();
  });

  it("G1: real deps entries stay and are named; retained links can block a replacement start", async () => {
    const f = fixture([B, C]);
    workshop(f.workshopPath, "Fake Dep B", B);
    workshop(f.workshopPath, "Fake Dep C", C);
    server();
    sys.pids = [871, 872];
    await start(f, 2721);
    mkdirSync(join(deps(2721), "1Real", "sub"), { recursive: true });
    writeFileSync(join(deps(2721), "1Real", "sub", "data.txt"), "z");
    writeFileSync(join(deps(2721), "0notes.txt"), "n");
    const kept = `Kept in ${deps(2721)}: 0notes.txt, 1Real (real files or folders; mission_server removes only the links it made).`;
    const stopped = await tool(f)({ action: "stop", port: 2721 });
    expect(stopped.isError).toBeUndefined();
    expect(stopped.content[0].text).toBe("**Stopped 1 of 1**: mission-2721 (PID 871)");
    expect(readdirSync(deps(2721)).sort()).toEqual(["0notes.txt", "1Real", `FakeDepB_${B}`, `FakeDepC_${C}`]);
    expect(readFileSync(join(deps(2721), "1Real", "sub", "data.txt"), "utf-8")).toBe("z");
    expect(readFileSync(join(deps(2721), "0notes.txt"), "utf-8")).toBe("n");
    const again = await start(f, 2721);
    if (win) {
      expect(again.isError, again.content[0].text).toBeUndefined();
      expect(again.content[0].text.split("\n").filter((l) => l.startsWith("Kept in"))).toEqual([kept]);
    } else {
      expect(again.isError).toBe(true);
      expect(again.content[0].text).toMatch(/^mission_server failed: EEXIST: .*symlink /);
      expect(again.content[0].text).toContain(join(deps(2721), depB));
      expect(sys.pids).toEqual([872]);
      expect(await clearDeps(deps(2721))).toBe(retained(2721, "0notes.txt", "1Real", depB, depC));
      for (const link of [depB, depC]) expect(lstatSync(join(deps(2721), link)).isSymbolicLink()).toBe(true);
    }
    expect(readdirSync(deps(2721)).sort()).toEqual(["0notes.txt", "1Real", depB, depC]);
    expect(readFileSync(join(deps(2721), "1Real", "sub", "data.txt"), "utf-8")).toBe("z");
    expect(readFileSync(join(deps(2721), "0notes.txt"), "utf-8")).toBe("n");
  });

  it("G2: the second cache is the Workbench addons folder under My Games; projectPath is never searched", async () => {
    const X = "EEEE000000000005", Y = "FFFF000000000006";
    const f = fixture([X, Y]);
    workshop(f.projectPath, "Fake Dep X", X);
    workshop(f.wb, "Fake Dep Y", Y);
    const run = planRun({ world: f.world, port: 2722, addonsDirs: [f.root] }, f.c, () => f.myGames);
    if (typeof run === "string") throw new Error(run);
    const dir = join(mkdtempSync(join(tmpdir(), "emcp-ms-fill-")), "deps");
    const filled = await fillDeps(f.c, run, dir, () => f.myGames);
    expect(filled.linked.map((a) => a.guid)).toEqual([Y]);
    expect(filled.missing).toEqual([{ guid: X, name: undefined }]);
    expect(readdirSync(dir)).toEqual([`FakeDepY_${Y}`]);
    expect(clearDeps(dir)).toBe("");
    server();
    const r = await start(f, 2722);
    const missing = `Missing dependency: ${X}, not in the listed folders or the Workshop caches. Nothing was started.`;
    expect(r.content[0].text).toBe(win ? missing : `${missing}\n${retained(2722, `FakeDepY_${Y}`)}`);
    expectCleanup(r, 2722, `FakeDepY_${Y}`);
    expect(sys.spawned).toEqual([]);
  });

  it("G3, T10: a server that mission_server stop ends during the wait is spawned once and gets the plain exit reply; the record stays", async () => {
    const f = fixture([]);
    let stopped: Promise<Result> | undefined;
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      const log = join(profile, "logs", "logs_1", "console.log");
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, "00:00:01.000 ENGINE       : Wait for preloading data\r\n");
      sys.servers.push({ pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: Date.now() });
      sys.onPoll = () => {
        stopped ??= tool(f)({ action: "stop", port: 2723 });
      };
    };
    sys.pids = [881];
    const r = await start(f, 2723);
    expect(sys.spawned).toHaveLength(1);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("**Server not ready** (the server exited)");
    expect(r.content[0].text).not.toContain("started once more");
    expect((await stopped!).content[0].text).toBe("**Stopped 1 of 1**: mission-2723 (PID 881)");
    expect(sys.signals).toEqual([[881, expect.any(Number), true]]);
    expect(existsSync(join(MISSION_ROOT, "2723", "server", INSTANCE_FILE))).toBe(true);
  });

  it("T10: a server that exits in preload with a kept record of an earlier run at its record path, and whose own record write failed, is not started again", async (ctx) => {
    if (process.platform !== "win32") return ctx.skip("a rename onto a read-only file fails on Windows only");
    const f = fixture([]);
    const port = 2733;
    const record = join(MISSION_ROOT, String(port), "server", INSTANCE_FILE);
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, JSON.stringify({ kind: "server", name: `mission-${port}`, pid: 1, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
    chmodSync(record, 0o444);
    onTestFinished(() => chmodSync(record, 0o666));
    server({ log: () => "00:00:01.000 ENGINE       : Wait for preloading data\r\n", exits: () => true });
    sys.pids = [882, 883];
    const r = await start(f, port);
    if (!r.content[0].text.includes("**Server not recorded**")) return ctx.skip("this PC lets a rename replace a read-only file");
    expect(sys.spawned).toHaveLength(1);
    expect(r.isError).toBe(true);
  });

  it("T10, M21: the record write succeeds, the test removes the record during the preload wait, then a plain preload exit with no stop mark: the start retries (an existsSync clause would suppress it)", async () => {
    const f = fixture([]);
    const port = 2790;
    const record = join(MISSION_ROOT, String(port), "server", INSTANCE_FILE);
    let n = 0;
    sys.onSpawn = (args, pid) => {
      n++;
      const profile = args[args.indexOf("-profile") + 1];
      const log = join(profile, "logs", `logs_${n}`, "console.log");
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, n === 1 ? "00:00:01.000 ENGINE       : Wait for preloading data\r\n" : "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
      sys.servers.push({ pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: Date.now() });
    };
    sys.onPoll = (k) => {
      if (k !== 1) return;
      expect(existsSync(record)).toBe(true);
      rmSync(record);
      sys.killed.push(891);
    };
    sys.pids = [891, 892];
    const r = await start(f, port);
    expect(sys.spawned).toHaveLength(2);
    expect(r.content[0].text).toContain("started once more");
  });

  it("G4: a refused start removes its own empty port folder but leaves a pre-existing folder or one with retained links", async () => {
    const f = fixture([B, C]);
    workshop(f.workshopPath, "Fake Dep B", B);
    server();
    const missing = await start(f, 2724);
    expect(missing.content[0].text).toMatch(/^Missing dependency: CCCC000000000003/);
    expect(existsSync(join(MISSION_ROOT, "2724"))).toBe(!win);
    expectCleanup(missing, 2724, depB);
    workshop(f.workshopPath, "Fake Dep C", C);
    const copy = addon();
    writeFileSync(join(copy.dir, "addon.gproj"), gproj("TestMission", "1111111111111111", [B, C]));
    const dup = await start(f, 2725, { addonsDirs: [f.root, copy.root] });
    expect(dup.content[0].text).toMatch(/^Refused: addon GUID 1111111111111111/);
    expect(existsSync(join(MISSION_ROOT, "2725"))).toBe(!win);
    expectCleanup(dup, 2725, depB, depC);
    rmSync(join(f.workshopPath, `FakeDepC_${C}`), { recursive: true });
    mkdirSync(join(MISSION_ROOT, "2726"), { recursive: true });
    const there = await start(f, 2726);
    expect(there.content[0].text).toMatch(/^Missing dependency: CCCC000000000003/);
    expect(readdirSync(join(MISSION_ROOT, "2726"))).toEqual(win ? [] : ["deps"]);
    expectCleanup(there, 2726, depB);
    expect(sys.spawned).toEqual([]);
  });

  it("G5: addonsDirs [] still gets the fill: the cache dependency is linked and -addonsDir holds the deps folder", async () => {
    const f = fixture([B]);
    workshop(f.workshopPath, "Fake Dep B", B);
    server();
    const r = await start(f, 2727, { addonsDirs: [] });
    expect(r.isError, r.content[0].text).toBeUndefined();
    expect(readdirSync(deps(2727))).toEqual([`FakeDepB_${B}`]);
    const args = sys.spawned[0];
    expect(args[args.indexOf("-addonsDir") + 1]).toBe(`${f.root},${deps(2727)}`);
    expect(r.content[0].text).toContain("Dependencies from the Workshop cache: 1 (Fake Dep B)");
  });

  it("R1: a stop that ends the server during the start's wait: one spawn, no retry, the normal stop reply, the record kept", async () => {
    const f = fixture([]);
    let stopping!: Promise<Result>;
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      const log = join(profile, "logs", "logs_1", "console.log");
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, "00:00:01.000 ENGINE       : Wait for preloading data\r\n");
      sys.servers.push({ pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: Date.now() });
    };
    sys.onPoll = (n) => {
      if (n === 1) stopping = tool(f)({ action: "stop", port: 2728 });
    };
    sys.pids = [891, 892];
    const r = await start(f, 2728);
    const s = await stopping;
    expect(sys.spawned).toHaveLength(1);
    expect(r.content[0].text).toContain("**Server not ready** (the server exited)");
    expect(r.content[0].text).not.toContain("started once more");
    expect(s.isError).toBeUndefined();
    expect(s.content[0].text).toBe("**Stopped 1 of 1**: mission-2728 (PID 891)");
    expect(existsSync(join(MISSION_ROOT, "2728", "server", INSTANCE_FILE))).toBe(true);

    sys.servers = [];
    sys.killed = [];
    sys.onPoll = undefined;
    sys.spawned = [];
    server({ log: (n) => (n === 1 ? "00:00:01.000 ENGINE       : Wait for preloading data\r\n" : "00:00:01.000 DEFAULT      : Entered online game state.\r\n"), exits: (n) => n === 1 });
    sys.pids = [891, 897];
    const reused = await start(f, 2732);
    expect(sys.spawned).toHaveLength(2);
    expect(reused.content[0].text).toContain("started once more");
  });

  it("R2: a stop whose second entry's record was rewritten for another PID after the first was ended sends it nothing and leaves the file as written; after a retry, stop ends the retried server", async () => {
    const dir = join(MISSION_ROOT, "2729");
    const own = (pid: number, kind: "server" | "client", name: string, sub: string, over: Record<string, unknown> = {}) => {
      const profileDir = join(dir, sub);
      mkdirSync(profileDir, { recursive: true });
      writeFileSync(join(profileDir, INSTANCE_FILE), JSON.stringify({ kind, name, pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x", ...over }));
      return { pid, ppid: 1, cmd: `x.exe -profile "${profileDir}"`, created: AFTER_OWNER };
    };
    const inst = join(dir, "server", INSTANCE_FILE);
    sys.servers = [own(893, "server", "mission-2729", "server")];
    sys.clients = [own(892, "client", "mission-2729-peer1", "peer1")];
    sys.onSignal = (pid) => {
      if (pid === 892) writeFileSync(inst, JSON.stringify({ kind: "server", name: "mission-2729", pid: 894, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x" }));
    };
    const f = fixture([]);
    const s = await tool(f)({ action: "stop", port: 2729 });
    expect(s.isError).toBe(true);
    expect(s.content[0].text).toBe("**Stopped 1 of 2**: mission-2729-peer1 (PID 892)\nNot stopped (launch record changed): mission-2729 (PID 893)");
    expect(sys.killed).toEqual([892]);
    expect(JSON.parse(readFileSync(inst, "utf-8")).pid).toBe(894);
    sys.onSignal = undefined;

    sys.servers = [];
    sys.clients = [];
    sys.killed = [];
    sys.onPoll = undefined;
    server({ log: (n) => (n === 1 ? "00:00:01.000 ENGINE       : Wait for preloading data\r\n" : "00:00:01.000 DEFAULT      : Entered online game state.\r\n"), exits: (n) => n === 1 });
    sys.pids = [895, 896];
    const r = await start(f, 2731);
    expect(r.content[0].text).toContain("started once more");
    const again = await tool(f)({ action: "stop", port: 2731 });
    expect(again.content[0].text).toBe("**Stopped 1 of 1**: mission-2731 (PID 896)");
    expect(existsSync(join(MISSION_ROOT, "2731", "server", INSTANCE_FILE))).toBe(true);
  });

  it("R5: a deps clean-up that fails after the server exited is one line at the end of that start's reply", async () => {
    const f = fixture([B]);
    workshop(f.workshopPath, "Fake Dep B", B);
    server({ log: () => "00:00:01.000 ENGINE    (F): Fake fatal\r\n", exits: () => true });
    const spawn = sys.onSpawn!;
    sys.onSpawn = (args, pid) => {
      spawn(args, pid);
      for (const e of readdirSync(deps(2730))) rmSync(join(deps(2730), e));
      rmSync(deps(2730), { recursive: true });
      writeFileSync(deps(2730), "x");
    };
    const r = await start(f, 2730);
    expect(r.content[0].text).toContain("**Server not ready** (stopped on: the log line below)");
    expect(r.content[0].text.split("\n").filter((l) => l.startsWith("Could not clear"))).toHaveLength(1);
    expect(r.content[0].text.endsWith(`\nCould not clear ${deps(2730)}: ${deps(2730)} is not a folder`)).toBe(true);
    expect(readFileSync(deps(2730), "utf-8")).toBe("x");

    const g = fixture([B, C]);
    workshop(g.workshopPath, "Fake Dep B", B);
    mkdirSync(join(deps(2733), "0Real"), { recursive: true });
    const refused = await start(g, 2733);
    expect(refused.content[0].text).toMatch(/^Missing dependency: CCCC000000000003/);
    expect(refused.content[0].text.split("\n").filter((l) => l.startsWith("Kept in"))).toEqual([
      `Kept in ${deps(2733)}: 0Real (real files or folders; mission_server removes only the links it made).`,
      ...(win ? [] : [retained(2733, "0Real", depB)]),
    ]);
    expect(readdirSync(deps(2733)).sort()).toEqual(win ? ["0Real"] : ["0Real", depB]);
    if (!win) expect(lstatSync(join(deps(2733), depB)).isSymbolicLink()).toBe(true);
  });

  it("R6: clearDeps removes a deps that is a dangling junction and a dangling junction inside deps, and nothing else", () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-ms-dangle-"));
    writeFileSync(join(root, "beside.txt"), "b");
    const gone = (p: string) => {
      try {
        lstatSync(p);
        return false;
      } catch {
        return true;
      }
    };
    const dir = join(root, "deps");
    mkdirSync(join(root, "target"));
    symlinkSync(join(root, "target"), dir, "junction");
    rmSync(join(root, "target"), { recursive: true });
    expect(clearDeps(dir)).toBe("");
    expect(gone(dir)).toBe(true);
    mkdirSync(dir);
    mkdirSync(join(root, "target2"));
    symlinkSync(join(root, "target2"), join(dir, "Dangling"), "junction");
    rmSync(join(root, "target2"), { recursive: true });
    expect(clearDeps(dir)).toBe("");
    expect(gone(dir)).toBe(true);
    expect(readdirSync(root)).toEqual(["beside.txt"]);
    expect(readFileSync(join(root, "beside.txt"), "utf-8")).toBe("b");
  });

  for (const self of [true, false]) it(`R-2: clearDeps keeps an in-home link off Windows (deps itself: ${self})`, async (ctx) => {
    if (process.platform === "win32") return ctx.skip("Windows can dispose of the verified link through its handle");
    const port = self ? 2734 : 2738;
    const dir = deps(port);
    const link = self ? dir : join(dir, "Dep");
    const target = join(home, `kept-dependency-${port}`);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "sentinel.txt"), "keep");
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link, "dir");
    expect(await clearDeps(dir)).toBe(retained(port, self ? "deps" : "Dep"));
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(target, "sentinel.txt"), "utf8")).toBe("keep");
  });

  it("D5: a clean exit before online is started once more; a fatal line, a second clean exit and a timeout are not retried again", async () => {
    const f = fixture([]);
    const loading = "00:00:01.000 ENGINE       : Wait for preloading data\r\n";
    const RETRY = "Server exited during preload with no error line; started once more.";
    server({ log: (n) => (n === 1 ? loading : "00:00:01.000 DEFAULT      : Entered online game state.\r\n"), exits: (n) => n === 1 });
    sys.pids = [831, 832];
    const ok = await start(f, 2710);
    expect(ok.isError, ok.content[0].text).toBeUndefined();
    expect(sys.spawned).toHaveLength(2);
    expect(sys.spawned[1]).toEqual(sys.spawned[0]);
    expect(ok.content[0].text).toContain("**Server online**");
    expect(ok.content[0].text).toContain(`\n${RETRY}`);
    expect(ok.content[0].text).toMatch(/Log: [^\n]*logs_2[\\/]console\.log/);

    sys.spawned = [];
    server({ log: () => `${loading}00:00:02.000 ENGINE    (F): Fake fatal\r\n`, exits: () => true });
    const fatal = await start(f, 2711);
    expect(sys.spawned).toHaveLength(1);
    expect(fatal.content[0].text).not.toContain(RETRY);

    sys.spawned = [];
    server({ log: () => loading, exits: () => true });
    const twice = await start(f, 2712);
    expect(sys.spawned).toHaveLength(2);
    expect(twice.isError).toBe(true);
    expect(twice.content[0].text).toContain("**Server not ready** (the server exited)");
    expect(twice.content[0].text).toContain(RETRY);

    sys.spawned = [];
    server({ log: () => loading });
    sys.pids = [841];
    const slow = await start(f, 2713, { timeoutSec: 0 });
    expect(sys.spawned).toHaveLength(1);
    expect(slow.content[0].text).toContain("not online within 0 s");
    expect(slow.content[0].text).not.toContain(RETRY);
  });

  it("P2: after a preload retry, a failed BattlEye check on the server gives a reply without the retry sentence", async () => {
    const f = fixture([]);
    const loading = "00:00:01.000 ENGINE       : Wait for preloading data\r\n";
    server({ log: (n) => (n === 1 ? loading : "00:00:01.000 DEFAULT      : Entered online game state.\r\n"), exits: (n) => n === 1 });
    sys.pids = [851, 852];
    const saved = { ...probe };
    onTestFinished(() => void Object.assign(probe, saved));
    Object.assign(probe, { services: () => [], processes: () => [], alive: () => true, modules: () => ["BEServer_x64.dll"] });
    const r = await start(f, 2714);
    expect(sys.spawned).toHaveLength(2);
    expect(r.isError).toBe(true);
    expect(r.content[0].text.split("\n").slice(0, 3)).toEqual(["**Server start failed**", "Check failed: BattlEye module loaded in PID 852 (BEServer_x64.dll)", "Left running: server PID 852"]);
    expect(r.content[0].text).not.toContain("started once more");
    expect(sys.killFlags).toEqual([]);
  });

  it("P4 (S4): a failed BattlEye check on the peers keeps the dependency links although the server is gone by then, and ends nothing", async () => {
    const f = fixture([B, C]);
    workshop(f.workshopPath, "Fake Dep B", B);
    workshop(f.workshopPath, "Fake Dep C", C);
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    sys.pids = [901, 902];
    let serverLog = "";
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      const proc = { pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: Date.now() };
      if (args.includes("-server")) {
        serverLog = join(profile, "logs", "logs_x", "console.log");
        mkdirSync(dirname(serverLog), { recursive: true });
        writeFileSync(serverLog, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
        sys.servers.push(proc);
      } else {
        sys.clients.push(proc);
        appendFileSync(serverLog, "00:00:05.000   NETWORK      : Players connected: 1 / 1\r\n");
      }
    };
    const saved = { ...probe };
    onTestFinished(() => void Object.assign(probe, saved));
    Object.assign(probe, {
      services: () => [],
      processes: () => [],
      alive: () => true,
      modules: (pid: number) => {
        if (pid !== 902) return ["ntdll.dll"];
        sys.alive = (p) => (p === 901 ? false : undefined);
        return ["BEClient_x64.dll"];
      },
    });
    const r = await start(f, 2731, { peers: 1, joinTimeoutSec: 2 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text.split("\n").slice(0, 3)).toEqual([
      "**Run not continued**",
      "Check failed: BattlEye module loaded in PID 902 (BEClient_x64.dll)",
      "Left running: peer 1 PID 902",
    ]);
    expect(readdirSync(deps(2731)).sort()).toEqual([`FakeDepB_${B}`, `FakeDepC_${C}`]);
    expect(sys.killFlags).toEqual([]);
    expect(sys.killed).toEqual([]);
  });

  it("the first run.json write in start refused after the spawn (a folder put there since the check): Run not recorded, the server keeps running, no peer starts, the dependency links stay", async () => {
    const f = fixture([B, C]);
    workshop(f.workshopPath, "Fake Dep B", B);
    workshop(f.workshopPath, "Fake Dep C", C);
    server();
    const spawn = sys.onSpawn!;
    const runFile = join(MISSION_ROOT, "2735", "run.json");
    sys.onSpawn = (args, pid) => (spawn(args, pid), plantChild(pid), mkdirSync(runFile));
    sys.pids = [931];
    const r = await start(f, 2735, { peers: 1 });
    const text = r.content[0].text.replaceAll(home, "");
    expect(r.isError).toBe(true);
    expect(text.split("\n")[0]).toBe(
      `**Run not recorded** (server PID 931): run.json could not be written (${runFile.replaceAll(home, "")} is not a regular file, so no run.json is written there). ` +
        "The process was not ended (PID 931). End it with `mission_server stop`. No peers were started."
    );
    expect(text).not.toMatch(/stopped/i);
    expect(sys.spawned).toHaveLength(1);
    expect(sys.killFlags).toEqual([]);
    expect(sys.killed).toEqual([]);
    for (const pid of [931, 9931]) expect(isAlive(pid), `PID ${pid} still runs`).toBe(true);
    expect(readdirSync(deps(2735)).sort()).toEqual([`FakeDepB_${B}`, `FakeDepC_${C}`]);
    expect(existsSync(join(MISSION_ROOT, "2735", "server", INSTANCE_FILE))).toBe(true);
    expect(lstatSync(runFile).isDirectory()).toBe(true);
    expect(readdirSync(runFile)).toEqual([]);
  });

  it("P1 (S4): a server that cannot be pinned keeps the dependency links although it is gone by the time the reply is built, and ends nothing", async () => {
    const f = fixture([B, C]);
    workshop(f.workshopPath, "Fake Dep B", B);
    workshop(f.workshopPath, "Fake Dep C", C);
    server();
    sys.pids = [921];
    sys.failPins = new Set([921]);
    sys.onLimit = () => void (sys.alive = (p) => (p === 921 ? false : undefined));
    const r = await start(f, 2732, { serverCpuMask: "0x3000", clientCpuMask: "0x0C00" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text.split("\n").slice(0, 3)).toEqual(["**Server start failed**", "Check failed: serverCpuMask 0x3000 could not be applied to server PID 921", "Left running: none"]);
    expect(readdirSync(deps(2732)).sort()).toEqual([`FakeDepB_${B}`, `FakeDepC_${C}`]);
    expect(sys.killFlags).toEqual([]);
    expect(sys.killed).toEqual([]);
  });
});

describe("mission_server: a peer dropped as a duplicate player identity", () => {
  const tool = () => handler2(config(home));
  const PEER_KICK = [
    "08:54:37.468 RPL          : Client L2 recv Disconnect (group=6, reason=2)",
    "08:54:42.208 DEFAULT   (E): Kicked from game. group=6 reason=2",
    "08:54:42.208 SCRIPT       : string strDetail = 'Kick cause code: group=6 'PLAYER_MANAGER', reason=2 'DUPLICATE_PLAYER_IDENTITY''",
  ].join("\r\n");
  const SERVER_DROP = [
    "08:54:37.457   DEFAULT   (W): Another connected player with the same identity found. Dropping this connection request and disconnecting the client",
    "08:54:37.457   DEFAULT      : Disconnecting identity=0x00000001: group=6 reason=2",
  ].join("\r\n");
  const WARNING = "Warning: the game accepts one client per Steam account on this PC (seen on 1.9.0.42); extra peers may be dropped as duplicate identities.";
  const dropLine = (n: number, pid: number) =>
    `Peer ${n} (PID ${pid}) was dropped by the server as a duplicate player identity: this game build accepts one client per Steam account on this PC.`;
  const exes = () => ["ArmaReforgerServerDiag.exe", "ArmaReforgerSteamDiag.exe"].forEach((f) => writeFileSync(join(home, f), ""));
  const logIn = (profile: string, t: string) => {
    const f = join(profile, "logs", "logs_x", "console.log");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, t);
    return f;
  };

  function spawns(peer: (n: number) => "join" | "drop" | "none") {
    let serverLog = "", n = 0, counted = 0;
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      const cmd = `x.exe -profile "${profile}"`;
      if (args.includes("-server")) {
        serverLog = logIn(profile, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
        sys.servers.push({ pid, ppid: 1, cmd, created: Date.now() });
        return;
      }
      sys.clients.push({ pid, ppid: 1, cmd, created: Date.now() });
      const what = peer(++n);
      logIn(profile, "00:00:02.000 ENGINE       : loading\r\n" + (what === "drop" ? PEER_KICK + "\r\n" : ""));
      if (what === "join") appendFileSync(serverLog, `00:00:09.000   NETWORK      : Players connected: ${++counted} / ${counted}\r\n`);
      if (what === "drop") appendFileSync(serverLog, SERVER_DROP + "\r\n");
    };
  }
  const start = (port: number, peers: number, joinTimeoutSec: number) => {
    exes();
    const t = addon();
    return tool()({ action: "start", world: t.world, port, peers, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec });
  };

  it("D1: droppedAsDuplicate reads the peer's kick with its cause, or the server's line; nothing else is a drop", () => {
    expect(droppedAsDuplicate(PEER_KICK)).toBe(true);
    expect(droppedAsDuplicate("", SERVER_DROP)).toBe(true);
    const lines = PEER_KICK.split("\r\n");
    expect(droppedAsDuplicate(lines[1])).toBe(false);
    expect(droppedAsDuplicate(lines[2])).toBe(false);
    expect(droppedAsDuplicate(lines[0])).toBe(false);
    expect(droppedAsDuplicate("08:54:42.208 DEFAULT   (E): Kicked from game. group=6 reason=3\r\n" + lines[2])).toBe(false);
    expect(droppedAsDuplicate("00:00:02.000 ENGINE       : loading\r\n", "00:00:09.000   NETWORK      : Players connected: 1 / 1")).toBe(false);
    expect(droppedAsDuplicate(SERVER_DROP)).toBe(false);
  });

  it("D2, D6: start with 2 peers, peer 2 dropped: the wait ends early, nothing is ended and peer 2 is named as left running, success with the drop named; status shows the count", async () => {
    sys.pids = [1031, 1032, 1033];
    spawns((n) => (n === 1 ? "join" : "drop"));
    const t0 = Date.now();
    const r = await start(2740, 2, 120);
    const text = r.content[0].text;
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r.isError, text).toBeUndefined();
    expect(text.startsWith(`${WARNING}\n**Server online**`)).toBe(true);
    expect(text).toContain("Peers joined: players connected 1 of 2 (1 dropped as duplicate identity).");
    expect(text).toContain(`\n${dropLine(2, 1033)}\nLeft running: peer 2 PID 1033\nStop them with: mission_server stop (port 2740; this stops the whole run on that port)`);
    expect(text).toContain("BattlEye: off");
    expectNothingEnded([1031, 1032, 1033]);
    expect(existsSync(join(MISSION_ROOT, "2740", "peer1", INSTANCE_FILE))).toBe(true);
    expect(existsSync(join(MISSION_ROOT, "2740", "peer2", INSTANCE_FILE))).toBe(true);

    const s = (await tool()({ action: "status", port: 2740 })).content[0].text;
    expect(s).toContain("peers dropped as duplicate identity in the last start: 1");
  });

  it("D3: start with 2 peers where peer 2 neither joins nor is dropped: an error, no drop text, nothing is ended and both peers are named as left running", async () => {
    sys.pids = [1041, 1042, 1043];
    spawns((n) => (n === 1 ? "join" : "none"));
    const r = await start(2741, 2, 1);
    const text = r.content[0].text;
    expect(r.isError).toBe(true);
    expect(text).toContain("Not all peers joined within 1 s: players connected 1 of 2.");
    expect(text).toContain("Left running: peer 1 PID 1042, peer 2 PID 1043\nStop them with: mission_server stop (port 2741; this stops the whole run on that port)");
    expect(text).not.toContain("duplicate player identity");
    expect(text).not.toContain("dropped as duplicate identity");
    expectNothingEnded([1041, 1042, 1043]);
    const s = (await tool()({ action: "status", port: 2741 })).content[0].text;
    expect(s).not.toContain("dropped as duplicate identity");
  });

  it("D4: join beside a running peer: the new peer dropped (server line) is the only one named as left running and nothing is ended, error names the drop, warning present", async () => {
    exes();
    const t = addon();
    const port = 2742;
    const dir = join(MISSION_ROOT, String(port));
    const inst = (kind: string, name: string, pid: number, profileDir: string) =>
      writeFileSync(join(profileDir, INSTANCE_FILE), JSON.stringify({ kind, name, pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x", profileDir }));
    const serverLog = logIn(join(dir, "server"), "00:00:01.000 DEFAULT      : Entered online game state.\r\n00:00:09.000   NETWORK      : Players connected: 1 / 1\r\n");
    inst("server", `mission-${port}`, 1051, join(dir, "server"));
    logIn(join(dir, "peer1"), "00:00:02.000 ENGINE       : loading\r\n");
    inst("client", `mission-${port}-peer1`, 1052, join(dir, "peer1"));
    writeFileSync(join(dir, "run.json"), JSON.stringify({ port, gproj: join(t.dir, "addon.gproj"), world: "Worlds/Map/Me_TVT_Test.ent", addonsDirs: [t.root], addons: ["TestMission"] }));
    sys.servers = [{ pid: 1051, ppid: 1, cmd: `x.exe -profile "${join(dir, "server")}"`, created: AFTER_OWNER }];
    sys.clients = [{ pid: 1052, ppid: 1, cmd: `x.exe -profile "${join(dir, "peer1")}"`, created: AFTER_OWNER }];
    sys.pids = [1053];
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      sys.clients.push({ pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: Date.now() });
      logIn(profile, "00:00:02.000 ENGINE       : loading\r\n");
      appendFileSync(serverLog, SERVER_DROP + "\r\n");
    };
    const t0 = Date.now();
    const r = await tool()({ action: "join", port, joinTimeoutSec: 120 });
    const text = r.content[0].text;
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r.isError).toBe(true);
    expect(text.startsWith(`${WARNING}\n**Peer 2 did not join** (PID 1053): players connected 1.\n${dropLine(2, 1053)}\nLeft running: peer 2 PID 1053\nStop them with: mission_server stop (port 2742; this stops the whole run on that port)`), text).toBe(true);
    expectNothingEnded([1051, 1052, 1053]);
    expect(existsSync(join(dir, "peer1", INSTANCE_FILE))).toBe(true);
  });

  const dropThenCheck = (port: number, modules: (pid: number) => string[]) => {
    const saved = { ...probe };
    onTestFinished(() => void Object.assign(probe, saved));
    Object.assign(probe, { services: () => [], processes: () => [], alive: () => true, modules });
    sys.pids = [port + 1, port + 2, port + 3];
    spawns((n) => (n === 1 ? "join" : "drop"));
    sys.onSpawn = ((spawn) => (args: string[], pid: number) => (spawn(args, pid), plantChild(pid)))(sys.onSpawn!);
    return start(port, 2, 120);
  };

  it("D7: a duplicate drop and a failed BattlEye check on the peers that stayed end nothing: the dropped peer keeps running, keeps its record and is listed as left running", async () => {
    const r = await dropThenCheck(2744, (pid) => (pid === 2746 ? ["BEClient_x64.dll"] : ["ntdll.dll"]));
    const text = r.content[0].text.replaceAll(home, "");
    expect(r.isError).toBe(true);
    expect(text.split("\n").slice(0, 5)).toEqual([
      WARNING,
      "**Run not continued**",
      "Check failed: BattlEye module loaded in PID 2746 (BEClient_x64.dll)",
      "Left running: server PID 2745, peer 1 PID 2746, peer 2 PID 2747",
      "Stop them with: mission_server stop (port 2744; this stops the whole run on that port)",
    ]);
    expect(sys.killFlags).toEqual([]);
    expect(sys.killed).toEqual([]);
    expect(sys.spawned).toHaveLength(3);
    for (const pid of [2745, 2746, 2747, 11745, 11746, 11747]) expect(isAlive(pid), `PID ${pid} still runs`).toBe(true);
    for (const f of ["server", "peer1", "peer2"]) expect(existsSync(join(MISSION_ROOT, "2744", f, INSTANCE_FILE)), `${f} record kept`).toBe(true);
    expect(text).not.toMatch(/stopped|ended/i);
  });

  it("D8: a duplicate drop and a passing BattlEye check on the peers that stayed end nothing: the dropped peer and its child keep running and are named", async () => {
    const r = await dropThenCheck(2748, () => ["ntdll.dll"]);
    const text = r.content[0].text;
    expect(r.isError, text).toBeUndefined();
    expect(text).toContain(`\n${dropLine(2, 2751)}\nLeft running: peer 2 PID 2751\nStop them with: mission_server stop (port 2748; this stops the whole run on that port)`);
    expectNothingEnded([2751, 11751]);
    expect(existsSync(join(MISSION_ROOT, "2748", "peer1", INSTANCE_FILE))).toBe(true);
    expect(existsSync(join(MISSION_ROOT, "2748", "peer2", INSTANCE_FILE))).toBe(true);
  });

  it("S4: a symbolic link swapped in at run.json during the join wait is not written through: the duplicate-drop save is refused, nothing is ended and the reply says so", async (ctx) => {
    sys.pids = [2761, 2762, 2763];
    spawns((n) => (n === 1 ? "join" : "drop"));
    const runFile = join(MISSION_ROOT, "2760", "run.json");
    const sentinel = join(mkdtempSync(join(home, "runjson-target-")), "sentinel.json");
    writeFileSync(sentinel, "SENTINEL-BYTES");
    const old = new Date(Date.now() - 60000);
    utimesSync(sentinel, old, old);
    onTestFinished(() => {
      if (lstatSync(runFile, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(runFile, { recursive: false, force: true });
    });
    let skipped = "";
    let pauses = 0;
    sys.onSleep = (ms) => {
      if (ms !== 2000 || ++pauses !== 2) return;
      rmSync(runFile);
      try {
        symlinkSync(sentinel, runFile, "file");
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? "";
        if (!["EPERM", "EACCES"].includes(code)) throw e;
        skipped = `file links cannot be created by this account (${code})`;
      }
    };
    const r = await start(2760, 2, 120);
    if (skipped) return ctx.skip(skipped);
    const text = r.content[0].text.replaceAll(home, "");
    expect(r.isError).toBe(true);
    expect(text.split("\n").slice(0, 5)).toEqual([
      WARNING,
      "**Run not continued**",
      expect.stringMatching(/^Check failed: run\.json could not be updated \(.* is a junction or symbolic link, so no run\.json is written there\)$/),
      "Left running: server PID 2761, peer 1 PID 2762, peer 2 PID 2763",
      "Stop them with: mission_server stop (port 2760; this stops the whole run on that port)",
    ]);
    expect(readFileSync(sentinel, "utf-8")).toBe("SENTINEL-BYTES");
    expect(Math.round(statSync(sentinel).mtimeMs / 1000)).toBe(Math.round(old.getTime() / 1000));
    expect(sys.killFlags).toEqual([]);
    expect(sys.killed).toEqual([]);
    for (const pid of [2761, 2762, 2763]) expect(isAlive(pid), `PID ${pid} still runs`).toBe(true);
    for (const f of ["server", "peer1", "peer2"]) expect(existsSync(join(MISSION_ROOT, "2760", f, INSTANCE_FILE)), `${f} record kept`).toBe(true);
    expect(text).not.toMatch(/stopped|ended/i);
  });

  it("a run.json that is removed during the join wait is not recreated by the duplicate-drop save: no end, no kill, the reply says run.json is missing", async () => {
    sys.pids = [2771, 2772, 2773];
    spawns((n) => (n === 1 ? "join" : "drop"));
    const runFile = join(MISSION_ROOT, "2770", "run.json");
    let pauses = 0;
    sys.onSleep = (ms) => {
      if (ms === 2000 && ++pauses === 2) rmSync(runFile);
    };
    const r = await start(2770, 2, 120);
    const text = r.content[0].text.replaceAll(home, "");
    expect(r.isError).toBe(true);
    expect(text.split("\n").slice(0, 5)).toEqual([
      WARNING,
      "**Run not continued**",
      `Check failed: run.json could not be updated (run.json is missing (${runFile.replaceAll(home, "")}), so it is not recreated)`,
      "Left running: server PID 2771, peer 1 PID 2772, peer 2 PID 2773",
      "Stop them with: mission_server stop (port 2770; this stops the whole run on that port)",
    ]);
    expect(pauses).toBeGreaterThanOrEqual(2);
    expect(existsSync(runFile)).toBe(false);
    expect(readdirSync(join(MISSION_ROOT, "2770")).filter((f) => f.includes(".tmp"))).toEqual([]);
    expect(sys.killFlags).toEqual([]);
    expect(sys.killed).toEqual([]);
    for (const pid of [2771, 2772, 2773]) expect(isAlive(pid), `PID ${pid} still runs`).toBe(true);
    for (const f of ["server", "peer1", "peer2"]) expect(existsSync(join(MISSION_ROOT, "2770", f, INSTANCE_FILE)), `${f} record kept`).toBe(true);
    expect(text).not.toMatch(/stopped|ended/i);
  });

  it("D5: start with 1 peer carries no warning", async () => {
    sys.pids = [1061, 1062];
    spawns(() => "join");
    const r = await start(2743, 1, 5);
    expect(r.isError, r.content[0].text).toBeUndefined();
    expect(r.content[0].text).toContain("All 1 peer(s) joined");
    expect(r.content[0].text).not.toContain("Warning:");
  });
});

describe("lane scoping of the records and of the stop tools", () => {
  const PORT = 5778;
  const lane = (extra: Record<string, unknown> = {}) => ({ ...config(home), workbenchPort: PORT, ...extra }) as Config;
  const orphan = (file: string, kind: string, name: string, pid: number, netApiPort?: number) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ kind, name, pid, ownerPid: 2_000_000_000, ownerStartedAt: 500, startedAt: 1000, created: 1000, exe: "x.exe", netApiPort }));
    return { pid, ppid: 1, cmd: `x.exe -profile "${dirname(file)}"`, created: 1000 };
  };

  it("L9: game launch writes the record with this MCP's NET API port", async () => {
    writeFileSync(join(home, "ArmaReforgerSteam.exe"), "");
    const c = lane({ clientProfilesRoot: join(home, "cli-lane-launch") });
    sys.pids = [1301];
    const r = await handler(registerGame, c)({ action: "launch", lines: 80 });
    expect(r.isError, r.content[0].text).toBeUndefined();
    expect(readInstance(join(c.clientProfilesRoot, `1301.${INSTANCE_FILE}`))?.netApiPort).toBe(PORT);
  });

  it("L9: mission_server start writes the server record and the peer record with this MCP's NET API port", async () => {
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    const t = addon();
    sys.pids = [1311, 1312];
    let serverLog = "";
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      const proc = { pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: Date.now() };
      mkdirSync(join(profile, "logs", "logs_x"), { recursive: true });
      if (args.includes("-server")) {
        serverLog = join(profile, "logs", "logs_x", "console.log");
        writeFileSync(serverLog, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
        sys.servers.push(proc);
      } else {
        sys.clients.push(proc);
        writeFileSync(join(profile, "logs", "logs_x", "console.log"), "00:00:02.000 ENGINE       : loading\r\n");
        appendFileSync(serverLog, "00:00:09.000   NETWORK      : Players connected: 1 / 1\r\n");
      }
    };
    const r = await handler(registerMissionServer, lane())({ action: "start", world: t.world, port: 2871, peers: 1, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec: 2 });
    expect(r.isError, r.content[0].text).toBeUndefined();
    expect(readInstance(join(MISSION_ROOT, "2871", "server", INSTANCE_FILE))?.netApiPort).toBe(PORT);
    expect(readInstance(join(MISSION_ROOT, "2871", "peer1", INSTANCE_FILE))?.netApiPort).toBe(PORT);
  });

  it("T1, I11: mission_server start writes created in the server record and in the peer record, equal to the creation time each spawn read; with the read failed there is no created key", async () => {
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    const t = addon();
    const spawn = () => {
      let serverLog = "";
      sys.onSpawn = (args, pid) => {
        const profile = args[args.indexOf("-profile") + 1];
        const proc = { pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: Date.now() + pid };
        mkdirSync(join(profile, "logs", "logs_x"), { recursive: true });
        if (args.includes("-server")) {
          serverLog = join(profile, "logs", "logs_x", "console.log");
          writeFileSync(serverLog, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
          sys.servers.push(proc);
        } else {
          sys.clients.push(proc);
          appendFileSync(serverLog, "00:00:09.000   NETWORK      : Players connected: 1 / 1\r\n");
        }
      };
    };
    for (const [port, read] of [[3981, "listed"], [3982, "failed"]] as const) {
      sys.pids = [port, port + 1];
      sys.servers = [];
      sys.clients = [];
      sys.spawnRead = read === "failed" ? null : undefined;
      spawn();
      const r = await handler(registerMissionServer, lane())({ action: "start", world: t.world, port, peers: 1, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec: 2 });
      expect(r.isError, r.content[0].text).toBeUndefined();
      const server = JSON.parse(readFileSync(join(MISSION_ROOT, String(port), "server", INSTANCE_FILE), "utf-8"));
      const peer = JSON.parse(readFileSync(join(MISSION_ROOT, String(port), "peer1", INSTANCE_FILE), "utf-8"));
      if (read === "listed") {
        expect([server.created, peer.created]).toEqual([sys.servers[0].created, sys.clients[0].created]);
        expect(server.created).not.toBe(peer.created);
      } else {
        expect("created" in server || "created" in peer).toBe(false);
      }
      expect(server).toMatchObject({ kind: "server", pid: port, netApiPort: PORT });
      expect(peer).toMatchObject({ kind: "client", pid: port + 1, netApiPort: PORT });
    }
  });

  beforeEach(() => {
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal !== 0) return (sys.killed.push(pid), sys.onSignal?.(pid as number), true);
      if (pid === process.pid) return true;
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
  });
  afterEach(() => void vi.mocked(process.kill).mockRestore());

  it("L1, L2, L3: game stop with adoptOrphans names the client of this lane with its PID and ends nothing, and names the others as left alone", async () => {
    const c = lane({ clientProfilesRoot: join(home, "cli-lane-stop") });
    const rec = (pid: number, port?: number) => orphan(pidInstanceFile(c.clientProfilesRoot, pid), "client", "default", pid, port);
    sys.clients = [rec(31, PORT), rec(32, 5775), rec(33)];
    for (const force of [false, true]) {
      const r = await handler(registerGame, c)({ action: "stop", adoptOrphans: true, force, lines: 80 });
      expect(sys.killed).toEqual([]);
      expect(sys.killFlags).toEqual([]);
      expect(sys.signals).toEqual([]);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("No game client started by this MCP is running.\nNot ended (a process of an ended MCP session): pid 31. End it by hand.");
      expect(r.content[0].text).not.toContain("Game closed");
      expect(r.content[0].text).toContain("\nLeft alone (adoptOrphans): orphan(s) from another lane (pid 32); orphan(s) with no lane in the record (pid 33).");
    }
    expect(existsSync(pidInstanceFile(c.clientProfilesRoot, 31))).toBe(true);
    expect(existsSync(pidInstanceFile(c.clientProfilesRoot, 32))).toBe(true);
  });

  it("L1, L2, L3: mission_server stop with adoptOrphans names the process of this lane with its PID and ends nothing, and names the others as left alone", async () => {
    const rec = (port: number, pid: number, netApiPort?: number) => orphan(join(MISSION_ROOT, String(port), "server", INSTANCE_FILE), "server", `mission-${port}`, pid, netApiPort);
    sys.servers = [rec(2881, 41, PORT), rec(2882, 42, 5775), rec(2883, 43)];
    const r = await handler(registerMissionServer, lane())({ action: "stop", adoptOrphans: true });
    expect(sys.killed).toEqual([]);
    expect(sys.killFlags).toEqual([]);
    expect(sys.signals).toEqual([]);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("No mission_server process of this MCP session is running.\nNot ended (a process of an ended MCP session): mission-2881 (PID 41). End it by hand.");
    expect(r.content[0].text).not.toMatch(/Stopped|Ended by PID/);
    expect(r.content[0].text).toContain("\nLeft alone (adoptOrphans): orphan(s) from another lane (pid 42); orphan(s) with no lane in the record (pid 43).");
    expect(existsSync(join(MISSION_ROOT, "2881", "server", INSTANCE_FILE))).toBe(true);
  });

  it("mission_server stop adds no Left alone line when nothing was left, or without adoptOrphans", async () => {
    sys.servers = [orphan(join(MISSION_ROOT, "2884", "server", INSTANCE_FILE), "server", "mission-2884", 44, 5775)];
    const without = await handler(registerMissionServer, lane())({ action: "stop" });
    expect(sys.killed).toEqual([]);
    expect(without.content[0].text).not.toContain("Left alone");
  });

  describe("An orphan of an ended session through mission_server stop", () => {
    const rec = (port: number, pid: number) => orphan(join(MISSION_ROOT, String(port), "server", INSTANCE_FILE), "server", `mission-${port}`, pid, PORT);
    const recFile = (port: number) => join(MISSION_ROOT, String(port), "server", INSTANCE_FILE);
    const stop = (args: Record<string, unknown> = {}) => handler(registerMissionServer, lane())({ action: "stop", adoptOrphans: true, ...args });
    const nothingReached = () => {
      expect(sys.killed).toEqual([]);
      expect(sys.signals).toEqual([]);
      expect(sys.killFlags).toEqual([]);
    };

    it("two orphan servers are named with their PIDs in the not-ended line, nothing is signalled, both records are kept and nothing is counted", async () => {
      sys.servers = [rec(2891, 51), rec(2892, 52)];
      const r = await stop();
      nothingReached();
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe("No mission_server process of this MCP session is running.\nNot ended (a process of an ended MCP session): mission-2891 (PID 51), mission-2892 (PID 52). End it by hand.");
      expect(existsSync(recFile(2891)) && existsSync(recFile(2892))).toBe(true);
    });

    it.each([undefined, false, true])("adoptOrphans=%s: two orphan servers of this lane are named with their PIDs, nothing is signalled, both records are kept", async (adoptOrphans) => {
      sys.servers = [rec(2897, 58), rec(2898, 59)];
      const r = await handler(registerMissionServer, lane())({ action: "stop", adoptOrphans });
      nothingReached();
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe("No mission_server process of this MCP session is running.\nNot ended (a process of an ended MCP session): mission-2897 (PID 58), mission-2898 (PID 59). End it by hand.");
      expect(existsSync(recFile(2897)) && existsSync(recFile(2898))).toBe(true);
    });

    it("an orphan server and an orphan client are both named, the client first, and neither is signalled", async () => {
      sys.servers = [rec(2894, 54)];
      sys.clients = [orphan(join(MISSION_ROOT, "2894", "peer1", INSTANCE_FILE), "client", "mission-2894-peer1", 55, PORT)];
      const r = await stop({ port: 2894 });
      nothingReached();
      expect(r.content[0].text).toContain("\nNot ended (a process of an ended MCP session): mission-2894-peer1 (PID 55), mission-2894 (PID 54). End it by hand.");
      expect(r.content[0].text).not.toMatch(/Stopped [1-9]|Ended by PID|Had already exited|Stop not confirmed/);
    });

    it.each([
      ["the probe of its PID fails (EINVAL)", "EINVAL"],
      ["the probe of its PID is denied (EPERM)", "EPERM"],
    ])("%s: the orphan is named and nothing is signalled", async (_what, code) => {
      sys.servers = [rec(2893, 53)];
      vi.mocked(process.kill).mockImplementation((pid, signal) => {
        if (signal !== 0) return (sys.killed.push(pid), true);
        if (pid === process.pid) return true;
        throw Object.assign(new Error(`kill ${code}`), { code: pid === 2_000_000_000 ? "ESRCH" : code });
      });
      const r = await stop();
      nothingReached();
      expect(r.content[0].text).toContain("Not ended (a process of an ended MCP session): mission-2893 (PID 53). End it by hand.");
      expect(r.content[0].text).not.toMatch(/Stopped [1-9]|Ended by PID|Had already exited|Stop not confirmed/);
    });

    it("an own server and an orphan: the own one is ended through its handle and counted, the orphan is named and never signalled", async () => {
      const ownDir = join(MISSION_ROOT, "2895", "server");
      mkdirSync(ownDir, { recursive: true });
      writeFileSync(join(ownDir, INSTANCE_FILE), JSON.stringify({ kind: "server", name: "mission-2895", pid: 56, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x", profileDir: ownDir, netApiPort: PORT }));
      sys.servers = [{ pid: 56, ppid: 1, cmd: `x.exe -profile "${ownDir}"`, created: AFTER_OWNER }, rec(2896, 57)];
      const r = await stop();
      expect(sys.signals).toEqual([[56, AFTER_OWNER, true]]);
      expect(sys.killed).toEqual([56]);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("**Stopped 1 of 1**: mission-2895 (PID 56)");
      expect(r.content[0].text).toContain("\nNot ended (a process of an ended MCP session): mission-2896 (PID 57). End it by hand.");
      expect(existsSync(recFile(2896))).toBe(true);
    });
  });
});

describe("mission_server stops by exact launch identity, keeps records and links, and ends nothing on its own", () => {
  const tool = () => handler(registerMissionServer, config(home));
  function run(port: number, base: number, peers = 1, over: { server?: Record<string, unknown>; peer?: Record<string, unknown> } = {}) {
    const dir = join(MISSION_ROOT, String(port));
    const rec = (kind: "server" | "client", pid: number, name: string, sub: string, extra: Record<string, unknown>) => {
      const profileDir = join(dir, sub);
      mkdirSync(join(profileDir, "logs", "logs_x"), { recursive: true });
      writeFileSync(join(profileDir, "logs", "logs_x", "console.log"), "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
      writeFileSync(join(profileDir, INSTANCE_FILE), JSON.stringify({ kind, name, pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x", profileDir, ...extra }));
      return { pid, ppid: 1, cmd: `x.exe -profile "${profileDir}"`, created: AFTER_OWNER };
    };
    sys.servers = [rec("server", base, `mission-${port}`, "server", over.server ?? {})];
    sys.clients = Array.from({ length: peers }, (_, i) => rec("client", base + 1 + i, `mission-${port}-peer${i + 1}`, `peer${i + 1}`, over.peer ?? {}));
    const t = addon();
    writeFileSync(join(dir, "run.json"), JSON.stringify({ port, gproj: join(t.dir, "addon.gproj"), world: "Worlds/Map/Me_TVT_Test.ent", addonsDirs: [t.root], addons: ["TestMission"] }));
    return { dir, file: (sub: string) => join(dir, sub, INSTANCE_FILE) };
  }
  const noLink = (e: unknown) => ["EPERM", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "");

  it("I14: a stop removes no dependency link and no deps folder: not on the stopped run's own port, not on an idle port, not on a port another lane is filling", async (ctx) => {
    const targets = [0, 1, 2].map((i) => {
      const target = mkdtempSync(join(home, `deps-target-${i}-`));
      writeFileSync(join(target, "keep.txt"), "keep");
      return target;
    });
    const ports = [3951, 3952, 3953];
    const r = run(ports[0], 951, 0);
    const depsOf = (port: number) => join(MISSION_ROOT, String(port), "deps");
    try {
      for (const [i, port] of ports.entries()) {
        mkdirSync(depsOf(port), { recursive: true });
        symlinkSync(targets[i], join(depsOf(port), "Dep"), "junction");
      }
    } catch (e) {
      if (noLink(e)) return ctx.skip("junctions cannot be created by this account");
      throw e;
    }
    onTestFinished(() => {
      for (const port of ports) if (lstatSync(join(depsOf(port), "Dep"), { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(join(depsOf(port), "Dep"));
    });
    const before = ports.map((p) => readdirSync(depsOf(p)));
    for (const args of [{ port: ports[0] }, {}]) {
      const stopped = await tool()({ action: "stop", ...args });
      expect(stopped.content[0].text).not.toMatch(/Cleared|Kept in|Could not clear/);
      for (const [i, port] of ports.entries()) {
        expect(lstatSync(join(depsOf(port), "Dep")).isSymbolicLink(), `port ${port} link after ${JSON.stringify(args)}`).toBe(true);
        expect(readdirSync(depsOf(port))).toEqual(before[i]);
        expect(readFileSync(join(targets[i], "keep.txt"), "utf-8")).toBe("keep");
      }
      if (args.port) {
        expect(stopped.content[0].text).toBe("**Stopped 1 of 1**: mission-3951 (PID 951)");
        sys.killed = [];
      }
    }
    expect(existsSync(r.file("server"))).toBe(true);
  });

  it("I14: with nothing running the stop says so and clears no port's links", async (ctx) => {
    const target = mkdtempSync(join(home, "deps-target-idle-"));
    mkdirSync(join(MISSION_ROOT, "3954", "deps"), { recursive: true });
    try {
      symlinkSync(target, join(MISSION_ROOT, "3954", "deps", "Dep"), "junction");
    } catch (e) {
      if (noLink(e)) return ctx.skip("junctions cannot be created by this account");
      throw e;
    }
    onTestFinished(() => rmSync(join(MISSION_ROOT, "3954", "deps", "Dep"), { force: true }));
    const r = await tool()({ action: "stop", port: 3954 });
    expect(r.content[0].text).toBe("No mission_server process of this MCP session is running.");
    expect(lstatSync(join(MISSION_ROOT, "3954", "deps", "Dep")).isSymbolicLink()).toBe(true);
  });

  it("I8, I15, I13: clients first, one at a time; a client that exited after the first signal is counted apart and gets nothing; a server whose record changed gets nothing; a planted child runs on", async () => {
    const r = run(3960, 960, 2);
    plantChild(961);
    sys.onSignal = (pid) => {
      if (pid !== 961) return;
      sys.killed.push(962);
      writeFileSync(r.file("server"), JSON.stringify({ kind: "server", name: "mission-3960", pid: 960, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: AFTER_OWNER, created: AFTER_OWNER, exe: "x", profileDir: join(r.dir, "server"), port: 3961 }));
    };
    const stopped = await tool()({ action: "stop", port: 3960 });
    expect(stopped.isError).toBe(true);
    expect(stopped.content[0].text).toBe(
      "**Stopped 1 of 3**: mission-3960-peer1 (PID 961)\nHad already exited: mission-3960-peer2 (PID 962)\nNot stopped (launch record changed): mission-3960 (PID 960)"
    );
    expect(sys.signals).toEqual([[961, AFTER_OWNER, true]]);
    expect(sys.killFlags).toEqual([]);
    expect(isAlive(960)).toBe(true);
    expect(isAlive(9961)).toBe(true);
    expect(JSON.parse(readFileSync(r.file("server"), "utf-8")).port).toBe(3961);
    expect(existsSync(r.file("peer1"))).toBe(true);
  });

  it("I18: a signal that is not sent, or one that does not take, is never counted as stopped: it reads still running", async () => {
    run(3962, 965, 0);
    sys.sendFails = true;
    const notSent = await tool()({ action: "stop", port: 3962 });
    expect(notSent.isError).toBe(true);
    expect(notSent.content[0].text).toBe("**Stopped 0 of 1**\nStill running: 965");
    sys.sendFails = false;
    sys.killTakes = false;
    const notTaken = await tool()({ action: "stop", port: 3962 });
    expect(notTaken.isError).toBe(true);
    expect(notTaken.content[0].text).toBe("**Stopped 0 of 1**\nStill running: 965");
    expect(sys.killed).toEqual([]);
  });

  it("I9: a run whose server and peer records have no created is never stopped: nothing is signalled, and the stop says no process of this session runs", async () => {
    run(3963, 967, 1, { server: { created: undefined }, peer: { created: undefined } });
    const r = await tool()({ action: "stop", port: 3963 });
    expect(r.content[0].text).toBe("No mission_server process of this MCP session is running.");
    expectNothingEnded([967, 968]);
  });

  it("I9b: join on a server without created in its record refuses as no run of this session and starts nothing; status lists both records as stale (incomplete launch record)", async () => {
    run(3964, 971, 1, { server: { created: undefined }, peer: { created: undefined } });
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    const j = await tool()({ action: "join", port: 3964 });
    expect(j.isError).toBe(true);
    expect(j.content[0].text).toBe("No mission_server run of this MCP session on port 3964.");
    expect(sys.spawned).toEqual([]);
    const s = (await tool()({ action: "status", port: 3964 })).content[0].text;
    expect(s.match(/stale \(incomplete launch record\)/g)).toHaveLength(2);
    expect(s).not.toMatch(/\| this MCP \|/);
  });

  it("I9b: a peer without created is not counted as a peer of the run: join is not refused for it and the status counts no peer of this MCP", async () => {
    const r = run(3965, 981, 1, { peer: { created: undefined } });
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    const log = join(r.dir, "server", "logs", "logs_x", "console.log");
    sys.pids = [985];
    sys.onSpawn = (_args, pid) => {
      sys.clients.push({ pid, ppid: 1, cmd: `x.exe -profile "${join(r.dir, "peer2")}"`, created: AFTER_OWNER });
      appendFileSync(log, "00:00:09.000   NETWORK      : Players connected: 1 / 1\r\n");
    };
    const j = await tool()({ action: "join", port: 3965, joinTimeoutSec: 2 });
    expect(j.content[0].text).not.toContain("join refused");
    expect(j.content[0].text).toContain("**Peer 2 joined** (PID 985)");
  });

  function spawns(after: (pid: number, n: number) => void = () => {}) {
    let serverLog = "";
    let peers = 0;
    sys.onSpawn = (args, pid) => {
      const profile = args[args.indexOf("-profile") + 1];
      const proc = { pid, ppid: 1, cmd: `x.exe -profile "${profile}"`, created: Date.now() };
      mkdirSync(join(profile, "logs", "logs_x"), { recursive: true });
      if (args.includes("-server")) {
        serverLog = join(profile, "logs", "logs_x", "console.log");
        writeFileSync(serverLog, "00:00:01.000 DEFAULT      : Entered online game state.\r\n");
        sys.servers.push(proc);
      } else {
        sys.clients.push(proc);
        after(pid, ++peers);
      }
    };
  }
  const go = (port: number, peers: number, joinTimeoutSec = 1) => {
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    const t = addon();
    return tool()({ action: "start", world: t.world, port, peers, addonsDirs: [t.root], timeoutSec: 10, joinTimeoutSec });
  };

  it("I12, T9 (peer rollback): a peer that cannot start after the first one did ends nothing: the first peer, the server and a planted child keep running, the records stay, and the reply names what is left running", async () => {
    sys.pids = [1061, 1062];
    spawns((pid) => { plantChild(pid); sys.freeBytes = 1 * 2 ** 30; });
    const r = await go(3970, 2);
    const text = r.content[0].text;
    expect(r.isError).toBe(true);
    expect(text).toContain("**Server online**, but a peer could not start: Not enough free RAM for another game client");
    expect(text).toContain("\nLeft running: peer 1 PID 1062\nStop them with: mission_server stop (port 3970; this stops the whole run on that port)");
    expectNothingEnded([1061, 1062, 10062]);
    for (const f of ["server", "peer1"]) expect(existsSync(join(MISSION_ROOT, "3970", f, INSTANCE_FILE)), `${f} record kept`).toBe(true);
    expect(text).not.toMatch(/\bStopped\b/);
  });

  it("I12, T9 (start join timeout): peers that do not join are named as left running; one that exited before the reply is not listed; nothing is ended", async () => {
    sys.pids = [1071, 1072, 1073];
    spawns((pid, n) => { if (n === 1) sys.killed.push(pid); });
    const r = await go(3971, 2);
    const text = r.content[0].text;
    expect(r.isError).toBe(true);
    expect(text).toContain("Not all peers joined within 1 s: players connected 0 of 2.\nLeft running: peer 2 PID 1073\nStop them with: mission_server stop (port 3971; this stops the whole run on that port)");
    expect(text).not.toContain("peer 1 PID 1072");
    expect(sys.killFlags).toEqual([]);
    expect(sys.signals).toEqual([]);
    expect(sys.killed).toEqual([1072]);
    expect(isAlive(1073)).toBe(true);
  });

  it("I12b (T9): a started process whose creation time could not be read at the spawn is never named as left running: it is listed as not confirmed, with no stop line", async () => {
    sys.pids = [1081, 1082];
    sys.spawnRead = null;
    spawns();
    const r = await go(3972, 1);
    const text = r.content[0].text;
    expect(text).toContain("Not all peers joined within 1 s: players connected 0 of 1.\nLeft running: none\nNot confirmed: PID 1082 (check that the process at that PID is the one you started before you end it by hand)");
    expect(text).not.toContain("Stop them with");
    expectNothingEnded([1081, 1082]);
  });

  it("T9 (join timeout in join): a peer that does not join within the time is named as left running and nothing is ended", async () => {
    const r = run(3973, 1091, 0);
    writeFileSync(join(home, "ArmaReforgerSteamDiag.exe"), "");
    sys.pids = [1095];
    sys.onSpawn = (args, pid) => {
      plantChild(pid);
      sys.clients.push({ pid, ppid: 1, cmd: `x.exe -profile "${args[args.indexOf("-profile") + 1]}"`, created: Date.now() });
    };
    const j = await tool()({ action: "join", port: 3973, joinTimeoutSec: 1 });
    expect(j.isError).toBe(true);
    expect(j.content[0].text).toContain("**Peer 1 did not join** within 1 s (PID 1095): players connected 0.\nLeft running: peer 1 PID 1095\nStop them with: mission_server stop (port 3973; this stops the whole run on that port)");
    expectNothingEnded([1091, 1095, 10095]);
    expect(existsSync(join(r.dir, "peer1", INSTANCE_FILE))).toBe(true);
  });
});
