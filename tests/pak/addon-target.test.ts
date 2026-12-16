import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { rmSync } from "../helpers/rm-tree.js";
import { buildStack, resolveAddonTarget } from "../../src/pak/stack.js";
import { fillDeps } from "../../src/tools/mission-server.js";
import { defaultAddon, resolveGproj } from "../../src/workbench/cli.js";
import { resolveWriteAddon } from "../../src/utils/game-paths.js";
import { headlessTarget } from "../../src/tools/mod.js";
import { registerTools } from "../../src/server.js";
import { z } from "zod";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { buildTestPak } from "./test-pak.js";
import { readEtFile } from "../../src/utils/prefab-ancestry.js";
import { audioReader } from "../../src/audio/reader.js";
import { addonTargetAliases } from "../../src/utils/addon-target.js";
import { loadConfig, type Config } from "../../src/config.js";

vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  return { ...actual, homedir: () => `${actual.tmpdir()}/emcp-addon-target-home-${process.pid}` };
});

const GUID = "ABCDEF0123456789";
const gproj = (id: string, title: string) => `GameProject {\n ID "${id}"\n GUID "${GUID}"\n TITLE "${title}"\n Dependencies {\n }\n}\n`;

let base: string, projects: string, root: string, workshopCopy: string, config: Config;
const env = ["ENFUSION_PROJECT_PATH", "ENFUSION_WORKSHOP_PATH", "ENFUSION_GAME_PATH", "ENFUSION_ADDONS_DIR", "ENFUSION_DEFAULT_MOD"] as const;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "emcp-addon-target-"));
  projects = join(base, "projects");
  root = join(projects, "SmokeFolder");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "addon.gproj"), gproj("SmokeId", "Smoke Title"));
  mkdirSync(join(projects, "DefaultAddon"));
  writeFileSync(join(projects, "DefaultAddon", "addon.gproj"), gproj("DefaultId", "Default").replace(GUID, "1111111111111111"));
  workshopCopy = join(base, "workshop", `SmokeFolder_${GUID}`);
  mkdirSync(workshopCopy, { recursive: true });
  writeFileSync(join(workshopCopy, "addon.gproj"), gproj("SmokeId", "Smoke Title"));
  writeFileSync(join(workshopCopy, "ServerData.json"), "{}");
  mkdirSync(join(base, "game", "addons"), { recursive: true });
  for (const k of env) saved[k] = process.env[k];
  Object.assign(process.env, {
    ENFUSION_PROJECT_PATH: projects, ENFUSION_WORKSHOP_PATH: join(base, "workshop"), ENFUSION_GAME_PATH: join(base, "game"),
    ENFUSION_ADDONS_DIR: "", ENFUSION_DEFAULT_MOD: "DefaultAddon",
  });
  config = { ...loadConfig(), addonsDir: undefined, workbenchPath: join(base, "no-tools") };
});

afterAll(() => {
  for (const k of env) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  rmSync(base, { recursive: true, force: true });
});

const FORMS = () => [
  ["addon name (title)", "Smoke Title"],
  ["gproj ID", "SmokeId"],
  ["GUID", GUID],
  ["folder name", "SmokeFolder"],
  ["folder path", root],
  [".gproj path", join(root, "addon.gproj")],
  [".GPROJ path in upper case", join(root, "addon.GPROJ")],
];

describe("one addon-target resolver", () => {
  it("resolves each form to the loose copy and names the shadowed Workshop copy", () => {
    for (const [form, value] of FORMS()) {
      if (form.includes("upper case") && process.platform !== "win32") continue;
      const hit = resolveAddonTarget(config, value);
      expect(hit.root.toLowerCase(), form).toBe(root.toLowerCase());
      expect(hit.shadowed, form).toEqual([workshopCopy]);
    }
  });

  it("refuses a target that does not resolve and names the forms it takes", () => {
    expect(() => resolveAddonTarget(config, "No-Such-Addon")).toThrow(/No addon "No-Such-Addon".*folder path/);
  });

  it("serves every form through the build and write helpers", () => {
    for (const [form, value] of FORMS()) {
      if (form.includes("upper case")) continue;
      expect(resolveGproj(config, value)?.toLowerCase(), form).toBe(join(root, "addon.gproj").toLowerCase());
      const w = resolveWriteAddon(config, { modName: value });
      expect("dir" in w && w.dir.toLowerCase(), form).toBe(root.toLowerCase());
    }
  });

  it("refuses a write into the Workshop copy reached by its folder path", () => {
    expect(resolveWriteAddon(config, { modName: workshopCopy })).toHaveProperty("error");
  });
});

