import { describe, it, expect } from "vitest";
import { sep } from "node:path";
import { isContained } from "../../src/utils/safe-path.js";

describe("isContained with a filesystem root as base", () => {
  const rootDir = process.platform === "win32" ? "d:\\" : "/";
  it("a path below the root is contained", () => {
    expect(isContained(rootDir, `${rootDir}mods${sep}demo${sep}notes.txt`)).toBe(true);
  });
  it("other bases keep their behaviour", () => {
    expect(isContained(`${rootDir}mods`, `${rootDir}mods${sep}demo`)).toBe(true);
    expect(isContained(`${rootDir}mods`, `${rootDir}mods2`)).toBe(false);
    expect(isContained(`${rootDir}mods`, `${rootDir}mods`)).toBe(true);
  });
});
