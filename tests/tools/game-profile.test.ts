import { afterAll, afterEach, beforeEach, describe, it, expect, onTestFinished, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProcInfo } from "../../src/utils/process.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-gp-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const procs = vi.hoisted(() => ({ clients: [] as ProcInfo[], alive: new Set<number>(), held: new Map<number, number | undefined>(), signals: [] as [number, number, boolean][] }));
const slow = vi.hoisted(() => ({ on: false, wins: [] as unknown[] }));
const spawned = vi.hoisted(() => ({ exe: "ArmaReforgerSteam.exe", created: undefined as number | null | undefined }));
vi.mock("../../src/utils/generic-proc.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/generic-proc.js")>()),
  takeGameStart: (await import("../helpers/game-start.js")).fakeStart,
  gameCollision: async () => undefined,
}));

vi.mock("../../src/utils/logwatch.js", async (orig) => (await import("../helpers/addons-loaded.js")).addonsLoaded(orig, () => !slow.on));
vi.mock("../../src/utils/process.js", async (orig) => {
  const mocks = {
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  serverProcesses: () => [],
  clientProcesses: () => procs.clients,
  launchProcessSnapshot: async () => slow.on ? procs.clients.filter((c) => procs.alive.has(c.pid)) : [],
  processInfo: (pid: number) => {
    const p = procs.clients.find((c) => c.pid === pid);
    return p && { ...p, cmd: p.cmd.replace(/^\S+/, `"${spawned.exe}"`) };
  },
  isAlive: (pid: number) => procs.alive.has(pid),
  findPids: () => [],
  spawnDetached: vi.fn((exe: string, _a?: string[], _c?: string, _l?: string, id?: { created?: number }) => {
    spawned.exe = exe;
    const read = spawned.created === undefined ? procs.clients.find((c) => c.pid === 424242)?.created : spawned.created ?? undefined;
    if (id && read !== undefined) id.created = read;
    procs.held.set(424242, id?.created);
    return 424242;
  }),
  isHeld: (pid: number, created?: number) => procs.held.has(pid) && (created === undefined || procs.held.get(pid) === created),
  signalHeld: (pid: number, created: number, force: boolean) => {
    if (procs.held.get(pid) === undefined || procs.held.get(pid) !== created) return false;
    procs.signals.push([pid, created, force]);
    procs.held.delete(pid);
    procs.alive.delete(pid);
    return true;
  },
  killPids: vi.fn((pids: number[]) => pids.forEach((p) => procs.alive.delete(p))),
  sleep: (ms: number) => slow.on ? new Promise((done) => setTimeout(done, ms)) : Promise.resolve(),
  };
  return mocks;
});
vi.mock("../../src/utils/lane-process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/lane-process.js")>()),
  endExactProcess: async ({ pid }: { pid: number }) => { procs.alive.delete(pid); },
}));
vi.mock("../../src/watchdog/win-helper.js", async (orig) => {
  const m = await orig<typeof import("../../src/watchdog/win-helper.js")>();
  return { ...m, helper: { ...m.helper, launchWindows: async (runs: { pid: number }[]) => ({ rows: runs.map(({ pid }) => ({ pid, wins: slow.wins })) }) } };
});
const games = vi.hoisted(() => ({ dir: "" }));
vi.mock("../../src/utils/game-paths.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/game-paths.js")>()), myGamesDir: () => games.dir }));
const locked = vi.hoisted(() => new Set<string>());
const seam = vi.hoisted(() => ({
  before: undefined as undefined | { path: string; run: () => void },
  beforeRename: undefined as undefined | { dest: string; run: () => void },
  renames: [] as [string, string][],
}));
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  const rmSync = ((p: string, o?: object) => {
    if (locked.has(String(p))) throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${p}'`), { code: "EBUSY" });
    return actual.rmSync(p, o);
  }) as typeof actual.rmSync;
  const mkdirSync = ((p: string, o?: object) => {
    const s = seam.before;
    if (s && s.path === String(p)) {
      seam.before = undefined;
      s.run();
    }
    return actual.mkdirSync(p, o);
  }) as typeof actual.mkdirSync;
  const renameSync = ((a: string, b: string) => {
    seam.renames.push([String(a), String(b)]);
    const s = seam.beforeRename;
    if (s && s.dest === String(b)) {
      seam.beforeRename = undefined;
      s.run();
    }
    return actual.renameSync(a, b);
  }) as typeof actual.renameSync;
  return { ...actual, rmSync, mkdirSync, renameSync, default: { ...actual, rmSync, mkdirSync, renameSync } };
});

const { killPids, spawnDetached } = await import("../../src/utils/process.js");
const { pidInstanceFile, readInstance, writeInstance } = await import("../../src/utils/instances.js");
const { registerGame, pruneProfiles } = await import("../../src/tools/game.js");
const { probe } = await import("../../src/utils/battleye.js");
const { registerLogRead } = await import("../../src/tools/log-read.js");
const { registerLogWatch } = await import("../../src/tools/log-watch.js");
const { registerScriptErrors } = await import("../../src/tools/script-errors.js");
const { loadConfig } = await import("../../src/config.js");

type Result = { content: { text: string }[]; isError?: boolean };
type Config = ReturnType<typeof loadConfig>;
function tool(register: (s: McpServer, c: Config) => void, config: Config) {
  let handler!: (a: Record<string, unknown>) => Promise<Result>;
  register({ registerTool: (_n: string, _d: unknown, h: typeof handler) => { handler = h; } } as unknown as McpServer, config);
  return handler;
}
const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const argv = () => vi.mocked(spawnDetached).mock.calls.at(-1)![1] as string[];

