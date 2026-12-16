import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-lw2-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
const sys = vi.hoisted(() => ({ rows: [] as { pid: number; name: string; created: number; cmd?: string }[], unread: false }));
vi.mock("../../src/utils/workbench-proc.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/workbench-proc.js")>()),
  readImageRowsSync: () => {
    if (sys.unread) throw new Error("no list");
    return sys.rows;
  },
}));

await import("../../src/utils/lane-process.js");
const { assertWritable } = await import("../../src/utils/safe-path.js");
const { laneActingRefusal, liveWriteRefusal } = await import("../../src/utils/lane-acting.js");
const { registerAddonGitGuard } = await import("../../src/tools/addon-git-guard.js");
const { registerPakExtract } = await import("../../src/tools/pak-extract.js");
const { registerMod } = await import("../../src/tools/mod.js");
const { registerServer } = await import("../../src/tools/server.js");

const root = mkdtempSync(join(tmpdir(), "emcp-lw2-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});
const projects = join(root, "projects");
const addon = (name: string) => {
  const dir = join(projects, name);
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "${name}"\n GUID "${name.padStart(16, "1")}"\n}\n`);
  return dir;
};
const live = addon("1A");
const other = addon("2B");
mkdirSync(join(root, "game", "addons", "data", "Configs"), { recursive: true });
writeFileSync(join(root, "game", "addons", "data", "Configs", "Base.conf"), "SCR_Foo {\n}\n");

const configOf = (lane: string | undefined) =>
  ({ ...(lane ? { lane } : {}), projectPath: projects, gamePath: join(root, "game"), workbenchPath: join(root, "tools"), packedPath: join(root, "packed"), serverPath: join(root, "server"), serverProfilePath: join(root, "sp"), steamcmdPath: join(root, "sc"), clientProfilesRoot: join(root, "cp") }) as Config;
const listing = () => (readdirSync(projects, { recursive: true }) as string[]).sort();

type Reply = { isError?: boolean; content: { text: string }[] };
function tool(name: string, register: (s: McpServer) => void) {
  const tools: Record<string, (a: Record<string, unknown>) => Promise<Reply>> = {};
  register({ registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<Reply>) => (tools[n] = h) } as unknown as McpServer);
  return tools[name];
}

beforeEach(() => {
  sys.unread = false;
  sys.rows = [{ pid: 9, name: "w.exe", created: 1, cmd: `"C:\\w.exe" -gproj "${join(live, "addon.gproj")}" -addonsDir "${join(root, "empty")}"` }];
});

describe.skipIf(process.platform !== "win32")("the shared write check", () => {
  it.each(["W2", "W9", "W0"])("lane %s: refuses the addon a running Workbench has open, new folders included", (lane) => {
    expect(() => assertWritable(configOf(lane), live, join(live, "Scripts", "Game", "X.c"))).toThrow("Workbench PID 9 has this addon open");
  });

  it("allows another addon, and any addon with no lane or on W1", () => {
    expect(() => assertWritable(configOf("W2"), other, join(other, "X.c"))).not.toThrow();
    for (const lane of [undefined, "W1"]) expect(() => assertWritable(configOf(lane), live, join(live, "X.c"))).not.toThrow();
    sys.rows = [];
    expect(() => assertWritable(configOf("W2"), live, join(live, "X.c"))).not.toThrow();
  });

  it("refuses when a running Workbench's project cannot be read, or the list cannot", () => {
    for (const cmd of ['"C:\\w.exe"', '"C:\\w.exe" -gproj addon.gproj', '"C:\\w.exe" -gproj "C:\\no\\such\\a.gproj"']) {
      sys.rows = [{ pid: 9, name: "w.exe", created: 1, cmd }];
      expect(() => assertWritable(configOf("W2"), other, join(other, "X.c")), cmd).toThrow("The project of Workbench PID 9 cannot be read");
    }
    sys.unread = true;
    expect(() => assertWritable(configOf("W2"), other, join(other, "X.c"))).toThrow("The running Workbenches could not be read");
  });

  it("refuses a target that is a hard link, which may lie in the open addon", () => {
    writeFileSync(join(live, "theirs.c"), "x");
    linkSync(join(live, "theirs.c"), join(other, "alias.c"));
    try {
      expect(() => assertWritable(configOf("W2"), other, join(other, "alias.c"))).toThrow("has a second hard link");
    } finally {
      rmSync(join(other, "alias.c"));
      rmSync(join(live, "theirs.c"));
    }
  });
});

describe.skipIf(process.platform !== "win32")("the dependencies a running Workbench loaded", () => {
  function addonsDir(name: string, addons: Record<string, string[]>) {
    const dir = join(root, name);
    const guid = (a: string) => a.padStart(16, "A").toUpperCase();
    const out: Record<string, string> = {};
    for (const [a, deps] of Object.entries(addons)) {
      out[a] = join(dir, a);
      mkdirSync(out[a], { recursive: true });
      writeFileSync(join(out[a], "addon.gproj"), `GameProject {\n ID "${a}"\n GUID "${guid(a)}"\n Dependencies {\n  "58D0FB3206B6F859"\n${deps.map((d) => `  "${guid(d)}"\n`).join("")} }\n}\n`);
    }
    return { dir, addons: out };
  }
  const runningWith = (project: string, dirs: string) => {
    sys.rows = [{ pid: 9, name: "w.exe", created: 1, cmd: `"C:\\w.exe" -gproj "${join(project, "addon.gproj")}" -addonsDir "${dirs}"` }];
  };
  const write = (dir: string, lane = "W2") => () => assertWritable(configOf(lane), dir, join(dir, "Scripts", "Game", "X.c"));

  it("refuses every dependency of its project, through other dependencies too, and no addon it did not load", () => {
    const deps = addonsDir("dep-ok", { D1: ["D2"], D2: [], Other: [] });
    const mine = addonsDir("dep-ok-main", { Main: ["D1"] }).addons.Main;
    runningWith(mine, `${join(root, "empty")}\\,${deps.dir}`);
    expect(write(mine)).toThrow("Workbench PID 9 has this addon open");
    for (const a of ["D1", "D2"]) expect(write(deps.addons[a]), a).toThrow("Workbench PID 9 loaded this addon as a dependency");
    expect(write(deps.addons.Other)).not.toThrow();
    expect(write(other)).not.toThrow();
    for (const lane of ["W1", undefined]) expect(() => assertWritable(configOf(lane), deps.addons.D1, join(deps.addons.D1, "X.c"))).not.toThrow();
  });

  it.each(["a dependency that is in none of its folders", "a dependency whose own .gproj cannot be parsed", "a project .gproj that cannot be parsed"])("with %s, refuses every addon under its -addonsDir folders", (what) => {
    const name = `dep-bad-${what.length}`;
    const deps = addonsDir(name, { D1: what.startsWith("a dependency that") ? ["Gone"] : [], Other: [] });
    const mine = addonsDir(`${name}-main`, { Main: ["D1"] }).addons.Main;
    if (what.includes("own .gproj")) writeFileSync(join(deps.addons.D1, "addon.gproj"), `GameProject {\n GUID "${"D1".padStart(16, "A")}"\n Dependencies {\n`);
    if (what.startsWith("a project")) writeFileSync(join(mine, "addon.gproj"), "GameProject {\n Dependencies {\n");
    runningWith(mine, deps.dir);
    expect(write(deps.addons.Other)).toThrow("cannot all be resolved");
    expect(write(deps.addons.D1)).toThrow(/Workbench PID 9/);
    expect(write(other)).not.toThrow();
  });

  it.each(["a relative one", "one cut by a stray quote"])("an -addonsDir that cannot be read (%s): nothing is written anywhere", (what) => {
    const mine = addonsDir(`dep-rel-${what.length}`, { Main: [] }).addons.Main;
    runningWith(mine, what === "a relative one" ? "mods" : "C:\\mods\\");
    expect(write(other)).toThrow("The -addonsDir of Workbench PID 9 cannot be read");
  });
});

describe.skipIf(process.platform !== "win32")("a Workbench running without -addonsDir", () => {
  const made = (...parts: string[]) => {
    const dir = join(root, ...parts);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "${parts.at(-1)}"\n GUID "2222222222222222"\n}\n`);
    return dir;
  };
  const mine = made("bare", "Main");
  const sibling = made("bare", "Sibling");
  const profile = join(root, "bare-profile");
  mkdirSync(join(profile, "logs"), { recursive: true });
  const write = (dir: string) => () => assertWritable(configOf("W2"), dir, join(dir, "Scripts", "Game", "X.c"));
  const unrelated = made("elsewhere", "deeper", "Unrelated");
  beforeEach(() => {
    vi.stubEnv("ENFUSION_WORKBENCH_PROFILE", profile);
    sys.rows = [{ pid: 9, name: "w.exe", created: 1, cmd: `"C:\\w.exe" -gproj "${join(mine, "addon.gproj")}"` }];
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(["a readable project", "a project .gproj that cannot be parsed"])("with %s, refuses its siblings, the projects folder and the profile addons, and nothing elsewhere", (what) => {
    if (what.includes("cannot")) writeFileSync(join(mine, "addon.gproj"), "GameProject {\n Dependencies {\n");
    expect(write(mine)).toThrow("Workbench PID 9 has this addon open");
    for (const dir of [sibling, other]) expect(write(dir), dir).toThrow("Workbench PID 9 was started without -addonsDir");
    const inProfile = join(profile, "addons", "New");
    mkdirSync(inProfile, { recursive: true });
    expect(write(inProfile)).toThrow("Nothing was written");
    expect(liveWriteRefusal(configOf("W2"), join(inProfile, "X.c"))).toContain("Workbench PID 9 was started without -addonsDir");
    expect(liveWriteRefusal(configOf("W2"), join(unrelated, "X.c"))).toBeUndefined();
    expect(write(unrelated)).not.toThrow();
    expect(write(join(root, "elsewhere"))).not.toThrow();
  });
});

describe.skipIf(process.platform !== "win32")("writers with a check of their own", () => {
  it("pak_extract on W2 writes the default scratch file but not into an open or unknown addon", async () => {
    const config = configOf("W2");
    const scratch = join(root, "scratch-w2");
    const run = tool("pak_extract", (s) => registerPakExtract(s, config, scratch));
    const path = "Configs/Base.conf";
    const outPath = join(live, "Configs", "LaneCheck.conf");
    expect((await run({ path })).isError).toBeUndefined();
    expect(readFileSync(join(scratch, "game", path), "utf8")).toBe("SCR_Foo {\n}\n");
    expect((await run({ path, outPath })).content[0].text).toContain("Workbench PID 9 has this addon open");
    expect(existsSync(outPath)).toBe(false);
    sys.unread = true;
    expect((await run({ path, outPath })).content[0].text).toContain("cannot be ruled out");
    expect(existsSync(outPath)).toBe(false);
  });
  const cases: [string, (c: Config) => Promise<Reply>][] = [
    ["addon_git_guard install", (c) => tool("addon_git_guard", (s) => registerAddonGitGuard(s, c))({ action: "install", gprojPath: join(live, "addon.gproj"), sharedRepoOk: true })],
    ["pak_extract into the open addon", (c) => tool("pak_extract", (s) => registerPakExtract(s, c, join(root, "scratch")))({ path: "Configs/Base.conf", outPath: join(live, "Configs", "Base.conf") })],
    ["mod compile of the open addon", (c) => tool("mod", (s) => registerMod(s, c, {} as never, {} as never))({ action: "compile", gprojPath: join(live, "addon.gproj") })],
    ["server config into the open addon", (c) => tool("server", (s) => registerServer(s, c))({ action: "config", configPath: join(live, "server.json"), name: "x", graceSec: 0, lines: 80 })],
  ];

  it.each(cases)("%s: refused on W3 with nothing written", async (_name, run) => {
    if (!existsSync(join(live, ".git", "HEAD"))) {
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["init", "-q", live], { windowsHide: true });
    }
    const before = listing();
    const r = await run(configOf("W3"));
    expect(r.content[0].text).toContain(laneActingRefusal({ lane: "W3" }, _name.startsWith("addon_git_guard") ? "addon_git_guard install" : "writing files"));
    if (!_name.startsWith("addon_git_guard")) expect(r.content[0].text).toContain("Workbench PID 9 has this addon open");
    expect(listing()).toEqual(before);
  });
});
