import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig, type Config } from "../../src/config.js";
import { registerPrefab } from "../../src/tools/prefab.js";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { invalidateAssetCache } from "../../src/tools/asset-search.js";
import { buildTestPak, buildRdb } from "../pak/test-pak.js";

const BASE = "AAAA00000000000A", CAR = "AAAA00000000000B", ICON = "AAAA00000000000C";
const root = mkdtempSync(join(tmpdir(), "emcp-pi-"));
const data = join(root, "game", "addons", "data");
mkdirSync(data, { recursive: true });
writeFileSync(join(data, "data.pak"), buildTestPak([
  { path: "Prefabs/Vehicles/Core/Car_Base.et", content: "Vehicle {\n}\n", compress: false },
  { path: "Prefabs/Vehicles/Wheeled/Car_Thing.et", content: `Vehicle : "{${BASE}}Prefabs/Vehicles/Core/Car_Base.et" {\n}\n`, compress: false },
  { path: "Prefabs/CabKid.et", content: 'Vehicle : "Prefabs/CAB.et" {\n}\n', compress: false },
  { path: "UI/Icon.edds", content: "pixels", compress: false },
  { path: "Prefabs/Cab.et", content: "Vehicle {\n m_Upper 1\n}\n", compress: false },
  { path: "Prefabs/cab.et", content: "Vehicle {\n m_Lower 1\n}\n", compress: false },
]));
writeFileSync(join(data, "resourceDatabase.rdb"), buildRdb({ "Prefabs/Vehicles/Core/Car_Base.et": BASE, "Prefabs/Vehicles/Wheeled/Car_Thing.et": CAR, "UI/Icon.edds": ICON }));
PakVirtualFS.invalidate();
invalidateAssetCache();
afterAll(() => {
  PakVirtualFS.invalidate();
  invalidateAssetCache();
  rmSync(root, { recursive: true, force: true });
});

type Result = { content: { text: string }[]; isError?: boolean };
let inspect!: (a: Record<string, unknown>) => Promise<Result>;
registerPrefab({ registerTool: (_n: string, _d: unknown, h: typeof inspect) => { inspect = (a) => h({ action: "inspect", ...a }); } } as unknown as McpServer,
  { gamePath: join(root, "game"), protectedAddons: [] } as unknown as Config);

