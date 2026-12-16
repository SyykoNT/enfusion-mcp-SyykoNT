import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-w1-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  delete process.env.ENFUSION_WORKBENCH_LOCK;
  return h;
});

const pc = vi.hoisted(() => ({
  log: [] as unknown[],
  procs: new Map<number, { pid: number; ppid: number; cmd: string; created: number; exe?: string }>(),
  images: new Map<number, string>(),
  alive: new Set<number>(),
  held: new Map<number, number>(),
  nextPid: 5000,
  closeEnds: true,
  pinWorks: true,
  ownership: undefined as Record<string, unknown> | undefined,
  onSpawn: undefined as undefined | ((args: string[]) => void),
}));
vi.mock("../../src/utils/held-files.js", async (orig) => {
  const heldFiles = await (await import("../helpers/held-by-looks.js")).heldByLooks(orig);
  return {
    ...heldFiles,
    removeIn: (async (held, dir, name, sha, expected) => {
      if (expected?.ino !== undefined && dir.endsWith("viewport-staging")) {
        const st = lstatSync(join(dir, name), { bigint: true, throwIfNoEntry: false });
        if (!st) return "missing";
        return String(st.ino) === expected.ino ? held.remove(name) : "changed";
      }
      return heldFiles.removeIn(held, dir, name, sha, expected);
    }) satisfies typeof heldFiles.removeIn,
  };
});
vi.mock("../../src/utils/lane-process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/lane-process.js")>()),
  endExactProcess: (async ({ pid, created, exe }) => {
    const p = pc.procs.get(pid);
    if (!pc.alive.has(pid) || p?.created !== created || p.exe !== exe) return "watcher identity changed";
    pc.log.push(["endExactProcess", pid, created, exe]);
    pc.alive.delete(pid);
  }) satisfies typeof import("../../src/utils/lane-process.js").endExactProcess,
}));
vi.mock("node:child_process", async (orig) => {
  const stub = (name: string) => vi.fn((...a: unknown[]) => {
    pc.log.push([name, String(a[0])]);
    throw new Error(`${name} must not run`);
  });
  return { ...(await orig<typeof import("node:child_process")>()), spawn: stub("spawn"), spawnSync: stub("spawnSync"), exec: stub("exec"), execSync: stub("execSync"), execFile: stub("execFile"), execFileSync: stub("execFileSync") };
});
vi.mock("../../src/utils/logwatch.js", async (orig) => (await import("../helpers/addons-loaded.js")).addonsLoaded(orig));
vi.mock("../../src/utils/process.js", async (orig) => {
  const of = (...images: string[]) => [...pc.images].filter(([pid, image]) => pc.alive.has(pid) && images.includes(image)).map(([pid]) => pid);
  const rows = (...images: string[]) => of(...images).map((pid) => pc.procs.get(pid)!);
  return {
    ...(await orig<typeof import("../../src/utils/process.js")>()),
    findPids: (image: string) => of(image),
    processInfo: (pid: number) => (pc.alive.has(pid) ? pc.procs.get(pid) : undefined),
    processInfoAsync: async (pid: number) => (pc.alive.has(pid) ? pc.procs.get(pid) : undefined),
    launchProcessSnapshot: async () => [...pc.procs.values()].filter(p => pc.alive.has(p.pid)),
    gameImageRows: async (names: readonly string[]) => rows(...names),
    readProcessIdentity: async (pid: number) => {
      if (!pc.alive.has(pid)) return { state: "absent" };
      const row = pc.procs.get(pid);
      return row?.exe ? { state: "present", identity: { pid, created: row.created, exe: row.exe } } : { state: "unknown" };
    },
    netstat: async () => "  TCP    0.0.0.0:5775    0.0.0.0:0    LISTENING    4242\r\n",
    serverProcesses: () => rows("ArmaReforgerServer.exe", "ArmaReforgerServerDiag.exe"),
    clientProcesses: () => rows("ArmaReforgerSteam.exe", "ArmaReforgerSteamDiag.exe"),
    isAlive: (pid: number) => pc.alive.has(pid),
    isHeld: (pid: number, created?: number) => pc.held.has(pid) && (created === undefined || pc.held.get(pid) === created),
    signalHeld: (pid: number, created: number, force: boolean) => {
      if (pc.held.get(pid) !== created) return false;
      pc.log.push(["signalHeld", pid, force]);
      if (force || pc.closeEnds) (pc.held.delete(pid), pc.alive.delete(pid));
      return true;
    },
    killPids: (pids: number[], force?: boolean, tree?: boolean) => {
      pc.log.push(["kill", pids, !!force, !!tree]);
      if (force || pc.closeEnds) for (const pid of pids) pc.alive.delete(pid);
    },
    spawnDetached: (exe: string, args: string[], _cwd?: string, _log?: string, id?: { created?: number }) => {
      const pid = pc.nextPid++;
      const created = Date.now() + 1000;
      pc.log.push(["spawnDetached", exe, args, pid]);
      pc.procs.set(pid, { pid, ppid: 1, cmd: `"${exe}" ${args.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")}`, created });
      pc.images.set(pid, exe.split(/[\\/]/).pop()!);
      pc.alive.add(pid);
      pc.held.set(pid, created);
      if (id) id.created = created;
      pc.onSpawn?.(args);
      return pid;
    },
    limitProcess: (pid: number, mask: number) => (pc.log.push(["limit", pid, mask]), pc.pinWorks),
    sleep: async () => {},
  };
});
vi.mock("../../src/utils/instances.js", async (orig) => {
  const actual = await orig<typeof import("../../src/utils/instances.js")>();
  return { ...actual, workbenchOwnership: async (...a: Parameters<typeof actual.workbenchOwnership>) => pc.ownership ?? actual.workbenchOwnership(...a) };
});
vi.mock("../../src/watchdog/win-helper.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/win-helper.js")>()),
  helper: { windows: async () => ({ wins: [] }), launchWindows: async () => ({ rows: [] }), foreground: async () => ({ hwnd: 0, pid: 0, title: "" }), tree: async () => ({ unavailable: "stub" }), sample: async () => ({ unavailable: "stub" }) },
}));
vi.mock("../../src/utils/battleye.js", () => ({ beBefore: () => undefined, beAfter: (pids: number[]) => ({ ok: true, n: pids.length }), beOff: (n: number) => `BattlEye off (${n})` }));
vi.mock("../../src/watchdog/probe.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/probe.js")>()),
  probeDialogs: async () => [{ pid: 777, dialogs: [{ hwnd: 9, cls: "#32770", text: "Script Authorization Required", visible: true, hung: false, enabled: true, owner: 4, ownerEnabled: false, children: [] }] }],
  answerDialog: async (pid: number, hwnd: number, choice: number) => (pc.log.push(["press", pid, hwnd, choice]), "answered"),
}));

