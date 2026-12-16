import { expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDirectory } from "../../src/utils/dir-listing.js";

it("filters loose files by the same pattern rules", () => {
  const dir = mkdtempSync(join(tmpdir(), "emcp-list-"));
  try {
    for (const f of ["SCR_Bus.et", "SCR_Bus.c", "Readme.txt"]) writeFileSync(join(dir, f), "");
    const names = (p: string) => listDirectory(dir, p).map((e) => e.name);
    expect(names("*.et")).toEqual(["SCR_Bus.et"]);
    expect(names(".c")).toEqual(["SCR_Bus.c"]);
    expect(names("scr_*")).toHaveLength(2);
    expect(names("*bus*")).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
