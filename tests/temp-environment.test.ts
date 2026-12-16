import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { rmSync as rmFixture } from "./helpers/rm-tree.js";
import tempEnvironment, { ownedTemp } from "./temp-environment.js";

const temp = (prefix: string) => join(tmpdir(), prefix);
const linkType = process.platform === "win32" ? "junction" : "dir";

it.each([undefined, "1"])("sets the ACL marker only for an opted-in Windows root (%s)", (optIn) => {
  vi.stubEnv("EMCP_TEST_ACL_FALLBACK", optIn);
  vi.stubEnv("EMCP_TEST_ACL_TEMP", "inherited");
  const parent = tmpdir();
  const { teardown } = tempEnvironment.setup();
  const root = tmpdir();
  try {
    expect(root).not.toBe(parent);
    expect(process.env.EMCP_TEST_ACL_TEMP).toBe(process.platform === "win32" && optIn === "1" ? root : undefined);
  } finally {
    teardown();
    try {
      expect(tmpdir()).toBe(parent);
      expect(process.env.EMCP_TEST_ACL_TEMP).toBe("inherited");
      expect(existsSync(root)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  }
});

it("removes the exact fixture root without following its nested link", () => {
  const fixture = ownedTemp(temp("emcp-fixture-"));
  const neighbor = ownedTemp(temp("emcp-fixture-"));
  const sentinel = join(neighbor.root, "sentinel");
  writeFileSync(sentinel, "keep");
  symlinkSync(neighbor.root, join(fixture.root, "nested"), linkType);

  fixture.cleanup();
  fixture.cleanup();
  expect(existsSync(fixture.root)).toBe(false);
  expect(readFileSync(sentinel, "utf8")).toBe("keep");
  neighbor.cleanup();
});

it("refuses a linked ancestor and leaves both the original and the link target intact", () => {
  const parent = ownedTemp(temp("emcp-parent-"));
  const child = ownedTemp(join(parent.root, "child-"));
  const neighbor = ownedTemp(temp("emcp-neighbor-"));
  const target = join(neighbor.root, basename(child.root));
  mkdirSync(target);
  const sentinel = join(target, "sentinel");
  writeFileSync(sentinel, "keep");
  const parked = parent.root + "-parked";
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  renameSync(parent.root, parked);
  try {
    symlinkSync(neighbor.root, parent.root, linkType);
    try {
      child.cleanup();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(child.root), expect.any(Error));
      expect(existsSync(join(parked, basename(child.root)))).toBe(true);
      expect(readFileSync(sentinel, "utf8")).toBe("keep");
    } finally {
      unlinkSync(parent.root);
    }
  } finally {
    renameSync(parked, parent.root);
    parent.cleanup();
    neighbor.cleanup();
    warn.mockRestore();
  }
});

it("requests bounded Node retries and warns rather than throwing on residual errors", () => {
  const error = Object.assign(new Error("fixture still busy"), { code: "EPERM" });
  const remove = vi.fn<typeof rmSync>(() => { throw error; });
  const fixture = ownedTemp(temp("emcp-busy-"), remove);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(fixture.cleanup).not.toThrow();
    expect(remove).toHaveBeenCalledExactlyOnceWith(fixture.root, {
      recursive: true, force: true, maxRetries: 3, retryDelay: 50,
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(fixture.root), error);
    expect(existsSync(fixture.root)).toBe(true);
  } finally {
    warn.mockRestore();
  }
});

it("cleans a captured physical root after restoring a linked Temp spelling", () => {
  const physical = ownedTemp(temp("emcp-physical-"));
  const alias = temp("alias");
  symlinkSync(physical.root, alias, linkType);
  const fixture = ownedTemp(join(alias, "suite-"));
  try {
    for (const key of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(key, alias);
    expect(() => rmFixture(fixture.root, { recursive: true, force: true })).toThrow(/outside the fixture root/);
    fixture.cleanup();
    expect(existsSync(fixture.root)).toBe(false);
    expect(existsSync(physical.root)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    unlinkSync(alias);
    physical.cleanup();
  }
});