function rig(name: string) {
  const base = mkdtempSync(join(tmpdir(), `emcp-gp-${name}-`));
  games.dir = join(base, "mygames");
  const workshop = join(base, "workshop");
  mkdirSync(workshop, { recursive: true });
  const config = { ...loadConfig(), gamePath: join(base, "game"), clientProfilesRoot: join(base, "clients"), packedPath: join(base, "packed"), workshopPath: workshop };
  mkdirSync(config.gamePath, { recursive: true });
  mkdirSync(join(config.gamePath, "addons", "data"), { recursive: true });
  writeFileSync(join(config.gamePath, "addons", "data", "ArmaReforger.gproj"), 'GameProject {\n ID "ArmaReforger"\n GUID "58D0FB3206B6F859"\n}\n');
  writeFileSync(join(config.gamePath, "ArmaReforgerSteam.exe"), "");
  writeFileSync(join(config.gamePath, "ArmaReforgerSteamDiag.exe"), "");
  return { config, base, workshop, gameRoot: resolve(config.clientProfilesRoot, "game"), userLogs: join(games.dir, "ArmaReforger", "logs"), game: tool(registerGame, config) };
}
function putLog(logsRoot: string, session: string, body: string, ageSec = 0) {
  const dir = join(logsRoot, session);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "console.log"), body);
  const t = new Date(Date.now() - ageSec * 1000);
  utimesSync(dir, t, t);
  return join(dir, "console.log");
}
const sessionName = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `logs_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
};
const VME = ["12:14:18.032 SCRIPT    (E): Virtual Machine Exception", "Reason: NULL pointer to instance", "Class:      'SCR_X'", "Function: 'Tick'", "Stack trace:", "Scripts/Game/SCR_X.c:1 Function Tick", "12:14:19.000 ENGINE       : after"].join("\r\n");

beforeEach(() => {
  vi.mocked(spawnDetached).mockClear();
  vi.mocked(killPids).mockClear();
  spawned.created = undefined;
  spawned.exe = "ArmaReforgerSteam.exe";
  procs.clients = [];
  procs.alive = new Set();
  procs.held.clear();
  procs.signals = [];
  locked.clear();
  seam.before = undefined;
  seam.beforeRename = undefined;
  seam.renames = [];
});

describe("game launch: the MCP client profile", () => {
  it("D1: by default passes an absolute -profile under <clientProfilesRoot>/game, makes the folder and says so; nothing of the user's profile is in the arguments", async () => {
    const { config, game, gameRoot } = rig("d1");
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBeUndefined();
    const profile = flag(argv(), "-profile")!;
    expect(isAbsolute(profile)).toBe(true);
    expect(profile).toMatch(/[\\/]\d{8}-\d{6}$/);
    expect(resolve(profile, "..")).toBe(gameRoot);
    expect(existsSync(profile)).toBe(true);
    expect(r.content[0].text).toContain(`\nProfile: ${profile} (temporary, MCP-owned)\n`);
    expect(argv().filter((x) => x.includes(games.dir))).toEqual([]);
    expect(readInstance(pidInstanceFile(config.clientProfilesRoot, 424242))?.profileDir).toBe(profile);
  });

  it("D2: userProfile=true passes no -profile, makes no MCP profile folder and says the user's profile is used", async () => {
    const { game, gameRoot } = rig("d2");
    const r = await game({ action: "launch", lines: 80, userProfile: true });
    expect(r.isError).toBeUndefined();
    expect(argv()).not.toContain("-profile");
    expect(existsSync(gameRoot)).toBe(false);
    expect(r.content[0].text).toContain("\nProfile: your own game profile (saves and settings are written there)\n");
  });

  it("I18: userProfile=true can launch with an addon found only in the default profile", async () => {
    const { base, game } = rig("i18");
    const addon = join(base, "mygames", "ArmaReforger", "addons", "ProfileMod");
    mkdirSync(addon, { recursive: true });
    writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n ID "ProfileMod"\n GUID "1111111111111111"\n}\n');
    const r = await game({ action: "launch", userProfile: true, extraArgs: ["-addons", "1111111111111111"] });
    expect(r.isError).toBeUndefined();
    expect(spawnDetached).toHaveBeenCalledTimes(1);
    expect(argv()).not.toContain("-profile");
    expect(flag(argv(), "-addons")).toBe("1111111111111111");
  });

  it("-profile in extraArgs stays refused and points to userProfile", async () => {
    const { game } = rig("ex");
    const r = await game({ action: "launch", lines: 80, extraArgs: ["-profile", "x"] });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("extraArgs may not contain -profile");
    expect(r.content[0].text).toContain("userProfile=true");
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it("D3: keeps the newest 5 old launch folders plus the new one, touches nothing else, and names a folder it could not remove", async () => {
    const { config, game, gameRoot } = rig("d3");
    const old = [1, 2, 3, 4, 5, 6, 7].map((n) => join(gameRoot, `20250101-00000${n}`));
    for (const d of old) mkdirSync(join(d, "profile"), { recursive: true });
    const other = join(gameRoot, "notes");
    const outside = join(config.clientProfilesRoot, "20240101-000000");
    mkdirSync(other, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const r = await game({ action: "launch", lines: 80 });
    const now = readdirSync(gameRoot).filter((n) => /^\d{8}-\d{6}$/.test(n)).map((n) => join(gameRoot, n));
    expect(now).toHaveLength(6);
    expect(now).toEqual(expect.arrayContaining([...old.slice(2), flag(argv(), "-profile")!]));
    expect(existsSync(other) && existsSync(outside)).toBe(true);
    expect(r.content[0].text).not.toContain("could not be removed");

    locked.add(old[2]);
    vi.useFakeTimers({ now: Date.now() + 2000, toFake: ["Date"] });
    const r2 = await game({ action: "launch", lines: 80 });
    vi.useRealTimers();
    expect(existsSync(old[2])).toBe(true);
    expect(r2.content[0].text).toContain(`\nOld profile folder(s) that could not be removed, left in place: ${old[2]}`);
  });

  it("D3: pruneProfiles removes only the oldest stamp folders beyond the newest 5 and returns the ones it could not remove", () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-gp-prune-"));
    const dirs = [1, 2, 3, 4, 5, 6, 7].map((n) => join(root, `20250101-00000${n}`));
    for (const d of dirs) mkdirSync(d);
    writeFileSync(join(root, "20250101-000000"), "a file with a stamp name");
    const removed: string[] = [];
    const kept = pruneProfiles(root, 5, (p) => {
      if (p === dirs[0]) throw new Error("EBUSY");
      removed.push(p);
    });
    expect(kept).toEqual([dirs[0]]);
    expect(removed).toEqual([dirs[1]]);
    expect(pruneProfiles(join(root, "missing"))).toEqual([]);
  });

  const unlink = (p: string) => rmSync(p, { recursive: false, force: true });
  function linkTarget(base: string, ...below: string[]) {
    const target = join(base, "elsewhere");
    const old = [1, 2, 3, 4, 5, 6, 7].map((n) => join(target, ...below, `20250101-00000${n}`));
    for (const d of old) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "keep.txt"), "x");
    }
    return { target, old };
  }

  it("R1: when <clientProfilesRoot>/game is a junction, a default launch is refused before any prune or create: target unchanged, nothing started", async () => {
    const { config, base, game, gameRoot } = rig("r1-game");
    const { target, old } = linkTarget(base);
    mkdirSync(config.clientProfilesRoot, { recursive: true });
    symlinkSync(target, gameRoot, "junction");
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${gameRoot} is a junction or symbolic link`);
    expect(r.content[0].text).toContain("Nothing was started");
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(readdirSync(target).sort()).toEqual(old.map((d) => d.slice(target.length + 1)).sort());
    expect(old.every((d) => existsSync(join(d, "keep.txt")))).toBe(true);
    expect(readdirSync(config.clientProfilesRoot).filter((n) => n.endsWith(".emcp-instance.json"))).toEqual([]);
    unlink(gameRoot);
  });

  it("R1: a junction at <clientProfilesRoot> itself is refused the same way", async () => {
    const { config, base, game } = rig("r1-root");
    const { target, old } = linkTarget(base);
    symlinkSync(target, config.clientProfilesRoot, "junction");
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${config.clientProfilesRoot} is a junction or symbolic link`);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(readdirSync(target).sort()).toEqual(old.map((d) => d.slice(target.length + 1)).sort());
    unlink(config.clientProfilesRoot);
  });

  const tree = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort();

  it("T1: a junction above <clientProfilesRoot> (its parent) is refused before any prune, create or spawn: the target tree is unchanged, nothing starts, no instance file", async () => {
    const { config, base } = rig("t1-parent");
    const { target } = linkTarget(base, "client-profiles", "game");
    const link = join(base, "via");
    symlinkSync(target, link, "junction");
    const linked = { ...config, clientProfilesRoot: join(link, "client-profiles") };
    const before = tree(target);
    const r = await tool(registerGame, linked)({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${link} is a junction or symbolic link`);
    expect(r.content[0].text).toContain("Nothing was started");
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(tree(target)).toEqual(before);
    expect(before.filter((p) => p.endsWith(".emcp-instance.json"))).toEqual([]);
    unlink(link);
  });

  it("T1: a directory symbolic link at <clientProfilesRoot>/game is refused the same way (skipped where this account cannot create symbolic links)", async (ctx) => {
    const { base, game, gameRoot, config } = rig("t1-symlink");
    const { target } = linkTarget(base);
    mkdirSync(config.clientProfilesRoot, { recursive: true });
    try {
      symlinkSync(target, gameRoot, "dir");
    } catch (e) {
      if (["EPERM", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) return ctx.skip(`directory symbolic links cannot be created by this account (${(e as NodeJS.ErrnoException).code})`);
      throw e;
    }
    const before = tree(target);
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${gameRoot} is a junction or symbolic link`);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(tree(target)).toEqual(before);
    unlink(gameRoot);
  });

  it("T2: a junction that appears at <clientProfilesRoot>/game after the walk and before the mkdir is refused before any prune: target unchanged, nothing starts", async () => {
    const { config, base, game, gameRoot } = rig("t2");
    const { target } = linkTarget(base);
    mkdirSync(config.clientProfilesRoot, { recursive: true });
    seam.before = { path: gameRoot, run: () => symlinkSync(target, gameRoot, "junction") };
    const before = tree(target);
    const r = await game({ action: "launch", lines: 80 });
    expect(seam.before).toBeUndefined();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${gameRoot} is a junction or symbolic link`);
    expect(r.content[0].text).toContain("Nothing was started");
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(tree(target)).toEqual(before);
    unlink(gameRoot);
  });

  it("R1: a linked game folder does not stop a launch with userProfile=true, which makes no profile folder", async () => {
    const { config, base, game, gameRoot } = rig("r1-user");
    const { target, old } = linkTarget(base);
    mkdirSync(config.clientProfilesRoot, { recursive: true });
    symlinkSync(target, gameRoot, "junction");
    const r = await game({ action: "launch", lines: 80, userProfile: true });
    expect(r.isError).toBeUndefined();
    expect(spawnDetached).toHaveBeenCalledTimes(1);
    expect(readdirSync(target).length).toBe(old.length);
    unlink(gameRoot);
  });

  it("R2: a junction already at the stamp path refuses the launch: its target is unchanged and nothing starts", async () => {
    const { base, game, gameRoot } = rig("r2-link");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(2030, 0, 2, 3, 4, 5));
      const stamp = join(gameRoot, "20300102-030405");
      const target = join(base, "precious");
      mkdirSync(target);
      writeFileSync(join(target, "keep.txt"), "x");
      mkdirSync(gameRoot, { recursive: true });
      symlinkSync(target, stamp, "junction");
      const r = await game({ action: "launch", lines: 80 });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(`${stamp} already exists`);
      expect(r.content[0].text).toContain("Nothing was started");
      expect(spawnDetached).not.toHaveBeenCalled();
      expect(readdirSync(target)).toEqual(["keep.txt"]);
      unlink(stamp);
    } finally {
      vi.useRealTimers();
    }
  });

  it("R2: a folder already at the stamp path is refused, not reused", async () => {
    const { game, gameRoot } = rig("r2-dir");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(2030, 0, 2, 3, 4, 5));
      const stamp = join(gameRoot, "20300102-030405");
      mkdirSync(stamp, { recursive: true });
      writeFileSync(join(stamp, "keep.txt"), "x");
      const r = await game({ action: "launch", lines: 80 });
      expect(r.isError).toBe(true);
      expect(spawnDetached).not.toHaveBeenCalled();
      expect(readdirSync(stamp)).toEqual(["keep.txt"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("F3: a junction inside a removed launch folder is removed as a link: its target and files survive", async () => {
    const { base, game, gameRoot } = rig("f3-inner");
    const old = [1, 2, 3, 4, 5, 6, 7].map((n) => join(gameRoot, `20250101-00000${n}`));
    for (const d of old) mkdirSync(d, { recursive: true });
    const target = join(base, "precious");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "x");
    symlinkSync(target, join(old[0], "link"), "junction");
    await game({ action: "launch", lines: 80 });
    expect(existsSync(old[0])).toBe(false);
    expect(existsSync(join(target, "keep.txt"))).toBe(true);
  });

  it("D6: a launch that loads addons or joins a server lists the Workshop folder in -addonsDir with an MCP profile; with userProfile only the packed folder", async () => {
    const { config, game: launch, gameRoot, workshop } = rig("d6");
    const game = (a: Record<string, unknown>) => (rmSync(gameRoot, { recursive: true, force: true }), launch(a));
    const packed = join(config.packedPath, "MyMod");
    mkdirSync(packed, { recursive: true });
    writeFileSync(join(packed, "MyMod.gproj"), 'GameProject {\n ID "MyMod"\n GUID "1111111111111111"\n}\n');
    writeFileSync(join(packed, "data.pak"), "");
    await game({ action: "launch", lines: 80, addons: ["MyMod"] });
    expect(flag(argv(), "-addonsDir")).toBe(`${config.packedPath},${workshop}`);
    expect(flag(argv(), "-addons")).toBe("1111111111111111");
    await game({ action: "launch", lines: 80, connect: "127.0.0.1:2001" });
    expect(flag(argv(), "-addonsDir")).toBe(workshop);
    await game({ action: "launch", lines: 80 });
    expect(argv()).not.toContain("-addonsDir");
    await game({ action: "launch", lines: 80, addons: ["MyMod"], userProfile: true });
    expect(flag(argv(), "-addonsDir")).toBe(config.packedPath);
  });
});

