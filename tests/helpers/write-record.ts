import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Instance } from "../../src/utils/instances.js";

export function writeRecord(file: string, inst: Instance): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(inst, null, 2));
}
