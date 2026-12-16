import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { MCP_HOME } from "../config.js";
import { LinkRefused, attributesOf, createIdentifiedIn, createIn, holdBelow, removeIn, sha256, type Held } from "../utils/held-files.js";
import { isProbablyText } from "../tools/game-read.js";
import { pakSig, vfsOf, type Layer } from "./stack.js";
import { scanPool } from "./scan-pool.js";
import { note as trace } from "./scan-trace.js";

export interface LayerText {
  text: Buffer;
  paths: string[];
  starts: Float64Array;
  skipped: { overCap: string[]; binary: number; unreadable: string[] };
  source: "store" | "built" | "fresh";
  note?: string;
}

export const TEXT_EXTS = ["c", "et", "conf", "ct", "layout"];
const TEXT_EXT = new RegExp(`\\.(${TEXT_EXTS.join("|")})$`, "i");
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_LAYER_BYTES = 512 * 1024 * 1024;
const FORMAT = 2;
export const isPak = (p: string) => /\.pak$/i.test(p);
export const WAIT_MS = 60_000;
const POLL_MS = 100;
const DAY = 24 * 3600_000;
const PRUNE_AFTER = 30 * DAY;
const STORE_NAME = /^pt-([0-9a-f]{16})\.(text|offsets|lock|(?:text|offsets)\.\d+\.tmp)$/;

const inflight = new Map<string, Promise<LayerText>>();
const touched = new Set<string>();
const pruned = new Set<string>();

