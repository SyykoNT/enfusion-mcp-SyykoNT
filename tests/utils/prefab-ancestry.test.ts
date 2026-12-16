import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";
import {
  stripGuid,
  parseParentPath,
  parseComponents,
  mergeAncestryComponents,
  mergeTopLevelComponents,
  walkChain,
  type AncestorLevel,
} from "../../src/utils/prefab-ancestry.js";

describe("stripGuid", () => {
  it("removes leading GUID prefix", () => {
    expect(stripGuid("{AABBCCDD11223344}Prefabs/Foo.et")).toBe("Prefabs/Foo.et");
  });

  it("returns path unchanged when no GUID prefix", () => {
    expect(stripGuid("Prefabs/Foo.et")).toBe("Prefabs/Foo.et");
  });

  it("does not strip malformed short GUID prefix", () => {
    expect(stripGuid("{AABB}Prefabs/Foo.et")).toBe("{AABB}Prefabs/Foo.et");
  });
});

describe("parseParentPath", () => {
  it("parses entity class and parent with GUID prefix", () => {
    const content = `SCR_ChimeraCharacter : "{AABB112233445566}Prefabs/Base.et" {\n  ID "abc"\n}`;
    const result = parseParentPath(content);
    expect(result.entityClass).toBe("SCR_ChimeraCharacter");
    expect(result.parentPath).toBe("Prefabs/Base.et");
  });

  it("parses entity class and parent without GUID prefix", () => {
    const content = `Vehicle : "Prefabs/VehicleBase.et" {\n  ID "abc"\n}`;
    const result = parseParentPath(content);
    expect(result.entityClass).toBe("Vehicle");
    expect(result.parentPath).toBe("Prefabs/VehicleBase.et");
  });

  it("parses root entity with no parent", () => {
    const content = `GenericEntity {\n  ID "abc"\n}`;
    const result = parseParentPath(content);
    expect(result.entityClass).toBe("GenericEntity");
    expect(result.parentPath).toBeNull();
  });
});

describe("parseComponents", () => {
  it("returns empty map when no components block", () => {
    const content = `GenericEntity {\n  ID "abc"\n}`;
    expect(parseComponents(content).size).toBe(0);
  });

  it("parses a single component", () => {
    const content = `GenericEntity {\n  components {\n   MeshObject "{AABBCCDD11223344}" {\n    Object "foo.xob"\n   }\n  }\n}`;
    const comps = parseComponents(content);
    expect(comps.size).toBe(1);
    const comp = comps.get("AABBCCDD11223344");
    expect(comp).toBeDefined();
    expect(comp!.typeName).toBe("MeshObject");
    expect(comp!.guid).toBe("AABBCCDD11223344");
    expect(comp!.rawBody).toContain('Object "foo.xob"');
  });

  it("parses multiple components with distinct GUIDs", () => {
    const content = `GenericEntity {\n  components {\n   MeshObject "{AAAAAAAAAAAAAAAA}" {\n  }\n   RigidBody "{BBBBBBBBBBBBBBBB}" {\n  }\n  }\n}`;
    const comps = parseComponents(content);
    expect(comps.size).toBe(2);
    expect(comps.has("AAAAAAAAAAAAAAAA")).toBe(true);
    expect(comps.has("BBBBBBBBBBBBBBBB")).toBe(true);
  });
});

describe("mergeAncestryComponents", () => {
  function makeLevel(depth: number, components: Record<string, string>): AncestorLevel {
    const compMap = new Map(
      Object.entries(components).map(([guid, type]) => [
        guid,
        { guid, typeName: type, rawBody: "" },
      ])
    );
    return { path: `level${depth}.et`, depth, entityClass: "GenericEntity", components: compMap, rawContent: "" };
  }

  it("returns empty map for empty levels", () => {
    expect(mergeAncestryComponents([]).size).toBe(0);
  });

  it("returns all components from a single level", () => {
    const level = makeLevel(0, { AAAAAAAAAAAAAAAA: "MeshObject", BBBBBBBBBBBBBBBB: "RigidBody" });
    const merged = mergeAncestryComponents([level]);
    expect(merged.size).toBe(2);
    expect(merged.get("AAAAAAAAAAAAAAAA")!.comp.typeName).toBe("MeshObject");
  });

  it("child overrides parent for same GUID", () => {
    const parent = makeLevel(0, { AAAAAAAAAAAAAAAA: "MeshObject" });
    const child = makeLevel(1, { AAAAAAAAAAAAAAAA: "MeshObject" });
    const merged = mergeAncestryComponents([parent, child]);
    expect(merged.size).toBe(1);
    expect(merged.get("AAAAAAAAAAAAAAAA")!.source.depth).toBe(1);
  });

  it("includes ancestor-only components not present in leaf", () => {
    const parent = makeLevel(0, { AAAAAAAAAAAAAAAA: "MeshObject" });
    const child = makeLevel(1, { BBBBBBBBBBBBBBBB: "RigidBody" });
    const merged = mergeAncestryComponents([parent, child]);
    expect(merged.size).toBe(2);
    expect(merged.has("AAAAAAAAAAAAAAAA")).toBe(true);
    expect(merged.has("BBBBBBBBBBBBBBBB")).toBe(true);
  });
});