describe("prefab inspect path recovery", () => {
  it("inspects the one prefab a guessed path or a bare {GUID} meant, and says which path it used", async () => {
    for (const [path, why] of [["Prefabs/Car_Thing.et", "the only file of that name"], [`{${CAR}}`, "the file of that GUID"]]) {
      const r = await inspect({ path });
      expect(r.isError, path).toBeUndefined();
      expect(r.content[0].text.split("\n")[0]).toBe(`"${path}" not found; serving Prefabs/Vehicles/Wheeled/Car_Thing.et (${why})`);
      expect(r.content[0].text).toContain("Prefabs/Vehicles/Core/Car_Base.et");
    }
  });

  it("names the path a case-only miss was read as", async () => {
    const r = await inspect({ path: "prefabs/vehicles/wheeled/CAR_THING.et" });
    expect(r.content[0].text.split("\n")[0]).toBe('"prefabs/vehicles/wheeled/CAR_THING.et" not found; serving Prefabs/Vehicles/Wheeled/Car_Thing.et (the same path in another case)');
  });

  it("searches the project's addons too: two files of one name is ambiguous, a project GUID resolves", async () => {
    const proj = join(root, "projects", "MyAddon");
    mkdirSync(join(proj, "Prefabs", "Civ"), { recursive: true });
    mkdirSync(join(proj, "Prefabs", "Own"), { recursive: true });
    writeFileSync(join(proj, "addon.gproj"), 'GameProject {\n ID "MyAddon"\n GUID "BBBB00000000000B"\n}\n');
    writeFileSync(join(proj, "Prefabs", "Civ", "Car_Thing.et"), "Vehicle {\n}\n");
    writeFileSync(join(proj, "Prefabs", "Own", "Mine.et"), `Vehicle : "{${BASE}}Prefabs/Vehicles/Core/Car_Base.et" {\n}\n`);
    writeFileSync(join(proj, "Prefabs", "Own", "Mine.et.meta"), 'MetaFileClass {\n Name "{CCCC00000000000C}Prefabs/Own/Mine.et"\n}\n');
    for (const projectPath of [proj, join(root, "projects")]) {
      const two = await inspect({ path: "Prefabs/Car_Thing.et", projectPath });
      expect(two.isError, projectPath).toBe(true);
      expect(two.content[0].text).toContain("Nearest:\n");
      expect(two.content[0].text).toContain("MyAddon Prefabs/Civ/Car_Thing.et");
      const own = await inspect({ path: "{CCCC00000000000C}", projectPath });
      expect(own.isError, projectPath).toBeUndefined();
      expect(own.content[0].text.split("\n")[0]).toBe('"{CCCC00000000000C}" not found; serving Prefabs/Own/Mine.et (the file of that GUID)');
    }
  });

  it("refuses a recovered prefab two project folders ship, as their load order is unknown here, and takes an addon root's paths as given", async () => {
    const projects = join(root, "projects2");
    for (const [name, value] of [["A", 1], ["B", 2]] as const) {
      mkdirSync(join(projects, name, "Prefabs"), { recursive: true });
      writeFileSync(join(projects, name, "addon.gproj"), `GameProject {\n ID "${name}"\n}\n`);
      writeFileSync(join(projects, name, "Prefabs", "Bus.et"), `Vehicle {\n m_Which ${value}\n}\n`);
    }
    const r = await inspect({ path: "Bus.et", projectPath: projects, include_raw: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Prefabs/Bus.et is in more than one project (B, A)");
    const cased = await inspect({ path: "prefabs/BUS.et", projectPath: projects });
    expect(cased.isError).toBe(true);
    expect(cased.content[0].text).toContain("Prefabs/Bus.et is in more than one project (B, A)");
    const inAddon = await inspect({ path: "Bus.et", projectPath: join(projects, "A"), include_raw: true });
    expect(inAddon.content[0].text.split("\n")[0]).toBe('"Bus.et" not found; serving Prefabs/Bus.et (the only file of that name)');
    expect(inAddon.content[0].text).toContain("m_Which 1");
  });

  it("reads a recovered vanilla prefab from the game, not a project file at its path, and finds the parent in a sibling project", async () => {
    const projects = join(root, "projects3");
    mkdirSync(join(projects, "vanilla", "Prefabs", "Vehicles", "Core"), { recursive: true });
    writeFileSync(join(projects, "vanilla", "addon.gproj"), 'GameProject {\n ID "vanilla"\n}\n');
    writeFileSync(join(projects, "vanilla", "Prefabs", "Vehicles", "Core", "Car_Base.et"), "Vehicle {\n m_Proj 1\n}\n");
    writeFileSync(join(projects, "vanilla", "Prefabs", "Vehicles", "Core", "Car_Base.et.meta"), 'MetaFileClass {\n Name "{DDDD00000000000D}Prefabs/Vehicles/Core/Car_Base.et"\n}\n');
    mkdirSync(join(projects, "Q", "Prefabs", "Kid"), { recursive: true });
    writeFileSync(join(projects, "Q", "addon.gproj"), 'GameProject {\n ID "Q"\n}\n');
    writeFileSync(join(projects, "Q", "Prefabs", "Kid", "Child.et"), 'Vehicle : "Prefabs/Parent.et" {\n m_Kid 1\n}\n');
    writeFileSync(join(projects, "vanilla", "Prefabs", "Parent.et"), "Vehicle {\n m_Parent 1\n}\n");
    const vanilla = await inspect({ path: `{${BASE}}`, projectPath: projects, include_raw: true });
    expect(vanilla.content[0].text.split("\n")[0]).toBe(`"{${BASE}}" not found; serving Prefabs/Vehicles/Core/Car_Base.et (the file of that GUID)`);
    expect(vanilla.content[0].text).not.toContain("m_Proj");
    const named = await inspect({ path: `{${BASE}}Prefabs/Vehicles/Core/Car_Base.et`, projectPath: projects, include_raw: true });
    expect(named.content[0].text).not.toContain("m_Proj");
    const moved = join(root, "projects5", "Mover");
    mkdirSync(join(moved, "Prefabs"), { recursive: true });
    writeFileSync(join(moved, "addon.gproj"), 'GameProject {\n ID "Mover"\n}\n');
    writeFileSync(join(moved, "Prefabs", "New.et"), "Vehicle {\n m_Moved 1\n}\n");
    writeFileSync(join(moved, "Prefabs", "New.et.meta"), `MetaFileClass {\n Name "{${BASE}}Prefabs/New.et"\n}\n`);
    expect((await inspect({ path: `{${BASE}}`, projectPath: moved, include_raw: true })).content[0].text).toContain("m_Moved 1");
    const child = await inspect({ path: "Child.et", projectPath: projects, include_raw: true });
    expect(child.content[0].text.split("\n")[0]).toBe('"Child.et" not found; serving Prefabs/Kid/Child.et (the only file of that name)');
    expect(child.content[0].text).toContain("m_Parent 1");
    expect(child.content[0].text).toContain("m_Kid 1");
  });

  it("reads a packed addon's own copy by path, file name and GUID, and its parent", async () => {
    const addon = join(root, "packed", "Packed");
    mkdirSync(addon, { recursive: true });
    writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n ID "Packed"\n GUID "BBBB0000000000AA"\n}\n');
    writeFileSync(join(addon, "data.pak"), buildTestPak([
      { path: "Prefabs/Vehicles/Core/Car_Base.et", content: "Vehicle {\n m_Packed 1\n}\n", compress: false },
      { path: "Prefabs/Own/Kid.et", content: 'Vehicle : "Prefabs/Own/Dad.et" {\n}\n', compress: false },
      { path: "Prefabs/Own/Dad.et", content: "Vehicle {\n m_Dad 1\n}\n", compress: false },
    ]));
    writeFileSync(join(addon, "resourceDatabase.rdb"), buildRdb({ "Prefabs/Vehicles/Core/Car_Base.et": BASE }));
    for (const path of ["Car_Base.et", `{${BASE}}`, "Prefabs/Vehicles/Core/Car_Base.et", `{${BASE}}Prefabs/Vehicles/Core/Car_Base.et`]) {
      expect((await inspect({ path, projectPath: addon, include_raw: true })).content[0].text, path).toContain("m_Packed 1");
    }
    expect((await inspect({ path: "Kid.et", projectPath: addon, include_raw: true })).content[0].text).toContain("m_Dad 1");
    let h!: (a: Record<string, unknown>) => Promise<Result>;
    registerPrefab({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = (a) => f({ action: "inspect", ...a }); } } as unknown as McpServer,
      { gamePath: join(root, "game"), projectPath: addon, protectedAddons: [] } as unknown as Config);
    expect((await h({ path: "Prefabs/Vehicles/Core/Car_Base.et", include_raw: true })).content[0].text).toContain("m_Packed 1");
  });

  it("takes the path given when a packed addon ships its GUID twice, refuses the bare GUID, and refuses case twins", async () => {
    const addon = join(root, "packed", "Twice");
    mkdirSync(addon, { recursive: true });
    writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n ID "Twice"\n GUID "BBBB0000000000AB"\n}\n');
    writeFileSync(join(addon, "data.pak"), buildTestPak([
      { path: "Prefabs/UK/Mast.et", content: "Vehicle {\n m_UK 1\n}\n", compress: false },
      { path: "Prefabs/US/Mast.et", content: "Vehicle {\n m_US 1\n}\n", compress: false },
      { path: "Prefabs/Van.et", content: "Vehicle {\n}\n", compress: false },
      { path: "Prefabs/van.et", content: "Vehicle {\n}\n", compress: false },
    ]));
    writeFileSync(join(addon, "resourceDatabase.rdb"), buildRdb({ "Prefabs/UK/Mast.et": "EEEE00000000000E", "Prefabs/US/Mast.et": "EEEE00000000000E" }));
    const us = (await inspect({ path: "{EEEE00000000000E}Prefabs/US/Mast.et", projectPath: addon, include_raw: true })).content[0].text;
    expect(us).toContain("m_US 1");
    expect(us).not.toContain("not found");
    const bare = await inspect({ path: "{EEEE00000000000E}", projectPath: addon });
    expect([bare.isError, bare.content[0].text]).toEqual([true, "Error: GUID {EEEE00000000000E} is the GUID of Prefabs/UK/Mast.et and Prefabs/US/Mast.et; pass one of those paths"]);
    for (const path of ["Prefabs/van.et", "Van.et"]) {
      const twin = await inspect({ path, projectPath: addon });
      expect([twin.isError, twin.content[0].text], path).toEqual([true, expect.stringContaining("differ only in case")]);
    }
  });

  it.skipIf(process.platform !== "win32")("names the base game copy a recovered project prefab shadows", async () => {
    const proj = join(root, "projects4", "Other");
    mkdirSync(join(proj, "Prefabs", "Vehicles", "Wheeled"), { recursive: true });
    writeFileSync(join(proj, "addon.gproj"), 'GameProject {\n ID "Other"\n}\n');
    writeFileSync(join(proj, "Prefabs", "Vehicles", "Wheeled", "Car_Thing.et"), "Vehicle {\n m_Mine 1\n}\n");
    const r = await inspect({ path: "Car_Thing.et", projectPath: proj, include_raw: true });
    expect(r.content[0].text.split("\n")[0]).toBe('"Car_Thing.et" not found; serving Prefabs/Vehicles/Wheeled/Car_Thing.et (the only file of that name); Other loads last and wins, shadowing the copy in vanilla');
    expect(r.content[0].text).toContain("m_Mine 1");
    const cased = await inspect({ path: "prefabs/vehicles/wheeled/CAR_THING.et", projectPath: proj });
    expect(cased.content[0].text.split("\n")[0]).toBe('"prefabs/vehicles/wheeled/CAR_THING.et" not found; serving Prefabs/Vehicles/Wheeled/Car_Thing.et (the same path in another case); Other loads last and wins, shadowing the copy in vanilla');
    const direct = await inspect({ path: "Prefabs/Vehicles/Wheeled/Car_Thing.et", projectPath: proj });
    expect(direct.content[0].text.split("\n")[0]).toBe("Also in vanilla: Other loads after them, so this copy wins and theirs are shadowed");
  });

  it("refuses a GUID that names a resource of another type", async () => {
    for (const path of [`{${ICON}}`, `{${ICON}}UI/Icon.edds`]) {
      const r = await inspect({ path });
      expect([r.isError, r.content[0].text]).toEqual([true, `Could not read prefab: ${path}\nUI/Icon.edds is not a prefab (.et)`]);
    }
  });

  it("refuses a pak prefab held in two spellings, typed or recovered", async () => {
    for (const path of ["Other/cab.et", "prefabs/CAB.et", "Prefabs/Cab.et", "Prefabs/CabKid.et"]) {
      const r = await inspect({ path });
      expect(r.isError, path).toBe(true);
      expect(r.content[0].text, path).toMatch(/differ only in case/);
    }
  });

  it("recovers in the extracted game files", async () => {
    const extracted = join(root, "extracted");
    mkdirSync(join(extracted, "Prefabs", "Cars"), { recursive: true });
    writeFileSync(join(extracted, "Prefabs", "Cars", "Taxi.et"), "Vehicle {\n}\n");
    let h!: (a: Record<string, unknown>) => Promise<Result>;
    registerPrefab({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = (a) => f({ action: "inspect", ...a }); } } as unknown as McpServer,
      { gamePath: join(root, "no-game"), extractedPath: extracted, protectedAddons: [] } as unknown as Config);
    const r = await h({ path: "Taxi.et" });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text.split("\n")[0]).toBe('"Taxi.et" not found; serving Prefabs/Cars/Taxi.et (the only file of that name)');
    expect((await h({ path: "Tazi.et" })).content[0].text).toContain("Nearest:\n  extracted Prefabs/Cars/Taxi.et");
    expect((await h({ path: "prefabs/cars/TAXI.et" })).content[0].text.split("\n")[0]).toBe('"prefabs/cars/TAXI.et" not found; serving Prefabs/Cars/Taxi.et (the same path in another case)');
  });

  it("recovers in the project without a base game", async () => {
    const proj = join(root, "nogame", "C");
    mkdirSync(join(proj, "Prefabs", "Own"), { recursive: true });
    writeFileSync(join(proj, "addon.gproj"), 'GameProject {\n ID "C"\n}\n');
    writeFileSync(join(proj, "Prefabs", "Own", "Solo.et"), "Vehicle {\n}\n");
    let h!: (a: Record<string, unknown>) => Promise<Result>;
    registerPrefab({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = (a) => f({ action: "inspect", ...a }); } } as unknown as McpServer,
      { gamePath: join(root, "no-game"), protectedAddons: [] } as unknown as Config);
    const r = await h({ path: "Solo.et", projectPath: proj });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text.split("\n")[0]).toBe('"Solo.et" not found; serving Prefabs/Own/Solo.et (the only file of that name)');
    expect((await h({ path: "Sola.et", projectPath: proj })).content[0].text).toContain("Nearest:\n  C Prefabs/Own/Solo.et");
  });

  it("lists the nearest prefabs when none is sure", async () => {
    const r = await inspect({ path: "Prefabs/Car_Thang.et" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`Nearest:\n  vanilla {${CAR}}Prefabs/Vehicles/Wheeled/Car_Thing.et`);
  });
});

