import { parentPort } from "node:worker_threads";
import { LinkRefused } from "../utils/held-files.js";
import { CHUNK_BYTES } from "./scan-pool.js";
import { jobs, type JobResult } from "./scan-jobs.js";

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");

export function splitItems(items: unknown[], limit = CHUNK_BYTES): { batches: unknown[][]; oversize: number; maxBytes: number } {
  const batches: unknown[][] = [];
  let cur: unknown[] = [], size = 2, oversize = 0, maxBytes = 0;
  const flush = () => {
    if (!cur.length) return;
    batches.push(cur);
    if (cur.length > 1) maxBytes = Math.max(maxBytes, size);
    cur = [];
    size = 2;
  };
  for (const item of items) {
    const n = bytes(item);
    if (n + 2 > limit) {
      flush();
      batches.push([item]);
      oversize++;
      continue;
    }
    if (cur.length && size + 1 + n > limit) flush();
    size += n + (cur.length ? 1 : 0);
    cur.push(item);
  }
  flush();
  if (!batches.length) batches.push([]);
  return { batches, oversize, maxBytes };
}

const WINDOW = 2;
const credit = new Map<number, { n: number; cancelled: boolean; wake?: () => void }>();

const port = parentPort;
if (port) {
  port.on("message", async (m: { id: number; job?: string; args?: any; chunkBytes?: number; ack?: boolean; cancel?: boolean }) => {
    if (m.ack) {
      const c = credit.get(m.id);
      if (c) { if (m.cancel) c.cancelled = true; else c.n++; c.wake?.(); }
      return;
    }
    const c = { n: WINDOW, cancelled: false } as { n: number; cancelled: boolean; wake?: () => void };
    credit.set(m.id, c);
    try {
      const run = jobs[m.job!];
      if (!run) throw new Error(`unknown scan job ${m.job}`);
      const r: JobResult = await run(m.args);
      const { batches, oversize, maxBytes } = splitItems(r.items, m.chunkBytes ?? r.chunkBytes ?? CHUNK_BYTES);
      for (const [seq, items] of batches.entries()) {
        while (c.n <= 0 && !c.cancelled) await new Promise<void>((res) => (c.wake = res));
        if (c.cancelled) return;
        c.n--;
        port.postMessage({ id: m.id, seq, items, ...(seq === 0 && r.extra !== undefined ? { extra: r.extra } : {}) });
      }
      port.postMessage({ id: m.id, done: true, count: batches.length, oversize, maxBytes });
    } catch (e) {
      port.postMessage({ id: m.id, error: e instanceof Error ? e.message : String(e), kind: e instanceof LinkRefused ? "LinkRefused" : undefined });
    } finally {
      credit.delete(m.id);
    }
  });
}
