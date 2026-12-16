import { mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTestPak } from "./test-pak.js";

export function heavyTextFixture() {
  const dir = mkdtempSync(join(tmpdir(), "emcp-heavy-text-"));
  try {
    const content = "// abc 01234\n".repeat(170_000);
    const entries = Array.from({ length: 80 }, (_, i) => ({ path: `Scripts/Game/Big${i}.c`, content, compress: true }));
    writeFileSync(join(dir, "data.pak"), buildTestPak(entries));
    const layer = { id: "Heavy", guid: "ABCDEF0123456789", title: "Heavy", source: "workshop" as const, dir };
    return { layer, dispose: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
