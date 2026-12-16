import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { makeLayer } from "../../src/pak/stack.js";
import { nearestInLayers } from "../../src/tools/asset-search.js";

const GUID = "4E00000000000001";
const root = mkdtempSync(join(tmpdir(), "emcp-near-"));
for (const f of [
  "Prefabs/Vehicles/Wheeled/Truck_A.et",
  "Prefabs/Vehicles/Wheeled/Truck_B.et",
  "Prefabs/Vehicles/Tracked/Tank_A.et",
  "Prefabs/Weapons/Truck_A1.et",
  "Prefabs/Weapons/Rifle_M1.et",
  "Prefabs/Weapons/Rifle_M2.et",
  "Prefabs/Weapons/Rifle_M3.et",
  "Prefabs/Weapons/Rifle_M4.et",
  "Configs/Truck_A.conf",
]) {
  mkdirSync(dirname(join(root, f)), { recursive: true });
  writeFileSync(join(root, f), "GenericEntity {\n}\n");
}
writeFileSync(join(root, "Prefabs/Vehicles/Wheeled/Truck_A.et.meta"), `MetaFileClass {\n Name "{${GUID}}Prefabs/Vehicles/Wheeled/Truck_A.et"\n}\n`);
afterAll(() => rmSync(root, { recursive: true, force: true }));
const layer = makeLayer({ id: "T", guid: "4E00000000000000", title: "T", source: "loose", dir: root }, 0);
const near = (path: string) => nearestInLayers(path, [layer]).split("\n").slice(2).map((l) => l.trim());
const TRUCK = `T {${GUID}}Prefabs/Vehicles/Wheeled/Truck_A.et`;

describe("nearest paths", () => {
  it("ranks the right file first for a wrong folder, a missing level, a wrong case, a typo and another folder", () => {
    for (const miss of [
      "Prefabs/Vehicle/Wheeled/Truck_A.et",
      "Prefabs/Vehicles/Truck_A.et",
      "prefabs/vehicles/wheeled/truck_a.et",
      "Prefabs/Vehicles/Wheeled/Trcuk_A.et",
      "Prefabs/Weapons/Truck_A.et",
    ]) expect(near(miss)[0], miss).toBe(TRUCK);
  });

  it("ranks by file name before folder, lists the same name with another extension, and starts with the header line", () => {
    const text = nearestInLayers("Prefabs/Vehicle/Wheeled/Truck_A.et", [layer]);
    expect(text.split("\n").slice(0, 2)).toEqual(["", "Nearest:"]);
    expect(near("Prefabs/Vehicle/Wheeled/Truck_A.et")).toEqual([TRUCK, "T Prefabs/Vehicles/Wheeled/Truck_B.et", "T Prefabs/Weapons/Truck_A1.et", "T Configs/Truck_A.conf"]);
    expect(near("Configs/Truck_A.et")).toEqual([TRUCK, "T Configs/Truck_A.conf", "T Prefabs/Weapons/Truck_A1.et", "T Prefabs/Vehicles/Wheeled/Truck_B.et"]);
  });

  it("gives at most five, the fewest name edits of that extension when nothing is near, and never the requested path itself", () => {
    expect(near("Prefabs/Other/Rifle_M.et")).toHaveLength(4);
    expect(near("Prefabs/Vehicles/Wheeled/Helicopter.et")).toHaveLength(5);
    expect(near("Prefabs/Vehicles/Wheeled/Helicopter.et").every((l) => l.endsWith(".et"))).toBe(true);
    const self = near("Prefabs/Weapons/Rifle_M1.et");
    expect(self).toEqual(["T Prefabs/Weapons/Rifle_M2.et", "T Prefabs/Weapons/Rifle_M3.et", "T Prefabs/Weapons/Rifle_M4.et"]);
  });
});
