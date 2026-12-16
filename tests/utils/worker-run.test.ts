import { describe, it, expect } from "vitest";
import { runWorker } from "../../src/utils/worker-run.js";

const PRE = `const { parentPort, workerData } = require("node:worker_threads");`;

describe("runWorker", () => {
  it("returns every message of a worker that finishes", async () => {
    const r = await runWorker<number>(`${PRE} for (let i = 0; i < workerData.n; i++) parentPort.postMessage(i);`, { n: 3 }, 5000);
    expect(r).toEqual({ messages: [0, 1, 2], partial: false });
  });

  it("stops a worker at the deadline and keeps what it posted", async () => {
    const t0 = Date.now();
    const r = await runWorker<string>(`${PRE} parentPort.postMessage("before"); for (;;) {}`, null, 300);
    expect(r).toEqual({ messages: ["before"], partial: true });
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("rejects on a worker error", async () => {
    await expect(runWorker(`throw new Error("boom")`, null, 5000)).rejects.toThrow("boom");
  });
});
