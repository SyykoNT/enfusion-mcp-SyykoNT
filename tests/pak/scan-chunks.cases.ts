import { mkdtempSync, symlinkSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { CHUNK_BYTES, scanPool, startScanWorker, type Chunk } from "../../src/pak/scan-pool.js";
import { splitItems } from "../../src/pak/scan-worker.js";
import { makeLayer } from "../../src/pak/stack.js";
import { layerText, readLayerText, scanText } from "../../src/pak/text-store.js";
import { registerPakSearchText } from "../../src/tools/pak-search-text.js";
import * as matcher from "../../src/utils/worker-run.js";
import { buildScanFixture } from "../fixtures/scan-fixture.js";
import { heavyTextFixture } from "./heavy-text-fixture.js";
import { workerLog } from "./scan-helpers.js";
import { assertStoreInTempHome, tempHome, withTempHome } from "./store-home.js";

vi.mock("../../src/config.js", async (orig) => (await import("./store-home.js")).withTempHome(await orig()));
beforeAll(assertStoreInTempHome);
afterAll(async () => {
  await scanPool.close();
  rmSync(tempHome(), { recursive: true, force: true });
});

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");

it("bounds arrays by UTF-8 bytes, keeps the order and counts only oversized items", () => {
  const items = Array.from({ length: 50 }, (_, i) => `${"\u00e9".repeat(100)}${i % 10}`);
  const { batches, maxBytes } = splitItems(items, 1000);
  expect(batches.flat()).toEqual(items);
  expect(Math.max(...batches.map(bytes))).toBe(maxBytes);
  expect(Math.max(...batches.map((b) => b.length))).toBe(4);
  expect(maxBytes).toBeLessThanOrEqual(1000);
  expect(splitItems(["a", "x".repeat(1000), "b"], 1000)).toMatchObject({ batches: [["a"], ["x".repeat(1000)], ["b"]], oversize: 1 });
  expect(splitItems([]).batches).toEqual([[]]);
  expect(splitItems(["y".repeat(996)], 1000).oversize).toBe(0);
  expect(splitItems(["y".repeat(997)], 1000).oversize).toBe(1);
});

it("receives one oversized path alone and every multi-item batch within the wire limit", async () => {
  const huge = ["p", "w".repeat(CHUNK_BYTES + 1000), 0];
  const wide = Array.from({ length: 600 }, (_, i) => ["p", `${"\u00e9".repeat(5000)}${i}`, i]);
  const wanted = [huge, ...wide];
  const got: Chunk[] = [];
  const stats = await scanPool.run("ping", { items: wanted }, (c) => got.push(c));
  expect(got.map((c) => c.seq)).toEqual([...got.keys()]);
  expect(stats.oversize).toBe(1);
  const alone = got.filter((c) => c.items.length === 1 && bytes(c.items) > CHUNK_BYTES);
  expect(alone).toHaveLength(1);
  expect(alone[0].items[0]).toEqual(huge);
  const max = Math.max(...got.filter((c) => c.items.length > 1).map((c) => bytes(c.items)));
  expect(max).toBeGreaterThan(CHUNK_BYTES - 12_000);
  expect(max).toBeLessThanOrEqual(CHUNK_BYTES);
  expect(got.flatMap((c) => c.items)).toEqual(wanted);
  console.log(`Largest multi-item batch received: ${max} bytes`);
});

it("reassembles 150,000 short paths within one message", async () => {
  const count = 150_000;
  const items = Array.from({ length: count }, (_, i) => ["p", `f${i}`, i]);
  expect(bytes(items)).toBeLessThan(CHUNK_BYTES);
  const work = vi.spyOn(scanPool, "run").mockImplementationOnce(async (_job, _args, onChunk) => {
    onChunk?.({ seq: 0, items, extra: { text: new SharedArrayBuffer(0), end: count, binary: 0, source: "fresh" } });
    return { count: 1, oversize: 0, maxBytes: 0 };
  });
  try {
    const layer = makeLayer({ id: "Many", guid: "", title: "Many", source: "loose", dir: tempHome() }, 0);
    const t = await layerText(layer);
    expect(t.paths).toHaveLength(count);
    expect(t.paths[count - 1]).toBe(`f${count - 1}`);
    expect(t.starts[count]).toBe(count);
  } finally { work.mockRestore(); }
});

it("keeps the worker buffer identity and records text work inside the routines", async () => {
  const fx = buildScanFixture();
  const store = mkdtempSync(join(tmpdir(), "emcp-chunk-store-"));
  const packed = makeLayer({ id: "Packed", guid: "", title: "Packed", source: "workshop", dir: fx.addon }, 0);
  const loose = makeLayer({ id: "Loose", guid: "", title: "Loose", source: "loose", dir: fx.project }, 0);
  const run = scanPool.run.bind(scanPool);
  let shared: SharedArrayBuffer | undefined;
  let withExtra = 0;
  let handle!: (args: Record<string, unknown>) => Promise<unknown>;
  registerPakSearchText({ registerTool: (_name: string, _def: unknown, fn: typeof handle) => { handle = fn; } } as unknown as McpServer, fx.config);
  const match = vi.spyOn(matcher, "runWorker");
  const spy = vi.spyOn(scanPool, "run").mockImplementationOnce((job, args, append) => run(job, args, (c) => {
    if (c.extra !== undefined) { expect(c.seq).toBe(0); withExtra++; shared = c.extra.text; }
    append?.(c);
  }));
  try {
    await handle({ stack: "Loose", addons: ["Packed"], query: "FindMe" });
    expect(withExtra).toBe(1);
    expect(shared).toBeInstanceOf(SharedArrayBuffer);
    const args = match.mock.calls[0][1] as { layers: { segs: { sab: SharedArrayBuffer }[] }[] };
    expect(args.layers[0].segs[0].sab).toBe(shared);
    symlinkSync(fx.project, join(fx.addon, "linked.pak"), process.platform === "win32" ? "junction" : "dir");
    const t = await layerText(packed, { dir: store });
    expect(t.note).toBe("linked entries skipped: linked.pak");
    expect(t.paths).toEqual((await readLayerText(packed, { dir: store, home: tmpdir() })).paths);
    await layerText(loose);
    await scanText(packed, /\.st$/i);
    const { threads } = await workerLog();
    for (const routine of ["layerText.store", "layerText.fresh", "scanText"]) {
      expect(threads.get(routine), routine).toEqual([expect.any(Number)]);
      expect(threads.get(routine)![0]).toBeGreaterThan(0);
    }
  } finally {
    spy.mockRestore();
    match.mockRestore();
    rmSync(fx.root, { recursive: true, force: true });
    rmSync(store, { recursive: true, force: true });
  }
});

for (const failure of ["job error", "worker exit"]) {
  it(`discards a valid first chunk after ${failure} and rebuilds on retry`, async () => {
    await scanPool.close();
    const fx = buildScanFixture();
    const dir = join(fx.root, "retry-store");
    const layer = makeLayer({ id: "Packed", guid: "", title: "Packed", source: "workshop", dir: fx.addon }, 0);
    const run = vi.spyOn(scanPool, "run");
    const code = `
      const { parentPort: p } = require("node:worker_threads");
      p.on("message", ({ id, ack }) => {
        if (!ack) {
          p.postMessage({ id, seq: 0, items: [["p", "Incomplete.c", 0]],
            extra: { text: new SharedArrayBuffer(0), end: 0, binary: 0, source: "built" } });
        } else if (${failure === "worker exit"}) process.exit(3);
        else p.postMessage({ id, error: "sent a chunk, then failed" });
      });
    `;
    const start = vi.spyOn(scanPool as unknown as { start: typeof startScanWorker }, "start")
      .mockImplementationOnce(() => new Worker(code, { eval: true }));
    try {
      const first = layerText(layer, { dir });
      await expect(first).rejects.toThrow(failure === "worker exit" ? /exited with code 3/ : /sent a chunk, then failed/);
      if (failure === "job error") await scanPool.close();
      const t = await layerText(layer, { dir });
      const expected = await readLayerText(layer, { dir: join(fx.root, "oracle-store"), home: fx.root });
      expect(run).toHaveBeenCalledTimes(2);
      expect(t.paths).toEqual(expected.paths);
      expect(t.starts).toEqual(expected.starts);
      expect(t.text).toEqual(expected.text);
    } finally {
      start.mockRestore();
      run.mockRestore();
      await scanPool.close();
      rmSync(fx.root, { recursive: true, force: true });
    }
  });
}

for (const store of [true, false]) {
  it(`keeps the main thread responsive through a cold ${store ? "store" : "scan"} build`, async () => {
    await scanPool.close();
    const fx = heavyTextFixture();
    const layer = makeLayer(fx.layer, 0);
    let last = performance.now(), max = 0, ticks = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      max = Math.max(max, now - last);
      last = now;
      ticks++;
    }, 1);
    try {
      await wait(25);
      expect(ticks).toBeGreaterThan(0);
      max = 0;
      last = performance.now();
      const t = store ? await layerText(layer) : await scanText(layer, /\.c$/i);
      await wait(5);
      expect(t.paths).toHaveLength(80);
      if (store) {
        expect(t.source).toBe("built");
        expect(t.note).toBeUndefined();
      }
      console.log(`Cold ${store ? "store" : "scan"} build: main-thread max gap ${max.toFixed(1)} ms`);
      expect(max).toBeLessThanOrEqual(100);
    } finally {
      clearInterval(timer);
      await scanPool.close();
      fx.dispose();
    }
  }, 60_000);
}
