import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import { existsSync, mkdtempSync, readdirSync, symlinkSync, unlinkSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { homedir, tmpdir, userInfo } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { ScanPool, scanPool, CHUNK_BYTES, type Chunk } from "../../src/pak/scan-pool.js";
import { layerText } from "../../src/pak/text-store.js";
import { jobs } from "../../src/pak/scan-jobs.js";
import { buildScanFixture } from "../fixtures/scan-fixture.js";
import { makeLayer } from "../../src/pak/stack.js";

class Fake extends EventEmitter {
  got: { id: number; job: string; args: any }[] = [];
  refd = true;
  acks = 0;
  postMessage(m: { id: number; job: string; args: any; ack?: boolean }) { if (m.ack) { this.acks++; return; } this.got.push(m); this.emit("posted", m); }
  ref() { this.refd = true; }
  unref() { this.refd = false; }
  terminate() { return Promise.resolve(0); }
  reply(id: number, items: unknown[] = [], extra?: unknown) {
    this.emit("message", { id, seq: 0, items, ...(extra === undefined ? {} : { extra }) });
    this.emit("message", { id, done: true, count: 1 });
  }
}
const asWorker = (f: Fake) => f as unknown as Worker;
const tick = () => new Promise((r) => setImmediate(r));

function poolOf(...made: Fake[]) {
  const starts: Fake[] = [];
  const pool = new ScanPool(() => { const f = made[starts.length] ?? new Fake(); starts.push(f); return asWorker(f); });
  return { pool, starts };
}

afterEach(() => vi.restoreAllMocks());

describe("ScanPool", () => {
  it("runs jobs one at a time in the order they were asked", async () => {
    const { pool, starts } = poolOf();
    const order: string[] = [];
    const a = pool.run("a", {}).then(() => order.push("a"));
    const b = pool.run("b", {}).then(() => order.push("b"));
    const c = pool.run("c", {}).then(() => order.push("c"));
    await tick();
    const w = starts[0];
    expect(w.got.map((m) => m.job)).toEqual(["a"]);
    w.reply(w.got[0].id);
    await a; await tick();
    expect(w.got.map((m) => m.job)).toEqual(["a", "b"]);
    w.reply(w.got[1].id);
    await b; await tick();
    w.reply(w.got[2].id);
    await c;
    expect(order).toEqual(["a", "b", "c"]);
    expect(starts).toHaveLength(1);
  });

  it("a job error rejects that job only and the worker serves the next job", async () => {
    const { pool, starts } = poolOf();
    const bad = pool.run("bad", {});
    const next = pool.run("next", {});
    await tick();
    const w = starts[0];
    w.emit("message", { id: w.got[0].id, error: "it threw" });
    await expect(bad).rejects.toThrow("it threw");
    await tick();
    w.reply(w.got[1].id);
    await next;
    expect(starts).toHaveLength(1);
  });

  it("worker death rejects every pending job and the next job starts a fresh worker", async () => {
    const { pool, starts } = poolOf();
    const a = pool.run("a", {});
    const b = pool.run("b", {});
    await tick();
    starts[0].emit("exit", 3);
    await expect(a).rejects.toThrow("scan worker stopped: exited with code 3");
    await expect(b).rejects.toThrow("scan worker stopped");
    const c = pool.run("c", {});
    await tick();
    expect(starts).toHaveLength(2);
    starts[1].reply(starts[1].got[0].id);
    await c;
  });

  it("an error event also rejects the pending jobs with its text", async () => {
    const { pool, starts } = poolOf();
    const a = pool.run("a", {});
    await tick();
    starts[0].emit("error", new Error("Cannot find module x"));
    await expect(a).rejects.toThrow("scan worker stopped: Cannot find module x");
  });

  it("a start that throws is a tool error naming it, and the next job tries again", async () => {
    let n = 0;
    const f = new Fake();
    const pool = new ScanPool(() => { if (n++ === 0) throw new Error("no entry"); return asWorker(f); });
    await expect(pool.run("a", {})).rejects.toThrow("scan worker could not start: no entry");
    const b = pool.run("b", {});
    await tick();
    f.reply(f.got[0].id);
    await b;
  });

  it("a late exit of a replaced worker is ignored", async () => {
    const { pool, starts } = poolOf();
    const a = pool.run("a", {});
    await tick();
    starts[0].emit("error", new Error("boom"));
    await expect(a).rejects.toThrow("boom");
    const b = pool.run("b", {});
    await tick();
    expect(starts).toHaveLength(2);
    starts[0].emit("exit", 1);
    starts[0].emit("message", { id: starts[1].got[0].id, seq: 0, items: ["late"] });
    starts[1].reply(starts[1].got[0].id, ["fine"]);
    const seen: unknown[] = [];
    await b;
    expect(seen).toEqual([]);
    expect(pool.started).toBe(true);
    const c = pool.run("c", {});
    await tick();
    expect(starts).toHaveLength(2);
    starts[1].reply(starts[1].got[1].id);
    await c;
  });

  it("a late message of a replaced worker does not reach the new job", async () => {
    const { pool, starts } = poolOf();
    const a = pool.run("a", {});
    await tick();
    starts[0].emit("exit", 1);
    await expect(a).rejects.toThrow();
    const got: unknown[][] = [];
    const b = pool.run("b", {}, (c) => got.push(c.items));
    await tick();
    starts[0].emit("message", { id: starts[1].got[0].id, seq: 0, items: ["old"] });
    starts[1].reply(starts[1].got[0].id, ["new"]);
    await b;
    expect(got).toEqual([["new"]]);
  });

  it("never runs a job on the calling thread, whatever failed", async () => {
    const spies = Object.keys(jobs).map((k) => vi.spyOn(jobs, k));
    const { pool, starts } = poolOf();
    const a = pool.run("ping", {});
    await tick();
    starts[0].emit("exit", 1);
    await expect(a).rejects.toThrow();
    const b = pool.run("ping", {});
    await tick();
    starts[1].emit("message", { id: starts[1].got[0].id, error: "boom" });
    await expect(b).rejects.toThrow("boom");
    expect(spies.every((s) => s.mock.calls.length === 0)).toBe(true);
  });

  it("is ref()ed while a job runs and unref()ed when idle", async () => {
    const { pool, starts } = poolOf();
    const a = pool.run("a", {});
    await tick();
    const w = starts[0];
    expect(w.refd).toBe(true);
    w.reply(w.got[0].id);
    await a;
    expect(w.refd).toBe(false);
    const b = pool.run("b", {});
    const c = pool.run("c", {});
    await tick();
    expect(w.refd).toBe(true);
    w.reply(w.got[1].id);
    await b; await tick();
    expect(w.refd).toBe(true);
    w.reply(w.got[2].id);
    await c;
    expect(w.refd).toBe(false);
  });

  it("a job that failed does not let its late chunks reach the next job", async () => {
    const { pool, starts } = poolOf();
    const got: unknown[][] = [];
    const a = pool.run("a", {}, (c) => got.push(["a", ...c.items]));
    await tick();
    const w = starts[0];
    w.emit("message", { id: w.got[0].id, error: "failed" });
    await expect(a).rejects.toThrow("failed");
    const b = pool.run("b", {}, (c) => got.push(["b", ...c.items]));
    await tick();
    w.emit("message", { id: w.got[0].id, seq: 1, items: ["late"] });
    w.reply(w.got[1].id, ["ok"]);
    await b;
    expect(got).toEqual([["b", "ok"]]);
  });

  it("rejects a job with a missing middle message, a missing last message or a wrong count", async () => {
    for (const send of [
      (w: Fake, id: number) => { w.emit("message", { id, seq: 0, items: [] }); w.emit("message", { id, seq: 2, items: [] }); w.emit("message", { id, done: true, count: 3 }); },
      (w: Fake, id: number) => { w.emit("message", { id, seq: 0, items: [] }); w.emit("message", { id, seq: 1, items: [] }); w.emit("message", { id, done: true, count: 3 }); },
      (w: Fake, id: number) => { w.emit("message", { id, seq: 0, items: [] }); w.emit("message", { id, done: true, count: 2 }); },
      (w: Fake, id: number) => { w.emit("message", { id, seq: 0, items: [] }); w.emit("message", { id, seq: 1, items: [] }); w.emit("message", { id, done: true, count: 1 }); },
      (w: Fake, id: number) => { w.emit("message", { id, done: true, count: 0 }); },
    ]) {
      const { pool, starts } = poolOf();
      const a = pool.run("a", {});
      await tick();
      send(starts[0], starts[0].got[0].id);
      await expect(a).rejects.toThrow(/incomplete|was due/);
    }
  });

  it("rejects a message whose sequence is not the next whole number", async () => {
    const seqs: Record<string, number[]> = {
      "a fraction where the second is due": [0, 1.5],
      "the second first": [1, 0],
      "a repeat": [0, 0],
      "a skip": [0, 2],
      "a negative": [-1],
    };
    for (const [name, list] of Object.entries(seqs)) {
      const { pool, starts } = poolOf();
      const published: unknown[] = [];
      const a = pool.run("a", {}, (c) => published.push(c.seq));
      await tick();
      const id = starts[0].got[0].id;
      for (const seq of list) starts[0].emit("message", { id, seq, items: [] });
      starts[0].emit("message", { id, done: true, count: 2 });
      await expect(a, name).rejects.toThrow(/was due|incomplete/);
      expect(published.every((s, i) => s === i), name).toBe(true);
    }
  });

  it("rejects a done whose count is not the number of messages accepted", async () => {
    for (const count of [1, 3, 2.5]) {
      const { pool, starts } = poolOf();
      const a = pool.run("a", {});
      await tick();
      const id = starts[0].got[0].id;
      starts[0].emit("message", { id, seq: 0, items: [] });
      starts[0].emit("message", { id, seq: 1, items: [] });
      starts[0].emit("message", { id, done: true, count });
      await expect(a, String(count)).rejects.toThrow(/incomplete/);
    }
  });

  it("only a done of true with the exact count completes a job; any other terminal message rejects it", async () => {
    const shapes: Record<string, Record<string, unknown>> = {
      "done false": { done: false, count: 1 },
      "done missing, count only": { count: 1 },
      "done undefined": { done: undefined, count: 1 },
      "done the string true": { done: "true", count: 1 },
      "done the number 1": { done: 1, count: 1 },
      "done null": { done: null, count: 1 },
    };
    for (const [name, shape] of Object.entries(shapes)) {
      const { pool, starts } = poolOf();
      const published: unknown[] = [];
      const a = pool.run("a", {}, (c) => published.push(c.seq));
      await tick();
      const id = starts[0].got[0].id;
      starts[0].emit("message", { id, seq: 0, items: ["prefix"] });
      starts[0].emit("message", { id, ...shape });
      await expect(a, name).rejects.toThrow(/incomplete|was due|not a completion/);
      const b = pool.run("b", {});
      await tick();
      starts[0].reply(starts[0].got[1].id);
      await expect(b, name).resolves.toMatchObject({ count: 1 });
    }
  });

  it("a chunk handler that throws rejects the job", async () => {
    const { pool, starts } = poolOf();
    const a = pool.run("a", {}, () => { throw new Error("cannot stage"); });
    await tick();
    starts[0].reply(starts[0].got[0].id, [1]);
    await expect(a).rejects.toThrow("cannot stage");
  });
});

describe("the real worker", () => {
  afterEach(async () => { await scanPool.close(); });

  it("uses a disposable default store and rejects the real store boundary", async () => {
    const { MCP_HOME } = await vi.importActual<typeof import("../../src/config.js")>("../../src/config.js");
    const { assertTemporaryStorePath } = createRequire(import.meta.url)("./store-write-guard.cjs");
    const store = join(MCP_HOME, "pak-text");
    const realHome = userInfo().homedir;
    assertTemporaryStorePath(MCP_HOME);
    assertTemporaryStorePath(store);
    expect(() => assertTemporaryStorePath(realHome)).toThrow("outside a disposable fixture");
    expect(() => assertTemporaryStorePath(join(realHome, ".enfusion-mcp", "pak-text"))).toThrow("outside a disposable fixture");
    expect(existsSync(store)).toBe(false);
    const fx = buildScanFixture();
    try {
      const layer = makeLayer({ id: "Packed", guid: "", title: "Packed", source: "workshop", dir: fx.addon }, 0);
      expect((await layerText(layer)).source).toBe("built");
      expect(readdirSync(store).sort()).toEqual([/^pt-[a-f0-9]{16}\.offsets$/, /^pt-[a-f0-9]{16}\.text$/].map((pattern) => expect.stringMatching(pattern)));
      console.log(`Default MCP home and store are disposable: ${MCP_HOME}; ${store} contains the built pair`);
    } finally {
      await scanPool.close();
      rmSync(fx.root, { recursive: true, force: true });
      rmSync(store, { recursive: true, force: true });
    }
  });

  it("rejects non-fixture paths and a temp junction into the real MCP home", () => {
    const { assertTemporaryStorePath } = createRequire(import.meta.url)("./store-write-guard.cjs");
    const plain = mkdtempSync(join(tmpdir(), "plain-store-"));
    const link = join(homedir(), "real-home-link");
    try {
      expect(() => assertTemporaryStorePath(join(plain, "pak-text"))).toThrow("outside a disposable fixture");
      symlinkSync(userInfo().homedir, link, process.platform === "win32" ? "junction" : "dir");
      try {
        expect(() => assertTemporaryStorePath(join(link, ".enfusion-mcp", "pak-text"))).toThrow("outside a disposable fixture");
      } finally {
        unlinkSync(link);
      }
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("refuses missing store paths and writes only to the explicit job store", async () => {
    const fx = buildScanFixture();
    const home = mkdtempSync(join(tmpdir(), "emcp-explicit-store-"));
    const dir = join(home, "pak-text");
    const fallback = join(homedir(), ".enfusion-mcp", "pak-text");
    const layer = { id: "Base", guid: "58D0FB3206B6F859", title: "Base", kind: "vanilla", root: fx.base, index: 0 };
    try {
      expect(fallback).not.toBe(dir);
      expect(existsSync(fallback)).toBe(false);
      expect(() => layerText({} as Parameters<typeof layerText>[0], { attributes: async () => undefined })).toThrow("attributes");
      await expect(scanPool.run("layerText", { layer, home })).rejects.toThrow("requires dir");
      await expect(scanPool.run("layerText", { layer, dir })).rejects.toThrow("requires home");
      expect(readdirSync(home)).toEqual([]);
      let source: string | undefined;
      await scanPool.run("layerText", { layer, dir, home }, (c) => { if (c.seq === 0) source = c.extra.source; });
      expect(source).toBe("built");
      expect(readdirSync(dir).filter((name) => /\.(text|offsets)$/.test(name))).toHaveLength(2);
      expect(existsSync(fallback)).toBe(false);
    } finally {
      await scanPool.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("starts from the TypeScript sources, answers in order and reports its thread", async () => {
    const got: Chunk[] = [];
    const stats = await scanPool.run("ping", { items: ["a", "b"] }, (c) => got.push(c));
    expect(got).toEqual([{ seq: 0, items: ["a", "b"], extra: undefined }]);
    expect(stats.count).toBe(1);
    const ran: Chunk[] = [];
    await scanPool.run("ranLog", {}, (c) => ran.push(c));
    expect(ran[0].items).toEqual([]);
  });

  it("a job error leaves the worker serving the next job", async () => {
    await expect(scanPool.run("nope", {})).rejects.toThrow("unknown scan job nope");
    await expect(scanPool.run("ping", {})).resolves.toMatchObject({ count: 1 });
  });

  it("does not collect traces or register trace jobs with tracing off", async () => {
    vi.stubEnv("ENFUSION_SCAN_TRACE", "0");
    try {
      await expect(scanPool.run("ping", {})).rejects.toThrow("unknown scan job ping");
      await expect(scanPool.run("ranLog", {})).rejects.toThrow("unknown scan job ranLog");
      vi.resetModules();
      const { note, builds, ranOn } = await import("../../src/pak/scan-trace.js");
      note("layerText.built", "fixture");
      expect(builds.size).toBe(0);
      expect(ranOn.size).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("splits a result into messages under the byte cap", async () => {
    scanPool.chunkBytes = 1000;
    try {
      const items = Array.from({ length: 200 }, (_, i) => `item ${i} ${"x".repeat(40)}`);
      const seqs: number[] = [];
      let n = 0;
      const stats = await scanPool.run("ping", { items }, (c) => { seqs.push(c.seq); n += c.items.length; });
      expect(n).toBe(200);
      expect(seqs).toEqual([...seqs.keys()]);
      expect(stats.count).toBeGreaterThan(5);
      expect(stats.maxBytes).toBeLessThanOrEqual(1000);
    } finally { scanPool.chunkBytes = undefined; }
  });

  it("CHUNK_BYTES is 4 MiB", () => expect(CHUNK_BYTES).toBe(4 * 1024 * 1024));
});
