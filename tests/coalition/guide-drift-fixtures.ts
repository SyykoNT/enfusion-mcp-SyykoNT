import fs from "node:fs";
import { dirname } from "node:path";
import { buildTestPak } from "../pak/test-pak.js";
import type { Pin } from "./guide-drift.js";

export const BARRACKS = "Prefabs/Compositions/Slotted/SlotFlatLarge/COAL_Barracks_L_US_01.et";
export const CRF_FILES = ["Prefabs/Compositions/Slotted/SlotFlatSmall/CRF_Unrelated_S_01.et"];
export const GAME_FILES = [
  "Prefabs/Compositions/Slotted/SlotRoadLarge/CheckpointUnderConstruction_L_US_01.et",
  "Prefabs/Compositions/Slotted/SlotRoadLarge/CheckpointUnderConstruction_L_US_02.et",
  "Prefabs/Compositions/Slotted/SlotRoadMedium/CheckpointUnderConstruction_M_US_01.et",
  "Prefabs/Compositions/Slotted/SlotRoadMedium/CheckpointUnderConstruction_M_US_02.et",
  "Prefabs/Compositions/Slotted/SlotRoadSmall/CheckpointUnderConstruction_S_US_01.et",
  "Prefabs/Compositions/Slotted/SlotRoadSmall/CheckpointUnderConstruction_S_US_02.et",
  "Prefabs/Compositions/Slotted/SlotFlatLarge/LivingArea_L_US_01.et",
  "PrefabsEditable/Auto/Compositions/Slotted/SlotFlatLarge/E_LivingArea_L_US_01.et",
];
export const FIXTURE_PIN: Pin = {
  safe: [
    ["COAL_Barricade_L", false],
    ["COAL_Checkpoint_L_USSR", false],
    ["COAL_Barracks_L", false],
    ["COAL_Helipad_L", false],
    ["COAL_FieldHospital_M", false],
    ["COAL_SandbagPos_S", false],
    ["CheckpointUnderConstruction_L_US", true],
    ["CheckpointUnderConstruction_M_US", true],
    ["CheckpointUnderConstruction_S_US", true],
  ],
  avoid: [
    ["Barricade", "L", "Prefabs", false],
    ["Barricade", "L", "PrefabsEditable", false],
    ["Barricade", "M", "Prefabs", false],
    ["Barricade", "M", "PrefabsEditable", false],
    ["Barricade", "S", "Prefabs", false],
    ["Barricade", "S", "PrefabsEditable", false],
    ["Checkpoint", "L", "Prefabs", false],
    ["Checkpoint", "L", "PrefabsEditable", false],
    ["Checkpoint", "M", "Prefabs", false],
    ["Checkpoint", "M", "PrefabsEditable", false],
    ["Checkpoint", "S", "Prefabs", false],
    ["Checkpoint", "S", "PrefabsEditable", false],
    ["LivingArea", "L", "Prefabs", true],
    ["LivingArea", "L", "PrefabsEditable", true],
    ["LivingArea", "M", "Prefabs", false],
    ["LivingArea", "M", "PrefabsEditable", false],
    ["LivingArea", "S", "Prefabs", false],
    ["LivingArea", "S", "PrefabsEditable", false],
    ["Helipad", "L", "Prefabs", false],
    ["Helipad", "L", "PrefabsEditable", false],
    ["Helipad", "M", "Prefabs", false],
    ["Helipad", "M", "PrefabsEditable", false],
    ["Helipad", "S", "Prefabs", false],
    ["Helipad", "S", "PrefabsEditable", false],
    ["FieldHospital", "L", "Prefabs", false],
    ["FieldHospital", "L", "PrefabsEditable", false],
    ["FieldHospital", "M", "Prefabs", false],
    ["FieldHospital", "M", "PrefabsEditable", false],
    ["FieldHospital", "S", "Prefabs", false],
    ["FieldHospital", "S", "PrefabsEditable", false],
    ["VehicleMaintenance", "L", "Prefabs", false],
    ["VehicleMaintenance", "L", "PrefabsEditable", false],
    ["VehicleMaintenance", "M", "Prefabs", false],
    ["VehicleMaintenance", "M", "PrefabsEditable", false],
    ["VehicleMaintenance", "S", "Prefabs", false],
    ["VehicleMaintenance", "S", "PrefabsEditable", false],
    ["FiringRange", "L", "Prefabs", false],
    ["FiringRange", "L", "PrefabsEditable", false],
    ["FiringRange", "M", "Prefabs", false],
    ["FiringRange", "M", "PrefabsEditable", false],
    ["FiringRange", "S", "Prefabs", false],
    ["FiringRange", "S", "PrefabsEditable", false],
    ["AmmoStorage", "L", "Prefabs", false],
    ["AmmoStorage", "L", "PrefabsEditable", false],
    ["AmmoStorage", "M", "Prefabs", false],
    ["AmmoStorage", "M", "PrefabsEditable", false],
    ["AmmoStorage", "S", "Prefabs", false],
    ["AmmoStorage", "S", "PrefabsEditable", false],
  ],
};

export function writePak(path: string, data: string | Buffer) {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, data);
  return path;
}

export function writeGoodPak(path: string, files: readonly string[]) {
  return writePak(path, buildTestPak(files.map((p) => ({ path: p, content: "fixture", compress: false }))));
}

export function writeBadPak(path: string) {
  return writePak(path, "NOTAPAK!SECRETBYTE");
}
