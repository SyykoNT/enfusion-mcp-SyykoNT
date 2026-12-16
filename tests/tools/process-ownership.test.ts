import { afterAll, afterEach, describe, it, expect, vi, beforeEach, onTestFinished, type MockInstance } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProcInfo } from "../../src/utils/process.js";

const home = await vi.hoisted(async () => {
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-own-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const procs = vi.hoisted(() => ({
  servers: [] as ProcInfo[], clients: [] as ProcInfo[], rows: [] as ProcInfo[], alive: new Set<number>(), ignorePolite: false, cimFails: false, running: [] as number[],
  held: new Map<number, number | undefined>(), signals: [] as [number, number, boolean][], ended: [] as number[],
  onSignal: undefined as undefined | ((pid: number) => void), sendFails: false as boolean | "polite", onSleep: undefined as undefined | (() => void),
}));
vi.mock("../../src/utils/generic-proc.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/generic-proc.js")>()),
  takeGameStart: (await import("../helpers/game-start.js")).fakeStart,
  gameCollision: async () => undefined,
}));

const spawned = vi.hoisted(() => ({ exe: undefined as string | undefined }));
vi.mock("../../src/utils/logwatch.js", async (orig) => (await import("../helpers/addons-loaded.js")).addonsLoaded(orig));
vi.mock("../../src/utils/process.js", async (orig) => {
  const mocks = {
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  serverProcesses: () => procs.servers,
  clientProcesses: () => procs.clients,
  processInfo: (pid: number) => {
    const p = procs.cimFails ? undefined : [...procs.servers, ...procs.clients, ...procs.rows].find((c) => c.pid === pid);
    return p && spawned.exe ? { ...p, cmd: p.cmd.replace(/^\S+/, `"${spawned.exe}"`) } : p;
  },
  isAlive: (pid: number) => procs.alive.has(pid),
  findPids: () => procs.running,
  spawnDetached: vi.fn((exe: string, _a?: string[], _c?: string, _l?: string, id?: { created?: number }) => {
    spawned.exe = exe;
    const read = [...procs.servers, ...procs.clients].find((c) => c.pid === 424242)?.created;
    if (id && read !== undefined) id.created = read;
    procs.held.set(424242, id?.created);
    return 424242;
  }),
  isHeld: (pid: number, created?: number) => procs.held.has(pid) && (created === undefined || procs.held.get(pid) === created),
  signalHeld: (pid: number, created: number, force: boolean) => {
    if (procs.held.get(pid) === undefined || procs.held.get(pid) !== created) return false;
    procs.signals.push([pid, created, force]);
    if (procs.sendFails === true || (procs.sendFails === "polite" && !force)) return false;
    if (force || !procs.ignorePolite) (procs.held.delete(pid), procs.alive.delete(pid));
    procs.onSignal?.(pid);
    return true;
  },
  killPids: vi.fn((pids: number[], force?: boolean) => {
    if (force || !procs.ignorePolite) pids.forEach((p) => procs.alive.delete(p));
  }),
  sleep: async () => procs.onSleep?.(),
  };
  return mocks;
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
  return { ...actual, existsSync: track(actual.existsSync),
    readdirSync: track(actual.readdirSync), readFileSync: track(actual.readFileSync) };
});

const games = vi.hoisted(() => ({ dir: "" }));
vi.mock("../../src/utils/game-paths.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/game-paths.js")>()), myGamesDir: () => games.dir }));

const { killPids, spawnDetached } = await import("../../src/utils/process.js");
const instances = await import("../../src/utils/instances.js");
const { INSTANCE_FILE, OWNER, pidInstanceFile, writeInstance } = instances;
const PROC_WATCH_DIR = join(home, ".enfusion-mcp", "watch", "proc");
const { MISSION_ROOT } = await import("../../src/tools/mission-server.js");
const { registerServer } = await import("../../src/tools/server.js");
const { registerGame } = await import("../../src/tools/game.js");
const { loadConfig } = await import("../../src/config.js");

type Result = { content: { text: string }[]; isError?: boolean };
function tool(register: (s: McpServer, c: ReturnType<typeof loadConfig>) => void, config: ReturnType<typeof loadConfig>) {
  let handler!: (a: Record<string, unknown>) => Promise<Result>;
  register({ registerTool: (_n: string, _d: unknown, h: typeof handler) => { handler = h; } } as unknown as McpServer, config);
  return handler;
}

const now = Date.now();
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
const own = { ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: now, created: now, name: "default", exe: "x.exe" };
const nothingEnded = () => {
  expect(killPids).not.toHaveBeenCalled();
  expect(procs.signals).toEqual([]);
  expect(procs.ended).toEqual([]);
};

beforeEach(() => {
  vi.mocked(killPids).mockClear();
  procs.alive = new Set();
  procs.ignorePolite = false;
  procs.cimFails = false;
  procs.rows = [];
  procs.running = [];
  procs.held.clear();
  spawned.exe = undefined;
  procs.signals = [];
  procs.ended = [];
  procs.onSignal = undefined;
  procs.sendFails = false;
  procs.onSleep = undefined;
  vi.mocked(spawnDetached).mockClear();
});
afterEach(() => rmSync(PROC_WATCH_DIR, { recursive: true, force: true }));

