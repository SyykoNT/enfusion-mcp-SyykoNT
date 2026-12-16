import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, openSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "../helpers/rm-tree.js";
import { sparseFile } from "../helpers/sparse-file.js";
import { tailLines, TAIL_SCAN_BYTES } from "../../src/utils/log-tail.js";

const dir = mkdtempSync(join(tmpdir(), "emcp-tail-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("tailLines reads the end of a log only", () => {
  it("gives the last lines, CRLF or LF, with the filter applied", () => {
    const f = join(dir, "a.log");
    writeFileSync(f, "one\r\ntwo (E)\r\nthree\nfour (E)\n");
    expect(tailLines(f, 2).lines).toEqual(["three", "four (E)"]);
    expect(tailLines(f, 10).lines).toEqual(["one", "two (E)", "three", "four (E)"]);
    expect(tailLines(f, 5, (ls) => ls.map((l) => l.includes("(E)"))).lines).toEqual(["two (E)", "four (E)"]);
  });

  it("drops the CR of a CRLF split by a read chunk boundary", () => {
    const f = join(dir, "crlf.log");
    const head = "y".repeat(1024 * 1024 - 6);
    writeFileSync(f, `${head}\r\nMATCH\r\n${"z".repeat(10)}\r\n`);
    expect(tailLines(f, 3).lines).toEqual([head, "MATCH", "z".repeat(10)]);
    const g = join(dir, "crlf2.log");
    writeFileSync(g, `MATCH\r\n${"z".repeat(1024 * 1024 - 1)}\n`);
    expect(tailLines(g, 2).lines[0]).toBe("MATCH");
  });

  it("joins a line that spans two read chunks", () => {
    const f = join(dir, "b.log");
    const long = "x".repeat(1_500_000);
    writeFileSync(f, `head\n${long}\ntail\n`);
    expect(tailLines(f, 3).lines).toEqual(["head", long, "tail"]);
  });

  it("answers in under 2 s from a 2 GB log and says how far it looked when a filter finds too few", () => {
    const f = sparseFile(join(dir, "huge.log"), 2 * 1024 **3);
    try {
      const fd = openSync(f, "r+");
      writeSync(fd, Buffer.from("\nlast line (E)\n"), 0, 15, 2 * 1024 ** 3 - 15);
      closeSync(fd);
      const mem = process.memoryUsage().rss;
      const t0 = Date.now();
      const r = tailLines(f, 2);
      expect(r.lines.at(-1)).toBe("last line (E)");
      const filtered = tailLines(f, 5, (ls) => ls.map((l) => l.includes("(E)")));
      expect(filtered.lines).toEqual(["last line (E)"]);
      expect(filtered.scanned).toBe(TAIL_SCAN_BYTES);
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(process.memoryUsage().rss - mem).toBeLessThan(512 * 1024 * 1024);
    } finally {
      rmSync(f, { force: true });
    }
  });
});
