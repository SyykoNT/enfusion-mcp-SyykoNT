import { describe, it, expect, afterAll, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join, parse, posix, sep, win32 } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { applyProfile, loadProfiles } from "../../src/http/profiles.js";
import { containsReal, realFolder, resolveWriteAddon } from "../../src/utils/game-paths.js";
import { registerScriptCreate } from "../../src/tools/script-create.js";
import { setLiveAddonCheck } from "../../src/utils/lane-acting.js";

const root = mkdtempSync(join(tmpdir(), "emcp-roots-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const addon = (dir: string, guid: string, id: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "${id}"\n GUID "${guid}"\n}\n`);
  return dir;
};
const mine = addon(join(root, "mine", "AddonOne"), "1111111111111111", "AddonOne");
const outside = addon(join(root, "outside", "AddonTwo"), "2222222222222222", "AddonTwo");
const linked = join(root, "mine", "Linked");
symlinkSync(outside, linked, "junction");
const missing = join(root, "missing");
const cased = join(root, "cased");
mkdirSync(cased);
if (process.platform === "win32") {
  try {
    execFileSync("fsutil.exe", ["file", "setCaseSensitiveInfo", cased, "enable"], { stdio: "ignore" });
  } catch {
  }
}
mkdirSync(join(cased, "probe"));
const caseSensitive = !existsSync(join(cased, "PROBE"));

vi.stubEnv("ENFUSION_LANES_FILE", undefined);
const file = join(root, "profiles.json");
writeFileSync(
  file,
  JSON.stringify({
    a: { lane: "W1", writeRoots: [join(root, "mine")] },
    b: { lane: "W1", writeRoots: [join(root, "other")] },
    guarded: { lane: "W1", protectedAddons: ["AddonOne"] },
  })
);
const profiles = loadProfiles(file)!;
const host = { projectPath: join(root, "projects"), gamePath: join(root, "game"), workbenchPath: join(root, "tools") } as Config;
const on = (name: string) => applyProfile(host, profiles.get(name)!);
const err = (config: Config, projectPath: string) => {
  const r = resolveWriteAddon(config, { projectPath });
  return "error" in r ? r.error : "";
};
const refusal = (dir: string, profile: string) => `Refused: ${dir} is outside every folder in writeRoots of profile "${profile}" (ENFUSION_PROFILES_FILE).`;

describe("writeRoots", () => {
  it("one addon is written by the profile whose root holds it and refused by the other", () => {
    expect(resolveWriteAddon(on("a"), { projectPath: mine })).toMatchObject({ dir: mine });
    expect(err(on("b"), mine)).toBe(refusal(mine, "b"));
  });

  it("an addon listed in one profile's protectedAddons is refused there only", () => {
    expect(err(on("guarded"), mine)).toMatch(/is protected \(ENFUSION_PROTECTED_ADDONS\)/);
    expect(err(on("a"), mine)).toBe("");
  });

  it("an addon outside the root, and a junction in the root that points outside, are refused", () => {
    expect(err(on("a"), outside)).toBe(refusal(outside, "a"));
    expect(err(on("a"), linked)).toBe(refusal(linked, "a"));
  });

  it("a root reached through a junction, a drive root and the addon folder itself hold it", () => {
    const toMine = join(root, "to-mine");
    symlinkSync(join(root, "mine"), toMine, "junction");
    for (const writeRoots of [[toMine], [parse(mine).root], [mine], [mine + sep], [missing, join(root, "mine")]]) {
      expect(err({ ...host, writeRoots }, mine)).toBe("");
    }
  });

  it("a missing or unreadable root, a same-prefix sibling and a root inside the addon hold nothing", () => {
    for (const writeRoots of [[missing], [join(root, "min")], [join(mine, "Scripts")], [join(root, "unreadable\0")]]) {
      expect(err({ ...host, writeRoots }, mine)).toContain("is outside every folder in writeRoots");
    }
  });

  it("a case-only sibling is another folder", () => {
    expect(containsReal("/a/Mine", "/a/mine", posix)).toBe(false);
    expect(containsReal("/a/Mine", "/a/mine/Addon", posix)).toBe(false);
    expect(containsReal("C:\\a\\Mine", "C:\\a\\mine", win32)).toBe(false);
    expect(containsReal("C:\\a\\Mine", "C:\\a\\mine\\Addon", win32)).toBe(false);
  });

  it("a trailing backslash is part of a name on posix", () => {
    expect(containsReal("/a/mine\\", "/a/mine", posix)).toBe(false);
  });

  it.each<[string, string, boolean]>([
    ["/a/mine", "/a/mine", true],
    ["/a/mine", "/a/mine/Addon", true],
    ["/", "/a/mine", true],
    ["/a/mine", "/a/mine/..Addon", true],
    ["/a/mine", "/a", false],
    ["/a/mine", "/a/mine2", false],
  ])("posix root %s holds %s: %s", (from, to, held) => {
    expect(containsReal(from, to, posix)).toBe(held);
  });

  it.each<[string, string, boolean]>([
    ["C:\\a\\mine", "C:\\a\\mine", true],
    ["C:\\", "C:\\a\\mine", true],
    ["C:\\a\\mine", "C:\\a", false],
    ["C:\\a\\mine", "C:\\a\\mine2", false],
    ["C:\\a\\mine", "D:\\a\\mine", false],
    ["C:\\", "D:\\", false],
    ["\\\\s\\a", "\\\\t\\b\\mine", false],
    ["C:\\a", "\\\\s\\a\\mine", false],
  ])("win32 root %s holds %s: %s", (from, to, held) => {
    expect(containsReal(from, to, win32)).toBe(held);
  });

  it("only an existing folder is a root", () => {
    expect(realFolder(join(mine, "addon.gproj"))).toBeUndefined();
    expect(realFolder(missing)).toBeUndefined();
    expect(realFolder(join(root, "unreadable\0"))).toBeUndefined();
    expect(realFolder(mine)).toBeDefined();
  });

  it.runIf(caseSensitive)("a missing root, or another root, whose case-only sibling holds the addon is refused", () => {
    const held = addon(join(cased, "mine", "AddonThree"), "3333333333333333", "AddonThree");
    const writeRoots = [join(cased, "Mine")];
    expect(existsSync(writeRoots[0])).toBe(false);
    expect(err({ ...host, writeRoots }, held)).toContain("is outside every folder in writeRoots");
    mkdirSync(writeRoots[0]);
    expect(err({ ...host, writeRoots }, held)).toContain("is outside every folder in writeRoots");
    expect(err({ ...host, writeRoots: [join(cased, "mine")] }, held)).toBe("");
  });

  it.runIf(process.platform === "win32")("a root written in another case than on disk holds the addon", () => {
    expect(err({ ...host, writeRoots: [join(root, "mine").toUpperCase()] }, mine)).toBe("");
    expect(err({ ...host, writeRoots: [join(root, "mine").toLowerCase()] }, mine.toUpperCase())).toBe("");
  });

  it("unset or empty restricts nothing", () => {
    expect(err(host, outside)).toBe("");
    expect(err({ ...host, writeRoots: [] }, outside)).toBe("");
  });

  it("existing refusals keep their message", () => {
    const bare = join(root, "bare");
    mkdirSync(bare, { recursive: true });
    expect(err(on("b"), bare)).toBe(`Not an addon: ${bare} has no .gproj.`);
    expect(err({ ...on("b"), protectedAddons: ["AddonOne"] }, mine)).toMatch(/is protected \(ENFUSION_PROTECTED_ADDONS\)/);
    expect(err({ ...on("b"), gamePath: root }, mine)).toMatch(/^Refused: .* is inside /);
  });

  it("script_create writes under one profile and writes nothing under the other", async () => {
    setLiveAddonCheck(() => undefined);
    const create = async (name: string) => {
      let h!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
      registerScriptCreate({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = f; } } as unknown as McpServer, on(name));
      return h({ className: "TAG_RootTest", scriptType: "basic", projectPath: mine });
    };
    const written = join(mine, "Scripts", "Game", "TAG_RootTest.c");
    const refused = await create("b");
    expect(refused.content[0].text).toContain(refusal(mine, "b"));
    expect(refused.isError).toBe(true);
    expect(existsSync(join(mine, "Scripts"))).toBe(false);
    const done = await create("a");
    expect(done.isError).toBeFalsy();
    expect(existsSync(written)).toBe(true);
  });
});