describe("server stop", () => {
  const hold = (pid: number) => procs.held.set(pid, now);
  const cfg = () => ({ ...loadConfig(), serverProfilePath: mkdtempSync(join(tmpdir(), "emcp-srv-")) });
  const own1 = (config: ReturnType<typeof cfg>) => {
    const file = join(config.serverProfilePath, INSTANCE_FILE);
    writeInstance(file, { kind: "server", pid: 100, ...own });
    procs.servers = [
      { pid: 100, ppid: 1, cmd: `ArmaReforgerServerDiag.exe -profile "${config.serverProfilePath}"`, created: now },
      { pid: 200, ppid: 1, cmd: "ArmaReforgerServerDiag.exe -profile C:\\other-session", created: now },
      { pid: 9100, ppid: 100, cmd: "planted-child.exe", created: now },
    ];
    procs.alive = new Set([100, 200, 9100]);
    hold(100);
    return file;
  };

  it("I1: stops only the server this MCP started: a close request through its handle, no taskkill, no tree end, the record kept byte for byte, a planted child left running", async () => {
    const config = cfg();
    const file = own1(config);
    const before = readFileSync(file);
    const result = await tool(registerServer, config)({ action: "stop", graceSec: 0 });
    expect(result.isError).toBeUndefined();
    expect(procs.signals).toEqual([[100, now, false]]);
    expect(killPids).not.toHaveBeenCalled();
    expect(procs.ended).toEqual([]);
    expect(result.content[0].text).toContain("**Stopped 1 of 1 server(s)**");
    expect(result.content[0].text).toMatch(/\| default \| 100 \| own \| closed on request \|/);
    expect(result.content[0].text).toContain("Not touched: 2 server(s)");
    expect([200, 9100].every((p) => procs.alive.has(p))).toBe(true);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("I1: force ends its own server once through the handle, forced", async () => {
    const config = cfg();
    own1(config);
    const result = await tool(registerServer, config)({ action: "stop", force: true, graceSec: 10 });
    expect(procs.signals).toEqual([[100, now, true]]);
    expect(result.content[0].text).toMatch(/\| default \| 100 \| own \| forced \(force=true\) \|/);
    expect(killPids).not.toHaveBeenCalled();
  });

  it("force-ends its own server through the handle after the grace time when the close request is ignored", async () => {
    const config = cfg();
    own1(config);
    procs.ignorePolite = true;
    const result = await tool(registerServer, config)({ action: "stop", graceSec: 0 });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("forced after 0 s grace");
    expect(procs.signals).toEqual([[100, now, false], [100, now, true]]);
    expect(killPids).not.toHaveBeenCalled();
  });

  it("T7: the forced end after the grace time is preceded by a read of the record: one rewritten by another launch during the grace time gets no forced end", async () => {
    const config = cfg();
    const file = own1(config);
    procs.ignorePolite = true;
    procs.onSignal = () => writeInstance(file, { kind: "server", pid: 100, ...own, created: now + 1 });
    const result = await tool(registerServer, config)({ action: "stop", graceSec: 0 });
    expect(procs.signals).toEqual([[100, now, false]]);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/\| default \| 100 \| own \| still running \|/);
    expect(result.content[0].text).toContain("**Stopped 0 of 1 server(s)**");
    expect(JSON.parse(readFileSync(file, "utf-8")).created).toBe(now + 1);
    expect(procs.alive.has(100)).toBe(true);
  });

  it("an own server needs no process read: the handle is the identity, so a failing read does not stop the stop and the record stays", async () => {
    const config = cfg();
    const file = own1(config);
    procs.ignorePolite = true;
    procs.cimFails = true;
    const result = await tool(registerServer, config)({ action: "stop", graceSec: 0 });
    expect(result.content[0].text).toContain("forced after 0 s grace");
    expect(existsSync(file)).toBe(true);
  });

  describe("T7: a handle signal that is not sent (a detached server has no window, so the close request fails)", () => {
    const stuck = () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      procs.onSleep = () => vi.advanceTimersByTime(500);
      onTestFinished(() => void vi.useRealTimers());
    };
    const goneAtFirstPoll = () => { procs.onSleep = () => (procs.held.delete(100), procs.alive.delete(100)); };
    const run = async (args: Record<string, unknown>) => {
      const config = cfg();
      own1(config);
      return tool(registerServer, config)({ action: "stop", ...args });
    };

    it("close request not sent, the server still there after the grace time: the forced end follows through the handle, counted 'forced after N s grace'", async () => {
      procs.sendFails = "polite";
      const r = await run({ graceSec: 0 });
      expect(procs.signals).toEqual([[100, now, false], [100, now, true]]);
      expect(r.isError).toBeUndefined();
      expect(r.content[0].text).toContain("**Stopped 1 of 1 server(s)**");
      expect(r.content[0].text).toMatch(/\| default \| 100 \| own \| forced after 0 s grace \|/);
      expect(procs.alive.has(100)).toBe(false);
      expect(killPids).not.toHaveBeenCalled();
    });

    const exitsAfterTheLastPoll = () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const clock = Date.now;
      let sleeps = 0;
      let armed = false;
      procs.onSleep = () => {
        vi.advanceTimersByTime(500);
        armed = ++sleeps === 2;
      };
      Date.now = () => {
        if (armed) {
          armed = false;
          procs.held.delete(100);
          procs.alive.delete(100);
        }
        return clock();
      };
      onTestFinished(() => void ((Date.now = clock), vi.useRealTimers()));
    };

    it("close request sent, the server exits after the last grace-time poll and before the forced end: closed on request, counted stopped, no forced end", async () => {
      procs.ignorePolite = true;
      exitsAfterTheLastPoll();
      const r = await run({ graceSec: 1 });
      expect(procs.signals).toEqual([[100, now, false]]);
      expect(r.isError).toBeUndefined();
      expect(r.content[0].text).toContain("**Stopped 1 of 1 server(s)**");
      expect(r.content[0].text).toMatch(/\| default \| 100 \| own \| closed on request \|/);
    });

    it("close request not sent, the server exits after the last grace-time poll and before the forced end: exited, had already exited, never closed on request", async () => {
      procs.sendFails = "polite";
      exitsAfterTheLastPoll();
      const r = await run({ graceSec: 1 });
      expect(procs.signals).toEqual([[100, now, false]]);
      expect(r.isError).toBeUndefined();
      expect(r.content[0].text).toContain("**Stopped 0 of 1 server(s), 1 had already exited**");
      expect(r.content[0].text).toMatch(/\| default \| 100 \| own \| exited \|/);
      expect(r.content[0].text).not.toContain("closed on request");
    });

    it("close request not sent and the forced end not sent either, the server still there: still running, an error, nothing counted as stopped", async () => {
      procs.sendFails = true;
      stuck();
      const r = await run({ graceSec: 0 });
      expect(procs.signals).toEqual([[100, now, false], [100, now, true]]);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("**Stopped 0 of 1 server(s)**");
      expect(r.content[0].text).toMatch(/\| default \| 100 \| own \| still running \|/);
    });

    it("close request not sent, the server gone by the end of the grace time: had already exited, never closed on request", async () => {
      procs.sendFails = true;
      goneAtFirstPoll();
      const r = await run({ graceSec: 1 });
      expect(procs.signals).toEqual([[100, now, false]]);
      expect(r.isError).toBeUndefined();
      expect(r.content[0].text).toContain("**Stopped 0 of 1 server(s), 1 had already exited**");
      expect(r.content[0].text).toMatch(/\| default \| 100 \| own \| exited \|/);
      expect(r.content[0].text).not.toContain("closed on request");
    });

    it("close request not sent, the forced end not sent, the server gone by the end of its wait: had already exited", async () => {
      procs.sendFails = true;
      goneAtFirstPoll();
      const r = await run({ graceSec: 0 });
      expect(procs.signals).toEqual([[100, now, false], [100, now, true]]);
      expect(r.isError).toBeUndefined();
      expect(r.content[0].text).toContain("**Stopped 0 of 1 server(s), 1 had already exited**");
      expect(r.content[0].text).toMatch(/\| default \| 100 \| own \| exited \|/);
    });

    it("force=true, the forced end not sent, the server still there: still running, an error", async () => {
      procs.sendFails = true;
      stuck();
      const r = await run({ force: true, graceSec: 10 });
      expect(procs.signals).toEqual([[100, now, true]]);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("**Stopped 0 of 1 server(s)**");
      expect(r.content[0].text).toMatch(/\| default \| 100 \| own \| still running \|/);
    });

    it("force=true, the forced end not sent, the server gone by the end of the wait: had already exited, never 'forced (force=true)'", async () => {
      procs.sendFails = true;
      goneAtFirstPoll();
      const r = await run({ force: true, graceSec: 10 });
      expect(procs.signals).toEqual([[100, now, true]]);
      expect(r.isError).toBeUndefined();
      expect(r.content[0].text).toContain("**Stopped 0 of 1 server(s), 1 had already exited**");
      expect(r.content[0].text).toMatch(/\| default \| 100 \| own \| exited \|/);
      expect(r.content[0].text).not.toContain("forced (force=true)");
    });
  });

  it("with only foreign servers running, ends nothing even with force", async () => {
    const config = cfg();
    procs.servers = [{ pid: 200, ppid: 1, cmd: "ArmaReforgerServerDiag.exe -profile C:\\other-session", created: now }];
    procs.alive = new Set([200]);
    const result = await tool(registerServer, config)({ action: "stop", force: true, graceSec: 10 });
    expect(result.content[0].text).toContain("No server started by this MCP is running");
    nothingEnded();
  });
});

