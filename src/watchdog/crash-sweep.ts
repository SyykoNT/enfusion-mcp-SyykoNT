import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { classifyCrashRoot, hashFileChunks, holdCrashFolder, type CrashRoot } from "../utils/held-files.js";
import { copyCrashRun } from "./auth.js";
import { crashFiles } from "./signals.js";

export interface SweepOpts {
  skipDirs?: string[];
  liveSince?: number;
  now?: () => number;
  capMs?: number;
}

export interface SweepResult {
  saved: { folder: string; dest: string }[];
  errors: string[];
  capped: boolean;
  unreached?: string[];
  rootError?: string;
  skipped?: string[];
}

const FOLDER = /^logs_(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)$/;
const startOf = (name: string): number => {
  const m = FOLDER.exec(name)!;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
};
const sha = (path: string) => {
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${path} is not a regular file`);
    return hashFileChunks(fd, st.size);
  } finally {
    closeSync(fd);
  }
};
const norm = (p: string) => resolve(p).toLowerCase();
const unreadable = (path: string): string | undefined => {
  try {
    const fd = openSync(path, "r");
    try {
      readSync(fd, Buffer.alloc(1), 0, 1, 0);
    } finally {
      closeSync(fd);
    }
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
};
const MAX_COPIES = 3;

export const hasCrashEntry = (text: string) => /^Unhandled exception\s*$/m.test(text);
export const isCrashDump = (file: string) => !/^FREEZE_/i.test(file);

async function savedIndex(root: CrashRoot): Promise<{ dir: string; files: Map<string, number> }[]> {
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root.path, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const index: { dir: string; files: Map<string, number> }[] = [];
  for (const d of dirs) {
    const dir = join(root.path, d);
    try {
      const held = root.from ? await holdCrashFolder(root, dir) : undefined;
      if (root.from && !held) continue;
      try {
        const files = new Map<string, number>();
        for (const f of readdirSync(dir)) {
          const st = held ? await held.inspect(f) : statSync(join(dir, f));
          if (st && (!("isFile" in st) || st.isFile())) files.set(f.toLowerCase(), st.size);
        }
        index.push({ dir, files });
      } finally {
        await held?.release();
      }
    } catch {
    }
  }
  return index;
}

async function sameKey(root: CrashRoot, dir: string, key: string, source: string): Promise<boolean> {
  try {
    if (!root.from) return sha(source) === sha(join(dir, key));
    const held = await holdCrashFolder(root, dir);
    if (!held) return false;
    try {
      return sha(source) === (await held.inspect(key, true))?.sha;
    } finally {
      await held.release();
    }
  } catch {
    return false;
  }
}

const occupied = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });

export async function saveCrashFolders(logsRoot: string, destRoot: string, o: SweepOpts = {}): Promise<SweepResult> {
  const now = o.now ?? Date.now;
  const t0 = now();
  const res: SweepResult = { saved: [], errors: [], capped: false };
  let names: string[];
  try {
    names = readdirSync(logsRoot);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") res.rootError = e instanceof Error ? e.message : String(e);
    return res;
  }
  const skip = new Set((o.skipDirs ?? []).map(norm));
  let index: Awaited<ReturnType<typeof savedIndex>> | undefined;
  let root: CrashRoot | undefined;
  const folders = names.filter((n) => FOLDER.test(n)).sort().reverse();
  for (const [i, folder] of folders.entries()) {
    if (i > 0 && now() - t0 >= (o.capMs ?? 5000)) {
      res.capped = true;
      res.unreached = folders.slice(i);
      break;
    }
    const src = join(logsRoot, folder);
    if (o.liveSince !== undefined && startOf(folder) >= o.liveSince - 3000) {
      (res.skipped ??= []).push(folder);
      continue;
    }
    if (skip.has(norm(src))) continue;
    try {
      const files = readdirSync(src);
      const dumps = files.filter((f) => /\.mdmp$/i.test(f)).sort();
      const log = files.find((f) => f.toLowerCase() === "crash.log");
      if (!dumps.some(isCrashDump) && !(log && hasCrashEntry(readFileSync(join(src, log), "utf-8")))) continue;
      const all = crashFiles(files).copy;
      const bad = all.flatMap((f) => {
        const why = unreadable(join(src, f));
        return why ? [[f, why] as const] : [];
      });
      res.errors.push(...bad.map(([f, why]) => `${folder}: ${f} unreadable (${why})`));
      const ok = all.filter((f) => !bad.some(([b]) => b === f));
      const key = [log, ...dumps].find((f) => f !== undefined && ok.includes(f));
      const want = ok.map((f) => [f, statSync(join(src, f)).size] as const);
      root ??= classifyCrashRoot(destRoot);
      const copies = (index ??= await savedIndex(root));
      let saved = false;
      for (const c of copies) {
        if (want.length && want.every(([f, size]) => c.files.get(f.toLowerCase()) === size) && (!key || await sameKey(root, c.dir, key, join(src, key)))) {
          saved = true;
          break;
        }
      }
      if (saved) continue;
      const last = `${folder}_${MAX_COPIES}`;
      if (occupied(join(root.path, last))) {
        const c = copies.find((x) => basename(x.dir).toLowerCase() === last.toLowerCase());
        const off = want.find(([f, size]) => c?.files.get(f.toLowerCase()) !== size)?.[0];
        const why = !off ? `${key ?? "its files"} changed` : c?.files.has(off.toLowerCase()) ? `${off} size changed` : `${off} unreadable`;
        res.errors.push(`${folder}: not saved after ${MAX_COPIES} copies: ${why}`);
        continue;
      }
      let name = folder;
      for (let n = 2; occupied(join(root.path, name)); n++) name = `${folder}_${n}`;
      const copy = await copyCrashRun(src, root, name, true);
      res.errors.push(...copy.missing.filter((m) => /\(.+\)$/.test(m) && !bad.some(([f]) => m.startsWith(`${f} (`))).map((m) => `${folder}: ${m}`));
      if (copy.copied.length) res.saved.push({ folder, dest: copy.dir! });
    } catch (e) {
      res.errors.push(`${folder}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return res;
}

export function sweepLine(r: SweepResult, root: string): string | undefined {
  return r.saved.length ? `Saved ${r.saved.length} crash folder(s) to ${root}${r.capped ? " (time cap reached, the next start saves the rest)" : ""}` : undefined;
}
