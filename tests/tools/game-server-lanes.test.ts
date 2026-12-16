import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { Instance } from "../../src/utils/instances.js";
import type { ProcInfo } from "../../src/utils/process.js";
import * as preflight from "../../src/utils/launch-addons.js";

const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const h = mkdtempSync(join(tmpdir(), "emcp-game-lanes-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
const pc = vi.hoisted(() => ({
  live: new Map<number, ProcInfo>(), signals: [] as number[], starts: [] as number[], mutex: 0, next: 10_000,
  drop: false, busy: false, port: 0, peerFault: undefined as undefined | "same" | "reuse" | "unknown" | "gone",
  polite: [] as { pids: number[]; force: boolean; tree: boolean }[], exitsPolitely: false,
}));
vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldByLooks(orig));
vi.mock("../../src/utils/logwatch.js", async (orig) => (await import("../helpers/addons-loaded.js")).addonsLoaded(orig));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  sleep: async () => {}, findPids: () => [], isAlive: (pid: number) => pc.live.has(pid),
  processInfo: (pid: number) => pc.live.get(pid),
  launchProcessSnapshot: async () => [],
  isHeld: (pid: number, created: number) => pc.live.get(pid)?.created === created,
  signalHeld: (pid: number, created: number, force: boolean) => {
    if (pc.live.get(pid)?.created !== created) return false;
    if (force) pc.signals.push(pid);
    else pc.polite.push({ pids: [pid], force, tree: false });
    if (force || pc.exitsPolitely) pc.live.delete(pid);
    return true;
  },
  gameImageRows: async (names: string[]) => [...pc.live.values()].filter((p) => names.some((n) => p.cmd.toLowerCase().includes(`\\${n.toLowerCase()}"`))),
}));
vi.mock("../../src/utils/battleye.js", () => ({
  beBefore: () => undefined, beAfter: (pids: number[]) => ({ ok: true, n: pids.length }), beOff: () => "BattlEye: off",
}));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn: () => { throw new Error("this fixture never starts an OS process"); },
  execFile: (exe: string, _args: string[], _opts: unknown, cb: (e: null, out: string) => void) => {
    if (exe !== "netstat") throw new Error(`unexpected OS command: ${exe}`);
    cb(null, pc.port ? ` UDP 127.0.0.1:${pc.port} *:* 2800\r\n` : "");
  },
}));
vi.mock("../../src/utils/generic-proc.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/generic-proc.js")>()),
  takeGameStart: async () => {
    pc.mutex++;
    return pc.busy ? "busy" : {
      alive: () => true, close: () => {},
      async spawn({ exe, args }: { exe: string; args: string[] }) {
        const profile = args[args.indexOf("-profile") + 1];
        if (pc.peerFault && basename(profile) === "peer2") {
          const pid = pc.starts.at(-1)!;
          const p = pc.live.get(pid)!;
          if (pc.peerFault === "gone") pc.live.delete(pid);
          else if (pc.peerFault !== "same") p.created = pc.peerFault === "reuse" ? p.created + 1 : NaN;
          return { kind: "failed", why: "fixture refused second peer" };
        }
        const pid = ++pc.next;
        const created = Date.now() + 10;
        pc.starts.push(pid);
        pc.live.set(pid, { pid, created, ppid: 1, exe, cmd: `"${exe}" ${args.map((s) => `"${s}"`).join(" ").replace(/"(-[\w]+)"/g, "$1")}` });
        if (basename(exe).includes("Server")) {
          const log = join(profile, "logs", "logs_1", "console.log");
          mkdirSync(dirname(log), { recursive: true });
          writeFileSync(log, "Entered online game state\n");
        } else if (pc.drop && basename(profile) === "peer2") {
          const log = join(profile, "logs", "logs_1", "console.log");
          mkdirSync(dirname(log), { recursive: true });
          writeFileSync(log, "Kicked from game. group=6 reason=2\nDUPLICATE_PLAYER_IDENTITY\n");
        } else if (basename(profile) === "peer1") {
          appendFileSync(join(dirname(profile), "server", "logs", "logs_1", "console.log"), "Players connected: 1 / 4\n");
        }
        return { kind: "spawned", pid, created };
      },
    };
  },
}));