vi.mock("../../src/utils/generic-proc.js", async (orig) => {
  const actual = await orig<typeof import("../../src/utils/generic-proc.js")>();
  return { ...actual, publishGameStart: vi.fn(actual.publishGameStart),
    takeGameStart: vi.fn((await import("../helpers/game-start.js")).fakeStart), gameCollision: async () => undefined };
});

const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { registerWbWatch } = await import("../../src/tools/wb-watch-tool.js");
const { registerCaptureViewport } = await import("../../src/tools/capture-viewport.js");
const { registerWbExecuteAction } = await import("../../src/tools/wb-execute-action.js");
const { registerWbEditorTools } = await import("../../src/tools/wb-editor.js");
const { registerWbProjects } = await import("../../src/tools/wb-projects.js");
const { registerWbResources } = await import("../../src/tools/wb-resources.js");
const { registerGameDuplicate } = await import("../../src/tools/game-duplicate.js");
const { registerGame } = await import("../../src/tools/game.js");
const { registerServer } = await import("../../src/tools/server.js");
const { registerMissionServer } = await import("../../src/tools/mission-server.js");
const { publishGameStart, takeGameStart } = await import("../../src/utils/generic-proc.js");
const { runWatcher } = await import("../../src/watchdog/wb-watch.js");
const { WORKBENCH_INSTANCES, OWNER, pidInstanceFile } = await import("../../src/utils/instances.js");
const { harness } = await import("./reload-harness.js");
const { heldRun } = await import("../helpers/held.js");
const { encodePng } = await import("../../src/utils/png.js");