describe("game launch: watched until the addons are loaded", () => {
  const running = () => {
    slow.on = true;
    slow.wins = [];
    procs.clients = [{ pid: 424242, ppid: 1, cmd: "ArmaReforgerSteam.exe", created: Date.now(), exe: "C:\\ArmaReforgerSteam.exe" } as never];
    procs.alive.add(424242);
  };
  afterEach(() => { slow.on = false; });

  it("fails on a popup that opens after the first 3 s and names the missing addon", { timeout: 20_000 }, async () => {
    const { game } = rig("late-popup");
    running();
    setTimeout(() => { slow.wins = [{ hwnd: 5, cls: "#32770", text: "Missing Addon", visible: true, children: [{ hwnd: 6, cls: "Static", text: "Can't find 'DEADBEEFDEADBEEF' addon!" }] }]; }, 4500);
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Can't find 'DEADBEEFDEADBEEF' addon!");
    expect(r.content[0].text).toContain("Addon DEADBEEFDEADBEEF is missing: add the folder that holds it to addonsDirs");
  });

  it("is an error when the client ends before its addons are loaded", { timeout: 20_000 }, async () => {
    const { game } = rig("ends-early");
    running();
    setTimeout(() => procs.alive.delete(424242), 3500);
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("The client ended before its log showed that its addons were loaded.");
  });

  it("returns once the log shows that the addons are loaded", { timeout: 20_000 }, async () => {
    const { game, gameRoot } = rig("loaded");
    running();
    setTimeout(() => putLog(join(gameRoot, readdirSync(gameRoot)[0], "logs"), sessionName(Date.now()), "13:23:01.331  ENGINE       : Loaded addons:\n"), 3500);
    const start = Date.now();
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Game launched**");
    expect(r.content[0].text).not.toContain("addons were loaded");
    expect(Date.now() - start).toBeGreaterThan(3400);
    expect(Date.now() - start).toBeLessThan(10_000);
  });
});