const { registerGame } = await import("../../src/tools/game.js");
const { registerServer } = await import("../../src/tools/server.js");
const { MISSION_ROOT, registerMissionServer } = await import("../../src/tools/mission-server.js");
const { INSTANCE_FILE, OWNER, pidInstanceFile, readInstance } = await import("../../src/utils/instances.js");
const { gameRows } = await import("../../src/utils/generic-proc.js");
const { gameImageRows } = await vi.importActual<typeof import("../../src/utils/process.js")>("../../src/utils/process.js");

const game = join(home, "game");
const toolDir = join(home, "tools");
const stock = join(toolDir, "ArmaReforgerWorkbenchSteamDiag.exe");
const serverExe = join(game, "ArmaReforgerServer.exe");
const diag = join(game, "ArmaReforgerServerDiag.exe");
const client = join(game, "ArmaReforgerSteam.exe");
const clientDiag = join(game, "ArmaReforgerSteamDiag.exe");
const laneExe = join(toolDir, "LaneTwo.exe");
const projectPath = join(home, "projects");
const world = join(projectPath, "mission", "Worlds", "game.ent");
for (const file of [serverExe, diag, client, clientDiag, stock, laneExe, world]) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
}
writeFileSync(join(projectPath, "mission", "addon.gproj"), 'GameProject {\n ID "Test"\n GUID "1234567890ABCDEF"\n}\n');
mkdirSync(join(game, "addons", "data"), { recursive: true });
writeFileSync(join(game, "addons", "data", "ArmaReforger.gproj"), 'GameProject {\n ID "ArmaReforger"\n GUID "58D0FB3206B6F859"\n}\n');

