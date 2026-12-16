import { describe, it, expect, vi, beforeEach } from "vitest";
import { stubLaunch } from "../helpers/launch.js";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep, win32 } from "node:path";
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { SearchEngine } from "../../src/index/search-engine.js";
import type { PatternLibrary } from "../../src/patterns/loader.js";

const home = mkdtempSync(join(tmpdir(), "emcp-dup-home-"));
process.env.USERPROFILE = process.env.HOME = home;

const sys = vi.hoisted(() => ({ spawned: [] as string[][], detached: [] as string[][] }));
vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldByLooks(orig));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn: vi.fn((_exe: string, args: string[]) => {
    sys.spawned.push(args);
    return { pid: 4242, exitCode: null, signalCode: null, unref: () => {}, on: () => {} };
  }),
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  findPids: () => [],
  processInfoAsync: async (pid: number) => ({ pid, ppid: 1, cmd: "", created: Date.now() }),
  processInfo: (pid: number) => ({ pid, ppid: 1, cmd: "", created: 1 }),
  workbenchCommandLines: () => [],
  serverProcesses: () => [],
  clientProcesses: () => [],
  spawnDetached: (_exe: string, args: string[]) => {
    sys.detached.push(args);
    return 777;
  },
  sleep: async () => {},
}));
vi.mock("../../src/utils/game-paths.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/game-paths.js")>()),
  findWorkbenchExe: () => join(home, "Tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe"),
}));
vi.mock("../../src/watchdog/crash-sweep.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/crash-sweep.js")>()),
  saveCrashFolders: vi.fn(() => ({ saved: [], errors: [], capped: false })),
}));
vi.mock("../../src/workbench/cli.js", async (orig) => ({
  ...(await orig<typeof import("../../src/workbench/cli.js")>()),
  compileAddon: vi.fn(),
  packAddon: vi.fn(),
}));

vi.mock("../../src/workbench/launch-preflight.js", async (orig) => {
  const m = await orig<typeof import("../../src/workbench/launch-preflight.js")>();
  m.probe.platform = "linux";
  return m;
});
const { duplicateAddonError } = await import("../../src/pak/stack.js");
vi.mock("../../src/utils/generic-proc.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/generic-proc.js")>()),
  takeGameStart: (await import("../helpers/game-start.js")).fakeStart,
  gameCollision: async () => undefined,
}));

const cli = await import("../../src/workbench/cli.js");
const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { registerMod } = await import("../../src/tools/mod.js");
const { registerMissionServer, MISSION_ROOT } = await import("../../src/tools/mission-server.js");

type Result = { content: { text: string }[]; isError?: boolean };

