import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerGameRead, isProbablyText, gameSource } from "../../src/tools/game-read.js";
import { sparseFile } from "../helpers/sparse-file.js";
import { vi } from "vitest";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { buildTestPak, buildRdb } from "../pak/test-pak.js";
import { makeFakeStack, addStaleAddon, G, S } from "../pak/fake-stack.js";
import { caseSensitiveDir } from "../helpers/case-sensitive-dir.js";

const root = mkdtempSync(join(tmpdir(), "emcp-gr-"));
const data = join(root, "game", "addons", "data");
mkdirSync(join(data, "Prefabs"), { recursive: true });
const big = Array.from({ length: 20_000 }, (_, i) => `// line ${i}`).join("\n") + "\n";
const noEol = Array.from({ length: 900 }, (_, i) => `k${i} "v"`).join("\n");
writeFileSync(join(data, "data.pak"), buildTestPak([
  { path: "Scripts/Game/Big.c", content: big, compress: true },
  { path: "Language/NoEol.conf", content: noEol, compress: true },
  { path: "Configs/Hit.ct", content: "SCR_HitZone {\n m_fHealth 100\n}\n", compress: false },
  { path: "Prefabs/Char.et", content: "GenericEntity {\n}\n", compress: false },
  { path: "worlds/Arland.ent", content: "EBIN\u0001\u0002binary", compress: false },
  { path: "Scripts/Game/Deep/SCR_Unique.c", content: "class SCR_Unique {}\n", compress: false },
  { path: "Scripts/Twin.c", content: "upper\n", compress: false },
  { path: "Scripts/Game/SCR_Hollow.c", content: "// class SCR_Hollow was here\nclass SCR_HollowBase {}\n", compress: false },
  { path: "Scripts/Game/SCR_Dead.c", content: "/*\nclass SCR_Dead {}\n*/\n", compress: false },
  { path: "System/Readme.txt", content: "a folder named like a class\n", compress: false },
  { path: "Scripts/Core/Sys/System.c", content: "class System {}\n", compress: false },
  { path: "Scripts/twin.c", content: "lower\n", compress: false },
  ...Array.from({ length: 6 }, (_, i) => ({ path: `Dup/D${i}/Same.c`, content: "//\n", compress: false })),
]));
writeFileSync(join(data, "resourceDatabase.rdb"), buildRdb({ "Prefabs/Char.et": "37578B1666981FCE" }));
writeFileSync(join(data, "Prefabs", "Loose.et.meta"), 'MetaFileClass {\n Name "{ABCDEF0123456789}Prefabs/Loose.et"\n}\n');
const fake = makeFakeStack();
addStaleAddon(fake.root, fake.config);
PakVirtualFS.invalidate();
afterAll(() => {
  PakVirtualFS.invalidate();
  rmSync(root, { recursive: true, force: true });
  rmSync(fake.root, { recursive: true, force: true });
});

