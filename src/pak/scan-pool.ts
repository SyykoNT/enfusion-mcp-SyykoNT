import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { LinkRefused } from "../utils/held-files.js";

export const CHUNK_BYTES = 4 * 1024 * 1024;

export interface Chunk { seq: number; items: unknown[]; extra?: any }
export interface ScanStats { count: number; oversize: number; maxBytes: number }

type Msg =
  | { id: number; seq: number; items: unknown[]; extra?: unknown }
  | { id: number; done: true; count: number; oversize?: number; maxBytes?: number }
  | { id: number; error: string; kind?: "LinkRefused" };

interface Pending {
  id: number;
  job: string;
  args: unknown;
  onChunk?: (c: Chunk) => void;
  next: number;
  resolve: (s: ScanStats) => void;
  reject: (e: Error) => void;
}

export function startScanWorker(): Worker {
  if (!import.meta.url.endsWith(".ts")) return new Worker(new URL("./scan-worker.js", import.meta.url));
  const tsx = createRequire(import.meta.url).resolve("tsx/esm/api");
  const code = `require(${JSON.stringify(tsx)}).tsImport(${JSON.stringify(new URL("./scan-worker.ts", import.meta.url).href)}, ${JSON.stringify(import.meta.url)}).catch((e) => { console.error(e); process.exit(1); });`;
  return new Worker(code, { eval: true });
}

const msgOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class ScanPool {
  private w: Worker | null = null;
  private queue: Pending[] = [];
  private active: Pending | null = null;
  private nextId = 1;
  private inbox: { w: Worker; m: Msg }[] = [];
  private draining = false;
  chunkBytes?: number;

  constructor(private start: () => Worker = startScanWorker) {}

  get started(): boolean {
    return this.w !== null;
  }

  run(job: string, args: unknown, onChunk?: (c: Chunk) => void): Promise<ScanStats> {
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, job, args, onChunk, next: 0, resolve, reject });
      this.pump();
    });
  }

  close(): Promise<number> | undefined {
    const w = this.w;
    this.died(w, "closed");
    return w?.terminate();
  }

  private spawn(): Worker {
    const w = this.start();
    w.unref();
    w.on("message", (m: Msg) => this.receive(w, m));
    w.on("error", (e) => this.died(w, msgOf(e)));
    w.on("exit", (code) => this.died(w, `exited with code ${code}`));
    return w;
  }

  private pump(): void {
    const p = this.queue[0];
    if (this.active || !p) return;
    let w: Worker;
    try {
      w = this.w ??= this.spawn();
    } catch (e) {
      this.queue.shift();
      p.reject(new Error(`scan worker could not start: ${msgOf(e)}`));
      this.pump();
      return;
    }
    this.queue.shift();
    this.active = p;
    w.ref();
    w.postMessage({ id: p.id, job: p.job, args: p.args, chunkBytes: this.chunkBytes });
  }

  private settle(p: Pending, fail?: Error, stats?: ScanStats): void {
    if (this.active !== p) return;
    this.active = null;
    if (fail) this.w?.postMessage({ ack: true, id: p.id, cancel: true });
    if (!this.queue.length) this.w?.unref();
    if (fail) p.reject(fail);
    else p.resolve(stats!);
    this.pump();
  }

  private receive(w: Worker, m: Msg): void {
    this.inbox.push({ w, m });
    if (!this.draining) {
      this.draining = true;
      setImmediate(() => this.drain());
    }
  }

  private drain(): void {
    const e = this.inbox.shift();
    if (e) this.onMessage(e.w, e.m);
    if (this.inbox.length) setImmediate(() => this.drain());
    else this.draining = false;
  }

  private onMessage(w: Worker, m: Msg): void {
    const p = this.active;
    if (w !== this.w || !p || m.id !== p.id) return;
    if ("error" in m) return this.settle(p, m.kind === "LinkRefused" ? new LinkRefused(m.error) : new Error(m.error));
    if ("done" in m) {
      const complete = m.done === true && m.count >= 1 && p.next === m.count;
      return this.settle(p, complete ? undefined : new Error(`scan job ${p.job} incomplete: ${p.next} of ${m.count} messages`),
        { count: m.count, oversize: m.oversize ?? 0, maxBytes: m.maxBytes ?? 0 });
    }
    if (m.seq !== p.next) return this.settle(p, new Error(`scan job ${p.job} sent message ${m.seq} where ${p.next} was due`));
    p.next++;
    try {
      p.onChunk?.({ seq: m.seq, items: m.items, extra: m.extra });
    } catch (e) {
      return this.settle(p, e instanceof Error ? e : new Error(String(e)));
    }
    w.postMessage({ ack: true, id: p.id });
  }

  private died(w: Worker | null, reason: string): void {
    if (!w || w !== this.w) return;
    this.w = null;
    this.inbox = [];
    const err = new Error(`scan worker stopped: ${reason}`);
    const all = [this.active, ...this.queue].filter((p): p is Pending => !!p);
    this.active = null;
    this.queue = [];
    for (const p of all) p.reject(err);
  }
}

export const scanPool = new ScanPool();
