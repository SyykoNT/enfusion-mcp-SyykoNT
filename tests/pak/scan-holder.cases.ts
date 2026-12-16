import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { scanPool, startScanWorker } from "../../src/pak/scan-pool.js";
import { makeLayer } from "../../src/pak/stack.js";
import { layerText } from "../../src/pak/text-store.js";
import { holdBelow } from "../../src/utils/held-files.js";
import { buildScanFixture } from "../fixtures/scan-fixture.js";

const path = (p: string) => JSON.stringify(new URL(p, import.meta.url).href);
const tsx = JSON.stringify(createRequire(import.meta.url).resolve("tsx/esm/api"));
const here = JSON.stringify(import.meta.url);
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw e;
  }
};

for (const at of ["startup", "lock"]) {
  it.skipIf(process.platform !== "win32")(`closes the exact holder pipe on worker death at ${at} and rebuilds`, async () => {
    const fx = buildScanFixture();
    const home = join(fx.root, "home"), dir = join(home, "pak-text");
    mkdirSync(home);
    const controlDir = join(home, "control");
  const control = await holdBelow(home, ["control"]);
    const marker = join(controlDir, "marker");
    writeFileSync(marker, "control");
    let announce!: (m: { helper: number; lock?: string }) => void;
    const announced = new Promise<{ helper: number; lock?: string }>((r) => { announce = r; });
    const pool = scanPool as unknown as { start: typeof startScanWorker };
    const start = vi.spyOn(pool, "start").mockImplementationOnce(() => {
      const code = `
        const { parentPort } = require("node:worker_threads");
        const cp = require("node:child_process");
        const { join } = require("node:path");
        let pid;
        const pause = (lock) => {
          parentPort.postMessage({ helper: pid, lock });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
        };
        const spawn = cp.spawn;
        cp.spawn = (...args) => {
          const c = spawn(...args);
          if (args[0] === "powershell") {
            pid = c.pid;
            if (${at === "startup"}) pause();
          }
          return c;
        };
        require("node:module").syncBuiltinESMExports();
        const { import: load } = require(${tsx}).register({ namespace: "held-store-test" });
        load(${path("../../src/utils/held-files.ts")}, ${here}).then(({ heldSeam }) => {
          heldSeam.before = ({ op, name }) => {
            if (${at === "lock"} && op === "remove" && name.endsWith(".offsets")) {
              pause(join(${JSON.stringify(dir)}, name.replace(/\\.offsets$/, ".lock")));
            }
          };
          return load(${path("../../src/pak/scan-worker.ts")}, ${here});
        })
          .catch((e) => { console.error(e); process.exit(1); });
      `;
      const w = new Worker(code, { eval: true });
      w.on("message", (m) => { if (m.helper) announce(m); });
      return w;
    });
    const layer = makeLayer({ id: "Base", guid: "", title: "Base", source: "vanilla", dir: fx.base }, 0);
    try {
      const pending = layerText(layer, { dir, home });
      const failed = expect(pending).rejects.toThrow(/scan worker stopped/);
      const record = await Promise.race([announced, wait(12_000, undefined, { ref: false })]);
      expect(record).toBeDefined();
      const { helper, lock } = record!;
      expect(alive(helper)).toBe(true);
      if (at === "lock") expect(readFileSync(lock!, "utf8")).toBe(String(process.pid));
      else expect(existsSync(dir) && readdirSync(dir).some((n) => n.endsWith(".lock"))).toBe(false);
      const started = performance.now();
      await scanPool.close();
      await failed;
      while (alive(helper) && performance.now() - started < 5000) await wait(20);
      expect(alive(helper), `holder ${helper} still alive after pipe closure`).toBe(false);
      expect(await control.held.touch("marker")).toBe(true);
      console.log(`Ended holder ${helper} after ${(performance.now() - started).toFixed(1)} ms at ${at}; control holder answered`);
      if (lock) expect(existsSync(lock)).toBe(true);
      const retry = await layerText(layer, { dir, home });
      expect(retry.source).toBe("built");
      expect(retry.note ?? "").not.toMatch(/not stored|not written/);
      expect(readdirSync(dir).filter((n) => /\.(text|offsets)$/.test(n))).toHaveLength(2);
      if (lock) expect(existsSync(lock)).toBe(false);
    } finally {
      start.mockRestore();
      await scanPool.close();
      await control.held.release();
      rmSync(fx.root, { recursive: true, force: true });
    }
  }, 40_000);
}