type Handler = (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
let read!: Handler;
registerGameRead({ registerTool: (_n: string, _d: unknown, h: Handler) => { read = h; } } as unknown as McpServer,
  { gamePath: join(root, "game"), projectPath: fake.config.projectPath, workshopPath: fake.config.workshopPath } as Config);
const text = async (a: Record<string, unknown>) => (await read(a)).content[0].text;
const reassemble = async (path: string) => {
  let all = "", offset = 0;
  for (;;) {
    const t = await text({ path, offset, limit: 2000 });
    const next = t.match(/\/\/ lines [^\n]*continue with offset=(\d+)$/);
    all += t.slice(t.indexOf("\n\n") + 2, next ? next.index : undefined);
    if (!next) return all;
    offset = Number(next[1]);
  }
};

describe("game_read", () => {
  it("pages a large pak file, and the pages put together give the file back", async () => {
    const first = await text({ path: "Scripts/Game/Big.c" });
    expect(first).toMatch(/^\/\/ Scripts\/Game\/Big\.c \(from \.pak\) \| \d+ bytes \| lines 1-400 of 20,000; continue with offset=400\n/);
    expect(first).toMatch(/\/\/ lines 1-400 of 20,000; continue with offset=400$/);
    expect(await reassemble("Scripts/Game/Big.c")).toBe(big);
    expect((await read({ path: "Scripts/Game/Big.c", offset: 20_000 })).isError).toBe(true);
  });

  it("adds nothing after a last page that has no newline, so the pages give the file back byte for byte", async () => {
    const last = await text({ path: "Language/NoEol.conf", offset: 800 });
    expect(last).toMatch(/\| lines 801-900 of 900 \(end\)\n\n/);
    expect(last.endsWith('k899 "v"')).toBe(true);
    expect(await reassemble("Language/NoEol.conf")).toBe(noEol);
  });

  it("accepts a {GUID} prefix, shows the GUID, reads .ct as text and refuses EBIN", async () => {
    expect(await text({ path: "{37578B1666981FCE}Prefabs/Char.et" })).toContain("(from .pak) {37578B1666981FCE}Prefabs/Char.et | 18 bytes | lines 1-2 of 2 (end)");
    expect(await text({ path: "Configs/Hit.ct" })).toContain("m_fHealth 100");
    expect(await text({ path: "worlds/Arland.ent" })).toMatch(/^Binary file: worlds\/Arland\.ent \(\.ent, \d+ bytes\)/);
    expect(await text({ path: "Scripts/Game" })).toBe('"Scripts/Game" is a directory. Use game_browse to list its contents.');
  });

  it("detects text by content", () => {
    expect(isProbablyText(Buffer.from("EBIN...."))).toBe(false);
    expect(isProbablyText(Buffer.from([0x41, 0x00, 0x42]))).toBe(false);
    expect(isProbablyText(Buffer.from("SCR_HitZoneContainer {\n\tm_x 1\r\n}"))).toBe(true);
    expect(isProbablyText(Buffer.from("Привет, мир {\n}", "utf-8"))).toBe(true);
  });

  it("synthesizes a .meta from the rdb, prefers a real one, and says when there is no GUID", async () => {
    const meta = await text({ path: "Prefabs/Char.et.meta" });
    expect(meta).toContain("is not shipped");
    expect(meta).toContain('Name "{37578B1666981FCE}Prefabs/Char.et"');
    expect(await text({ path: "Prefabs/Loose.et.meta" })).toContain("{ABCDEF0123456789}");
    const none = await read({ path: "Scripts/Game/Big.c.meta" });
    expect([none.isError, none.content[0].text]).toEqual([true, "No GUID for Scripts/Game/Big.c in resourceDatabase.rdb (scripts and .layer files have none)."]);
  });

  it("reads one addon's own layer with addon, and its .meta from that addon's rdb", async () => {
    const t = await text({ path: "Prefabs/Guerilla_Pants.et", addon: "ModB_BBBBBBBBBBBBBBBB" });
    expect(t).toContain(`(from ModB, workshop) {${G.guerilla}}Prefabs/Guerilla_Pants.et`);
    expect(await text({ path: "Prefabs/Guerilla_Pants.et.meta", addon: "BBBBBBBBBBBBBBBB" })).toContain(`{${G.guerilla}}`);
    expect((await read({ path: "Prefabs/Pants_BDU.et", addon: "ModB_BBBBBBBBBBBBBBBB" })).isError).toBe(true);
    expect((await read({ path: "x.et", addon: "Nope" })).content[0].text).toMatch(/No addon "Nope"/);
  });

  it("lists up to five nearest paths after the not-found text, in the base game and in an addon", async () => {
    const base = await read({ path: "Prefab/Chars.et" });
    expect([base.isError, base.content[0].text]).toEqual([true, `File not found: Prefab/Chars.et\nNearest:\n  vanilla {${G.character}}Prefabs/Char.et`]);
    expect((await text({ path: "Nope/Zzzzzzzzzz.et" })).split("\n").slice(0, 3)).toEqual(["File not found: Nope/Zzzzzzzzzz.et", "Nearest:", `  vanilla {${G.character}}Prefabs/Char.et`]);
    const addon = await read({ path: "Prefabs/Guerilla/Guerilla_Pantz.et", addon: "ModB_BBBBBBBBBBBBBBBB" });
    expect([addon.isError, addon.content[0].text]).toEqual([true, `File not found: Prefabs/Guerilla/Guerilla_Pantz.et\nNearest:\n  ModB {${G.guerilla}}Prefabs/Guerilla_Pants.et`]);
    const many = (await text({ path: "Dup/Same.c" })).split("\n");
    expect(many.slice(0, 2)).toEqual(["File not found: Dup/Same.c", "Nearest:"]);
    expect(many.slice(2)).toHaveLength(5);
  });

  it("serves the one file a guessed path meant: by file name, by bare class name and by bare {GUID}, saying which path it used", async () => {
    const byName = await read({ path: "Prefab/Char.et" });
    expect(byName.isError).toBeUndefined();
    expect(byName.content[0].text.split("\n").slice(0, 2)).toEqual([
      '// "Prefab/Char.et" not found; serving Prefabs/Char.et (the only file of that name)',
      `// Prefabs/Char.et (from .pak) {${G.character}}Prefabs/Char.et | 18 bytes | lines 1-2 of 2 (end)`,
    ]);
    const byClass = await text({ path: "SCR_Unique" });
    expect(byClass.split("\n")[0]).toBe('// "SCR_Unique" not found; serving Scripts/Game/Deep/SCR_Unique.c (the script of that class)');
    expect(byClass).toContain("class SCR_Unique");
    const byGuid = await text({ path: `{${G.character}}` });
    expect(byGuid.split("\n")[0]).toBe(`// "{${G.character}}" not found; serving Prefabs/Char.et (the file of that GUID)`);
    const staleGuid = await text({ path: `{${G.character}}Old/Char_Moved.et` });
    expect(staleGuid.split("\n")[0]).toContain("serving Prefabs/Char.et (the file of that GUID)");
    const inAddon = await text({ path: "Prefabs/Guerilla/Guerilla_Pants.et", addon: "ModB_BBBBBBBBBBBBBBBB" });
    expect(inAddon.split("\n")[0]).toBe('// "Prefabs/Guerilla/Guerilla_Pants.et" not found; serving Prefabs/Guerilla_Pants.et (the only file of that name)');
    expect(inAddon).toContain("(from ModB, workshop)");
  });

  it("names the path a case-only miss was served as, and recovers X.meta through X", async () => {
    const cased = await text({ path: "prefabs/CHAR.et" });
    expect(cased.split("\n").slice(0, 2)).toEqual([
      '// "prefabs/CHAR.et" not found; serving Prefabs/Char.et (the same path in another case)',
      `// Prefabs/Char.et (from .pak) {${G.character}}Prefabs/Char.et | 18 bytes | lines 1-2 of 2 (end)`,
    ]);
    const meta = await text({ path: "Prefab/Char.et.meta" });
    expect(meta.split("\n")[0]).toBe('// "Prefab/Char.et.meta" not found; serving Prefabs/Char.et.meta (the only file of that name)');
    expect(meta).toContain(`Name "{${G.character}}Prefabs/Char.et"`);
    expect((await text({ path: "Nope/Zzzzzzzzzz.et.meta" })).split("\n")[0]).toBe("File not found: Nope/Zzzzzzzzzz.et");
    const casedMeta = await text({ path: "prefabs/CHAR.et.meta" });
    expect(casedMeta.split("\n")[0]).toBe('// "prefabs/CHAR.et.meta" not found; serving Prefabs/Char.et.meta (the same path in another case)');
    expect(casedMeta).toContain(`Name "{${G.character}}Prefabs/Char.et"`);
  });

  it("lists scripts for a misspelled bare class, and refuses a pak path held in two spellings", async () => {
    expect(await text({ path: "SCR_Uniqe" })).toBe("File not found: SCR_Uniqe\nNearest:\n  vanilla Scripts/Game/Deep/SCR_Unique.c");
    for (const path of ["Scripts/TWIN.c", "Other/Twin.c"]) {
      const r = await read({ path });
      expect(r.isError, path).toBe(true);
      expect(r.content[0].text, path).toMatch(/^Error reading game file: Scripts\/T\w+\.c is two files whose paths differ only in case \(Scripts\/Twin\.c, Scripts\/twin\.c\); neither is served$/);
    }
  });

  it("serves a class whose name is also a folder, the .meta of an upper-case suffix, and near files of another extension", async () => {
    expect((await text({ path: "System" })).split("\n")[0]).toBe('// "System" not found; serving Scripts/Core/Sys/System.c (the script of that class)');
    expect((await text({ path: "Prefabs/Char.et.META" })).split("\n")[0]).toBe('// "Prefabs/Char.et.META" not found; serving Prefabs/Char.et.meta (the same path in another case)');
    for (const path of ["Prefabs/Chr.ett", "Prefabs/Chr"]) {
      expect(await text({ path }), path).toContain(`Nearest:\n  vanilla {${G.character}}Prefabs/Char.et`);
    }
  });

  it("does not call a script that lacks the class the script of that class", async () => {
    expect((await read({ path: "SCR_Dead" })).isError).toBe(true);
    const r = await read({ path: "SCR_Hollow" });
    expect([r.isError, r.content[0].text.split("\n").slice(0, 3)]).toEqual([true, ["File not found: SCR_Hollow", "Nearest:", "  vanilla Scripts/Game/SCR_Hollow.c"]]);
  });

  it("says a bare {GUID} no rdb knows is unknown, without unrelated nearest files", async () => {
    const r = await read({ path: "{123456789ABCDEF0}" });
    expect([r.isError, r.content[0].text]).toEqual([true, "GUID {123456789ABCDEF0} is in no resourceDatabase.rdb of the base game"]);
    const inAddon = await read({ path: "{123456789ABCDEF0}", addon: "ModB_BBBBBBBBBBBBBBBB" });
    expect(inAddon.content[0].text).toBe("GUID {123456789ABCDEF0} is in no resourceDatabase.rdb of ModB");
  });

  it("takes the path given when an addon ships its GUID twice, and refuses the bare GUID", async () => {
    const dir = join(root, "twice");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), 'GameProject {\n ID "Twice"\n GUID "BBBB0000000000AB"\n}\n');
    writeFileSync(join(dir, "data.pak"), buildTestPak(["UK", "US"].map((n) => ({ path: `Prefabs/${n}/Mast.et`, content: `GenericEntity {\n m_${n} 1\n}\n`, compress: false }))));
    writeFileSync(join(dir, "resourceDatabase.rdb"), buildRdb({ "Prefabs/UK/Mast.et": "EEEE00000000000E", "Prefabs/US/Mast.et": "EEEE00000000000E" }));
    expect(await text({ path: "{EEEE00000000000E}Prefabs/US/Mast.et", addon: dir })).toMatch(/^\/\/ Prefabs\/US\/Mast\.et \(from Twice[\s\S]*m_US 1/);
    const bare = await read({ path: "{EEEE00000000000E}", addon: dir });
    expect([bare.isError, bare.content[0].text]).toEqual([true, expect.stringContaining("is the GUID of Prefabs/UK/Mast.et and Prefabs/US/Mast.et; pass one of those paths")]);
  });

  it("names the dependencies an addon's file shadows", async () => {
    const t = await text({ path: "Prefabs/Character_Base.et", addon: "AddonA" });
    expect(t.split("\n")[0]).toBe("// Also in ModB: AddonA loads after them, so this copy wins and theirs are shadowed");
  });

  it("serves the base game's later-loaded copy of a path core ships too, with its GUID, and names core", async () => {
    const game = join(root, "two-addons");
    for (const [dir, id, guid, deps, value, res] of [
      ["core", "core", "5614BBCCBB55ED1C", "", 8, "8888888888888888"],
      ["data", "ArmaReforger", "58D0FB3206B6F859", '"5614BBCCBB55ED1C"', 9, "9999999999999999"],
    ] as const) {
      const at = join(game, "addons", dir);
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "addon.gproj"), `GameProject {\n ID "${id}"\n GUID "${guid}"\n Dependencies {\n  ${deps}\n }\n}\n`);
      writeFileSync(join(at, "data.pak"), buildTestPak([{ path: "Prefabs/Dup.et", content: `GenericEntity {\n m_Value ${value}\n}\n`, compress: false }, { path: "addon.txt", content: "no GUID\n", compress: false }, { path: "Prefabs/Half.et", content: `GenericEntity {\n m_Half ${value}\n}\n`, compress: false }]));
      writeFileSync(join(at, "resourceDatabase.rdb"), buildRdb({ "Prefabs/Dup.et": res, ...(id === "core" ? { "Prefabs/Half.et": "6666666666666666" } : { "Language/Gone.st": "4444444444444444" }) }));
    }
    let h!: Handler;
    registerGameRead({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, { gamePath: game } as Config);
    for (const path of ["Dup.et", "Prefabs/Dup.et", "{9999999999999999}"]) {
      const t = (await h({ path })).content[0].text;
      expect(t, path).toContain("m_Value 9");
      expect(t, path).toContain("{9999999999999999}Prefabs/Dup.et");
      expect(t, path).toContain("// Also in core: ArmaReforger loads after them, so this copy wins and theirs are shadowed");
    }
    const lower = (await h({ path: "{8888888888888888}" })).content[0].text;
    expect(lower).toContain("m_Value 8");
    expect(lower).toContain("{8888888888888888}Prefabs/Dup.et");
    expect(lower).toContain("ArmaReforger loads later and ships another resource at this path");
    expect((await h({ path: "{8888888888888888}Prefabs/Dup.et" })).content[0].text).toContain("m_Value 8");
    expect((await h({ path: "{8888888888888888}Prefabs/Dup.et.meta" })).content[0].text).toContain('Name "{8888888888888888}Prefabs/Dup.et"');
    const stale = (await h({ path: "{7777777777777777}Prefabs/Dup.et" })).content[0].text;
    expect(stale.split("\n")[0]).toBe("// GUID {7777777777777777} is in no resourceDatabase.rdb of the base game; the file at this path has {9999999999999999}");
    expect((await h({ path: "{7777777777777777}Wrong/Dup.et" })).content[0].text).toContain("// GUID {7777777777777777} is in no resourceDatabase.rdb of the base game; the file at this path has {9999999999999999}");
    expect((await h({ path: "{9999999999999999}addon.txt" })).content[0].text).toContain("m_Value 9");
    for (const path of ["{7777777777777777}prefabs/DUP.et", "{7777777777777777}prefabs/DUP.et.meta"]) {
      const lines = (await h({ path })).content[0].text.split("\n");
      expect(lines[0], path).toContain("(the same path in another case)");
      expect(lines[1], path).toContain("GUID {7777777777777777} is in no");
      expect(lines[2], path).toContain("Also in core");
    }
    const only = (await h({ path: "Prefabs/Half.et" })).content[0].text;
    expect(only).toContain("m_Half 9");
    expect(only).not.toContain("{6666666666666666}");
    expect((await h({ path: "{4444444444444444}" })).content[0].text).toBe("GUID {4444444444444444} names Language/Gone.st in resourceDatabase.rdb, but that file is not shipped");
  });

  it("refuses to pick between two files of one layer whose paths differ only in case", async (ctx) => {
    const { folder, reason } = caseSensitiveDir();
    if (!folder) return ctx.skip(reason);
    mkdirSync(join(folder, "Twin", "Scripts"), { recursive: true });
    writeFileSync(join(folder, "Twin", "addon.gproj"), 'GameProject {\n ID "Twin"\n GUID "7777777777777777"\n}\n');
    writeFileSync(join(folder, "Twin", "Scripts", "Foo.c"), "upper\n");
    writeFileSync(join(folder, "Twin", "Scripts", "foo.c"), "lower\n");
    let h!: Handler;
    registerGameRead({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer,
      { gamePath: join(root, "game"), projectPath: folder } as Config);
    const r = await h({ path: "Other/FOO.c", addon: "Twin" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^File not found: Other\/FOO\.c\nNearest:\n  Twin Scripts\/(Foo|foo)\.c$/);
  });

  it("takes a loose addon's GUID from a .meta its rdb does not list, says the rdb is stale, and returns that .meta", async () => {
    const note = `// AddonS: resourceDatabase.rdb does not list {${S.fresh}}Prefabs/Fresh.et yet; answered from its .meta file (the database is stale until Workbench rebuilds it)`;
    const t = await text({ path: "Prefabs/Fresh.et", addon: "AddonS" });
    expect(t.split("\n").slice(0, 3)).toEqual([`// Prefabs/Fresh.et (from AddonS, loose) {${S.fresh}}Prefabs/Fresh.et | 73 bytes | lines 1-3 of 3 (end)`, note, ""]);
    expect(t.endsWith("m_Fresh 1\n}\n")).toBe(true);
    const meta = await text({ path: "Prefabs/Fresh.et.meta", addon: "AddonS" });
    expect(meta).toContain(note);
    expect(meta).toContain(`Name "{${S.fresh}}Prefabs/Fresh.et"`);
    const listed = await text({ path: "Prefabs/Listed.et", addon: "AddonS" });
    expect(listed.split("\n").slice(0, 3)).toEqual([`// Prefabs/Listed.et (from AddonS, loose) {${S.listed}}Prefabs/Listed.et | 25 bytes | lines 1-3 of 3 (end)`, "", "GenericEntity {"]);
  });

  it("answers reads item by item in order, each as a single read would, and fails only when every item failed", async () => {
    const reads = [
      { path: "Configs/Hit.ct" },
      { path: "Configs/Missing.ct" },
      { path: "Prefabs/Guerilla_Pants.et", addon: "ModB_BBBBBBBBBBBBBBBB" },
    ];
    const r = await read({ reads });
    expect(r.isError).toBeUndefined();
    expect(r.content.map((c) => c.text)).toEqual([
      await text(reads[0]),
      "File not found: Configs/Missing.ct\nNearest:\n  vanilla Configs/Hit.ct",
      await text(reads[2]),
    ]);
    expect(r.content[2].text).toContain("(from ModB, workshop)");
    const none = await read({ reads: [{ path: "A.c" }, { path: "B.c" }] });
    expect([none.isError, none.content.length]).toEqual([true, 2]);
  });

  it("refuses 9 reads, no reads, path with reads, and neither", async () => {
    const one = (r: { content: { text: string }[]; isError?: boolean }) => {
      expect(r.isError).toBe(true);
      expect(r.content).toHaveLength(1);
      expect(r.content[0].text).not.toContain("\n");
    };
    one(await read({ reads: Array.from({ length: 9 }, () => ({ path: "Configs/Hit.ct" })) }));
    one(await read({ reads: [] }));
    one(await read({ path: "Configs/Hit.ct", reads: [{ path: "Configs/Hit.ct" }] }));
    one(await read({ addon: "ModB_BBBBBBBBBBBBBBBB", reads: [{ path: "Configs/Hit.ct" }] }));
    one(await read({}));
    expect((await read({ reads: Array.from({ length: 8 }, () => ({ path: "Configs/Hit.ct" })) })).content).toHaveLength(8);
  });

  it("answers a reads item for a missing file with the single read's text, Nearest block included", async () => {
    const single = await text({ path: "Prefab/Chars.et" });
    expect(single).toBe(`File not found: Prefab/Chars.et\nNearest:\n  vanilla {${G.character}}Prefabs/Char.et`);
    const r = await read({ reads: [{ path: "Prefab/Chars.et" }, { path: "Configs/Hit.ct" }] });
    expect([r.isError, r.content[0].text]).toEqual([undefined, single]);
  });
});

describe("game_read sizes a file before reading it", () => {
  it("asks an addon layer for the size and reads only on demand", () => {
    const spy = vi.spyOn(PakVirtualFS.prototype, "readFile");
    try {
      const src = gameSource({ gamePath: join(root, "game"), projectPath: fake.config.projectPath, workshopPath: fake.config.workshopPath } as Config, "ModB_BBBBBBBBBBBBBBBB")!.readSource("Prefabs/Guerilla_Pants.et");
      expect(src && "size" in src && src.size).toBeGreaterThan(0);
      expect(spy).not.toHaveBeenCalled();
      expect(src && "read" in src && src.read().toString()).toContain("GenericEntity");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not read a 1.5 GB script while recovering a bare class name", async () => {
    mkdirSync(join(fake.config.projectPath, "AddonA", "Scripts"), { recursive: true });
    const huge = sparseFile(join(fake.config.projectPath, "AddonA", "Scripts", "HugeClass.c"), 1.5 * 1024 ** 3);
    try {
      const t0 = Date.now();
      const r = await read({ path: "HugeClass", addon: "AddonA" });
      expect(r.content[0].text).not.toContain("class HugeClass");
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      rmSync(huge, { force: true });
    }
  });

  it("refuses a 1.5 GB addon file without reading it", async () => {
    const huge = sparseFile(join(fake.config.projectPath, "AddonA", "Huge.txt"), 1.5 * 1024 ** 3);
    try {
      const t0 = Date.now();
      const r = await read({ path: "Huge.txt", addon: "AddonA" });
      expect(r.content[0].text).toMatch(/too large to page/);
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      rmSync(huge, { force: true });
    }
  });

  it("refuses a 1.5 GB .meta asked for by GUID without reading it", async () => {
    const huge = sparseFile(join(fake.config.projectPath, "AddonA", "Huge.et.meta"), 1.5 * 1024 ** 3);
    try {
      const t0 = Date.now();
      const r = await read({ path: "{0123456789ABCDEF}Huge.et.meta", addon: "AddonA" });
      expect(r.content[0].text).toMatch(/too large/);
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      rmSync(huge, { force: true });
    }
  });
});
