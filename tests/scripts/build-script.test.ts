import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8"));

describe("package.json build scripts", () => {
  it("build never deletes dist and emits nothing on a type error", () => {
    expect(scripts.build).not.toMatch(/\bclean\b|\brm/);
    expect(scripts.build).toContain("--noEmitOnError");
    expect(scripts.build.startsWith("node scripts/check-dist.mjs && ")).toBe(true);
  });

  it("pack cleans first, and prepare runs the build", () => {
    expect(scripts.prepack).toBe("npm run clean");
    expect(scripts.prepare).toBe("npm run build");
  });
});
