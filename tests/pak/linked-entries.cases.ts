import { describe, it, expect, vi, afterAll, beforeEach } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTestPak, buildRdb } from "./test-pak.js";

const sys = vi.hoisted(() => ({ asLinks: new Set<string>(), read: [] as string[] }));
vi.mock("node:fs", async (orig) => {
  const m = await orig<typeof import("node:fs")>();
  const seen = <T extends (...a: never[]) => unknown>(f: T) => ((...a: Parameters<T>) => (sys.read.push(String(a[0])), f(...a))) as T;
  const lstatSync = ((...a: Parameters<typeof m.lstatSync>) => {
    const st = m.lstatSync(...a);
    return st && sys.asLinks.has(String(a[0])) ? Object.assign(Object.create(st), { isSymbolicLink: () => true, isFile: () => false }) : st;
  }) as typeof m.lstatSync;
  return { ...m, lstatSync, openSync: seen(m.openSync), readFileSync: seen(m.readFileSync) };
});

const { pakSig, rdbOf, vfsOf, makeLayer } = await import("../../src/pak/stack.js");
const { readLayerText } = await import("../../src/pak/text-store.js");

const root = mkdtempSync(join(tmpdir(), "emcp-linked-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  sys.asLinks.clear();
  sys.read = [];
});

let n = 0;
function addon() {
  const dir = join(root, `a${n++}`, "Mod");
  const outside = join(root, `a${n - 1}`, "outside");
  mkdirSync(dir, { recursive: true });
  mkdirSync(outside);
  const pak = (path: string) => buildTestPak([{ path, content: "class X {}\n", compress: false }]);
  writeFileSync(join(dir, "data.pak"), pak("Scripts/Game/Own.c"));
  writeFileSync(join(outside, "extra.pak"), pak("Scripts/Game/Extra.c"));
  writeFileSync(join(outside, "resourceDatabase.rdb"), buildRdb({ "Prefabs/Char.et": "1234567890ABCDEF" }));
  return { dir, outside, extra: join(dir, "extra.pak"), rdb: join(dir, "resourceDatabase.rdb") };
}
const files = (dir: string) => vfsOf(dir)!.allFilePaths().sort();
const guids = (dir: string) => [...rdbOf(dir).values()].map((e) => e.guid);
const opened = (...paths: string[]) => sys.read.filter((p) => paths.includes(p));

describe("pak and rdb entries that are links", () => {
  it("control: the same entries as ordinary files are read", () => {
    const a = addon();
    copyFileSync(join(a.outside, "extra.pak"), a.extra);
    copyFileSync(join(a.outside, "resourceDatabase.rdb"), a.rdb);
    expect(files(a.dir)).toEqual(["Scripts/Game/Extra.c", "Scripts/Game/Own.c"]);
    expect(guids(a.dir)).toEqual(["1234567890ABCDEF"]);
    expect(opened(a.extra, a.rdb).sort()).toEqual([a.extra, a.rdb].sort());
  });

  it("neither a linked pak nor a linked rdb is opened or read; the other pak still is (lstat reporting a link)", async () => {
    const a = addon();
    copyFileSync(join(a.outside, "extra.pak"), a.extra);
    copyFileSync(join(a.outside, "resourceDatabase.rdb"), a.rdb);
    sys.asLinks.add(a.extra);
    sys.asLinks.add(a.rdb);
    sys.read = [];
    expect(pakSig(a.dir).links).toEqual(["extra.pak"]);
    expect(files(a.dir)).toEqual(["Scripts/Game/Own.c"]);
    expect(guids(a.dir)).toEqual([]);
    const layer = makeLayer({ id: "Mod", guid: "ABCDEF0123456789", title: "Mod", source: "workshop", dir: a.dir }, 0);
    const dir = join(a.outside, "..", "store");
    const t = await readLayerText(layer, { dir, home: dirname(dir) });
    expect(t.paths).toEqual(["Scripts/Game/Own.c"]);
    expect(t.note).toBe("linked entries skipped: extra.pak");
    expect(opened(a.extra, a.rdb)).toEqual([]);
  });

  let canLink = true;
  try {
    const probe = join(root, "probe");
    writeFileSync(join(root, "probe-target"), "");
    symlinkSync(join(root, "probe-target"), probe, "file");
    unlinkSync(probe);
  } catch {
    canLink = false;
  }

  it.skipIf(!canLink)("a real file link is not opened, by its own name or its target's", () => {
    const a = addon();
    symlinkSync(join(a.outside, "extra.pak"), a.extra, "file");
    symlinkSync(join(a.outside, "resourceDatabase.rdb"), a.rdb, "file");
    expect(files(a.dir)).toEqual(["Scripts/Game/Own.c"]);
    expect(guids(a.dir)).toEqual([]);
    expect(opened(a.extra, a.rdb, join(a.outside, "extra.pak"), join(a.outside, "resourceDatabase.rdb"))).toEqual([]);
  });
});
