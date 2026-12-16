import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerGameRead } from "../../src/tools/game-read.js";
import { registerPrefab } from "../../src/tools/prefab.js";
import { serverParams } from "../../src/tools/server-params.js";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { addonForm } from "../../src/utils/path-forms.js";
import { makeFakeStack, G } from "../pak/fake-stack.js";
import { rmSync } from "../helpers/rm-tree.js";

const fake = makeFakeStack();
PakVirtualFS.invalidate();
afterAll(() => {
  PakVirtualFS.invalidate();
  rmSync(fake.root, { recursive: true, force: true });
});
const projects = fake.config.projectPath;
const addonA = join(projects, "AddonA");
const config = { ...fake.config, serverPath: join(fake.root, "srv") } as Config;

type Reply = { content: { text: string }[]; isError?: boolean };
type Handler = (a: Record<string, unknown>) => Promise<Reply>;
const tool = (register: (s: McpServer, c: Config) => void, fixed: Record<string, unknown> = {}) => {
  let h!: Handler;
  register({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, config);
  return async (a: Record<string, unknown>) => (await h({ ...fixed, ...a })).content[0].text;
};
const read = tool(registerGameRead);
const inspect = tool(registerPrefab, { action: "inspect" });

const FILE = "Prefabs/Character_Base.et";
const forms: [string, string, Record<string, unknown>][] = [
  ["relative", FILE, { addon: "AddonA" }],
  ["absolute", join(addonA, FILE), {}],
  ["{GUID}path", `{${G.character}}${FILE}`, { addon: "AddonA" }],
  ["$Addon:path", `$AddonA:${FILE}`, {}],
];

describe("read tools take the four path forms", () => {
  it("addonForm splits only a $Addon: prefix", () => {
    expect(addonForm("$AddonA:Prefabs/X.et")).toEqual({ addon: "AddonA", path: "Prefabs/X.et" });
    expect(addonForm("C:\\x\\y.et")).toEqual({ path: "C:\\x\\y.et" });
    expect(addonForm("{0123456789ABCDEF}Prefabs/X.et")).toEqual({ path: "{0123456789ABCDEF}Prefabs/X.et" });
  });

  it.each(forms)("game_read: %s", async (_form, path, extra) => {
    const t = await read({ path, ...extra });
    expect(t).toContain("m_Value 3");
    expect(t).not.toMatch(/not found|Error/i);
  });

  it.each(forms)("prefab inspect: %s", async (_form, path) => {
    const t = await inspect({ path, include_raw: true });
    expect(t).toContain("m_Value 3");
    expect(t).not.toMatch(/Could not read/);
  });

  it("prefab inspect does not serve a project override for $ArmaReforger:", async () => {
    const t = await inspect({ path: `$ArmaReforger:${FILE}`, include_raw: true });
    expect(t).not.toContain("m_Value 3");
    expect(t).toMatch(/overridden by AddonA/);
  });

  it("prefab inspect refuses an absolute path into a packed Workshop folder that also has a stale loose copy", async () => {
    const modB = join(fake.root, "workshop", "ModB_BBBBBBBBBBBBBBBB");
    const stale = join(modB, FILE);
    mkdirSync(join(modB, "Prefabs"), { recursive: true });
    writeFileSync(stale, "GenericEntity {\n m_Value 99\n}\n");
    try {
      const t = await inspect({ path: stale, include_raw: true });
      expect(t).not.toContain("m_Value 99");
      expect(t).toMatch(/packed workshop addon/);
    } finally {
      rmSync(stale, { force: true });
    }
  });

  it("prefab inspect refuses an absolute path through a junction into a Workshop folder", async () => {
    const modC = join(fake.root, "workshop", "ModC_CCCCCCCCCCCCCCCC");
    const linked = join(fake.root, "Linked");
    symlinkSync(modC, linked, "junction");
    mkdirSync(join(modC, "Prefabs"), { recursive: true });
    writeFileSync(join(modC, FILE), "GenericEntity {\n m_Value 96\n}\n");
    try {
      const t = await inspect({ path: join(linked, FILE), include_raw: true });
      expect(t).not.toContain("m_Value 96");
      expect(t).toMatch(/packed workshop addon/);
    } finally {
      rmSync(join(modC, FILE), { force: true });
      unlinkSync(linked);
    }
  });

  it("prefab inspect refuses an absolute path through a Workshop entry that is a junction to another drive folder", async () => {
    const cache = join(fake.root, "Cache", "ModD");
    const entry = join(fake.root, "workshop", "ModD_DDDDDDDDDDDDDDDD");
    mkdirSync(join(cache, "Prefabs"), { recursive: true });
    writeFileSync(join(cache, "dev.gproj"), 'GameProject {\n ID "ModD"\n GUID "DDDDDDDDDDDDDDDD"\n}\n');
    writeFileSync(join(cache, FILE), "GenericEntity {\n m_Value 95\n}\n");
    symlinkSync(cache, entry, "junction");
    try {
      const t = await inspect({ path: join(entry, FILE), include_raw: true });
      expect(t).not.toContain("m_Value 95");
      expect(t).toMatch(/packed workshop addon/);
    } finally {
      unlinkSync(entry);
      rmSync(join(fake.root, "Cache"), { recursive: true, force: true });
    }
  });

  it("prefab inspect names the override in a packed configured project of a $ArmaReforger: path", async () => {
    const modB = join(fake.root, "workshop", "ModB_BBBBBBBBBBBBBBBB");
    let h!: Handler;
    registerPrefab({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, { ...config, projectPath: modB } as Config);
    const t = (await h({ action: "inspect", path: `$ArmaReforger:${FILE}`, include_raw: true })).content[0].text;
    expect(t).not.toContain("m_Value 2");
    expect(t).toMatch(/overridden by ModB_BBBBBBBBBBBBBBBB/);
  });

  it("prefab inspect treats a Workshop folder whose name starts with two dots as Workshop", async () => {
    const odd = join(fake.root, "workshop", "..ModE_EEEEEEEEEEEEEEEE");
    mkdirSync(join(odd, "Prefabs"), { recursive: true });
    writeFileSync(join(odd, "dev.gproj"), 'GameProject {\n ID "ModE"\n GUID "EEEEEEEEEEEEEEEE"\n}\n');
    writeFileSync(join(odd, FILE), "GenericEntity {\n m_Value 94\n}\n");
    try {
      const t = await inspect({ path: join(odd, FILE), include_raw: true });
      expect(t).not.toContain("m_Value 94");
      expect(t).toMatch(/packed workshop addon/);
    } finally {
      rmSync(odd, { recursive: true, force: true });
    }
  });

  it("prefab inspect refuses an absolute path into a Workshop folder without ServerData.json", async () => {
    const modC = join(fake.root, "workshop", "ModC_CCCCCCCCCCCCCCCC");
    const stale = join(modC, FILE);
    mkdirSync(join(modC, "Prefabs"), { recursive: true });
    writeFileSync(stale, "GenericEntity {\n m_Value 98\n}\n");
    try {
      const t = await inspect({ path: stale, include_raw: true });
      expect(t).not.toContain("m_Value 98");
      expect(t).toMatch(/packed workshop addon/);
    } finally {
      rmSync(stale, { force: true });
    }
  });

  it("prefab inspect names a project folder without a gproj that overrides a $ArmaReforger: path", async () => {
    const scratch = join(projects, "Scratch");
    mkdirSync(join(scratch, "Prefabs"), { recursive: true });
    writeFileSync(join(scratch, "Prefabs/Pants_BDU.et"), "GenericEntity {\n m_Value 97\n}\n");
    try {
      const t = await inspect({ path: "$ArmaReforger:Prefabs/Pants_BDU.et", include_raw: true });
      expect(t).not.toContain("m_Value 97");
      expect(t).toMatch(/overridden by Scratch/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("prefab inspect names a packed project override of a $ArmaReforger: path", async () => {
    const modB = join(fake.root, "workshop", "ModB_BBBBBBBBBBBBBBBB");
    expect(await inspect({ path: `$ArmaReforger:${FILE}`, projectPath: modB })).toMatch(/overridden by ModB_BBBBBBBBBBBBBBBB/);
  });

  it("prefab inspect refuses a $Addon: path missing from that addon", async () => {
    expect(await inspect({ path: "$ModC:Prefabs/Nowhere.et" })).toMatch(/Prefabs\/Nowhere\.et is not in ModC/);
    expect(await inspect({ path: "$ModC:{1111111111111111}" })).toMatch(/Give the path after the GUID/);
    expect(await inspect({ path: "$ArmaReforger:{1111111111111111}" })).toMatch(/Give the path after the GUID/);
  });

  it("prefab inspect does not serve another addon's copy for a packed $Addon:", async () => {
    const t = await inspect({ path: `$ModB_BBBBBBBBBBBBBBBB:${FILE}`, include_raw: true });
    expect(t).not.toContain("m_Value 3");
    expect(t).toMatch(/packed workshop addon/);
  });

  it("game_read reads an absolute path of an addon outside the search folders in a batch", async () => {
    const lone = join(fake.root, "External", "Lone");
    mkdirSync(join(lone, "Scripts"), { recursive: true });
    writeFileSync(join(lone, "addon.gproj"), 'GameProject {\n ID "Lone"\n}\n');
    writeFileSync(join(lone, "Scripts", "X.c"), "class LoneOnly {}\n");
    const t = await read({ reads: [{ path: join(lone, "Scripts", "X.c"), addon: "Lone" }] });
    expect(t).toContain("class LoneOnly");
  });

  it("game_read takes an absolute path of a loose base game file", async () => {
    const data = join(fake.root, "game", "addons", "data");
    mkdirSync(join(data, "Scripts"), { recursive: true });
    writeFileSync(join(data, "Scripts", "Local.c"), "class LocalOnly {}\n");
    expect(await read({ path: join(data, "Scripts", "Local.c") })).toContain("class LocalOnly");
  });

  it("game_read refuses an absolute base game path with another addon named", async () => {
    const data = join(fake.root, "game", "addons", "data");
    expect(await read({ path: join(data, FILE), addon: "AddonA" })).toMatch(/base game data, but addon is AddonA/);
    expect(await read({ path: join(data, FILE), addon: "vanilla" })).not.toMatch(/but addon is/);
  });

  it("game_read accepts an absolute path with the same addon named", async () => {
    expect(await read({ path: join(addonA, FILE), addon: "AddonA" })).toContain("m_Value 3");
  });

  it("game_read refuses a $Addon: path that names another addon than addon", async () => {
    expect(await read({ path: `$AddonA:${FILE}`, addon: "ModC" })).toMatch(/names addon AddonA, but addon is ModC/);
  });

  it("prefab inspect on a miss lists the nearest paths", async () => {
    expect(await inspect({ path: "Prefabs/Character_Bse.et" })).toMatch(/Could not read prefab[\s\S]*Character_Base\.et/);
  });
});

describe("server_params takes a relative world", () => {
  mkdirSync(join(addonA, "Worlds"), { recursive: true });
  mkdirSync(join(addonA, "Missions"), { recursive: true });
  writeFileSync(join(addonA, "Worlds", "Test.ent"), "");
  writeFileSync(join(addonA, "Missions", "Test.conf"), 'SCR_MissionHeader {\n World "{1111222233334444}Worlds/Test.ent"\n}\n');
  it.each([
    ["project-relative", "AddonA/Worlds/Test.ent"],
    ["absolute", join(addonA, "Worlds", "Test.ent")],
    ["{GUID}path", "{1111222233334444}AddonA/Worlds/Test.ent"],
    ["$Addon:path", "$AddonA:Worlds/Test.ent"],
  ])("%s", (_form, world) => {
    expect(serverParams({ world }, config, () => join(fake.root, "My Games"))).toContain("- Mission Header: Missions/Test.conf");
  });

  it("finds a $Addon: world by the addon ID when its folder has another name", () => {
    const dir = join(projects, "FolderName");
    mkdirSync(join(dir, "Worlds"), { recursive: true });
    mkdirSync(join(dir, "Missions"), { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), 'GameProject {\n ID "AliasID"\n GUID "5555666677778888"\n Dependencies {\n  "58D0FB3206B6F859"\n }\n}\n');
    writeFileSync(join(dir, "Worlds", "Alias.ent"), "");
    writeFileSync(join(dir, "Missions", "Alias.conf"), 'SCR_MissionHeader {\n World "{1111222233334445}Worlds/Alias.ent"\n}\n');
    expect(serverParams({ world: "$AliasID:Worlds/Alias.ent" }, config, () => join(fake.root, "My Games"))).toContain("- Mission Header: Missions/Alias.conf");
  });
});
