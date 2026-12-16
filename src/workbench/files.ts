import { readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";

export type Snapshot = Record<string, [number, number]>;

export async function snapshotDir(root: string, maxDepth = 3, maxFiles = 5000): Promise<{ files: Snapshot; complete: boolean }> {
  const out: Snapshot = {};
  let count = 0;
  let complete = true;
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth) await walk(p, depth + 1);
        else complete = false;
      } else if (e.isFile()) {
        if (count >= maxFiles) {
          complete = false;
          return;
        }
        try {
          const s = await stat(p);
          out[relative(root, p).replace(/\\/g, "/")] = [s.mtimeMs, s.size];
          count++;
        } catch {
          complete = false;
        }
      } else complete = false;
    }
  };
  await walk(root, 0);
  return { files: out, complete };
}

export function diffSnapshots(a: Snapshot, b: Snapshot): { changed: string[]; added: string[]; removed: string[] } {
  const keys = (s: Snapshot) => Object.keys(s).sort();
  return {
    changed: keys(b).filter((k) => a[k] && (a[k][0] !== b[k][0] || a[k][1] !== b[k][1])),
    added: keys(b).filter((k) => !a[k]),
    removed: keys(a).filter((k) => !b[k]),
  };
}
