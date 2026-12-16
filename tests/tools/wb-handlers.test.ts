import { describe, it, expect, vi, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";

const sys = vi.hoisted(() => ({ noGit: false, gitCalls: 0 }));
vi.mock("../../src/release/git.js", async (orig) => {
  const real = await orig<typeof import("../../src/release/git.js")>();
  return {
    ...real,
    gitOrNull: (dir: string, args: string[]) => {
      sys.gitCalls++;
      if (sys.noGit) throw new Error("git not found on PATH");
      return real.gitOrNull(dir, args);
    },
  };
});
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { WorkbenchClient } from "../../src/workbench/client.js";
import { registerWbLaunch } from "../../src/tools/wb-launch.js";
import { UNLISTED } from "../../src/utils/game-paths.js";

vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldWhereItCan(orig));

const home = mkdtempSync(join(tmpdir(), "emcp-wh-home-"));
process.env.USERPROFILE = process.env.HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }), 120_000);

const H = join("Scripts", "WorkbenchGame", "EnfusionMCP");
const bundled = fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url));
const BUNDLED = readdirSync(bundled).filter((f) => f.endsWith(".c"));
const g = (dir: string, ...a: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=", ...a], { encoding: "utf-8" });

type Result = { content: { text: string }[]; isError?: boolean };
function setup(opts: { git?: boolean; base?: string; profile?: string } = {}) {
  const projects = opts.base ?? join(mkdtempSync(join(home, "wh-")), "projects");
  const addon = join(projects, "Coalition-Reforger-Framework");
  mkdirSync(join(addon, H), { recursive: true });
  writeFileSync(join(addon, "addon.gproj"), `GameProject {\n ID "CRF"\n GUID "5EB3564A02CE294F"\n}\n`);
  writeFileSync(join(addon, H, "SYK_Own.c"), "// the owner's script\n");
  writeFileSync(join(addon, "Mission.conf"), "mission work\n");
  if (opts.git) {
    g(addon, "init", "-q");
    g(addon, "add", "addon.gproj", "Mission.conf");
    g(addon, "commit", "-q", "--no-verify", "-m", "init");
  }
  const config = { projectPath: projects, protectedAddons: ["5EB3564A02CE294F"], profile: opts.profile } as Config;
  const tools: Record<string, (a: Record<string, unknown>) => Promise<Result>> = {};
  const fake = { registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<Result>) => { tools[n] = h; } };
  const client = new WorkbenchClient("127.0.0.1", 1, config);
  registerWbLaunch(fake as unknown as McpServer, config, client);
  const run = (action: string) => tools.wb_handlers({ action, gprojPath: join(addon, "addon.gproj") });
  const emcp = () => readdirSync(join(addon, H)).filter((f) => f.startsWith("EMCP_"));
  return { addon, run, emcp, tools, client };
}
function snap(dir: string, skip = ""): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (f === ".git" || (skip && p.startsWith(skip))) continue;
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p)] = readFileSync(p).toString("base64");
    }
  };
  walk(dir);
  return out;
}