type Reply = { isError?: boolean; content: { text: string }[] };
type Handler = (opts: Record<string, unknown>) => Promise<Reply>;
const config = (base: string, extra: Partial<Config> = {}) => ({
  lane: "W2", workbenchPort: 5776, workbenchLaneExe: laneExe, workbenchLaneExes: [stock, laneExe],
  workbenchPath: toolDir, serverPath: game, gamePath: game, projectPath, clientProfilesRoot: join(base, "clients"),
  serverProfilePath: join(base, "server"), packedPath: join(base, "packed"), protectedAddons: [], ...extra,
}) as Config;
function tools(c: Config) {
  const calls: Record<string, Handler> = {};
  const m = { registerTool: (name: string, _d: unknown, call: Handler) => { calls[name] = call; } } as unknown as McpServer;
  registerGame(m, c);
  registerServer(m, c);
  registerMissionServer(m, c);
  return calls;
}
function running(pid: number, exe: string, profile: string, opts: Partial<Instance> = {}, args = "", file = join(profile, INSTANCE_FILE)) {
  const created = Date.now();
  pc.live.set(pid, { pid, exe, created, ppid: 1, cmd: `"${exe}" -profile "${profile}" ${args}` });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    pid, exe, created, kind: basename(exe).includes("Server") ? "server" : "client", name: "default", ownerPid: OWNER.pid,
    ownerStartedAt: OWNER.startedAt, startedAt: created, netApiPort: 5777, profileDir: profile, ...opts,
  }));
  return file;
}
function reply(result: Reply, start: RegExp, detail: string, error = false) {
  expect(result.isError).toBe(error || undefined);
  expect(result.content[0].text).toMatch(start);
  expect(result.content[0].text).toContain(detail);
}

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(home, "test-"));
  pc.live.clear(); pc.starts.length = 0; pc.signals.length = 0;
  pc.drop = false; pc.mutex = 0; pc.port = 0; pc.busy = false; pc.peerFault = undefined;
  pc.polite.length = 0; pc.exitsPolitely = false;
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe.skipIf(process.platform !== "win32")("game and server lane isolation", () => {
  it("I14: a missing base game in the actual client install spawns neither a standalone game nor a mission run or join peer", async () => {
    const absent = join(dir, "client-without-addons");
    mkdirSync(absent);
    for (const exe of [basename(client), basename(clientDiag)]) writeFileSync(join(absent, exe), "");
    const app = tools(config(dir, { gamePath: absent }));
    reply(await app.game({ action: "launch" }), /^\*\*Game not started\*\*/, "Missing 58D0FB3206B6F859", true);
    const port = 3491;
    const start = { action: "start", port, world, peers: 2, timeoutSec: 1 };
    reply(await app.mission_server(start), /\*\*Mission server not started\*\* \(peer 1\)/, `${join(absent, "addons")}: not found`, true);
    expect(pc.starts).toEqual([]);
    reply(await app.mission_server({ ...start, peers: 0 }), /^\*\*Server online\*\*/, "127.0.0.1:3491");
    reply(await app.mission_server({ action: "join", port }), /^Peer not started:/, "Missing 58D0FB3206B6F859", true);
    expect(pc.starts).toHaveLength(1);
  });

  it("I14: mission start checks the actual server and each planned peer before any spawn", async () => {
    const port = 3492;
    const calls: [string, readonly string[], number][] = [];
    const read = preflight.launchAddonRefusal;
    const spy = vi.spyOn(preflight, "launchAddonRefusal").mockImplementation((cwd, args) => {
      calls.push([cwd, args, pc.starts.length]);
      return calls.length === 3 ? "fixture refused second peer's addons" : read(cwd, args);
    });
    try {
      const serverPath = join(dir, "server-install");
      mkdirSync(serverPath);
      writeFileSync(join(serverPath, basename(diag)), "");
      const app = tools(config(dir, { serverPath })).mission_server;
      const start = { action: "start", port, world, peers: 2, timeoutSec: 1 };
      reply(await app(start), /\*\*Mission server not started\*\*:/, `${join(serverPath, "addons")}: not found`, true);
      expect(pc.starts).toEqual([]);
      mkdirSync(join(serverPath, "addons", "data"), { recursive: true });
      writeFileSync(join(serverPath, "addons", "data", "ArmaReforger.gproj"), readFileSync(join(game, "addons", "data", "ArmaReforger.gproj")));
      calls.length = 0;
      reply(await app(start), /\*\*Mission server not started\*\* \(peer 2\)/, "fixture refused second peer's addons", true);
      expect(calls.map(([cwd, args, starts]) => [cwd, args[args.indexOf("-profile") + 1], starts])).toEqual(
        ["server", "peer1", "peer2"].map((role) => [role === "server" ? serverPath : game, join(MISSION_ROOT, String(port), role), 0]),
      );
      expect(pc.starts).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("launches beside another lane, records its own creation time and keeps old shared profiles", async () => {
    const c = config(dir);
    const old = join(c.clientProfilesRoot, "game", "20000101-000000");
    mkdirSync(old, { recursive: true });
    const sentinel = join(old, "keep");
    writeFileSync(sentinel, "foreign bytes");
    for (let d = 2; d <= 8; ++d) mkdirSync(join(dirname(old), `2000010${d}-000000`));
    const foreign = running(301, client, old, {}, "", pidInstanceFile(c.clientProfilesRoot, 301));
    const before = readFileSync(foreign);
    reply(await tools(c).game({ action: "launch" }), /^\*\*Game launched\*\*/, "No shared game profiles were pruned");
    const pid = pc.starts[0];
    expect(readInstance(pidInstanceFile(c.clientProfilesRoot, pid))).toMatchObject({ pid, created: pc.live.get(pid)?.created, netApiPort: 5776 });
    expect(readFileSync(sentinel, "utf-8")).toBe("foreign bytes");
    expect(readFileSync(foreign)).toEqual(before);
    const profile = readInstance(pidInstanceFile(c.clientProfilesRoot, pid))!.profileDir;
    const busy = await tools(c).game({ action: "launch" });
    expect(busy.isError).toBe(true);
    expect(busy.content[0].text).toBe(`This lane's run is already running (PID ${pid}, profile ${profile}).\nStop the running instance before starting another.`);
    expect(pc.starts).toEqual([pid]);
    reply(await tools(c).game({ action: "stop", force: true }), /^\*\*Stopped 1 of 1/, "pid 301");
    expect(pc.signals).toEqual([pid]);
    expect(readFileSync(foreign)).toEqual(before);
  });

  it("counts an unreadable client image as possibly local", async () => {
    const c = config(dir);
    running(302, client, join(dir, "other"));
    delete pc.live.get(302)!.exe;
    const busy = await tools(c).game({ action: "launch" });
    expect(busy.isError).toBe(true);
    expect(busy.content[0].text).toBe("The image for PID 302 could not be read; it may be this lane's run.");
    expect(pc.starts).toEqual([]);
    expect(existsSync(c.clientProfilesRoot)).toBe(false);
  });

  it("names the same-lane server started by another MCP, not the requested profile", async () => {
    const c = config(dir);
    const profile = join(dir, "local");
    const local = running(307, diag, profile, { netApiPort: 5776, port: 3301, ownerPid: 40_307 });
    const foreign = running(308, diag, c.serverProfilePath, { port: 3302 });
    const before = [readFileSync(local), readFileSync(foreign)];
    const busy = await tools(c).server({ action: "start", name: "Test", port: 3302 });
    expect(busy.isError).toBe(true);
    expect(busy.content[0].text).toBe(`This lane's run is already running (PID 307, profile ${profile}, port 3301).\nStop the running instance before starting another.`);
    expect(pc.starts).toEqual([]);
    expect([readFileSync(local), readFileSync(foreign)]).toEqual(before);
  });

  it("does not attribute a profile or port to an unreadable server image", async () => {
    const c = config(dir);
    running(309, diag, join(dir, "unknown"), { port: 3302 });
    delete pc.live.get(309)!.exe;
    const busy = await tools(c).server({ action: "start", name: "Test", port: 3302 });
    expect(busy.isError).toBe(true);
    expect(busy.content[0].text).toBe("The image for PID 309 could not be read; it may be this lane's run.");
    expect(pc.starts).toEqual([]);
    expect(existsSync(c.serverProfilePath)).toBe(false);
  });

  it.each(["profile", "config", "record", "port", "listener"])("refuses a foreign server's %s before the first write", async (kind) => {
    const c = config(dir);
    const other = join(dir, "other");
    const cfg = join(dir, "foreign.json");
    const rec = join(other, INSTANCE_FILE);
    const target = kind === "profile" ? other : kind === "record" ? rec : kind === "config" ? cfg : undefined;
    writeFileSync(cfg, '{"bindPort":3302}');
    running(303, diag, other, { port: 3302 }, `-config "${cfg}"`, rec);
    if (kind === "profile") c.serverProfilePath = other;
    if (kind === "listener") pc.port = 3303;
    const args = { action: "start", ...(target && kind !== "profile" ? { configPath: target } : { name: "Test", port: kind === "port" ? 3302 : 3303 }) };
    const bytes = [readFileSync(rec), readFileSync(cfg)];
    const before = readdirSync(dir, { recursive: true }).sort();
    const refused = await tools(c).server(args);
    reply(refused, /^\*\*Server not started\*\*/, "Nothing was written or started.", true);
    if (kind === "profile") expect(refused.content[0].text).toBe(`**Server not started**: ${other} is already in use by PID 303, or cannot be ruled out. Nothing was written or started.`);
    expect(pc.starts).toEqual([]);
    expect([readFileSync(rec), readFileSync(cfg)]).toEqual(bytes);
    expect(readdirSync(dir, { recursive: true }).sort()).toEqual(before);
  });

  it.each(["closed on request", "ended", "close requested; exit not confirmed"])("polite stop reports %s", async (outcome) => {
    const c = config(dir);
    const forced = outcome === "ended";
    const pid = 310;
    const profile = forced ? c.serverProfilePath : join(dir, "client");
    const file = running(pid, forced ? diag : client, profile, { netApiPort: 5776 }, "",
      forced ? join(profile, INSTANCE_FILE) : pidInstanceFile(c.clientProfilesRoot, pid));
    pc.exitsPolitely = outcome === "closed on request";
    const kill = vi.spyOn(process, "kill").mockImplementation((p) => {
      expect(p).toBe(pid);
      if (!pc.live.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      return true;
    });
    vi.useFakeTimers();
    try {
      const app = tools(c);
      const pending = forced
        ? app.server({ action: "stop", force: false, graceSec: 1 })
        : app.game({ action: "stop", force: false });
      let elapsed = 0;
      if (forced) {
        const now = Date.now();
        await vi.advanceTimersByTimeAsync(999);
        expect(pc.polite).toHaveLength(1);
        expect(pc.signals).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        elapsed = Date.now() - now;
      } else {
        await vi.advanceTimersByTimeAsync(10_000);
      }
      const result = await pending;
      const ended = outcome !== "close requested; exit not confirmed";
      expect(result.isError).toBe(ended ? undefined : true);
      expect(result.content[0].text).toBe(`**Stopped ${ended ? 1 : 0} of 1 ${forced ? "server" : "game client"}(s)**\nPID ${pid}: ${outcome}`);
      expect(pc.polite).toEqual([{ pids: [pid], force: false, tree: false }]);
      expect(pc.signals).toEqual(forced ? [pid] : []);
      if (forced) expect(elapsed).toBe(1000);
      expect(existsSync(file)).toBe(true);
    } finally {
      vi.useRealTimers();
      kill.mockRestore();
    }
  });

  it("starts on a distinct server destination and stops only that recorded server", async () => {
    const c = config(dir);
    const rec = running(304, diag, join(dir, "other"), { port: 3302 });
    const before = readFileSync(rec);
    reply(await tools(c).server({ action: "start", name: "Test", port: 3303 }), /^\*\*Server online/, "127.0.0.1:3303");
    const pid = pc.starts[0];
    reply(await tools(c).server({ action: "stop", force: true }), /^\*\*Stopped 1 of 1/, "pid 304");
    expect(pc.signals).toEqual([pid]);
    expect(readFileSync(rec)).toEqual(before);
  });

  it.each(["reuse", "different image", "unknown"] as const)("game stop leaves a %s process alone", async (kind) => {
    const c = config(dir);
    const file = running(305, client, join(dir, "client"), { netApiPort: 5776 }, "", pidInstanceFile(c.clientProfilesRoot, 305));
    const proc = pc.live.get(305)!;
    proc.created = kind === "unknown" ? NaN : proc.created + 1;
    if (kind === "different image") proc.cmd = proc.exe = join(dir, "Another.exe");
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      reply(await tools(c).game({ action: "stop", force: true }), /^\*\*Stopped 0 of 1/, kind === "unknown" ? "could not be confirmed" : "PID now belongs to another process", true);
    } finally {
      kill.mockRestore();
    }
    expect(pc.signals).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });

  it("starts a separate mission, refuses join and stop on a foreign port, and bulk stop names it", async () => {
    const c = config(dir);
    const foreign = join(MISSION_ROOT, "3452");
    const record = running(306, diag, join(foreign, "server"), { port: 3452 }, "-addr 127.0.0.1:3452");
    const runFile = join(foreign, "run.json");
    writeFileSync(runFile, '{"port":3452,"marker":"other lane"}');
    const bytes = [readFileSync(record), readFileSync(runFile)];
    const app = tools(c).mission_server;
    reply(await app({ action: "start", port: 3451, world, peers: 0, timeoutSec: 1 }), /^\*\*Server online\*\*/, "127.0.0.1:3451");
    const busy = await app({ action: "start", port: 3451, world, peers: 0 });
    expect(busy.isError).toBe(true);
    expect(busy.content[0].text).toBe(`This lane's run is already running (PID ${pc.starts[0]}, profile ${join(MISSION_ROOT, "3451", "server")}, port 3451).\nStop the running instance before starting another.`);
    reply(await app({ action: "join", port: 3452 }), /^\*\*Join refused\*\*/, "No client was started.", true);
    reply(await app({ action: "stop", port: 3452 }), /^\*\*Stop refused\*\*/, "port 3452 belongs to another lane", true);
    reply(await app({ action: "join", port: 3451, joinTimeoutSec: 1 }), /^\*\*Peer 1 joined\*\*/, "players connected 1");
    reply(await app({ action: "stop", port: 3451 }), /^\*\*Stopped 2 of 2/, `PID ${pc.starts[0]}: ended`);
    reply(await app({ action: "start", port: 3453, world, peers: 0, timeoutSec: 1 }), /^\*\*Server online\*\*/, "127.0.0.1:3453");
    reply(await app({ action: "stop" }), /^\*\*Stopped 1 of 1/, "Left alone on another lane: 3452 (PID 306).");
    expect(pc.starts).toHaveLength(3);
    expect(pc.signals).toEqual([pc.starts[1], pc.starts[0], pc.starts[2]]);
    expect([readFileSync(record), readFileSync(runFile)]).toEqual(bytes);
    expect(readdirSync(foreign).sort()).toEqual(["run.json", "server"]);
  });

  it.each(["same", "reuse", "unknown", "gone"] as const)("failed peer launch leaves the %s peer and its record alone", async (kind) => {
    pc.peerFault = kind;
    const port = 3461 + ["same", "reuse", "unknown", "gone"].indexOf(kind);
    const r = await tools(config(dir)).mission_server({ action: "start", port, world, peers: 2, timeoutSec: 1, joinTimeoutSec: 1 });
    reply(r, /^\*\*Server online\*\*/m, "fixture refused second peer", true);
    const pid = pc.starts[1];
    expect(r.content[0].text).toContain(kind === "same" ? `Left running: peer 1 PID ${pid}` : kind === "gone" ? "Left running: none" : `Not confirmed: PID ${pid}`);
    expect(readInstance(join(MISSION_ROOT, String(port), "peer1", INSTANCE_FILE))?.pid).toBe(pid);
    expect(pc.live.has(pid)).toBe(kind !== "gone");
    expect(pc.signals).toEqual([]);
  });

  it.each([false, true])("join timeout or duplicate drop ends no lane peer (drop=%s)", async (drop) => {
    pc.drop = drop;
    const port = drop ? 3481 : 3482;
    const result = await tools(config(dir)).mission_server({ action: "start", port, world, peers: 2, timeoutSec: 1, joinTimeoutSec: 1 });
    const [, first, second] = pc.starts;
    reply(result, /^\*\*Server online\*\*/m, drop ? `Left running: peer 2 PID ${second}` : `Left running: peer 1 PID ${first}, peer 2 PID ${second}`, !drop);
    for (const [i, pid] of [first, second].entries()) {
      expect(pc.live.has(pid)).toBe(true);
      expect(readInstance(join(MISSION_ROOT, String(port), `peer${i + 1}`, INSTANCE_FILE))?.pid).toBe(pid);
    }
    expect(pc.signals).toEqual([]);
  });

  it.each(["W1", undefined])("%s still takes the shared lock before its first write", async (lane) => {
    const c = config(dir, { lane });
    pc.busy = true;
    const app = tools(c);
    for (const call of [
      app.game({ action: "launch" }), app.server({ action: "start" }),
      app.mission_server({ action: "start", port: 3471, world, peers: 0 }),
    ]) reply(await call, /^Game start lock is busy/, "Nothing was written or started.", true);
    expect(pc.mutex).toBe(3);
    expect(pc.starts).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(join(MISSION_ROOT, "3471"))).toBe(false);
  });
});

describe("exact process image paths", () => {
  const read = (rows: object[]) => (names: readonly string[]) => gameImageRows(names, async (script) => {
    expect(script).toContain("[Console]::OutputEncoding=[Text.Encoding]::UTF8");
    expect(script).toContain("Win32_Process");
    expect(script).toContain("ExecutablePath");
    return JSON.stringify(rows);
  });
  const row = (exe: string, ppid?: number) => ({ ProcessId: 22, ParentProcessId: ppid, ExecutablePath: exe, CommandLine: `"${exe}"`, Created: 12345 });

  it("withholds a Workbench alias, a missing W1 fallback and a malformed crash parent", async () => {
    const alias = join(dir, "LaneOther.exe");
    linkSync(client, alias);
    const c = config(dir, { workbenchLaneExes: [alias] });
    expect(await gameRows(c, "client", read([row(client)]))).toEqual({ rows: [], unknown: [] });
    expect(await gameRows({ ...c, lane: "W1", workbenchPath: dir }, "client", read([row(client)]))).toEqual({ rows: [], unknown: [] });
    const crash = join(dir, "CrashReporter.exe");
    writeFileSync(crash, "");
    expect(await gameRows(c, "crash", read([row(crash, NaN)]))).toEqual({ rows: [], unknown: [] });
  });

  it("keeps fullwidth letters and curly quotes, never folds a fullwidth executable look-alike into ASCII", async () => {
    const unicode = join(dir, "Ｆｕｌｌ\u2019width", basename(client));
    mkdirSync(dirname(unicode));
    writeFileSync(unicode, "");
    expect((await gameRows(config(dir), "client", read([row(unicode)]))).rows[0]?.exe).toBe(unicode);
    const lookalike = join(dir, "\uFF21rmaReforgerSteam.exe");
    writeFileSync(lookalike, "");
    expect(await gameRows(config(dir), "client", read([row(lookalike)]))).toEqual({ rows: [], unknown: [] });
  });
});
