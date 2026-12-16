import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../scripts/check-dist.mjs", import.meta.url));
const refusal = (path: string) => `REFUSED dist holds a link: ${path} (run npm run clean when no client uses this folder)`;

const canFileSymlink = (() => {
  const dir = mkdtempSync(join(tmpdir(), "check-dist-probe-"));
  try {
    symlinkSync(join(dir, "target"), join(dir, "link"), "file");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe("scripts/check-dist.mjs", () => {
  let root: string, clone: string, outside: string, sentinel: string, before: string;
  const links: string[] = [];
  const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const put = (path: string, text = "x") => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };
  const link = (target: string, path: string, type: "junction" | "file") => {
    symlinkSync(target, path, type);
    links.push(path);
  };
  const run = () => {
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: clone, encoding: "utf-8" });
    return { code: r.status, lines: (r.stdout + r.stderr).split(/\r?\n/).filter(Boolean) };
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "check-dist-"));
    clone = join(root, "clone");
    outside = join(root, "outside");
    sentinel = join(outside, "sentinel.txt");
    put(sentinel, "keep me");
    before = hash(sentinel);
    mkdirSync(clone);
  });
  afterEach(() => {
    for (const path of links.splice(0)) unlinkSync(path);
    rmSync(root, { recursive: true, force: true });
  });

  it("K7a refuses a build-info.json hard-linked to a file outside", () => {
    mkdirSync(join(clone, "dist"));
    linkSync(sentinel, join(clone, "dist", "build-info.json"));
    expect(run()).toEqual({ code: 1, lines: [refusal("dist/build-info.json")] });
    expect(hash(sentinel)).toBe(before);
  });

  it("K7b refuses a hard link deep in dist and names it", () => {
    put(join(clone, "dist", "index.js"));
    mkdirSync(join(clone, "dist", "tools"));
    linkSync(sentinel, join(clone, "dist", "tools", "x.js"));
    expect(run()).toEqual({ code: 1, lines: [refusal("dist/tools/x.js")] });
    expect(hash(sentinel)).toBe(before);
    expect(readFileSync(join(clone, "dist", "index.js"), "utf-8")).toBe("x");
  });

  it("K7c refuses a junction folder in dist without entering it", () => {
    mkdirSync(join(clone, "dist"));
    linkSync(sentinel, join(outside, "second-name.txt"));
    link(outside, join(clone, "dist", "jump"), "junction");
    expect(run()).toEqual({ code: 1, lines: [refusal("dist/jump")] });
    expect(hash(sentinel)).toBe(before);
  });

  it.skipIf(!canFileSymlink)("K7c refuses a symbolic link file in dist", () => {
    mkdirSync(join(clone, "dist"));
    link(sentinel, join(clone, "dist", "x.js"), "file");
    expect(run()).toEqual({ code: 1, lines: [refusal("dist/x.js")] });
    expect(hash(sentinel)).toBe(before);
  });

  it("K7d refuses a dist that is itself a junction", () => {
    link(outside, join(clone, "dist"), "junction");
    expect(run()).toEqual({ code: 1, lines: [refusal("dist")] });
    expect(hash(sentinel)).toBe(before);
  });

  it("K7e refuses a dist that is a plain file", () => {
    put(join(clone, "dist"));
    expect(run()).toEqual({ code: 1, lines: [refusal("dist")] });
    expect(hash(sentinel)).toBe(before);
  });

  it("K7f passes silently on plain files and folders, and on no dist", () => {
    expect(run()).toEqual({ code: 0, lines: [] });
    put(join(clone, "dist", "index.js"));
    put(join(clone, "dist", "tools", "x.js"));
    expect(run()).toEqual({ code: 0, lines: [] });
    expect(hash(sentinel)).toBe(before);
  });

  it("names only the first 10 links", () => {
    mkdirSync(join(clone, "dist"));
    for (let i = 0; i < 12; i++) linkSync(sentinel, join(clone, "dist", `f${i}.js`));
    const r = run();
    expect(r.code).toBe(1);
    expect(r.lines).toHaveLength(10);
    expect(hash(sentinel)).toBe(before);
  });
});