describe("which copy a target means", () => {
  it("a Workshop folder name is that folder, and the copy Workbench loads is named", () => {
    const hit = resolveAddonTarget(config, `SmokeFolder_${GUID}`);
    expect(hit).toMatchObject({ root: workshopCopy, loads: root });
    expect(resolveWriteAddon(config, { modName: `SmokeFolder_${GUID}` })).toHaveProperty("error");
  });

  it("addons without a GUID are not copies of each other", () => {
    for (const n of ["NoGuidA", "NoGuidB"]) {
      mkdirSync(join(projects, n));
      writeFileSync(join(projects, n, "addon.gproj"), `GameProject {\n ID "${n}"\n}\n`);
    }
    expect(resolveAddonTarget(config, "NoGuidA").shadowed).toEqual([]);
  });

  it("reads and writes pick the same folder when two loose folders share a name", () => {
    const extra = join(base, "extra");
    mkdirSync(join(extra, "SmokeFolder"), { recursive: true });
    writeFileSync(join(extra, "SmokeFolder", "addon.gproj"), gproj("SmokeId", "Smoke Title"));
    const both = { ...config, addonsDir: extra };
    const want = resolveAddonTarget(both, "SmokeFolder").root;
    expect(want).toBe(join(extra, "SmokeFolder"));
    expect(resolveWriteAddon(both, { modName: "SmokeFolder" })).toMatchObject({ dir: want });
  });

  it("a headless run refuses Workshop and game folders however they are named", () => {
    mkdirSync(join(base, "game", "addons", "data"), { recursive: true });
    writeFileSync(join(base, "game", "addons", "data", "ArmaReforger.gproj"), gproj("ArmaReforger", "Arma Reforger").replace(GUID, "58D0FB3206B6F859"));
    for (const name of ["vanilla", `SmokeFolder_${GUID}`, workshopCopy]) {
      expect(headlessTarget(config, "compile", name), name).toMatchObject({ error: expect.stringMatching(/^Refused/) });
    }
    expect(headlessTarget(config, "compile", undefined, join(workshopCopy, "addon.gproj"))).toMatchObject({ error: expect.stringMatching(/^Refused/) });
  });

  it("after a launch the default addon to compile is the launched one", () => {
    const extra = join(base, "extra-default");
    mkdirSync(join(extra, "DefaultAddon"), { recursive: true });
    writeFileSync(join(extra, "DefaultAddon", "addon.gproj"), gproj("OtherDefault", "Other").replace(GUID, "2222222222222222"));
    const launchedGproj = join(projects, "DefaultAddon", "addon.gproj");
    expect(headlessTarget({ ...config, addonsDir: extra, launchedGproj }, "compile")).toEqual({ gproj: launchedGproj });
    expect(defaultAddon({ ...config, launchedGproj })).toBe(launchedGproj);
    expect(defaultAddon({ ...config, launchedGproj: join(root, "addon.gproj") })).toBe("DefaultAddon");
  });

  it("a clone comes before a download of it in the same folder", () => {
    const guid = "4444444444444444";
    for (const [n, packed] of [[`AMod_${guid}`, true], ["ZDev", false]] as const) {
      mkdirSync(join(projects, n));
      writeFileSync(join(projects, n, "addon.gproj"), gproj("ZId", "Z").replace(GUID, guid));
      if (packed) writeFileSync(join(projects, n, "ServerData.json"), "{}");
    }
    expect(resolveAddonTarget(config, guid)).toMatchObject({ root: join(projects, "ZDev"), shadowed: [join(projects, `AMod_${guid}`)] });
  });

  it("a relative folder path is a path", () => {
    expect(resolveAddonTarget(config, relative(process.cwd(), root)).root).toBe(root);
  });

  it("a title only the shadowed copy has means the copy Workbench loads", () => {
    mkdirSync(join(projects, "TitleDev"));
    writeFileSync(join(projects, "TitleDev", "addon.gproj"), gproj("TitleId", "Title dev").replace(GUID, "3333333333333333"));
    const packed = join(base, "workshop", "TitlePublic_3333333333333333");
    mkdirSync(packed);
    writeFileSync(join(packed, "addon.gproj"), gproj("TitleId", "Title public").replace(GUID, "3333333333333333"));
    writeFileSync(join(packed, "ServerData.json"), "{}");
    expect(resolveAddonTarget(config, "Title public")).toMatchObject({ root: join(projects, "TitleDev"), shadowed: [packed] });
  });

  it("an unreadable .gproj beside it does not hide an addon", () => {
    const broken = join(projects, "Broken", "addon.gproj");
    mkdirSync(join(projects, "Broken"));
    try {
      symlinkSync(join(base, "gone.gproj"), broken);
    } catch {
      return;
    }
    expect(resolveAddonTarget(config, "SmokeFolder").root).toBe(root);
    expect(() => resolveAddonTarget(config, broken)).toThrow();
    rmSync(broken);
  });

  it("gprojPath takes the addon folder and refuses a file that is no .gproj", () => {
    expect(resolveGproj(config, undefined, root)).toBe(join(root, "addon.gproj"));
    expect(resolveGproj(config, undefined, join(workshopCopy, "ServerData.json"))).toBeNull();
  });
});

