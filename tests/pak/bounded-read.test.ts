import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePakIndex } from "../../src/pak/reader.js";
import { buildStack } from "../../src/pak/stack.js";
import { makeFakeStack } from "./fake-stack.js";
import { sparseFile } from "../helpers/sparse-file.js";
import { rmSync } from "../helpers/rm-tree.js";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { buildTestPak } from "./test-pak.js";

function damaged(content: string, compress: boolean, field: 0 | 4 | 8, value: number): PakVirtualFS {
  const name = "victim.txt";
  const pak = buildTestPak([{ path: `Dir/${name}`, content, compress }]);
  pak.writeUInt32LE(value, pak.lastIndexOf(Buffer.from(name)) + name.length + field);
  const file = join(mkdtempSync(join(tmpdir(), "emcp-badpak-")), "bad.pak");
  writeFileSync(file, pak);
  return PakVirtualFS.forPaks([file]);
}

const TEXT = "x".repeat(4000);

describe("pak reads are bounded by the index and the DATA chunk", () => {
  it("refuses a stored length past the DATA chunk before reading it", () => {
    expect(() => damaged(TEXT, false, 4, 0xfffffff0).readFile("Dir/victim.txt")).toThrow(/outside the DATA chunk/);
    expect(() => damaged(TEXT, false, 8, 0xfffffff0).readFile("Dir/victim.txt")).toThrow(/outside the DATA chunk|too large/);
    expect(() => damaged(TEXT, true, 0, 0xfffffff0).readFile("Dir/victim.txt")).toThrow(/outside the DATA chunk/);
  });

  it("refuses a stored size above the entry cap before allocating it", () => {
    expect(() => damaged(TEXT, true, 4, 0x60000000).readFile("Dir/victim.txt")).toThrow(/too large/);
  });

  it("refuses a decoded size above the entry cap without inflating", () => {
    expect(() => damaged(TEXT, true, 8, 0xfffffff0).readFile("Dir/victim.txt")).toThrow(/too large/);
  });

  it("stops inflating at the indexed size and requires the decoded size to match", () => {
    expect(() => damaged(TEXT, true, 8, 100).readFile("Dir/victim.txt")).toThrow(/decodes to more than|length/i);
    expect(() => damaged(TEXT, true, 8, 5000).readFile("Dir/victim.txt")).toThrow(/decodes to 4000 bytes, the index says 5000/);
  });

  it("stops walking a run of empty chunks", () => {
    const head = Buffer.alloc(20);
    head.write("FORM", 0);
    head.write("PAC1", 8);
    head.write("DATA", 12);
    const file = join(mkdtempSync(join(tmpdir(), "emcp-badpak-")), "zeros.pak");
    writeFileSync(file, Buffer.concat([head, Buffer.alloc(1024 * 1024)]));
    expect(() => parsePakIndex(file)).toThrow(/more than 64 chunks/);
    const heads = Buffer.alloc(12 + 8 * 1000);
    heads.write("FORM", 0);
    heads.write("PAC1", 8);
    for (let i = 0; i < 1000; i++) heads.write("HEAD", 12 + 8 * i);
    writeFileSync(file, heads);
    expect(() => parsePakIndex(file)).toThrow(/more than 64 chunks/);
    const ok = Buffer.alloc(12 + 8 * 65);
    ok.write("FORM", 0);
    ok.write("PAC1", 8);
    for (let i = 0; i < 63; i++) ok.write("HEAD", 12 + 8 * i);
    ok.write("DATA", 12 + 8 * 63);
    ok.write("FILE", 12 + 8 * 64);
    writeFileSync(file, ok);
    expect(() => parsePakIndex(file)).not.toThrow(/chunks/);
  });

  it("still reads an intact entry", () => {
    expect(damaged(TEXT, true, 8, 4000).readTextFile("Dir/victim.txt")).toBe(TEXT);
    expect(damaged(TEXT, false, 8, 4000).readTextFile("Dir/victim.txt")).toBe(TEXT);
  });

  it("does not read a 700 MB Workshop meta file while describing the addon", () => {
    const fake = makeFakeStack();
    try {
      sparseFile(join(fake.root, "workshop", "ModB_BBBBBBBBBBBBBBBB", "meta"), 700 * 1024 ** 2);
      const t0 = Date.now();
      expect(buildStack(fake.config, "ModB_BBBBBBBBBBBBBBBB").layers.at(-1)?.kind).toBe("workshop");
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      rmSync(fake.root, { recursive: true, force: true });
    }
  });
});
