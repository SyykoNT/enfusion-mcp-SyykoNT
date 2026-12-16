import { describe, it, expect, afterAll, afterEach, vi } from "vitest";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { buildTestPak } from "./test-pak.js";

const fsHook = vi.hoisted(() => ({ failRename: 0, renames: 0, lockCreate: [] as string[], lockRead: [] as string[], lockStat: [] as string[] }));
const fail = (codes: string[]) => { const code = codes.shift(); if (code) throw Object.assign(new Error(`${code} (test)`), { code }); };
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: ((...a: Parameters<typeof fs.readFileSync>) => {
      if (String(a[0]).endsWith(".lock")) fail(fsHook.lockRead);
      return fs.readFileSync(...a);
    }) as typeof fs.readFileSync,
    statSync: ((...a: Parameters<typeof fs.statSync>) => {
      if (String(a[0]).endsWith(".lock")) fail(fsHook.lockStat);
      return fs.statSync(...a);
    }) as typeof fs.statSync,
  };
});

const tmp = mkdtempSync(join(tmpdir(), "emcp-text-store-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  fsHook.failRename = 0;
  fsHook.renames = 0;
  fsHook.lockCreate = [];
  fsHook.lockRead = [];
  fsHook.lockStat = [];
});

let n = 0;
const newDir = () => join(tmp, `store${n++}`);

async function fresh() {
  vi.resetModules();
  const { heldSeam } = await import("../../src/utils/held-files.js");
  const staged: string[] = [];
  heldSeam.before = (c) => {
    if (c.op !== "stage") return;
    staged.push(String(c.name));
    if (String(c.name).endsWith(".lock")) return fail(fsHook.lockCreate);
    if (fsHook.failRename && ++fsHook.renames === fsHook.failRename) throw Object.assign(new Error("rename failed (test)"), { code: "EPERM" });
  };
  const store = await import("../../src/pak/text-store.js");
  const { makeLayer } = await import("../../src/pak/stack.js");
  const { PakVirtualFS } = await import("../../src/pak/vfs.js");
  const reads = vi.spyOn(PakVirtualFS.prototype, "readFile");
  const layer = (dir: string, source: "workshop" | "vanilla" | "loose" = "workshop") => makeLayer({ id: "Mod", guid: "ABCDEF0123456789", title: "Mod", source, dir }, 0);
  const layerText = (l: Parameters<typeof store.readLayerText>[0], opts: { dir: string; home?: string; attributes?: typeof import("../../src/utils/held-files.js").attributesOf }) =>
    store.readLayerText(l, { ...opts, home: opts.home ?? dirname(opts.dir) });
  return { ...store, layerText, dispatch: store.layerText, pool: (await import("../../src/pak/scan-pool.js")).scanPool, layer, reads, staged };
}

const BIG = 4 * 1024 * 1024;
const TEXT: Record<string, string> = {
  "Scripts/Game/A.c": "class A {\n}\n",
  "Prefabs/B.et": 'GenericEntity {\n m_Value 1\n}\n',
  "Configs/C.CONF": "Config {\n}\n",
  "UI/D.layout": "FrameWidget {\n}\n",
  "Configs/E.ct": "ConfigTemplate {\n}\n",
  "Big/AtCap.c": "y".repeat(BIG),
};
const UNREADABLE = "Scripts/Game/Broken.c";

function makePak(dir: string, extra: Record<string, string> = {}) {
  mkdirSync(dir, { recursive: true });
  const brokenRaw = "class Broken {}\n";
  const files = [
    { path: "Scripts/Game/A.c", content: TEXT["Scripts/Game/A.c"], compress: true },
    { path: "Prefabs/B.et", content: TEXT["Prefabs/B.et"], compress: false },
    { path: "Configs/C.CONF", content: TEXT["Configs/C.CONF"], compress: false },
    { path: "UI/D.layout", content: TEXT["UI/D.layout"], compress: true },
    { path: "Configs/E.ct", content: TEXT["Configs/E.ct"], compress: false },
    { path: "Big/AtCap.c", content: TEXT["Big/AtCap.c"], compress: true },
    { path: "Big/OverCap.c", content: "x".repeat(BIG + 1), compress: true },
    { path: "Prefabs/Packed.et", content: "EBIN\0\0\0binary", compress: false },
    { path: "Prefabs/Nul.c", content: "abc\0def", compress: true },
    { path: "Textures/T.edds", content: "not listed", compress: false },
    { path: "Scripts/readme.txt", content: "not listed", compress: false },
    { path: UNREADABLE, content: brokenRaw, compress: true },
    ...Object.entries(extra).map(([path, content]) => ({ path, content, compress: false })),
  ];
  const pak = buildTestPak(files);
  const stored = deflateSync(Buffer.from(brokenRaw));
  pak.fill(0xff, pak.indexOf(stored), pak.indexOf(stored) + stored.length);
  writeFileSync(join(dir, "data.pak"), pak);
  return dir;
}