describe("game stop", () => {
  const hold = (pid: number) => procs.held.set(pid, now);
  function clients(...pids: number[]) {
    const config = { ...loadConfig(), clientProfilesRoot: mkdtempSync(join(tmpdir(), "emcp-cli-")) };
    for (const pid of pids) {
      writeInstance(pidInstanceFile(config.clientProfilesRoot, pid), { kind: "client", pid, ...own });
      hold(pid);
    }
    procs.clients = [
      ...pids.map((pid) => ({ pid, ppid: 1, cmd: "ArmaReforgerSteamDiag.exe -client 127.0.0.1", created: now })),
      { pid: 400, ppid: 1, cmd: "ArmaReforgerSteam.exe", created: now },
      { pid: 9000 + pids[0], ppid: pids[0], cmd: "planted-child.exe", created: now },
    ];
    procs.alive = new Set([...pids, 400, 9000 + pids[0]]);
    return config;
  }
  const file = (config: { clientProfilesRoot: string }, pid: number) => pidInstanceFile(config.clientProfilesRoot, pid);

  it("I1, I13: force ends the MCP's client through its handle, leaves the user's own game, a planted child and the record alone, and sends no tree end", async () => {
    const config = clients(300);
    const before = readFileSync(file(config, 300));
    const result = await tool(registerGame, config)({ action: "stop", force: true });
    expect(result.isError).toBeUndefined();
    expect(procs.signals).toEqual([[300, now, true]]);
    expect(killPids).not.toHaveBeenCalled();
    expect(procs.ended).toEqual([]);
    expect(procs.alive.has(400)).toBe(true);
    expect(procs.alive.has(9300)).toBe(true);
    expect(result.content[0].text).toContain("**Game closed** (pid 300).");
    expect(result.content[0].text).toContain("Not touched: 2 game client(s)");
    expect(readFileSync(file(config, 300)).equals(before)).toBe(true);
  });

  it("I1: without force it sends one close request through the handle", async () => {
    const config = clients(300);
    const result = await tool(registerGame, config)({ action: "stop" });
    expect(procs.signals).toEqual([[300, now, false]]);
    expect(result.content[0].text).toContain("**Game closed** (pid 300).");
    expect(existsSync(file(config, 300))).toBe(true);
  });

  it("a client that ignores the close request is still running after the wait: the reply says retry with force=true and is an error", async () => {
    const config = clients(300);
    procs.ignorePolite = true;
    const result = await tool(registerGame, config)({ action: "stop" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.startsWith("Game client still running (pid 300): retry with force=true.")).toBe(true);
    expect(result.content[0].text).not.toContain("Game closed");
  });

  it("I8, I2: two clients, the second exits (its PID is free) after the first's signal: the first is closed, the second gets nothing and is counted as had already exited", async () => {
    const config = clients(300, 301);
    procs.onSignal = (pid) => { if (pid === 300) (procs.held.delete(301), procs.alive.delete(301)); };
    const result = await tool(registerGame, config)({ action: "stop", force: true });
    expect(procs.signals).toEqual([[300, now, true]]);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("**Game closed** (pid 300).\nHad already exited: pid 301.");
    expect(killPids).not.toHaveBeenCalled();
  });

  it("I8, I3: as above, and another process holds the second PID now: no signal reaches it", async () => {
    const config = clients(300, 301);
    procs.onSignal = (pid) => {
      if (pid === 300) {
        procs.held.delete(301);
        procs.clients = procs.clients.map((c) => (c.pid === 301 ? { ...c, created: now + 5000 } : c));
      }
    };
    const result = await tool(registerGame, config)({ action: "stop", force: true });
    expect(procs.signals).toEqual([[300, now, true]]);
    expect(procs.alive.has(301)).toBe(true);
    expect(result.content[0].text).toContain("Had already exited: pid 301.");
    expect(result.isError).toBeUndefined();
  });

  it("I18: a signal that is not sent is never counted as closed: it reads still running when the child is still there after the wait, and had already exited when it is gone by then", async () => {
    const config = clients(300);
    procs.sendFails = true;
    const running = await tool(registerGame, config)({ action: "stop", force: true });
    expect(running.isError).toBe(true);
    expect(running.content[0].text.startsWith("Game client still running (pid 300)")).toBe(true);
    expect(running.content[0].text).not.toContain("Game closed");
    procs.onSleep = () => procs.held.delete(300);
    const exited = await tool(registerGame, config)({ action: "stop", force: true });
    expect(exited.isError).toBeUndefined();
    expect(exited.content[0].text).toContain("No game client was stopped.\nHad already exited: pid 300.");
    expect(exited.content[0].text).not.toContain("Game closed");
  });

  it("I7: a record rewritten by another launch between the scan and the signal gets no signal and is named; the record stays as written", async () => {
    const config = clients(300, 301);
    procs.onSignal = (pid) => { if (pid === 300) writeInstance(file(config, 301), { kind: "client", pid: 301, ...own, created: now + 1 }); };
    const result = await tool(registerGame, config)({ action: "stop", force: true });
    expect(procs.signals).toEqual([[300, now, true]]);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("**Game closed** (pid 300).\nNot stopped (launch record changed): pid 301.");
    expect(JSON.parse(readFileSync(file(config, 301), "utf-8")).created).toBe(now + 1);
  });
});


describe("game status script error report", () => {
  const stamp = (ms: number) => {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, "0");
    return `logs_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
  };
  const status = async (vme: boolean, legacy = false) => {
    const gamesDir = mkdtempSync(join(tmpdir(), "emcp-games-"));
    games.dir = gamesDir;
    const logs = join(gamesDir, "ArmaReforger", "logs");
    const put = (ms: number, log: string, crash?: string) => {
      mkdirSync(join(logs, stamp(ms)), { recursive: true });
      writeFileSync(join(logs, stamp(ms), "console.log"), log);
      if (crash) writeFileSync(join(logs, stamp(ms), "crash.log"), crash);
    };
    put(now - 3600_000, VME_LOG, "OLD-CLIENT-CRASH\n");
    put(now + 2000, vme ? VME_LOG : "12:00:00.000 DEFAULT      : ok\r\n", vme ? CRASH_LOG : undefined);
    put(now + 60_000, VME_LOG, "LATER-CLIENT-CRASH\n");
    const config = { ...loadConfig(), clientProfilesRoot: mkdtempSync(join(tmpdir(), "emcp-cli-")) };
    writeInstance(pidInstanceFile(config.clientProfilesRoot, 300), { kind: "client", pid: 300, ...own });
    procs.clients = [{ pid: 300, ppid: 1, cmd: "ArmaReforgerSteamDiag.exe -client 127.0.0.1", created: now }];
    const request = () => tool(registerGame, config)({ action: "status" });
    if (!legacy) return (await request()).content[0].text;
    putState(pidInstanceFile(config.clientProfilesRoot, 300), { pid: 300 });
    const paths: string[] = [];
    fsReads.paths = paths;
    try {
      const r = await request();
      expect(paths).toContain(logs);
      expect(paths).toContain(join(logs, stamp(now + 2000), "crash.log"));
      expect(paths.filter((path) => path.startsWith(PROC_WATCH_DIR))).toEqual([]);
      return r.content[0].text;
    } finally {
      fsReads.paths = undefined;
    }
  };

  it("prints the report of the log folder named within 10 s after the client's start, not an older or later client's", async () => {
    const t = await status(true);
    expectReport(t);
    expect(t).toContain("**Client pid 300**");
    expect(t).not.toContain("OLD-CLIENT-CRASH");
    expect(t).not.toContain("LATER-CLIENT-CRASH");
  });

  it("prints nothing new for a clean client log", async () => {
    expectClean(await status(false));
  });

  it("reports the client log without reading or attributing old watcher output", async () => {
    const text = await status(true, true);
    expectReport(text);
    expect(text).not.toMatch(/^- Process watcher|ended after a VM exception/m);
  });
});


let stateSeq = 0;
function putState(instance: string, over: Record<string, unknown> = {}) {
  const s = {
    pid: 31820, kind: "client", instance, ownerPid: 99999, watcherPid: 4242, state: "ended_vme", since: Date.now(), samples: 3, updated: Date.now(),
    dialog: { title: "Virtual machine exception", text: "NULL pointer to instance" }, saved: "C:\\crash\\client_x", ...over,
  };
  mkdirSync(PROC_WATCH_DIR, { recursive: true });
  writeFileSync(join(PROC_WATCH_DIR, `${s.pid}_${stateSeq++}.json`), JSON.stringify(s));
}
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

describe("game launch: publication", () => {
  function rig(name: string) {
    const base = mkdtempSync(join(tmpdir(), `emcp-gw-${name}-`));
    games.dir = join(base, "mygames");
    const config = { ...loadConfig(), gamePath: join(base, "game"), clientProfilesRoot: join(base, "clients"), packedPath: join(base, "packed") };
    mkdirSync(config.gamePath, { recursive: true });
    mkdirSync(join(config.gamePath, "addons", "data"), { recursive: true });
    writeFileSync(join(config.gamePath, "addons", "data", "ArmaReforger.gproj"), 'GameProject {\n ID "ArmaReforger"\n GUID "58D0FB3206B6F859"\n}\n');
    writeFileSync(join(config.gamePath, "ArmaReforgerSteam.exe"), "");
    writeFileSync(join(config.gamePath, "ArmaReforgerSteamDiag.exe"), "");
    const handler = tool(registerGame, config);
    const launch = (args: Record<string, unknown>) => (rmSync(join(config.clientProfilesRoot, "game"), { recursive: true, force: true }), handler(args));
    return { config, base, launch, handler };
  }

  it("a {GUID}path .conf mission header goes as -server with -noThrow; a .ent world still goes as -world", async () => {
    const { launch } = rig("hdr");
    const argv = () => vi.mocked(spawnDetached).mock.calls.at(-1)![1] as string[];
    const header = "{0123456789ABCDEF}Missions/Test.conf";
    expect((await launch({ action: "launch", lines: 80, world: header })).isError).toBeUndefined();
    expect(flag(argv(), "-server")).toBe(header);
    expect(argv()).toContain("-noThrow");
    expect(argv()).not.toContain("-world");
    expect((await launch({ action: "launch", lines: 80, world: "worlds/MP/MPTest.ent" })).isError).toBeUndefined();
    expect(flag(argv(), "-world")).toBe("worlds/MP/MPTest.ent");
    expect(argv()).toContain("-noThrow");
    expect(argv()).not.toContain("-server");
  });

  it("refuses a path-only mission header, or one with .., before anything is spawned, and says why", async () => {
    const { launch } = rig("hdr2");
    for (const world of ["Missions/Test.conf", "{0123456789ABCDEF}Missions/../Test.conf"]) {
      const r = await launch({ action: "launch", lines: 80, world });
      expect(r.isError, world).toBe(true);
      expect(r.content[0].text).toContain("path-only resource name crashes or is ignored");
    }
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it("refuses a .ent world that leads out of the resource tree (with or without a {GUID}), spawns nothing, and still takes a plain one", async () => {
    const { launch } = rig("ent");
    const guid = "{0123456789ABCDEF}";
    for (const world of [`${guid}../x.ent`, `${guid}/x.ent`, `${guid}a/../x.ent`, "../x.ent", "a/../x.ent"]) {
      const r = await launch({ action: "launch", lines: 80, world });
      expect(r.isError, world).toBe(true);
      expect(r.content[0].text, world).toContain("world must be a .ent resource path");
    }
    expect(spawnDetached).not.toHaveBeenCalled();
    for (const world of [`${guid}worlds/MP/MPTest.ent`, "worlds/MP/MPTest.ent"]) {
      expect((await launch({ action: "launch", lines: 80, world })).isError, world).toBeUndefined();
    }
  });

  it("spawns nothing for a launch that is refused or fails before the instance file is written", async () => {
    const { config, launch } = rig("b");
    const noExe = tool(registerGame, { ...config, gamePath: join(config.gamePath, "nowhere") });
    const refused: [string, () => Promise<Result>][] = [
      ["extraArgs", () => launch({ action: "launch", lines: 80, extraArgs: ["-profile", "x"] })],
      ["connect", () => launch({ action: "launch", lines: 80, connect: "-createDB" })],
      ["world", () => launch({ action: "launch", lines: 80, world: "../x.ent" })],
      ["addon not packed", () => launch({ action: "launch", lines: 80, addons: ["Missing"] })],
      ["no exe", () => noExe({ action: "launch", lines: 80 })],
    ];
    for (const [why, run] of refused) expect((await run()).isError, why).toBe(true);
    procs.running = [5];
    const busy = await launch({ action: "launch", lines: 80 });
    expect(busy.content[0].text).toContain("already running");
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it("omits the launch receipt when the instance file cannot be written, although the client was spawned: the client is not ended", async () => {
    const { config, handler } = rig("c");
    writeFileSync(config.clientProfilesRoot, "a file where the clients folder goes");
    procs.clients = [{ pid: 424242, ppid: 1, cmd: "ArmaReforgerSteam.exe", created: Date.now() }];
    procs.alive = new Set([424242]);
    const r = await handler({ action: "launch", lines: 80, userProfile: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).not.toContain("Launch recorded:");
    expect(r.content[0].text).toContain("**Game not recorded** (pid 424242): the launch record could not be written");
    expect(r.content[0].text).toContain("The process was not ended (PID 424242). It has no launch record, so it must be ended by hand.");
    expect(spawnDetached).toHaveBeenCalledTimes(1);
    expect(killPids).not.toHaveBeenCalled();
  });

  it.each(["ENOTDIR", "EACCES"])("reports %s during record path inspection after spawn and does not write or signal", async (code) => {
    const { config, base, handler } = rig("inspect");
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    mkdirSync(config.clientProfilesRoot);
    procs.clients = [{ pid: 424242, ppid: 1, cmd: "ArmaReforgerSteam.exe", created: Date.now() }];
    const file = pidInstanceFile(config.clientProfilesRoot, 424242);
    const linkOnPath = instances.linkOnPath;
    const inspect = vi.spyOn(instances, "linkOnPath").mockImplementation((path) => {
      if (path === file) throw Object.assign(new Error(`${code}: lstat '${file}'`), { code });
      return linkOnPath(path);
    });
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      const r = await handler({ action: "launch", lines: 80, userProfile: true });
      expect(spawnDetached).toHaveBeenCalledTimes(1);
      expect(inspect.mock.calls).toEqual([[config.clientProfilesRoot], [file]]);
      expect(readdirSync(config.clientProfilesRoot)).toEqual([]);
      expect(kill).not.toHaveBeenCalled();
      expect(killPids).not.toHaveBeenCalled();
      expect(procs.signals).toEqual([]);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe(`**Game not recorded** (pid 424242): the launch record could not be written (${code}: lstat '${file}'). The process was not ended (PID 424242). It has no launch record, so it must be ended by hand.`);
    } finally {
      kill.mockRestore();
      inspect.mockRestore();
    }
  });

});

describe("stop with adoptOrphans adopts only complete, matching records", () => {
  let kill: MockInstance<typeof process.kill>;
  const ends = (pid: number, signal: unknown) => {
    if (signal !== "SIGKILL") return false;
    procs.ended.push(pid);
    procs.alive.delete(pid);
    procs.onSignal?.(pid);
    return true;
  };
  const ownerGone = () => kill.mockImplementation((pid, signal) => {
    if (ends(pid as number, signal)) return true;
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  });
  const ownerRuns = (created = now - 120_000) => void (procs.rows = [{ pid: 999_999, ppid: 1, cmd: "node.exe", created }]);
  beforeEach(() => { kill = vi.spyOn(process, "kill"); ownerGone(); });
  afterEach(() => kill.mockRestore());
  const sound = (kind: "client" | "server", pid: number): Record<string, unknown> => ({
    kind, name: "default", pid, ownerPid: 999_999, ownerStartedAt: now - 60_000, startedAt: now, created: now, exe: kind === "client" ? "ArmaReforgerSteamDiag.exe" : "ArmaReforgerServerDiag.exe", netApiPort: loadConfig().workbenchPort,
  });
  const cases: [string, (r: Record<string, unknown>) => void][] = [
    ["no kind", (r) => delete r.kind],
    ["the other kind", (r) => (r.kind = r.kind === "client" ? "server" : "client")],
    ["no pid", (r) => delete r.pid],
    ["a string pid", (r) => (r.pid = String(r.pid))],
    ["another pid than the process", (r) => ((r.pid as number) += 1)],
    ["no ownerPid", (r) => delete r.ownerPid],
    ["a string ownerPid", (r) => (r.ownerPid = "999999")],
    ["no ownerStartedAt", (r) => delete r.ownerStartedAt],
    ["a string ownerStartedAt", (r) => (r.ownerStartedAt = "x")],
    ["no startedAt", (r) => delete r.startedAt],
    ["no created (I9)", (r) => delete r.created],
    ["a string created (I9)", (r) => (r.created = String(now))],
    ["created 0 (I9)", (r) => (r.created = 0)],
    ["ownerPid equal to its own pid", (r) => (r.ownerPid = r.pid)],
    ["an owner that started after the process", (r) => (r.ownerStartedAt = now + 60_000)],
  ];

  const ownSound = (kind: "client" | "server", pid: number): Record<string, unknown> => ({ ...sound(kind, pid), ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt });
  const ownCases: [string, (r: Record<string, unknown>) => void][] = [
    ["no kind", (r) => delete r.kind],
    ["the other kind", (r) => (r.kind = r.kind === "client" ? "server" : "client")],
    ["another pid than the process", (r) => ((r.pid as number) += 1)],
    ["no startedAt", (r) => delete r.startedAt],
    ["no created (I9)", (r) => delete r.created],
  ];

  async function stopWith(kind: "client" | "server", record: Record<string, unknown>, created = now, force = false) {
    const pid = kind === "client" ? 300 : 100;
    if (record.ownerPid === OWNER.pid) procs.held.set(pid, now);
    if (kind === "client") {
      const config = { ...loadConfig(), clientProfilesRoot: mkdtempSync(join(tmpdir(), "emcp-cli-")) };
      writeFileSync(pidInstanceFile(config.clientProfilesRoot, pid), JSON.stringify(record));
      procs.clients = [{ pid, ppid: 1, cmd: "ArmaReforgerSteamDiag.exe -client 127.0.0.1", created }];
      procs.alive = new Set([pid]);
      const r = await tool(registerGame, config)({ action: "stop", adoptOrphans: true, force });
      return { text: r.content[0].text, isError: r.isError, alive: procs.alive.has(pid), file: pidInstanceFile(config.clientProfilesRoot, pid) };
    }
    const config = { ...loadConfig(), serverProfilePath: mkdtempSync(join(tmpdir(), "emcp-srv-")) };
    writeFileSync(join(config.serverProfilePath, INSTANCE_FILE), JSON.stringify(record));
    procs.servers = [{ pid, ppid: 1, cmd: `ArmaReforgerServerDiag.exe -profile "${config.serverProfilePath}"`, created }];
    procs.alive = new Set([pid]);
    const r = await tool(registerServer, config)({ action: "stop", adoptOrphans: true, graceSec: 0, force });
    return { text: r.content[0].text, isError: r.isError, alive: procs.alive.has(pid), file: join(config.serverProfilePath, INSTANCE_FILE) };
  }

  for (const kind of ["client", "server"] as const) {
    const pid = kind === "client" ? 300 : 100;

    it.each([false, true])(`${kind}: a sound record of an ended owner is adopted only to be named with its PID: no signal of any kind reaches it (force=%s), the record stays and it is not counted`, async (force) => {
      const r = await stopWith(kind, sound(kind, pid), now, force);
      expect(r.alive).toBe(true);
      nothingEnded();
      expect(kill.mock.calls.filter(([p]) => p === pid)).toEqual([]);
      expect(kill.mock.calls.filter(([p]) => p === 999_999)).toEqual([]);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(kind === "client" ? /^No game client started by this MCP is running\.\nNot ended \(a process of an ended MCP session\): pid 300\. End it by hand\./ : /^No server started by this MCP is running\.\nNot ended \(a process of an ended MCP session\): default \(pid 100\)\. End it by hand\./);
      expect(r.text).not.toMatch(/Game closed|Stopped [1-9]|had already exited|Had already exited|Ended by PID/);
      expect(existsSync(r.file)).toBe(true);
    });

    it(`${kind}: an owner the process list shows as running leaves a sound record alone`, async () => {
      ownerRuns();
      const r = await stopWith(kind, sound(kind, pid));
      expect(r.alive).toBe(true);
      nothingEnded();
      expect(r.text).toContain("not started by this MCP session");
      expect(kill.mock.calls.filter(([p]) => p === 999_999)).toEqual([]);
    });

    it.each(cases)(`${kind}: a record with %s is reported and left alone`, async (_why, mutate) => {
      const record = sound(kind, pid);
      mutate(record);
      const r = await stopWith(kind, record);
      expect(r.alive).toBe(true);
      nothingEnded();
      expect(r.text).toContain(`Not touched: 1 ${kind === "client" ? "game client" : "server"}(s)`);
      expect(r.text).toContain(`pid ${pid}`);
      expect(r.text).toContain("with an incomplete launch record, left alone");
    });

    it.each([["a reused PID (the process started long after the record)", 3_600_000], ["I5: created 5 s after the record's created", 5000], ["I5: created 1 ms after", 1]])(`${kind}: %s is left alone: no end, and not named as an incomplete record`, async (_what, delta) => {
      const r = await stopWith(kind, sound(kind, pid), now + delta);
      expect(r.alive).toBe(true);
      nothingEnded();
      expect(r.text).not.toContain("incomplete launch record");
    });

    it(`${kind}: a sound record of this MCP is still stopped through its handle (positive control)`, async () => {
      const r = await stopWith(kind, ownSound(kind, pid));
      expect(r.alive).toBe(false);
      expect(procs.signals).toEqual([[pid, now, false]]);
      expect(killPids).not.toHaveBeenCalled();
      expect(procs.ended).toEqual([]);
      expect(existsSync(r.file)).toBe(true);
    });

    it.each(ownCases)(`${kind}: a record of this MCP with %s is not stopped and is named as an incomplete launch record, even with adoptOrphans`, async (_why, mutate) => {
      const record = ownSound(kind, pid);
      mutate(record);
      const r = await stopWith(kind, record);
      expect(r.alive).toBe(true);
      nothingEnded();
      expect(r.text).toContain(`Not touched: 1 ${kind === "client" ? "game client" : "server"}(s)`);
      expect(r.text).toContain(`pid ${pid}`);
      expect(r.text).toContain("with an incomplete launch record, left alone");
    });
  }

  it.each(ownCases)("server stop instance=<name> on a record of this MCP with %s says it is an incomplete launch record, and signals nothing", async (_why, mutate) => {
    const record = ownSound("server", 100);
    mutate(record);
    const r = await serverWith(record)({ action: "stop", instance: "default", graceSec: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('Instance "default" has an incomplete launch record, so it is not stopped.');
    nothingEnded();
    expect(procs.alive.has(100)).toBe(true);
  });

  it("status names a record of this MCP that fails the shape rules as stale (incomplete launch record), not as started by this MCP", async () => {
    const bad = ownSound("server", 100);
    delete bad.kind;
    const s = await serverWith(bad)({ action: "status" });
    expect(s.content[0].text).toMatch(/\| default \| 100 \| stale \(incomplete launch record\) \|/);
    expect(s.content[0].text).not.toMatch(/\| this MCP \|/);
  });

  function serverWith(record: Record<string, unknown>, created = now) {
    const config = { ...loadConfig(), serverProfilePath: mkdtempSync(join(tmpdir(), "emcp-srv-")) };
    writeFileSync(join(config.serverProfilePath, INSTANCE_FILE), JSON.stringify(record));
    procs.servers = [{ pid: 100, ppid: 1, cmd: `ArmaReforgerServerDiag.exe -profile "${config.serverProfilePath}"`, created }];
    procs.alive = new Set([100]);
    return tool(registerServer, config);
  }

  it("T4: server stop instance=<name> on an incomplete record says so instead of not found, and ends nothing", async () => {
    const record = sound("server", 100);
    delete record.ownerPid;
    const r = await serverWith(record)({ action: "stop", instance: "default", graceSec: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('Instance "default" has an incomplete launch record, so it is not stopped.');
    expect(r.content[0].text).not.toContain("not found");
    nothingEnded();
    expect(procs.alive.has(100)).toBe(true);
  });

  it("T4: server stop instance=<name> on a sound record of a reused PID still says not found", async () => {
    const r = await serverWith(sound("server", 100), now + 3_600_000)({ action: "stop", instance: "default", graceSec: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('Instance "default" not found.');
  });

  it("T4: status names an incomplete launch record in the instance table, for a server and for a client, and a reused PID stays plain stale", async () => {
    const bad = sound("server", 100);
    delete bad.kind;
    const s = await serverWith(bad)({ action: "status" });
    expect(s.content[0].text).toMatch(/\| default \| 100 \| stale \(incomplete launch record\) \|/);
    const reused = await serverWith(sound("server", 100), now + 3_600_000)({ action: "status" });
    expect(reused.content[0].text).toMatch(/\| default \| 100 \| stale \|/);
    expect(reused.content[0].text).not.toContain("incomplete launch record");

    const config = { ...loadConfig(), clientProfilesRoot: mkdtempSync(join(tmpdir(), "emcp-cli-")) };
    const rec = sound("client", 300);
    delete rec.ownerStartedAt;
    writeFileSync(pidInstanceFile(config.clientProfilesRoot, 300), JSON.stringify(rec));
    procs.clients = [{ pid: 300, ppid: 1, cmd: "ArmaReforgerSteamDiag.exe -client 127.0.0.1", created: now }];
    procs.alive = new Set([300]);
    const c = await tool(registerGame, config)({ action: "status", lines: 80 });
    expect(c.content[0].text).toMatch(/\| default \| 300 \| stale \(incomplete launch record\) \|/);
  });
});

describe("an orphan (a process of an ended MCP session) is never ended by stop", () => {
  let kill: MockInstance<typeof process.kill>;
  let toOrphans: [number, unknown][];
  const ORPHANS = [100, 101, 300, 301];
  beforeEach(() => {
    toOrphans = [];
    kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (ORPHANS.includes(pid as number)) toOrphans.push([pid as number, signal]);
      if (signal === "SIGKILL") {
        procs.ended.push(pid as number);
        procs.alive.delete(pid as number);
        return true;
      }
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
  });
  afterEach(() => kill.mockRestore());
  const noSignal = () => {
    expect(toOrphans).toEqual([]);
    nothingEnded();
  };

  const record = (kind: "client" | "server", pid: number, over: Record<string, unknown> = {}) => ({
    kind, name: `orphan${pid}`, pid, ownerPid: 999_999, ownerStartedAt: now - 60_000, startedAt: now, created: now, netApiPort: loadConfig().workbenchPort,
    exe: kind === "client" ? "ArmaReforgerSteamDiag.exe" : "ArmaReforgerServerDiag.exe", ...over,
  });
  function twoClients() {
    const config = { ...loadConfig(), clientProfilesRoot: mkdtempSync(join(tmpdir(), "emcp-orp-")) };
    for (const pid of [300, 301]) writeFileSync(pidInstanceFile(config.clientProfilesRoot, pid), JSON.stringify(record("client", pid)));
    procs.clients = [300, 301].map((pid) => ({ pid, ppid: 1, cmd: "ArmaReforgerSteamDiag.exe -client 127.0.0.1", created: now }));
    procs.alive = new Set([300, 301]);
    return { config, file: (pid: number) => pidInstanceFile(config.clientProfilesRoot, pid) };
  }
  function twoServers() {
    const config = { ...loadConfig(), serverProfilePath: mkdtempSync(join(tmpdir(), "emcp-orp-")) };
    const dirs = new Map<number, string>();
    for (const pid of [100, 101]) {
      const dir = join(config.serverProfilePath, `s${pid}`);
      mkdirSync(dir);
      dirs.set(pid, dir);
      writeFileSync(join(dir, INSTANCE_FILE), JSON.stringify(record("server", pid, { profileDir: dir, port: 2001 })));
    }
    procs.servers = [100, 101].map((pid) => ({ pid, ppid: 1, cmd: `ArmaReforgerServerDiag.exe -profile "${dirs.get(pid)}"`, created: now }));
    procs.alive = new Set([100, 101]);
    return { config, file: (pid: number) => join(dirs.get(pid)!, INSTANCE_FILE) };
  }
  const NOT_COUNTED = /Game closed|Stopped [1-9]|had already exited|Had already exited|Ended by PID|Stop not confirmed|Could not be ended/;

  it.each([false, true])("game stop, force=%s: two orphan clients are named with their PIDs, no signal of any kind reaches them, both records stay, nothing is counted", async (force) => {
    const { config, file } = twoClients();
    const before = [300, 301].map((p) => readFileSync(file(p)));
    const r = await tool(registerGame, config)({ action: "stop", adoptOrphans: true, force });
    noSignal();
    expect(procs.alive).toEqual(new Set([300, 301]));
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("No game client started by this MCP is running.\nNot ended (a process of an ended MCP session): pid 300, pid 301. End it by hand.");
    expect(r.content[0].text).not.toMatch(NOT_COUNTED);
    expect([300, 301].map((p) => readFileSync(file(p)).equals(before[[300, 301].indexOf(p)]))).toEqual([true, true]);
  });

  it.each([false, true])("server stop, force=%s: two orphan servers are named with their PIDs, no close request, no signal and no kill reach them, both records stay, nothing is counted", async (force) => {
    const { config, file } = twoServers();
    const r = await tool(registerServer, config)({ action: "stop", adoptOrphans: true, force, graceSec: 10 });
    noSignal();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("No server started by this MCP is running.\nNot ended (a process of an ended MCP session): orphan100 (pid 100), orphan101 (pid 101). End it by hand.");
    expect(r.content[0].text).not.toMatch(NOT_COUNTED);
    expect([100, 101].every((p) => existsSync(file(p)) && procs.alive.has(p))).toBe(true);
  });

  it.each([undefined, false, true])("game stop with adoptOrphans=%s: the orphan clients are named with their PIDs, nothing reaches them, both records stay", async (adoptOrphans) => {
    const { config, file } = twoClients();
    const r = await tool(registerGame, config)({ action: "stop", adoptOrphans, force: true });
    noSignal();
    expect(r.content[0].text).toBe("No game client started by this MCP is running.\nNot ended (a process of an ended MCP session): pid 300, pid 301. End it by hand.");
    expect([300, 301].every((p) => existsSync(file(p)) && procs.alive.has(p))).toBe(true);
  });

  it.each([undefined, false, true])("server stop with adoptOrphans=%s: the orphan servers are named with their PIDs, nothing reaches them, both records stay", async (adoptOrphans) => {
    const { config, file } = twoServers();
    const r = await tool(registerServer, config)({ action: "stop", adoptOrphans, force: true, graceSec: 10 });
    noSignal();
    expect(r.content[0].text).toBe("No server started by this MCP is running.\nNot ended (a process of an ended MCP session): orphan100 (pid 100), orphan101 (pid 101). End it by hand.");
    expect([100, 101].every((p) => existsSync(file(p)) && procs.alive.has(p))).toBe(true);
  });

  it.each([
    ["it started later than the record's owner (a reused PID): both read as orphans", now, "Not ended (a process of an ended MCP session): orphan100 (pid 100), orphan101 (pid 101). End it by hand."],
    ["it started before the record's owner: orphan101 reads as another session's, only orphan100 is named", now - 120_000, "Not ended (a process of an ended MCP session): orphan100 (pid 100). End it by hand.\nNot touched: 1 server(s) not started by this MCP session (pid 101)."],
  ])("server stop, owner PID reuse: the record of 101 names the PID of the running orphan server 100 as its owner; %s, and no signal of any kind reaches PID 100", async (_why, created100, expected) => {
    const { config } = twoServers();
    const dir100 = join(config.serverProfilePath, "s100");
    const dir101 = join(config.serverProfilePath, "s101");
    writeFileSync(join(dir100, INSTANCE_FILE), JSON.stringify(record("server", 100, { profileDir: dir100, port: 2001, created: created100 })));
    writeFileSync(join(dir101, INSTANCE_FILE), JSON.stringify(record("server", 101, { profileDir: dir101, port: 2001, ownerPid: 100 })));
    procs.servers = procs.servers.map((s) => (s.pid === 100 ? { ...s, created: created100 } : s));
    for (const force of [false, true]) {
      const r = await tool(registerServer, config)({ action: "stop", adoptOrphans: true, force, graceSec: 10 });
      expect(r.content[0].text).toBe(`No server started by this MCP is running.\n${expected}`);
    }
    expect(kill.mock.calls.filter(([p]) => p === 100)).toEqual([]);
    noSignal();
  });

  it("server stop instance=<name>: a named orphan of this lane is named with its PID and never signalled; without adoptOrphans it is refused and never signalled", async () => {
    const { config } = twoServers();
    const named = await tool(registerServer, config)({ action: "stop", instance: "orphan100", adoptOrphans: true, force: true, graceSec: 10 });
    expect(named.content[0].text).toBe("No server started by this MCP is running.\nNot ended (a process of an ended MCP session): orphan100 (pid 100). End it by hand.\nNot touched: 1 server(s) not started by this MCP session (pid 101).");
    const refused = await tool(registerServer, config)({ action: "stop", instance: "orphan100", graceSec: 10 });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("Stop never ends it; pass adoptOrphans=true to have it named, and end it by hand.");
    noSignal();
  });

  it.each([
    ["the probe of its PID fails (EINVAL)", "EINVAL"],
    ["the probe of its PID is denied (EPERM)", "EPERM"],
  ])("%s: nothing changes, the orphan is named and never signalled", async (_what, code) => {
    const { config } = twoClients();
    kill.mockImplementation((pid, signal) => {
      if (ORPHANS.includes(pid as number)) toOrphans.push([pid as number, signal]);
      throw Object.assign(new Error(`kill ${code}`), { code: pid === 999_999 ? "ESRCH" : code });
    });
    const r = await tool(registerGame, config)({ action: "stop", adoptOrphans: true, force: true });
    expect(toOrphans).toEqual([]);
    nothingEnded();
    expect(r.content[0].text).toContain("Not ended (a process of an ended MCP session): pid 300, pid 301. End it by hand.");
    expect(r.content[0].text).not.toMatch(NOT_COUNTED);
  });

  it("game stop with an own client and an orphan: the own one is ended through its handle and counted, the orphan is named and never signalled", async () => {
    const config = { ...loadConfig(), clientProfilesRoot: mkdtempSync(join(tmpdir(), "emcp-orp-")) };
    writeInstance(pidInstanceFile(config.clientProfilesRoot, 300), { kind: "client", pid: 300, ...own });
    procs.held.set(300, now);
    writeFileSync(pidInstanceFile(config.clientProfilesRoot, 301), JSON.stringify(record("client", 301)));
    procs.clients = [300, 301].map((pid) => ({ pid, ppid: 1, cmd: "ArmaReforgerSteamDiag.exe -client 127.0.0.1", created: now }));
    procs.alive = new Set([300, 301]);
    const r = await tool(registerGame, config)({ action: "stop", adoptOrphans: true, force: true });
    expect(procs.signals).toEqual([[300, now, true]]);
    expect(toOrphans.filter(([p]) => p === 301)).toEqual([]);
    expect(procs.ended).toEqual([]);
    expect(procs.alive.has(301)).toBe(true);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("**Game closed** (pid 300).\nNot ended (a process of an ended MCP session): pid 301. End it by hand.");
  });

  it("server stop with an own server and an orphan: the own one is ended through its handle and counted, the orphan is named and never signalled", async () => {
    const config = { ...loadConfig(), serverProfilePath: mkdtempSync(join(tmpdir(), "emcp-orp-")) };
    const ownDir = join(config.serverProfilePath, "mine");
    const orphanDir = join(config.serverProfilePath, "s101");
    mkdirSync(ownDir);
    mkdirSync(orphanDir);
    writeInstance(join(ownDir, INSTANCE_FILE), { kind: "server", pid: 100, ...own, profileDir: ownDir });
    procs.held.set(100, now);
    writeFileSync(join(orphanDir, INSTANCE_FILE), JSON.stringify(record("server", 101, { profileDir: orphanDir, port: 2001 })));
    procs.servers = [
      { pid: 100, ppid: 1, cmd: `ArmaReforgerServerDiag.exe -profile "${ownDir}"`, created: now },
      { pid: 101, ppid: 1, cmd: `ArmaReforgerServerDiag.exe -profile "${orphanDir}"`, created: now },
    ];
    procs.alive = new Set([100, 101]);
    const r = await tool(registerServer, config)({ action: "stop", adoptOrphans: true, force: true, graceSec: 10 });
    expect(procs.signals).toEqual([[100, now, true]]);
    expect(toOrphans.filter(([p]) => p === 101)).toEqual([]);
    expect(procs.ended).toEqual([]);
    expect(procs.alive.has(101)).toBe(true);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("**Stopped 1 of 1 server(s)**");
    expect(r.content[0].text).toContain("\nNot ended (a process of an ended MCP session): orphan101 (pid 101). End it by hand.");
  });

  it("server stop, I9: a bulk stop and a named stop leave an orphan record without created alone and name it as incomplete; the other orphan is only named; nothing is signalled", async () => {
    const { config } = twoServers();
    const dir = join(config.serverProfilePath, "s100");
    writeFileSync(join(dir, INSTANCE_FILE), JSON.stringify(record("server", 100, { profileDir: dir, port: 2001, created: undefined })));
    const bulk = await tool(registerServer, config)({ action: "stop", adoptOrphans: true, graceSec: 10 });
    expect(bulk.content[0].text).toContain("\nNot ended (a process of an ended MCP session): orphan101 (pid 101). End it by hand.");
    expect(bulk.content[0].text).toContain("with an incomplete launch record, left alone (pid 100)");
    const named = await tool(registerServer, config)({ action: "stop", instance: "orphan100", adoptOrphans: true, graceSec: 10 });
    expect(named.isError).toBe(true);
    expect(named.content[0].text).toContain('Instance "orphan100" has an incomplete launch record, so it is not stopped.');
    noSignal();
  });

  it("I10: a record kept after a stop never makes a later process at its PID anything but stale: no stop, no end, and status lists it as stale, not started by this MCP", async () => {
    const { config } = twoClients();
    await tool(registerGame, config)({ action: "stop", adoptOrphans: true });
    noSignal();
    procs.clients = [{ pid: 300, ppid: 1, cmd: "ArmaReforgerSteamDiag.exe -client 127.0.0.1", created: now + 5000 }];
    procs.alive = new Set([300]);
    const stop = await tool(registerGame, config)({ action: "stop", adoptOrphans: true });
    expect(stop.content[0].text).toContain("No game client started by this MCP is running.");
    expect(stop.content[0].text).not.toContain("Not ended");
    noSignal();
    games.dir = mkdtempSync(join(tmpdir(), "emcp-games-"));
    const status = (await tool(registerGame, config)({ action: "status" })).content[0].text;
    expect(status).toContain("1 client(s) running, 0 started by this MCP");
    expect(status).toMatch(/\| orphan300 \| 300 \| stale \|/);
  });

  it("I5: game status reads a process created 5 s after the record's created as stale, with an own record too", async () => {
    const config = { ...loadConfig(), clientProfilesRoot: mkdtempSync(join(tmpdir(), "emcp-orp-")) };
    games.dir = mkdtempSync(join(tmpdir(), "emcp-games-"));
    writeInstance(pidInstanceFile(config.clientProfilesRoot, 300), { kind: "client", pid: 300, ...own });
    procs.clients = [{ pid: 300, ppid: 1, cmd: "ArmaReforgerSteamDiag.exe -client 127.0.0.1", created: now + 5000 }];
    procs.alive = new Set([300]);
    procs.held.set(300, now);
    const status = (await tool(registerGame, config)({ action: "status" })).content[0].text;
    expect(status).toContain("1 client(s) running, 0 started by this MCP");
    expect(status).toMatch(/\| default \| 300 \| stale \|/);
    const stop = await tool(registerGame, config)({ action: "stop", force: true });
    expect(stop.content[0].text).toContain("No game client started by this MCP is running.");
    nothingEnded();
  });
});