describe("wb_handlers on a protected addon", { timeout: 120_000 }, () => {
  it("install writes only the EMCP_* files and the exclude line; other files are untouched; git status stays clean", async () => {
    const s = setup({ git: true });
    const others = snap(s.addon, join(s.addon, H));
    const own = readFileSync(join(s.addon, H, "SYK_Own.c"), "utf-8");
    const r = await s.run("install");
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/Handlers installed.*\(protected\): 31 file\(s\) written/);
    expect(r.content[0].text).toMatch(/Added Scripts\/WorkbenchGame\/EnfusionMCP\/ to .*exclude/);
    expect(r.content[0].text).toMatch(/Restart Workbench/);
    expect(s.emcp().sort()).toEqual(BUNDLED.sort());
    expect(readFileSync(join(s.addon, H, "SYK_Own.c"), "utf-8")).toBe(own);
    expect(snap(s.addon, join(s.addon, H))).toEqual(others);
    expect(readFileSync(join(s.addon, ".git", "info", "exclude"), "utf-8")).toMatch(/^Scripts\/WorkbenchGame\/EnfusionMCP\/$/m);
    expect(g(s.addon, "status", "--short")).toBe("");
  });

  it("adds the diag handler to an addon with the preceding handler set", async () => {
    const s = setup();
    const file = "EMCP_WB_DiagMenu.c";
    for (const old of BUNDLED.filter((f) => f !== file)) cpSync(join(bundled, old), join(s.addon, H, old));
    expect(s.client.handlerFiles(s.addon).missing).toEqual([file]);
    expect((await s.run("install")).isError).toBeUndefined();
    expect(readFileSync(join(s.addon, H, file))).toEqual(readFileSync(join(bundled, file)));
  });

  it("adds the texture import handler to an addon with the preceding handler set", async () => {
    const s = setup();
    const file = "EMCP_WB_TextureImport.c";
    for (const old of BUNDLED.filter((f) => f !== file)) cpSync(join(bundled, old), join(s.addon, H, old));
    expect(s.client.handlerFiles(s.addon).missing).toEqual([file]);
    expect((await s.run("install")).isError).toBeUndefined();
    expect(readFileSync(join(s.addon, H, file))).toEqual(readFileSync(join(bundled, file)));
  });

  it("install replaces stale handlers, leaves unknown EMCP_* files, and a second install writes nothing", async () => {
    const s = setup();
    cpSync(bundled, join(s.addon, H), { recursive: true });
    writeFileSync(join(s.addon, H, "EMCP_WB_Ping.c"), "// old\n");
    writeFileSync(join(s.addon, H, "EMCP_WB_Retired.c"), "// from an older MCP\n");
    const r = await s.run("install");
    expect(r.content[0].text).toMatch(/1 file\(s\) written, 1 stale replaced \(EMCP_WB_Ping\.c\), 30 already current/);
    expect(r.content[0].text).toMatch(/Not touched: .*EMCP_WB_Retired\.c/);
    expect(readFileSync(join(s.addon, H, "EMCP_WB_Ping.c")).equals(readFileSync(join(bundled, "EMCP_WB_Ping.c")))).toBe(true);
    expect(readFileSync(join(s.addon, H, "EMCP_WB_Retired.c"), "utf-8")).toBe("// from an older MCP\n");
    const again = await s.run("install");
    expect(again.content[0].text).toMatch(/0 file\(s\) written, 31 already current/);
    expect(again.content[0].text).not.toMatch(/Restart Workbench/);
  });

  it("an addon with the 644d720a handler set lists EMCP_WB_LayoutOverlay.c as missing, and install writes it", async () => {
    const s = setup();
    cpSync(bundled, join(s.addon, H), { recursive: true });
    rmSync(join(s.addon, H, "EMCP_WB_LayoutOverlay.c"));
    expect(s.client.handlerFiles(s.addon).missing).toEqual(["EMCP_WB_LayoutOverlay.c"]);
    const r = await s.run("install");
    expect(r.content[0].text).toMatch(/1 file\(s\) written, 30 already current/);
    expect(readFileSync(join(s.addon, H, "EMCP_WB_LayoutOverlay.c")).equals(readFileSync(join(bundled, "EMCP_WB_LayoutOverlay.c")))).toBe(true);
    expect(s.client.handlerFiles(s.addon).missing).toEqual([]);
  });

  it("install refuses when handler files are committed, and writes nothing", async () => {
    const s = setup({ git: true });
    writeFileSync(join(s.addon, H, "EMCP_WB_Ping.c"), "// committed by mistake\n");
    g(s.addon, "add", "-f", join(H, "EMCP_WB_Ping.c"));
    g(s.addon, "commit", "-q", "--no-verify", "-m", "oops");
    const before = snap(s.addon);
    const exclude = readFileSync(join(s.addon, ".git", "info", "exclude"), "utf-8");
    const r = await s.run("install");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/committed in this repo.*git rm -r --cached/);
    expect(snap(s.addon)).toEqual(before);
    expect(readFileSync(join(s.addon, ".git", "info", "exclude"), "utf-8")).toBe(exclude);
  });

  it("install refuses an addon in a forbidden root (install, Workshop cache or ENFUSION_FORBIDDEN_DIRS)", async () => {
    const denied = mkdtempSync(join(home, "denied-"));
    process.env.ENFUSION_FORBIDDEN_DIRS = denied;
    try {
      const s = setup({ base: join(denied, "projects") });
      const r = await s.run("install");
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/is inside/);
      expect(s.emcp()).toEqual([]);
    } finally {
      delete process.env.ENFUSION_FORBIDDEN_DIRS;
    }
  });

  it("remove deletes only EMCP_* files, keeps other files and the exclude line", async () => {
    const s = setup({ git: true });
    await s.run("install");
    const exclude = readFileSync(join(s.addon, ".git", "info", "exclude"), "utf-8");
    const r = await s.run("remove");
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/31 EMCP_\* file\(s\) deleted/);
    expect(s.emcp()).toEqual([]);
    expect(existsSync(join(s.addon, H, "SYK_Own.c"))).toBe(true);
    expect(readFileSync(join(s.addon, ".git", "info", "exclude"), "utf-8")).toBe(exclude);
  });

  it("status reports current, stale and missing without writing", async () => {
    const s = setup({ git: true });
    cpSync(bundled, join(s.addon, H), { recursive: true });
    writeFileSync(join(s.addon, H, "EMCP_WB_Ping.c"), "// old\n");
    rmSync(join(s.addon, H, "EMCP_WB_Clipboard.c"));
    const before = snap(s.addon);
    const r = await s.run("status");
    expect(r.content[0].text).toMatch(/- current: 29\b/);
    expect(r.content[0].text).toMatch(/- stale .*: EMCP_WB_Ping\.c/);
    expect(r.content[0].text).toMatch(/- missing: EMCP_WB_Clipboard\.c/);
    expect(r.content[0].text).toMatch(/ignored by git: no; tracked handler files: none/);
    expect(snap(s.addon)).toEqual(before);
  });

  it("refuses a path that is not an existing .gproj", async () => {
    const s = setup();
    const r = await s.tools.wb_handlers({ action: "install", gprojPath: join(s.addon, "Mission.conf") });
    expect(r.isError).toBe(true);
    expect(s.emcp()).toEqual([]);
  });

  it("install refuses a protected git repo when git is not on PATH, and writes nothing (B1)", async () => {
    const s = setup({ git: true });
    const before = snap(s.addon);
    sys.noGit = true;
    try {
      const r = await s.run("install");
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/protected git repo, but git was not found on PATH.*Nothing was copied/s);
    } finally {
      sys.noGit = false;
    }
    expect(snap(s.addon)).toEqual(before);
  });

  it("install still needs git when protection is unknown", async () => {
    const s = setup({ git: true });
    const before = snap(s.addon);
    vi.spyOn(s.client as unknown as { protectingAddon: () => string }, "protectingAddon").mockReturnValue(`C:\\x${UNLISTED}`);
    sys.noGit = true;
    try {
      await expect(s.client.writeHandlers(s.addon)).rejects.toThrow(/may be a protected git repo .*cannot be listed.*git was not found on PATH.*Nothing was copied/s);
    } finally {
      sys.noGit = false;
    }
    expect(snap(s.addon)).toEqual(before);
  });

  it("without git on PATH, a protected addon outside git and an unprotected git addon still install with the note", async () => {
    const plain = setup();
    sys.noGit = true;
    try {
      expect((await plain.run("install")).isError).toBeUndefined();
      expect(plain.emcp()).toHaveLength(31);
      const free = setup({ git: true });
      const config = { projectPath: join(free.addon, ".."), protectedAddons: [] as string[] } as Config;
      const r = await new WorkbenchClient("127.0.0.1", 1, config).writeHandlers(free.addon);
      expect(r.written).toHaveLength(31);
      expect(r.gitNote).toMatch(/git was not found on PATH/);
    } finally {
      sys.noGit = false;
    }
  });

  it("remove refuses a protected addon in a forbidden root and keeps its files (B2)", async () => {
    const denied = mkdtempSync(join(home, "denied-"));
    const s = setup({ base: join(denied, "projects") });
    cpSync(bundled, join(s.addon, H), { recursive: true });
    process.env.ENFUSION_FORBIDDEN_DIRS = denied;
    try {
      const r = await s.run("remove");
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/is inside/);
    } finally {
      delete process.env.ENFUSION_FORBIDDEN_DIRS;
    }
    expect(s.emcp()).toHaveLength(31);
  });

  it("refused retries do not repeat the exclude line (N1)", async () => {
    const s = setup({ git: true });
    writeFileSync(join(s.addon, ".gitignore"), "!Scripts/WorkbenchGame/EnfusionMCP/\n");
    for (let i = 0; i < 2; i++) {
      const r = await s.run("install");
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/still does not ignore/);
    }
    const lines = readFileSync(join(s.addon, ".git", "info", "exclude"), "utf-8").split(/\r?\n/);
    expect(lines.filter((l) => l === "Scripts/WorkbenchGame/EnfusionMCP/")).toHaveLength(1);
    expect(s.emcp()).toEqual([]);
  });

  it("refuses when the handler folder is a junction into a forbidden root (N2)", async () => {
    const denied = mkdtempSync(join(home, "denied-"));
    const s = setup();
    const own = join(s.addon, H, "SYK_Own.c");
    const target = join(denied, "elsewhere");
    mkdirSync(target);
    rmSync(join(s.addon, H), { recursive: true });
    symlinkSync(target, join(s.addon, H), "junction");
    process.env.ENFUSION_FORBIDDEN_DIRS = denied;
    try {
      for (const action of ["install", "remove"]) {
        const r = await s.run(action);
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toMatch(/is inside/);
      }
    } finally {
      delete process.env.ENFUSION_FORBIDDEN_DIRS;
    }
    expect(readdirSync(target)).toEqual([]);
    expect(existsSync(own)).toBe(false);
  });

  it("wb_cleanup still keeps a protected addon's handlers", async () => {
    const s = setup();
    await s.run("install");
    const r = await s.tools.wb_cleanup({ modDir: s.addon });
    expect(r.isError).toBe(true);
    expect(s.emcp()).toHaveLength(31);
  });
});

