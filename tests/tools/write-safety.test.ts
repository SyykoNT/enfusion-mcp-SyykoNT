import { describe, it, expect, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import type { SearchEngine } from "../../src/index/search-engine.js";
import type { PatternLibrary } from "../../src/patterns/loader.js";
import { protectedAddonOf, resolveWriteAddon } from "../../src/utils/game-paths.js";
import { assertWritable } from "../../src/utils/safe-path.js";
import { rewriteFile } from "../../src/utils/rewrite-file.js";
import { writeJsonReplacing } from "../../src/utils/instances.js";
import { templateTarget } from "../../src/tools/wb-prefabs.js";
import { registerProject } from "../../src/tools/project.js";
import { registerAnimationGraph } from "../../src/tools/animation-graph.js";
import { registerPrefab } from "../../src/tools/prefab.js";
import { registerGameDuplicate } from "../../src/tools/game-duplicate.js";
import { registerAddonGitGuard } from "../../src/tools/addon-git-guard.js";
import { registerMod } from "../../src/tools/mod.js";
import { COMMIT_MSG } from "../../src/release/hooks.js";
import { WorkbenchClient as Client } from "../../src/workbench/client.js";

vi.mock("../../src/utils/process.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/process.js")>()), findPids: () => [] }));

const root = mkdtempSync(join(tmpdir(), "emcp-ws-"));
const projects = join(root, "projects");
const game = join(root, "game");
mkdirSync(join(game, "addons", "data", "Configs"), { recursive: true });
writeFileSync(join(game, "addons", "data", "Configs", "Base.conf"), "SCR_Foo {\n}\n");
const addon = (name: string, guid = "1234567890ABCDEF", base = projects) => {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "${name}ID"\n GUID "${guid}"\n}\n`);
  return dir;
};
const prot = addon("ProtectedLongFolderName", "AAAAAAAAAAAAAAAA");
const config = { projectPath: projects, gamePath: game, workbenchPath: join(root, "tools"), protectedAddons: ["ProtectedLongFolderName"], githubOwners: ["me"] } as unknown as Config;

type Result = { content: { text: string }[]; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<Result>;
const tools: Record<string, Handler> = {};
const server = { registerTool: (name: string, _def: unknown, h: Handler) => { tools[name] = h; } } as unknown as McpServer;
registerProject(server, config);
registerAnimationGraph(server, config);
registerPrefab(server, config);
registerGameDuplicate(server, config, {} as WorkbenchClient);
registerAddonGitGuard(server, config);
registerMod(server, config, {} as SearchEngine, { get: () => undefined, list: () => [] } as unknown as PatternLibrary);

const err = (r: ReturnType<typeof resolveWriteAddon>) => ("error" in r ? r.error : "");
const tryLink = (fn: () => void) => { try { fn(); return true; } catch { return false; } };

describe("folder-name protection on the canonical path", () => {
  const alias = join(root, "alias");
  const linked = tryLink(() => symlinkSync(prot, alias, "junction"));
  it.skipIf(!linked)("refuses a protected folder reached through a differently named junction", () => {
    expect(err(resolveWriteAddon(config, { projectPath: alias }))).toMatch(/is protected/);
  });

  const short = process.platform === "win32"
    ? (spawnSync("cmd", ["/d", "/s", "/c", `"for %I in ("${prot}") do @echo %~sI"`], { encoding: "utf-8", windowsVerbatimArguments: true }).stdout ?? "").trim()
    : "";
  it.skipIf(!short || short.toLowerCase() === prot.toLowerCase())("refuses a protected folder reached through its 8.3 short name", () => {
    expect(err(resolveWriteAddon(config, { projectPath: short }))).toMatch(/is protected/);
  });
});

describe("hard links", () => {
  const other = addon("HardOther");
  const mine = addon("HardMine");
  mkdirSync(join(other, "Scripts"));
  mkdirSync(join(mine, "Scripts"));
  writeFileSync(join(other, "Scripts", "Shared.c"), "original");
  const linked = tryLink(() => linkSync(join(other, "Scripts", "Shared.c"), join(mine, "Scripts", "Shared.c")));

  it.skipIf(!linked)("project write refuses a file with another hard link and changes neither copy", async () => {
    const r = await tools.project({ action: "write", path: "HardMine/Scripts/Shared.c", content: "changed" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/hard link/);
    expect(readFileSync(join(other, "Scripts", "Shared.c"), "utf-8")).toBe("original");
  });

});

describe("generators never overwrite", () => {
  const anim = {
    vehicleName: "WS_Truck", vehicleType: "wheeled", wheelCount: 4, hasTurret: false, hasSuspensionIK: false, hasShockAbsorbers: false,
    hasSteeringLinkage: false, seatTypes: ["driver"], dialList: [], step: "all", outputPath: "Assets/WS",
  };
  for (const action of ["author", "setup"]) {
    it(`animation_graph ${action} keeps an edited file on a second run`, async () => {
      const dir = addon(`Anim_${action}`);
      expect((await tools.animation_graph({ ...anim, action, projectPath: dir })).isError).toBeFalsy();
      const ast = join(dir, "Assets", "WS", "WS_Truck.ast");
      writeFileSync(ast, "edited");
      const r = await tools.animation_graph({ ...anim, action, projectPath: dir });
      expect(r.content[0].text).toMatch(/already exists/);
      expect(readFileSync(ast, "utf-8")).toBe("edited");
    });
  }

  it("animation_graph setup step agr reports a collision as an error", async () => {
    const dir = addon("Anim_agr");
    mkdirSync(join(dir, "Assets", "WS"), { recursive: true });
    writeFileSync(join(dir, "Assets", "WS", "WS_Truck.ast"), "kept");
    const r = await tools.animation_graph({ ...anim, action: "setup", step: "agr", projectPath: dir });
    expect(r.isError).toBe(true);
  });

  it("animation_graph author writes neither file when one of the pair exists", async () => {
    const dir = addon("Anim_pair");
    mkdirSync(join(dir, "Assets", "WS"), { recursive: true });
    writeFileSync(join(dir, "Assets", "WS", "WS_Truck.ast"), "kept");
    const r = await tools.animation_graph({ ...anim, action: "author", projectPath: dir });
    expect(r.isError).toBe(true);
    expect(existsSync(join(dir, "Assets", "WS", "WS_Truck.agr"))).toBe(false);
  });

  it("prefab create keeps a .meta left without its .et", async () => {
    const dir = addon("PrefabMeta");
    mkdirSync(join(dir, "Prefabs"));
    writeFileSync(join(dir, "Prefabs", "WS_Thing.et.meta"), "old guid");
    const r = await tools.prefab({ action: "create", name: "WS_Thing", prefabType: "generic", projectPath: dir });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/already exists/);
    expect(readFileSync(join(dir, "Prefabs", "WS_Thing.et.meta"), "utf-8")).toBe("old guid");
    expect(existsSync(join(dir, "Prefabs", "WS_Thing.et"))).toBe(false);
  });

  it("game_duplicate keeps a .meta left without its file", async () => {
    const dir = addon("DupMeta");
    mkdirSync(join(dir, "Configs"));
    writeFileSync(join(dir, "Configs", "Copy.conf.meta"), "old guid");
    const r = await tools.game_duplicate({ sourcePath: "Configs/Base.conf", destPath: "Configs/Copy.conf", register: false, projectPath: dir });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/already exists/);
    expect(readFileSync(join(dir, "Configs", "Copy.conf.meta"), "utf-8")).toBe("old guid");
    expect(existsSync(join(dir, "Configs", "Copy.conf"))).toBe(false);
  });
});

const hasGit = spawnSync("git", ["--version"]).status === 0;
describe.skipIf(!hasGit)("addon_git_guard install", { timeout: 60_000 }, () => {
  const g = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "pipe" });
  it("refuses a linked worktree whose hooks folder is in a protected addon's repo", async () => {
    g(prot, "init", "-q");
    g(prot, "add", "addon.gproj");
    g(prot, "commit", "-q", "-m", "init");
    const wt = join(projects, "Worktree");
    g(prot, "worktree", "add", "-q", wt);
    const r = await tools.addon_git_guard({ action: "install", addonName: "Worktree", hooks: ["pre-commit"] });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/other worktree|outside the addon/);
    expect(existsSync(join(prot, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it("refuses the main worktree of a repo that has another worktree, and a gprojPath that is no .gproj", async () => {
    const main = addon("MainRepo", "BBBBBBBBBBBBBBBB");
    g(main, "init", "-q");
    g(main, "add", "addon.gproj");
    g(main, "commit", "-q", "-m", "init");
    g(main, "worktree", "add", "-q", join(root, "MainRepo-wt"));
    const r = await tools.addon_git_guard({ action: "install", addonName: "MainRepo", hooks: ["pre-commit"] });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/other worktree/);
    expect(existsSync(join(main, ".git", "hooks", "pre-commit"))).toBe(false);
    writeFileSync(join(prot, "README.md"), "x");
    const readme = await tools.addon_git_guard({ action: "install", gprojPath: join(prot, "README.md"), hooks: ["pre-commit"] });
    expect(readme.isError).toBe(true);
    expect(readme.content[0].text).toMatch(/No \.gproj/);
  });

  it("refuses a hooks folder redirected by a junction to another repo", async ({ skip }) => {
    const host = addon("HooksHost", "EEEEEEEEEEEEEEEE");
    g(host, "init", "-q");
    const vendor = join(host, "Vendor");
    mkdirSync(vendor);
    g(vendor, "init", "-q");
    const hooks = join(host, ".git", "hooks");
    rmSync(hooks, { recursive: true, force: true });
    if (!tryLink(() => symlinkSync(join(vendor, ".git", "hooks"), hooks, "junction"))) skip();
    const r = await tools.addon_git_guard({ action: "install", addonName: "HooksHost", hooks: ["pre-commit"] });
    expect(r.isError).toBe(true);
    expect(existsSync(join(vendor, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it("writes no hook when another one it must replace is hard-linked", async ({ skip }) => {
    const dir = addon("LinkedHook", "ABABABABABABABAB");
    g(dir, "init", "-q");
    const hooks = join(dir, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    const other = join(root, "old-commit-msg");
    writeFileSync(other, COMMIT_MSG.replace(/v\d+/, "v1"));
    if (!tryLink(() => linkSync(other, join(hooks, "commit-msg")))) skip();
    vi.stubEnv("ENFUSION_TEXT_STYLE", "strict");
    try {
      const r = await tools.addon_git_guard({ action: "install", addonName: "LinkedHook" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/second hard link/);
      expect(existsSync(join(hooks, "pre-commit"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("writes no hook when another one it must replace is a link inside the repo", async ({ skip }) => {
    const dir = addon("SymHook", "CDCDCDCDCDCDCDCD");
    g(dir, "init", "-q");
    const hooks = join(dir, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "old"), COMMIT_MSG.replace(/v\d+/, "v1"));
    if (!tryLink(() => symlinkSync(join(hooks, "old"), join(hooks, "commit-msg"), "file"))) skip();
    vi.stubEnv("ENFUSION_TEXT_STYLE", "strict");
    try {
      expect((await tools.addon_git_guard({ action: "install", addonName: "SymHook" })).isError).toBe(true);
      expect(existsSync(join(hooks, "pre-commit"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("checks only the hooks it writes", async ({ skip }) => {
    const solo = addon("Solo", "CCCCCCCCCCCCCCCC");
    g(solo, "init", "-q");
    const hooks = join(solo, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(root, "elsewhere"), "x");
    if (!tryLink(() => linkSync(join(root, "elsewhere"), join(hooks, "commit-msg")))) skip();
    const r = await tools.addon_git_guard({ action: "install", addonName: "Solo", hooks: ["pre-commit"] });
    expect(r.isError).toBeFalsy();
    expect(existsSync(join(hooks, "pre-commit"))).toBe(true);
  });
});

describe("mod create", () => {
  it("refuses a parent inside an addon whose descriptor is .GPROJ", async () => {
    const outer = join(root, "Upper");
    mkdirSync(join(outer, "Inner"), { recursive: true });
    writeFileSync(join(outer, "Campaign.GPROJ"), "GameProject {\n}\n");
    const r = await tools.mod({ action: "create", name: "NewAddon", projectPath: join(outer, "Inner") });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/inside the addon/);
    expect(existsSync(join(outer, "Inner", "NewAddon"))).toBe(false);
  });
});

describe("project write keeps the file's line endings (F17.19)", () => {
  const dir = addon("Eol");
  const file = (name: string, text: string) => { writeFileSync(join(dir, name), text); return name; };
  const write = async (name: string, content: string) => {
    expect((await tools.project({ action: "write", path: `Eol/${name}`, content })).isError).toBeFalsy();
    return readFileSync(join(dir, name), "latin1");
  };
  it("CRLF file, LF content", async () => {
    expect(await write(file("crlf.c", "a\r\nb\r\n"), "a\nx\nb\n")).toBe("a\r\nx\r\nb\r\n");
  });
  it("LF file, CRLF content", async () => {
    expect(await write(file("lf.c", "a\nb\n"), "a\r\nx\r\nb\r\n")).toBe("a\nx\nb\n");
  });
  it("mixed file and new file: content as given", async () => {
    expect(await write(file("mixed.c", "a\r\nb\n"), "a\nx\r\nb\n")).toBe("a\nx\r\nb\n");
    expect(await write("new.c", "a\r\nb\n")).toBe("a\r\nb\n");
  });
});

describe("protection by the real destination and by every descriptor", () => {
  it("project write refuses a junction in an open addon that leads into a protected addon nested in it", async ({ skip }) => {
    const open = addon("OpenHost");
    const locked = addon("Locked", "AAAAAAAAAAAAAAAA", open);
    mkdirSync(join(locked, "Scripts"));
    writeFileSync(join(locked, "Scripts", "X.c"), "protected");
    if (!tryLink(() => symlinkSync(join(locked, "Scripts"), join(open, "Alias"), "junction"))) skip();
    const cfg = { ...config, protectedAddons: ["AAAAAAAAAAAAAAAA"] } as Config;
    expect(() => assertWritable(cfg, open, join(open, "Alias", "X.c"))).toThrow(/protected addon/);
  });

  it("a second descriptor with a protected GUID protects the folder, in any extension case", () => {
    const dir = addon("TwoDescriptors", "1111111111111111");
    writeFileSync(join(dir, "A.GPROJ"), `GameProject {\n ID "Free"\n GUID "2222222222222222"\n}\n`);
    writeFileSync(join(dir, "Z.GPROJ"), `GameProject {\n ID "Locked"\n GUID "DDDDDDDDDDDDDDDD"\n}\n`);
    expect(err(resolveWriteAddon({ ...config, protectedAddons: ["DDDDDDDDDDDDDDDD"] } as Config, { projectPath: dir }))).toMatch(/is protected/);
  });
});

describe("descriptor values the line reader misses", () => {
  it("a GUID followed by a comment still protects", () => {
    const dir = addon("Commented", "1111111111111111");
    writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "Commented"\n GUID "FFFFFFFFFFFFFFFF" // project\n}\n`);
    expect(err(resolveWriteAddon({ ...config, protectedAddons: ["FFFFFFFFFFFFFFFF"] } as Config, { projectPath: dir }))).toMatch(/is protected/);
  });
});

