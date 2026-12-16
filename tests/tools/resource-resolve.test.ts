import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "../helpers/rm-tree.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildStack, makeLayer, type Layer } from "../../src/pak/stack.js";
import { buildTestPak, buildRdb } from "../pak/test-pak.js";
import { resolve, providers, flat, diffFlat, registerResourceResolve, pathIn } from "../../src/tools/resource-resolve.js";
import { loadConfig, type Config } from "../../src/config.js";
import { makeFakeStack, addStaleAddon, G, S } from "../pak/fake-stack.js";

const { root, config } = makeFakeStack();
afterAll(() => rmSync(root, { recursive: true, force: true }));
const layers = buildStack(config, "AddonA").layers;
const byLabel = (path: string) => {
  const eff = resolve(layers, path)!;
  return { eff, props: Object.fromEntries(flat(eff.root, eff.origins).map((p) => [p.label, p])) };
};

type Handler = (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
let tool!: Handler;
registerResourceResolve({ registerTool: (_n: string, _d: unknown, h: Handler) => { tool = h; } } as unknown as McpServer, { ...config, defaultMod: "AddonA" });

describe("resource_resolve", () => {
  it("warns that values an object inherits from its own template are not merged", async () => {
    mkdirSync(join(config.projectPath, "AddonA", "Prefabs"), { recursive: true });
    writeFileSync(join(config.projectPath, "AddonA", "Prefabs", "Tpl.et"), 'GenericEntity {\n components {\n  VehicleWheeledSimulation "{AAAA000000000009}" : "{BBBB000000000009}Prefabs/Sim.ct" {\n  }\n }\n}\n');
    const text = (await tool({ action: "effective", path: "Prefabs/Tpl.et" })).content[0].text;
    expect(text).toMatch(/WARNING 1 object\(s\) inherit a template whose values are not merged here: components\/VehicleWheeledSimulation : \{BBBB000000000009\}Prefabs\/Sim\.ct/);
  });

  it("warns on an {ID} whose class changed and keeps every origin through the chain", () => {
    const { eff, props } = byLabel("Prefabs/Guerilla_Pants.et");
    expect(eff.chain).toEqual(["ArmaReforger:Prefabs/Pants_Base.et", "ArmaReforger:Prefabs/Pants_BDU.et", "ModB:Prefabs/Guerilla_Pants.et"]);
    expect(eff.warnings).toEqual([
      "type change: components/{5222CB01D5B9A306} was SCR_UniversalInventoryStorageComponent, is InventoryItemComponent in ModB:Prefabs/Guerilla_Pants.et; properties of the old class may not apply (engine behavior unverified)",
    ]);
    const c = "components/InventoryItemComponent{5222CB01D5B9A306}";
    expect(props[`${c}/Attributes{CCCC000000000001}/ItemVolume`]).toMatchObject({ value: "2000", origin: "ModB:Prefabs/Guerilla_Pants.et" });
    expect(props[`${c}/MaxWeight`].origin).toBe("ArmaReforger:Prefabs/Pants_BDU.et");
    expect(props["components/MeshObject{AAAA000000000001}/Object"].origin).toBe("ArmaReforger:Prefabs/Pants_Base.et");
  });

  it("finds a parent by GUID when its path in the reference is stale", () => {
    const { eff } = byLabel("Prefabs/Moved_Child.et");
    expect(eff.chain).toEqual(["ArmaReforger:Prefabs/Pants_Base.et", "ArmaReforger:Prefabs/Pants_BDU.et", "ModB:Prefabs/Moved_Child.et"]);
    expect(eff.warnings).toEqual([]);
  });

  it("tells overrides (same GUID) from shadows (another GUID)", () => {
    expect(providers(layers, "Prefabs/Character_Base.et").map((p) => [p.layer.id, p.role])).toEqual([
      ["ArmaReforger", "defines"], ["ModB", "overrides"], ["AddonA", "overrides"],
    ]);
    expect(providers(layers, "Prefabs/Pants_Base.et").map((p) => [p.layer.id, p.role, p.guid])).toEqual([
      ["ArmaReforger", "defines", G.pantsBase], ["AddonA", "shadows", G.shadow],
    ]);
    expect(byLabel("Prefabs/Pants_Base.et").props["m_Other"]).toBeDefined();
    expect(flat(resolve(layers, "Prefabs/Pants_Base.et", [], new Set(), G.pantsBase)!.root, new Map()).some((p) => p.label === "m_Other")).toBe(false);
  });

  it("applies overrides in load order, appends `+ {` lists, and stops at upTo", () => {
    const { props } = byLabel("Prefabs/Character_Base.et");
    expect(props["m_Value"]).toMatchObject({ value: "3", origin: "AddonA:Prefabs/Character_Base.et" });
    expect(props["Tags"].value).toBe('["a", "b"]');
    const vanilla = resolve(layers.slice(0, 1), "Prefabs/Character_Base.et")!;
    expect(flat(vanilla.root, vanilla.origins).find((p) => p.label === "m_Value")?.value).toBe("1");
  });

  it("puts the '#' warning in the error when the only file does not parse", () => {
    expect(() => resolve(layers, "Prefabs/Hash.et")).toThrow(/line 2: '#' comment, Workbench drops this prefab's components/);
  });

  it("diffs two effective views with both origins", () => {
    const a = resolve(layers.slice(0, 1), "Prefabs/Character_Base.et")!, b = resolve(layers, "Prefabs/Character_Base.et")!;
    expect(diffFlat(flat(a.root, a.origins), flat(b.root, b.origins))).toEqual([
      "~ m_Value: 1  <- ArmaReforger:Prefabs/Character_Base.et  ->  3  <- AddonA:Prefabs/Character_Base.et",
      '~ Tags: ["a"]  <- ArmaReforger:Prefabs/Character_Base.et  ->  ["a", "b"]  <- ModB:Prefabs/Character_Base.et',
    ]);
    const c = resolve(layers, "Prefabs/Pants_BDU.et")!, d = resolve(layers, "Prefabs/Guerilla_Pants.et")!;
    expect(diffFlat(flat(c.root, c.origins), flat(d.root, d.origins))).toContain(
      "+ components/InventoryItemComponent{5222CB01D5B9A306}/Attributes{CCCC000000000001}/ItemVolume = 2000  <- ModB:Prefabs/Guerilla_Pants.et");
  });

  it("tool: stack, providers, diff, paging, bare GUID and errors", async () => {
    const stack = await tool({ action: "stack" });
    expect(stack.content[0].text).toMatch(/0 ArmaReforger .*vanilla[\s\S]*3 AddonA[\s\S]*MISSING dependency DDDDDDDDDDDDDDDD/);
    const prov = await tool({ action: "providers", path: `{${G.character}}` });
    expect(prov.content[0].text).toContain("ModB (workshop: ModB_BBBBBBBBBBBBBBBB)  overrides (same GUID)");
    const diff = await tool({ action: "diff", path: "Prefabs/Character_Base.et", upTo: "ArmaReforger", againstStack: "AddonA" });
    expect(diff.content[0].text).toContain("~ m_Value: 1");
    const page = await tool({ action: "effective", path: "Prefabs/Guerilla_Pants.et", limit: 2 });
    expect(page.content[0].text).toMatch(/-- lines 1-2 of \d+; continue with offset=2$/);
    expect((await tool({ action: "effective", path: "Prefabs/Guerilla_Pants.et", filter: "itemvolume" })).content[0].text).not.toContain("MaxWeight");
    const near = `\nNearest:\n  ModB {${G.guerilla}}Prefabs/Guerilla_Pants.et`;
    for (const action of ["providers", "effective"]) {
      const miss = await tool({ action, path: "Prefabs/Pants/Guerilla_Pantz.et" });
      expect([miss.isError, miss.content[0].text]).toEqual([true, `resource_resolve: Prefabs/Pants/Guerilla_Pantz.et is in none of 4 layers; try asset_search${near}`]);
    }
    const diffMiss = await tool({ action: "diff", path: "Prefabs/Character_Base.et", against: "Prefabs/Pants/Guerilla_Pantz.et" });
    expect(diffMiss.content[0].text).toBe(`resource_resolve: Prefabs/Pants/Guerilla_Pantz.et is in none of the layers; try asset_search${near}`);
    const guessed = await tool({ action: "effective", path: "Character_Base.et" });
    expect(guessed.content[0].text.split("\n").slice(0, 2)).toEqual([
      '"Character_Base.et" not found; serving Prefabs/Character_Base.et (the only file of that name)',
      "Prefabs/Character_Base.et  [GenericEntity]",
    ]);
    const cased = await tool({ action: "providers", path: "prefabs/CHARACTER_base.et" });
    expect(cased.content[0].text.split("\n")[0]).toBe('"prefabs/CHARACTER_base.et" not found; serving Prefabs/Character_Base.et (the same path in another case)');
    for (const path of ["Pants_Base.et", "Prefabs/Pants_Base.et", `{${G.shadow}}`]) {
      const won = (await tool({ action: "effective", path })).content[0].text;
      expect(won, path).toContain("m_Other = 1");
      expect(won, path).toContain(`WARNING ArmaReforger (vanilla) ships another resource at this path (GUID {${G.pantsBase}}); it is not merged into this view, which shows {${G.shadow}}`);
    }
    const byGuid = (await tool({ action: "effective", path: `{${G.pantsBase}}Prefabs/Pants_Base.et` })).content[0].text;
    expect(byGuid).toContain("base.xob");
    expect(byGuid).not.toContain("m_Other");
    expect((await tool({ action: "effective", path: "Prefabs/Pants_BDU.et" })).content[0].text).toContain("base.xob");
    for (const bad of [{ action: "effective" }, { action: "stack", stack: "Nope" }, { action: "effective", path: "Prefabs/None.et" }, { action: "effective", path: "x", upTo: "Zzz" }]) {
      expect((await tool(bad)).isError).toBe(true);
    }
  });
});

describe("pathIn", () => {
  it("recovers only when asked: a live Workbench request keeps the path as given", () => {
    const notes: string[] = [];
    expect(pathIn(layers, "Guerilla_Pants.et", notes)).toBe("Guerilla_Pants.et");
    expect(notes).toEqual([]);
    expect(pathIn(layers, "Guerilla_Pants.et", notes, config)).toBe("Prefabs/Guerilla_Pants.et");
    expect(notes).toHaveLength(1);
  });
});

describe("resource_resolve with a stale resourceDatabase.rdb", () => {
  const staleRoot = makeFakeStack();
  addStaleAddon(staleRoot.root, staleRoot.config);
  afterAll(() => rmSync(staleRoot.root, { recursive: true, force: true }));
  let run!: Handler;
  registerResourceResolve({ registerTool: (_n: string, _d: unknown, h: Handler) => { run = h; } } as unknown as McpServer, { ...staleRoot.config, defaultMod: "AddonS" });
  const note = (guid: string, path: string) =>
    `AddonS: resourceDatabase.rdb does not list {${guid}}${path} yet; answered from its .meta file (the database is stale until Workbench rebuilds it)`;

  it("resolves a GUID only a new .meta has, for providers and effective, with the stale note once", async () => {
    const prov = (await run({ action: "providers", path: `{${S.fresh}}` })).content[0].text;
    expect(prov.startsWith(`${note(S.fresh, "Prefabs/Fresh.et")}\nPrefabs/Fresh.et  GUID {${S.fresh}}\n  1 AddonS (loose)  defines`)).toBe(true);
    expect(prov.split(note(S.fresh, "Prefabs/Fresh.et")).length).toBe(2);
    const eff = (await run({ action: "effective", path: `{${S.fresh}}` })).content[0].text;
    expect(eff.startsWith(`${note(S.fresh, "Prefabs/Fresh.et")}\nPrefabs/Fresh.et  [GenericEntity]`)).toBe(true);
    expect(eff).toContain("m_Fresh = 1   <- AddonS:Prefabs/Fresh.et");
  });

  it("says which path it used before the stale note", async () => {
    const eff = (await run({ action: "effective", path: `{${S.fresh}}Prefabs/Old.et` })).content[0].text;
    expect(eff.split("\n").slice(0, 2)).toEqual([`"{${S.fresh}}Prefabs/Old.et" not found; serving Prefabs/Fresh.et (the file of that GUID)`, note(S.fresh, "Prefabs/Fresh.et")]);
    const diff = (await run({ action: "diff", path: `{${S.fresh}}`, against: "Other/Pants_BDU.et" })).content[0].text;
    expect(diff.split("\n").slice(0, 2)).toEqual(['"Other/Pants_BDU.et" not found; serving Prefabs/Pants_BDU.et (the only file of that name)', note(S.fresh, "Prefabs/Fresh.et")]);
  });

  it("finds a parent whose GUID only a .meta has, with the note as a warning", async () => {
    const eff = (await run({ action: "effective", path: "Prefabs/Child.et" })).content[0].text;
    expect(eff).toContain("chain: [0] ArmaReforger:Prefabs/Pants_Base.et  [1] AddonS:Prefabs/Fresh.et  [2] AddonS:Prefabs/Child.et");
    expect(eff).toContain(`WARNING ${note(S.fresh, "Prefabs/Fresh.et")}`);
  });

  it("adds no note when the rdb agrees, and keeps the not-found reply for a GUID in no rdb and no .meta", async () => {
    const listed = (await run({ action: "providers", path: `{${S.listed}}` })).content[0].text;
    expect(listed).not.toContain("resourceDatabase.rdb");
    expect(listed.startsWith(`Prefabs/Listed.et  GUID {${S.listed}}`)).toBe(true);
    const none = await run({ action: "providers", path: "{5A000000000000FF}" });
    expect([none.isError, none.content[0].text]).toEqual([true, "resource_resolve: GUID {5A000000000000FF} is in no resourceDatabase.rdb of this stack"]);
    const out = await run({ action: "providers", path: `{${S.outside}}` });
    expect(out.content[0].text).toBe(`resource_resolve: GUID {${S.outside}} is in no resourceDatabase.rdb of this stack`);
  });
});

const memDir = join(root, "mem");
mkdirSync(memDir, { recursive: true });
const mem = (id: string, files: Record<string, [string, string]>): Layer => ({
  index: 0, id, guid: "", title: id, kind: "workshop", root: memDir,
  exists: (p) => p in files, read: (p) => (p in files ? Buffer.from(files[p][1]) : null), guidOf: (p) => files[p]?.[0],
  spelling: (p) => (p in files ? p : undefined), list: () => Object.keys(files),
});
const busA = mem("A", { "Prefabs/Bus.et": ["5555555555555555", "GenericEntity {\n m_A 1\n}\n"] });
const busB = mem("B", { "Prefabs/Bus.et": ["6666666666666666", 'GenericEntity : "{5555555555555555}Prefabs/Bus.et" {\n m_B 1\n}\n'] });

describe("resource_resolve with copies of one path under other GUIDs", () => {
  it("shows the last loaded copy for a GUID no copy carries, and says which copies it left out", () => {
    const warnings: string[] = [];
    const eff = resolve([busA, busB], "Prefabs/Bus.et", warnings, new Set(), "8888888888888888")!;
    expect(eff.chain.at(-1)).toBe("B:Prefabs/Bus.et");
    expect(warnings.some((w) => w.includes("{8888888888888888}") && w.includes("{6666666666666666}"))).toBe(true);
  });

  it("does not merge copies without a GUID, and knows an override of a shadowing copy", () => {
    const a = mem("A", { "Prefabs/Taxi.et": [undefined as unknown as string, "GenericEntity {\n m_A 1\n}\n"] });
    const b = mem("B", { "Prefabs/Taxi.et": [undefined as unknown as string, "GenericEntity {\n m_B 2\n}\n"] });
    const eff = resolve([a, b], "Prefabs/Taxi.et")!;
    expect(flat(eff.root, eff.origins).map((p) => p.label)).toEqual(["m_B"]);
    expect(eff.warnings.join()).toContain("A (workshop");
    const c = mem("C", { "Prefabs/Bus.et": ["6666666666666666", "GenericEntity {\n}\n"] });
    expect(providers([busA, busB, c], "Prefabs/Bus.et").map((p) => p.role)).toEqual(["defines", "shadows", "overrides"]);
  });

  it("heads the providers list with the winner's GUID, and says when no copy has the GUID asked for", async () => {
    const t = (await tool({ action: "providers", path: "{FFFFFFFFFFFFFFFF}Prefabs/Pants_Base.et" })).content[0].text;
    expect(t).toContain(`Prefabs/Pants_Base.et  GUID {${G.shadow}}`);
    expect(t).toContain("no copy of Prefabs/Pants_Base.et carries GUID {FFFFFFFFFFFFFFFF}");
  });

  it("heads the providers list with the GUID asked for", async () => {
    const t = (await tool({ action: "providers", path: `{${G.shadow}}` })).content[0].text;
    expect(t.split("\n")).toContain(`Prefabs/Pants_Base.et  GUID {${G.shadow}}`);
  });

  it("takes the path given when an addon ships its GUID twice, and refuses the bare GUID", async () => {
    const dir = join(root, "twice");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), 'GameProject {\n ID "Twice"\n GUID "BBBB0000000000AB"\n}\n');
    writeFileSync(join(dir, "data.pak"), buildTestPak(["UK", "US"].map((n) => ({ path: `Prefabs/${n}/Mast.et`, content: `GenericEntity {\n m_${n} 1\n}\n`, compress: false }))));
    writeFileSync(join(dir, "resourceDatabase.rdb"), buildRdb({ "Prefabs/UK/Mast.et": "EEEE00000000000E", "Prefabs/US/Mast.et": "EEEE00000000000E" }));
    const us = (await tool({ action: "effective", stack: dir, path: "{EEEE00000000000E}Prefabs/US/Mast.et" })).content[0].text;
    expect(us.split("\n")[0]).toBe("Prefabs/US/Mast.et  [GenericEntity]");
    expect(us).toContain("m_US = 1");
    const bare = await tool({ action: "effective", stack: dir, path: "{EEEE00000000000E}" });
    expect([bare.isError, bare.content[0].text]).toEqual([true, expect.stringContaining("pass one of those paths")]);
  });

  it("follows a {GUID}path whose GUID moved to another path", async () => {
    const moved = (await tool({ action: "effective", path: `{${G.pantsBdu}}Prefabs/Old/Pants_BDU.et` })).content[0].text;
    expect(moved.split("\n").slice(0, 2)).toEqual([
      `"{${G.pantsBdu}}Prefabs/Old/Pants_BDU.et" not found; serving Prefabs/Pants_BDU.et (the file of that GUID)`, "Prefabs/Pants_BDU.et  [GenericEntity]"]);
  });

  it("follows a same-path parent with another GUID instead of calling it a cycle", () => {
    const eff = resolve([busA, busB], "Prefabs/Bus.et")!;
    expect(eff.chain).toEqual(["A:Prefabs/Bus.et", "B:Prefabs/Bus.et"]);
    expect(flat(eff.root, eff.origins).map((p) => p.label)).toEqual(["m_A", "m_B"]);
  });

  it("names the shadowed copies in a diff too", async () => {
    const diff = (await tool({ action: "diff", path: "Pants_Base.et", against: "Prefabs/Character_Base.et" })).content[0].text;
    expect(diff).toContain(`WARNING ArmaReforger (vanilla) ships another resource at this path (GUID {${G.pantsBase}})`);
  });

  it("diffs the path it recovered, not another file of that name the other stack adds", async () => {
    const both = makeFakeStack();
    const addonA = buildStack(both.config, "AddonA").layers.at(-1)!.root;
    writeFileSync(join(addonA, "Character_Base.et"), "GenericEntity {\n m_Unrelated 42\n}\n");
    let h!: Handler;
    registerResourceResolve({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, { ...both.config, defaultMod: "AddonA" });
    const t = (await h({ action: "diff", path: "Character_Base.et", upTo: "ArmaReforger" })).content[0].text;
    expect(t).toContain("diff Prefabs/Character_Base.et (ArmaReforger) -> Prefabs/Character_Base.et (AddonA)");
    expect(t).not.toContain("m_Unrelated");
    rmSync(both.root, { recursive: true, force: true });
  });

  it("refuses a path a pak holds in two spellings, recovered or typed", () => {
    const dir = mkdtempSync(join(tmpdir(), "emcp-rr-twin-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "data.pak"), buildTestPak([
      { path: "Prefabs/Cab.et", content: "GenericEntity {\n m_U 1\n}\n", compress: false },
      { path: "Prefabs/cab.et", content: "GenericEntity {\n m_L 1\n}\n", compress: false },
      { path: "Prefabs/Kid.et", content: 'GenericEntity : "Prefabs/CAB.et" {\n m_K 1\n}\n', compress: false },
    ]));
    const twin = makeLayer({ id: "T", guid: "", title: "T", source: "workshop", dir }, 0);
    for (const path of ["Other/cab.et", "prefabs/CAB.et", "Prefabs/Cab.et"]) {
      expect(() => pathIn([twin], path, [], config), path).toThrow(/differ only in case/);
    }
    expect(() => resolve([twin], "Prefabs/Kid.et")).toThrow(/differ only in case/);
    rmSync(dir, { recursive: true, force: true });
  });
});