describe("mergeTopLevelComponents", () => {
  const level = (depth: number, rawContent: string): AncestorLevel =>
    ({ path: `level${depth}.et`, depth, entityClass: "GenericEntity", components: new Map(), rawContent });

  it("skips nested objects and lets the child win by ID", () => {
    const parent = level(0, `GenericEntity {\n components {\n  WeaponComponent "{AAAAAAAAAAAAAAAA}" {\n   components {\n    SightsComponent "{BBBBBBBBBBBBBBBB}" {\n    }\n   }\n  }\n  MeshObject "{CCCCCCCCCCCCCCCC}" {\n  }\n }\n}\n`);
    const child = level(1, `GenericEntity : "Prefabs/P.et" {\n components {\n  MeshObject "{CCCCCCCCCCCCCCCC}" {\n   Object "x.xob"\n  }\n }\n}\n`);
    const merged = mergeTopLevelComponents([parent, child]);
    expect([...merged.keys()].sort()).toEqual(["AAAAAAAAAAAAAAAA", "CCCCCCCCCCCCCCCC"]);
    expect(merged.get("CCCCCCCCCCCCCCCC")!.source.depth).toBe(1);
  });
});
describe("walkChain on the vehicle fixture", () => {
  const vanilla = join(__dirname, "..", "tuning-server", "fixtures", "vanilla");
  const scratch = mkdtempSync(join(tmpdir(), "emcp-pa-"));
  const cfg = { gamePath: join(scratch, "nogame"), projectPath: "" } as unknown as Config;
  const shadow = "Prefabs/Vehicles/Wheeled/Fix/Fix_shadow.et";

  it("keeps the parent's properties that a child component leaves unchanged", () => {
    const { levels } = walkChain(shadow, cfg, vanilla);
    const body = mergeAncestryComponents(levels).get("731B26FCA2F19855")!.comp.rawBody;
    expect(body).toMatch(/MaxPower 90/);
    expect(body).toMatch(/DragCoefficient 0\.55/);
    expect(body).toMatch(/MaxClutchTorque 200/);
    expect(body).toMatch(/Output "Clutch"/);
  });

  it("does not list nested objects as components", () => {
    const { levels } = walkChain("Prefabs/Vehicles/Wheeled/Fix/Fix_base.et", cfg, vanilla);
    const keys = [...mergeAncestryComponents(levels).keys()];
    expect(keys).toContain("731B26FCA2F19855");
    expect(keys).not.toContain("4D8B26DF957A8E1C");
    expect(keys).not.toContain("4D8B26DF8CF2F3D8");
  });

  it("follows the parent of a file saved with a byte order mark", () => {
    const text = readFileSync(join(vanilla, shadow), "utf-8");
    expect(parseParentPath("﻿" + text)).toEqual(parseParentPath(text));
    expect(parseParentPath("﻿" + text).parentPath).toBe("Prefabs/Vehicles/Wheeled/Fix/Fix_base.et");
  });

  it("follows a same-path parent of another GUID into the game instead of reporting a cycle", () => {
    const game = join(scratch, "extracted");
    const addon = join(scratch, "addon");
    mkdirSync(join(game, "Prefabs"), { recursive: true });
    mkdirSync(join(addon, "Prefabs"), { recursive: true });
    writeFileSync(join(game, "Prefabs", "Bus.et"), 'GenericEntity {\n components {\n  MeshObject "{AAAAAAAAAAAAAAAA}" {\n  }\n }\n}\n');
    writeFileSync(join(addon, "Prefabs", "Bus.et"), 'GenericEntity : "{5555555555555555}Prefabs/Bus.et" {\n}\n');
    const { levels, warnings } = walkChain("Prefabs/Bus.et", { ...cfg, extractedPath: game } as Config, addon);
    expect(warnings).toEqual([]);
    expect(levels).toHaveLength(2);
    expect(mergeAncestryComponents(levels).has("AAAAAAAAAAAAAAAA")).toBe(true);
  });

  it("still reports a real cycle", () => {
    const addon = join(scratch, "cyc");
    mkdirSync(join(addon, "Prefabs"), { recursive: true });
    writeFileSync(join(addon, "Prefabs", "A.et"), 'GenericEntity : "{5555555555555555}Prefabs/B.et" {\n}\n');
    writeFileSync(join(addon, "Prefabs", "B.et"), 'GenericEntity : "{6666666666666666}Prefabs/A.et" {\n}\n');
    expect(walkChain("Prefabs/A.et", cfg, addon).warnings.join()).toMatch(/Cycle detected/);
    const game = join(scratch, "cycgame");
    mkdirSync(join(game, "Prefabs"), { recursive: true });
    writeFileSync(join(game, "Prefabs", "A.et"), "GenericEntity {\n}\n");
    expect(walkChain("Prefabs/A.et", { ...cfg, extractedPath: game } as Config, addon).warnings.join()).toMatch(/Cycle detected/);
  });
});