const root = join(home, "w");
const WATCH = join(home, ".enfusion-mcp", "watch");
const addon = join(root, "projects", "A");
const gproj = join(addon, "addon.gproj");
const world = join(addon, "Worlds", "W.ent");
const STOCK = "ArmaReforgerWorkbenchSteamDiag.exe";
afterAll(() => rmSync(home, { recursive: true, force: true }));

function file(path: string, text: string | Buffer = "") {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function reset() {
  vi.mocked(publishGameStart).mockClear();
  rmSync(join(home, ".enfusion-mcp"), { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  Object.assign(pc, { log: [], procs: new Map(), images: new Map(), alive: new Set(), held: new Map(), nextPid: 5000, closeEnds: true, pinWorks: true, onSpawn: undefined, ownership: undefined });
  pc.procs.set(process.pid, { pid: process.pid, ppid: 1, cmd: "node", created: 1 });
  pc.alive.add(process.pid);
  file(gproj, `GameProject {\n ID "A"\n GUID "1111111111111111"\n}\n`);
  file(world, "x");
  file(join(root, "game", "addons", "data", "Configs", "Base.conf"), "SCR_Foo {\n}\n");
  for (const install of ["game", "server"]) {
    file(join(root, install, "addons", "data", "ArmaReforger.gproj"), 'GameProject {\n ID "ArmaReforger"\n GUID "58D0FB3206B6F859"\n}\n');
  }
  for (const exe of ["ArmaReforgerSteam.exe", "ArmaReforgerSteamDiag.exe"]) file(join(root, "game", exe));
  for (const exe of ["ArmaReforgerServer.exe", "ArmaReforgerServerDiag.exe"]) file(join(root, "server", exe));
}

beforeEach(reset);

type Reply = { content: { type: string; text?: string }[]; isError?: boolean };
type Tools = Record<string, (a: Record<string, unknown>) => Promise<Reply>>;
const DEFAULTS: Record<string, Record<string, unknown>> = {
  server: { graceSec: 0, lines: 80 },
  mission_server: { peers: 0, timeoutSec: 10, joinTimeoutSec: 1 },
};

const configOf = (lane: string | undefined) =>
  ({
    ...(lane ? { lane } : {}), ...(lane === "W2" ? { workbenchLaneExe: join(root, "tools", "LaneW2Workbench.exe") } : {}),
    workbenchHost: "127.0.0.1", workbenchPort: lane === "W2" ? 5776 : 5775, projectPath: join(root, "projects"), gamePath: join(root, "game"), workbenchPath: join(root, "tools"),
    serverPath: join(root, "server"), steamcmdPath: join(root, "sc"), serverProfilePath: join(root, "sp"), clientProfilesRoot: join(root, "cp"), packedPath: join(root, "packed"),
  }) as Config;

function setup(lane: string | undefined, up = false) {
  const config = configOf(lane);
  const client = new WorkbenchClient("127.0.0.1", 5775, config);
  const note = (name: string, ...a: unknown[]) => pc.log.push([name, ...a]);
  vi.spyOn(client, "ping").mockImplementation(async () => (note("ping"), up));
  vi.spyOn(client, "ensureRunning").mockImplementation(async (...a) => (note("ensureRunning", ...a), up ? { outcome: "already-running" as const, line: "Workbench PID 4242 answers." } : { outcome: "launched" as const }));
  vi.spyOn(client, "answeringWorkbench").mockResolvedValue({ line: "Workbench PID 4242 answers." });
  vi.spyOn(client, "probeMode").mockResolvedValue("edit");
  client.closeCandidates = async (_config, pids) => new Map(pids.map((pid) => [pid, (pc.procs.get(pid) as { created: number }).created]));
  vi.spyOn(client, "checkWorldOpen").mockResolvedValue(undefined);
  vi.spyOn(client, "checkUnsaved").mockResolvedValue(undefined);
  vi.spyOn(client, "call").mockImplementation((async (fn: string, params: Record<string, unknown> = {}) => {
    note("call", fn, params);
    if (fn === "EMCP_WB_Exit") pc.alive.delete(4242);
    if (fn === "EMCP_WB_Screenshot") file(String(params.path), encodePng({ width: 2, height: 2, data: Buffer.alloc(16, 200) }));
    if (fn === "EMCP_WB_Resources" && params.action === "register") file(`${params.path}.meta`, "MetaFileClass {\n}\n");
    if (params.action === "worldInfo") return { status: "ok", worldPath: "$A:Worlds/W.ent", absPath: world, entityCount: 1 };
    return { status: "ok", executed: true, saved: true, message: "done" };
  }) as never);
  const tools: Tools = {};
  const server = { registerTool: (n: string, _d: unknown, h: Tools[string]) => (tools[n] = h) } as unknown as McpServer;
  registerWbLaunch(server, config, client);
  registerWbWatch(server, config);
  registerCaptureViewport(server, config, client);
  registerWbExecuteAction(server, client, config);
  registerWbEditorTools(server, client, config);
  registerWbProjects(server, client, {} as Config);
  registerWbResources(server, client, config);
  registerGameDuplicate(server, config, client);
  registerGame(server, config);
  registerServer(server, config);
  registerMissionServer(server, config);
  const run = (name: string, args: Record<string, unknown>) => tools[name]({ ...DEFAULTS[name], ...args });
  return { client, config, run };
}

function plain(value: unknown): string {
  let s = JSON.stringify(value, null, 1);
  for (const [path, word] of [[root, "<root>"], [home, "<home>"], [process.cwd(), "<repo>"], [process.execPath, "<node>"]]) {
    for (const form of [JSON.stringify(path).slice(1, -1), path.replaceAll("\\", "/")]) s = s.split(form).join(word);
  }
  return s
    .replace(/\b1[789]\d{11}(\.\d+)?\b/g, "<ms>")
    .replace(/\d{4}-\d\d-\d\d[_T]\d\d[-:]\d\d[-:]\d\d(\.\d+Z?)?(-\d+)?/g, "<stamp>")
    .replace(/\b\d\d:\d\d:\d\d\b/g, "<time>")
    .replace(/\b20\d{6}-\d{6}\b/g, "<stamp>")
    .replace(/<stamp>-\d+-[0-9a-f]{8}\.png/g, "<stamp>.png")
    .replace(/to file: \d+ ms/g, "to file: <n> ms")
    .replace(/\{[0-9A-F]{16}\}/g, "{<guid>}")
    .replace(/\b[0-9A-F]{16}\b/g, "<guid>")
    .replace(/viewport-[0-9a-f]{32}/g, "viewport-<id>")
    .replace(/after \d+(\.\d+)? s/g, "after <n> s")
    .replace(/\|\s*\d+\.\d\s*\|/g, "| <n> |")
    .split(`"${process.pid}"`).join(`"<self>"`)
    .replaceAll("\\\\", "/")
    .replaceAll("\u2014", "\\u2014");
}

const outcome = async (reply: Promise<Reply>, extra: unknown = {}) => {
  const r = await reply;
  return plain({ isError: !!r.isError, text: r.content.map((c) => c.text ?? c.type), did: pc.log, ...(extra as object) });
};
const list = (dir: string) => (existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).map((f) => f.replaceAll("\\", "/")).sort() : []);

const launchRecordOf = (pid: number, created: number, exe: string) =>
  file(
    pidInstanceFile(WORKBENCH_INSTANCES, pid),
    JSON.stringify({ kind: "workbench", name: "wb", pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, ownerCreated: 1, startedAt: created, created, exe, port: 5775 })
  );

function recorded() {
  const created = OWNER.startedAt + 1000;
  pc.procs.set(4242, { pid: 4242, ppid: 1, cmd: `"C:\\wb\\${STOCK}" -gproj x`, created });
  pc.images.set(4242, STOCK);
  pc.alive.add(4242);
  launchRecordOf(4242, created, `C:\\wb\\${STOCK}`);
}
const otherWorkbench = () => {
  pc.procs.set(777, { pid: 777, ppid: 1, cmd: `"C:\\wb\\${STOCK}" -gproj x`, created: 1000, exe: `C:\\wb\\${STOCK}` });
  pc.alive.add(777);
};
function watched() {
  otherWorkbench();
  pc.procs.set(700, { pid: 700, ppid: 1, cmd: "node wb-watch.js --pid 777", created: 2000, exe: process.execPath });
  pc.alive.add(700);
  file(join(WATCH, "777.lock"), "700");
  file(join(WATCH, "777.json"), JSON.stringify({ pid: 777, watcherPid: 700, state: "ok", since: 1, updated: 1,
    owned: false, dismiss: "never", autoRecover: false, actions: [], lastLines: [] }));
}

const online = (args: string[]) => {
  const profile = args[args.indexOf("-profile") + 1];
  if (args.includes("-profile")) file(join(profile, "logs", "logs_2026-01-01_00-00-00", "console.log"), "12:00:00.000 DEFAULT : Entered online game state.\n");
};

const receiptLines = (r: Reply) => r.content[0].text?.match(/^Launch recorded:.*$/gm) ?? [];
describe.skipIf(process.platform !== "win32")("launch receipts", () => {
  it.each([undefined, "W1", "W2"].flatMap((lane) => (["game", "server", "mission_server"] as const).map((tool) => ({ lane, tool }))))(
    "$tool uses its own publication on lane $lane",
    async ({ lane, tool }) => {
      if (lane === "W2") {
        file(join(root, "tools", STOCK));
        file(join(root, "tools", "LaneW2Workbench.exe"));
      }
      if (tool !== "game") pc.onSpawn = online;
      const args = tool === "mission_server" ? { action: "start", world, addonsDirs: [join(root, "projects")], port: 2600 }
        : tool === "server" ? { action: "start", name: "x" } : { action: "launch" };
      const r = await setup(lane).run(tool, args);
      expect(r.isError, r.content[0].text).not.toBe(true);
      expect(publishGameStart).toHaveBeenCalledTimes(1);
      const record = vi.mocked(publishGameStart).mock.calls[0][2];
      const spawn = pc.procs.get(5000)!;
      const kind = tool === "game" ? "client" : "server";
      expect(record).toMatchObject({ kind, pid: spawn.pid, created: spawn.created });
      expect(record.created).not.toBe(record.startedAt);
      expect(receiptLines(r)).toEqual([
        `Launch recorded: ${record.kind} PID ${record.pid}, OS creation time ${record.created}. No background process watcher.`,
      ]);
    },
  );

  const fakeSpawn = (pid: unknown, created: unknown) => vi.mocked(takeGameStart).mockResolvedValueOnce({
    alive: () => true, close: () => {},
    spawn: async () => ({ kind: "spawned", pid: pid as number, created: created as number }),
  });
  const invalid = [undefined, 0, -1, "5000", NaN, 1.5, Number.MAX_SAFE_INTEGER + 1];
  it.each(invalid.flatMap((value) => [{ pid: 5000, created: value }, { pid: value, created: 1000 }]))(
    "does not claim exact identity for PID $pid, creation time $created",
    async ({ pid, created }) => {
      fakeSpawn(pid, created);
      const r = await setup("W1").run("game", { action: "launch" });
      expect(r.isError, r.content[0].text).not.toBe(true);
      expect(publishGameStart).toHaveBeenCalledTimes(1);
      expect(vi.mocked(publishGameStart).mock.calls[0][2]).toMatchObject({ kind: "client", pid, created });
      expect(receiptLines(r)).toEqual([]);
      expect(r.content[0].text).toContain("No background process watcher. Exact launch identity unavailable.");
    },
  );

  it.each(["spawn failure", "publication refusal", "publication throw"])("does not report a launch after %s", async (reason) => {
    if (reason === "spawn failure") {
      vi.mocked(takeGameStart).mockResolvedValueOnce({
        alive: () => true, close: () => {},
        spawn: async () => ({ kind: "failed", why: reason }),
      });
    } else if (reason === "publication refusal") vi.mocked(publishGameStart).mockResolvedValueOnce(reason);
    else vi.mocked(publishGameStart).mockRejectedValueOnce(new Error(reason));
    const r = await setup("W1").run("game", { action: "launch" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(reason);
    expect(receiptLines(r)).toEqual([]);
  });
});

it("lists the same game and server input schemas with updated diagnostics", async () => {
  const server = new McpServer({ name: "offline", version: "1" });
  const c = configOf(undefined);
  registerGame(server, c);
  registerServer(server, c);
  registerMissionServer(server, c);
  const client = new Client({ name: "offline", version: "1" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(near);
    await client.connect(far);
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toEqual(["game", "server", "mission_server"]);
    for (const tool of tools) {
      expect(tool.description).toContain("There is no background process watcher");
      expect(tool.description).toContain("script exceptions");
      expect(tool.description).not.toContain("tries to start a watcher");
    }
    expect(tools.map(({ inputSchema }) => createHash("sha256").update(JSON.stringify(inputSchema)).digest("hex"))).toEqual([
      "45a84fd937581d8e85a00ce41b2cde343a6ff857ad6d66bce56b0a48bf114ed6",
      "d963d951df2487d70d0ff2b6c7f556ad22fde5040040f9b2e61d00be19404228",
      "7a73409b0dd71f4d601682e6718e469d2fe5e69cec37383da1ada1187c9728f8",
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

const CASES: [string, (lane: string | undefined) => Promise<string>][] = [
  ["wb_launch, fresh", (lane) => outcome(setup(lane).run("wb_launch", { gprojPath: gproj }))],
  ["wb_launch, sharing the Workbench that answers", (lane) => outcome(setup(lane, true).run("wb_launch", {}))],
  ["wb_handlers install", async (lane) => {
    const reply = setup(lane).run("wb_handlers", { action: "install", gprojPath: gproj });
    await reply;
    return outcome(reply, { files: list(addon) });
  }],
  ["wb_handlers remove", async (lane) => {
    file(join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP", "EMCP_WB_Ping.c"), "old");
    const reply = setup(lane).run("wb_handlers", { action: "remove", gprojPath: gproj });
    await reply;
    return outcome(reply, { files: list(addon) });
  }],
  ["wb_watch start", (lane) => (otherWorkbench(), outcome(setup(lane).run("wb_watch", { action: "start", pid: 777 })))],
  ["wb_watch stop", async (lane) => {
    watched();
    const reply = setup(lane).run("wb_watch", { action: "stop", pid: 777 });
    await reply;
    return outcome(reply, { watch: list(WATCH) });
  }],
  ["wb_watch answer", (lane) => (watched(), launchRecordOf(777, 1000, `C:\\wb\\${STOCK}`), outcome(setup(lane).run("wb_watch", { action: "answer", pid: 777, choice: "yes", reason: "rule" })))],
  ["automatic watcher attach", async (lane) => {
    recorded();
    pc.procs.get(4242)!.exe = `C:\\wb\\${STOCK}`;
    const { client } = setup(lane);
    const text = (await client.watchCheck()).text;
    return plain({ text, did: pc.log });
  }],
  ["wb_reload", async (lane) => {
    const h = harness().finishes();
    (h.client as unknown as { config: unknown }).config = { ...(lane ? { lane } : {}) };
    const r = await h.reload("scripts");
    return plain({ isError: !!r.isError, text: r.content.map((c) => c.text), sent: h.sent });
  }],
  ["wb_play with reload", async (lane) => {
    const h = harness().finishes();
    (h.client as unknown as { config: unknown }).config = { ...(lane ? { lane } : {}) };
    const r = await h.play(true);
    return plain({ isError: !!r.isError, text: r.content.map((c) => c.text), sent: h.sent });
  }],
  ["capture_viewport", (lane) => {
    pc.ownership = { state: "owned", pid: 4242, why: "owned" };
    return outcome(setup(lane).run("capture_viewport", { maxDimension: 1600 }));
  }],
  ["wb_execute_action", (lane) => (pc.ownership = { state: "none", why: "nothing listens" }, outcome(setup(lane).run("wb_execute_action", { menuPath: "Edit,Undo", module: "WorldEditor" })))],
  ["wb_open_resource, a world", (lane) => outcome(setup(lane).run("wb_open_resource", { path: "Worlds/W.ent" }))],
  ["wb_open_resource, a project", (lane) => outcome(setup(lane).run("wb_open_resource", { path: "addon.gproj" }))],
  ["wb_projects open, a world", (lane) => outcome(setup(lane).run("wb_projects", { action: "open", name: "Worlds/W.ent" }))],
  ["wb_projects open, a project", (lane) => outcome(setup(lane).run("wb_projects", { action: "open", name: "addon.gproj" }))],
  ["wb_resources open, a world", (lane) => outcome(setup(lane).run("wb_resources", { action: "open", path: "Worlds/W.ent" }))],
  ["wb_resources open, a project", (lane) => outcome(setup(lane).run("wb_resources", { action: "open", path: "addon.gproj" }))],
  ["game_duplicate with registration", async (lane) => {
    recorded();
    const reply = setup(lane).run("game_duplicate", { sourcePath: "Configs/Base.conf", destPath: "Configs/Copy.conf", projectPath: addon, register: true });
    await reply;
    return outcome(reply, { files: list(join(addon, "Configs")) });
  }],
  ["game launch", (lane) => outcome(setup(lane).run("game", { action: "launch" }))],
  ["game stop", async (lane) => {
    const s = setup(lane);
    await s.run("game", { action: "launch" });
    pc.log.length = 0;
    return outcome(s.run("game", { action: "stop", force: true }));
  }],
  ["server start", (lane) => ((pc.onSpawn = online), outcome(setup(lane).run("server", { action: "start", name: "x" })))],
  ["server start, rollback of a failed pin", (lane) => {
    pc.pinWorks = false;
    return outcome(setup(lane).run("server", { action: "start", name: "x", cpuMask: "0x1" }));
  }],
  ["server stop", async (lane) => {
    pc.onSpawn = online;
    const s = setup(lane);
    await s.run("server", { action: "start", name: "x" });
    pc.log.length = 0;
    return outcome(s.run("server", { action: "stop", force: true }));
  }],
  ["mission_server start", (lane) => ((pc.onSpawn = online), outcome(setup(lane).run("mission_server", { action: "start", world, addonsDirs: [join(root, "projects")], port: 2600 })))],
  ["mission_server start, rollback of a failed pin", (lane) => {
    pc.pinWorks = false;
    return outcome(setup(lane).run("mission_server", { action: "start", world, addonsDirs: [join(root, "projects")], port: 2601, serverCpuMask: "0x1", clientCpuMask: "0x2" }));
  }],
  ["mission_server join with no run", (lane) => outcome(setup(lane).run("mission_server", { action: "join", port: 2602 }))],
  ["mission_server stop", async (lane) => {
    pc.onSpawn = online;
    const s = setup(lane);
    await s.run("mission_server", { action: "start", world, addonsDirs: [join(root, "projects")], port: 2603 });
    pc.log.length = 0;
    return outcome(s.run("mission_server", { action: "stop", port: 2603 }));
  }],
  ["watcher worker: Ignore on the leak assert and Script Authorization", (lane) => worker(lane, {
    wins: [
      { hwnd: 8, cls: "#32770", text: "Assertion Failed", visible: true, hung: false, enabled: true, owner: 4, ownerEnabled: false, children: [{ hwnd: 81, cls: "Static", text: "Resources are leaking! Check log!" }, { hwnd: 82, cls: "Button", text: "&Ignore" }] },
      { hwnd: 9, cls: "#32770", text: "Script Authorization Required", visible: true, hung: false, enabled: true, owner: 4, ownerEnabled: false, children: [] },
    ],
  })],
  ["watcher worker: recovery", (lane) => worker(lane, { wins: [{ hwnd: 4, cls: "Qt", text: "World Editor", visible: true, hung: true, enabled: true, owner: 0, ownerEnabled: null }] })],
];

async function worker(lane: string | undefined, sample: { wins: unknown[] }) {
  let now = 1_000_000;
  let ticks = 0;
  const stateDir = join(root, "watch");
  const did: unknown[] = [];
  launchRecordOf(4242, OWNER.startedAt + 1000, process.execPath);
  const probe = ((_pid: number, _port: number, on: (s: unknown) => void) => {
    on({ t: now, alive: true, ...sample, crs: [] });
    return { stop: () => {} };
  }) as never;
  const options = { pid: 4242, startTime: OWNER.startedAt + 1000, exe: process.execPath, owned: true, stateDir, dismiss: "watched", autoRecover: true, recoverAfterMin: 1, host: "127.0.0.1", port: 5775, scriptAuth: "all", ...(lane ? { lane } : {}) } as Parameters<typeof runWatcher>[0];
  const code = await runWatcher(options, {
    probe,
    hold: heldRun(OWNER.startedAt + 1000),
    identity: async (pid) => ticks < 3 ? { state: "present", identity: { pid, created: OWNER.startedAt + 1000, exe: process.execPath } } : { state: "absent" },
    now: () => now,
    wait: async () => void ((now += 61_000), ticks++),
    sweep: () => undefined,
    dismiss: async (pid, hwnd) => (did.push(["ignore", pid, hwnd]), "clicked"),
    readAuth: async (_pid, hwnd) => (did.push(["readAuth", hwnd]), { hwnd, cls: "Qt", text: "Script Authorization Required", visible: true, hung: false, enabled: true, owner: 4, ownerEnabled: false, children: [{ hwnd: 91, cls: "Text", text: "Allow script 'scripts/Game/A.c:3' \nto access potentially dangerous \nmethod 'FileIO.OpenFile'?" }] }),
    answer: async (_pid, hwnd, choice) => (did.push(["answer", hwnd, choice]), "answered"),
    loadSet: () => undefined,
    crashReporters: () => [],
  });
  return plain({ code, did, files: list(stateDir).map((f) => f.replace(/^\d+\./, "<pid>.")) });
}

describe.skipIf(process.platform !== "win32")("acting with no lane and on lane W1", () => {
  it.each(CASES)("%s", async (name, run) => {
    const none = await run(undefined);
    expect(none).toMatchSnapshot(name);
    reset();
    expect(await run("W1")).toBe(none);
  }, 60_000);
});