describe.skipIf(process.platform !== "win32")("a nested addon folder that cannot be listed", () => {
  it("the shared guard refuses a write below it", ({ skip }) => {
    const open = addon("OpenUnlisted");
    const locked = addon("LockedUnlisted", "AAAAAAAAAAAAAAAA", open);
    mkdirSync(join(locked, "Scripts"));
    const user = process.env.USERNAME ?? "";
    if (spawnSync("icacls", [locked, "/deny", `${user}:(RD)`]).status !== 0) skip();
    try {
      expect(() => assertWritable({ ...config, protectedAddons: ["AAAAAAAAAAAAAAAA"] } as Config, open, join(locked, "Scripts", "X.c"))).toThrow(/cannot be listed/);
    } finally {
      spawnSync("icacls", [locked, "/remove:d", user]);
    }
  });
});

describe.skipIf(process.platform !== "win32")("mod create with an unreadable parent", () => {
  it("refuses when a folder above cannot be listed", async ({ skip }) => {
    const parent = join(root, "Unreadable");
    mkdirSync(join(parent, "Inner"), { recursive: true });
    const user = process.env.USERNAME ?? "";
    if (spawnSync("icacls", [parent, "/deny", `${user}:(RD)`]).status !== 0) skip();
    try {
      const r = await tools.mod({ action: "create", name: "NewAddon", projectPath: join(parent, "Inner") });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/cannot be read/);
      expect(existsSync(join(parent, "Inner", "NewAddon"))).toBe(false);
    } finally {
      spawnSync("icacls", [parent, "/remove:d", user]);
    }
  });
});

