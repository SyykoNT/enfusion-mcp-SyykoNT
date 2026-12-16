import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { ProcInfo } from "../../src/utils/process.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-ps-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const sys = vi.hoisted(() => {
  const s = { servers: [] as ProcInfo[], clients: [] as ProcInfo[], alive: new Set<number>(), held: new Map<number, number>() };
  return {
    s,
    spies: {
      serverProcesses: vi.fn(() => s.servers),
      clientProcesses: vi.fn(() => s.clients),
      findPids: vi.fn(() => [] as number[]),
      processInfo: vi.fn((pid: number) => [...s.servers, ...s.clients].find((p) => p.pid === pid)),
      killPids: vi.fn((pids: number[]) => pids.forEach((p) => s.alive.delete(p))),
      signalHeld: vi.fn((pid: number, created: number) => {
        if (s.held.get(pid) !== created) return false;
        s.held.delete(pid);
        s.alive.delete(pid);
        return true;
      }),
    },
    records: {} as Record<"scan" | "planStop" | "readInstance", ReturnType<typeof vi.fn>>,
  };
});
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  ...sys.spies,
  isAlive: (pid: number) => sys.s.alive.has(pid),
  isHeld: (pid: number, created?: number) => sys.s.held.has(pid) && (created === undefined || sys.s.held.get(pid) === created),
  sleep: () => Promise.resolve(),
}));
vi.mock("../../src/utils/instances.js", async (orig) => {
  const real = await orig<typeof import("../../src/utils/instances.js")>();
  Object.assign(sys.records, { scan: vi.fn(real.scan), planStop: vi.fn(real.planStop), readInstance: vi.fn(real.readInstance) });
  return { ...real, ...sys.records };
});

const { INSTANCE_FILE, OWNER, pidInstanceFile } = await import("../../src/utils/instances.js");
const { writeRecord: writeInstance } = await import("../helpers/write-record.js");
const { registerGame } = await import("../../src/tools/game.js");
const { registerServer } = await import("../../src/tools/server.js");
const { registerMissionServer, MISSION_ROOT } = await import("../../src/tools/mission-server.js");

const spies = () => ({ ...sys.spies, ...sys.records });
beforeEach(() => Object.values(spies()).forEach((f) => f.mockClear()));

type Result = { content: { text: string }[]; isError?: boolean };
type Handler = (a: Record<string, unknown>) => Promise<Result>;
const handler = (register: (s: McpServer, c: Config) => void, config: Config): Handler => {
  let h!: Handler;
  register({ registerTool: (_n: string, _d: unknown, fn: Handler) => { h = fn; } } as unknown as McpServer, config);
  return h;
};

function rig(kind: "client" | "server" | "mission") {
  const root = mkdtempSync(join(tmpdir(), "emcp-ps-"));
  const config = { clientProfilesRoot: join(root, "clients"), serverProfilePath: join(root, "server"), serverPath: root, gamePath: root } as Config;
  const dir = join(MISSION_ROOT, "2521", "server");
  const file = kind === "client" ? pidInstanceFile(config.clientProfilesRoot, 100)
    : join(kind === "server" ? config.serverProfilePath : dir, INSTANCE_FILE);
  const profileDir = kind === "client" ? undefined : kind === "server" ? config.serverProfilePath : dir;
  mkdirSync(join(file, ".."), { recursive: true });
  const startedAt = OWNER.startedAt + 1;
  writeInstance(file, { kind: kind === "client" ? "client" : "server", name: "default", pid: 100, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt, created: startedAt, exe: "x.exe", profileDir });
  const proc = { pid: 100, ppid: 1, cmd: profileDir ? `x.exe -profile "${profileDir}"` : "x.exe", created: startedAt };
  sys.s.servers = kind === "client" ? [] : [proc];
  sys.s.clients = kind === "client" ? [proc] : [];
  sys.s.alive = new Set([100]);
  sys.s.held = new Map([[100, startedAt]]);
  return { config, file };
}

const TOOLS = [
  ["game", registerGame, "client"],
  ["server", registerServer, "server"],
  ["mission_server", registerMissionServer, "mission"],
] as const;

describe.each(TOOLS)("%s stop", (name, register, kind) => {
  it.each([{}, { instance: "default" }, { adoptOrphans: true }, { instance: "default", adoptOrphans: true, force: true }])(
    "I8 profile mode refuses %j with no process list, record read or kill",
    async (args) => {
      const { config, file } = rig(kind);
      const r = await handler(register, { ...config, profile: "b" })({ action: "stop", graceSec: 0, ...args });
      expect(r).toEqual({
        content: [{ type: "text", text: `**Not stopped.** ${name} stop does not run in profile mode (HTTP profiles); end it by hand.` }],
        isError: true,
      });
      for (const [spy, f] of Object.entries(spies())) expect(f, spy).not.toHaveBeenCalled();
      expect(existsSync(file)).toBe(true);
      expect(sys.s.alive.has(100)).toBe(true);
    }
  );

  it("I12 with profiles off it stops its own instance", async () => {
    const { config, file } = rig(kind);
    const r = await handler(register, config)({ action: "stop", graceSec: 0, force: true });
    expect(r.isError).toBeFalsy();
    expect(sys.spies.signalHeld.mock.calls.map(([pid]) => pid)).toEqual([100]);
    expect(sys.spies.killPids).not.toHaveBeenCalled();
    expect(sys.s.alive.has(100)).toBe(false);
    expect(existsSync(file)).toBe(true);
  });
});
