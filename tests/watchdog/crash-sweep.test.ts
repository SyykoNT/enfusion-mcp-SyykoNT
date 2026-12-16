import { afterAll, describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCrashFolders, sweepLine } from "../../src/watchdog/crash-sweep.js";
import { readWatchState, sweepCrashes } from "../../src/watchdog/wb-watch.js";
import { copyCrashFiles } from "../../src/watchdog/auth.js";
import { heldSeam } from "../../src/utils/held-files.js";
import { caseSensitiveDir } from "../helpers/case-sensitive-dir.js";

const profile = vi.hoisted(() => ({ home: "" }));
vi.mock("../../src/config.js", async (original) => ({
  ...await original<typeof import("../../src/config.js")>(),
  get MCP_HOME() { return profile.home; },
}));

const HEADER = "---------------------------------------------\r\nLog C:\\Users\\user\\Documents\\My Games\\ArmaReforgerWorkbench\\logs\\logs_2026-11-01_10-00-00\\crash.log started at 2026-11-01 10:02:00 (2026-11-01 15:02:00 UTC)\r\n\r\n\r\n\r\n";
const LEAK_ENTRY = "------------------------------------\r\n31.10 2026 09:32:55\r\nAssertion failed\r\n\r\nLine: 1287\r\n\r\nReason: Resources are leaking! Check log!\r\n";
const OOW_ENTRY = "------------------------------------\r\n31.10 2026 09:40:01\r\nAssertion failed\r\n\r\nLine: 77\r\n\r\nReason: Entity out of world bounds\r\n";
const AIWORLD_ENTRY = "------------------------------------\r\n24.10 2026 14:48:30\r\nAssertion failed\r\n\r\nProgram: C:\\Game\\Workbench\\Workbench.exe\r\nFile: E:\\build\\AIWorld.cpp\r\nLine: 890\r\n\r\nReason: This is not the only AIWorld that is present in the world! Make sure You know what You are doing\r\n";
const UNHANDLED_ENTRY = "------------------------------------\r\n26.10 2026 16:59:06\r\nUnhandled exception\r\n\r\nProgram: C:\\Game\\Workbench\\Workbench.exe\r\nReason: Access violation. Illegal read by 0x7ff786855576 at 0xffffffffffffffff\r\n\r\n[zlibVersion]: ??? addr:0x7ff787c02929\r\n";
const LEAK = HEADER + LEAK_ENTRY;
const OUT_OF_WORLD = HEADER + OOW_ENTRY;
const CRASHED = HEADER + UNHANDLED_ENTRY;
const name = (h: number, m = 0, s = 0) => `logs_2026-11-01_${String(h).padStart(2, "0")}-${String(m).padStart(2, "0")}-${String(s).padStart(2, "0")}`;
const startMs = (h: number) => new Date(2026, 10, 1, h, 0, 0).getTime();

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function setup() {
  const root = mkdtempSync(join(tmpdir(), "emcp-cs-"));
  roots.push(root);
  profile.home = join(root, ".enfusion-mcp");
  expect(root.startsWith(tmpdir())).toBe(true);
  const logs = join(root, "logs");
  const dest = join(root, "Crash Logs");
  mkdirSync(logs);
  const folder = (n: string, files: Record<string, string | Buffer>) => {
    mkdirSync(join(logs, n), { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(join(logs, n, f), text);
    return join(logs, n);
  };
  return { root, logs, dest, folder };
}

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
const hashes = (dir: string) => Object.fromEntries(walk(dir).map((p) => [p, createHash("sha256").update(readFileSync(p)).digest("hex")]));
const listing = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort() : []);
const win = process.platform === "win32";

describe("crash output guard", () => {
  it("I2: keeps the resolved outside root through existing ancestors and refuses a dangling link", async () => {
    const t = setup();
    const src = t.folder(name(10), { "a.mdmp": "dump" });
    const outside = join(t.root, "outside");
    const alias = join(t.root, "alias");
    mkdirSync(outside);
    symlinkSync(outside, alias, "junction");
    const result = await copyCrashFiles(src, join(alias, "new"), "", 0, "run");
    expect(result.dir).toBe(join(outside, "new", "run"));
    expect(result.copied).toEqual([{ name: "a.mdmp", size: 4 }]);
    const gone = join(t.root, "gone");
    const dangling = join(t.root, "dangling");
    symlinkSync(gone, dangling, "junction");
    const refused = await copyCrashFiles(src, join(dangling, "new"), "", 0, "run");
    expect(refused.copied).toEqual([]);
    expect(refused.missing[0]).toContain("cannot be made");
    expect(existsSync(gone)).toBe(false);
  });

  it.skipIf(!win)("I3: treats a case-distinct sibling as outside", async (ctx) => {
    const t = setup();
    const cased = caseSensitiveDir();
    if (!cased.folder) return ctx.skip(cased.reason);
    profile.home = join(cased.folder, ".enfusion-mcp");
    const sibling = join(cased.folder, ".ENFUSION-MCP");
    mkdirSync(profile.home);
    mkdirSync(sibling);
    const src = t.folder(name(10), { "a.mdmp": "dump" });
    expect((await copyCrashFiles(src, sibling, "", 0, "run")).copied).toEqual([{ name: "a.mdmp", size: 4 }]);
    expect(listing(profile.home)).toEqual([]);
  });

  it.skipIf(!win)("I3: trusts a linked profile above MCP home", async () => {
    const t = setup();
    const src = t.folder(name(10), { "a.mdmp": "dump" });
    const alias = join(t.root, "profile-link");
    const actual = join(t.root, "real-profile");
    mkdirSync(actual);
    symlinkSync(actual, alias, "junction");
    profile.home = join(alias, ".enfusion-mcp");
    expect((await copyCrashFiles(src, join(profile.home, "crashes"), "", 0, "run")).copied).toEqual([{ name: "a.mdmp", size: 4 }]);
    expect(readFileSync(join(actual, ".enfusion-mcp", "crashes", "run", "a.mdmp"), "utf8")).toBe("dump");
  });

  it.for(["empty", "nonempty", "replaced", "foreign", "unavailable"])("I5: a failed sweep only releases its own held empty name (%s)", async (kind, ctx) => {
    if (!win && kind !== "unavailable") return ctx.skip("requires held Windows folder operations");
    const t = setup();
    const root = join(profile.home, "crashes");
    const run = join(root, name(10));
    const src = t.folder(name(10), {});
    mkdirSync(join(src, "bad.mdmp"));
    ctx.onTestFinished(() => { heldSeam.before = undefined; heldSeam.looks = undefined; });
    if (kind === "unavailable") heldSeam.looks = true;
    if (kind === "foreign") {
      heldSeam.before = (c) => { if (c.op === "make") mkdirSync(run); };
    } else if (kind === "replaced" || kind === "nonempty") {
      heldSeam.before = (c) => {
        if (c.op !== "remove") return;
        if (kind === "replaced") {
          renameSync(run, `${run}-earlier`);
          mkdirSync(run);
        } else writeFileSync(join(run, "keep.txt"), "keep");
      };
    }
    const result = await saveCrashFolders(t.logs, root);
    expect(result.saved).toEqual([]);
    expect(result.errors.some((err) => err.includes("bad.mdmp"))).toBe(true);
    expect(existsSync(run)).toBe(kind !== "empty");
    if (kind === "nonempty") expect(readFileSync(join(run, "keep.txt"), "utf8")).toBe("keep");
    if (kind === "replaced") expect(existsSync(`${run}-earlier`)).toBe(true);
    if (kind === "empty") {
      rmSync(join(src, "bad.mdmp"), { recursive: true });
      writeFileSync(join(src, "bad.mdmp"), "retry");
      expect((await saveCrashFolders(t.logs, root)).saved).toEqual([{ folder: name(10), dest: run }]);
    }
  });

  it.skipIf(!win)("I6: stages a multi-chunk and an empty dump; a shortened transfer publishes nothing", async (ctx) => {
    const t = setup();
    const dest = join(profile.home, "crashes");
    const dump = Buffer.alloc(1024 * 1024 + 9, 0x57);
    dump[dump.length - 1] = 0x22;
    const src = t.folder(name(10), { "a.mdmp": dump, "z.mdmp": "" });
    let fills = 0, digest = false;
    heldSeam.before = (c) => { if (c.op === "fill") fills++; if (c.op === "inspect" && c.digest) digest = true; };
    ctx.onTestFinished(() => { heldSeam.before = undefined; });
    expect((await saveCrashFolders(t.logs, dest)).errors).toEqual([]);
    const saved = join(dest, name(10));
    expect(fills).toBeGreaterThan(1);
    expect(statSync(join(saved, "a.mdmp")).size).toBe(dump.length);
    expect(hashes(saved)[join(saved, "a.mdmp")]).toBe(createHash("sha256").update(dump).digest("hex"));
    expect(statSync(join(saved, "z.mdmp")).size).toBe(0);
    expect((await saveCrashFolders(t.logs, dest)).saved).toEqual([]);
    expect(digest).toBe(true);
    dump[dump.length - 1] ^= 1;
    writeFileSync(join(src, "a.mdmp"), dump);
    expect((await saveCrashFolders(t.logs, dest)).saved).toEqual([{ folder: name(10), dest: `${saved}_2` }]);

    heldSeam.before = (c) => {
      if (c.op !== "fill") return;
      heldSeam.before = undefined;
      truncateSync(join(src, "a.mdmp"), 1);
    };
    const failed = await copyCrashFiles(src, dest, "", 0, "short");
    expect(failed.copied).toEqual([{ name: "z.mdmp", size: 0 }]);
    expect(failed.missing.join()).toContain("source file changed size");
    expect(listing(join(dest, "short"))).toEqual(["z.mdmp"]);
  });
});

describe("saveCrashFolders", () => {
  it("copies a folder with a dump and one with an Unhandled exception entry; skips hang-dump-only, assert-only and empty ones; sources stay byte-identical", async () => {
    const t = setup();
    t.folder(name(10), { "crash_1.mdmp": "dump-a", "crash.log": LEAK, "console.log": "c", "error.log": "e", "script.log": "s" });
    t.folder(name(11), { "FREEZE_x.mdmp": "hang", "console.log": "c2" });
    t.folder(name(12), { "crash.log": LEAK, "console.log": "c3" });
    t.folder(name(13), { "crash.log": HEADER + UNHANDLED_ENTRY + LEAK_ENTRY, "console.log": "c4" });
    t.folder(name(14), { "console.log": "c5" });
    const before = hashes(t.logs);
    const r = await saveCrashFolders(t.logs, t.dest);
    expect(r.saved.map((s) => s.folder).sort()).toEqual([name(10), name(13)]);
    expect(r.errors).toEqual([]);
    expect(listing(t.dest)).toEqual([name(10), name(13)]);
    expect(listing(join(t.dest, name(10)))).toEqual(["console.log", "crash.log", "crash_1.mdmp", "error.log", "script.log"]);
    expect(listing(join(t.dest, name(13)))).toEqual(["console.log", "crash.log"]);
    expect(hashes(t.logs)).toEqual(before);
    expect(sweepLine(r, t.dest)).toBe(`Saved 2 crash folder(s) to ${t.dest}`);
  });

  it.each([
    ["an Unhandled exception entry", { "crash.log": CRASHED }, true],
    ["a dump that is not a FREEZE dump", { "ArmaReforgerWorkbenchSteamDiag_2026-10-24_03-11-58.mdmp": "dump" }, true],
    ["only FREEZE dumps", { "FREEZE_a.mdmp": "hang", "freeze_b.MDMP": "hang" }, false],
    ["only the leak assert", { "crash.log": LEAK }, false],
    ["only an Entity out of world bounds assert", { "crash.log": OUT_OF_WORLD }, false],
    ["only an AIWorld assert", { "crash.log": HEADER + AIWORLD_ENTRY }, false],
    ["only the header block", { "crash.log": HEADER }, false],
    ["the leak assert and an Unhandled exception entry", { "crash.log": HEADER + LEAK_ENTRY + UNHANDLED_ENTRY + LEAK_ENTRY }, true],
    ["a FREEZE dump and an Unhandled exception entry", { "FREEZE_a.mdmp": "hang", "crash.log": CRASHED }, true],
    ["a FREEZE dump, a leak assert and a non-FREEZE dump", { "FREEZE_a.mdmp": "hang", "crash.log": LEAK, "b.mdmp": "dump" }, true],
  ] as [string, Record<string, string>, boolean][])("a folder with %s is saved or skipped as listed", async (_what, files, saved) => {
    const t = setup();
    t.folder(name(10), { ...files, "console.log": "c" });
    expect((await saveCrashFolders(t.logs, t.dest)).saved.map((s) => s.folder)).toEqual(saved ? [name(10)] : []);
    if (saved) expect(listing(join(t.dest, name(10)))).toEqual(["console.log", ...Object.keys(files)].sort());
    else expect(existsSync(t.dest)).toBe(false);
  });

  it("a folder already saved (a <stamp>_<pid> copy holding all its files) is not copied; a second sweep copies nothing", async () => {
    const t = setup();
    t.folder(name(10), { "crash.log": HEADER + LEAK_ENTRY + UNHANDLED_ENTRY, "console.log": "c" });
    t.folder(name(11), { "a.mdmp": "first", "b.mdmp": "second" });
    t.folder(name(12), { "crash.log": HEADER + LEAK_ENTRY + UNHANDLED_ENTRY, "console.log": "c" });
    mkdirSync(join(t.dest, "20261101_100500_4242"), { recursive: true });
    writeFileSync(join(t.dest, "20261101_100500_4242", "crash.log"), HEADER + LEAK_ENTRY + UNHANDLED_ENTRY);
    writeFileSync(join(t.dest, "20261101_100500_4242", "console.log"), "c");
    mkdirSync(join(t.dest, "20261101_110500_77"), { recursive: true });
    writeFileSync(join(t.dest, "20261101_110500_77", "a.mdmp"), "first");
    writeFileSync(join(t.dest, "20261101_110500_77", "b.mdmp"), "second");
    const first = await saveCrashFolders(t.logs, t.dest);
    expect(first.saved).toEqual([]);
    t.folder(name(13), { "crash.log": CRASHED });
    const second = await saveCrashFolders(t.logs, t.dest);
    expect(second.saved.map((s) => s.folder)).toEqual([name(13)]);
    expect((await saveCrashFolders(t.logs, t.dest)).saved).toEqual([]);
    expect(listing(t.dest)).toEqual(["20261101_100500_4242", "20261101_110500_77", name(13)]);
  });

  it("a copy folder that misses one of the files (a dump that failed to copy) does not count as saved: the folder is copied again as _2", async () => {
    const t = setup();
    t.folder(name(10), { "a.mdmp": "first", "b.mdmp": "second", "console.log": "c" });
    mkdirSync(join(t.dest, name(10)), { recursive: true });
    writeFileSync(join(t.dest, name(10), "a.mdmp"), "first");
    writeFileSync(join(t.dest, name(10), "console.log"), "c");
    const r = await saveCrashFolders(t.logs, t.dest);
    expect(r.saved.map((s) => s.dest)).toEqual([join(t.dest, `${name(10)}_2`)]);
    expect(listing(join(t.dest, `${name(10)}_2`))).toEqual(["a.mdmp", "b.mdmp", "console.log"]);
    expect((await saveCrashFolders(t.logs, t.dest)).saved).toEqual([]);
  });

  it("a copy with every file but one of a different size is not saved: a longer console.log, a shorter b.mdmp; each gets _2", async () => {
    const t = setup();
    t.folder(name(10), { "crash.log": OUT_OF_WORLD, "a.mdmp": "first", "console.log": "console, then more lines" });
    t.folder(name(11), { "crash.log": HEADER + LEAK_ENTRY + UNHANDLED_ENTRY, "a.mdmp": "first", "b.mdmp": "second dump, finished" });
    const copy = (n: string, files: Record<string, string>) => {
      mkdirSync(join(t.dest, n), { recursive: true });
      for (const [f, text] of Object.entries(files)) writeFileSync(join(t.dest, n, f), text);
    };
    copy(name(10), { "crash.log": OUT_OF_WORLD, "a.mdmp": "first", "console.log": "console" });
    copy(name(11), { "crash.log": HEADER + LEAK_ENTRY + UNHANDLED_ENTRY, "a.mdmp": "first", "b.mdmp": "second" });
    const r = await saveCrashFolders(t.logs, t.dest);
    expect(r.saved.map((s) => s.dest).sort()).toEqual([join(t.dest, `${name(10)}_2`), join(t.dest, `${name(11)}_2`)]);
    expect(readFileSync(join(t.dest, `${name(11)}_2`, "b.mdmp"), "utf-8")).toBe("second dump, finished");
    expect((await saveCrashFolders(t.logs, t.dest)).saved).toEqual([]);
  });

  it("two copy folders that only together hold every file do not count as saved", async () => {
    const t = setup();
    t.folder(name(10), { "crash.log": OUT_OF_WORLD, "a.mdmp": "first", "b.mdmp": "second" });
    for (const [n, dump] of [["20261101_100500_4242", "a.mdmp"], [name(10), "b.mdmp"]]) {
      mkdirSync(join(t.dest, n), { recursive: true });
      writeFileSync(join(t.dest, n, "crash.log"), OUT_OF_WORLD);
      writeFileSync(join(t.dest, n, dump), dump === "a.mdmp" ? "first" : "second");
    }
    const r = await saveCrashFolders(t.logs, t.dest);
    expect(r.saved.map((s) => s.dest)).toEqual([join(t.dest, `${name(10)}_2`)]);
    expect(listing(join(t.dest, `${name(10)}_2`))).toEqual(["a.mdmp", "b.mdmp", "crash.log"]);
  });

  it("a file unreadable on every sweep is reported each time; the rest is copied once and later sweeps save nothing", async () => {
    const t = setup();
    t.folder(name(10), { "b.mdmp": "dump-b", "console.log": "c" });
    mkdirSync(join(t.logs, name(10), "a.mdmp"));
    const runs = [];
    for (let i = 0; i < 5; i++) runs.push(await saveCrashFolders(t.logs, t.dest));
    expect(listing(t.dest)).toEqual([name(10)]);
    expect(listing(join(t.dest, name(10)))).toEqual(["b.mdmp", "console.log"]);
    expect(runs[0].saved.map((s) => s.folder)).toEqual([name(10)]);
    for (const r of runs.slice(1)) {
      expect(r.saved).toEqual([]);
      expect(sweepLine(r, t.dest)).toBeUndefined();
    }
    for (const r of runs) {
      expect(r.errors).toHaveLength(1);
      expect(r.errors[0].startsWith(`${name(10)}: a.mdmp unreadable (`)).toBe(true);
    }
  });

  it("a file that keeps growing (no running Workbench seen) gets at most 3 copies, then one error per sweep", async () => {
    const t = setup();
    const stateDir = join(t.root, "watch");
    mkdirSync(stateDir);
    const src = t.folder(name(10), { "x.mdmp": "dump", "console.log": "c" });
    const runs = [];
    for (let i = 0; i < 5; i++) {
      runs.push(await sweepCrashes(t.logs, t.dest, stateDir, { pids: () => [] }));
      appendFileSync(join(src, "console.log"), " more");
    }
    expect(listing(t.dest)).toEqual([name(10), `${name(10)}_2`, `${name(10)}_3`]);
    expect(runs.slice(0, 3).map((r) => [r.saved.length, r.errors.length])).toEqual([[1, 0], [1, 0], [1, 0]]);
    for (const r of runs.slice(3)) {
      expect(r.saved).toEqual([]);
      expect(sweepLine(r, t.dest)).toBeUndefined();
      expect(r.errors).toEqual([`${name(10)}: not saved after 3 copies: console.log size changed`]);
    }
  });

  it("after 3 copies that each missed a file, the error names that file as unreadable", async () => {
    const t = setup();
    t.folder(name(10), { "a.mdmp": "dump", "console.log": "c" });
    for (const n of [name(10), `${name(10)}_2`, `${name(10)}_3`]) {
      mkdirSync(join(t.dest, n), { recursive: true });
      writeFileSync(join(t.dest, n, "a.mdmp"), "dump");
    }
    const r = await saveCrashFolders(t.logs, t.dest);
    expect(r).toEqual({ saved: [], errors: [`${name(10)}: not saved after 3 copies: console.log unreadable`], capped: false });
    expect(listing(t.dest)).toHaveLength(3);
  });

  it("a name clash gets _2 and then _3, and the folder already there is not touched", async () => {
    const t = setup();
    t.folder(name(10), { "crash.log": CRASHED, "console.log": "new" });
    for (const clash of [name(10), `${name(10)}_2`]) {
      mkdirSync(join(t.dest, clash), { recursive: true });
      writeFileSync(join(t.dest, clash, "crash.log"), `other ${clash}`);
    }
    const r = await saveCrashFolders(t.logs, t.dest);
    expect(r.saved.map((s) => s.dest)).toEqual([join(t.dest, `${name(10)}_3`)]);
    expect(readFileSync(join(t.dest, `${name(10)}_3`, "console.log"), "utf-8")).toBe("new");
    expect(readFileSync(join(t.dest, name(10), "crash.log"), "utf-8")).toBe(`other ${name(10)}`);
    expect(readFileSync(join(t.dest, `${name(10)}_2`, "crash.log"), "utf-8")).toBe(`other ${name(10)}_2`);
  });

  it("an unreadable file is listed in errors and the sweep goes on", async () => {
    const t = setup();
    mkdirSync(join(t.logs, name(10), "crash.log"), { recursive: true });
    t.folder(name(11), { "a.mdmp": "dump" });
    mkdirSync(join(t.logs, name(11), "console.log"));
    t.folder(name(12), { "b.mdmp": "dump-b", "console.log": "ok" });
    const r = await saveCrashFolders(t.logs, t.dest);
    expect(r.saved.map((s) => s.folder).sort()).toEqual([name(11), name(12)]);
    expect(r.errors.some((e) => e.startsWith(`${name(10)}:`))).toBe(true);
    expect(r.errors.some((e) => e.startsWith(`${name(11)}:`) && e.includes("console.log"))).toBe(true);
    expect(listing(join(t.dest, name(12)))).toEqual(["b.mdmp", "console.log"]);
    expect(listing(t.dest)).not.toContain(name(10));
  });

  it("the time cap stops a sweep and says so; the next sweep continues with the folders left", async () => {
    const t = setup();
    for (const h of [10, 11, 12]) t.folder(name(h), { "a.mdmp": `dump ${h}` });
    let clock = 0;
    const capped = await saveCrashFolders(t.logs, t.dest, { now: () => (clock += 3000), capMs: 5000 });
    expect(capped.capped).toBe(true);
    expect(capped.saved.map((s) => s.folder)).toEqual([name(12), name(11)]);
    expect(sweepLine(capped, t.dest)).toContain("time cap reached");
    const next = await saveCrashFolders(t.logs, t.dest);
    expect(next.capped).toBe(false);
    expect(next.saved.map((s) => s.folder)).toEqual([name(10)]);
    expect(listing(t.dest)).toEqual([name(10), name(11), name(12)]);
  });

  it("nothing is written when there is nothing to save, and a missing logs root is not an error", async () => {
    const t = setup();
    t.folder(name(10), { "console.log": "c" });
    expect((await saveCrashFolders(t.logs, t.dest)).saved).toEqual([]);
    expect(existsSync(t.dest)).toBe(false);
    expect(await saveCrashFolders(join(t.root, "no-such-logs"), t.dest)).toEqual({ saved: [], errors: [], capped: false });
    expect(sweepLine({ saved: [], errors: [], capped: false }, t.dest)).toBeUndefined();
  });

  it("ignores a folder that is not named like a Workbench log folder", async () => {
    const t = setup();
    t.folder("my_notes", { "a.mdmp": "dump" });
    expect((await saveCrashFolders(t.logs, t.dest)).saved).toEqual([]);
  });
});

describe("sweepCrashes skips running Workbenches", () => {
  function live() {
    const t = setup();
    const stateDir = join(t.root, "watch");
    mkdirSync(stateDir);
    const own = t.folder(name(10), { "a.mdmp": "dump-own", "crash.log": OUT_OF_WORLD });
    const older = t.folder(name(8), { "b.mdmp": "dump-old" });
    return { ...t, stateDir, own, older };
  }
  const valid = { watcherPid: 4243, owned: false, autoRecover: false, since: 1, updated: 1, dismiss: "never", lastLines: [], actions: [] };
  const noProcs = { pids: () => [] as number[] };

  it.each(["typed", "legacy"])("protects the %s watcher log until its PID is verified absent", async (kind) => {
    const t = live();
    writeFileSync(join(t.stateDir, "4242.json"), JSON.stringify({
      ...(kind === "typed" ? valid : {}), pid: 4242, state: "ok", logDir: t.own,
    }));
    expect(readWatchState(t.stateDir, 4242).kind).toBe(kind === "typed" ? "record" : "malformed");
    expect((await sweepCrashes(t.logs, t.dest, t.stateDir, { ...noProcs, alive: () => true })).saved.map((s) => s.folder)).toEqual([name(8)]);
    expect(listing(t.dest)).toEqual([name(8)]);
    expect((await sweepCrashes(t.logs, t.dest, t.stateDir, { ...noProcs, alive: () => false })).saved.map((s) => s.folder)).toEqual([name(10)]);
    expect(listing(t.dest)).toEqual([name(10), name(8)].sort());
  });

  it("an exited state is not live even when its PID answers", async () => {
    const t = live();
    writeFileSync(join(t.stateDir, "4242.json"), JSON.stringify({ ...valid, pid: 4242, state: "exited", logDir: t.own }));
    expect((await sweepCrashes(t.logs, t.dest, t.stateDir, { ...noProcs, alive: () => true })).saved.map((s) => s.folder)).toEqual([name(10), name(8)]);
  });

  it("a legacy terminal label and failed PID query cannot drop a protective exclusion", async () => {
    const t = live();
    writeFileSync(join(t.stateDir, "4242.json"), JSON.stringify({ pid: 4242, state: "exited", logDir: t.own }));
    const alive = () => { throw new Error("PID query failed"); };
    expect((await sweepCrashes(t.logs, t.dest, t.stateDir, { ...noProcs, alive })).saved.map((s) => s.folder)).toEqual([name(8)]);
  });

  it.each(["invalid JSON", "missing path", "relative path", "wrong PID", "unreadable entry", "unreadable directory"])(
    "refuses a sweep on %s without proof that the run ended",
    async (kind) => {
      const t = live();
      const file = join(t.stateDir, "4242.json");
      let stateDir = t.stateDir;
      if (kind === "unreadable entry") mkdirSync(file);
      else if (kind === "unreadable directory") {
        stateDir = file;
        writeFileSync(file, "");
      } else {
        writeFileSync(file, kind === "invalid JSON" ? "{" : JSON.stringify({
          pid: kind === "wrong PID" ? 4243 : 4242,
          logDir: kind === "missing path" ? undefined : kind === "relative path" ? name(10) : t.own,
        }));
      }
      const alive = () => { throw new Error("PID query failed"); };
      for (const query of [() => true, alive]) {
        const result = await sweepCrashes(t.logs, t.dest, stateDir, { ...noProcs, alive: query });
        expect(result.saved).toEqual([]);
        expect(result.errors).toHaveLength(1);
        expect(existsSync(t.dest)).toBe(false);
      }
      if (kind !== "unreadable directory") {
        expect((await sweepCrashes(t.logs, t.dest, stateDir, { ...noProcs, alive: () => false })).saved.map((s) => s.folder)).toEqual([name(10), name(8)]);
      }
    }
  );

  it("a failed running Workbench inventory does not allow a sweep", async () => {
    const t = live();
    await expect(sweepCrashes(t.logs, t.dest, t.stateDir, { pids: () => { throw new Error("inventory failed"); } })).rejects.toThrow("inventory failed");
    expect(existsSync(t.dest)).toBe(false);
  });

  it("a folder created after the start of a running Workbench is not copied; with no Workbench running it is", async () => {
    const t = live();
    const running = { pids: () => [4242], startOf: () => startMs(10) + 1000 };
    expect((await sweepCrashes(t.logs, t.dest, t.stateDir, running)).saved.map((s) => s.folder)).toEqual([name(8)]);
    expect((await sweepCrashes(t.logs, t.dest, t.stateDir, { pids: () => [] })).saved.map((s) => s.folder)).toEqual([name(10)]);
  });

  it("a running Workbench whose start time cannot be read makes every folder unsafe", async () => {
    const t = live();
    expect((await sweepCrashes(t.logs, t.dest, t.stateDir, { pids: () => [4242], startOf: () => undefined })).saved).toEqual([]);
    expect(existsSync(t.dest)).toBe(false);
  });
});