const fileOf = (t: { text: Buffer; paths: string[]; starts: Float64Array }, p: string) => {
  const i = t.paths.indexOf(p);
  return i < 0 ? undefined : t.text.subarray(t.starts[i], t.starts[i + 1]).toString();
};
const storeNames = (dir: string) => readdirSync(dir).sort();
const snapshot = (dir: string) => Object.fromEntries(storeNames(dir).map((f) => [f, { mtime: statSync(join(dir, f)).mtimeMs, bytes: readFileSync(join(dir, f)).toString("base64") }]));
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
const realWait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function storeHeld(dir: string) {
  if (process.platform === "win32") await vi.waitFor(() => expect(readdirSync(dir).some((f) => f.startsWith(".emcp-pin-"))).toBe(true), { timeout: 30_000, interval: 20 });
  await realWait(500);
}

describe("layerText, packed layer", () => {
  const pakDir = makePak(join(tmp, "packed", "Mod_ABCDEF0123456789"));

  it("keeps the listed extensions up to 4 MB with correct paths, offsets and bytes; counts cap, binary and unreadable", async () => {
    const s = await fresh();
    const t = await s.layerText(s.layer(pakDir), { dir: newDir() });
    expect(t.source).toBe("built");
    expect([...t.paths].sort()).toEqual(Object.keys(TEXT).sort());
    for (const [p, content] of Object.entries(TEXT)) expect(fileOf(t, p)).toBe(content);
    expect(t.starts.length).toBe(t.paths.length + 1);
    expect(t.starts[0]).toBe(0);
    expect(t.starts[t.paths.length]).toBe(t.text.length);
    expect(t.skipped).toEqual({ overCap: ["Big/OverCap.c"], binary: 2, unreadable: [UNREADABLE] });
    expect(t.note).toBeUndefined();
    expect(s.reads.mock.calls.map((c) => c[0])).not.toContain("Big/OverCap.c");
  });

  it("shares one build between concurrent calls in one process", async () => {
    const s = await fresh();
    const dir = newDir();
    const run = vi.spyOn(s.pool, "run");
    try {
      const [a, b] = await Promise.all([s.dispatch(s.layer(pakDir), { dir }), s.dispatch(s.layer(pakDir), { dir })]);
      expect(a).toBe(b);
      expect(run).toHaveBeenCalledTimes(1);
      const reads = Object.keys(TEXT).length + 3;
      expect(a.paths.length + a.skipped.binary + a.skipped.unreadable.length).toBe(reads);
    } finally {
      await s.pool.close();
    }
  });

  it("a second process reads the store without reading the paks", async () => {
    const dir = newDir();
    const first = await fresh();
    const a = await first.layerText(first.layer(pakDir), { dir });
    const s = await fresh();
    const b = await s.layerText(s.layer(pakDir), { dir });
    expect(b.source).toBe("store");
    expect(s.reads).not.toHaveBeenCalled();
    expect(b.text.equals(a.text)).toBe(true);
    expect(b.paths).toEqual(a.paths);
    expect(Array.from(b.starts)).toEqual(Array.from(a.starts));
    expect(b.skipped).toEqual(a.skipped);
    expect(storeNames(dir)).toEqual(expect.arrayContaining([expect.stringMatching(/^pt-[0-9a-f]{16}\.text$/), expect.stringMatching(/^pt-[0-9a-f]{16}\.offsets$/)]));
    expect(storeNames(dir)).toHaveLength(2);
  });

  it("rebuilds only the layer whose pak changed; the other layer's store keeps its mtime and bytes", async () => {
    const dir = newDir();
    const one = makePak(join(tmp, "d3", "One"), { "Scripts/One.c": "one\n" });
    const two = makePak(join(tmp, "d3", "Two"), { "Scripts/Two.c": "two\n" });
    let s = await fresh();
    await s.layerText(s.layer(one), { dir });
    const oneFiles = storeNames(dir);
    await s.layerText(s.layer(two), { dir });
    const before = snapshot(dir);
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(one, "data.pak"), later, later);
    s = await fresh();
    const t1 = await s.layerText(s.layer(one), { dir });
    const builtReads = s.reads.mock.calls.length;
    const t2 = await s.layerText(s.layer(two), { dir });
    expect(t1.source).toBe("built");
    expect(t1.note).toBe("store paks changed: deleted and rebuilt");
    expect(t2.source).toBe("store");
    expect(s.reads.mock.calls.length).toBe(builtReads);
    const after = snapshot(dir);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    const twoFiles = Object.keys(before).filter((f) => !oneFiles.includes(f));
    expect(twoFiles).toHaveLength(2);
    for (const f of twoFiles) expect(after[f]).toEqual(before[f]);
    expect(fileOf(t1, "Scripts/One.c")).toBe("one\n");
  });
});

