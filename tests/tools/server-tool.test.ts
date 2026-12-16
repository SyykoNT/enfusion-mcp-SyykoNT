import { afterAll, afterEach, beforeEach, describe, it, expect, onTestFinished, vi } from "vitest";
import { appendFileSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, readFileSync, existsSync, statSync, symlinkSync, truncateSync, utimesSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { sparseFile } from "../helpers/sparse-file.js";
import { openSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MCP_HOME, SERVER_DOWNLOAD_DIR, type Config } from "../../src/config.js";
import { registerServer, unpack } from "../../src/tools/server.js";
import { isAlive, killPids, limitProcess, processInfo, serverProcesses, sleep, spawnDetached } from "../../src/utils/process.js";
import { INSTANCE_FILE, OWNER } from "../../src/utils/instances.js";
import { MISSION_ROOT, SETTLE_MS } from "../../src/tools/mission-server.js";

const home = await vi.hoisted(async () => {
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-srv-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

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

vi.mock("../../src/utils/generic-proc.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/generic-proc.js")>()),
  takeGameStart: (await import("../helpers/game-start.js")).fakeStart,
  gameCollision: async () => undefined,
}));


const PROC_WATCH_DIR = join(home, ".enfusion-mcp", "watch", "proc");
const osState = vi.hoisted(() => ({ platform: "win32" }));
vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  const stubs = { availableParallelism: () => 16, platform: () => osState.platform };
  return { ...actual, ...stubs, default: { ...actual, ...stubs } };
});

const spawned = vi.hoisted(() => ({ exe: "ArmaReforgerServer.exe", created: 1_761_890_000_000 as number | undefined }));
vi.mock("../../src/utils/process.js", async (importActual) => {
  const mocks = {
  ...(await importActual<typeof import("../../src/utils/process.js")>()),
  spawnDetached: vi.fn((exe: string, _a?: string[], _c?: string, _l?: string, id?: { created?: number }) => {
    spawned.exe = exe;
    if (id && spawned.created !== undefined) id.created = spawned.created;
    return 424242;
  }),
  serverProcesses: vi.fn(() => []),
  launchProcessSnapshot: async () => [],
  findPids: vi.fn(() => []),
  isAlive: vi.fn(() => false),
  processInfo: vi.fn((pid: number) => ({ pid, ppid: 1, cmd: `"${spawned.exe}" -x`, created: spawned.created ?? 1_761_890_000_000 })),
  sleep: vi.fn(async () => {}),
  limitProcess: vi.fn(() => true),
  killPids: vi.fn(),
  };
  return mocks;
});

const root = mkdtempSync(join(tmpdir(), "emcp-srv-"));
const config = {
  projectPath: join(root, "projects"),
  gamePath: join(root, "game"),
  workbenchPath: join(root, "tools"),
  serverPath: join(root, "server"),
  steamcmdPath: join(root, "steamcmd"),
  serverProfilePath: join(root, "profile"),
  packedPath: join(root, "packed"),
} as Config;
mkdirSync(config.gamePath, { recursive: true });

function serverInstall(dir: string, baseGame = true) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, process.platform === "win32" ? "ArmaReforgerServer.exe" : "ArmaReforgerServer"), "");
  if (baseGame) {
    mkdirSync(join(dir, "addons", "data"), { recursive: true });
    writeFileSync(join(dir, "addons", "data", "ArmaReforger.gproj"), 'GameProject {\n ID "ArmaReforger"\n GUID "58D0FB3206B6F859"\n}\n');
  }
}

const NOT_THE_SPAWNED = [["X2: created 1 s after the recorded time", 1000], ["X3: created 1 ms after the recorded time", 1], ["created 60 s after the recorded time", 60_000], ["X4: the creation time could not be read at the spawn", null]] as const;
function notTheSpawned(delta: number | null) {
  const read = spawned.created;
  vi.mocked(spawnDetached).mockImplementationOnce((exe, _a, _c, _l, id) => {
    spawned.exe = exe;
    if (delta !== null) id!.created = read;
    return 424242;
  });
  vi.mocked(processInfo).mockImplementation((pid) => ({ pid, ppid: 1, cmd: `"${spawned.exe}" -x`, created: read! + (delta ?? 0) }));
  onTestFinished(() => void vi.mocked(processInfo).mockImplementation((pid) => ({ pid, ppid: 1, cmd: `"${spawned.exe}" -x`, created: spawned.created ?? 1_761_890_000_000 })));
}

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
type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
let tool!: Handler;
registerServer({ registerTool: (_n: string, _d: unknown, h: Handler) => { tool = h; } } as unknown as McpServer, config);

describe("server config", () => {
  it("writes the MCP's own server.json, also over an earlier one", async () => {
    expect((await tool({ action: "config", name: "A" })).isError).toBeFalsy();
    expect((await tool({ action: "config", name: "B" })).isError).toBeFalsy();
    expect(JSON.parse(readFileSync(join(config.serverProfilePath, "server.json"), "utf-8")).game.name).toBe("B");
  });

  it("bindAddress binds the game, A2S and RCON sockets; the schema refuses anything but dotted IPv4", async () => {
    const p = join(root, "bind", "server.json");
    expect((await tool({ action: "config", configPath: p, rconPassword: "pw", bindAddress: "127.0.0.1" })).isError).toBeFalsy();
    const cfg = JSON.parse(readFileSync(p, "utf-8"));
    expect([cfg.bindAddress, cfg.a2s.address, cfg.rcon.address]).toEqual(["127.0.0.1", "127.0.0.1", "127.0.0.1"]);
    let def!: { inputSchema: Record<string, import("zod").ZodTypeAny> };
    registerServer({ registerTool: (_n: string, d: typeof def) => { def = d; } } as unknown as McpServer, config);
    for (const bad of ["localhost", "256.1.1.1", "1.2.3"]) expect(def.inputSchema.bindAddress.safeParse(bad).success, bad).toBe(false);
    expect(def.inputSchema.bindAddress.safeParse("127.0.0.1").success).toBe(true);
  });

  it("writes a new file at configPath", async () => {
    const p = join(root, "new", "server.json");
    expect((await tool({ action: "config", configPath: p })).isError).toBeFalsy();
    expect(existsSync(p)).toBe(true);
  });

  it("never overwrites another existing server.json (config or start)", async () => {
    const p = join(root, "mine.json");
    writeFileSync(p, "{\"mine\":true}");
    for (const action of ["config", "start"]) {
      const r = await tool({ action, configPath: p, scenarioId: "{ECC61978EDCC2B5A}Missions/23_Campaign.conf" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/not written.*already exists/);
    }
    expect(readFileSync(p, "utf-8")).toBe("{\"mine\":true}");
  });

  it("refuses a new file inside a protected addon", async () => {
    const crf = join(root, "projects", "Coalition-Reforger-Framework");
    mkdirSync(crf, { recursive: true });
    writeFileSync(join(crf, "addon.gproj"), 'GameProject {\n ID "CRF"\n GUID "5EB3564A02CE294F"\n}\n');
    const p = join(crf, "Configs", "server.json");
    let h!: Handler;
    registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, { ...config, protectedAddons: ["5EB3564A02CE294F"] } as Config);
    const r = await h({ action: "config", configPath: p });
    expect(r.content[0].text).toMatch(/not written.*protected addon/);
    expect(existsSync(p)).toBe(false);
  });

  it("keeps the line endings of its own CRLF server.json", async () => {
    writeFileSync(join(config.serverProfilePath, "server.json"), "{\r\n}\r\n");
    expect((await tool({ action: "config", name: "C" })).isError).toBeFalsy();
    const text = readFileSync(join(config.serverProfilePath, "server.json"), "latin1");
    expect(text).toContain("\r\n");
    expect(text).not.toMatch(/[^\r]\n/);
  });

  it("refuses its own server.json when the profile folder leads into a protected addon", async () => {
    const locked = join(root, "projects", "LockedProfile");
    mkdirSync(join(locked, "Profile"), { recursive: true });
    writeFileSync(join(locked, "addon.gproj"), 'GameProject {\n ID "Locked"\n GUID "EEEEEEEEEEEEEEEE"\n}\n');
    const link = join(root, "profile-link");
    try { symlinkSync(join(locked, "Profile"), link, "junction"); } catch { return; }
    let h!: Handler;
    registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, { ...config, serverProfilePath: link, protectedAddons: ["EEEEEEEEEEEEEEEE"] } as Config);
    const r = await h({ action: "config" });
    expect(r.content[0].text).toMatch(/not written.*protected addon/);
    expect(existsSync(join(locked, "Profile", "server.json"))).toBe(false);
  });

  it("says a path it cannot read is a network share or device path, or unreadable, not inside itself", async () => {
    const p = join(root, "bad\0folder", "server.json");
    const r = await tool({ action: "config", configPath: p });
    expect(r.content[0].text).toContain(`not written**: ${p} is a network share or device path, or cannot be read.`);
    expect(r.content[0].text).not.toContain("is inside");
  });

  it("refuses its own server.json inside a folder listed in ENFUSION_FORBIDDEN_DIRS (config and start)", async () => {
    const own = join(config.serverProfilePath, "server.json");
    mkdirSync(config.serverProfilePath, { recursive: true });
    writeFileSync(own, "{\"mine\":true}");
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", config.serverProfilePath);
    try {
      for (const action of ["config", "start"]) {
        const r = await tool({ action, name: "X" });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toMatch(/(not written|not started).*is inside/);
      }
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readFileSync(own, "utf-8")).toBe("{\"mine\":true}");
  });

  it("refuses a new file inside the game install", async () => {
    const p = join(config.gamePath, "server.json");
    const r = await tool({ action: "config", configPath: p });
    expect(r.content[0].text).toMatch(/not written.*is inside/);
    expect(existsSync(p)).toBe(false);
  });
});

