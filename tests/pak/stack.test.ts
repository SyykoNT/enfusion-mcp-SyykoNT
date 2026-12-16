import { describe, it, expect, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";
import { buildStack, closure, installedAddons, makeLayer, pathOfGuid } from "../../src/pak/stack.js";
import { buildRdb, buildTestPak } from "./test-pak.js";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { makeFakeStack, G } from "./fake-stack.js";

const { root, config } = makeFakeStack();
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("buildStack", () => {
  it("orders dependencies before dependents, loose before Workshop, and lists missing ones", () => {
    const s = buildStack(config, "AddonA");
    expect(s.layers.map((l) => [l.id, l.kind, l.index])).toEqual([
      ["ArmaReforger", "vanilla", 0], ["ModB", "workshop", 1], ["ModC", "loose", 2], ["AddonA", "loose", 3],
    ]);
    expect(s.layers[2].root).toBe(join(config.projectPath, "ModC"));
    expect(s.missing).toEqual(["DDDDDDDDDDDDDDDD"]);
  });

  it("finds a target by Workshop folder, GUID, ID or vanilla, and names the known projects otherwise", () => {
    expect(buildStack(config, "ModB_BBBBBBBBBBBBBBBB").layers.map((l) => l.id)).toEqual(["ArmaReforger", "ModB"]);
    expect(buildStack(config, "BBBBBBBBBBBBBBBB").layers.at(-1)!.kind).toBe("workshop");
    expect(buildStack(config, "addona").layers.at(-1)!.id).toBe("AddonA");
    expect(buildStack(config, "vanilla").layers.map((l) => l.id)).toEqual(["ArmaReforger"]);
    expect(() => buildStack(config, "Nope")).toThrow(/known projects: .*AddonA/);
  });

  it("takes an addon outside the catalog by a folder name or '.' relative to the working directory", () => {
    const outside = join(root, "elsewhere");
    mkdirSync(join(outside, "MyAddon"), { recursive: true });
    writeFileSync(join(outside, "MyAddon", "addon.gproj"), 'GameProject {\n ID "MyAddon"\n GUID "EEEEEEEEEEEEEEEE"\n}\n');
    const cwd = process.cwd();
    try {
      process.chdir(outside);
      expect(buildStack(config, "MyAddon").layers.at(-1)!.id).toBe("MyAddon");
      process.chdir(join(outside, "MyAddon"));
      expect(buildStack(config, ".").layers.at(-1)!.id).toBe("MyAddon");
      expect(() => buildStack(config, "Nope")).toThrow(/known projects/);
    } finally {
      process.chdir(cwd);
    }
  });

  it("reads files and GUIDs both ways: .meta in loose layers, rdb in packed ones", () => {
    const [vanilla, modB, , addonA] = buildStack(config, "AddonA").layers;
    expect(vanilla.guidOf("Prefabs/Pants_BDU.et")).toBe(G.pantsBdu);
    expect(modB.guidOf(`{${G.character}}Prefabs/Character_Base.et`)).toBe(G.character);
    expect(addonA.guidOf("Prefabs/Pants_Base.et")).toBe(G.shadow);
    expect(modB.read("Prefabs/Character_Base.et")!.toString()).toContain("m_Value 2");
    expect(addonA.read("Prefabs/Character_Base.et")!.toString()).toContain("m_Value 3");
    expect(addonA.exists("Prefabs")).toBe(true);
    expect(addonA.read("Prefabs")).toBeNull();
    expect(addonA.read("../ModC/addon.gproj")).toBeNull();
    expect(vanilla.read("Prefabs/Nope.et")).toBeNull();
  });

  it("indexes no pak while building the stack, only on the first read", () => {
    const fresh = makeFakeStack();
    const spy = vi.spyOn(PakVirtualFS, "forPaks");
    const s = buildStack(fresh.config, "AddonA");
    expect(spy).not.toHaveBeenCalled();
    s.layers[1].exists("Prefabs/Guerilla_Pants.et");
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    rmSync(fresh.root, { recursive: true, force: true });
  });
});

describe("installedAddons and closure", () => {
  it("names each addon from its BOM'd Workshop files and lists the copies a local project shadows", () => {
    const all = installedAddons(config);
    const b = all.get("BBBBBBBBBBBBBBBB")!;
    expect([b.name, b.version, b.gameVersion, b.source, b.gproj.endsWith("dev.gproj")]).toEqual(["Mod B", "1.2.0", "1.7.0.54", "workshop", true]);
    expect(b.depNames).toEqual({ "58D0FB3206B6F859": "Arma Reforger" });
    const c = all.get("CCCCCCCCCCCCCCCC")!;
    expect([c.source, c.name, c.version]).toEqual(["loose", "ModC", ""]);
    expect(c.shadowed).toEqual([join(config.workshopPath!, "ModC_CCCCCCCCCCCCCCCC")]);
    expect(all.get("58D0FB3206B6F859")!.source).toBe("vanilla");
  });

  it("reports the load order, missing dependencies and cycles, including a self dependency", () => {
    const c = closure(config, "AddonA");
    expect(c.order.map((a) => a.id)).toEqual(["ArmaReforger", "ModB", "ModC", "AddonA"]);
    expect([c.missing, c.cycles]).toEqual([["DDDDDDDDDDDDDDDD"], []]);

    const dir = mkdtempSync(join(tmpdir(), "emcp-cycle-"));
    const proj = (id: string, guid: string, deps: string[]) => {
      mkdirSync(join(dir, id));
      writeFileSync(join(dir, id, "addon.gproj"), `GameProject {\n ID "${id}"\n GUID "${guid}"\n Dependencies {\n  ${deps.map((d) => `"${d}"`).join(" ")}\n }\n}\n`);
    };
    proj("X", "1000000000000001", ["1000000000000002"]);
    proj("Y", "1000000000000002", ["1000000000000001"]);
    proj("Z", "1000000000000003", ["1000000000000003"]);
    const cfg = { gamePath: join(dir, "nogame"), projectPath: dir } as Config;
    const x = closure(cfg, "X");
    expect(x.order.map((a) => a.id)).toEqual(["Y", "X"]);
    expect(x.cycles).toEqual([["1000000000000001", "1000000000000002", "1000000000000001"]]);
    expect(closure(cfg, "Z").cycles).toEqual([["1000000000000003", "1000000000000003"]]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("addons behind links and Workshop downloads in a loose dir", () => {
  it.skipIf(process.platform !== "win32")("finds an addon held as a junction under the project path", () => {
    const { root: r, config: c } = makeFakeStack();
    const real = join(r, "elsewhere", "Linked");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "addon.gproj"), 'GameProject {\n ID "Linked"\n GUID "EEEEEEEEEEEEEEEE"\n Dependencies {\n  "58D0FB3206B6F859"\n }\n}\n');
    writeFileSync(join(real, "Linked.txt"), "x\n");
    symlinkSync(real, join(c.projectPath, "Linked"), "junction");
    expect(buildStack(c, "Linked").layers.map((l) => [l.id, l.kind])).toEqual([["ArmaReforger", "vanilla"], ["Linked", "loose"]]);
    expect(buildStack(c, "EEEEEEEEEEEEEEEE").layers.at(-1)!.read("Linked.txt")?.toString()).toBe("x\n");
    expect(installedAddons(c).get("EEEEEEEEEEEEEEEE")?.dir).toBe(join(c.projectPath, "Linked"));
    rmSync(r, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== "win32")("does not list a Workshop addon as shadowed by itself when the project path is a junction to the cache", () => {
    const { root: r, config: c } = makeFakeStack();
    const link = join(r, "cache-link");
    symlinkSync(c.workshopPath!, link, "junction");
    const all = installedAddons({ ...c, projectPath: link } as Config);
    expect(all.get("BBBBBBBBBBBBBBBB")!.shadowed).toEqual([]);
    rmSync(r, { recursive: true, force: true });
  });

  it("reads a Workshop download found in a loose dir from its paks", () => {
    const { root: r, config: c } = makeFakeStack();
    const asLoose = { ...c, projectPath: c.workshopPath!, workshopPath: undefined } as Config;
    const modB = buildStack(asLoose, "BBBBBBBBBBBBBBBB").layers.at(-1)!;
    expect([modB.id, modB.kind]).toEqual(["ModB", "workshop"]);
    expect(modB.read("Prefabs/Guerilla_Pants.et")?.toString()).toContain("Prefabs/Pants_BDU.et");
    expect(modB.list("Prefabs")).toContain("Prefabs/Guerilla_Pants.et");
    expect(installedAddons(asLoose).get("BBBBBBBBBBBBBBBB")?.source).toBe("workshop");
    expect(buildStack(asLoose, "ModC_CCCCCCCCCCCCCCCC").layers.at(-1)!.kind).toBe("workshop");
    expect(buildStack(c, "ModC").layers.at(-1)!.kind).toBe("loose");
    rmSync(r, { recursive: true, force: true });
  });
});

describe("a packed addon folder outside every configured root", () => {
  it("is read from its paks", () => {
    const dir = join(root, "copied", "Packed");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Packed.gproj"), 'GameProject {\n ID "Packed"\n GUID "ABAB000000000001"\n}\n');
    writeFileSync(join(dir, "data.pak"), buildTestPak([{ path: "Scripts/In.c", content: "in\n", compress: false }]));
    installedAddons({ ...config, projectPath: join(root, "copied") } as Config);
    expect(buildStack(config, dir).layers.at(-1)!.list("")).toEqual(["Scripts/In.c"]);
  });

  it("stays loose with its own sources beside a leftover pak, also with empty or hidden folders around it", () => {
    const dir = join(root, "leftover", "Source");
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(join(dir, "Scripts", "Game"), { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), 'GameProject {\n ID "Source"\n GUID "ABAB000000000003"\n}\n');
    writeFileSync(join(dir, "data.pak"), buildTestPak([{ path: "Scripts/Game/A.c", content: "old\n", compress: false }]));
    writeFileSync(join(dir, ".git", "a.c"), "x");
    mkdirSync(join(dir, "Docs", "readme.c"), { recursive: true });
    const handlers = join(dir, "Scripts", "WorkbenchGame", "EnfusionMCP");
    mkdirSync(handlers, { recursive: true });
    writeFileSync(join(handlers, "EMCP_WB_Ping.c"), "x");
    writeFileSync(`${handlers}.meta`, "x");
    const top = () => buildStack(config, dir).layers.at(-1)!;
    expect(top().read("Scripts/Game/A.c")!.toString()).toBe("old\n");
    for (const own of [join(dir, "Own.et"), join(dir, "Scripts", "WorkbenchGame", "EnfusionMCP.c")]) {
      writeFileSync(own, "x");
      expect(top().kind).toBe("loose");
      rmSync(own);
    }
    expect(top().kind).toBe("workshop");
    writeFileSync(join(dir, "Scripts", "Game", "A.c"), "edited\n");
    expect(top().kind).toBe("loose");
    expect(top().read("Scripts/Game/A.c")!.toString()).toBe("edited\n");
    writeFileSync(join(dir, "ServerData.json"), "{}");
    expect(top().kind).toBe("workshop");
  });

  it("keeps the GUID of its project file when its folder name ends in another one", () => {
    const dir = join(root, "suffixed", "Lib_ABAB0000000000AA");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), 'GameProject {\n ID "Lib"\n GUID "ABAB0000000000BB"\n}\n');
    writeFileSync(join(dir, "data.pak"), buildTestPak([{ path: "Scripts/In.c", content: "in\n", compress: false }]));
    const c = { ...config, projectPath: join(root, "suffixed") } as Config;
    expect(buildStack(c, "ABAB0000000000BB").layers.at(-1)!.root).toBe(dir);
    expect(() => buildStack(c, "ABAB0000000000AA")).toThrow(/No addon/);
  });

  it("is read from a pak of any name", () => {
    const dir = join(root, "copied2", "Named");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), 'GameProject {\n ID "Named"\n GUID "ABAB000000000002"\n}\n');
    writeFileSync(join(dir, "Named.pak"), buildTestPak([{ path: "Scripts/In.c", content: "in\n", compress: false }]));
    expect(buildStack(config, dir).layers.at(-1)!.list("")).toEqual(["Scripts/In.c"]);
    expect(buildStack({ ...config, projectPath: join(root, "copied2") } as Config, "Named").layers.at(-1)!.list("")).toEqual(["Scripts/In.c"]);
  });
});

describe("pathOfGuid", () => {
  it("passes over a packed rdb entry whose file is not shipped for a lower layer that ships the GUID, and names it when none does", () => {
    const [low, top] = [["Low", "Prefabs/Shipped.et"], ["Top", "Prefabs/Gone.et"]].map(([id, path], i) => {
      const dir = join(root, `unshipped${id}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "data.pak"), buildTestPak([{ path: "Prefabs/Shipped.et", content: "GenericEntity {\n}\n", compress: false }]));
      writeFileSync(join(dir, "resourceDatabase.rdb"), buildRdb({ [path]: "AB00000000000002" }));
      return makeLayer({ id, guid: "", title: "", source: "workshop", dir }, i);
    });
    expect(pathOfGuid([low, top], "AB00000000000002")).toEqual({ path: "Prefabs/Shipped.et" });
    expect(pathOfGuid([top], "AB00000000000002")).toEqual({ path: "Prefabs/Gone.et" });
  });

  it("passes over a loose rdb entry whose file is gone, for the .meta of the moved file", () => {
    const dir = join(root, "moved");
    mkdirSync(join(dir, "Prefabs"), { recursive: true });
    writeFileSync(join(dir, "resourceDatabase.rdb"), buildRdb({ "Prefabs/Old.et": "AB00000000000001" }));
    writeFileSync(join(dir, "Prefabs", "New.et"), "GenericEntity {\n}\n");
    writeFileSync(join(dir, "Prefabs", "New.et.meta"), 'MetaFileClass {\n Name "{AB00000000000001}Prefabs/New.et"\n}\n');
    const layer = makeLayer({ id: "Moved", guid: "", title: "", source: "loose", dir }, 0);
    expect(pathOfGuid([layer], "AB00000000000001")?.path).toBe("Prefabs/New.et");
    const lower = join(root, "lower");
    mkdirSync(lower, { recursive: true });
    writeFileSync(join(lower, "resourceDatabase.rdb"), buildRdb({ "Prefabs/Low.et": "AB00000000000001" }));
    const under = { ...layer, root: lower, kind: "workshop" as const };
    expect(pathOfGuid([under, layer], "AB00000000000001")?.path).toBe("Prefabs/New.et");
  });
});