describe("layerText, killed and failed builds", () => {
  const pakDir = makePak(join(tmp, "d4", "Mod"));

  async function prefix() {
    const s = await fresh();
    const d = newDir();
    await s.layerText(s.layer(pakDir), { dir: d });
    return storeNames(d)[0].replace(/\.(text|offsets)$/, "");
  }

  it("takes over a lock whose pid is gone, removes that build's temp files and builds a valid store", async () => {
    const pre = await prefix();
    const dir = newDir();
    mkdirSync(dir);
    const pid = deadPid();
    writeFileSync(join(dir, `${pre}.lock`), String(pid));
    writeFileSync(join(dir, `${pre}.text.${pid}.tmp`), "half");
    writeFileSync(join(dir, `${pre}.offsets.${pid}.tmp`), "{");
    const s = await fresh();
    const t = await s.layerText(s.layer(pakDir), { dir });
    expect(t.source).toBe("built");
    expect(storeNames(dir)).toEqual([`${pre}.offsets`, `${pre}.text`]);
    const again = await fresh();
    expect((await again.layerText(again.layer(pakDir), { dir })).source).toBe("store");
  });

  it.runIf(process.platform === "win32").each([1, 2])("a throw at rename %i leaves no file under the final names, no temp and no lock", async (at) => {
    const dir = newDir();
    const s = await fresh();
    fsHook.failRename = at;
    const t = await s.layerText(s.layer(pakDir), { dir });
    expect(t.source).toBe("built");
    expect(t.note).toMatch(/^store not written: rename failed \(test\)$/);
    expect(fileOf(t, "Scripts/Game/A.c")).toBe(TEXT["Scripts/Game/A.c"]);
    expect(storeNames(dir)).toEqual([]);
    fsHook.failRename = 0;
    const next = await fresh();
    expect((await next.layerText(next.layer(pakDir), { dir })).source).toBe("built");
    expect(storeNames(dir)).toHaveLength(2);
  });
});

