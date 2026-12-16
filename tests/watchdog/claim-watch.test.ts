import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const readFile = vi.hoisted(() => ({ fn: undefined as undefined | ((...a: unknown[]) => unknown) }));
vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  return { ...fs, readFileSync: (...a: unknown[]) => (readFile.fn ?? fs.readFileSync)(...(a as Parameters<typeof fs.readFileSync>)) };
});

import { claimWatch } from "../../src/watchdog/wb-watch.js";

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), "emcp-cl-"));
  return { dir, lock: join(dir, "19524.lock") };
};
const ago = (file: string, s: number) => utimesSync(file, new Date(Date.now() - s * 1000), new Date(Date.now() - s * 1000));

describe("claimWatch", () => {
  it("an empty lock under 5 s old is a claim in progress: held, not taken over", async () => {
    const t = setup();
    writeFileSync(t.lock, "");
    expect(await claimWatch(t.dir, 19524, () => false, 101)).toEqual({ ok: false, by: 0 });
    expect(existsSync(t.lock)).toBe(true);
  });

  it("an older malformed lock is not evidence of a stale holder", async () => {
    for (const text of ["", "abc", "1e2", "4294967296"]) {
      const t = setup();
      writeFileSync(t.lock, text);
      ago(t.lock, 10);
      expect(await claimWatch(t.dir, 19524, () => false, 101), text).toEqual({ ok: false, by: 0 });
      expect(readFileSync(t.lock, "utf8")).toBe(text);
    }
  });

  it("a lock naming this very process (a reused PID of a dead watcher) is stale", async () => {
    const t = setup();
    writeFileSync(t.lock, "101");
    expect(await claimWatch(t.dir, 19524, () => true, 101)).toEqual({ ok: true });
  });

  it("the lock is read back after the write: a rival that replaced it wins, this claimer exits", async () => {
    const t = setup();
    const real = readFile.fn;
    readFile.fn = () => "102";
    try {
      expect(await claimWatch(t.dir, 19524, () => true, 101)).toEqual({ ok: false, by: 102 });
    } finally {
      readFile.fn = real;
    }
  });

  it("two claimers on a dead holder end with exactly one", async () => {
    const t = setup();
    writeFileSync(t.lock, "999");
    let first: ReturnType<typeof claimWatch> | undefined;
    const alive2 = (p: number) => {
      if (p === 999) first ??= claimWatch(t.dir, 19524, (q) => q !== 999, 101);
      return p === 101;
    };
    const second = await claimWatch(t.dir, 19524, alive2, 102);
    expect(await first).toEqual({ ok: true });
    expect(second).toEqual({ ok: false, by: 101 });
    expect(readFileSync(t.lock, "utf8")).toBe("101");
  });
});

describe("claimWatch, lock unreadable at the compare-and-delete re-read", () => {
  it("is held, not deleted: the stale lock stays for the next claim", async () => {
    const t = setup();
    writeFileSync(t.lock, "999");
    let reads = 0;
    const real = readFile.fn;
    readFile.fn = () => {
      if (++reads === 2) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return "999";
    };
    try {
      expect(await claimWatch(t.dir, 19524, () => false, 101)).toEqual({ ok: false, by: 0 });
    } finally {
      readFile.fn = real;
    }
    expect(reads).toBe(2);
    expect(existsSync(t.lock)).toBe(true);
  });
});