describe("wb_handlers in profile mode", () => {
  it.each(["install", "remove"])("I9 %s is refused with no read, git check, write or delete", async (action) => {
    const s = setup({ git: true, profile: "b" });
    if (action === "remove") cpSync(bundled, join(s.addon, H), { recursive: true });
    const before = snap(s.addon);
    const exclude = readFileSync(join(s.addon, ".git", "info", "exclude"), "utf-8");
    const spies = (["writeHandlers", "cleanupHandlers", "handlerFiles", "isProtectedMod"] as const).map((m) => vi.spyOn(s.client, m));
    sys.gitCalls = 0;
    const refused = {
      content: [{ type: "text", text: `**Not done.** wb_handlers ${action} does not run in profile mode (HTTP profiles); run it from a stdio session.` }],
      isError: true,
    };
    expect(await s.run(action)).toEqual(refused);
    expect(await s.tools.wb_handlers({ action, gprojPath: join(s.addon, "nowhere.gproj") })).toEqual(refused);
    for (const f of spies) expect(f).not.toHaveBeenCalled();
    expect(sys.gitCalls).toBe(0);
    expect(snap(s.addon)).toEqual(before);
    expect(readFileSync(join(s.addon, ".git", "info", "exclude"), "utf-8")).toBe(exclude);
  });

  it.each(["modDir", "all", "both"])("N5 wb_cleanup with %s is refused with no read or delete", async (kind) => {
    const s = setup({ profile: "b" });
    writeFileSync(join(s.addon, "addon.gproj"), `GameProject {\n ID "Mine"\n GUID "1111111111111111"\n}\n`);
    cpSync(bundled, join(s.addon, H), { recursive: true });
    const before = snap(s.addon);
    const spies = (["cleanupHandlers", "listInstalledHandlerMods", "projectAddons", "handlerFiles", "isProtectedMod"] as const).map((m) => vi.spyOn(s.client, m));
    const args = { modDir: kind === "all" ? undefined : s.addon, all: kind === "modDir" ? undefined : true };
    expect(await s.tools.wb_cleanup(args)).toEqual({
      content: [{ type: "text", text: "**Not done.** wb_cleanup does not remove handlers in profile mode (HTTP profiles); run it from a stdio session." }],
      isError: true,
    });
    for (const f of spies) expect(f).not.toHaveBeenCalled();
    expect(snap(s.addon)).toEqual(before);
  });

  it("I9 status still answers and writes nothing", async () => {
    const s = setup({ profile: "b" });
    const before = snap(s.addon);
    const r = await s.run("status");
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/Handler status/);
    expect(snap(s.addon)).toEqual(before);
  });
});