describe("round 3", () => {
  it("a descriptor nested in a protected addon does not unprotect what is below it", async () => {
    const locked = addon("Locked3", "9999999999999999");
    mkdirSync(join(locked, "Scripts"));
    writeFileSync(join(locked, "Scripts", "test.GPROJ"), `GameProject {\n ID "Other"\n GUID "8888888888888888"\n}\n`);
    const cfg = { ...config, protectedAddons: ["9999999999999999"] } as Config;
    expect(() => assertWritable(cfg, join(locked, "Scripts"), join(locked, "Scripts", "X.c"))).toThrow(/protected addon/);
  });

  it("rewriteFile writes a file whose name is near the length limit", () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-"));
    const f = join(dir, "a".repeat(213) + ".c");
    writeFileSync(f, "old\r\n");
    expect(rewriteFile(f, "new\n")).toBe(5);
    expect(readFileSync(f, "latin1")).toBe("new\r\n");
  });

  it.skipIf(process.platform !== "win32")("rewriteFile refuses when the old file's line endings cannot be read", ({ skip }) => {
    const f = join(mkdtempSync(join(tmpdir(), "ws-")), "locked.c");
    writeFileSync(f, "a\r\n");
    const user = process.env.USERNAME ?? "";
    if (spawnSync("icacls", [f, "/deny", `${user}:(R)`]).status !== 0) skip();
    try {
      expect(() => rewriteFile(f, "b\n")).toThrow();
    } finally {
      spawnSync("icacls", [f, "/remove:d", user]);
    }
    expect(readFileSync(f, "latin1")).toBe("a\r\n");
  });
});

