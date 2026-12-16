import type { BigIntStats, Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { ReloadLog } from "./reload-log.js";

const DAY = 86_400_000;
const ROLLOVER = DAY / 2;
const HEADER = /^Log .* started at (\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) \((\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) UTC\)/;

export interface MarkTimes {
  ts: number;
  ta: number;
}

export type Compiled = { start: number; error: number } | { failed: true } | { unchecked: string };

export function compiledAt(log: ReloadLog, { ts, ta }: MarkTimes, reloaded: boolean, now = Date.now()): Compiled {
  const no = (unchecked: string) => ({ unchecked });
  const at = log.atMarker;
  const failure = reloaded ? log.failure : (log.broken ?? at?.failure);
  if (failure || !at) return no(failure ?? log.failure ?? "the request marker could not be read back");
  if (!reloaded && at.run === "unknown") return no("log state unknown at the request");
  if (!reloaded && at.run === "open") return no("a reload is running");
  const compile = reloaded ? log.compile : at.compile;
  if (compile.state === "indeterminate") return no("last compile unknown");
  if (compile.state === "none") return no("no compile in the log");

  const h = HEADER.exec(log.header ?? "");
  if (!h) return no("the log header could not be read");
  const field = (i: number) => {
    const t = Date.UTC(+h[i], +h[i + 1] - 1, +h[i + 2], +h[i + 3], +h[i + 4], +h[i + 5]);
    return new Date(t).toISOString().startsWith(`${h[i]}-${h[i + 1]}-${h[i + 2]}T${h[i + 3]}:${h[i + 4]}:${h[i + 5]}`) ? t : NaN;
  };
  const local = field(1);
  const utc = field(7);
  if (Number.isNaN(local + utc)) return no("the log header could not be read");
  if (ta < ts) return no("this PC's clock went back during the marker call");
  if (local - utc !== -new Date(now).getTimezoneOffset() * 60_000) return no("the local UTC offset differs from the log header's");

  const clockOf = (i: number) => log.records[i].clock;

  const timeOf = (index: number) => {
    let days = 0;
    for (let i = 1; i <= index; i++) if (clockOf(i - 1) - clockOf(i) > ROLLOVER) days++;
    return utc + clockOf(index) - (((local % DAY) + DAY) % DAY) + days * DAY;
  };
  const marked = timeOf(at.record);
  if (marked < ts - 1_000 || marked > ta + 1_000) return no("the log times do not match this PC's clock");
  if (compile.state === "failed") return { failed: true };
  const took = compile.record!;
  for (let i = Math.min(took, at.record) + 1; i <= Math.max(took, at.record); i++) {
    const back = clockOf(i - 1) - clockOf(i);
    if (back > 0 && back <= ROLLOVER) return no("the log clock goes back between the compile and the request marker");
  }
  return { start: timeOf(took) - compile.tookMs!, error: ta - ts + 2_000 };
}

const changed = () => Object.assign(new Error(), { code: "SCRIPTS_CHANGED" });
const identity = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.birthtimeMs}`;
const listing = (entries: Dirent[]) => entries
  .map((e) => JSON.stringify([e.name, e.isDirectory(), e.isSymbolicLink()])).sort().join("\n");

export const scriptsProbe = {
  stat: async (_path: string, s: BigIntStats) => ({
    mtimeMs: Number(s.mtimeNs) / 1e6,
    birthtimeMs: Number(s.birthtimeNs) / 1e6,
  }),
};

export interface Scripts {
  files: { path: string; time: number }[];
  skipped: string[];
}

export async function walkScripts(gproj: string | undefined): Promise<Scripts | { unchecked: string }> {
  if (!gproj || !isAbsolute(gproj)) return { unchecked: "the Workbench has no absolute -gproj" };
  const addon = dirname(gproj);
  const out: Scripts = { files: [], skipped: [] };
  const code = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "read error";
  const gone = (e: unknown): never => {
    throw ["ENOENT", "ENOTDIR"].includes(code(e)) ? changed() : e;
  };
  try {
    const root = await lstat(join(addon, "Scripts"), { bigint: true }).catch((e: unknown) => {
      if (code(e) !== "ENOENT") throw e;
    });
    if (root?.isSymbolicLink()) return { unchecked: "the Scripts folder is a link" };
    if (!root?.isDirectory()) return { unchecked: "no Scripts folder" };
    const entriesAt = (rel: string) => readdir(join(addon, rel), { withFileTypes: true }).catch(gone);
    const statAt = (rel: string) => lstat(join(addon, rel), { bigint: true }).catch(gone);
    const seen: { path: string; stat: BigIntStats; entries?: string }[] = [];
    const record = (path: string, stat: BigIntStats) => {
      const entry: (typeof seen)[number] = { path, stat };
      seen.push(entry);
      return entry;
    };
    const walk = async (folder: (typeof seen)[number]): Promise<void> => {
      const rel = folder.path;
      const entries = await entriesAt(rel);
      folder.entries = listing(entries);
      const children = [];
      for (const entry of entries) {
        const path = `${rel}/${entry.name}`;
        if (entry.isSymbolicLink()) out.skipped.push(path);
        else if (entry.isDirectory() || /\.c$/i.test(entry.name)) {
          const s = await statAt(path);
          if (!(entry.isDirectory() ? s.isDirectory() : s.isFile())) throw changed();
          children.push(record(path, s));
        }
      }
      for (const child of children) {
        if (child.stat.isDirectory()) await walk(child);
        else {
          const s = await scriptsProbe.stat(join(addon, child.path), child.stat);
          if (!Number.isFinite(s.mtimeMs) || !Number.isFinite(s.birthtimeMs)) throw Object.assign(new Error(), { code: "no file time" });
          out.files.push({ path: child.path, time: Math.max(s.mtimeMs, s.birthtimeMs) });
        }
      }
    };
    await walk(record("Scripts", root));
    for (const entry of seen.reverse()) {
      if (entry.entries !== undefined && listing(await entriesAt(entry.path)) !== entry.entries) throw changed();
      const current = await statAt(entry.path);
      if (!(entry.stat.isDirectory() ? current.isDirectory() : current.isFile()) || identity(current) !== identity(entry.stat)) throw changed();
    }
  } catch (e) {
    if (code(e) === "SCRIPTS_CHANGED") return { unchecked: "the Scripts folder changed during the check" };
    return { unchecked: `could not read the scripts (${code(e)})` };
  }
  return out;
}

const SHOWN = 10;
const capped = (items: string[]) => [...items.slice(0, SHOWN), ...(items.length > SHOWN ? [`and ${items.length - SHOWN} more`] : [])];
const pad = (n: number) => String(n).padStart(2, "0");
const localTime = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

export function staleLines({ files, skipped }: Scripts, { start, error }: { start: number; error: number }): string {
  const near = ` (edited within ${(error / 1000).toFixed(3)} s of the compile, may be included)`;
  const listed = files
    .filter((f) => f.time > start - error)
    .map((f) => (f.time > start + error ? f.path : f.path + near))
    .sort();
  const lines: string[] = [];
  if (listed.length) lines.push("**Scripts changed since the last compile:**", ...capped(listed), `Play runs the scripts compiled at ${localTime(start)}.`);
  if (skipped.length) lines.push("Links under Scripts that were not checked:", ...capped(skipped.sort()));
  return lines.join("\n");
}