describe("server install/update", () => {
  it.each(["serverPath", "steamcmdPath"] as const)("refuses a relative %s before anything is downloaded", async (key) => {
    const cfg = { ...config, serverPath: join(root, "rel", "server"), steamcmdPath: join(root, "rel", "steamcmd"), [key]: "relative-dir" } as Config;
    let h!: Handler;
    registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, cfg);
    const download = vi.fn(async () => { throw new Error("no download in tests"); });
    vi.stubGlobal("fetch", download);
    try {
      const r = await h({ action: "install" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("relative-dir is not an absolute path");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(download).not.toHaveBeenCalled();
    expect(existsSync(join(root, "rel"))).toBe(false);
  });

  it.each(["serverPath", "steamcmdPath"] as const)("refuses when the %s is inside ENFUSION_FORBIDDEN_DIRS", async (key) => {
    const cfg = { ...config, serverPath: join(root, "fb", "server"), steamcmdPath: join(root, "fb", "steamcmd") } as Config;
    let h!: Handler;
    registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, cfg);
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", `${join(root, "elsewhere")},${cfg[key]}`);
    const download = vi.fn(async () => { throw new Error("no download in tests"); });
    vi.stubGlobal("fetch", download);
    try {
      for (const action of ["install", "update"]) {
        const r = await h({ action });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toContain(`${cfg[key]} is inside`);
      }
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
    expect(download).not.toHaveBeenCalled();
    expect(existsSync(join(root, "fb"))).toBe(false);
  });

  it("refuses a server path inside Steam's own steamapps/common", async () => {
    const steam = { ...config, serverPath: join(root, "steamapps", "common", "Arma Reforger Server"), steamcmdPath: join(root, "steamcmd-x") } as Config;
    let h!: Handler;
    registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, steam);
    for (const action of ["install", "update"]) {
      const r = await h({ action });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(`set ENFUSION_SERVER_PATH to a folder of its own for SteamCMD, for example ${join(MCP_HOME, "server")}`);
    }
    expect(existsSync(steam.steamcmdPath)).toBe(false);
  });

  it("replaces a leftover SteamCMD archive over 2 GiB", async () => {
    const cfg = { ...config, serverPath: join(root, "srv-big"), steamcmdPath: join(root, "steamcmd-big") } as Config;
    const archive = join(cfg.steamcmdPath, process.platform === "win32" ? "steamcmd.zip" : "steamcmd.tar.gz");
    mkdirSync(cfg.steamcmdPath, { recursive: true });
    writeFileSync(archive, "");
    truncateSync(archive, 2 ** 31);
    vi.stubGlobal("fetch", async () => new Response("not an archive"));
    onTestFinished(() => void vi.unstubAllGlobals());
    let h!: Handler;
    registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, cfg);
    expect((await h({ action: "install" })).isError).toBe(true);
    expect(statSync(archive).size).toBe("not an archive".length);
  });
});

describe("unpack", () => {
  it.runIf(process.platform === "win32")("extracts a zip into a path with an apostrophe", () => {
    const src = join(root, "zipsrc");
    mkdirSync(src);
    writeFileSync(join(src, "steamcmd.exe"), "x");
    const archive = join(root, "steamcmd.zip");
    execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-a", "-cf", archive, "-C", src, "steamcmd.exe"]);
    const dest = join(root, "O'Neil", "steamcmd");
    mkdirSync(dest, { recursive: true });
    unpack(archive, dest);
    expect(readFileSync(join(dest, "steamcmd.exe"), "utf-8")).toBe("x");
  });
});

