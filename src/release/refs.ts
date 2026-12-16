import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Ref { guid: string; path: string; file: string }

export type RefKind = "own" | "closure" | "undeclared" | "dangling";
export interface ClassifiedRef { ref: Ref; kind: RefKind; owner?: string }

export const REF_EXT = /\.(et|ent|layer|conf|ct|emat|layout|c|st)$/i;
const REF = /\{([0-9A-Fa-f]{16})\}([^"\s{}]+\.\w+)/g;

export function addonFiles(addonDir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of readdirSync(join(addonDir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!e.name.startsWith(".")) walk(r); }
      else if (e.isFile()) out.push(r);
    }
  };
  walk("");
  return out;
}

export function filterFiles(files: string[], only?: string[]): string[] {
  if (!only?.length) return files;
  const want = only.map((w) => w.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase());
  return files.filter((f) => { const l = f.toLowerCase(); return want.some((w) => l === w || l.startsWith(`${w}/`)); });
}

export function* scanRefs(text: string, file: string): Generator<Ref & { offset: number }> {
  for (const m of text.matchAll(REF)) {
    if (!/^0+$/.test(m[1])) yield { guid: m[1].toUpperCase(), path: m[2], file, offset: m.index };
  }
}

export function collectRefs(addonDir: string, files?: string[]): Ref[] {
  const out = new Map<string, Ref>();
  for (const file of filterFiles(addonFiles(addonDir), files).filter((f) => REF_EXT.test(f))) {
    for (const { offset, ...ref } of scanRefs(readFileSync(join(addonDir, file), "utf-8"), file)) {
      out.set(`${ref.guid}|${ref.path}|${file}`, ref);
    }
  }
  return [...out.values()];
}

export function metaGuids(addonDir: string): Set<string> {
  const out = new Set<string>();
  for (const f of addonFiles(addonDir).filter((f) => /\.meta$/i.test(f))) {
    const g = readFileSync(join(addonDir, f), "utf-8").match(/Name\s+"\{([0-9A-Fa-f]{16})\}/)?.[1];
    if (g) out.add(g.toUpperCase());
  }
  return out;
}

export function classifyRefs(refs: Ref[], ownGuids: Set<string>, closureOwners: Map<string, string>, installedOwners: Map<string, string>): ClassifiedRef[] {
  return refs.map((ref) => {
    if (ownGuids.has(ref.guid)) return { ref, kind: "own" };
    const c = closureOwners.get(ref.guid);
    if (c) return { ref, kind: "closure", owner: c };
    const i = installedOwners.get(ref.guid);
    return i ? { ref, kind: "undeclared", owner: i } : { ref, kind: "dangling" };
  });
}
