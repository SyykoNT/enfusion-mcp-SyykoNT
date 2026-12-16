import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { rmSync } from "../helpers/rm-tree.js";
import { caseSensitiveDir } from "../helpers/case-sensitive-dir.js";

const script = fileURLToPath(new URL("../../scripts/clean-dist.mjs", import.meta.url));
let root: string;
let outside: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "emcp-clean-")));
  outside = join(root, "outside");
  mkdirSync(join(outside, "dist"), { recursive: true });
  writeFileSync(join(outside, "sentinel.txt"), "keep");
  writeFileSync(join(outside, "dist", "sentinel.txt"), "keep");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const kept = () => [readFileSync(join(outside, "sentinel.txt"), "utf-8"), readFileSync(join(outside, "dist", "sentinel.txt"), "utf-8")];
const clean = (cwd: string, pwd = cwd) => spawnSync(process.execPath, [script], { cwd, encoding: "utf-8", env: { ...process.env, PWD: pwd } });

describe("clean-dist", () => {
  it("removes a plain dist", () => {
    const pkg = join(root, "pkg");
    mkdirSync(join(pkg, "dist", "sub"), { recursive: true });
    expect(clean(pkg).status).toBe(0);
    expect(existsSync(join(pkg, "dist"))).toBe(false);
  });

  it("removes a dist that is a junction as a link, and leaves its target", () => {
    const pkg = join(root, "pkg");
    mkdirSync(pkg);
    symlinkSync(outside, join(pkg, "dist"), "junction");
    expect(clean(pkg).status).toBe(0);
    expect(lstatSync(join(pkg, "dist"), { throwIfNoEntry: false })).toBeUndefined();
    expect(kept()).toEqual(["keep", "keep"]);
  });

  it("refuses when the package folder is reached through a junction", () => {
    symlinkSync(outside, join(root, "pkg"), "junction");
    const r = clean(join(root, "pkg"));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("is a junction or symbolic link");
    expect(kept()).toEqual(["keep", "keep"]);
  });

  it.skipIf(process.platform === "win32")("refuses when POSIX cannot establish the invocation path", () => {
    const r = clean(outside, "");
    expect(r.status).toBe(1);
    expect(kept()).toEqual(["keep", "keep"]);
  });
});

describe("the test delete helper", () => {
  it("removes a junction inside the tree, and the tree itself as a junction, without entering", () => {
    const tree = join(root, "tree");
    mkdirSync(join(tree, "a"), { recursive: true });
    symlinkSync(outside, join(tree, "a", "jump"), "junction");
    rmSync(tree, { recursive: true, force: true });
    expect(existsSync(tree)).toBe(false);
    expect(kept()).toEqual(["keep", "keep"]);
    symlinkSync(outside, tree, "junction");
    rmSync(tree, { recursive: true, force: true });
    expect(lstatSync(tree, { throwIfNoEntry: false })).toBeUndefined();
    expect(kept()).toEqual(["keep", "keep"]);
  });

  it("refuses a path that reaches its target through a junction", () => {
    symlinkSync(outside, join(root, "jump"), "junction");
    expect(() => rmSync(join(root, "jump", "dist"), { recursive: true, force: true })).toThrow(/through the link/);
    expect(kept()).toEqual(["keep", "keep"]);
  });

  it("refuses a nonrecursive delete through a junction", () => {
    symlinkSync(outside, join(root, "jump"), "junction");
    expect(() => rmSync(join(root, "jump", "sentinel.txt"))).toThrow(/through the link/);
    expect(kept()).toEqual(["keep", "keep"]);
  });

  it("refuses cleanup outside the fixture root", () => {
    expect(() => rmSync(tmpdir(), { force: true })).toThrow(/outside the fixture root/);
  });

  it.for([false, true])("N-2: refuses a case-distinct sibling of the fixture root (recursive: %s)", (recursive, ctx) => {
    if (process.platform !== "win32") return ctx.skip("Windows path.relative folds case");
    const fixture = caseSensitiveDir();
    if (!fixture.folder) return ctx.skip(fixture.reason);
    const authorized = join(fixture.folder, "tmp");
    const sibling = join(fixture.folder, "TMP");
    mkdirSync(authorized);
    mkdirSync(sibling);
    const sentinel = join(sibling, "sentinel");
    writeFileSync(sentinel, "keep");
    const previous = process.env.TEMP;
    process.env.TEMP = authorized;
    try {
      expect(() => rmSync(sentinel, { recursive })).toThrow(/outside the fixture root/);
      expect(readFileSync(sentinel, "utf8")).toBe("keep");
    } finally {
      process.env.TEMP = previous;
    }
  });

  it("R-1: deletes only the validated target when the normalized target is missing", () => {
    const target = join(root, "missing");
    const options = { recursive: true, force: true };
    const remove = vi.spyOn(fs, "rmSync");
    try {
      rmSync(`${root}${sep}.${sep}missing`, options);
      expect(remove.mock.calls).toEqual([[target, options]]);
    } finally {
      remove.mockRestore();
    }
    expect(kept()).toEqual(["keep", "keep"]);
  });

  it("R-1: refuses a parent segment before normalizing it away", () => {
    const path = `${outside}${sep}dist${sep}..${sep}sentinel.txt`;
    expect(() => rmSync(path, { recursive: true })).toThrow(/parent segment/);
    expect(kept()).toEqual(["keep", "keep"]);
  });

  it("R-1: refuses link/../sentinel.txt with a missing normalized target", (ctx) => {
    if (process.platform === "win32") return ctx.skip("POSIX resolves .. after following the directory symlink");
    const jump = join(root, "jump");
    symlinkSync(join(outside, "dist"), jump, "dir");
    expect(existsSync(join(root, "sentinel.txt"))).toBe(false);
    expect(() => rmSync(`${jump}/../sentinel.txt`, { recursive: true, force: true })).toThrow(/parent segment/);
    expect(kept()).toEqual(["keep", "keep"]);
  });
});