const del = async (held: Held, p: string, sha?: string, id?: string) => {
  try {
    await removeIn(held, dirname(p), basename(p), sha, id ? { id } : undefined);
  } catch {
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  if (pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

type Parts = Omit<LayerText, "source" | "note">;
type Attributes = typeof attributesOf;

async function collect(paths: string[], size: (p: string) => number, read: (p: string) => Buffer | null, keep = TEXT_EXT): Promise<Parts> {
  const chunks: Buffer[] = [], kept: string[] = [], starts = [0];
  const skipped: Parts["skipped"] = { overCap: [], binary: 0, unreadable: [] };
  let at = 0, since = Date.now();
  for (const p of paths) {
    if (!keep.test(p)) continue;
    let buf: Buffer | null = null;
    try {
      const n = size(p);
      if (n > MAX_FILE_BYTES || at + n > MAX_LAYER_BYTES) { skipped.overCap.push(p); continue; }
      buf = read(p);
    } catch {
    }
    if (!buf) skipped.unreadable.push(p);
    else if (!isProbablyText(buf)) skipped.binary++;
    else { chunks.push(buf); kept.push(p); starts.push((at += buf.length)); }
    if (Date.now() - since > 50) { await new Promise((r) => setImmediate(r)); since = Date.now(); }
  }
  return { text: Buffer.concat(chunks, at), paths: kept, starts: Float64Array.from(starts), skipped };
}

async function fromPaks(layer: Layer, keep?: RegExp): Promise<Parts> {
  const v = vfsOf(layer.root);
  const parts = await collect(v?.allFilePaths() ?? [], (p) => v!.fileSize(p), (p) => v!.readFile(p), keep);
  parts.skipped.unreadable.push(...(v?.unread ?? []).map((p) => basename(p)));
  return parts;
}

function fresh(layer: Layer, keep?: RegExp): Promise<Parts> {
  trace("layerText.fresh", layer.root);
  const paths = layer.list("").filter((p) => !/(^|\/)\.git(\/|$)/i.test(p));
  return collect(paths, (p) => {
    const n = layer.size?.(p);
    if (n == null) throw new Error(`${p} is not a file`);
    return n;
  }, (p) => layer.read(p), keep);
}

function storeFiles(dir: string, root: string) {
  const base = join(dir, `pt-${createHash("sha256").update(resolve(root)).digest("hex").slice(0, 16)}`);
  return {
    text: `${base}.text`,
    offsets: `${base}.offsets`,
    lock: `${base}.lock`,
    tmp: (kind: "text" | "offsets", pid: number) => `${base}.${kind}.${pid}.tmp`,
  };
}
type Files = ReturnType<typeof storeFiles>;

const digest = (p: Parts) => createHash("sha256").update(p.text).update(JSON.stringify([p.paths, Array.from(p.starts), p.skipped])).digest("hex");

function readStore(f: Files, key: string): Parts | string | null {
  if (!existsSync(f.text) && !existsSync(f.offsets)) return null;
  let h: any, text: Buffer;
  try {
    h = JSON.parse(readFileSync(f.offsets, "utf-8"));
    if (h?.format < FORMAT) return null;
    if (h?.format !== FORMAT) return "bad header";
    if (h.key !== key) return "paks changed";
    if (statSync(f.text).size > MAX_LAYER_BYTES) return "too large";
    text = readFileSync(f.text);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "incomplete pair" : "bad header";
  }
  if (text.length !== h.length) return "length mismatch";
  const s = h.starts;
  if (!Array.isArray(h.paths) || !Array.isArray(s) || s.length !== h.paths.length + 1) return "path count mismatch";
  if (s[0] !== 0 || s[s.length - 1] !== text.length || s.some((x: unknown, i: number) => !Number.isInteger(x) || (i > 0 && (x as number) < s[i - 1]))) return "bad offsets";
  const parts: Parts = { text, paths: h.paths, starts: Float64Array.from(s), skipped: h.skipped };
  return digest(parts) === h.hash ? parts : "hash mismatch";
}

async function write(held: Held, f: Files, key: string, p: Parts) {
  const header = { format: FORMAT, key, length: p.text.length, hash: digest(p), paths: p.paths, starts: Array.from(p.starts), skipped: p.skipped };
  let made: string | undefined;
  try {
    made = await createIdentifiedIn(held, dirname(f.text), basename(f.text), p.text);
    if (!made) throw new Error(`${f.text} appeared while the store was built`);
    if (!(await createIn(held, dirname(f.offsets), basename(f.offsets), Buffer.from(JSON.stringify(header))))) throw new Error(`${f.offsets} appeared while the store was built`);
  } catch (e) {
    if (made) await del(held, f.text, undefined, made);
    throw e;
  }
}

const busy = (e: unknown) => ["EPERM", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "");

const tryLock = async (held: Held, lock: string): Promise<boolean | string> => {
  try {
    if (lstatSync(lock, { throwIfNoEntry: false })) return false;
    return await createIn(held, dirname(lock), basename(lock), Buffer.from(String(process.pid)));
  } catch (e) {
    try {
      statSync(lock);
      return false;
    } catch (s) {
      if (busy(s)) return false;
      return (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    }
  }
};

async function takeStale(held: Held, f: Files) {
  let pid: number, mtime: number, text: string;
  try {
    text = readFileSync(f.lock, "utf-8");
    pid = Number.parseInt(text, 10);
    mtime = statSync(f.lock).mtimeMs;
  } catch {
    return;
  }
  const age = Date.now() - mtime;
  if (age < 2 * WAIT_MS && (Number.isNaN(pid) ? age < 5000 : alive(pid))) return;
  await del(held, f.lock, sha256(text));
  if (!Number.isNaN(pid)) for (const k of ["text", "offsets"] as const) await del(held, f.tmp(k, pid));
}

const release = (held: Held, lock: string) => del(held, lock, sha256(String(process.pid)));

const touch = async (held: Held, path: string) => {
  await held.touch(basename(path)).catch(() => false);
};

async function markUse(held: Held, offsets: string) {
  if (touched.has(offsets)) return;
  touched.add(offsets);
  try {
    if (Date.now() - statSync(offsets).mtimeMs > DAY) await touch(held, offsets);
  } catch {
  }
}

async function prune(held: Held, dir: string) {
  if (pruned.has(dir)) return;
  pruned.add(dir);
  const now = Date.now();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const n = entry.name, m = STORE_NAME.exec(n);
    if ((!m && !/^\.emcp-tmp-[0-9a-f]{32}$/.test(n)) || !entry.isFile()) continue;
    try {
      const offsets = m && join(dir, `pt-${m[1]}.offsets`);
      const used = statSync(m?.[2] === "text" && offsets && existsSync(offsets) ? offsets : join(dir, n)).mtimeMs;
      if (now - used > PRUNE_AFTER) await del(held, join(dir, n));
    } catch {
    }
  }
}

function plainFiles(f: Files) {
  for (const p of [f.text, f.offsets, f.lock, f.tmp("text", process.pid), f.tmp("offsets", process.pid)]) {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new LinkRefused(`refused: ${p} is a link or a folder`);
  }
}

async function stored(layer: Layer, home: string, wanted: string, attributes: Attributes): Promise<LayerText> {
  trace("layerText.store", layer.root);
  let store: Awaited<ReturnType<typeof holdBelow>>;
  try {
    store = await holdBelow(home, relative(home, wanted).split(sep), attributes);
  } catch (e) {
    if (e instanceof LinkRefused) throw e;
    return { ...(await fromPaks(layer)), source: "built", note: `store folder not writable (${(e as Error).message}): read from the paks, not stored` };
  }
  try {
    return await inStore(layer, store.dir, store.held);
  } finally {
    await store.held.release();
  }
}

function withLinks(layer: Layer, t: LayerText): LayerText {
  const { links } = pakSig(layer.root);
  return links.length ? { ...t, note: [t.note, `linked entries skipped: ${links.join(", ")}`].filter(Boolean).join("; ") } : t;
}

async function inStore(layer: Layer, dir: string, held: Held): Promise<LayerText> {
  const f = storeFiles(dir, layer.root);
  plainFiles(f);
  await prune(held, dir);
  const key = pakSig(layer.root).sig;
  const started = Date.now();
  for (;;) {
    plainFiles(f);
    const r = readStore(f, key);
    if (r && typeof r !== "string") { await markUse(held, f.offsets); return { ...r, source: "store" }; }
    const got = await tryLock(held, f.lock);
    if (got === true) break;
    if (got) return { ...(await fromPaks(layer)), source: "built", note: `store folder not writable (${got}): read from the paks, not stored` };
    if (Date.now() - started > WAIT_MS) {
      return { ...(await fromPaks(layer)), source: "built", note: `another process held the store lock for over ${WAIT_MS / 1000} s: read from the paks, not stored` };
    }
    await takeStale(held, f);
    await sleep(POLL_MS);
  }
  let beating = Promise.resolve();
  const beat = setInterval(() => (beating = touch(held, f.lock)), WAIT_MS / 4);
  try {
    const r = readStore(f, key);
    if (r && typeof r !== "string") { await markUse(held, f.offsets); return { ...r, source: "store" }; }
    let note = r ? `store ${r}: deleted and rebuilt` : undefined;
    await del(held, f.offsets);
    await del(held, f.text);
    const parts = await fromPaks(layer);
    if (parts.skipped.unreadable.some(isPak)) return { ...parts, source: "built", note };
    try {
      await write(held, f, key, parts);
      trace("layerText.built", layer.root);
      touched.add(f.offsets);
    } catch (e) {
      note = `${note ? `${note}; ` : ""}store not written: ${(e as Error).message}`;
    }
    return { ...parts, source: "built", note };
  } finally {
    clearInterval(beat);
    await beating;
    await release(held, f.lock);
  }
}

export function layerText(layer: Layer, opts: { dir?: string; home?: string; attributes?: Attributes } = {}): Promise<LayerText> {
  if (opts.attributes !== undefined) throw new Error("layerText cannot send the attributes option to the scan worker");
  if (opts.dir !== undefined) {
    const dir = resolve(opts.dir);
    return dispatchLayerText(layer, dir, resolve(opts.home ?? dirname(dir)));
  }
  return dispatchLayerText(layer, resolve(MCP_HOME, "pak-text"), resolve(opts.home ?? MCP_HOME));
}

function dispatchLayerText(layer: Layer, dir: string, home: string): Promise<LayerText> {
  const args = { layer: layerArg(layer), dir, home };
  if (layer.kind === "loose") return viaWorker("layerText", args);
  const k = `${dir}|${resolve(layer.root)}`;
  let p = inflight.get(k);
  if (!p) {
    p = viaWorker("layerText", args).finally(() => inflight.delete(k));
    inflight.set(k, p);
  }
  return p;
}

export function readLayerText(layer: Layer, opts: { dir: string; home: string; attributes?: Attributes }): Promise<LayerText> {
  if (layer.kind === "loose") return fresh(layer).then((p) => ({ ...p, source: "fresh" }));
  return stored(layer, opts.home, opts.dir, opts.attributes ?? attributesOf).then((t) => withLinks(layer, t));
}

export async function readScanText(layer: Layer, keep: RegExp): Promise<LayerText> {
  trace("scanText", layer.root);
  const t: LayerText = { ...(await (layer.kind === "loose" ? fresh(layer, keep) : fromPaks(layer, keep))), source: "fresh" };
  return layer.kind === "loose" ? t : withLinks(layer, t);
}

type LayerArg = Pick<Layer, "id" | "guid" | "title" | "kind" | "root" | "index">;
const layerArg = (l: Layer): LayerArg => ({ id: l.id, guid: l.guid, title: l.title, kind: l.kind, root: l.root, index: l.index });

function fromChunks(extra: { text: SharedArrayBuffer; end: number; binary: number; source: LayerText["source"]; note?: string }, items: unknown[]): LayerText {
  const paths: string[] = [], starts: number[] = [], skipped: LayerText["skipped"] = { overCap: [], binary: extra.binary, unreadable: [] };
  for (const [tag, path, start] of items as [string, string, number][]) {
    if (tag === "p") { paths.push(path); starts.push(start); }
    else if (tag === "o") skipped.overCap.push(path);
    else skipped.unreadable.push(path);
  }
  starts.push(extra.end);
  return { text: Buffer.from(extra.text), paths, starts: Float64Array.from(starts), skipped, source: extra.source, note: extra.note };
}

async function viaWorker(job: "layerText" | "scanText", args: object): Promise<LayerText> {
  const items: unknown[] = [];
  let extra: any;
  await scanPool.run(job, args, (c) => { if (c.seq === 0) extra = c.extra; for (const x of c.items) items.push(x); });
  return fromChunks(extra, items);
}

export const scanText = (layer: Layer, keep: RegExp): Promise<LayerText> =>
  viaWorker("scanText", { layer: layerArg(layer), keep: { source: keep.source, flags: keep.flags } });
