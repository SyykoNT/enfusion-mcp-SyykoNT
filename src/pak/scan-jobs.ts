import { readLayerText, readScanText, type LayerText } from "./text-store.js";
import { makeLayer } from "./stack.js";
import { builds, ranOn } from "./scan-trace.js";

export interface JobResult { items: unknown[]; extra?: unknown; chunkBytes?: number }

const layerOf = (l: { id: string; guid: string; title: string; kind: Parameters<typeof makeLayer>[0]["source"]; root: string; index: number }) =>
  makeLayer({ id: l.id, guid: l.guid, title: l.title, source: l.kind, dir: l.root }, l.index);

function textResult(t: LayerText): JobResult {
  const sab = new SharedArrayBuffer(t.text.length);
  t.text.copy(new Uint8Array(sab));
  const items: unknown[] = [];
  for (const [i, p] of t.paths.entries()) items.push(["p", p, t.starts[i]]);
  for (const p of t.skipped.overCap) items.push(["o", p]);
  for (const p of t.skipped.unreadable) items.push(["u", p]);
  return { items, extra: { text: sab, end: t.starts[t.starts.length - 1], binary: t.skipped.binary, source: t.source, note: t.note } };
}

export const jobs: Record<string, (args: any) => Promise<JobResult> | JobResult> = {
  async layerText(a: { layer: Parameters<typeof layerOf>[0]; dir: string; home: string }) {
    if (!a.dir) throw new Error("layerText requires dir");
    if (!a.home) throw new Error("layerText requires home");
    return textResult(await readLayerText(layerOf(a.layer), { dir: a.dir, home: a.home }));
  },
  async scanText(a: { layer: Parameters<typeof layerOf>[0]; keep: { source: string; flags: string } }) {
    return textResult(await readScanText(layerOf(a.layer), new RegExp(a.keep.source, a.keep.flags)));
  },
};
Object.setPrototypeOf(jobs, null);

if (process.env.ENFUSION_SCAN_TRACE === "1") {
  jobs.ping = (args: { items?: unknown[] }) => ({ items: args.items ?? [] });
  jobs.ranLog = () => ({ items: [...ranOn].map(([routine, ids]) => [routine, [...ids]]), extra: { builds: [...builds] } });
}