describe("round 4", () => {
  const outer = addon("Outer4", "7777777777777777");
  const child = addon("Child4", "6666666666666666", outer);
  const cfg = { ...config, protectedAddons: ["7777777777777777"] } as Config;
  it("an addon nested in a protected addon is protected too", () => {
    expect(err(resolveWriteAddon(cfg, { projectPath: child }))).toMatch(/is protected/);
  });

  it("wb_prefabs refuses a template path inside a protected addon nested in the target", () => {
    const host = addon("Host4", "5555555555555555");
    addon("Locked4", "7777777777777777", host);
    const r = templateTarget(cfg, { projectPath: host, templatePath: "Locked4/Prefabs/New.et" });
    expect("error" in r && r.error).toMatch(/inside the protected addon/);
  });

  it("writeJsonReplacing keeps CRLF of the record it replaces", () => {
    const f = join(mkdtempSync(join(tmpdir(), "ws-")), "run.json");
    writeFileSync(f, "{\r\n}\r\n");
    writeJsonReplacing(f, { a: 1 }, { keepTimes: true });
    expect(readFileSync(f, "latin1")).toBe("{\r\n  \"a\": 1\r\n}");
  });
});

describe("round 5", () => {
  it("mod create refuses a junction that sits inside an addon and leads out of it", async ({ skip }) => {
    const outer = addon("Outer5", "4444444444444444");
    const plain = mkdtempSync(join(tmpdir(), "ws-plain-"));
    const link = join(outer, "OtherProjects");
    if (!tryLink(() => symlinkSync(plain, link, "junction"))) skip();
    const r = await tools.mod({ action: "create", name: "New5", projectPath: link });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/inside the addon/);
    expect(existsSync(join(plain, "New5"))).toBe(false);
  });

  it("a folder without its own descriptor inside a protected addon keeps its handlers", () => {
    const locked = addon("Locked5", "3333333333333333");
    mkdirSync(join(locked, "Demo"));
    const client = new Client("127.0.0.1", 5799, { ...config, protectedAddons: ["3333333333333333"] } as Config);
    expect(client.isProtectedMod(join(locked, "Demo"))).toBe(true);
  });
});