const tmp = mkdtempSync(join(tmpdir(), "emcp-dup-"));
let n = 0;
const fresh = () => {
  const d = join(tmp, `t${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const gprojText = (id: string, guid: string, deps: string[] = []) =>
  `GameProject {\n ID "${id}"\n GUID "${guid}"\n${deps.length ? ` Dependencies {\n  ${deps.map((d) => `"${d}"`).join(" ")}\n }\n` : ""}}\n`;
function addon(parent: string, name: string, guid: string, deps: string[] = [], id = name): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), gprojText(id, guid, deps));
  return dir;
}
const gprojOf = (dir: string) => join(dir, "addon.gproj");
function brokenAddon(parent: string, name: string): string {
  const dir = join(parent, name);
  const target = join(dir, "gone");
  mkdirSync(target, { recursive: true });
  symlinkSync(target, gprojOf(dir), "junction");
  rmdirSync(target);
  return dir;
}

const G = "AAAAAAAAAAAAAAAA";
const DEP = "BBBBBBBBBBBBBBBB";
const MID = "CCCCCCCCCCCCCCCC";

describe("duplicateAddonError", () => {
  it("refuses an opened addon whose GUID is also in a listed folder, and names the GUID, both folders and the fix", () => {
    const base = fresh();
    const projects = join(base, "projects"), mission = join(base, "mission");
    const copy = addon(projects, "Base", G);
    const opened = addon(mission, "Base", G);
    const err = duplicateAddonError([gprojOf(opened)], [projects]);
    expect(err).toContain(G);
    expect(err).toContain(copy);
    expect(err).toContain(opened);
    expect(err).toMatch(/set ENFUSION_ADDONS_DIR to the folder that holds only the copy you want \(for example .*mission\)/);
    expect(duplicateAddonError([gprojOf(opened)], [projects], { via: "addonsDirs" })).toMatch(/pass addonsDirs with the folder that holds only the copy/);
  });

  describe("the example folder holds exactly one of the copies", () => {
    const example = (err: string | null) => /\(for example (.+)\)/.exec(err ?? "")?.[1];
    it("a duplicated dependency, with the addon opened from outside every listed folder", () => {
      const base = fresh();
      const a = join(base, "a"), b = join(base, "b");
      addon(a, "Dep", DEP);
      addon(b, "Dep", DEP);
      const opened = addon(join(base, "elsewhere"), "App", G, [DEP]);
      const err = duplicateAddonError([gprojOf(opened)], [a, b]) ?? "";
      expect(err).toContain(DEP);
      expect([a, b]).toContain(example(err));
    });
    it("skips a parent that holds two copies, and names none when every parent does", () => {
      const base = fresh();
      const a = join(base, "a"), b = join(base, "b");
      addon(a, "Dep1", DEP);
      addon(a, "Dep2", DEP);
      addon(b, "Dep", DEP);
      const opened = addon(join(base, "elsewhere"), "App", G, [DEP]);
      expect(example(duplicateAddonError([gprojOf(opened)], [a, b]))).toBe(b);
      const err = duplicateAddonError([gprojOf(opened)], [a]) ?? "";
      expect(err).toContain(DEP);
      expect(err).not.toContain("for example");
    });
  });

  it("refuses a dependency with two copies, also two levels down, but not an unrelated addon", () => {
    const base = fresh();
    const projects = join(base, "projects"), mission = join(base, "mission");
    addon(projects, "Dep", DEP);
    addon(mission, "Dep", DEP);
    addon(mission, "Mid", MID, [DEP]);
    const opened = addon(mission, "App", G, [MID]);
    expect(duplicateAddonError([gprojOf(opened)], [projects, mission])).toContain(DEP);
    const lone = addon(mission, "Lone", "DDDDDDDDDDDDDDDD");
    expect(duplicateAddonError([gprojOf(lone)], [projects, mission])).toBeNull();
  });

  it("checks an addon passed in ids by GUID too, alone or next to its ID, in any letter case", () => {
    const base = fresh();
    const a = join(base, "a"), b = join(base, "b");
    addon(a, "Extra", DEP);
    addon(b, "Extra", DEP);
    const opened = addon(a, "World", G);
    for (const ids of [[DEP], [DEP.toLowerCase()], ["Extra", DEP], [DEP, DEP]]) {
      expect(duplicateAddonError([gprojOf(opened)], [a, b], { ids }), ids.join(",")).toContain(DEP);
    }
    expect(duplicateAddonError([gprojOf(opened)], [a, b], { ids: ["DDDDDDDDDDDDDDDD"] })).toBeNull();
  });

  it("checks every addon ID passed in ids, resolved in the folder set", () => {
    const base = fresh();
    const a = join(base, "a"), b = join(base, "b");
    addon(a, "Extra", DEP);
    addon(b, "Extra", DEP);
    const opened = addon(a, "World", G);
    expect(duplicateAddonError([gprojOf(opened)], [a, b])).toBeNull();
    expect(duplicateAddonError([gprojOf(opened)], [a, b], { ids: ["extra"] })).toContain(DEP);
    expect(duplicateAddonError([gprojOf(opened)], [a, b], { ids: ["NoSuchId"] })).toBeNull();
  });

  describe("folder identity (an opened addon and the same folder listed are one folder)", () => {
    const setup = () => {
      const projects = join(fresh(), "projects");
      const opened = addon(projects, "Core", G);
      return { projects, gproj: gprojOf(opened) };
    };

    it("an addon folder directly inside the listed folder", () => {
      const { projects, gproj } = setup();
      expect(duplicateAddonError([gproj], [projects])).toBeNull();
    });
    it("a trailing separator on the listed folder", () => {
      const { projects, gproj } = setup();
      expect(duplicateAddonError([gproj], [projects + sep])).toBeNull();
    });
    it("forward slashes in the listed folder", () => {
      const { projects, gproj } = setup();
      expect(duplicateAddonError([gproj], [projects.replace(/\\/g, "/")])).toBeNull();
    });
    it("a lower-case or upper-case drive letter", () => {
      const { projects, gproj } = setup();
      const flip = (p: string) => (/^[a-z]:/i.test(p) ? (p[0] === p[0].toLowerCase() ? p[0].toUpperCase() : p[0].toLowerCase()) + p.slice(1) : p);
      expect(duplicateAddonError([flip(gproj)], [projects])).toBeNull();
      expect(duplicateAddonError([gproj], [flip(projects)])).toBeNull();
    });
    it("an 8.3 short spelling of the listed folder", () => {
      const parent = fresh();
      const long = join(parent, "Long Projects Folder");
      const gproj = gprojOf(addon(long, "Core", G));
      const short = join(parent, "LONGPR~1");
      if (!existsSync(short)) return;
      expect(realpathSync.native(short).toLowerCase()).toBe(realpathSync.native(long).toLowerCase());
      expect(duplicateAddonError([gproj], [short])).toBeNull();
      expect(duplicateAddonError([gprojOf(join(short, "Core"))], [long])).toBeNull();
    });
    it("a listed folder given twice", () => {
      const { projects, gproj } = setup();
      expect(duplicateAddonError([gproj], [projects, projects + sep])).toBeNull();
    });
  });

  it("counts a junction and its target under two listed folders as two copies (unverified Workbench behaviour, the stricter default)", () => {
    const base = fresh();
    const projects = join(base, "projects"), mission = join(base, "mission");
    const shared = addon(projects, "Shared", DEP);
    mkdirSync(mission, { recursive: true });
    symlinkSync(shared, join(mission, "Shared"), "junction");
    const opened = addon(mission, "App", G, [DEP]);
    const err = duplicateAddonError([gprojOf(opened)], [projects, mission]);
    expect(err).toContain(DEP);
    expect(err).toContain(join(mission, "Shared"));
    expect(duplicateAddonError([gprojOf(opened)], [mission])).toBeNull();
  });

  describe("not refused", () => {
    it("an opened addon outside every listed folder with no second copy (test addons)", () => {
      const base = fresh();
      const opened = addon(join(base, "test-addons"), "T", G);
      const projects = join(base, "projects");
      addon(projects, "Other", DEP);
      expect(duplicateAddonError([gprojOf(opened)], [projects])).toBeNull();
      expect(duplicateAddonError([gprojOf(opened)], [])).toBeNull();
    });

    it("a Workshop download of the same GUID in a listed folder", () => {
      const base = fresh();
      const projects = join(base, "projects"), cache = join(base, "workshop");
      const opened = addon(projects, "Base", G);
      const dl = addon(cache, "Base_AAAAAAAAAAAAAAAA", G);
      writeFileSync(join(dl, "ServerData.json"), "{}");
      expect(duplicateAddonError([gprojOf(opened)], [projects, cache])).toBeNull();
      const dep = addon(cache, "Dep_BBBBBBBBBBBBBBBB", DEP);
      writeFileSync(join(dep, "ServerData.json"), "{}");
      addon(projects, "Dep", DEP);
      const app = addon(projects, "App", MID, [DEP]);
      expect(duplicateAddonError([gprojOf(app)], [projects, cache])).toBeNull();
    });

    it("a listed folder whose .gproj has invalid content (it is read leniently, not skipped)", () => {
      const base = fresh();
      const projects = join(base, "projects");
      mkdirSync(join(projects, "Junk"), { recursive: true });
      writeFileSync(join(projects, "Junk", "addon.gproj"), "}{ \0 not a game project");
      const opened = addon(projects, "App", G);
      expect(duplicateAddonError([gprojOf(opened)], [projects])).toBeNull();
    });

    it("an unrelated duplicate GUID in the listed folders", () => {
      const base = fresh();
      const projects = join(base, "projects");
      addon(projects, "Old", DEP);
      addon(projects, "Copy", DEP);
      const opened = addon(projects, "App", G);
      expect(duplicateAddonError([gprojOf(opened)], [projects])).toBeNull();
    });
  });

  describe("a listed folder whose .gproj cannot be read is skipped", () => {
    it("a dangling .gproj link", () => {
      const base = fresh();
      const projects = join(base, "projects");
      brokenAddon(projects, "Broken");
      const opened = addon(projects, "App", G);
      expect(duplicateAddonError([gprojOf(opened)], [projects])).toBeNull();
    });

    it("a second copy of the opened GUID is still refused beside an unreadable folder", () => {
      const base = fresh();
      const projects = join(base, "projects"), mission = join(base, "mission");
      brokenAddon(projects, "0Broken");
      const copy = addon(projects, "Base", G);
      const opened = addon(mission, "Base", G);
      const err = duplicateAddonError([gprojOf(opened)], [projects]);
      expect(err).toContain(G);
      expect(err).toContain(copy);
    });

    it("an opened addon whose own .gproj cannot be read still throws", () => {
      const base = fresh();
      const projects = join(base, "projects");
      const broken = brokenAddon(projects, "Broken");
      expect(() => duplicateAddonError([gprojOf(broken)], [projects])).toThrow();
    });
  });

  it("refuses a packed build of the same GUID in a listed folder", () => {
    const base = fresh();
    const packs = join(base, "packs"), src = join(base, "src");
    const opened = addon(src, "Base", G);
    const packed = join(packs, "Base");
    mkdirSync(packed, { recursive: true });
    writeFileSync(join(packed, "Base.gproj"), gprojText("Base", G));
    writeFileSync(join(packed, "data.pak"), "");
    const err = duplicateAddonError([gprojOf(opened)], [packs]);
    expect(err).toContain(G);
    expect(err).toContain(packed);
  });
});

describe("addonsDirsError", () => {
  const refusal = (bad: string) => `addonsDirs must be existing absolute folders (not a drive root; on Windows with a drive letter, such as C:\\Mods) without quotes or commas: ${bad}`;
  const good = fresh();
  const file = join(good, "file.txt");
  writeFileSync(file, "");
  const refused = (bad: string) => {
    expect(cli.addonsDirsError([bad])).toBe(refusal(bad));
    expect(cli.addonsDirsError([good, bad])).toBe(refusal(bad));
  };

  it("returns null for good folders, an empty one included, and for no entries", () => {
    const filled = fresh();
    mkdirSync(join(filled, "sub"));
    expect(cli.addonsDirsError([fresh(), filled, join(filled, "sub")])).toBeNull();
    expect(cli.addonsDirsError([])).toBeNull();
  });

  it.skipIf(process.platform !== "win32")("accepts a drive-letter path with either separator, or both", () => {
    const d = join(fresh(), "x", "y");
    mkdirSync(d, { recursive: true });
    const forward = d.replace(/\\/g, "/");
    const mixed = d.slice(0, d.lastIndexOf("\\")) + "/y";
    expect(cli.addonsDirsError([d, forward, mixed, `${d}\\`])).toBeNull();
  });

  it.each([
    ["an empty entry", ""],
    ["white space only", "  "],
    ["leading white space", ` ${good}`],
    ["trailing white space", `${good} `],
    ["a relative path", "relative/dir"],
    ["an existing file", file],
    ["a missing folder", join(good, "missing")],
    ["a quote", `${good}"x`],
    ["a comma", `${good},x`],
    ["a CR", `${good}\rx`],
    ["an LF", `${good}\nx`],
    ["a NUL", `${good}\0x`],
    ["an asterisk", `${good}*x`],
    ["a question mark", `${good}?x`],
    ["a less-than", `${good}<x`],
    ["a greater-than", `${good}>x`],
    ["a pipe", `${good}|x`],
  ])("refuses %s", (_name, bad) => refused(bad));

  const rootRelative = good.slice(2);
  const drive = good.slice(0, 2);
  it.skipIf(process.platform !== "win32").each([
    ["a bare backslash", "\\"],
    ["a bare slash", "/"],
    ["a root-relative path", rootRelative],
    ["a root-relative path with slashes", rootRelative.replace(/\\/g, "/")],
    ["two backslashes", "\\\\"],
    ["two slashes", "//"],
    ["three leading backslashes", `\\\\${rootRelative}`],
    ["three leading slashes", `//${rootRelative.replace(/\\/g, "/")}`],
    ["a UNC share", "\\\\server\\share"],
    ["a \\\\?\\ device path", `\\\\?\\${good}`],
    ["a \\\\.\\ device path", `\\\\.\\${good}`],
    ["a drive-relative folder", `${process.cwd().slice(0, 2)}src`],
    ["a drive-relative drive", drive],
    ["a drive root", `${drive}\\`],
    ["a drive root with a slash", `${drive}/`],
    ["a path that resolves to a root", `${process.env.SystemRoot}\\..`],
    ["a stream name", `${good}:y`],
    ["a folder's index stream", `${good}::$INDEX_ALLOCATION`],
  ])("refuses %s", (_name, bad) => {
    expect(good.slice(1, 3)).toBe(":\\");
    refused(bad);
  });

  it.skipIf(process.platform !== "win32")("refuses a junction to a drive root", () => {
    const link = join(fresh(), "root");
    symlinkSync(`${good.slice(0, 2)}\\`, link, "junction");
    try {
      refused(link);
    } finally {
      rmdirSync(link);
    }
  });

  it.skipIf(process.platform !== "win32")("accepts an 8.3 short name", (ctx) => {
    const d = join(fresh(), "a long folder name");
    mkdirSync(d);
    const options: ExecFileSyncOptionsWithStringEncoding & { windowsVerbatimArguments: boolean } = {
      encoding: "utf8", windowsVerbatimArguments: true,
    };
    const short = execFileSync("cmd.exe", ["/d", "/c", `for %I in ("${d}") do @echo %~sI`], options).trim();
    if (short === d) ctx.skip();
    expect(short).toContain("~");
    expect(cli.addonsDirsError([short])).toBeNull();
  });

  const native = realpathSync.native;
  const withRealpath = (fake: (p: string) => string, run: () => void) => {
    const spy = vi.spyOn(realpathSync, "native").mockImplementation(((p: string) => fake(p)) as typeof native);
    try {
      run();
    } finally {
      spy.mockRestore();
    }
  };

  it.skipIf(process.platform !== "win32")("refuses the root of a drive letter mapped to a folder, and passes a folder under it", () => {
    const target = fresh();
    mkdirSync(join(target, "child"));
    withRealpath(
      (p) => native(p.startsWith("X:") ? join(target, win32.resolve(p).slice(3)) : p),
      () => {
        for (const bad of ["X:\\", "X:/", "X:\\child\\.."]) refused(bad);
        expect(cli.addonsDirsError(["X:\\child", "X:/child"])).toBeNull();
      },
    );
  });

  it.skipIf(process.platform !== "win32").each<[string, () => string]>([
    ["leads to a drive root", () => `${good.slice(0, 2)}\\`],
    ["cannot be resolved", () => { throw new Error("EPERM"); }],
  ])("refuses a folder that %s", (_name, outcome) => {
    const bad = fresh();
    withRealpath((p) => (p === bad ? outcome() : native(p)), () => refused(bad));
    expect(cli.addonsDirsError([bad])).toBeNull();
  });

  it.skipIf(process.platform !== "win32")("refuses a segment ending in a dot or a space, whatever it resolves to", () => {
    const target = fresh();
    mkdirSync(join(target, "child"));
    const drive = good.slice(0, 2);
    withRealpath(
      (p) => native(p === `${drive}\\` ? p : p === "X:\\" ? target : join(target, "child")),
      () => {
        for (const bad of [`${good}\\...`, `${good}\\a.`, `${good}\\a \\b`, `${good}/a./b`, `${good}\\.. \\b`, "X:\\...", "X:\\child\\..."]) refused(bad);
      },
    );
  });

  it.skipIf(process.platform !== "win32")("accepts dots inside a name, and . and .. segments", () => {
    const d = join(fresh(), "a.b");
    mkdirSync(join(d, ".hidden x"), { recursive: true });
    expect(cli.addonsDirsError([d, `${d}\\.hidden x`, `${d}\\.`, `${d}\\.hidden x\\..`])).toBeNull();
  });

  it.skipIf(process.platform !== "win32").each<[string, (target: string) => string]>([
    ["as is", (t) => t],
    ["in another case", (t) => t.toUpperCase()],
    ["with a trailing separator", (t) => `${t}\\`],
    ["with forward slashes", (t) => t.replace(/\\/g, "/")],
  ])("refuses a folder under a mapped letter that is the letter's own folder, %s", (_name, spelled) => {
    const target = fresh();
    mkdirSync(join(target, "child"));
    withRealpath(
      (p) => (p === "X:\\" ? native(target) : p === "X:\\back" ? spelled(native(target)) : native(p === "X:\\child" ? join(target, "child") : p)),
      () => {
        refused("X:\\back");
        expect(cli.addonsDirsError(["X:\\child"])).toBeNull();
      },
    );
  });

  it.skipIf(process.platform !== "win32")("refuses a folder whose drive root cannot be resolved", () => {
    const target = fresh();
    withRealpath(
      (p) => {
        if (p === "X:\\") throw new Error("EPERM");
        return native(p === "X:\\child" ? target : p);
      },
      () => refused("X:\\child"),
    );
  });

  it.skipIf(process.platform === "win32")("refuses a link to /, and the link followed by ..", () => {
    const link = join(fresh(), "link");
    symlinkSync("/", link);
    refused(link);
    refused(`${link}/..`);
  });

  it("off Windows: any existing absolute folder but /, and the same characters refused", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    try {
      expect(cli.addonsDirsError([good])).toBeNull();
      if (platform.value === "win32") expect(cli.addonsDirsError([good.slice(2)])).toBeNull();
      for (const bad of ["", "relative/dir", "/", file, join(good, "missing"), `${good},x`, `${good}*x`]) refused(bad);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("keeps a comma-free alias to a comma-named folder valid for existing callers", () => {
    const parent = fresh();
    const target = join(parent, "addons,local");
    const alias = join(parent, "alias");
    mkdirSync(target);
    symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
    expect(cli.addonsDirsError([alias])).toBeNull();
    expect(cli.resolveAddonsDirs([alias])).toEqual({ dirs: [realpathSync.native(target)] });
    refused(target);
  });
});