describe("layerText, live lock", () => {
  const pakDir = makePak(join(tmp, "d5", "Mod"));
  let holder: ReturnType<typeof spawn> | undefined;
  afterEach(() => holder?.kill());

  async function finishedStore() {
    const s = await fresh();
    const d = newDir();
    await s.layerText(s.layer(pakDir), { dir: d });
    return { d, pre: storeNames(d)[0].replace(/\.(text|offsets)$/, "") };
  }

  it("waits while a running process holds the lock, then reads the store it finished", async () => {
    const { d, pre } = await finishedStore();
    holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    const dir = newDir();
    mkdirSync(dir);
    writeFileSync(join(dir, `${pre}.lock`), String(holder.pid));
    const s = await fresh();
    let done = false;
    const p = s.layerText(s.layer(pakDir), { dir }).finally(() => { done = true; });
    await storeHeld(dir);
    expect(done).toBe(false);
    cpSync(d, dir, { recursive: true });
    rmSync(join(dir, `${pre}.lock`));
    const t = await p;
    expect(t.source).toBe("store");
    expect(s.reads).not.toHaveBeenCalled();
  });

  it("past the wait cap reads the paks in memory and writes nothing", async () => {
    const { pre } = await finishedStore();
    holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    const dir = newDir();
    mkdirSync(dir);
    writeFileSync(join(dir, `${pre}.lock`), String(holder.pid));
    const s = await fresh();
    let done = false;
    const p = s.layerText(s.layer(pakDir), { dir }).finally(() => { done = true; });
    await storeHeld(dir);
    const real = setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    await new Promise((r) => real(r, 300));
    await vi.advanceTimersByTimeAsync(s.WAIT_MS - 2000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    const t = await p;
    expect(t.source).toBe("built");
    expect(t.note).toBe("another process held the store lock for over 60 s: read from the paks, not stored");
    expect(fileOf(t, "Prefabs/B.et")).toBe(TEXT["Prefabs/B.et"]);
    expect(s.staged).toEqual([]);
    expect(storeNames(dir)).toEqual([`${pre}.lock`]);
  });
});

describe("layerText, lock edge cases", () => {
  const pakDir = makePak(join(tmp, "d7b", "Mod"));
  let holder: ReturnType<typeof spawn> | undefined;
  afterEach(() => holder?.kill());

  it("(a) a lock older than 2 x WAIT_MS is stale even when its pid belongs to a running process", async () => {
    const s = await fresh();
    const probe = newDir();
    await s.layerText(s.layer(pakDir), { dir: probe });
    const pre = storeNames(probe)[0].replace(/\.(text|offsets)$/, "");
    holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    const dir = newDir();
    mkdirSync(dir);
    const lock = join(dir, `${pre}.lock`);
    writeFileSync(lock, String(holder.pid));
    const old = new Date(Date.now() - 2 * s.WAIT_MS - 1000);
    utimesSync(lock, old, old);
    const processProbe = vi.spyOn(process, "kill");
    const t = await (await fresh()).layerText(s.layer(pakDir), { dir });
    expect(processProbe).not.toHaveBeenCalledWith(holder.pid, 0);
    expect(t.source).toBe("built");
    expect(t.note).toBeUndefined();
    expect(storeNames(dir)).toEqual([`${pre}.offsets`, `${pre}.text`]);
    expect(holder.exitCode).toBeNull();
  });

  it.runIf(process.platform === "win32")("(b) EPERM and EBUSY when creating the lock mean held: the call waits and then builds", async () => {
    const dir = newDir();
    const s = await fresh();
    fsHook.lockCreate = ["EPERM", "EBUSY"];
    fsHook.lockStat = ["EPERM", "EBUSY"];
    let ticks = 0;
    const tick = setInterval(() => ticks++, 10);
    const t = await s.layerText(s.layer(pakDir), { dir }).finally(() => clearInterval(tick));
    expect(fsHook.lockCreate).toEqual([]);
    expect(fsHook.lockStat).toEqual([]);
    expect(ticks).toBeGreaterThanOrEqual(5);
    expect(t.source).toBe("built");
    expect(t.note).toBeUndefined();
    expect(storeNames(dir)).toHaveLength(2);
  });

  it("(b) EPERM and EBUSY when reading a lock mean held: the call waits, then takes over the dead pid's lock", async () => {
    const s = await fresh();
    const probe = newDir();
    await s.layerText(s.layer(pakDir), { dir: probe });
    const pre = storeNames(probe)[0].replace(/\.(text|offsets)$/, "");
    const dir = newDir();
    mkdirSync(dir);
    writeFileSync(join(dir, `${pre}.lock`), String(deadPid()));
    fsHook.lockRead = ["EPERM", "EBUSY"];
    const t = await (await fresh()).layerText(s.layer(pakDir), { dir });
    expect(fsHook.lockRead).toEqual([]);
    expect(t.source).toBe("built");
    expect(storeNames(dir)).toEqual([`${pre}.offsets`, `${pre}.text`]);
  });
});

describe("layerText, unwritable folder and long builds", () => {
  const pakDir = makePak(join(tmp, "fix1", "Mod"));
  let child: ReturnType<typeof spawn> | undefined;
  afterEach(() => {
    child?.kill();
    child = undefined;
  });

  it.runIf(process.platform === "win32")("EPERM on the lock create with no lock there: read from the paks at once, not stored, no other process blamed", async () => {
    const dir = newDir();
    const s = await fresh();
    fsHook.lockCreate = ["EPERM"];
    await (await import("../../src/utils/held-files.js")).attributesOf(tmp);
    const started = Date.now();
    const t = await s.layerText(s.layer(pakDir), { dir });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(t.source).toBe("built");
    expect(t.note).toBe("store folder not writable (EPERM): read from the paks, not stored");
    expect(fileOf(t, "Prefabs/B.et")).toBe(TEXT["Prefabs/B.et"]);
    expect(storeNames(dir)).toEqual([]);
  });

  it.runIf(process.platform === "win32")("a build touches its lock, so a lock 200 s old by creation is not taken over by another process", async () => {
    const s = await fresh();
    const probe = newDir();
    await s.layerText(s.layer(pakDir), { dir: probe });
    const lock = join(newDir(), `${storeNames(probe)[0].replace(/\.(text|offsets)$/, "")}.lock`);
    const dir = dirname(lock);
    const marker = join(tmp, `fix1-marker-${n}`);
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const url = (f: string) => JSON.stringify(pathToFileURL(join(root, f)).href);
    const script = `
      const { existsSync, writeFileSync } = await import("node:fs");
      const { readLayerText } = await import(${url("src/pak/text-store.ts")});
      const { makeLayer } = await import(${url("src/pak/stack.ts")});
      const { attributesOf } = await import(${url("src/utils/held-files.ts")});
      await attributesOf(${JSON.stringify(dir)});
      let done = false;
      setTimeout(() => { if (!done) writeFileSync(${JSON.stringify(marker)}, "waiting"); }, 1000);
      const t = await readLayerText(makeLayer({ id: "Mod", guid: "ABCDEF0123456789", title: "Mod", source: "workshop", dir: ${JSON.stringify(pakDir)} }, 0), { dir: ${JSON.stringify(dir)}, home: ${JSON.stringify(dirname(dir))} });
      done = true;
      if (!existsSync(${JSON.stringify(marker)})) writeFileSync(${JSON.stringify(marker)}, "done");
      console.log(t.source);
    `;
    const a = await fresh();
    a.reads.mockRestore();
    const { PakVirtualFS } = await import("../../src/pak/vfs.js");
    const read = PakVirtualFS.prototype.readFile;
    let touchedAge = -1, out = "", aged = false;
    let exited: Promise<number | null> | undefined;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.spyOn(PakVirtualFS.prototype, "readFile").mockImplementation(function (this: never, p: string) {
      if (!aged) {
        aged = true;
        const old = new Date(Date.now() - 200_000);
        utimesSync(lock, old, old);
        vi.advanceTimersByTime(a.WAIT_MS / 4);
      } else if (!child && Date.now() - statSync(lock).mtimeMs < 100_000) {
        touchedAge = Date.now() - statSync(lock).mtimeMs;
        child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: root });
        child.stdout!.on("data", (d) => (out += d));
        exited = new Promise((r) => child!.on("exit", r));
        const until = Date.now() + 30_000;
        while (!existsSync(marker) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      if (!child) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
      return read.call(this, p);
    });
    const t = await a.layerText(a.layer(pakDir), { dir });
    vi.useRealTimers();
    expect(await exited).toBe(0);
    expect(touchedAge).toBeGreaterThanOrEqual(0);
    expect(touchedAge).toBeLessThan(1000);
    expect(t.source).toBe("built");
    expect(readFileSync(marker, "utf-8")).toBe("waiting");
    expect(out.trim()).toBe("store");
  }, 60_000);
});

describe("layerText, corrupt store", () => {
  const pakDir = makePak(join(tmp, "d6", "Mod"));
  const cases: Array<[string, string, (text: string, offsets: string) => void]> = [
    ["truncated text", "length mismatch", (text) => writeFileSync(text, readFileSync(text).subarray(0, 100))],
    ["flipped byte", "hash mismatch", (text) => { const b = readFileSync(text); b[5] ^= 0x20; writeFileSync(text, b); }],
    ["bad header", "bad header", (_, offsets) => writeFileSync(offsets, '{"format":1,"key"')],
    ["wrong format version", "bad header", (_, offsets) => { const h = JSON.parse(readFileSync(offsets, "utf-8")); h.format = 99; writeFileSync(offsets, JSON.stringify(h)); }],
    ["offsets not increasing", "bad offsets", (_, offsets) => {
      const h = JSON.parse(readFileSync(offsets, "utf-8"));
      [h.starts[1], h.starts[2]] = [h.starts[2], h.starts[1]];
      writeFileSync(offsets, JSON.stringify(h));
    }],
    ["offset out of range", "bad offsets", (_, offsets) => { const h = JSON.parse(readFileSync(offsets, "utf-8")); h.starts[h.starts.length - 1] += 1; writeFileSync(offsets, JSON.stringify(h)); }],
    ["path count", "path count mismatch", (_, offsets) => { const h = JSON.parse(readFileSync(offsets, "utf-8")); h.paths.pop(); writeFileSync(offsets, JSON.stringify(h)); }],
    ["renamed path", "hash mismatch", (_, offsets) => { const h = JSON.parse(readFileSync(offsets, "utf-8")); h.paths[0] = `${h.paths[0]}x`; writeFileSync(offsets, JSON.stringify(h)); }],
    ["missing offsets file", "incomplete pair", (_, offsets) => rmSync(offsets)],
    ["missing text file", "incomplete pair", (text) => rmSync(text)],
  ];

  it("a store of an older format is rebuilt without a note", async () => {
    const dir = newDir();
    let s = await fresh();
    await s.layerText(s.layer(pakDir), { dir });
    const offsets = join(dir, storeNames(dir).find((n) => n.endsWith(".offsets"))!);
    writeFileSync(offsets, JSON.stringify({ ...JSON.parse(readFileSync(offsets, "utf-8")), format: 1 }));
    s = await fresh();
    const t = await s.layerText(s.layer(pakDir), { dir });
    expect(t.source).toBe("built");
    expect(t.note).toBeUndefined();
  });

  it.each(cases)("%s: detected, deleted, rebuilt, never returned", async (_, reason, corrupt) => {
    const dir = newDir();
    let s = await fresh();
    const good = await s.layerText(s.layer(pakDir), { dir });
    const pre = join(dir, storeNames(dir)[0].replace(/\.(text|offsets)$/, ""));
    corrupt(`${pre}.text`, `${pre}.offsets`);
    s = await fresh();
    const t = await s.layerText(s.layer(pakDir), { dir });
    expect(t.source).toBe("built");
    expect(t.note).toBe(`store ${reason}: deleted and rebuilt`);
    expect(s.reads).toHaveBeenCalled();
    expect(t.text.equals(good.text)).toBe(true);
    expect(t.paths).toEqual(good.paths);
    s = await fresh();
    const next = await s.layerText(s.layer(pakDir), { dir });
    expect(next.source).toBe("store");
    expect(next.text.equals(good.text)).toBe(true);
  });
});

describe("layerText, loose layer", () => {
  it("reads fresh on every call, skips .git and writes nothing to the store folder", async () => {
    const root = join(tmp, "loose", "MyAddon");
    const put = (rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
    put("addon.gproj", "GameProject {\n}\n");
    put("Scripts/Game/A.c", "v1\n");
    put("Prefabs/B.et", "GenericEntity {\n}\n");
    put("Prefabs/Bin.et", "EBIN\0\0");
    put("Prefabs/B.et.meta", "MetaFileClass {\n}\n");
    put(".git/hooks/hook.c", "in git\n");
    put("Sub/.GIT/x.conf", "in git\n");
    writeFileSync(join(root, "Big.c"), Buffer.alloc(BIG + 1, "z"));
    put("{1234567890ABCDEF}Big.c", "tiny\n");
    const dir = newDir();
    const s = await fresh();
    const a = await s.layerText(s.layer(root, "loose"), { dir });
    expect(a.source).toBe("fresh");
    expect([...a.paths].sort()).toEqual(["Prefabs/B.et", "Scripts/Game/A.c"]);
    expect(fileOf(a, "Scripts/Game/A.c")).toBe("v1\n");
    expect({ ...a.skipped, overCap: [...a.skipped.overCap].sort() }).toEqual({ overCap: ["Big.c", "{1234567890ABCDEF}Big.c"], binary: 1, unreadable: [] });
    put("Scripts/Game/A.c", "v2 changed\n");
    const b = await s.layerText(s.layer(root, "loose"), { dir });
    expect(fileOf(b, "Scripts/Game/A.c")).toBe("v2 changed\n");
    expect(existsSync(dir)).toBe(false);
  });
});

describe("layerText, pruning", () => {
  it("deletes a pair unused for 31 days, keeps a 29-day pair and leaves other files alone", async () => {
    const dir = newDir();
    mkdirSync(dir);
    const age = (f: string, days: number) => { writeFileSync(join(dir, f), "x"); const t = new Date(Date.now() - days * 24 * 3600_000); utimesSync(join(dir, f), t, t); };
    age("pt-aaaaaaaaaaaaaaaa.text", 31);
    age("pt-aaaaaaaaaaaaaaaa.offsets", 31);
    age("pt-bbbbbbbbbbbbbbbb.text", 40);
    age("pt-bbbbbbbbbbbbbbbb.offsets", 29);
    age("pt-cccccccccccccccc.text.4242.tmp", 31);
    age("pt-dddddddddddddddd.lock", 31);
    age("notes.txt", 100);
    age("pt-short.text", 100);
    age("pt-eeeeeeeeeeeeeeee.text.bak", 100);
    const s = await fresh();
    await s.layerText(s.layer(makePak(join(tmp, "d8", "Mod"))), { dir });
    const left = storeNames(dir);
    expect(left).toEqual(expect.arrayContaining(["pt-bbbbbbbbbbbbbbbb.offsets", "pt-bbbbbbbbbbbbbbbb.text", "notes.txt", "pt-short.text", "pt-eeeeeeeeeeeeeeee.text.bak"]));
    for (const gone of ["pt-aaaaaaaaaaaaaaaa.text", "pt-aaaaaaaaaaaaaaaa.offsets", "pt-cccccccccccccccc.text.4242.tmp", "pt-dddddddddddddddd.lock"]) expect(left).not.toContain(gone);
    expect(left).toHaveLength(7);
  });
});

describe("layerText, the store behind a link", () => {
  const pakDir = makePak(join(tmp, "v0", "Mod"));
  let k = 0;
  function homes() {
    const home = join(tmp, `v0-home${k++}`);
    const outside = join(tmp, `v0-outside${k++}`);
    mkdirSync(home);
    mkdirSync(outside);
    writeFileSync(join(outside, "sentinel.txt"), "keep");
    return { home, outside };
  }
  const opened = (p: Promise<unknown>) => p.then(() => "the store was opened");
  const refusedAndUntouched = async (p: Promise<unknown>, outside: string, reason: RegExp) => {
    await expect(opened(p)).rejects.toThrow(reason);
    expect(readdirSync(outside)).toEqual(["sentinel.txt"]);
  };

  it("works in a plain first-use folder and refuses a linked home without touching its target", async () => {
    const s = await fresh();
    const { home, outside } = homes();
    expect((await s.layerText(s.layer(pakDir), { dir: join(home, "pak-text"), home })).source).toBe("built");
    const linked = join(tmp, `v0-linked-home${k++}`);
    symlinkSync(outside, linked, "junction");
    await refusedAndUntouched(s.layerText(s.layer(pakDir), { dir: join(linked, "pak-text"), home: linked }), outside, /junction, link or other reparse point/);
  });

  it("refuses a junction at pak-text: no lock or temp is made in its target, and nothing there is pruned or touched", async () => {
    const s = await fresh();
    const { home, outside } = homes();
    const stale = join(outside, "pt-0123456789abcdef.offsets");
    writeFileSync(stale, "old");
    const old = new Date(Date.now() - 40 * 24 * 3600_000);
    utimesSync(stale, old, old);
    symlinkSync(outside, join(home, "pak-text"), "junction");
    await expect(opened(s.layerText(s.layer(pakDir), { dir: join(home, "pak-text"), home }))).rejects.toThrow(/junction, link or other reparse point/);
    expect(readdirSync(outside).sort()).toEqual(["pt-0123456789abcdef.offsets", "sentinel.txt"]);
    expect([readFileSync(stale, "utf-8"), statSync(stale).mtimeMs]).toEqual(["old", expect.closeTo(old.getTime(), -2)]);
  });

  it("works below a real folder between the home and the store", async () => {
    const s = await fresh();
    const { home } = homes();
    mkdirSync(join(home, "mid"));
    const t = await s.layerText(s.layer(pakDir), { dir: join(home, "mid", "pak-text"), home });
    expect([t.source, t.note]).toEqual(["built", undefined]);
    expect(storeNames(join(home, "mid", "pak-text"))).toHaveLength(2);
  });

  it("refuses a junction at a folder between the home and the store", async () => {
    const s = await fresh();
    const { home, outside } = homes();
    symlinkSync(outside, join(home, "mid"), "junction");
    await refusedAndUntouched(s.layerText(s.layer(pakDir), { dir: join(home, "mid", "pak-text"), home }), outside, /mid is a junction, link or other reparse point/);
  });

  it("refuses the reparse attribute on a folder that is no link (a tag that does not redirect)", async () => {
    const s = await fresh();
    const { home } = homes();
    mkdirSync(join(home, "pak-text"));
    const attributes = async (p: string) => (p.endsWith("pak-text") ? 0x410 : 0x10);
    await expect(opened(s.layerText(s.layer(pakDir), { dir: join(home, "pak-text"), home, attributes }))).rejects.toThrow(/reparse point/);
    expect(readdirSync(join(home, "pak-text"))).toEqual([]);
    expect(s.reads).not.toHaveBeenCalled();
  });

  it("refuses when the attributes cannot be read", async () => {
    const s = await fresh();
    const { home } = homes();
    mkdirSync(join(home, "pak-text"));
    const attributes = async () => { throw new Error("access denied (test)"); };
    await expect(opened(s.layerText(s.layer(pakDir), { dir: join(home, "pak-text"), home, attributes }))).rejects.toThrow(/cannot be read \(access denied/);
    expect(readdirSync(join(home, "pak-text"))).toEqual([]);
  });

  it.runIf(process.platform === "win32")("refuses a folder swapped for a junction after the attribute check and before the first write", async () => {
    const s = await fresh();
    const { heldSeam } = await import("../../src/utils/held-files.js");
    const { home, outside } = homes();
    const dir = join(home, "pak-text");
    mkdirSync(dir);
    heldSeam.before = (c) => {
      if (c.op !== "open") return;
      heldSeam.before = undefined;
      rmdirSync(dir);
      symlinkSync(outside, dir, "junction");
    };
    await refusedAndUntouched(s.layerText(s.layer(pakDir), { dir, home }), outside, /reparse point/);
  });

  it.each(["lock", "offsets"])("refuses a link at the %s file and changes neither its target's bytes nor its times", async (kind) => {
    const s = await fresh();
    const { home, outside } = homes();
    const dir = join(home, "pak-text");
    await s.layerText(s.layer(pakDir), { dir, home });
    const base = storeNames(dir)[0].replace(/\.(text|offsets)$/, "");
    rmSync(join(dir, `${base}.offsets`));
    const old = new Date(Date.now() - 40 * 24 * 3600_000);
    utimesSync(outside, old, old);
    symlinkSync(outside, join(dir, `${base}.${kind}`), "junction");
    const again = await fresh();
    await expect(opened(again.layerText(again.layer(pakDir), { dir, home }))).rejects.toThrow(/is a link or a folder/);
    expect(statSync(outside).mtimeMs).toBeCloseTo(old.getTime(), -2);
    expect(readdirSync(outside)).toEqual(["sentinel.txt"]);
    expect(readFileSync(join(outside, "sentinel.txt"), "utf-8")).toBe("keep");
  });
});

describe.runIf(process.platform === "win32")("layerText, file times only through a held regular file with one name", () => {
  const pakDir = makePak(join(tmp, "f4", "Mod"));
  const days = () => new Date(Date.now() - 2 * 24 * 3600_000);
  let k = 0;
  async function built() {
    const home = join(tmp, `f4-home${k}`);
    const outside = join(tmp, `f4-outside${k++}`);
    mkdirSync(home);
    mkdirSync(outside);
    writeFileSync(join(outside, "file"), "keep");
    const dir = join(home, "pak-text");
    const first = await fresh();
    await first.layerText(first.layer(pakDir), { dir, home });
    const offsets = join(dir, storeNames(dir).find((f) => f.endsWith(".offsets"))!);
    const s = await fresh();
    const { heldSeam } = await import("../../src/utils/held-files.js");
    const touches: string[] = [];
    let swap: (name: string) => void = () => {};
    heldSeam.before = (c) => {
      if (c.op !== "touch") return;
      touches.push(String(c.name).replace(/^pt-[0-9a-f]+/, ""));
      swap(join(dir, String(c.name)));
    };
    return { s, dir, home, outside, offsets, touches, onTouch: (f: typeof swap) => (swap = f) };
  }
  function replace(path: string, how: "a junction" | "a hard link", outside: string): string {
    const target = how === "a junction" ? outside : join(outside, "file");
    rmSync(path, { force: true });
    if (how === "a junction") symlinkSync(target, path, "junction");
    else linkSync(target, path);
    const t = days();
    utimesSync(target, t, t);
    return target;
  }
  const state = (target: string) => [statSync(target).mtimeMs, statSync(target).isFile() ? readFileSync(target, "utf-8") : readdirSync(target)];

  it("control: a plain offsets file unused for a day is marked", async () => {
    const t = await built();
    utimesSync(t.offsets, days(), days());
    expect((await t.s.layerText(t.s.layer(pakDir), { dir: t.dir, home: t.home })).source).toBe("store");
    expect(t.touches).toEqual([".offsets"]);
    expect(Date.now() - statSync(t.offsets).mtimeMs).toBeLessThan(60_000);
  });

  it("a hard linked offsets file keeps its bytes and times", async () => {
    const t = await built();
    const target = join(t.outside, "file");
    cpSync(t.offsets, target);
    rmSync(t.offsets);
    linkSync(target, t.offsets);
    utimesSync(target, days(), days());
    const before = [statSync(target).mtimeMs, readFileSync(target, "utf-8")];
    expect((await t.s.layerText(t.s.layer(pakDir), { dir: t.dir, home: t.home })).source).toBe("store");
    expect(t.touches).toEqual([".offsets"]);
    expect([statSync(target).mtimeMs, readFileSync(target, "utf-8")]).toEqual(before);
  });

  it.each(["a junction", "a hard link"] as const)("an offsets file replaced by %s after the look changes nothing outside", async (how) => {
    const t = await built();
    utimesSync(t.offsets, days(), days());
    let target = "";
    let before: unknown;
    t.onTouch((path) => {
      target = replace(path, how, t.outside);
      before = state(target);
    });
    await t.s.layerText(t.s.layer(pakDir), { dir: t.dir, home: t.home });
    expect(t.touches).toEqual([".offsets"]);
    expect(state(target)).toEqual(before);
  });

  it.each(["a junction", "a hard link"] as const)("a lock replaced by %s before its heartbeat changes nothing outside", async (how) => {
    const t = await built();
    for (const f of storeNames(t.dir)) rmSync(join(t.dir, f));
    let target = "";
    let before: unknown;
    t.onTouch((path) => {
      target = replace(path, how, t.outside);
      before = state(target);
    });
    const { PakVirtualFS } = await import("../../src/pak/vfs.js");
    const read = PakVirtualFS.prototype.readFile;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let beaten = false;
    vi.spyOn(PakVirtualFS.prototype, "readFile").mockImplementation(function (this: never, p: string) {
      if (!beaten) {
        beaten = true;
        vi.advanceTimersByTime(t.s.WAIT_MS / 4);
      }
      return read.call(this, p);
    });
    await t.s.layerText(t.s.layer(pakDir), { dir: t.dir, home: t.home });
    expect(t.touches).toEqual([".lock"]);
    expect(state(target)).toEqual(before);
  });
});
