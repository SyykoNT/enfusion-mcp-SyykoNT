import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneProfiles } from "../../src/tools/game.js";
import { writeJsonReplacing } from "../../src/utils/instances.js";
import { downloadDocs } from "../../src/scraper/source-remote.js";

let root: string;
let outside: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "emcp-rd-"));
  outside = join(root, "outside");
  mkdirSync(join(outside, "inner"), { recursive: true });
  writeFileSync(join(outside, "inner", "sentinel.txt"), "keep");
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});
const kept = () => readFileSync(join(outside, "inner", "sentinel.txt"), "utf-8");

describe.runIf(process.platform === "win32")("Node's recursive delete and junctions", () => {
  it.each([
    ["rmSync", async (p: string) => rmSync(p, { recursive: true, force: true })],
    ["rm", async (p: string) => rm(p, { recursive: true, force: true })],
  ])("%s keeps the target of a junction inside the operand, and of the operand itself", async (_n, remove) => {
    const operand = join(root, "operand");
    mkdirSync(operand);
    symlinkSync(outside, join(operand, "jump"), "junction");
    await remove(operand);
    expect(existsSync(operand)).toBe(false);
    expect(kept()).toBe("keep");
    symlinkSync(outside, operand, "junction");
    await remove(operand);
    expect(existsSync(operand)).toBe(false);
    expect(kept()).toBe("keep");
  });
});

const stamps = Array.from({ length: 8 }, (_, i) => `20260101-00000${i}`);
const profiles = (dir: string) => {
  for (const s of stamps) {
    mkdirSync(join(dir, s), { recursive: true });
    writeFileSync(join(dir, s, "save.txt"), "keep");
  }
};

describe("pruneProfiles", () => {
  it("removes old profiles of a plain root, entering no junction inside one", () => {
    const game = join(root, "game");
    profiles(game);
    symlinkSync(outside, join(game, stamps[0], "jump"), "junction");
    expect(pruneProfiles(game, 5)).toEqual([]);
    expect(readdirSync(game)).toEqual(stamps.slice(3));
    expect(kept()).toBe("keep");
  });

  it.each([
    ["the root is a junction", (target: string) => (symlinkSync(target, join(root, "game"), "junction"), join(root, "game"))],
    ["the root is an ordinary folder beneath a junction", (target: string) => (symlinkSync(target, join(root, "jump"), "junction"), join(root, "jump", "game"))],
  ])("removes nothing when %s", (what, make) => {
    const target = join(root, "target");
    const real = what.endsWith("is a junction") ? target : join(target, "game");
    profiles(real);
    const game = make(target);
    expect(pruneProfiles(game, 5)).toEqual(stamps.slice(0, 3).map((s) => join(game, s)));
    expect(readdirSync(real)).toEqual(stamps);
  });
});

describe("the launch record's temp folder", () => {
  it.each(["the folder is a junction", "the folder is beneath a junction"])("nothing is made or removed when %s", (what) => {
    symlinkSync(outside, join(root, "jump"), "junction");
    const dir = what.endsWith("is a junction") ? join(root, "jump") : join(root, "jump", "inner");
    const before = readdirSync(outside, { recursive: true });
    expect(() => writeJsonReplacing(join(dir, "record.json"), {})).toThrow(/junction or symbolic link/);
    expect(readdirSync(outside, { recursive: true })).toEqual(before);
    expect(kept()).toBe("keep");
  });
});

describe("the docs download cache", () => {
  it.each(["the cache folder is a junction", "the cache folder is beneath a junction"])("is not deleted when %s", async (what) => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    symlinkSync(outside, join(root, "jump"), "junction");
    const cache = what.endsWith("is a junction") ? join(root, "jump") : join(root, "jump", "inner");
    await expect(downloadDocs("arma", cache)).rejects.toThrow(/is a junction or symbolic link, so .* is not deleted/);
    expect(fetched).not.toHaveBeenCalled();
    expect(kept()).toBe("keep");
  });
});
