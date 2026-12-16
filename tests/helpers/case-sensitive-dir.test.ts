import { afterEach, it, expect, vi } from "vitest";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { caseSensitiveDir } from "./case-sensitive-dir.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn(() => "Access is denied.") }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, writeFileSync: (file: string, data: string) =>
    fs.writeFileSync(basename(file) === "PROBE" ? join(dirname(file), "probe") : file, data) };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  [undefined, true],
  ["0", true],
  ["1", false],
  ["1", true],
] as const)("tries the ACL fallback only on an opted-in Windows fixture (%s, owned: %s)", (optIn, owned) => {
  const root = tmpdir();
  vi.stubEnv("EMCP_TEST_ACL_FALLBACK", optIn);
  vi.stubEnv("EMCP_TEST_ACL_TEMP", owned ? root : undefined);
  const { folder, reason } = caseSensitiveDir();
  expect(folder).toBeUndefined();
  expect(reason).toContain(root);
  expect(reason).toContain("Access is denied.");
  const calls = vi.mocked(execFileSync).mock.calls;
  const fallback = process.platform === "win32" && optIn === "1" && owned;
  expect(calls.map(([command]) => command)).toEqual(fallback
    ? ["fsutil", "whoami", "icacls", "fsutil"]
    : ["fsutil"]);
  if (fallback) {
    const [aclParent, flag, grant] = calls[2][1] as string[];
    expect([flag, grant]).toEqual(["/grant", "Access is denied.:(OI)(CI)F"]);
    expect(dirname(aclParent)).toBe(root);
    expect(basename(aclParent)).toMatch(/^case-test-parent-/);
    expect(dirname((calls[3][1] as string[])[2])).toBe(aclParent);
    expect(existsSync(aclParent)).toBe(false);
  }
  for (const [, args] of calls.filter(([command]) => command === "fsutil")) {
    const fixture = (args as string[])[2];
    const parent = dirname(fixture);
    if (basename(parent).startsWith("case-test-parent-")) expect(dirname(parent)).toBe(root);
    else expect(parent).toBe(root);
    expect(existsSync(fixture)).toBe(false);
  }
});