describe("game launch: a packed build of another GUID", () => {
  it("refuses an old packed build whose GUID is not the project's, and spawns nothing", async () => {
    const { config, base } = rig("guid");
    const project = join(base, "projects", "Patrol");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "addon.gproj"), 'GameProject {\n ID "Patrol"\n GUID "BBBBBBBBBBBBBBBB" // kept\n}\n');
    const packed = join(config.packedPath, "Patrol");
    mkdirSync(packed, { recursive: true });
    writeFileSync(join(packed, "Patrol.gproj"), 'GameProject {\n ID "Patrol"\n GUID "AAAAAAAAAAAAAAAA"\n}\n');
    writeFileSync(join(packed, "data.pak"), "");
    const game = tool(registerGame, { ...config, projectPath: join(base, "projects") });
    const r = await game({ action: "launch", lines: 80, addons: ["Patrol"] });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("AAAAAAAAAAAAAAAA");
    expect(r.content[0].text).toContain("BBBBBBBBBBBBBBBB");
    expect(spawnDetached).not.toHaveBeenCalled();
  });
});

describe("game launch: reserve before prune, and a launch record is never written through a link", () => {
  function snapshot(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = join(dir, e.name);
      return e.isDirectory() ? [`${e.name}/`, ...snapshot(p).map((s) => `${e.name}/${s}`)] : [`${e.name}:${readFileSync(p, "utf-8")}:${statSync(p).mtimeMs}`];
    });
  }
  function clockAt(...at: [number, number, number, number, number, number]) {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.setSystemTime(new Date(...at));
  }
  const put = (root: string, name: string) => {
    mkdirSync(join(root, name, "profile"), { recursive: true });
    writeFileSync(join(root, name, "profile", "keep.txt"), name);
    return join(root, name);
  };

  it("P1: an existing stamp folder with five later-sorting folders refuses the launch before any prune: the whole tree is unchanged, nothing starts, no record", async () => {
    const { config, game, gameRoot } = rig("p1");
    clockAt(2030, 0, 2, 3, 4, 5);
    for (const n of ["20300102-030101", "20300102-030201", "20300102-030405", "20300102-030406", "20300102-030407", "20300102-030408", "20300102-030409", "20300102-030410"]) put(gameRoot, n);
    const stamp = join(gameRoot, "20300102-030405");
    const before = snapshot(config.clientProfilesRoot);
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${stamp} already exists`);
    expect(r.content[0].text).toContain("Nothing was started");
    expect(snapshot(config.clientProfilesRoot)).toEqual(before);
    expect(readdirSync(config.clientProfilesRoot)).toEqual(["game"]);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(killPids).not.toHaveBeenCalled();
  });

  it("P1b: a launch with no collision reserves the new folder, then removes the oldest: the five newest earlier folders stay with the new one", async () => {
    const { game, gameRoot } = rig("p1b");
    clockAt(2030, 0, 2, 3, 4, 5);
    const old = [1, 2, 3, 4, 5, 6, 7].map((n) => put(gameRoot, `20250101-00000${n}`));
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBeUndefined();
    expect(flag(argv(), "-profile")).toBe(join(gameRoot, "20300102-030405"));
    expect(readdirSync(gameRoot).sort()).toEqual([...old.slice(2).map((p) => p.slice(gameRoot.length + 1)), "20300102-030405"].sort());
  });

  it("P1b: a new folder that sorts before every older one (clock set back) is kept: five earlier folders and the new one", async () => {
    const { game, gameRoot } = rig("p1b-first");
    clockAt(2020, 0, 2, 3, 4, 5);
    const old = [1, 2, 3, 4, 5, 6, 7].map((n) => put(gameRoot, `20250101-00000${n}`));
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBeUndefined();
    expect(existsSync(join(gameRoot, "20200102-030405"))).toBe(true);
    expect(readdirSync(gameRoot)).toHaveLength(6);
    expect(old.filter((p) => existsSync(p))).toEqual(old.slice(2));
  });

  it("P1b: pruneProfiles never removes the reserved folder and keeps five others, whatever it sorts like", () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-gp-prune-"));
    const dirs = [1, 2, 3, 4, 5, 6, 7].map((n) => join(root, `20250101-00000${n}`));
    for (const d of dirs) mkdirSync(d);
    const reserved = join(root, "20200101-000000");
    mkdirSync(reserved);
    const removed: string[] = [];
    expect(pruneProfiles(root, 5, (p) => void removed.push(p), reserved)).toEqual([]);
    expect(removed).toEqual(dirs.slice(0, 2));
  });

  const record = (config: { clientProfilesRoot: string }) => pidInstanceFile(config.clientProfilesRoot, 424242);
  const removeLinkAfter = (at: string) =>
    onTestFinished(() => {
      if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(at, { recursive: false, force: true });
    });
  const noLinks = (code: string) => ["EPERM", "EACCES"].includes(code);
  function link(ctx: { skip: (why: string) => void }, target: string, at: string, type: "file" | "dir" | "junction") {
    removeLinkAfter(at);
    try {
      symlinkSync(target, at, type);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (noLinks(code)) return ctx.skip(`${type} links cannot be created by this account (${code})`);
      throw e;
    }
  }
  const OLD = new Date(2020, 0, 1);
  function outside(base: string) {
    const dir = join(base, "precious");
    mkdirSync(dir);
    const file = join(dir, "keep.txt");
    writeFileSync(file, "keep");
    utimesSync(file, OLD, OLD);
    return { dir, file, state: () => [readFileSync(file, "utf-8"), statSync(file).mtimeMs, readdirSync(dir)] };
  }
  const running = (created = Date.now()) => {
    procs.clients = [{ pid: 424242, ppid: 1, cmd: "ArmaReforgerSteam.exe", created }];
    procs.alive = new Set([424242, 424243]);
  };
  async function expectRefused(game: (a: Record<string, unknown>) => Promise<Result>, config: { clientProfilesRoot: string }, what: string) {
    running();
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Game not recorded** (pid 424242): ${record(config)} is ${what}, so no launch record is written there. The process was not ended (PID 424242). It has no launch record, so it must be ended by hand.`);
    expect(spawnDetached).toHaveBeenCalledTimes(1);
    expect(killPids).not.toHaveBeenCalled();
    expect(procs.alive.has(424242)).toBe(true);
    expect(procs.alive.has(424243)).toBe(true);
  }

  it("P3: a file symbolic link at the record path is not written through: its target is unchanged and the client is not ended", async (ctx) => {
    const { config, base, game } = rig("p3-file");
    const o = outside(base);
    mkdirSync(config.clientProfilesRoot, { recursive: true });
    link(ctx, o.file, record(config), "file");
    const before = o.state();
    await expectRefused(game, config, "a junction or symbolic link");
    expect(o.state()).toEqual(before);
    expect(lstatSync(record(config)).isSymbolicLink()).toBe(true);
  });

  it("P3: a junction at the record path is not written through: its target is unchanged and the client is not ended", async (ctx) => {
    const { config, base, game } = rig("p3-junction");
    const o = outside(base);
    mkdirSync(config.clientProfilesRoot, { recursive: true });
    link(ctx, o.dir, record(config), "junction");
    const before = o.state();
    await expectRefused(game, config, "a junction or symbolic link");
    expect(o.state()).toEqual(before);
  });

  it("P3: a directory symbolic link at the record path is refused the same way", async (ctx) => {
    const { config, base, game } = rig("p3-dir");
    const o = outside(base);
    mkdirSync(config.clientProfilesRoot, { recursive: true });
    link(ctx, o.dir, record(config), "dir");
    const before = o.state();
    await expectRefused(game, config, "a junction or symbolic link");
    expect(o.state()).toEqual(before);
  });

  it("P3: a folder at the record path is refused and left as it is", async () => {
    const { config, game } = rig("p3-folder");
    mkdirSync(join(record(config), "inside"), { recursive: true });
    await expectRefused(game, config, "not a regular file");
    expect(readdirSync(record(config))).toEqual(["inside"]);
  });

  it("P3: the reply gives the PID of the client that was not ended, to end by hand, and no end is sent", async () => {
    const { config, game } = rig("p3-alive");
    mkdirSync(join(record(config), "inside"), { recursive: true });
    running();
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Game not recorded** (pid 424242): ${record(config)} is not a regular file`);
    expect(r.content[0].text).toContain("The process was not ended (PID 424242). It has no launch record, so it must be ended by hand.");
    expect(killPids).not.toHaveBeenCalled();
    expect(procs.alive.has(424242)).toBe(true);
  });

  it("P3b: a regular file at the record path (an earlier run's record) is replaced through a temporary file renamed onto it", async () => {
    const { config, game } = rig("p3b");
    mkdirSync(config.clientProfilesRoot, { recursive: true });
    writeFileSync(record(config), JSON.stringify({ kind: "client", pid: 1, note: "earlier run" }));
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBeUndefined();
    expect(readInstance(record(config))).toMatchObject({ kind: "client", pid: 424242 });
    expect(seam.renames).toHaveLength(1);
    const [from, to] = seam.renames[0];
    expect(to).toBe(record(config));
    expect(dirname(dirname(from))).toBe(dirname(to));
    expect(from).toMatch(/\.emcp-instance\.json\.[0-9a-f]+\.tmp[\\/]record$/);
    expect(existsSync(from)).toBe(false);
    expect(killPids).not.toHaveBeenCalled();
  });

  it("P3b: a file symbolic link that appears at the record path between the check and the rename is replaced as an entry: its target is never written", async (ctx) => {
    const { config, base, game } = rig("p3b-seam");
    const o = outside(base);
    mkdirSync(config.clientProfilesRoot, { recursive: true });
    removeLinkAfter(record(config));
    let failed: NodeJS.ErrnoException | undefined;
    seam.beforeRename = {
      dest: record(config),
      run: () => {
        try {
          symlinkSync(o.file, record(config), "file");
        } catch (e) {
          failed = e as NodeJS.ErrnoException;
        }
      },
    };
    const before = o.state();
    const r = await game({ action: "launch", lines: 80 });
    if (failed) {
      if (noLinks(failed.code ?? "")) return ctx.skip(`file links cannot be created by this account (${failed.code})`);
      throw failed;
    }
    expect(seam.beforeRename).toBeUndefined();
    expect(r.isError).toBeUndefined();
    expect(o.state()).toEqual(before);
    expect(lstatSync(record(config)).isSymbolicLink()).toBe(false);
    expect(readInstance(record(config))).toMatchObject({ kind: "client", pid: 424242 });
  });

  it.runIf(process.platform === "win32")("P3b: a junction that appears at the record path between the check and the rename fails the write: the target is not written, the client is not ended, no temporary file and no record are left", async () => {
    const { config, base, game } = rig("p3b-seam-junction");
    const o = outside(base);
    mkdirSync(config.clientProfilesRoot, { recursive: true });
    removeLinkAfter(record(config));
    seam.beforeRename = { dest: record(config), run: () => symlinkSync(o.dir, record(config), "junction") };
    running();
    const before = o.state();
    const r = await game({ action: "launch", lines: 80 });
    expect(seam.beforeRename).toBeUndefined();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("the launch record could not be written (");
    expect(r.content[0].text).toContain("The process was not ended (PID 424242).");
    expect(killPids).not.toHaveBeenCalled();
    expect(procs.alive.has(424242)).toBe(true);
    expect(o.state()).toEqual(before);
    expect(readdirSync(o.dir)).toEqual(["keep.txt"]);
    expect(readdirSync(config.clientProfilesRoot).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(lstatSync(record(config)).isSymbolicLink()).toBe(true);
    expect(readInstance(record(config))).toBeUndefined();
  });

  it("P3c: with nothing at the record path the record is written the same way, through a temporary file renamed onto it", async () => {
    const { config, game } = rig("p3c");
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBeUndefined();
    expect(readInstance(record(config))).toMatchObject({ kind: "client", pid: 424242, ownerPid: process.pid });
    expect(seam.renames).toHaveLength(1);
    expect(seam.renames[0][1]).toBe(record(config));
    expect(readdirSync(config.clientProfilesRoot).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  const NOT_THE_SPAWNED = [
    ["X2: created 1 s after the recorded time", 1000],
    ["X3: created 1 ms after the recorded time", 1],
    ["created 60 s after the recorded time", 60_000],
    ["X4: the creation time could not be read at the spawn", null],
    ["no process runs at the PID", "gone"],
  ] as const;
  function notTheSpawned(delta: number | null | "gone") {
    const t = Date.now();
    if (delta === "gone") return;
    running(delta === null ? t : t + delta);
    spawned.created = delta === null ? null : t;
  }

  it.each(NOT_THE_SPAWNED)("E-Q1b, X5: a record failure with %s ends nothing and the reply says it could not be confirmed and gives the PID", async (_what, delta) => {
    const { config, game } = rig("q1b");
    mkdirSync(join(record(config), "inside"), { recursive: true });
    notTheSpawned(delta);
    const r = await game({ action: "launch", lines: 80 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Game not recorded** (pid 424242): ${record(config)} is not a regular file, so no launch record is written there. The process could not be confirmed as the one this call started, and it was not ended (PID 424242). Check that the process at that PID is the one you started before you end it by hand.`);
    expect(killPids).not.toHaveBeenCalled();
    expect(procs.alive.has(424242)).toBe(delta !== "gone");
  });

  describe("E-Q1c: the BattlEye failure after a recorded launch never ends the client", () => {
    const orig = { ...probe };
    beforeEach(() => {
      probe.modules = () => ["ntdll.dll", "BEClient_x64.dll"];
      return () => void Object.assign(probe, orig);
    });
    const BE = "BattlEye module loaded in PID 424242 (BEClient_x64.dll)";

    it.runIf(process.platform === "win32")("ends nothing (no killPids, the client and its child stay), gives the PID, says `game stop` ends it, and keeps the record", async () => {
      const { config, game } = rig("q1c");
      running();
      const r = await game({ action: "launch", lines: 80 });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe(`**Game launch failed** (pid 424242): ${BE}. The process was not ended (PID 424242). End it with \`game stop\`.`);
      expect(killPids).not.toHaveBeenCalled();
      expect(procs.alive.has(424242)).toBe(true);
      expect(procs.alive.has(424243)).toBe(true);
      expect(existsSync(record(config))).toBe(true);
    });

    it.runIf(process.platform === "win32").each(NOT_THE_SPAWNED.filter(([, d]) => d !== "gone"))("X5: the BattlEye failure with %s ends nothing, says it could not be confirmed, gives the PID and leaves the record", async (_what, delta) => {
      const { config, game } = rig("q1c-b");
      notTheSpawned(delta);
      const r = await game({ action: "launch", lines: 80 });
      expect(r.content[0].text).toBe(`**Game launch failed** (pid 424242): ${BE}. The process could not be confirmed as the one this call started, and it was not ended (PID 424242).`);
      expect(killPids).not.toHaveBeenCalled();
      expect(procs.alive.has(424242)).toBe(true);
      expect(existsSync(record(config))).toBe(true);
    });
  });

  describe("E-Q2: userProfile=true walks the folder of the launch record for links before the spawn", () => {
    for (const where of ["clientProfilesRoot", "a folder above it"] as const) {
      it(`a junction at ${where}: refused, nothing started, nothing written in its target`, async (ctx) => {
        const { config, base } = rig("q2");
        const o = outside(base);
        const root = where === "a folder above it" ? join(base, "via", "clients") : config.clientProfilesRoot;
        const at = where === "a folder above it" ? join(base, "via") : config.clientProfilesRoot;
        link(ctx, o.dir, at, "junction");
        const before = [o.state(), readdirSync(o.dir)];
        const r = await tool(registerGame, { ...config, clientProfilesRoot: root })({ action: "launch", userProfile: true, lines: 80 });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toBe(`${at} is a junction or symbolic link, so no launch record is written through it. Nothing was started. Remove the link.`);
        expect(spawnDetached).not.toHaveBeenCalled();
        expect(killPids).not.toHaveBeenCalled();
        expect([o.state(), readdirSync(o.dir)]).toEqual(before);
        expect(readdirSync(o.dir)).toEqual(["keep.txt"]);
      });
    }
  });
});

