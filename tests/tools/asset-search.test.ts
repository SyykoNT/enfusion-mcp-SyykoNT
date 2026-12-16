import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerAssetSearch, invalidateAssetCache } from "../../src/tools/asset-search.js";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { buildTestPak, buildRdb } from "../pak/test-pak.js";
import { makeFakeStack, addStaleAddon, G, S } from "../pak/fake-stack.js";

type Handler = (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function toolFor(config: Config) {
  let h!: Handler;
  registerAssetSearch({ registerTool: (_n: string, _d: unknown, fn: Handler) => { h = fn; } } as unknown as McpServer, config);
  return async (a: Record<string, unknown>) => {
    const r = await h({ type: "any", limit: 20, refresh: false, ...a });
    return { text: r.content[0].text, isError: !!r.isError };
  };
}

const put = (root: string, rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

const noRdb = (guid: string, path: string) => `AddonA: no resourceDatabase.rdb; {${guid}}${path} answered from its .meta file`;

const roots: string[] = [];
const temp = (p: string) => { const r = mkdtempSync(join(tmpdir(), p)); roots.push(r); return r; };
const stackOf = () => { const f = makeFakeStack(); roots.push(f.root); return f; };

beforeEach(() => {
  invalidateAssetCache();
  PakVirtualFS.invalidate();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  invalidateAssetCache();
  PakVirtualFS.invalidate();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const metaOf = (guid: string) => `MetaFileClass {
 Name "{${guid}}Prefabs/Later.et"
}
`;

const RIFLE = "A1A1A1A1A1A1A1A1";

function makeGame() {
  const root = temp("emcp-as-game-");
  const data = join(root, "addons", "data");
  put(data, "Prefabs/Weapons/AK47.et", "GenericEntity {\n}\n");
  put(data, "Prefabs/Weapons/AK47.et.meta", 'MetaFileClass {\n Name "{EEEEEEEEEEEEEEEE}Prefabs/Weapons/AK47.et"\n}\n');
  put(data, "Data005/Prefabs/Props/Barrel_Loose.et", "GenericEntity {\n}\n");
  put(data, ".git/Prefabs/Hidden_AK47.et", "x\n");
  put(data, ".hidden_AK47.et", "x\n");
  put(data, "Notes_AK47.txt", "x\n");
  const pak = (path: string) => ({ path, content: "x\n", compress: false });
  writeFileSync(join(data, "data.pak"), buildTestPak([
    pak("Prefabs/Weapons/AK47.et"),
    pak("Prefabs/Weapons/AK47_Magazine.et"),
    pak("Prefabs/Props/Barrel_Metal.et"),
    pak("Prefabs/Characters/Soldier.et"),
    pak("Models/Weapons/AK47.xob"),
    pak("Textures/Weapons/AK47_co.edds"),
    pak("Scripts/Game/Weapons/AK47Controller.c"),
    pak("Configs/Weapons/AK47.conf"),
    pak("Materials/Weapons/AK47.emat"),
    pak("UI/layouts/AK47Info.layout"),
    pak("Sounds/AK47.sounds"),
    pak("Anims/Weapons/AK47_reload.anm"),
    pak("Docs/AK47_notes.txt"),
  ]));
  writeFileSync(join(data, "resourceDatabase.rdb"), buildRdb({
    "Prefabs/Weapons/AK47.et": RIFLE,
    "Prefabs/Weapons/AK47_Magazine.et": "A2A2A2A2A2A2A2A2",
    "Prefabs/Props/Barrel_Loose.et": "A3A3A3A3A3A3A3A3",
    "Models/Weapons/AK47.xob": "A4A4A4A4A4A4A4A4",
    "Prefabs/Characters/Soldier.et": "A5A5A5A5A5A5A5A5",
    "Anims/Weapons/AK47_reload.anm": "A6A6A6A6A6A6A6A6",
  }));
  return { root, config: { gamePath: root } as Config };
}

describe("asset_search default call", () => {
  const game = makeGame();
  const search = toolFor(game.config);
  const lines = async (a: Record<string, unknown>) => (await search(a)).text.split("\n");

  it("keeps the result lines, their order and the counts for type any", async () => {
    expect(await lines({ query: "AK47" })).toEqual([
      "Found 9 matches (showing 9):",
      "",
      "  {A1A1A1A1A1A1A1A1}Prefabs/Weapons/AK47.et",
      "  {A4A4A4A4A4A4A4A4}Models/Weapons/AK47.xob",
      "  Configs/Weapons/AK47.conf",
      "  Materials/Weapons/AK47.emat",
      "  Sounds/AK47.sounds",
      "  {A2A2A2A2A2A2A2A2}Prefabs/Weapons/AK47_Magazine.et",
      "  Textures/Weapons/AK47_co.edds",
      "  Scripts/Game/Weapons/AK47Controller.c",
      "  UI/layouts/AK47Info.layout",
    ]);
    expect(await lines({ query: "ak47_" })).toEqual([
      "Found 2 matches (showing 2):",
      "",
      "  {A2A2A2A2A2A2A2A2}Prefabs/Weapons/AK47_Magazine.et",
      "  Textures/Weapons/AK47_co.edds",
    ]);
    expect(await lines({ query: "Weapons/AK47" })).toEqual([
      "Found 7 matches (showing 7):",
      "",
      "  {A1A1A1A1A1A1A1A1}Prefabs/Weapons/AK47.et",
      "  {A2A2A2A2A2A2A2A2}Prefabs/Weapons/AK47_Magazine.et",
      "  {A4A4A4A4A4A4A4A4}Models/Weapons/AK47.xob",
      "  Textures/Weapons/AK47_co.edds",
      "  Scripts/Game/Weapons/AK47Controller.c",
      "  Configs/Weapons/AK47.conf",
      "  Materials/Weapons/AK47.emat",
    ]);
  });

  it("shows loose files under a DataXXX folder without it, loose before pak, and skips dot files and .meta files", async () => {
    expect(await lines({ query: "Barrel" })).toEqual([
      "Found 2 matches (showing 2):",
      "",
      "  {A3A3A3A3A3A3A3A3}Prefabs/Props/Barrel_Loose.et",
      "  Prefabs/Props/Barrel_Metal.et",
    ]);
    expect(await lines({ query: "AK47", type: "prefab" })).toEqual([
      "Found 2 matches (showing 2):",
      "",
      "  {A1A1A1A1A1A1A1A1}Prefabs/Weapons/AK47.et",
      "  {A2A2A2A2A2A2A2A2}Prefabs/Weapons/AK47_Magazine.et",
    ]);
    expect(await lines({ query: "soldier" })).toEqual(["Found 1 match (showing 1):", "", "  {A5A5A5A5A5A5A5A5}Prefabs/Characters/Soldier.et"]);
  });

  it.each([
    ["model", ["  {A4A4A4A4A4A4A4A4}Models/Weapons/AK47.xob"]],
    ["texture", ["  Textures/Weapons/AK47_co.edds"]],
    ["script", ["  Scripts/Game/Weapons/AK47Controller.c"]],
    ["config", ["  Configs/Weapons/AK47.conf"]],
    ["material", ["  Materials/Weapons/AK47.emat"]],
    ["layout", ["  UI/layouts/AK47Info.layout"]],
  ])("keeps type %s", async (type, rows) => {
    expect(await lines({ query: "AK47", type })).toEqual(["Found 1 match (showing 1):", "", ...rows]);
  });

  it("keeps the no-result text, counting the files of the default extension set", async () => {
    expect((await search({ query: "zzz" })).text).toBe('No assets found matching "zzz". Index contains 12 files.');
    expect((await search({ query: "Barrel", type: "model" })).text).toBe('No model assets found matching "Barrel". Index contains 12 files.');
  });

  it("keeps the 'more results' line under a limit", async () => {
    expect(await lines({ query: "AK47", limit: 2 })).toEqual([
      "Found 9 matches (showing 2):",
      "",
      "  {A1A1A1A1A1A1A1A1}Prefabs/Weapons/AK47.et",
      "  {A4A4A4A4A4A4A4A4}Models/Weapons/AK47.xob",
      "",
      "  ... and 7 more results",
    ]);
  });

  it("keeps the base game error when there is no game folder", async () => {
    const r = await toolFor({ gamePath: join(game.root, "nowhere") } as Config)({ query: "AK47" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Base game not found at /);
  });
});

describe("asset_search ext", () => {
  const game = makeGame();
  const search = toolFor(game.config);

  it("finds an .anm by name and extension, and a default type any call does not return it", async () => {
    expect((await search({ query: "AK47_reload", ext: "anm" })).text).toBe(
      "Found 1 match (showing 1):\n\n  {A6A6A6A6A6A6A6A6}Anims/Weapons/AK47_reload.anm"
    );
    expect((await search({ query: "AK47_reload" })).text).toBe('No assets found matching "AK47_reload". Index contains 12 files.\nAlso matching in file types not searched by default: 1 .anm. Pass ext (for example ext: "anm") to list them.');
    expect((await search({ query: "AK47_reload", ext: [".ANM", "agr"] })).text).toContain("Anims/Weapons/AK47_reload.anm");
  });

  it("reaches any file type, skipping dot files and .meta files", async () => {
    expect((await search({ query: "AK47", ext: "txt" })).text).toBe(
      "Found 2 matches (showing 2):\n\n  Docs/AK47_notes.txt\n  Notes_AK47.txt"
    );
    expect((await search({ query: "AK47", ext: ["et", "meta"] })).text).toBe(
      "Found 2 matches (showing 2):\n\n  {A1A1A1A1A1A1A1A1}Prefabs/Weapons/AK47.et\n  {A2A2A2A2A2A2A2A2}Prefabs/Weapons/AK47_Magazine.et"
    );
  });

  it("needs both ext and type to match, and counts every file when it has no match", async () => {
    expect((await search({ query: "AK47", ext: ["et", "xob"], type: "model" })).text).toBe(
      "Found 1 match (showing 1):\n\n  {A4A4A4A4A4A4A4A4}Models/Weapons/AK47.xob"
    );
    expect((await search({ query: "AK47", ext: "xob", type: "prefab" })).text).toBe(
      'No prefab assets found matching "AK47". Index contains 17 files.'
    );
  });

  it("refuses a bad ext and more than 16 entries with a one-line reason", async () => {
    for (const ext of ["", " ", "a/b", "x y", ".", [], ["anm", ""]]) {
      const r = await search({ query: "AK47", ext });
      expect(r.isError, JSON.stringify(ext)).toBe(true);
      expect(r.text.split("\n")).toHaveLength(1);
      expect(r.text).toMatch(/^Error searching assets: ext /);
    }
    const many = Array.from({ length: 17 }, (_, i) => `e${i}`);
    expect((await search({ query: "AK47", ext: many })).text).toBe("Error searching assets: ext takes at most 16 entries (got 17)");
    expect((await search({ query: "AK47", ext: many.slice(0, 16) })).isError).toBe(false);
  });
});

describe("asset_search GUID and path lookups in the base game", () => {
  const game = makeGame();
  const search = toolFor(game.config);

  it("answers a GUID with or without braces, and says not in vanilla", async () => {
    const hit = "  {A4A4A4A4A4A4A4A4}Models/Weapons/AK47.xob  [vanilla]  defines";
    expect((await search({ query: "A4A4A4A4A4A4A4A4" })).text).toBe(hit);
    expect((await search({ query: "{a4a4a4a4a4a4a4a4}" })).text).toBe(hit);
    expect((await search({ query: "{A3A3A3A3A3A3A3A3}" })).text).toBe("  {A3A3A3A3A3A3A3A3}Prefabs/Props/Barrel_Loose.et  [vanilla]  defines");
    expect(await search({ query: "0123456789ABCDEF" })).toEqual({ text: "GUID {0123456789ABCDEF} not in vanilla", isError: false });
  });

  it("answers a path with its GUID, and names both GUIDs when they differ", async () => {
    const hit = "  {A1A1A1A1A1A1A1A1}Prefabs/Weapons/AK47.et  [vanilla]  defines";
    expect((await search({ query: "Prefabs/Weapons/AK47.et" })).text).toBe(hit);
    expect((await search({ query: "{A1A1A1A1A1A1A1A1}Prefabs/Weapons/AK47.et" })).text).toBe(hit);
    expect((await search({ query: "{A4A4A4A4A4A4A4A4}Prefabs/Weapons/AK47.et" })).text).toBe(
      `${hit}\nPrefabs/Weapons/AK47.et is {A1A1A1A1A1A1A1A1} in vanilla; {A4A4A4A4A4A4A4A4} is Models/Weapons/AK47.xob (in vanilla)`
    );
    expect((await search({ query: "{0123456789ABCDEF}Prefabs/Weapons/AK47.et" })).text).toContain(
      "is {A1A1A1A1A1A1A1A1} in vanilla; {0123456789ABCDEF} is not found"
    );
  });

  it("says a prefixed path is not in vanilla, and still name-searches an unprefixed partial path", async () => {
    expect((await search({ query: "{A4A4A4A4A4A4A4A4}Models/Nope.xob" })).text).toBe(
      "Models/Nope.xob not in vanilla; {A4A4A4A4A4A4A4A4} is Models/Weapons/AK47.xob (in vanilla)"
    );
    expect((await search({ query: "Weapons/AK47.xob" })).text).toBe("Found 1 match (showing 1):\n\n  {A4A4A4A4A4A4A4A4}Models/Weapons/AK47.xob");
  });

  it("takes a GUID from a loose .meta where the rdb has none", async () => {
    const root = temp("emcp-as-meta-");
    put(join(root, "addons", "data"), "Prefabs/OnlyMeta.et", "x\n");
    put(join(root, "addons", "data"), "Prefabs/OnlyMeta.et.meta", 'MetaFileClass {\n Name "{ABCDEF0123456789}Prefabs/OnlyMeta.et"\n}\n');
    const r = await toolFor({ gamePath: root } as Config)({ query: "OnlyMeta" });
    expect(r.text).toBe("Found 1 match (showing 1):\n\n  {ABCDEF0123456789}Prefabs/OnlyMeta.et");
  });
});

describe("asset_search stack", () => {
  const fake = stackOf();
  const search = toolFor(fake.config);
  const head = "in stack AddonA (4 layers):\nMissing dependencies (not installed): DDDDDDDDDDDDDDDD\n";

  it("finds a prefab that only a Workshop layer holds, tagged with that layer, and nothing without stack", async () => {
    expect((await search({ query: "Guerilla", stack: "AddonA" })).text).toBe(
      `Found 1 match (showing 1) ${head}\n  {3333333333333333}Prefabs/Guerilla_Pants.et  [ModB]`
    );
    expect((await search({ query: "Guerilla" })).text).toBe('No assets found matching "Guerilla". Index contains 4 files.');
    expect((await search({ query: "Guerilla", stack: "ModB" })).text).toMatch(/^Found 1 match \(showing 1\) in stack ModB \(2 layers\):\n\n/);
  });

  it("lists a path held by several layers once, under the topmost, with the GUID of that layer", async () => {
    expect((await search({ query: "Character_Base", stack: "AddonA" })).text).toBe(
      `Found 1 match (showing 1) ${head}\n  {37578B1666981FCE}Prefabs/Character_Base.et  [AddonA]`
    );
    expect((await search({ query: "Pants", type: "prefab", stack: "AddonA" })).text).toBe(
      `Found 3 matches (showing 3) ${head}\n` +
        "  {9999999999999999}Prefabs/Pants_Base.et  [AddonA]\n" +
        "  {2222222222222222}Prefabs/Pants_BDU.et  [ArmaReforger]\n" +
        "  {3333333333333333}Prefabs/Guerilla_Pants.et  [ModB]"
    );
  });

  it("falls back to a lower layer's GUID when the topmost holder has none", async () => {
    const own = stackOf();
    put(join(own.root, "projects", "AddonA"), "Prefabs/Pants_BDU.et", "GenericEntity {\n}\n");
    expect((await toolFor(own.config)({ query: "Pants_BDU", stack: "AddonA" })).text).toContain("\n  {2222222222222222}Prefabs/Pants_BDU.et  [AddonA]");
  });

  it("reaches any file type in a layer with ext", async () => {
    const own = stackOf();
    put(join(own.root, "projects", "AddonA"), "Anims/Walk.anm", "x\n");
    expect((await toolFor(own.config)({ query: "Walk", ext: "anm", stack: "AddonA" })).text).toContain("\n  Anims/Walk.anm  [AddonA]");
  });

  it("searches only the named layers with addons and stack, and refuses one that is not in the stack", async () => {
    expect((await search({ query: "Pants", stack: "AddonA", addons: ["ModB"] })).text).toBe(
      "Found 1 match (showing 1) in stack AddonA (1 layers):\nMissing dependencies (not installed): DDDDDDDDDDDDDDDD\n\n  {3333333333333333}Prefabs/Guerilla_Pants.et  [ModB]"
    );
    expect((await search({ query: "Character_Base", stack: "AddonA", addons: ["aaaaaaaaaaaaaaaa", "BBBBBBBBBBBBBBBB"] })).text).toMatch(
      /\(2 layers\)[^]*\{37578B1666981FCE\}Prefabs\/Character_Base\.et {2}\[AddonA\]$/
    );
    const bad = await search({ query: "Pants", stack: "ModB", addons: ["AddonA"] });
    expect(bad).toEqual({ text: 'Error searching assets: addons: "AddonA" is not in the stack of ModB', isError: true });
  });

  it("searches each addon's own layer with addons alone, the last one on top", async () => {
    expect((await search({ query: "Pants_Base", addons: ["AddonA"] })).text).toBe(
      "Found 1 match (showing 1) in addons AddonA (1 layers):\n\n  {9999999999999999}Prefabs/Pants_Base.et  [AddonA]"
    );
    expect((await search({ query: "Character_Base", addons: ["ModB", "AddonA", "ModB"] })).text).toBe(
      "Found 1 match (showing 1) in addons ModB, AddonA (2 layers):\n\n  {37578B1666981FCE}Prefabs/Character_Base.et  [AddonA]"
    );
    expect((await search({ query: "Guerilla", addons: ["AddonA"] })).text).toBe(
      'No assets found matching "Guerilla" in addons AddonA (1 layers). Index contains 3 files.'
    );
  });

  it("refuses an unknown stack with the stack builder's message, and more than 16 addons", async () => {
    const r = await search({ query: "Pants", stack: "NoSuchAddon" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Error searching assets: No addon "NoSuchAddon" under /);
    const unknownAddon = await search({ query: "Pants", addons: ["NoSuchAddon"] });
    expect(unknownAddon.isError).toBe(true);
    expect(unknownAddon.text).toContain('No addon "NoSuchAddon"');
    const many = Array.from({ length: 17 }, (_, i) => `A${i}`);
    expect(await search({ query: "Pants", addons: many })).toEqual({ text: "Error searching assets: addons takes at most 16 entries (got 17)", isError: true });
    expect((await search({ query: "Pants", addons: [] })).text).toBe("Error searching assets: addons is empty");
  });

  it("answers a GUID in load order with defines and overrides, with or without braces", async () => {
    const expected =
      "  {37578B1666981FCE}Prefabs/Character_Base.et  [ArmaReforger]  defines\n" +
      "  {37578B1666981FCE}Prefabs/Character_Base.et  [ModB]  overrides\n" +
      "  {37578B1666981FCE}Prefabs/Character_Base.et  [AddonA]  overrides\n" +
      noRdb("37578B1666981FCE", "Prefabs/Character_Base.et");
    expect((await search({ query: "37578B1666981FCE", stack: "AddonA" })).text).toBe(expected);
    expect((await search({ query: "{37578b1666981fce}", stack: "AddonA" })).text).toBe(expected);
    expect((await search({ query: "9999999999999999", stack: "AddonA" })).text).toBe(
      "  {9999999999999999}Prefabs/Pants_Base.et  [AddonA]  defines\n" + noRdb("9999999999999999", "Prefabs/Pants_Base.et")
    );
    expect((await search({ query: "9999999999999999" })).text).toBe("GUID {9999999999999999} not in vanilla");
    expect((await search({ query: "{0123456789ABCDEF}", stack: "AddonA" })).text).toBe("GUID {0123456789ABCDEF} not found in 4 layers");
    expect((await search({ query: "37578B1666981FCE", stack: "AddonA", addons: ["ModB"] })).text).toBe(
      "  {37578B1666981FCE}Prefabs/Character_Base.et  [ModB]  defines"
    );
  });

  it("calls a layer an override when it keeps the GUID of the layer below, even if the first layer had another", async () => {
    const fake = stackOf();
    put(join(fake.config.projectPath, "ModC"), "Prefabs/Pants_Base.et", "GenericEntity {\n}\n");
    put(join(fake.config.projectPath, "ModC"), "Prefabs/Pants_Base.et.meta", `MetaFileClass {\n Name "{${G.shadow}}Prefabs/Pants_Base.et"\n}\n`);
    const lines = (await toolFor(fake.config)({ query: "Prefabs/Pants_Base.et", stack: "AddonA" })).text.split("\n");
    expect(lines.slice(0, 3)).toEqual([
      "  {1111111111111111}Prefabs/Pants_Base.et  [ArmaReforger]  defines",
      "  {9999999999999999}Prefabs/Pants_Base.et  [ModC]  shadows (another GUID)",
      "  {9999999999999999}Prefabs/Pants_Base.et  [AddonA]  overrides",
    ]);
  });

  it("answers a path in every layer that holds it, and names both GUIDs when they differ", async () => {
    expect((await search({ query: "Prefabs/Pants_Base.et", stack: "AddonA" })).text).toBe(
      "  {1111111111111111}Prefabs/Pants_Base.et  [ArmaReforger]  defines\n" +
        "  {9999999999999999}Prefabs/Pants_Base.et  [AddonA]  shadows (another GUID)\n" +
        noRdb("9999999999999999", "Prefabs/Pants_Base.et")
    );
    expect((await search({ query: "{37578B1666981FCE}Prefabs/Character_Base.et", stack: "AddonA" })).text.split("\n")).toEqual([
      "  {37578B1666981FCE}Prefabs/Character_Base.et  [ArmaReforger]  defines",
      "  {37578B1666981FCE}Prefabs/Character_Base.et  [ModB]  overrides",
      "  {37578B1666981FCE}Prefabs/Character_Base.et  [AddonA]  overrides",
      noRdb("37578B1666981FCE", "Prefabs/Character_Base.et"),
    ]);
    const mismatch = (await search({ query: "{2222222222222222}Prefabs/Pants_Base.et", stack: "AddonA" })).text.split("\n");
    expect(mismatch.at(-1)).toBe("Prefabs/Pants_Base.et is {9999999999999999} in AddonA; {2222222222222222} is Prefabs/Pants_BDU.et (in ArmaReforger)");
    expect((await search({ query: "{2222222222222222}Prefabs/Old/Pants_BDU.et", stack: "AddonA" })).text).toBe(
      "Prefabs/Old/Pants_BDU.et not found in 4 layers; {2222222222222222} is Prefabs/Pants_BDU.et (in ArmaReforger)"
    );
  });
});

describe("asset_search loose layers", () => {
  it("reads GUIDs from .meta files, skips dot folders and dot files, and lists no .meta file", async () => {
    const fake = stackOf();
    const addon = join(fake.root, "projects", "AddonA");
    put(addon, ".git/Prefabs/Hidden.et", "x\n");
    put(addon, ".hidden/Hidden2.et", "x\n");
    put(addon, ".Hidden3.et", "x\n");
    const search = toolFor(fake.config);

    expect((await search({ query: "Pants_Base", addons: ["AddonA"] })).text).toContain("{9999999999999999}Prefabs/Pants_Base.et  [AddonA]");
    expect((await search({ query: "Hash", addons: ["AddonA"] })).text).toContain("\n  Prefabs/Hash.et  [AddonA]");
    expect((await search({ query: "Hidden", addons: ["AddonA"], ext: "et" })).text).toMatch(/^No assets found matching "Hidden"/);
    expect((await search({ query: "Character_Base", addons: ["AddonA"], ext: ["meta", "et"] })).text).toBe(
      "Found 1 match (showing 1) in addons AddonA (1 layers):\n\n  {37578B1666981FCE}Prefabs/Character_Base.et  [AddonA]"
    );
    put(addon, "Prefabs/Later.et", "x\n");
    expect((await search({ query: "Later", addons: ["AddonA"] })).text).toContain("Prefabs/Later.et  [AddonA]");
    const meta = join(addon, "Prefabs", "Later.et.meta");
    put(addon, "Prefabs/Later.et.meta", metaOf("5555555555555555"));
    expect((await search({ query: "Later", addons: ["AddonA"] })).text).toContain("{5555555555555555}Prefabs/Later.et  [AddonA]");
    writeFileSync(meta, metaOf("6666666666666666"));
    const later = new Date(Date.now() + 60_000);
    utimesSync(meta, later, later);
    expect((await search({ query: "Later", addons: ["AddonA"] })).text).toContain("{6666666666666666}Prefabs/Later.et  [AddonA]");
  });

  it("finds a file by a GUID or path that only its new .meta gives, says the rdb is stale, and adds nothing when they agree", async () => {
    const fake = stackOf();
    addStaleAddon(fake.root, fake.config);
    const search = toolFor(fake.config);
    const note = `AddonS: resourceDatabase.rdb does not list {${S.fresh}}Prefabs/Fresh.et yet; answered from its .meta file (the database is stale until Workbench rebuilds it)`;
    const found = `  {${S.fresh}}Prefabs/Fresh.et  [AddonS]  defines\n${note}`;
    expect((await search({ query: S.fresh, stack: "AddonS" })).text).toBe(found);
    expect((await search({ query: "Prefabs/Fresh.et", stack: "AddonS" })).text).toBe(found);
    expect((await search({ query: `{${S.fresh}}Prefabs/Fresh.et`, addons: ["AddonS"] })).text).toBe(found);
    expect((await search({ query: `{${S.listed}}`, stack: "AddonS" })).text).toBe(`  {${S.listed}}Prefabs/Listed.et  [AddonS]  defines`);
    expect((await search({ query: S.outside, stack: "AddonS" })).text).toBe(`GUID {${S.outside}} not found in 2 layers`);
  });
});

describe("asset_search cache", () => {
  it("does not list the paks again on a second search, lists them again on refresh, and sees a changed pak and rdb", async () => {
    const fake = stackOf();
    const spy = vi.spyOn(PakVirtualFS.prototype, "allFilePaths");
    const search = toolFor(fake.config);

    await search({ query: "Pants", stack: "AddonA" });
    const first = spy.mock.calls.length;
    expect(first).toBe(2);
    await search({ query: "Guerilla", stack: "AddonA" });
    await search({ query: "Pants", type: "prefab", stack: "AddonA", addons: ["ModB", "AddonA"] });
    expect(spy.mock.calls.length).toBe(first);

    await search({ query: "Pants", stack: "AddonA", refresh: true });
    expect(spy.mock.calls.length).toBe(first * 2);

    const modB = join(fake.root, "workshop", "ModB_BBBBBBBBBBBBBBBB");
    writeFileSync(join(modB, "data.pak"), buildTestPak([
      { path: "Prefabs/Guerilla_Pants.et", content: "GenericEntity {\n}\n", compress: false },
      { path: "Prefabs/Late.et", content: "GenericEntity {\n}\n", compress: false },
    ]));
    writeFileSync(join(modB, "resourceDatabase.rdb"), buildRdb({ "Prefabs/Guerilla_Pants.et": G.guerilla, "Prefabs/Late.et": "4444444444444444" }));
    const later = new Date(Date.now() + 60_000);
    for (const f of ["data.pak", "resourceDatabase.rdb"]) utimesSync(join(modB, f), later, later);
    expect((await search({ query: "Late", stack: "AddonA" })).text).toContain("\n  {4444444444444444}Prefabs/Late.et  [ModB]");
    expect(spy.mock.calls.length).toBe(first * 2 + 1);
  });

  it("finds a pak and its GUIDs installed between calls on refresh", async () => {
    const game = makeGame();
    const search = toolFor(game.config);
    expect((await search({ query: "RallyCar" })).text).not.toContain("RallyCar.et");
    const dlc = join(game.root, "addons", "dlc");
    mkdirSync(dlc, { recursive: true });
    writeFileSync(join(dlc, "data.pak"), buildTestPak([{ path: "Prefabs/Vehicles/RallyCar.et", content: "x\n", compress: false }]));
    writeFileSync(join(dlc, "resourceDatabase.rdb"), buildRdb({ "Prefabs/Vehicles/RallyCar.et": "B7B7B7B7B7B7B7B7" }));
    expect((await search({ query: "RallyCar", refresh: true })).text).toContain("{B7B7B7B7B7B7B7B7}Prefabs/Vehicles/RallyCar.et");
  });

  it("rebuilds the base game index on refresh only", async () => {
    const game = makeGame();
    const spy = vi.spyOn(PakVirtualFS.prototype, "allFilePaths");
    const search = toolFor(game.config);
    await search({ query: "AK47" });
    await search({ query: "Barrel", type: "prefab" });
    expect(spy.mock.calls.length).toBe(1);
    await search({ query: "AK47", refresh: true });
    expect(spy.mock.calls.length).toBe(2);
  });
});
