import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { join } from "node:path";
import { buildStack, looseFiles, metaGuid, pathOfGuid, staleNote } from "../../src/pak/stack.js";
import { makeFakeStack, addStaleAddon, G, S } from "./fake-stack.js";

const { root, config } = makeFakeStack();
const addon = addStaleAddon(root, config);
afterAll(() => rmSync(root, { recursive: true, force: true }));
const layers = buildStack(config, "AddonS").layers;
const [vanilla, own] = [layers[0], layers.at(-1)!];
const stale = (guid: string, path: string) =>
  `AddonS: resourceDatabase.rdb does not list {${guid}}${path} yet; answered from its .meta file (the database is stale until Workbench rebuilds it)`;

describe("loose .meta GUIDs", () => {
  it("lists a loose addon's files and .meta GUIDs, skipping a malformed .meta and the junction that leaves the root", () => {
    const { files, metaGuids } = looseFiles(addon);
    expect(files).toContain("Prefabs/Fresh.et");
    expect(files.some((f) => f.endsWith(".meta"))).toBe(false);
    expect(metaGuids.get("prefabs/fresh.et")).toBe(S.fresh);
    expect(metaGuids.has("prefabs/bad.et")).toBe(false);
    expect([...metaGuids.values()]).not.toContain(S.outside);
  });

  it("gives a loose file the GUID of its .meta, not one reached through a junction, and the rdb's for a malformed .meta", () => {
    expect(own.guidOf("Prefabs/Fresh.et")).toBe(S.fresh);
    expect(own.guidOf("Prefabs/Changed.et")).toBe(S.newGuid);
    expect(own.guidOf("Prefabs/Bad.et")).toBe(S.bad);
    expect(own.read("Prefabs/Ext/Out.et")).not.toBeNull();
    expect(metaGuid(addon, "Prefabs/Ext/Out.et")).toBeUndefined();
    expect(metaGuid(addon, "Prefabs\\Ext\\Out.et")).toBeUndefined();
    expect(own.guidOf("Prefabs/Ext/Out.et")).toBeUndefined();
    expect(metaGuid(addon, "../outside/Out.et")).toBeUndefined();
    expect(metaGuid(addon, "..\\outside\\Out.et")).toBeUndefined();
    mkdirSync(join(addon, "Prefabs", "Dir.et.meta"), { recursive: true });
    expect(metaGuid(addon, "Prefabs/Dir.et")).toBeUndefined();
  });

  it("finds a GUID only a .meta has, with the stale note, and the rdb answer without one", () => {
    expect(pathOfGuid(layers, S.fresh)).toEqual({ path: "Prefabs/Fresh.et", note: stale(S.fresh, "Prefabs/Fresh.et") });
    expect(pathOfGuid(layers, S.newGuid)).toEqual({ path: "Prefabs/Changed.et", note: stale(S.newGuid, "Prefabs/Changed.et") });
    expect(pathOfGuid(layers, S.listed)).toEqual({ path: "Prefabs/Listed.et" });
    expect(pathOfGuid(layers, G.pantsBase)).toEqual({ path: "Prefabs/Pants_Base.et" });
    expect(pathOfGuid(layers, S.oldGuid)).toBeUndefined();
    expect(pathOfGuid(layers, S.outside)).toBeUndefined();
    expect(pathOfGuid(layers, "5A000000000000FF")).toBeUndefined();
  });

  it("notes a .meta GUID the rdb lacks or lists with another GUID, and nothing when they agree or the layer is packed", () => {
    expect(staleNote(own, "Prefabs/Fresh.et")).toBe(stale(S.fresh, "Prefabs/Fresh.et"));
    expect(staleNote(own, `{${S.newGuid}}Prefabs\\Changed.et`)).toBe(stale(S.newGuid, "Prefabs/Changed.et"));
    expect(staleNote(own, `{${S.newGuid}}Prefabs/Changed.et`)).toBe(stale(S.newGuid, "Prefabs/Changed.et"));
    expect(staleNote(own, "Prefabs/Listed.et")).toBeUndefined();
    expect(staleNote(own, "Prefabs/Bad.et")).toBeUndefined();
    expect(staleNote(vanilla, "Prefabs/Pants_Base.et")).toBeUndefined();
    const addonA = buildStack(config, "AddonA").layers.at(-1)!;
    expect(staleNote(addonA, "Prefabs/Pants_Base.et")).toBe(`AddonA: no resourceDatabase.rdb; {${G.shadow}}Prefabs/Pants_Base.et answered from its .meta file`);
  });
});