function twoCopies() {
  const base = fresh();
  const projects = join(base, "projects"), mission = join(base, "mission");
  addon(projects, "Base", G);
  const opened = addon(mission, "Base", G);
  return { base, projects, mission, opened, gproj: gprojOf(opened) };
}
const handlers = (dir: string) => existsSync(join(dir, "Scripts", "WorkbenchGame", "EnfusionMCP"));

beforeEach(() => {
  sys.spawned = [];
  sys.detached = [];
  vi.mocked(cli.compileAddon).mockReset();
  vi.mocked(cli.packAddon).mockReset();
});

describe("wb_launch (launchWorkbench) refuses two copies before writing or starting anything", () => {
  it("writes no handler folder and spawns nothing", async () => {
    const t = twoCopies();
    const config = { projectPath: t.projects, addonsDir: t.projects, workbenchPath: join(home, "Tools") } as Config;
    const client = stubLaunch(new WorkbenchClient("127.0.0.1", 1, config));
    vi.spyOn(client as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockRejectedValueOnce(new Error("refused")).mockResolvedValue({});
    await expect(client.ensureRunning(t.gproj)).rejects.toThrow(/Refused: addon GUID AAAAAAAAAAAAAAAA/);
    expect(handlers(t.opened)).toBe(false);
    expect(existsSync(join(t.mission, "EnfusionMCP"))).toBe(false);
    expect(sys.spawned).toEqual([]);
    expect(sys.detached).toEqual([]);
  });
});

describe("an unreadable listed folder does not block a launch", () => {
  it("wb_launch reaches the spawn", async () => {
    const base = fresh();
    const projects = join(base, "projects");
    brokenAddon(projects, "Broken");
    const opened = addon(projects, "App", G);
    const config = { projectPath: projects, addonsDir: projects, workbenchPath: join(home, "Tools") } as Config;
    const client = stubLaunch(new WorkbenchClient("127.0.0.1", 1, config));
    vi.spyOn(client as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockResolvedValue({});
    await client.ensureRunning(gprojOf(opened));
    expect(sys.spawned.length).toBe(1);
  });

  it("mod compile reaches the compile stub", async () => {
    const base = fresh();
    const projects = join(base, "projects");
    brokenAddon(projects, "Broken");
    const opened = addon(projects, "App", G);
    const config = { projectPath: projects, addonsDir: projects, packedPath: join(base, "packed"), gamePath: join(base, "game"), workbenchPath: join(home, "Tools") } as Config;
    let mod!: (a: Record<string, unknown>) => Promise<Result>;
    registerMod({ registerTool: (_n: string, _d: unknown, h: typeof mod) => { mod = h; } } as unknown as McpServer, config, {} as SearchEngine, {} as PatternLibrary);
    const r = await mod({ action: "compile", gprojPath: gprojOf(opened) });
    expect(r.content[0].text).not.toMatch(/Refused/);
    expect(cli.compileAddon).toHaveBeenCalled();
  });
});

describe("mod build, compile and pack refuse two copies before Workbench starts", () => {
  it.each(["build", "compile", "pack"])("%s", async (action) => {
    const t = twoCopies();
    const config = { projectPath: t.mission, addonsDir: t.projects, packedPath: join(t.base, "packed"), gamePath: join(t.base, "game"), workbenchPath: join(home, "Tools") } as Config;
    let mod!: (a: Record<string, unknown>) => Promise<Result>;
    registerMod({ registerTool: (_n: string, _d: unknown, h: typeof mod) => { mod = h; } } as unknown as McpServer, config, {} as SearchEngine, {} as PatternLibrary);
    const outputPath = join(t.base, "out");
    const r = await mod({ action, gprojPath: t.gproj, outputPath });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Refused: addon GUID AAAAAAAAAAAAAAAA/);
    expect(cli.compileAddon).not.toHaveBeenCalled();
    expect(cli.packAddon).not.toHaveBeenCalled();
    expect(sys.spawned).toEqual([]);
    expect(existsSync(outputPath)).toBe(false);
  });
});

describe("mission_server start refuses two copies before anything is spawned", () => {
  function start(config: Config) {
    let tool!: (a: Record<string, unknown>) => Promise<Result>;
    registerMissionServer({ registerTool: (_n: string, _d: unknown, h: typeof tool) => { tool = h; } } as unknown as McpServer, config);
    return tool;
  }
  const world = (dir: string) => {
    mkdirSync(join(dir, "Worlds"), { recursive: true });
    const w = join(dir, "Worlds", "W.ent");
    writeFileSync(w, "");
    return w;
  };
  const config = (projectPath: string, addonsDir?: string) => ({ projectPath, addonsDir, serverPath: home, gamePath: home }) as unknown as Config;

  it("the world's addon appended by planRun counts: ENFUSION_ADDONS_DIR holds the other copy", async () => {
    const t = twoCopies();
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    const r = await start(config(t.projects, t.projects))({ action: "start", world: world(t.opened), port: 2571, timeoutSec: 10 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Refused: addon GUID AAAAAAAAAAAAAAAA[\s\S]*pass addonsDirs with/);
    expect(sys.detached).toEqual([]);
    expect(existsSync(join(MISSION_ROOT, "2571"))).toBe(false);
  });

  it("every addon ID in addons is checked, not only the world's addon", async () => {
    const base = fresh();
    const a = join(base, "a"), b = join(base, "b");
    addon(a, "Extra", DEP);
    addon(b, "Extra", DEP);
    const opened = addon(a, "World", G);
    writeFileSync(join(home, "ArmaReforgerServerDiag.exe"), "");
    const r = await start(config(a))({ action: "start", world: world(opened), port: 2572, addons: ["World", "Extra"], addonsDirs: [a, b], timeoutSec: 10 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(DEP);
    expect(sys.detached).toEqual([]);
  });
});
