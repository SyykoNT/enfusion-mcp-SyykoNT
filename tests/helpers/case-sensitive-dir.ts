import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "./rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export function caseSensitiveDir(): { folder: string; reason?: never } | { folder: undefined; reason: string } {
  const errors = [];
  const root = tmpdir();
  const allowFallback = process.platform === "win32" && process.env.EMCP_TEST_ACL_FALLBACK === "1" &&
    root === process.env.EMCP_TEST_ACL_TEMP;
  for (const fallback of [false, true]) {
    if (fallback && !allowFallback) break;
    let cleanup: string | undefined;
    try {
      let parent = root;
      if (fallback) {
        parent = cleanup = mkdtempSync(join(root, "case-test-parent-"));
        const user = execFileSync("whoami", { encoding: "utf8" }).trim();
        execFileSync("icacls", [parent, "/grant", `${user}:(OI)(CI)F`]);
      }
      const folder = mkdtempSync(join(parent, "case-test-"));
      cleanup ??= folder;
      const output = execFileSync("fsutil", ["file", "setCaseSensitiveInfo", folder, "enable"], { encoding: "utf8" });
      const lower = join(folder, "probe"), upper = join(folder, "PROBE");
      writeFileSync(lower, "lower");
      writeFileSync(upper, "upper");
      if (readFileSync(lower, "utf8") !== "lower" || readFileSync(upper, "utf8") !== "upper") {
        throw new Error(`probe and PROBE are not distinct: ${output.trim()}`);
      }
      const privateFixture = cleanup;
      onTestFinished(() => remove(privateFixture));
      return { folder };
    } catch (error) {
      if (cleanup) remove(cleanup);
      errors.push(`${root}: ${error}`);
    }
  }
  return { folder: undefined, reason: `case-sensitive fixture prerequisite unmet: ${errors.join("; ")}` };
}

function remove(folder: string) {
  rmSync(folder, { recursive: !lstatSync(folder).isSymbolicLink() });
}