describe("server start ports", () => {
  const cfg = { ...config, serverPath: join(root, "srv2"), serverProfilePath: join(root, "prof2"), packedPath: join(root, "packed2") } as Config;
  serverInstall(cfg.serverPath);
  mkdirSync(join(cfg.packedPath, "TestAddon"), { recursive: true });
  writeFileSync(join(cfg.packedPath, "TestAddon", "data.pak"), "");
  writeFileSync(join(cfg.packedPath, "TestAddon", "addon.gproj"), "GameProject {\n ID \"TestAddon\"\n GUID \"1111111111111111\"\n}\n");
  let h!: Handler;
  registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, cfg);

  it("-server mode binds 127.0.0.1 with -addr and prints that port", async () => {
    const t = (await h({ action: "start", addons: ["TestAddon"], scenarioId: "{ECC61978EDCC2B5A}Missions/23_Campaign.conf", port: 2302 })).content[0].text;
    expect(t).toContain("-addr 127.0.0.1:2302");
    expect(t).toContain("-disableCrashReporter");
    expect(t).not.toContain("-bindPort");
    expect(t).toContain("connect=127.0.0.1:2302");
  });

  it("-config mode prints server.json's bindPort", async () => {
    mkdirSync(cfg.serverProfilePath, { recursive: true });
    writeFileSync(join(cfg.serverProfilePath, "server.json"), JSON.stringify({ bindPort: 2402, game: {} }));
    const t = (await h({ action: "start" })).content[0].text;
    expect(t).toContain("connect=127.0.0.1:2402");
  });

  it("refuses start options an existing server.json would override, naming both values; nothing written or spawned", async () => {
    mkdirSync(cfg.serverProfilePath, { recursive: true });
    const own = join(cfg.serverProfilePath, "server.json");
    const before = JSON.stringify({ bindAddress: "0.0.0.0", bindPort: 2001, game: { mods: [] } });
    writeFileSync(own, before);
    vi.mocked(spawnDetached).mockClear();
    const r = await h({ action: "start", bindAddress: "127.0.0.1", port: 2412, workshopMods: [{ modId: "ABC" }], password: "pw" });
    expect(r.isError).toBe(true);
    const t = r.content[0].text;
    expect(t).toMatch(/^\*\*Server not started\*\*: these start options would be ignored/);
    expect(t).toContain('bindAddress: given "127.0.0.1", server.json has "0.0.0.0"');
    expect(t).toContain("port: given 2412, server.json has 2001");
    expect(t).toContain('workshopMods: given [{"modId":"ABC"}], server.json has []');
    expect(t).toContain("password: given (set), server.json has (not set)");
    expect(t).not.toContain('"pw"');
    expect(readFileSync(own, "utf-8")).toBe(before);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect((await h({ action: "start", port: 2001 })).content[0].text).not.toContain("would be ignored");
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it("refuses options -server mode ignores with local addons, also when a new server.json is written", async () => {
    mkdirSync(cfg.serverProfilePath, { recursive: true });
    const own = join(cfg.serverProfilePath, "server.json");
    writeFileSync(own, JSON.stringify({ bindPort: 2001, game: {} }));
    vi.mocked(spawnDetached).mockClear();
    const r = await h({ action: "start", addons: ["TestAddon"], scenarioId: "{ECC61978EDCC2B5A}Missions/23_Campaign.conf", name: "N", bindAddress: "0.0.0.0", maxPlayers: 4 });
    expect(r.isError).toBe(true);
    const t = r.content[0].text;
    expect(t).toContain('bindAddress: given "0.0.0.0", -server mode binds "127.0.0.1"');
    expect(t).toContain('name: given "N", -server mode does not use it');
    expect(t).toContain("maxPlayers: given 4, -server mode does not use it");
    expect(readFileSync(own, "utf-8")).toBe(JSON.stringify({ bindPort: 2001, game: {} }));
    expect(spawnDetached).not.toHaveBeenCalled();
    expect((await h({ action: "start", addons: ["TestAddon"], scenarioId: "{ECC61978EDCC2B5A}Missions/23_Campaign.conf", bindAddress: "127.0.0.1", port: 2303 })).content[0].text).not.toContain("would be ignored");
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it("refuses an old packed build whose GUID is not the project's, and spawns nothing", async () => {
    const projects = join(root, "guid-projects");
    mkdirSync(join(projects, "TestAddon"), { recursive: true });
    writeFileSync(join(projects, "TestAddon", "addon.gproj"), "GameProject {\n ID \"TestAddon\"\n GUID \"BBBBBBBBBBBBBBBB\" // kept\n}\n");
    let g!: Handler;
    registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { g = f; } } as unknown as McpServer, { ...cfg, projectPath: projects } as Config);
    vi.mocked(spawnDetached).mockClear();
    const r = await g({ action: "start", addons: ["TestAddon"], scenarioId: "{ECC61978EDCC2B5A}Missions/23_Campaign.conf" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("1111111111111111");
    expect(r.content[0].text).toContain("BBBBBBBBBBBBBBBB");
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it("refuses a start whose server profile is relative or inside a protected addon, also in -server mode", async () => {
    const locked = join(root, "projects", "LockedStart");
    mkdirSync(join(locked, "Profile"), { recursive: true });
    writeFileSync(join(locked, "addon.gproj"), 'GameProject {\n ID "LockedStart"\n GUID "DDDDDDDDDDDDDDDD"\n}\n');
    vi.mocked(spawnDetached).mockClear();
    for (const [profile, says] of [[join(locked, "Profile"), "protected addon"], ["TestProfile", "not an absolute path"], ...(process.platform === "win32" ? [["\\Projects\\Profile", "not an absolute path"], ["///Projects/Profile", "not an absolute path"], ["//Projects/", "not an absolute path"], ["\\\\?\\UNC\\Projects", "not an absolute path"]] : [])]) {
      let g!: Handler;
      registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { g = f; } } as unknown as McpServer, { ...cfg, serverProfilePath: profile, protectedAddons: ["LockedStart"] } as Config);
      const r = await g({ action: "start", addons: ["TestAddon"], scenarioId: "{ECC61978EDCC2B5A}Missions/23_Campaign.conf" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(says);
    }
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(readdirSync(join(locked, "Profile"))).toEqual([]);
  });

  it("-server mode leaves an existing server.json as it is", async () => {
    mkdirSync(cfg.serverProfilePath, { recursive: true });
    const own = join(cfg.serverProfilePath, "server.json");
    const before = JSON.stringify({ bindPort: 2402, game: { password: "secret" } });
    writeFileSync(own, before);
    vi.mocked(spawnDetached).mockClear();
    const t = (await h({ action: "start", addons: ["TestAddon"], scenarioId: "{ECC61978EDCC2B5A}Missions/23_Campaign.conf" })).content[0].text;
    expect(t).toContain("-addr 127.0.0.1:2402");
    expect(readFileSync(own, "utf-8")).toBe(before);
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it("refuses a start whose server profile or download folder is listed in ENFUSION_FORBIDDEN_DIRS", async () => {
    mkdirSync(cfg.serverProfilePath, { recursive: true });
    writeFileSync(join(cfg.serverProfilePath, "server.json"), JSON.stringify({ bindPort: 2402, game: {} }));
    vi.mocked(spawnDetached).mockClear();
    for (const dir of [cfg.serverProfilePath, SERVER_DOWNLOAD_DIR]) {
      vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", dir);
      try {
        const r = await h({ action: "start" });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toContain(`${dir} is inside ${dir} (ENFUSION_FORBIDDEN_DIRS)`);
      } finally {
        vi.unstubAllEnvs();
      }
    }
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it("compares bindAddress with every socket of server.json and Workshop mods without key order", async () => {
    mkdirSync(cfg.serverProfilePath, { recursive: true });
    writeFileSync(join(cfg.serverProfilePath, "server.json"), JSON.stringify({ bindAddress: "127.0.0.1", bindPort: 2001, a2s: { address: "127.0.0.1" }, rcon: { address: "0.0.0.0" }, game: { mods: [{ name: "Map", modId: "ABC" }] } }));
    vi.mocked(spawnDetached).mockClear();
    const r = await h({ action: "start", bindAddress: "127.0.0.1" });
    expect(r.content[0].text).toContain('bindAddress: given "127.0.0.1", server.json has ["127.0.0.1","0.0.0.0"]');
    writeFileSync(join(cfg.serverProfilePath, "server.json"), JSON.stringify({ bindPort: 2001, a2s: { address: "127.0.0.1" }, game: {} }));
    expect((await h({ action: "start", bindAddress: "127.0.0.1" })).content[0].text).toContain('server.json has ["0.0.0.0","127.0.0.1"]');
    writeFileSync(join(cfg.serverProfilePath, "server.json"), JSON.stringify({ bindAddress: "127.0.0.1", bindPort: 2001, rcon: { address: null }, game: {} }));
    expect((await h({ action: "start", bindAddress: "127.0.0.1" })).content[0].text).toContain('server.json has ["127.0.0.1",null]');
    rmSync(join(cfg.packedPath, "TestAddon", "addon.gproj"));
    writeFileSync(join(cfg.packedPath, "TestAddon", "addon.gproj"), "GameProject {\n ID \"TestAddon\"\n /* GUID \"1111111111111111\" */\n}\n");
    try {
      expect((await h({ action: "start", addons: ["TestAddon"], scenarioId: "{ECC61978EDCC2B5A}Missions/23_Campaign.conf" })).content[0].text).toContain("has no readable GUID");
      writeFileSync(join(cfg.packedPath, "TestAddon", "addon.gproj"), "GameProject {\n ID \"TestAddon\"\n GUID \",\"\n}\n");
      expect((await h({ action: "start", addons: ["TestAddon"], scenarioId: "{ECC61978EDCC2B5A}Missions/23_Campaign.conf" })).content[0].text).toContain("has no readable GUID");
    } finally {
      writeFileSync(join(cfg.packedPath, "TestAddon", "addon.gproj"), "GameProject {\n ID \"TestAddon\"\n GUID \"1111111111111111\"\n}\n");
    }
    writeFileSync(join(cfg.serverProfilePath, "server.json"), JSON.stringify({ bindAddress: "127.0.0.1", bindPort: 2001, a2s: { address: "127.0.0.1" }, rcon: { address: "0.0.0.0" }, game: { mods: [{ name: "Map", modId: "ABC" }] } }));
    expect((await h({ action: "start", workshopMods: [{ modId: "ABC", name: "Map" }] })).content[0].text).not.toContain("would be ignored");
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it("regenerating a CRLF server.json on start keeps CRLF", async () => {
    mkdirSync(cfg.serverProfilePath, { recursive: true });
    writeFileSync(join(cfg.serverProfilePath, "server.json"), JSON.stringify({ bindPort: 2402, game: {} }, null, 2).replace(/\n/g, "\r\n"));
    await h({ action: "start", name: "Updated" });
    const text = readFileSync(join(cfg.serverProfilePath, "server.json"), "latin1");
    expect(text).toContain("Updated");
    expect(text).not.toMatch(/[^\r]\n/);
  });

  it.each([{ mode: "config", addons: [] }, { mode: "local", addons: ["TestAddon"] }])("I14: a server install without base game data never spawns ($mode)", async ({ addons }) => {
    const serverPath = join(root, "missing-base");
    serverInstall(serverPath, false);
    let launch!: Handler;
    registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { launch = f; } } as unknown as McpServer, { ...cfg, serverPath });
    vi.mocked(spawnDetached).mockClear();
    const r = await launch({ action: "start", addons, scenarioId: "{ECC61978EDCC2B5A}Missions/23_Campaign.conf" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Missing 58D0FB3206B6F859");
    expect(r.content[0].text).toContain(`${join(serverPath, "addons")}: not found`);
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it("refuses the flags the tool sets, and the Workshop repair switches, in extraArgs; nothing is spawned", async () => {
    vi.mocked(spawnDetached).mockClear();
    const forms = ["-config", "-server", "-addonsDir", "-addons", "-addr", "-addonsRepair", "-addonsVerify",
      "-CONFIG", "--Server", "/addonsdir", "-ADDONS=x", "-addr:127.0.0.1:1", "-ADDONSREPAIR", "–addonsVerify", "​-addonsRepair"];
    for (const form of forms) {
      const r = await h({ action: "start", extraArgs: [form, "x"] });
      expect(r.isError, form).toBe(true);
      expect(r.content[0].text, form).toContain("extraArgs may not contain");
      expect(r.content[0].text, form).toMatch(/-config or -server, -addr, -addonsDir, -addons and -addonDownloadDir/);
    }
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it("-config mode and -server mode both pass -addonDownloadDir with the downloads folder, and create it", async () => {
    mkdirSync(cfg.serverProfilePath, { recursive: true });
    writeFileSync(join(cfg.serverProfilePath, "server.json"), JSON.stringify({ bindPort: 2402, game: {} }));
    const starts: Record<string, unknown>[] = [{ action: "start" }, { action: "start", addons: ["TestAddon"], scenarioId: "{ECC61978EDCC2B5A}Missions/23_Campaign.conf" }];
    for (const start of starts) {
      rmSync(SERVER_DOWNLOAD_DIR, { recursive: true, force: true });
      vi.mocked(spawnDetached).mockClear();
      await h(start);
      const argv = vi.mocked(spawnDetached).mock.calls[0][1];
      expect(argv[argv.indexOf("-addonDownloadDir") + 1]).toBe(SERVER_DOWNLOAD_DIR);
      expect(argv).toContain(start.addons ? "-server" : "-config");
      expect(existsSync(SERVER_DOWNLOAD_DIR)).toBe(true);
    }
  });

  it("W4: refuses a linked downloads folder before spawning", async () => {
    mkdirSync(cfg.serverProfilePath, { recursive: true });
    writeFileSync(join(cfg.serverProfilePath, "server.json"), JSON.stringify({ bindPort: 2402, game: {} }));
    const outside = mkdtempSync(join(home, "downloads-target-"));
    writeFileSync(join(outside, "keep.txt"), "keep");
    rmSync(SERVER_DOWNLOAD_DIR, { recursive: true, force: true });
    mkdirSync(MCP_HOME, { recursive: true });
    symlinkSync(outside, SERVER_DOWNLOAD_DIR, "junction");
    onTestFinished(() => rmSync(SERVER_DOWNLOAD_DIR, { recursive: true, force: true }));
    vi.mocked(spawnDetached).mockClear();
    const r = await h({ action: "start" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${SERVER_DOWNLOAD_DIR} is a junction`);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
    expect(readFileSync(join(outside, "keep.txt"), "utf-8")).toBe("keep");
  });

  it("the description sends Mission Header runs to mission_server; extraArgs names the refusals", () => {
    let def!: { description: string; inputSchema: { extraArgs: { description?: string } } };
    registerServer({ registerTool: (_n: string, d: typeof def) => { def = d; } } as unknown as McpServer, cfg);
    expect(def.description).toContain("For a mission on unpacked addons that needs its Mission Header, use mission_server; `server` runs packed builds or a server.json.");
    expect(def.inputSchema.extraArgs.description).toMatch(/Refused: -config, -server, -addr, -addonsDir, -addons .*-addonsRepair, -addonsVerify/);
  });
});

describe("server start and status: -noThrow once, and the script error report", () => {
  const cfg = { ...config, serverPath: join(root, "srv3"), serverProfilePath: join(root, "prof3"), packedPath: join(root, "packed3") } as Config;
  serverInstall(cfg.serverPath);
  mkdirSync(join(cfg.packedPath, "TestAddon"), { recursive: true });
  writeFileSync(join(cfg.packedPath, "TestAddon", "data.pak"), "");
  writeFileSync(join(cfg.packedPath, "TestAddon", "addon.gproj"), "GameProject {\n ID \"TestAddon\"\n GUID \"1111111111111111\"\n}\n");
  let h!: Handler;
  registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, cfg);
  const SCENARIO = "{ECC61978EDCC2B5A}Missions/23_Campaign.conf";

  const putLogs = (vme: boolean) => {
    const dir = join(cfg.serverProfilePath, "logs", "logs_2026-11-09_12-14-01");
    rmSync(join(cfg.serverProfilePath, "logs"), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "console.log"), vme ? VME_LOG : "12:00:00.000 DEFAULT      : Entered online game state.\r\n");
    if (vme) writeFileSync(join(dir, "crash.log"), CRASH_LOG);
    return dir;
  };

  it("passes -noThrow once in -config mode and in -server mode", async () => {
    for (const start of [{ action: "start" }, { action: "start", addons: ["TestAddon"], scenarioId: SCENARIO }]) {
      vi.mocked(spawnDetached).mockClear();
      await h(start);
      expect(vi.mocked(spawnDetached).mock.calls[0][1].filter((x) => x === "-noThrow")).toHaveLength(1);
    }
  });

  it("start and status print the report for the fixture, and nothing new for a clean log", async () => {
    putLogs(true);
    expectReport((await h({ action: "start" })).content[0].text);
    expectReport((await h({ action: "status" })).content[0].text);
    putLogs(false);
    expectClean((await h({ action: "start" })).content[0].text);
    expectClean((await h({ action: "status" })).content[0].text);
  });

  it("reports the server log without reading or attributing old watcher output", async () => {
    const logDir = putLogs(true);
    const sentinel = putState(join(cfg.serverProfilePath, INSTANCE_FILE), { pid: 424242 });
    onTestFinished(() => rmSync(sentinel, { force: true }));
    const paths: string[] = [];
    fsReads.paths = paths;
    const legacyReads = () => paths.filter((path) => path.startsWith(PROC_WATCH_DIR));
    try {
      const t = (await h({ action: "status" })).content[0].text;
      expectReport(t);
      expect(t).not.toMatch(/^- Process watcher|ended after a VM exception/m);
      expect(paths).toContain(join(logDir, "crash.log"));
      expect(paths).toContain(join(cfg.steamcmdPath, "install-server.log"));
      expect(legacyReads()).toEqual([]);

      let control!: Handler;
      registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { control = f; } } as unknown as McpServer,
        { ...cfg, steamcmdPath: PROC_WATCH_DIR });
      await control({ action: "status" });
      expect(legacyReads()).toContain(join(PROC_WATCH_DIR, "install-server.log"));
    } finally {
      fsReads.paths = undefined;
    }
  });

  it("logs reads only the tail of a 2 GB console log, and a runaway filter fails fast instead of hanging", async () => {
    const dir = join(cfg.serverProfilePath, "logs", "logs_2026-11-09_14-00-00");
    rmSync(join(cfg.serverProfilePath, "logs"), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const log = sparseFile(join(dir, "console.log"), 2 * 1024 ** 3);
    try {
      const fd = openSync(log, "r+");
      const end = Buffer.from("\n14:00:00.000 DEFAULT      : aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!\n");
      writeSync(fd, end, 0, end.length, 2 * 1024 ** 3 - end.length);
      closeSync(fd);
      const t0 = Date.now();
      expect((await h({ action: "logs", lines: 1 })).content[0].text).toContain("aaaa!");
      expect(Date.now() - t0).toBeLessThan(2000);
      const slow = await h({ action: "logs", lines: 1, filter: ": (a+)+$" });
      expect(slow.isError).toBe(true);
      expect(slow.content[0].text).toMatch(/ran past \d+ ms/);
      expect(Date.now() - t0).toBeLessThan(6000);
    } finally {
      rmSync(log, { force: true });
    }
  });

  it("a closing fence inside the console tail cannot close the reply's code block, in start and in logs", async () => {
    const dir = join(cfg.serverProfilePath, "logs", "logs_2026-11-09_13-00-00");
    rmSync(join(cfg.serverProfilePath, "logs"), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "console.log"), "13:00:00.000 DEFAULT      : first\r\n13:00:01.000 DEFAULT      : ``` **not bold** [link](x)\r\n");
    for (const reply of [await h({ action: "start" }), await h({ action: "logs", lines: 5 })]) {
      const t = reply.content[0].text;
      expect(t).toContain("''' **not bold** [link](x)");
      expect(t.match(/```/g)).toHaveLength(2);
    }
  });

  it("a closing fence inside the install log tail cannot close the status reply's code block", async () => {
    const log = join(cfg.steamcmdPath, "install-server.log");
    mkdirSync(cfg.steamcmdPath, { recursive: true });
    writeFileSync(log, "Update state\r\n``` **not bold** [link](x)\r\nSuccess\r\n");
    try {
      const t = (await h({ action: "status" })).content[0].text;
      expect(t).toContain("Install log (last lines):\n```\nUpdate state\n''' **not bold** [link](x)\nSuccess\n");
      expect(t.match(/```/g)).toHaveLength(2);
    } finally {
      rmSync(log, { force: true });
    }
  });

  it("the description says every server runs with -noThrow and the replies report script exceptions", () => {
    let def!: { description: string };
    registerServer({ registerTool: (_n: string, d: typeof def) => { def = d; } } as unknown as McpServer, cfg);
    expect(def.description).toMatch(/runs with -noThrow.*report the run's script exceptions/);
  });
});

let stateSeq = 0;
function putState(instance: string, over: Record<string, unknown> = {}) {
  const s = {
    pid: 31820, kind: "server", instance, ownerPid: 99999, watcherPid: 4242, state: "ended_vme", since: Date.now(), samples: 3, updated: Date.now(),
    dialog: { title: "Virtual machine exception", text: "NULL pointer to instance" }, saved: "C:\\crash\\server_x", ...over,
  };
  mkdirSync(PROC_WATCH_DIR, { recursive: true });
  const file = join(PROC_WATCH_DIR, `${s.pid}_${stateSeq++}.json`);
  writeFileSync(file, JSON.stringify(s));
  return file;
}

describe("server start: waits for the online line, then settles", () => {
  const cfg = { ...config, serverPath: join(root, "srv-on"), serverProfilePath: join(root, "prof-on"), packedPath: join(root, "packed-on") } as Config;
  serverInstall(cfg.serverPath);
  let h!: Handler;
  registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, cfg);
  const logDir = join(cfg.serverProfilePath, "logs", "logs_2026-11-09_12-14-01");
  const putLog = (text: string) => {
    rmSync(join(cfg.serverProfilePath, "logs"), { recursive: true, force: true });
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "console.log"), text);
  };
  const sleeps: number[] = [];
  let onSleep: ((ms: number) => void) | undefined;
  beforeEach(() => {
    sleeps.length = 0;
    onSleep = undefined;
    vi.mocked(sleep).mockImplementation(async (ms: number) => { sleeps.push(ms); onSleep?.(ms); });
  });
  afterEach(() => {
    vi.mocked(sleep).mockImplementation(async () => {});
    vi.mocked(isAlive).mockImplementation(() => false);
    rmSync(PROC_WATCH_DIR, { recursive: true, force: true });
  });

  it("the settle after the online line catches a VME and crash.log written only then", async () => {
    vi.mocked(isAlive).mockImplementation(() => true);
    const at = VME_LOG.indexOf("12:14:18.032");
    putLog(VME_LOG.slice(0, at));
    onSleep = (ms) => {
      if (ms !== SETTLE_MS) return;
      appendFileSync(join(logDir, "console.log"), VME_LOG.slice(at));
      writeFileSync(join(logDir, "crash.log"), CRASH_LOG);
    };
    const r = await h({ action: "start" });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain("**Server online after ");
    expectReport(r.content[0].text);
    expect(sleeps.filter((ms) => ms === SETTLE_MS)).toHaveLength(1);
  });

  it("a server that exited before the online line, or right after it, gets no settle and an error reply", async () => {
    for (const log of ["00:00:01.000 ENGINE       : loading\r\n", "00:00:01.000 DEFAULT      : Entered online game state.\r\n"]) {
      sleeps.length = 0;
      putLog(log);
      const r = await h({ action: "start" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("**Server exited early**");
      expect(sleeps).toEqual([]);
    }
  });

  it("a server still running without the online line after 120 s gets no settle and a non-error reply naming server status", async () => {
    vi.mocked(isAlive).mockImplementation(() => true);
    putLog("00:00:01.000 ENGINE       : loading\r\n");
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    onSleep = (ms) => { clock += ms; };
    try {
      const r = await h({ action: "start" });
      expect(r.isError).toBeFalsy();
      expect(r.content[0].text).toContain("**Server running, not online after 120 s (`server status` shows more)**");
      expect(sleeps).not.toContain(SETTLE_MS);
    } finally {
      now.mockRestore();
    }
  });
});

describe("server start: publication", () => {
  const mk = (name: string, exe = true) => {
    const cfg = { ...config, serverPath: join(root, `${name}-srv`), serverProfilePath: join(root, `${name}-prof`), packedPath: join(root, `${name}-packed`) } as Config;
    if (exe) serverInstall(cfg.serverPath);
    mkdirSync(join(cfg.packedPath, "TestAddon"), { recursive: true });
    writeFileSync(join(cfg.packedPath, "TestAddon", "data.pak"), "");
    writeFileSync(join(cfg.packedPath, "TestAddon", "addon.gproj"), "GameProject {\n ID \"TestAddon\"\n GUID \"1111111111111111\"\n}\n");
    let h!: Handler;
    registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, cfg);
    return { cfg, h };
  };
  const SCENARIO = "{ECC61978EDCC2B5A}Missions/23_Campaign.conf";
  beforeEach(() => {
    osState.platform = "win32";
    vi.mocked(spawnDetached).mockClear();
  });
  afterEach(() => {
    vi.mocked(isAlive).mockImplementation(() => false);
    rmSync(PROC_WATCH_DIR, { recursive: true, force: true });
  });

  it("spawns nothing for a start that is refused or fails before the instance file is written", async () => {
    const a = mk("w2");
    const refused: [string, Record<string, unknown>, Handler?][] = [
      ["extraArgs", { action: "start", extraArgs: ["-config", "x"] }],
      ["no packed build", { action: "start", addons: ["Missing"], scenarioId: SCENARIO }],
      ["no exe", { action: "start" }, mk("w2b", false).h],
    ];
    for (const [why, args, handler] of refused) {
      const r = await (handler ?? a.h)(args);
      expect(r.isError, why).toBe(true);
    }
    vi.mocked(serverProcesses).mockReturnValueOnce([{ pid: 55, ppid: 1, cmd: `ArmaReforgerServer.exe -profile "${a.cfg.serverProfilePath}"`, created: Date.now() }]);
    const busy = await a.h({ action: "start" });
    expect(busy.content[0].text).toContain("already running");
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it("omits the launch receipt when the instance file cannot be written, although the server was spawned: the server is not ended and the folder is left alone", async () => {
    const { cfg, h } = mk("w3");
    vi.mocked(killPids).mockClear();
    const record = join(cfg.serverProfilePath, INSTANCE_FILE);
    mkdirSync(join(record, "keep"), { recursive: true });
    const r = await h({ action: "start" });
    expect(r.content[0].text).not.toContain("Launch recorded:");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Server not recorded** (pid 424242): ${record} is not a regular file, so no launch record is written there. ${NOEND}`);
    expect(spawnDetached).toHaveBeenCalledTimes(1);
    expect(killPids).not.toHaveBeenCalled();
    expect(existsSync(join(record, "keep"))).toBe(true);
  });

  it("P3: a file symbolic link at the record path is not written through: its target is unchanged and the server is not ended", async (ctx) => {
    const { cfg, h } = mk("w3-link");
    vi.mocked(killPids).mockClear();
    const record = join(cfg.serverProfilePath, INSTANCE_FILE);
    const target = join(root, "w3-link-target.txt");
    writeFileSync(target, "keep");
    utimesSync(target, new Date(2020, 0, 1), new Date(2020, 0, 1));
    const before = [readFileSync(target, "utf-8"), statSync(target).mtimeMs];
    mkdirSync(cfg.serverProfilePath, { recursive: true });
    onTestFinished(() => {
      if (lstatSync(record, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(record, { recursive: false, force: true });
    });
    try {
      symlinkSync(target, record, "file");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (["EPERM", "EACCES"].includes(code)) return ctx.skip(`file links cannot be created by this account (${code})`);
      throw e;
    }
    const r = await h({ action: "start" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Server not recorded** (pid 424242): ${record} is a junction or symbolic link, so no launch record is written there. ${NOEND}`);
    expect(killPids).not.toHaveBeenCalled();
    expect([readFileSync(target, "utf-8"), statSync(target).mtimeMs]).toEqual(before);
  });

  it("E-Q2b: a junction that replaces the server profile folder after the spawn is not written through: its target is unchanged and the server just started is not ended", async (ctx) => {
    const { cfg, h } = mk("w3-junction");
    vi.mocked(killPids).mockClear();
    const target = join(root, "w3-junction-target");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "keep");
    onTestFinished(() => {
      if (lstatSync(cfg.serverProfilePath, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(cfg.serverProfilePath, { recursive: false, force: true });
    });
    let failed: NodeJS.ErrnoException | undefined;
    vi.mocked(spawnDetached).mockImplementationOnce((exe, _a, _c, _l, id) => {
      spawned.exe = exe;
      id!.created = spawned.created;
      rmSync(cfg.serverProfilePath, { recursive: true, force: true });
      try {
        symlinkSync(target, cfg.serverProfilePath, "junction");
      } catch (e) {
        failed = e as NodeJS.ErrnoException;
      }
      return 424242;
    });
    const r = await h({ action: "start" });
    if (failed) {
      if (["EPERM", "EACCES"].includes(failed.code ?? "")) return ctx.skip(`junctions cannot be created by this account (${failed.code})`);
      throw failed;
    }
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Server not recorded** (pid 424242): ${cfg.serverProfilePath} is a junction or symbolic link, so no launch record is written under it`);
    expect(r.content[0].text).toContain(NOEND);
    expect(killPids).not.toHaveBeenCalled();
    expect(readdirSync(target)).toEqual(["keep.txt"]);
  });

  it("S2: a junction above a server profile folder that does not exist yet refuses start: nothing is created in its target, nothing is spawned or recorded", async (ctx) => {
    const { cfg, h } = mk("w3-above");
    const target = join(root, "w3-above-target");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "keep");
    const link = join(root, "w3-above-link");
    cfg.serverProfilePath = join(link, "profile");
    onTestFinished(() => {
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(link, { recursive: false, force: true });
    });
    try {
      symlinkSync(target, link, "junction");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (["EPERM", "EACCES"].includes(code)) return ctx.skip(`junctions cannot be created by this account (${code})`);
      throw e;
    }
    const r = await h({ action: "start" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${link} is a junction or symbolic link, so no server profile folder is made under it. Nothing was started.`);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(readdirSync(target, { recursive: true })).toEqual(["keep.txt"]);
  });

  it("E-Q4: a server whose record failed and that is still running gets the neutral heading, is not ended and must be ended by hand", async () => {
    const { cfg, h } = mk("w3-alive");
    vi.mocked(killPids).mockClear();
    const record = join(cfg.serverProfilePath, INSTANCE_FILE);
    mkdirSync(join(record, "keep"), { recursive: true });
    vi.mocked(isAlive).mockImplementation(() => true);
    const r = await h({ action: "start" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Server not recorded** (pid 424242): ${record} is not a regular file, so no launch record is written there. ${NOEND}`);
    expect(killPids).not.toHaveBeenCalled();
  });

  it("E-Q1b: a server PID with the same creation time but another exe is not confirmed after a failed record, and nothing is ended", async () => {
    const { cfg, h } = mk("w3-otherexe");
    vi.mocked(killPids).mockClear();
    const record = join(cfg.serverProfilePath, INSTANCE_FILE);
    mkdirSync(join(record, "keep"), { recursive: true });
    vi.mocked(processInfo).mockImplementationOnce((pid) => ({ pid, ppid: 1, cmd: '"C:\\Windows\\notepad.exe"', created: Date.now() }));
    const r = await h({ action: "start" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("The process could not be confirmed as the one this call started, and it was not ended (PID 424242)." + " Check that the process at that PID is the one you started before you end it by hand.");
    expect(killPids).not.toHaveBeenCalled();
  });

  it.each(NOT_THE_SPAWNED)("X5: a failed record with %s ends nothing and the reply says it could not be confirmed and gives the PID", async (_what, delta) => {
    const { cfg, h } = mk("w3-reused");
    vi.mocked(killPids).mockClear();
    const record = join(cfg.serverProfilePath, INSTANCE_FILE);
    mkdirSync(join(record, "keep"), { recursive: true });
    notTheSpawned(delta);
    const r = await h({ action: "start" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Server not recorded** (pid 424242): ${record} is not a regular file, so no launch record is written there. The process could not be confirmed as the one this call started, and it was not ended (PID 424242). Check that the process at that PID is the one you started before you end it by hand.`);
    expect(killPids).not.toHaveBeenCalled();
  });

});

const NOEND = "The process was not ended (PID 424242). It has no launch record, so it must be ended by hand.";

describe("server start: cpuMask", () => {
  const cfg = { ...config, serverPath: join(root, "cpu-srv"), serverProfilePath: join(root, "cpu-prof"), packedPath: join(root, "cpu-packed") } as Config;
  serverInstall(cfg.serverPath);
  let h!: Handler;
  registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, cfg);
  const instanceFile = join(cfg.serverProfilePath, INSTANCE_FILE);
  beforeEach(() => {
    vi.mocked(spawnDetached).mockClear();
    vi.mocked(limitProcess).mockClear();
    vi.mocked(limitProcess).mockImplementation(() => true);
    vi.mocked(killPids).mockClear();
    osState.platform = "win32";
    rmSync(cfg.serverProfilePath, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.mocked(isAlive).mockImplementation(() => false);
    rmSync(PROC_WATCH_DIR, { recursive: true, force: true });
  });

  it("applies the mask and BelowNormal to the server PID and says so", async () => {
    const r = await h({ action: "start", cpuMask: "0x3000" });
    expect(limitProcess).toHaveBeenCalledTimes(1);
    expect(limitProcess).toHaveBeenCalledWith(424242, 0x3000);
    expect(r.content[0].text).toContain("CPU: cpuMask 0x3000 applied, BelowNormal");
    expect(killPids).not.toHaveBeenCalled();
  });

  it.each([
    ["not hex", "nonsense", /^cpuMask must be given as a hex mask, for example 0x3000$/],
    ["zero", "0x0", /^cpuMask must be given as a hex mask/],
    ["empty", "", /^cpuMask must be given as a hex mask/],
    ["a core this PC lacks", "0x30000", /^cpuMask 0x30000 names core 17, but this PC has 16 logical cores \(0 to 15\)$/],
    ["the first core past the last one", "0x10000", /^cpuMask 0x10000 names core 16, but this PC has 16 logical cores \(0 to 15\)$/],
  ])("refuses %s before anything is written or spawned", async (_why, cpuMask, msg) => {
    const r = await h({ action: "start", cpuMask, name: "X" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(msg);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(limitProcess).not.toHaveBeenCalled();
    expect(existsSync(join(cfg.serverProfilePath, "server.json"))).toBe(false);
  });

  it("on a platform other than Windows refuses cpuMask before anything is written or spawned", async () => {
    osState.platform = "linux";
    const r = await h({ action: "start", cpuMask: "0x3000", name: "X" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("cpuMask works on Windows only");
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(limitProcess).not.toHaveBeenCalled();
    expect(existsSync(join(cfg.serverProfilePath, "server.json"))).toBe(false);
    expect(existsSync(instanceFile)).toBe(false);
  });

  it("ends nothing and returns an error that gives the PID and says `server stop` ends it when the mask cannot be applied", async () => {
    vi.mocked(limitProcess).mockImplementation(() => false);
    const r = await h({ action: "start", cpuMask: "0x3000" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("**Server start failed**: cpuMask 0x3000 could not be applied to server PID 424242. The process was not ended (PID 424242). End it with `server stop`.");
    expect(killPids).not.toHaveBeenCalled();
    expect(existsSync(instanceFile)).toBe(true);
  });

  it.each(NOT_THE_SPAWNED)("X5: a cpuMask failure with %s ends nothing, leaves the instance file and the reply gives the PID", async (_what, delta) => {
    vi.mocked(limitProcess).mockImplementation(() => false);
    notTheSpawned(delta);
    const r = await h({ action: "start", cpuMask: "0x3000" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("**Server start failed**: cpuMask 0x3000 could not be applied to server PID 424242. The process could not be confirmed as the one this call started, and it was not ended (PID 424242).");
    expect(killPids).not.toHaveBeenCalled();
    expect(existsSync(instanceFile)).toBe(true);
  });

  it("without cpuMask nothing is applied, killed or added to the reply", async () => {
    const r = await h({ action: "start" });
    expect(limitProcess).not.toHaveBeenCalled();
    expect(killPids).not.toHaveBeenCalled();
    expect(r.content[0].text).not.toContain("CPU:");
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it("the description and the cpuMask parameter say what it does", () => {
    let def!: { description: string; inputSchema: { cpuMask: { description?: string } } };
    registerServer({ registerTool: (_n: string, d: typeof def) => { def = d; } } as unknown as McpServer, cfg);
    expect(def.description).toContain("start takes an optional hex cpuMask that pins the server to those cores at BelowNormal priority; if that fails, the server just started is not ended by this call: the reply gives its PID, keeps its record, and says to end it with `server stop` when the process is confirmed, or says it could not be confirmed as the one this call started. A server whose launch record cannot be written is not ended by this call either: the reply gives its PID, says a confirmed process must be ended by hand, and for an unconfirmed PID only reports it, with a note to check that the process at that PID is the one you started before ending it by hand.");
    expect(def.description).not.toMatch(/is ended alone|ended alone/);
    expect(def.inputSchema.cpuMask.description).toMatch(/Hex CPU mask for the server, e\.g\. 0x3000.*BelowNormal.*Refused when it is not hex, is zero or names a core this PC does not have/);
  });
});

describe("server start and stop on a lane", () => {
  const PORT = 5777;
  const cfg = { ...config, workbenchPort: PORT, serverPath: join(root, "lane-srv"), serverProfilePath: join(root, "lane-prof"), packedPath: join(root, "lane-packed") } as Config;
  serverInstall(cfg.serverPath);
  let h!: Handler;
  registerServer({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, cfg);
  const orphan = (pid: number, name: string, netApiPort?: unknown) => {
    const dir = join(cfg.serverProfilePath, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, INSTANCE_FILE), JSON.stringify({ kind: "server", name, pid, ownerPid: 2_000_000_000, ownerStartedAt: 500, startedAt: 1000, created: 1000, exe: "x.exe", netApiPort }));
    return { pid, ppid: 1, cmd: `x.exe -profile "${dir}"`, created: 1000 };
  };
  let ended: number[] = [];
  const killed = () => ended;
  type Proc = ReturnType<typeof orphan>;
  let live: Proc[] = [];
  const serve = (procs: Proc[]) => {
    live = procs;
    vi.mocked(serverProcesses).mockImplementation(() => procs.map((p) => ({ ...p })));
  };
  beforeEach(() => {
    vi.mocked(spawnDetached).mockClear();
    vi.mocked(killPids).mockReset();
    vi.mocked(processInfo).mockImplementation((pid: number) => live.find((p) => p.pid === pid && !ended.includes(pid)));
    ended = [];
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal === 0) {
        if (pid === process.pid) return true;
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      }
      ended.push(pid);
      return true;
    });
    osState.platform = "win32";
    rmSync(cfg.serverProfilePath, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.mocked(process.kill).mockRestore();
    live = [];
    vi.mocked(processInfo).mockImplementation((pid) => ({ pid, ppid: 1, cmd: `"${spawned.exe}" -x`, created: spawned.created ?? 1_761_890_000_000 }));
    vi.mocked(serverProcesses).mockImplementation(() => []);
    vi.mocked(isAlive).mockImplementation(() => false);
    rmSync(PROC_WATCH_DIR, { recursive: true, force: true });
  });

  it("L9: server start writes the record with this MCP's NET API port", async () => {
    await h({ action: "start" });
    expect(JSON.parse(readFileSync(join(cfg.serverProfilePath, INSTANCE_FILE), "utf-8")).netApiPort).toBe(PORT);
  });

  it("T1, I11: server start writes created equal to the creation time the spawn read; with the read failed there is no created key and every other field is as before", async () => {
    await h({ action: "start" });
    const file = join(cfg.serverProfilePath, INSTANCE_FILE);
    const { created, startedAt: _s, ...rest } = JSON.parse(readFileSync(file, "utf-8"));
    expect(created).toBe(spawned.created);
    expect(rest).toMatchObject({ kind: "server", name: "default", pid: 424242, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, profileDir: cfg.serverProfilePath, netApiPort: PORT });
    const read = spawned.created;
    spawned.created = undefined;
    try {
      rmSync(file);
      await h({ action: "start" });
    } finally {
      spawned.created = read;
    }
    const failed = JSON.parse(readFileSync(file, "utf-8"));
    expect("created" in failed).toBe(false);
    expect(failed).toMatchObject(rest);
  });

  it("L1, L2, L3: a bulk adopt names the orphan of this lane with its PID and ends nothing, and names the others as left alone", async () => {
    const procs = [orphan(21, "mine", PORT), orphan(22, "w1", 5775), orphan(23, "old")];
    serve(procs);
    for (const force of [false, true]) {
      const r = await h({ action: "stop", adoptOrphans: true, force, graceSec: 0 });
      expect(killed()).toEqual([]);
      expect(killPids).not.toHaveBeenCalled();
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("No server started by this MCP is running.\nNot ended (a process of an ended MCP session): mine (pid 21). End it by hand.");
      expect(r.content[0].text).not.toContain("Stopped");
      expect(r.content[0].text).toContain("\nLeft alone (adoptOrphans): orphan(s) from another lane (pid 22); orphan(s) with no lane in the record (pid 23).");
    }
    expect(existsSync(join(cfg.serverProfilePath, "mine", INSTANCE_FILE))).toBe(true);
  });

  it("without adoptOrphans nothing is ended and no Left alone line is added", async () => {
    serve([orphan(21, "mine", PORT), orphan(22, "w1", 5775)]);
    const r = await h({ action: "stop", graceSec: 0 });
    expect(killed()).toEqual([]);
    expect(r.content[0].text).not.toContain("Left alone");
  });

  it("L5, L6, L7: a named orphan of another lane or with no lane is refused, one of this lane is named and never ended", async () => {
    serve([orphan(21, "mine", PORT), orphan(22, "w1", 5775), orphan(23, "old")]);
    for (const adoptOrphans of [false, true]) {
      const other = await h({ action: "stop", instance: "w1", adoptOrphans, graceSec: 0 });
      expect(other.isError).toBe(true);
      expect(other.content[0].text).toContain('Instance "w1" was started on another lane (NET API port 5775). Not stopped.');
      expect(other.content[0].text).not.toContain("Pass adoptOrphans=true");
    }
    const none = await h({ action: "stop", instance: "old", adoptOrphans: true, graceSec: 0 });
    expect(none.content[0].text).toContain('Instance "old" has no lane in its launch record (written before lane scoping). Not stopped.');
    expect((await h({ action: "stop", instance: "mine", graceSec: 0 })).content[0].text).toContain("Stop never ends it; pass adoptOrphans=true to have it named, and end it by hand.");
    expect(killed()).toEqual([]);
    const named = await h({ action: "stop", instance: "mine", adoptOrphans: true, force: true, graceSec: 0 });
    expect(named.content[0].text).toContain("Not ended (a process of an ended MCP session): mine (pid 21). End it by hand.");
    expect(killed()).toEqual([]);
  });

  it("L11: a stop of orphans removes no record and leaves every record as written", async () => {
    serve([orphan(21, "a", PORT), orphan(22, "b", PORT)]);
    const files = ["a", "b"].map((n) => join(cfg.serverProfilePath, n, INSTANCE_FILE));
    const before = files.map((f) => readFileSync(f));
    await h({ action: "stop", adoptOrphans: true, force: true, graceSec: 0 });
    expect(killed()).toEqual([]);
    expect(files.map((f, i) => readFileSync(f).equals(before[i]))).toEqual([true, true]);
  });
});