describe("target argument names", () => {
  let client: Client;
  beforeAll(async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, config);
    client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
  });
  afterAll(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, text: (r.content as { text: string }[]).map((c) => c.text).join("\n") };
  };

  it.each([
    ["release_audit", "projectPath"], ["release_audit", "modName"],
    ["addon_deps", "projectPath"], ["addon_deps", "addon"], ["workshop_info", "addonName"], ["workshop_info", "gprojPath"],
  ])("%s takes %s as an alias of its own target", async (tool, key) => {
    for (const [form, value] of FORMS()) {
      if (form.includes("upper case")) continue;
      const r = await call(tool, { [key]: key === "gprojPath" ? join(root, "addon.gproj") : value });
      expect(r.text, `${tool} ${key}=${form}`).toMatch(/SmokeId|Smoke Title/);
      expect(r.text, `${tool} ${key}=${form}`).not.toMatch(/DefaultId/);
    }
  });

  it("stack is no alias: a tool without its own stack argument refuses it", async () => {
    const r = await call("release_audit", { projectPath: GUID, stack: "SmokeId" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/stack/);
  });

  it("names the shadowed copy when a target resolves to one of two", async () => {
    const r = await call("release_audit", { projectPath: GUID });
    expect(r.text).toContain(workshopCopy);
  });

  it("an alias that does not resolve is an error, never the default addon", async () => {
    const r = await call("release_audit", { projectPath: "No-Such-Addon" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toMatch(/DefaultId/);
  });

  it("two target names that disagree are refused", async () => {
    const r = await call("release_audit", { addonName: "SmokeFolder", projectPath: join(projects, "DefaultAddon") });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/addonName.*projectPath|projectPath.*addonName/);
  });

  it("mod validate checks the addon it is given, not the projects folder", async () => {
    const r = await call("mod", { action: "validate", addonName: "SmokeFolder" });
    expect(r.text).not.toMatch(/Validation Report: projects/);
    expect(r.text).toMatch(/SmokeFolder/);
  });

  it("a blank target is refused, not read as the default addon", async () => {
    const r = await call("release_audit", { gprojPath: "", projectPath: root });
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining("gprojPath is empty") });
  });

  it("a target that does not resolve is refused beside one that does", async () => {
    const r = await call("release_audit", { gprojPath: join(base, "gone.gproj"), projectPath: root });
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining("gprojPath: No such .gproj") });
  });

  it("mod compile takes projectPath as the addon to compile", async () => {
    expect(await call("mod", { action: "compile", projectPath: "No-Such-Addon" })).toMatchObject({ isError: true, text: expect.stringContaining('No addon "No-Such-Addon"') });
    expect(await call("mod", { action: "compile", projectPath: workshopCopy })).toMatchObject({ isError: true, text: expect.stringContaining(workshopCopy) });
  });

  it("wb_handlers takes an alias for its required gprojPath, and names it when none is given", async () => {
    expect((await call("wb_handlers", { action: "status", addonName: "SmokeFolder" })).text).toContain(root);
    expect(await call("wb_handlers", {})).toMatchObject({ isError: true, text: expect.stringContaining('A valid call: wb_handlers {"gprojPath":"..."}') });
  });

  it("server_config modName is the addon to load, not a second target", async () => {
    const r = await call("server_config", { name: "Test", projectPath: root, modName: "DefaultAddon" });
    expect(r.text).not.toMatch(/name different addons/);
    expect(r.isError).toBe(false);
  });

  it("game_read reads items take the aliases and refuse a misspelled key", async () => {
    writeFileSync(join(root, "note.conf"), "SmokeMarker {\n}\n");
    expect((await call("game_read", { reads: [{ path: "note.conf", addonName: "SmokeFolder" }] })).text).toContain("SmokeMarker");
    expect(await call("game_read", { reads: [{ path: "note.conf", adon: "SmokeFolder" }] })).toMatchObject({ isError: true, text: expect.stringContaining("adon") });
  });

  it("names the other copy for a native name target too", async () => {
    const r = await call("release_audit", { addonName: "SmokeFolder" });
    expect(r.text).toContain(workshopCopy);
  });

  it("a native target reads the resolved folder, and one that does not resolve is refused", async () => {
    expect((await call("prefab", { action: "inspect", path: "Prefabs/X.et", modName: "No-Such-Addon" })).text).toMatch(/^modName: No addon/);
    expect((await call("wb_launch", { gprojPath: join(root, "addon.gproj", "..", "note.txt") })).text).toMatch(/^gprojPath: Not an addon/);
    const r = await call("mod", { action: "validate", projectPath: join(root, "addon.gproj") });
    expect(r.text).toContain("Validation Report: SmokeFolder");
  });

  it("an action that does not work on an addon refuses a target", async () => {
    for (const [tool, args] of [["wb_prefabs", { action: "save", entityName: "Tree", addonName: "SmokeFolder" }], ["wb_resources", { action: "getInfo", path: "Prefabs/X.et", modName: "SmokeFolder" }], ["mod", { action: "create", name: "X", addonName: "SmokeFolder" }]] as const) {
      expect(await call(tool, args), tool).toMatchObject({ isError: true, text: expect.stringContaining("takes no addon target") });
    }
  });

  it("the note on other copies leaves a JSON reply whole and reaches each reads item", async () => {
    const r = await client.callTool({ name: "release_audit", arguments: { addonName: "SmokeFolder", format: "json" } });
    const blocks = r.content as { text: string }[];
    expect(blocks).toHaveLength(1);
    expect(JSON.parse(blocks[0].text).targetNote).toContain(workshopCopy.slice(-20));
    const reads = await call("game_read", { reads: [{ path: "addon.gproj", addonName: "SmokeFolder" }] });
    expect(reads.text).toContain(workshopCopy);
  });

  it("wb_cleanup, audio_inspect and script_check get targets they can use", async () => {
    expect((await call("wb_cleanup", { modDir: "No-Such-Addon" })).text).toMatch(/^modDir: No addon/);
    for (const modName of ["vanilla", `SmokeFolder_${GUID}`, "SmokeFolder"]) {
      expect((await call("audio_inspect", { action: "find", event: "Test", modName })).text, modName).not.toMatch(/outside the configured|projectPath must/);
    }
    expect((await call("script_check", { mode: "headless", addonName: "No-Such-Addon" })).text).toMatch(/^not confirmed: addonName: No addon/);
    expect((await call("config_override", { action: "inspect", path: "Configs/X.conf", addonName: "SmokeFolder" })).text).toContain("takes no addon target");
  });

  it("audio_inspect by path reads that folder, not a project folder of the same name", async () => {
    const name = "Sample_5555555555555555";
    for (const [dir, title] of [[join(projects, name), "Loose"], [join(base, "workshop", name), "Packed"]]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "addon.gproj"), gproj(title, title).replace(GUID, "5555555555555555"));
    }
    const packed = join(base, "workshop", name);
    expect(() => audioReader(config, { projectPath: packed })).not.toThrow();
    expect(() => audioReader(config, { projectPath: join(base, "elsewhere") })).toThrow(/outside the configured/);
    expect((await call("audio_inspect", { action: "find", event: "Test", projectPath: packed })).text).not.toMatch(/outside the configured/);
  });

  it("a call's addonsDirs decide which copy a target means", async () => {
    const guid = "6666666666666666";
    for (const d of ["cfg", "active"]) {
      mkdirSync(join(base, d, "Twin"), { recursive: true });
      writeFileSync(join(base, d, "Twin", "addon.gproj"), gproj("Twin", "Twin").replace(GUID, guid));
    }
    const server = new McpServer({ name: "t", version: "0" });
    let got: unknown;
    addonTargetAliases(server, { ...config, addonsDir: join(base, "cfg") });
    server.registerTool("mod", { inputSchema: { action: z.string(), gprojPath: z.string().optional(), addonsDirs: z.array(z.string()).optional() } }, async (a) => ((got = a.gprojPath), { content: [] }));
    const c = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), c.connect(b)]);
    await c.callTool({ name: "mod", arguments: { action: "compile", addonName: guid, addonsDirs: [join(base, "active")] } });
    expect(got).toBe(join(base, "active", "Twin", "addon.gproj"));
    await c.callTool({ name: "mod", arguments: { action: "compile", addonName: guid } });
    expect(got).toBe(join(base, "cfg", "Twin", "addon.gproj"));
    await c.close();
  });

  it("a title may hold a slash or be the base game's", () => {
    mkdirSync(join(projects, "Slashed"));
    writeFileSync(join(projects, "Slashed", "addon.gproj"), gproj("SlashId", "Foo / Bar").replace(GUID, "7777777777777777"));
    mkdirSync(join(base, "game", "addons", "data"), { recursive: true });
    writeFileSync(join(base, "game", "addons", "data", "ArmaReforger.gproj"), gproj("ArmaReforger", "Arma Reforger").replace(GUID, "58D0FB3206B6F859"));
    expect(resolveAddonTarget(config, "Foo / Bar").root).toBe(join(projects, "Slashed"));
    expect(resolveAddonTarget(config, "Arma Reforger").kind).toBe("vanilla");
    expect(() => resolveAddonTarget(config, "./Foo / Bar")).toThrow(/has no .gproj/);
  });

  it("workshop_info takes a parent folder with a modName under it, and nothing outside", async () => {
    expect((await call("workshop_info", { projectPath: projects, modName: "SmokeFolder" })).text).toContain(join(root, "addon.gproj"));
    expect((await call("workshop_info", { projectPath: projects, modName: "../workshop" })).text).toMatch(/outside/);
  });

  it("after a launch with its own addonsDirs, a default read uses the dependency from there", async () => {
    const dep = "8888888888888888";
    for (const d of ["depcfg", "depactive"]) {
      mkdirSync(join(base, d, "Lib"), { recursive: true });
      writeFileSync(join(base, d, "Lib", "addon.gproj"), gproj("Lib", "Lib").replace(GUID, dep));
    }
    const mission = join(projects, "Mission");
    mkdirSync(mission);
    const launchedGproj = join(mission, "addon.gproj");
    writeFileSync(launchedGproj, gproj("Mission", "Mission").replace(GUID, "9999999999999999").replace("Dependencies {\n", `Dependencies {\n  "${dep}"\n`));
    const launched = { ...config, addonsDir: join(base, "depcfg"), defaultMod: "Mission", launchedGproj, launchedAddonsDirs: [join(base, "depactive")] };
    const lib = (c: Config) => buildStack(c, launchedGproj).layers[0].root;
    expect(lib(launched)).toBe(join(base, "depactive", "Lib"));
    expect(lib({ ...launched, launchedAddonsDirs: undefined })).toBe(join(base, "depcfg", "Lib"));
    writeFileSync(join(base, "depactive", "Lib", "data.pak"), buildTestPak([{ path: "Prefabs/A.et", content: "built", compress: false }]));
    const built = buildStack(launched, launchedGproj).layers[0];
    expect([built.root, built.kind, built.read("Prefabs/A.et")?.toString()]).toEqual([join(base, "depactive", "Lib"), "workshop", "built"]);
  });

  it("a compile of the default addon takes the copy in the call's addonsDirs", () => {
    for (const d of ["defcfg", "defactive"]) {
      mkdirSync(join(base, d, "DefLib"), { recursive: true });
      writeFileSync(join(base, d, "DefLib", "addon.gproj"), gproj("DefLib", "DefLib").replace(GUID, "AAAAAAAAAAAAAAAA"));
    }
    const c = { ...config, addonsDir: join(base, "defcfg"), defaultMod: "DefLib" };
    expect(headlessTarget(c, "compile", undefined, undefined, [join(base, "defactive")])).toEqual({ gproj: join(base, "defactive", "DefLib", "addon.gproj") });
  });

  it("a compile with its own addonsDirs does not take a copy from the configured folder that run never lists", () => {
    const own = join(base, "ownproj"), empty = join(base, "ownempty");
    mkdirSync(empty);
    for (const d of [own, join(base, "owncfg")]) {
      mkdirSync(join(d, "OwnLib"), { recursive: true });
      writeFileSync(join(d, "OwnLib", "addon.gproj"), gproj("OwnLib", "OwnLib").replace(GUID, "BBBBBBBBBBBBBBBB"));
    }
    const c = { ...config, projectPath: own, addonsDir: join(base, "owncfg") };
    expect(headlessTarget(c, "compile", "OwnLib", undefined, [empty])).toEqual({ gproj: join(own, "OwnLib", "addon.gproj") });
  });

  it("bad addonsDirs are refused before any folder is listed", async () => {
    const r = await call("wb_launch", { addonName: "No-Such-Addon", addonsDirs: [`${projects},${base}`] });
    expect(r.text).toMatch(/^addonsDirs must be existing absolute folders/);
  });

  it("the parent-folder form of workshop_info names the other copies too", async () => {
    expect((await call("workshop_info", { projectPath: projects, modName: "SmokeFolder" })).text).toContain(workshopCopy);
  });

  it("a .gproj given under another name stays that .gproj", async () => {
    const dir = join(projects, "TwoProjects");
    mkdirSync(dir);
    writeFileSync(join(dir, "addon.gproj"), gproj("FirstId", "First").replace(GUID, "BBBBBBBBBBBBBBBB"));
    writeFileSync(join(dir, "dev.gproj"), gproj("SecondId", "Second").replace(GUID, "CCCCCCCCCCCCCCCC"));
    expect((await call("resource_resolve", { action: "stack", gprojPath: join(dir, "dev.gproj") })).text).toContain("CCCCCCCCCCCCCCCC");
  });

  it("list and prefab inspect leave a leftover pak beside the addon's own files unread", async () => {
    const dir = join(projects, "Leftover");
    mkdirSync(join(dir, "Prefabs"), { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), gproj("Leftover", "Leftover").replace(GUID, "ABAB000000000009"));
    writeFileSync(join(dir, "data.pak"), buildTestPak([{ path: "Prefabs/Moved.et", content: "old", compress: false }]));
    expect(readEtFile("Prefabs/Moved.et", config, dir)).toBe("old");
    writeFileSync(join(dir, "Prefabs", "New.et"), "new");
    expect(readEtFile("Prefabs/Moved.et", config, dir)).not.toBe("old");
    expect((await call("config_override", { action: "list", addon: "Leftover" })).text).not.toContain("is packed");
  });

  it("prefab inspect of a packed addon reads its override, not the base game's file", () => {
    const packed = join(base, "packed-addon");
    mkdirSync(packed);
    writeFileSync(join(packed, "data.pak"), "");
    const pak = { exists: (p: string) => p === "Prefabs/T.et", readTextFile: () => "FromPak" };
    const spy = vi.spyOn(PakVirtualFS, "forPaks").mockReturnValue(pak as never);
    try {
      expect(readEtFile("Prefabs/T.et", config, packed)).toBe("FromPak");
    } finally {
      spy.mockRestore();
    }
  });

  it("a folder name two different addons share is refused, not guessed", () => {
    for (const [d, guid] of [["samecfg", "D".repeat(16)], ["sameproj", "E".repeat(16)]]) {
      mkdirSync(join(base, d, "Same"), { recursive: true });
      writeFileSync(join(base, d, "Same", "addon.gproj"), gproj("Same", "Same").replace(GUID, guid));
    }
    const c = { ...config, addonsDir: join(base, "samecfg"), projectPath: join(base, "sameproj") };
    expect(() => resolveAddonTarget(c, "Same")).toThrow(/different addons.*samecfg.*sameproj.*Pass the path/);
    expect(resolveWriteAddon(c, { modName: "Same" })).toHaveProperty("error");
    expect(resolveAddonTarget(c, join(base, "sameproj", "Same")).root).toBe(join(base, "sameproj", "Same"));
    expect(resolveAddonTarget(c, "E".repeat(16)).root).toBe(join(base, "sameproj", "Same"));
  });

  async function wrapped(c: Config, name: string, shape: z.ZodRawShape) {
    const server = new McpServer({ name: "t", version: "0" });
    const seen: Record<string, unknown>[] = [];
    addonTargetAliases(server, c);
    server.registerTool(name, { inputSchema: shape }, async (a) => (seen.push(a), { content: [{ type: "text", text: "ran" }] }));
    const cl = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), cl.connect(b)]);
    return { seen, run: async (args: Record<string, unknown>) => ((await cl.callTool({ name, arguments: args })).content as { text: string }[])[0].text };
  }

  it("after a launch with its own addonsDirs a GUID means the copy loaded from there, except for a tool that starts its own Workbench", async () => {
    const c = { ...config, addonsDir: join(base, "depcfg"), launchedAddonsDirs: [join(base, "depactive")] };
    const write = await wrapped(c, "script_create", { modName: z.string().optional(), projectPath: z.string().optional() });
    await write.run({ addon: "8888888888888888" });
    expect(write.seen[0].projectPath).toBe(join(base, "depactive", "Lib"));
    const launch = await wrapped(c, "wb_launch", { gprojPath: z.string().optional(), addonsDirs: z.array(z.string()).optional() });
    await launch.run({ addon: "8888888888888888" });
    expect(launch.seen[0].gprojPath).toBe(join(base, "depcfg", "Lib", "addon.gproj"));
  });

  it("a profile session is told no path, and its unconfined readers refuse before any lookup", async () => {
    const c = { ...config, profile: "p" };
    const read = await wrapped(c, "game_read", { path: z.string(), addon: z.string().optional() });
    expect(await read.run({ path: "x", addonName: "No-Such-Addon" })).toBe("ran");
    const other = await wrapped(c, "prefab", { projectPath: z.string().optional(), modName: z.string().optional() });
    for (const args of [{ projectPath: root, modName: "DefaultAddon" }, { modName: "No-Such-Addon" }]) {
      const text = await other.run(args);
      expect(text).not.toBe("ran");
      expect(text.toLowerCase()).not.toContain("emcp-addon-target");
    }
  });

  it("one of two projects in a folder is refused where the tool would use the other", async () => {
    const dir = join(projects, "TwoProjects");
    const write = await wrapped(config, "script_create", { projectPath: z.string().optional() });
    expect(await write.run({ gprojPath: join(dir, "dev.gproj") })).toContain("would use addon.gproj, not dev.gproj");
    expect(await write.run({ gprojPath: join(dir, "addon.gproj") })).toBe("ran");
    expect(await write.run({ gprojPath: join(dir, "dev.gproj"), addon: join(dir, "addon.gproj") })).toContain("different projects in one folder");
  });

  it("config_override list refuses a packed addon instead of reporting no overrides", async () => {
    const dir = join(projects, "PackedList");
    mkdirSync(dir);
    writeFileSync(join(dir, "addon.gproj"), gproj("PackedList", "PackedList").replace(GUID, "F".repeat(16)));
    writeFileSync(join(dir, "data.pak"), "");
    const spy = vi.spyOn(PakVirtualFS, "forPaks").mockReturnValue({} as never);
    try {
      expect((await call("config_override", { action: "list", addon: "PackedList" })).text).toContain("is packed");
    } finally {
      spy.mockRestore();
    }
  });

  it("audio_inspect modName vanilla stays the base game when a project has its GUID", async () => {
    const shadow = join(projects, "VanillaShadow");
    mkdirSync(shadow);
    writeFileSync(join(shadow, "addon.gproj"), gproj("VanillaShadow", "VanillaShadow").replace(GUID, "58D0FB3206B6F859"));
    const audio = await wrapped(config, "audio_inspect", { modName: z.string().optional(), projectPath: z.string().optional() });
    await audio.run({ modName: "vanilla" });
    await audio.run({ projectPath: shadow });
    expect(audio.seen).toEqual([{ modName: "vanilla" }, { projectPath: shadow }]);
    rmSync(shadow, { recursive: true, force: true });
  });

  it("after a launch the opened project wins over a configured copy, in every target form", async () => {
    for (const d of ["opencfg", "openproj"]) {
      mkdirSync(join(base, d, "Opened"), { recursive: true });
      writeFileSync(join(base, d, "Opened", "addon.gproj"), gproj("Opened", "Opened Title").replace(GUID, "9".repeat(16)));
    }
    const opened = join(base, "openproj", "Opened");
    const c = { ...config, addonsDir: join(base, "opencfg"), projectPath: join(base, "openproj") };
    expect(resolveAddonTarget(c, "9".repeat(16)).root).toBe(join(base, "opencfg", "Opened"));
    const after = { ...c, launchedGproj: join(opened, "addon.gproj") };
    for (const t of ["9".repeat(16), "Opened Title"]) expect(resolveAddonTarget(after, t).root).toBe(opened);
    expect(resolveWriteAddon(after, { modName: "9".repeat(16) })).toMatchObject({ dir: opened });
    expect(resolveAddonTarget(after, join(base, "opencfg", "Opened")).root).toBe(join(base, "opencfg", "Opened"));
  });

  it("a GUID and a .gproj that name different projects of one folder are refused", async () => {
    const dir = join(projects, "TwoProjects");
    const read = await wrapped(config, "resource_resolve", { stack: z.string().optional() });
    const guidOf = (f: string) => /GUID "(\w+)"/.exec(readFileSync(join(dir, f), "utf8"))![1];
    if (guidOf("addon.gproj") !== guidOf("dev.gproj")) {
      expect(await read.run({ addonName: guidOf("addon.gproj"), gprojPath: join(dir, "dev.gproj") })).toContain("different projects in one folder");
    }
    expect(await read.run({ projectPath: dir, gprojPath: join(dir, "dev.gproj") })).toBe("ran");
  });

  it("workshop_info reads the .gproj it was given, not the folder's first", async () => {
    const dir = join(projects, "TwoProjects");
    expect((await call("workshop_info", { gprojPath: join(dir, "dev.gproj") })).text).toContain("dev.gproj");
  });

  it("one of two projects in a folder stays that project whatever form names it, also after it was opened", async () => {
    const dir = join(base, "twoforms", "Mission"), main = join(dir, "addon.gproj"), dev = join(dir, "dev.gproj");
    mkdirSync(dir, { recursive: true });
    writeFileSync(main, gproj("Main", "Foo / Bar").replace(GUID, "A1".repeat(8)));
    writeFileSync(dev, gproj("Dev", "Dev").replace(GUID, "A3".repeat(8)));
    const c = { ...config, projectPath: join(base, "twoforms"), launchedGproj: dev };
    const audio = await wrapped(c, "audio_inspect", { modName: z.string().optional(), projectPath: z.string().optional() });
    expect(await audio.run({ modName: "A3".repeat(8) })).toContain("would use addon.gproj, not dev.gproj");
    const read = await wrapped(c, "resource_resolve", { stack: z.string().optional() });
    expect(await read.run({ addonName: "A1".repeat(8), addon: "A3".repeat(8) })).toContain("different projects in one folder");
    expect(await read.run({ addonName: "Foo / Bar", gprojPath: dev })).toContain("different projects in one folder");
    await read.run({ addonName: "A3".repeat(8), projectPath: dir });
    expect(read.seen).toEqual([{ stack: dev }]);
    const info = await wrapped(c, "workshop_info", { projectPath: z.string().optional(), modName: z.string().optional() });
    expect(await info.run({ projectPath: dev, modName: "NoSuchMod" })).toContain("NoSuchMod");
    expect(info.seen).toEqual([]);
    writeFileSync(dev, gproj("Dev", "Q: Dev").replace(GUID, "58D0FB3206B6F859"));
    expect(resolveAddonTarget(c, "Q: Dev")).toMatchObject({ gproj: dev, byFolder: false });
    writeFileSync(dev, gproj("Dev", "Q: Dev / Test").replace(GUID, "58D0FB3206B6F859"));
    expect(resolveAddonTarget(c, "Q: Dev / Test")).toMatchObject({ gproj: dev, byFolder: false });
    expect(await audio.run({ modName: "vanilla" })).toBe("ran");
    expect(audio.seen.at(-1)).toEqual({ modName: "vanilla" });
  });

  it("the opened project is listed once among the other copies", () => {
    for (const d of ["onceproj", "onceextra"]) {
      mkdirSync(join(base, d, "Once"), { recursive: true });
      writeFileSync(join(base, d, "Once", "addon.gproj"), gproj("Once", "Once").replace(GUID, "B7".repeat(8)));
    }
    const opened = join(base, "onceproj", "Once");
    const c = { ...config, projectPath: join(base, "onceproj"), launchedGproj: join(opened, "addon.gproj") };
    expect(resolveAddonTarget(c, join(base, "onceextra", "Once")).shadowed).toEqual([opened]);
  });

  it("what wb_launch opened does not count for a dedicated server's dependencies", () => {
    const write = (d: string, name: string, guid: string, deps = "") => {
      mkdirSync(join(base, d, name), { recursive: true });
      writeFileSync(join(base, d, name, "addon.gproj"), gproj(name, name).replace(GUID, guid).replace("Dependencies {", `Dependencies {\n  ${deps}`));
    };
    write("srvproj", "Mission", "C1".repeat(8), `"${"C2".repeat(8)}"`);
    write("srvactive", "Lib", "C2".repeat(8));
    const c = { ...config, workshopPath: undefined, projectPath: join(base, "srvproj"), launchedAddonsDirs: [join(base, "srvactive")] };
    const run = { gproj: join(base, "srvproj", "Mission", "addon.gproj"), addons: [], addonsDirs: [join(base, "srvproj")] };
    const out = fillDeps(c, run as never, join(base, "srvdeps"), () => join(base, "nodocs"));
    expect((out as { missing: { guid: string }[] }).missing.map((m) => m.guid)).toContain("C2".repeat(8));
  });
});