describe("round 6", () => {
  const cfg = { ...config, protectedAddons: ["2323232323232323"] } as Config;
  it.skipIf(process.platform !== "win32")("cleanup deletes nothing when a folder cannot be listed", async ({ skip }) => {
    const a = addon("CleanA", "3434343434343434");
    const ping = join(a, "Scripts", "WorkbenchGame", "EnfusionMCP", "EMCP_WB_Ping.c");
    mkdirSync(dirname(ping), { recursive: true });
    writeFileSync(ping, "x");
    const b = addon("CleanB", "4545454545454545");
    const user = process.env.USERNAME ?? "";
    if (spawnSync("icacls", [b, "/deny", `${user}:(RD)`]).status !== 0) skip();
    try {
      await expect(new Client("127.0.0.1", 5799, cfg).cleanupHandlers([a, b])).rejects.toThrow(/cannot be listed/);
      expect(existsSync(ping)).toBe(true);
    } finally {
      spawnSync("icacls", [b, "/remove:d", user]);
    }
  });

  it("with nothing protected, a broken descriptor does not matter", ({ skip }) => {
    const dir = join(projects, "Broken6");
    mkdirSync(dir);
    if (!tryLink(() => symlinkSync(join(dir, "gone"), join(dir, "old.gproj"), "junction"))) skip();
    expect(protectedAddonOf({ ...config, protectedAddons: [] } as Config, join(dir, "x"))).toBeNull();
  });
});
