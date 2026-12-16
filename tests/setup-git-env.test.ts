import { expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "./helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

const names = ["DIR", "WORK_TREE", "INDEX_FILE", "OBJECT_DIRECTORY", "ALTERNATE_OBJECT_DIRECTORIES", "COMMON_DIR", "NAMESPACE", "PREFIX", "CEILING_DIRECTORIES", "DISCOVERY_ACROSS_FILESYSTEM"].map((k) => `GIT_${k}`);
it("drops inherited git selectors, so a fixture write leaves an external index alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "emcp-gitenv-"));
  const external = join(root, "caller-index");
  try {
    for (const k of names) process.env[k] = external;
    vi.resetModules();
    await import("./setup-memory.js");
    expect(names.filter((k) => process.env[k] !== undefined)).toEqual([]);
    const repo = mkdtempSync(join(root, "repo-"));
    execFileSync("git", ["-C", repo, "init", "-q"], { stdio: "ignore" });
    writeFileSync(join(repo, "a.txt"), "a\n");
    execFileSync("git", ["-C", repo, "add", "a.txt"], { stdio: "ignore" });
    expect(existsSync(external)).toBe(false);
  } finally {
    for (const k of names) delete process.env[k];
    rmSync(root, { recursive: true, force: true });
  }
});
