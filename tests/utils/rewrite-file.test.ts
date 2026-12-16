import { describe, it, expect, vi } from "vitest";
import { linkSync, statSync, symlinkSync, truncateSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createNewFiles, overwriteInPlace, rewriteFile } from "../../src/utils/rewrite-file.js";
import { homeReplace } from "../../src/utils/held-files.js";

const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  return { ...fs, writeSync: ((...a: Parameters<typeof fs.writeSync>) => {
    if (disk.full) { disk.full = false; throw new Error("ENOSPC"); }
    return fs.writeSync(...a);
  }) as typeof fs.writeSync };
});

const root = mkdtempSync(join(tmpdir(), "emcp-rw-"));

describe("rewriteFile", () => {
  it("replaces the whole content", () => {
    const f = join(root, "short.txt");
    writeFileSync(f, "old content that is longer");
    expect(rewriteFile(f, "hello world")).toBe(11);
    expect(readFileSync(f, "utf-8")).toBe("hello world");
  });

  it("reads line endings across a chunk boundary", () => {
    const f = join(root, "big.txt");
    writeFileSync(f, "x".repeat(65535) + "\r\n" + "y\r\n");
    rewriteFile(f, "a\nb\n");
    expect(readFileSync(f, "latin1")).toBe("a\r\nb\r\n");
  });

  it("refuses a hard-linked file, also through homeReplace outside the data folder", ({ skip }) => {
    const a = join(root, "a.json"), b = join(root, "b.json");
    writeFileSync(a, "keep");
    try { linkSync(a, b); } catch { skip(); }
    expect(() => rewriteFile(b, "x")).toThrow(/second hard link/);
    expect(() => homeReplace(b, "x")).toThrow(/second hard link/);
    expect(readFileSync(a, "utf-8")).toBe("keep");
  });
});

describe("createNewFiles", () => {
  it("names every file it created when a later one fails", () => {
    const first = join(root, "first.txt");
    expect(() => createNewFiles([[first, "1"], [join(root, "missing", "second.txt"), "2"]])).toThrow(/left in place: .*first\.txt/);
    expect(existsSync(first)).toBe(true);
  });
});

describe("overwriteInPlace", () => {
  it("puts the old content back when the write fails", () => {
    const f = join(root, "full.json");
    writeFileSync(f, "old content");
    disk.full = true;
    expect(() => overwriteInPlace(f, "new")).toThrow(/ENOSPC/);
    expect(readFileSync(f, "utf-8")).toBe("old content");
    overwriteInPlace(f, "new");
    expect(readFileSync(f, "utf-8")).toBe("new");
  });

  it("empties a file without reading it, whatever its size", () => {
    const f = join(root, "install.log");
    writeFileSync(f, "");
    truncateSync(f, 2 ** 31);
    overwriteInPlace(f, "");
    expect(statSync(f).size).toBe(0);
  });

  it("refuses a symbolic link and leaves its target alone", ({ skip }) => {
    const target = join(root, "notes.txt"), link = join(root, "server.json");
    writeFileSync(target, "notes");
    try { symlinkSync(target, link, "file"); } catch { skip(); }
    expect(() => overwriteInPlace(link, "x")).toThrow(/Refused/);
    expect(readFileSync(target, "utf-8")).toBe("notes");
  });
});