describe("game logs, status, stop and orphan adoption follow the launch profile", () => {
  async function launched(game: (a: Record<string, unknown>) => Promise<Result>, extra: Record<string, unknown> = {}) {
    const created = Date.now();
    spawned.created = created;
    await game({ action: "launch", lines: 80, ...extra });
    const profile = flag(argv(), "-profile");
    procs.clients = [{ pid: 424242, ppid: 1, cmd: `ArmaReforgerSteam.exe${profile ? ` -profile "${profile}"` : ""}`, created }];
    procs.alive = new Set([424242]);
    return profile;
  }

  it("logs reads the newest session, in the MCP profile or in the user's profile", async () => {
    const { game, userLogs } = rig("logs");
    const profile = (await launched(game))!;
    putLog(userLogs, "logs_old", "USER-OLD", 60);
    putLog(join(profile, "logs"), "logs_new", "MCP-PROFILE-LINE");
    expect((await game({ action: "logs", lines: 80 })).content[0].text).toContain("MCP-PROFILE-LINE");
    putLog(userLogs, "logs_newer", "USER-NEWER", -60);
    expect((await game({ action: "logs", lines: 80 })).content[0].text).toContain("USER-NEWER");
  });

  it("status reports the run's script exceptions from the MCP profile's logs, and from the user's logs for a userProfile client", async () => {
    const { game } = rig("status");
    const profile = (await launched(game))!;
    putLog(join(profile, "logs"), "logs_x", VME);
    const t = (await game({ action: "status", lines: 80 })).content[0].text;
    expect(t).toContain("**Client pid 424242**");
    expect(t).toContain("Reason: NULL pointer to instance");
    expect(t).toContain(join(profile, "logs", "logs_x", "console.log"));

    const { game: game2, userLogs: userLogs2 } = rig("status-user");
    await launched(game2, { userProfile: true });
    putLog(userLogs2, sessionName(Date.now() + 1000), VME);
    const u = (await game2({ action: "status", lines: 80 })).content[0].text;
    expect(u).toContain("**Client pid 424242**");
    expect(u).toContain(userLogs2);
  });

  it("T1, I11: launch writes created equal to the creation time the spawn read, for the MCP profile and for userProfile; with the read failed there is no created key", async () => {
    for (const extra of [{}, { userProfile: true }]) {
      const { config, game } = rig("created");
      await launched(game, extra);
      const rec = readInstance(pidInstanceFile(config.clientProfilesRoot, 424242))!;
      expect(rec.created).toBe(procs.clients[0].created);
      expect(rec).toMatchObject({ kind: "client", name: "default", pid: 424242, exe: join(config.gamePath, "ArmaReforgerSteam.exe"), netApiPort: config.workbenchPort });
    }
    const { config, game } = rig("created-failed");
    spawned.created = null;
    await game({ action: "launch", lines: 80 });
    const raw = readFileSync(pidInstanceFile(config.clientProfilesRoot, 424242), "utf-8");
    expect(Object.keys(JSON.parse(raw))).not.toContain("created");
    expect(JSON.parse(raw)).toMatchObject({ kind: "client", pid: 424242 });
  });

  it("stop ends a client launched with the MCP profile, and one launched with userProfile, through its handle; the record stays", async () => {
    for (const extra of [{}, { userProfile: true }]) {
      const { config, game } = rig("stop");
      await launched(game, extra);
      const r = await game({ action: "stop", force: true, lines: 80 });
      expect(r.content[0].text).toContain("**Game closed** (pid 424242)");
      expect(procs.signals.at(-1)).toEqual([424242, procs.clients[0].created, true]);
      expect(killPids).not.toHaveBeenCalled();
      expect(existsSync(pidInstanceFile(config.clientProfilesRoot, 424242))).toBe(true);
    }
  });

  it("a launch whose creation read failed is never stopped: the record has no created, so the client reads stale and the stop says so", async () => {
    const { config, game } = rig("stop-uncreated");
    spawned.created = null;
    await game({ action: "launch", lines: 80 });
    procs.clients = [{ pid: 424242, ppid: 1, cmd: "ArmaReforgerSteam.exe", created: Date.now() }];
    procs.alive = new Set([424242]);
    const r = await game({ action: "stop", force: true, lines: 80 });
    expect(r.content[0].text).toContain("No game client started by this MCP is running.");
    expect(r.content[0].text).toContain("with an incomplete launch record, left alone (pid 424242)");
    expect(procs.signals).toEqual([]);
    expect(killPids).not.toHaveBeenCalled();
    expect(procs.alive.has(424242)).toBe(true);
    expect(existsSync(pidInstanceFile(config.clientProfilesRoot, 424242))).toBe(true);
  });

  it("adoptOrphans names a client an ended MCP session launched with an MCP profile or with userProfile with its PID and never ends it; without it the client is named the same way", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal !== 0) return (procs.alive.delete(pid as number), true);
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    onTestFinished(() => kill.mockRestore());
    for (const userProfile of [false, true]) {
      const { config, game, gameRoot } = rig(userProfile ? "orphan-user" : "orphan");
      const profile = join(gameRoot, "20250101-000001");
      if (!userProfile) mkdirSync(profile, { recursive: true });
      const started = Date.now();
      writeInstance(pidInstanceFile(config.clientProfilesRoot, 555), {
        kind: "client", name: "default", pid: 555, ownerPid: 999_999, ownerStartedAt: started - 60_000, startedAt: started, created: started, exe: "ArmaReforgerSteam.exe", netApiPort: config.workbenchPort, ...(userProfile ? {} : { profileDir: profile }),
      });
      procs.clients = [{ pid: 555, ppid: 1, cmd: `ArmaReforgerSteam.exe${userProfile ? "" : ` -profile "${profile}"`}`, created: started }];
      procs.alive = new Set([555]);
      for (const force of [false, true]) {
        const byDefault = await game({ action: "stop", force, lines: 80 });
        expect(byDefault.content[0].text).toBe("No game client started by this MCP is running.\nNot ended (a process of an ended MCP session): pid 555. End it by hand.");
        expect(procs.alive.has(555)).toBe(true);
        const named = await game({ action: "stop", adoptOrphans: true, force, lines: 80 });
        expect(named.content[0].text).toBe("No game client started by this MCP is running.\nNot ended (a process of an ended MCP session): pid 555. End it by hand.");
        expect(named.isError).toBe(true);
      }
      expect(procs.alive.has(555)).toBe(true);
      expect(kill.mock.calls.filter(([p]) => p === 555)).toEqual([]);
      expect(killPids).not.toHaveBeenCalled();
      expect(existsSync(pidInstanceFile(config.clientProfilesRoot, 555))).toBe(true);
    }
  });
});