it("inspects the base game copy a GUID names, not the copy that wins its path", async () => {
  const two = join(root, "two");
  for (const [dir, id, guid, deps, value, res] of [
    ["core", "core", "5614BBCCBB55ED1C", "", 8, "8888888888888888"],
    ["data", "ArmaReforger", "58D0FB3206B6F859", '"5614BBCCBB55ED1C"', 9, "9999999999999999"],
  ] as const) {
    const at = join(two, "addons", dir);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "addon.gproj"), `GameProject {\n ID "${id}"\n GUID "${guid}"\n Dependencies {\n  ${deps}\n }\n}\n`);
    writeFileSync(join(at, "data.pak"), buildTestPak([{ path: "Prefabs/Dup.et", content: `GenericEntity {\n m_Value ${value}\n}\n`, compress: false }]));
    writeFileSync(join(at, "resourceDatabase.rdb"), buildRdb({ "Prefabs/Dup.et": res }));
  }
  let h!: (a: Record<string, unknown>) => Promise<Result>;
  registerPrefab({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = (a) => f({ action: "inspect", ...a }); } } as unknown as McpServer,
    { gamePath: two, protectedAddons: [] } as unknown as Config);
  const extracted = join(root, "two-extracted");
  mkdirSync(join(extracted, "Prefabs"), { recursive: true });
  writeFileSync(join(extracted, "Prefabs", "Dup.et"), "GenericEntity {\n m_Value 7\n}\n");
  let x!: typeof h;
  registerPrefab({ registerTool: (_n: string, _d: unknown, f: typeof h) => { x = (a) => f({ action: "inspect", ...a }); } } as unknown as McpServer,
    { gamePath: two, extractedPath: extracted, protectedAddons: [] } as unknown as Config);
  expect((await x({ path: "{9999999999999999}Prefabs/Dup.et", include_raw: true })).content[0].text).toContain("m_Value 9");
  mkdirSync(join(extracted, "Data006", "Prefabs"), { recursive: true });
  renameSync(join(extracted, "Prefabs", "Dup.et"), join(extracted, "Data006", "Prefabs", "Dup.et"));
  expect((await x({ path: "{9999999999999999}Prefabs/Dup.et", include_raw: true })).content[0].text).toContain("m_Value 9");
  expect((await x({ path: "Prefabs/Dup.et", include_raw: true })).content[0].text).toContain("m_Value 7");
  const named = (await x({ path: "Dup.et", include_raw: true })).content[0].text;
  expect(named.split("\n")[0]).toBe('"Dup.et" not found; serving Prefabs/Dup.et (the only file of that name)');
  expect(named).toContain("m_Value 7");
  renameSync(join(extracted, "Data006"), join(extracted, "data006"));
  expect((await x({ path: "Dup.et", include_raw: true })).content[0].text).toContain("m_Value 7");
  for (const path of ["{8888888888888888}", "{8888888888888888}Prefabs/Dup.et"]) expect((await h({ path, include_raw: true })).content[0].text, path).toContain("m_Value 8");
});

const game = loadConfig();
describe.skipIf(!existsSync(join(game.gamePath, "addons", "rally")))("prefab inspect in the installed game", () => {
  it("names the DLC that ships its own copy", async () => {
    let h!: (a: Record<string, unknown>) => Promise<Result>;
    registerPrefab({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = (a) => f({ action: "inspect", ...a }); } } as unknown as McpServer,
      { gamePath: game.gamePath, protectedAddons: [] } as unknown as Config);
    const none = await h({ path: "{FFFFFFFFFFFFFFFF}" });
    expect([none.isError, none.content[0].text]).toEqual([true, "Could not read prefab: {FFFFFFFFFFFFFFFF}\nNo file has GUID {FFFFFFFFFFFFFFFF}"]);
    expect((await h({ path: "{FFFFFFFFFFFFFFFF}Wrong/SCR_AIWorld.et" })).content[0].text).toContain("No file has GUID {FFFFFFFFFFFFFFFF}; the path was used instead");
    for (const path of ["SCR_AIWorld.et", "Prefabs/AI/SCR_AIWorld.et"]) expect((await h({ path })).content[0].text, path).toContain("RallyDLC, loaded only for addons that depend on it");
  }, 120_000);
});