const GAME = "C:/Program Files (x86)/Steam/steamapps/common/Arma Reforger";
describe.skipIf(!existsSync(`${GAME}/addons/data/data.pak`))("installed game", () => {
  it("resolves Vehicle_Base.et in the vanilla stack", () => {
    const vanilla = buildStack({ gamePath: GAME, projectPath: "", workshopPath: "" } as Config, "vanilla").layers;
    expect(vanilla.map((l) => l.id)).toEqual(["core", "ArmaReforger"]);
    const eff = resolve(vanilla, "Prefabs/Vehicles/Core/Vehicle_Base.et")!;
    expect(eff.chain.at(-1)).toBe("ArmaReforger:Prefabs/Vehicles/Core/Vehicle_Base.et");
    expect(flat(eff.root, eff.origins).length).toBeGreaterThan(50);
  });

  it("diffs a GUID against a stack where it lives at another path", async () => {
    let h!: Handler;
    registerResourceResolve({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer,
      { gamePath: GAME, projectPath: "", workshopPath: "", dataDir: loadConfig().dataDir } as Config);
    const r = await h({ action: "diff", stack: "vanilla", path: "{3A5B3356978039E8}", againstUpTo: "core" });
    expect(r.isError).toBeUndefined();
    expect((await h({ action: "providers", stack: "vanilla", path: "SCR_AIAction" })).isError).toBe(true);
    expect((await h({ action: "providers", stack: "vanilla", path: "System" })).content[0].text).toMatch(/serving scripts\/Core\/generated\/System\/System\.c/i);
    const moved = (await h({ action: "effective", stack: "vanilla", path: "{E604D15366D985DF}configs/ResourceTypes/HEADLESS/TextureUI.conf" })).content[0].text;
    expect(moved).toContain("ConversionQuality = 0.05");
    const script = await h({ action: "effective", stack: "vanilla", path: "SCR_ChimeraCharacter" });
    expect(script.isError).toBeUndefined();
    expect(script.content[0].text).toContain("a script has no merged properties; game_read shows its text");
    expect((await h({ action: "providers", stack: "vanilla", path: "GraphNode" })).isError).toBe(true);
    expect((await h({ action: "providers", stack: "vanilla", path: "{0000000000000000}SCR_AIAction" })).isError).toBe(true);
    expect((await h({ action: "providers", stack: "vanilla", path: "{0000000000000000}SCR_AIActionBase" })).content[0].text).toMatch(/serving scripts\/Game\/AI\/Behavior\/SCR_AIAction\.c/i);
    const scripts = await h({ action: "diff", stack: "vanilla", path: "System", against: "Particles" });
    expect([scripts.isError, scripts.content[0].text]).toEqual([true, expect.stringContaining("a script has no merged properties to diff; game_read shows its text")]);
    const dlc = await h({ action: "providers", stack: "rally", path: "{D67ACFCE830D349D}" });
    if (!dlc.isError) expect(dlc.content[0].text).toMatch(/ArmaReforger \(vanilla\)  defines \{D67ACFCE830D349C\}/);
  });
});