describe("log_read and log_watch accept a log under the MCP client profile", () => {
  it("reads a console.log in a launch profile's logs and still refuses a path outside every allowed root", async () => {
    const { config, base, gameRoot } = rig("d5");
    const log = putLog(join(gameRoot, "20250101-000001", "logs"), "logs_2025-01-01_00-00-01", "12:00:00.000 DEFAULT      : MCP-PROFILE-LOG\r\n");
    const outside = putLog(join(base, "elsewhere"), "logs_2025-01-01_00-00-01", "OUTSIDE\r\n");
    const read = tool(registerLogRead, config);
    const watch = tool(registerLogWatch, config);
    const ok = await read({ path: log, from: "start" });
    expect(ok.isError).toBeUndefined();
    expect(ok.content[0].text).toContain("MCP-PROFILE-LOG");
    const scanned = await watch({ action: "scan", source: "path", path: log, from: "start" });
    expect(scanned.isError).toBeUndefined();
    for (const r of [await read({ path: outside }), await watch({ action: "scan", source: "path", path: outside })]) {
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("Path is not under an allowed log root");
    }
  });
});

describe("the named client log sources follow the launch profile", () => {
  const LINE = (word: string) => `12:00:00.000 DEFAULT      : ${word}\r\n`;
  const inJson = (p: string) => JSON.stringify(p).slice(1, -1);
  function fixture(name: string) {
    const r = rig(name);
    const user = putLog(r.userLogs, "logs_2025-01-01_00-00-00", LINE("USER-OLD"), 60);
    const mcp = putLog(join(r.gameRoot, "20250101-000001", "logs"), "logs_2025-01-01_00-00-01", LINE("MCP-PROFILE"), 30);
    const newerUser = () => putLog(r.userLogs, "logs_2025-01-01_00-00-02", LINE("USER-NEWER"), -60);
    return { ...r, user, mcp, newerUser };
  }

  it("log_watch source=client scans the newest client session, and wait with newerThan finds one that appears in a launch profile", async () => {
    const { config, gameRoot, user: oldUser, mcp, newerUser } = fixture("f1-watch");
    const watch = tool(registerLogWatch, config);
    const scan = async () => (await watch({ action: "scan", source: "client", instance: "default", file: "console", from: "start", maxRows: 200, timeoutSec: 60 })).content[0].text;
    expect(await scan()).toContain(inJson(mcp));

    const launch = Date.now();
    expect(statSync(dirname(oldUser)).mtimeMs).toBeLessThan(launch);
    expect(statSync(dirname(mcp)).mtimeMs).toBeLessThan(launch);
    const appears = join(gameRoot, "20250101-000002", "logs");
    let made = "";
    procs.alive = { has: () => {
      if (!made) {
        made = putLog(appears, "logs_2025-01-01_00-00-03", LINE("READY"));
        const t = new Date(launch + 1000);
        utimesSync(dirname(made), t, t);
      }
      return true;
    } } as unknown as Set<number>;
    const w = (await watch({ action: "wait", source: "client", instance: "default", file: "console", newerThan: launch, patterns: [{ name: "ready", regex: "READY" }], match: "any", pid: 1, timeoutSec: 5 })).content[0].text;
    expect(w).toMatch(/^matched: ready/);
    expect(w).toContain(inJson(made));
    expect(statSync(dirname(made)).mtimeMs).toBeGreaterThan(launch);

    const user = newerUser();
    expect(await scan()).toContain(inJson(user));
  });

  it("log_read source=game reads the newest client session, finds a named session in either place, and a newer user session wins", async () => {
    const { config, user, newerUser } = fixture("f1-read");
    const read = tool(registerLogRead, config);
    const page = async (extra: Record<string, unknown> = {}) => (await read({ source: "game", file: "console", from: "start", caseSensitive: false, limit: 200, ...extra })).content[0].text;
    expect(await page()).toContain("MCP-PROFILE");
    expect(await page({ session: "logs_2025-01-01_00-00-00" })).toContain(user);
    expect(await page({ session: "logs_1999-01-01_00-00-00" })).toMatch(/^Unknown session "logs_1999-01-01_00-00-00"/);
    newerUser();
    expect(await page()).toContain("USER-NEWER");
  });

  it("log_sessions lists the game sessions of the launch profiles and the user's profile, newest first, each with its folder", async () => {
    const { config, user, mcp, newerUser } = fixture("f1-sessions");
    let sessions!: (a: Record<string, unknown>) => Promise<Result>;
    registerLogRead({ registerTool: (n: string, _d: unknown, h: typeof sessions) => { if (n === "log_sessions") sessions = h; } } as unknown as McpServer, config);
    const game = async () => {
      const out = JSON.parse((await sessions({ limit: 5 })).content[0].text.split("```json\n")[1].split("\n```")[0]) as { source: string; sessions: { name: string; dir: string }[] }[];
      return out.find((x) => x.source === "game")!.sessions.map((s) => s.dir);
    };
    expect(await game()).toEqual([resolve(mcp, ".."), resolve(user, "..")]);
    const newer = newerUser();
    expect((await game())[0]).toBe(resolve(newer, ".."));
  });

  it("script_errors source=game summarizes the newest client session, and a newer user session wins", async () => {
    const { config, gameRoot, userLogs } = rig("f1-errors");
    putLog(userLogs, "logs_2025-01-01_00-00-00", VME.replace("NULL pointer", "USER-OLD"), 60);
    putLog(join(gameRoot, "20250101-000001", "logs"), "logs_2025-01-01_00-00-01", VME.replace("NULL pointer", "MCP-PROFILE"), 30);
    const errors = tool(registerScriptErrors, config);
    const run = async () => (await errors({ source: "game", sessions: 1, limit: 15, frames: 5 })).content[0].text;
    expect(await run()).toContain("Reason: MCP-PROFILE");
    putLog(userLogs, "logs_2025-01-01_00-00-02", VME.replace("NULL pointer", "USER-NEWER"), -60);
    expect(await run()).toContain("Reason: USER-NEWER");
  });
});
