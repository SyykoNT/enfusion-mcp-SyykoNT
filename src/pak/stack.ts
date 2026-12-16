import { readFileSync, readdirSync, existsSync, lstatSync, statSync } from "node:fs";
import { join, resolve, basename, dirname, relative, extname, isAbsolute } from "node:path";
import type { Config } from "../config.js";
import { parse, getProperty } from "../formats/enfusion-text.js";
import { stripGuid } from "../formats/config-override.js";
import { readGproj } from "../workbench/cli.js";
import { findGproj, resolveAddonDir } from "../utils/game-paths.js";
import { validateProjectPath, isContained, realPathOf, realSpellingOf } from "../utils/safe-path.js";
import { PakVirtualFS } from "./vfs.js";
import { parseResourceDatabase, type RdbEntry } from "./rdb.js";

export type LayerKind = "vanilla" | "workshop" | "loose";

export interface Layer {
  index: number;
  id: string;
  guid: string;
  title: string;
  kind: LayerKind;
  root: string;
  unpacked?: true;
  exists(path: string): boolean;
  read(path: string): Buffer | null;
  size?(path: string): number | null;
  guidOf(path: string): string | undefined;
  spelling(path: string): string | undefined;
  list(dir: string): string[];
}

export interface Stack {
  layers: Layer[];
  missing: string[];
  warnings: string[];
}

interface Addon { kind: LayerKind; place: LayerKind; root: string; gproj: string; guid?: string; info?: Info }
interface Info { id: string; guid: string; title: string; deps: string[]; warning?: string }
interface AddonSelection {
  ids: ReadonlySet<string>; excludedRoots: readonly string[];
  found?: Set<string>; packedOnly?: boolean;
}

export interface AddonInfo extends Info {
  dir: string;
  gproj: string;
  source: LayerKind;
  name: string;
  version: string;
  gameVersion: string;
  depNames: Record<string, string>;
  shadowed: string[];
}

export interface Closure {
  order: AddonInfo[];
  missing: string[];
  cycles: string[][];
  warnings: string[];
}

export const VANILLA_GUID = "58D0FB3206B6F859";

export const subdirs = (dir: string) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => join(dir, e.name));
  } catch {
    return [];
  }
};

export const looseDirs = (config: Config) =>
  [...(config.launchedAddonsDirs ?? []), ...(config.addonsDir ?? "").split(","), config.projectPath].map((d) => d?.trim()).filter((d): d is string => !!d);

const placeOf = (root: string, kind: LayerKind): LayerKind =>
  kind === "loose" && existsSync(join(root, "ServerData.json")) ? "workshop" : kind;

export const kindOf = (root: string, kind: LayerKind): LayerKind =>
  kind === "loose" && (placeOf(root, kind) !== kind || (pakSig(root).files.length > 0 && !hasSources(root))) ? "workshop" : kind;

export const packedVfs = (root: string) => (kindOf(root, "loose") === "loose" ? null : vfsOf(root));

const hasSources = (root: string) =>
  readdirSync(root, { withFileTypes: true }).some((e) => e.isFile() && /\.(c|conf|ent|et|layer|layout)$/i.test(e.name)) ||
  subdirs(root).some((d) => {
    try {
      return !basename(d).startsWith(".") && readdirSync(d, { recursive: true, withFileTypes: true }).some((e) =>
        e.isFile() && /\.(c|conf|ent|et|layer|layout|meta)$/i.test(e.name) && !/^Scripts[\\/]WorkbenchGame[\\/]EnfusionMCP([\\/]|\.meta$)/i.test(relative(root, join(e.parentPath, e.name))));
    } catch {
      return false;
    }
  });

function gprojOf(gproj: string): { id: string; guid: string } {
  try {
    return readGproj(gproj);
  } catch {
    return { id: "", guid: "" };
  }
}

function catalog(config: Config, selection?: AddonSelection): Addon[] {
  const out: Addon[] = [];
  const excluded = new Set(selection?.excludedRoots.map((p) => realPathOf(p)));
  const add = (found: LayerKind, dirs: string[]) => {
    for (const root of dirs) {
      const folderId = /_([0-9A-Fa-f]{16})$/.exec(basename(root))?.[1]?.toUpperCase();
      if (selection && found === "workshop" && (!folderId || !selection.ids.has(folderId))) continue;
      if (excluded.size) {
        try { if (excluded.has(realPathOf(root))) continue; }
        catch { continue; }
      }
      const place = placeOf(root, found);
      const suffix = place === "workshop" ? folderId : undefined;
      if (suffix && selection?.ids.has(suffix)) selection.found?.add(suffix);
      const gproj = findGproj(root);
      if (!gproj) continue;
      let info: Info | undefined;
      if (selection && suffix && !selection.ids.has(suffix)) continue;
      if (selection && !suffix) {
        try { info = readInfo(gproj); } catch { continue; }
        if (!selection.ids.has(info.guid)) continue;
      }
      let kind: LayerKind;
      try { kind = kindOf(root, found); } catch { continue; }
      if (selection?.packedOnly && kind !== "workshop") continue;
      out.push({ kind, place, root, gproj, guid: info?.guid ?? (suffix ?? gprojOf(gproj).guid).toUpperCase(), info });
    }
  };
  const launched = config.launchedGproj && existsSync(config.launchedGproj) ? gprojOf(config.launchedGproj).guid.toUpperCase() : undefined;
  if (launched !== undefined && (!selection || (selection.ids.has(launched) && !selection.packedOnly))) {
    try {
      const addon = addonAt(config, config.launchedGproj!);
      if (!excluded.size || !excluded.has(realPathOf(addon.root))) out.push({ ...addon, guid: launched });
    } catch (e) { if (!selection) throw e; }
  }
  add("loose", looseDirs(config).flatMap(subdirs));
  if (config.workshopPath) add("workshop", subdirs(config.workshopPath));
  if (!selection) add("vanilla", subdirs(join(config.gamePath, "addons")));
  const rank = { loose: 0, workshop: 1, vanilla: 2 };
  return out.sort((a, b) => rank[a.place] - rank[b.place]);
}

export function readInfo(gproj: string): Info {
  try {
    const node = parse(readFileSync(gproj, "utf-8"));
    const str = (k: string) => { const v = getProperty(node, k); return typeof v === "string" ? v : ""; };
    const deps = (node.children.find((c) => c.type === "Dependencies")?.values ?? []).filter(Boolean).map((d) => d.toUpperCase());
    return { id: str("ID"), guid: str("GUID").toUpperCase(), title: str("TITLE"), deps };
  } catch (e) {
    const r = readGproj(gproj);
    return { ...r, guid: r.guid.toUpperCase(), deps: [], warning: `${gproj}: ${(e as Error).message}; its dependencies were not read` };
  }
}

const json = (f: string): any => {
  try {
    if (statSync(f).size > MAX_META_BYTES) return undefined;
    return JSON.parse(readFileSync(f, "utf-8").replace(/^﻿/, ""));
  } catch {
    return undefined;
  }
};

const described = new Map<string, Omit<AddonInfo, "shadowed">>();
function describe(a: Addon, cat: Addon[]): AddonInfo {
  const key = `${a.kind}|${a.gproj}|${statSync(a.gproj).mtimeMs}|${statSync(a.root).mtimeMs}`;
  let d = described.get(key);
  if (!d) {
    const info = a.info ?? readInfo(a.gproj);
    const sd = json(join(a.root, "ServerData.json"));
    const version: string = sd?.revision?.version ?? "";
    const versions: any[] = json(join(a.root, "meta"))?.meta?.versions ?? [];
    const v = versions.find((x) => x.version === version) ?? versions[0];
    const depNames = Object.fromEntries((v?.dependencies ?? []).map((x: any) => [String(x.assetId).toUpperCase(), String(x.assetName)]));
    d = { ...info, dir: a.root, gproj: a.gproj, source: a.kind, name: sd?.name || info.title, version, gameVersion: v?.gameVersion ?? "", depNames };
    described.set(key, d);
  }
  const guid = d.guid;
  return { ...d, shadowed: cat.filter((o) => o.root !== a.root && o.guid === guid && realPathOf(o.root) !== realPathOf(a.root)).map((o) => o.root) };
}

export function installedAddons(config: Config, selection?: AddonSelection): Map<string, AddonInfo> {
  const cat = catalog(config, selection), out = new Map<string, AddonInfo>();
  const attempted = new Set<string>();
  for (const a of cat) if (a.guid && !out.has(a.guid) && (!selection?.found || !attempted.has(a.guid))) {
    selection?.found?.add(a.guid);
    attempted.add(a.guid);
    try {
      const addon = describe(a, cat);
      if (!selection || a.guid === addon.guid) out.set(a.guid, addon);
    } catch (err) {
      if (!selection) throw err;
    }
  }
  return out;
}

const inside = (root: string | undefined, p: string) => {
  try {
    return !!root && isContained(realPathOf(root), realPathOf(p));
  } catch {
    return false;
  }
};

const titleOf = (gproj: string) => {
  try {
    return readInfo(gproj).title;
  } catch {
    return "";
  }
};

function addonAt(config: Config, gproj: string): Addon {
  const found: LayerKind = inside(config.workshopPath, gproj) ? "workshop" : inside(config.gamePath, gproj) ? "vanilla" : "loose";
  const root = dirname(gproj);
  return { kind: kindOf(root, found), place: placeOf(root, found), root, gproj };
}

function findAddon(config: Config, cat: Addon[], target: string): Addon {
  if (!target.trim()) throw new Error("An empty addon target names no addon");
  if (/\.gproj$/i.test(target)) {
    const gproj = resolve(target);
    if (!existsSync(gproj)) throw new Error(`No such .gproj: ${gproj}`);
    return addonAt(config, gproj);
  }
  const slashed = /[\\/]/.test(target);
  if (isAbsolute(target) || slashed) {
    const gproj = findGproj(resolve(target));
    if (gproj) return addonAt(config, gproj);
    const titled = isAbsolute(target) || target.startsWith(".") ? undefined : cat.find((a) => titleOf(a.gproj).toLowerCase() === target.toLowerCase());
    if (titled) return (titled.guid && byGuid(cat, titled.guid)) || titled;
    throw new Error(`Not an addon: ${resolve(target)} has no .gproj`);
  }
  const key = target.toLowerCase() === "vanilla" ? VANILLA_GUID : target;
  const exact = cat.find((a) => basename(a.root).toLowerCase() === key.toLowerCase()) ?? byGuid(cat, key.toUpperCase());
  if (exact) {
    const other = exact.place === "loose" && basename(exact.root).toLowerCase() === key.toLowerCase()
      ? cat.find((a) => a.place === "loose" && basename(a.root).toLowerCase() === key.toLowerCase() && (!a.guid || a.guid !== exact.guid) && realPathOf(a.root) !== realPathOf(exact.root))
      : undefined;
    if (other) throw new Error(`"${target}" is the folder name of different addons: ${exact.root} and ${other.root}. Pass the path of one.`);
    return exact;
  }
  const named = cat.find((a) => gprojOf(a.gproj).id.toLowerCase() === key.toLowerCase())
    ?? cat.find((a) => titleOf(a.gproj).toLowerCase() === key.toLowerCase());
  if (named) return (named.guid && byGuid(cat, named.guid)) || named;
  const here = findGproj(resolve(target));
  if (here) return addonAt(config, here);
  const bare = looseDirs(config).map((d) => resolveAddonDir(d, target)).find((d) => d);
  if (bare) throw new Error(`Not an addon: ${bare} has no .gproj`);
  const known = cat.filter((a) => a.place === "loose").map((a) => basename(a.root));
  throw new Error(
    `No addon "${target}" under ${[...looseDirs(config), config.workshopPath ?? "(no Workshop path)"].join(", ")}; ` +
      `known projects: ${known.join(", ") || "none"} (or a title, an ID, a GUID, a Workshop folder name, a folder path, a .gproj path, or "vanilla")`
  );
}

export function resolveAddonTarget(config: Config, target: string): { root: string; gproj: string; kind: LayerKind; guid: string; loads: string; shadowed: string[]; byFolder: boolean } {
  const cat = catalog(config);
  const a = findAddon(config, cat, target);
  const guid = (a.guid ?? readGproj(a.gproj).guid).toUpperCase();
  const real = realPathOf(a.root);
  const copies = guid ? cat.filter((o) => o.guid === guid) : [];
  const shadowed = [...new Map(copies.filter((o) => realPathOf(o.root) !== real).map((o) => [realPathOf(o.root), o.root])).values()];
  const byFolder = !/\.gproj$/i.test(target) && (basename(a.root).toLowerCase() === target.toLowerCase() || (/[\\/]/.test(target) && findGproj(resolve(target)) !== null && realPathOf(resolve(target)) === real));
  return { root: a.root, gproj: a.gproj, kind: a.kind, guid, loads: copies[0]?.root ?? a.root, shadowed, byFolder };
}

const byGuid = (cat: Addon[], guid: string) => cat.find((a) => a.guid === guid);

const norm = (p: string) => stripGuid(p).replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();

const rdbs = new Map<string, Map<string, RdbEntry>>();
export function rdbOf(root: string): Map<string, RdbEntry> {
  const f = join(root, "resourceDatabase.rdb");
  const st = lstatSync(f, { throwIfNoEntry: false });
  if (!st?.isFile()) return new Map();
  const key = `${f}|${st.mtimeMs}`;
  let m = rdbs.get(key);
  if (!m) rdbs.set(key, (m = parseResourceDatabase(readFileSync(f))));
  return m;
}

const paks = new Map<string, { sig: string; vfs: PakVirtualFS | null }>();
export function pakSig(root: string): { files: string[]; sig: string; links: string[] } {
  const files: string[] = [], links: string[] = [], sig: string[] = [];
  for (const n of readdirSync(root).filter((n) => /\.pak$/i.test(n)).sort()) {
    const f = join(root, n), st = lstatSync(f, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) links.push(n);
    else if (st?.isFile()) {
      files.push(f);
      sig.push(`${f}|${st.size}|${st.mtimeMs}`);
    }
  }
  return { files, sig: sig.join(";"), links };
}
export function vfsOf(root: string): PakVirtualFS | null {
  const { files, sig } = pakSig(root);
  let e = paks.get(root);
  if (e?.sig !== sig) paks.set(root, (e = { sig, vfs: files.length ? PakVirtualFS.forPaks(files) : null }));
  return e.vfs;
}

const META_GUID = /Name\s+"\{([0-9A-Fa-f]{16})\}/;
export function refuseCaseTwins(layers: Layer[], path: string): void {
  for (const l of layers) {
    const twins = l.kind === "loose" ? undefined : vfsOf(l.root)?.caseTwins(stripGuid(path));
    if (twins) throw new Error(`${path} is two files whose paths differ only in case (${twins.join(", ")}); neither is served`);
  }
}

export const MAX_META_BYTES = 1024 * 1024;

export const metaCache = new Map<string, { stamp: string; guid?: string }>();

function metaAt(full: string): string | undefined {
  try {
    const st = statSync(full);
    if (st.size > MAX_META_BYTES) return undefined;
    const stamp = `${st.size}|${st.mtimeMs}`;
    let m = metaCache.get(full);
    if (m?.stamp !== stamp) metaCache.set(full, (m = { stamp, guid: META_GUID.exec(readFileSync(full, "utf-8"))?.[1]?.toUpperCase() }));
    return m.guid;
  } catch {
    return undefined;
  }
}

export function metaGuid(root: string, path: string): string | undefined {
  let f: string;
  try {
    f = validateProjectPath(root, `${stripGuid(path).replace(/\\/g, "/")}.meta`);
  } catch {
    return undefined;
  }
  return existsSync(f) && inside(root, f) ? metaAt(f) : undefined;
}

export function looseFiles(root: string, skipped?: string[]): { files: string[]; metaGuids: Map<string, string> } {
  const files: string[] = [];
  const metaGuids = new Map<string, string>();
  const walk = (dir: string) => {
    let dirEntries;
    try {
      dirEntries = readdirSync(dir, { withFileTypes: true });
    } catch {
      skipped?.push(relative(root, dir) || ".");
      return;
    }
    for (const entry of dirEntries) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = relative(root, full).replace(/\\/g, "/");
      if (extname(entry.name).toLowerCase() !== ".meta") {
        files.push(rel);
        continue;
      }
      if (entry.isSymbolicLink() && !inside(root, full)) {
        skipped?.push(rel);
        continue;
      }
      const guid = metaAt(full);
      if (guid) metaGuids.set(rel.slice(0, -5).toLowerCase(), guid);
      else skipped?.push(rel);
    }
  };
  walk(root);
  return { files, metaGuids };
}

export function staleNote(layer: Layer, path: string): string | undefined {
  const guid = layer.kind === "loose" ? metaGuid(layer.root, path) : undefined;
  if (!guid) return undefined;
  const p = stripGuid(path).replace(/\\/g, "/"), name = layer.id || basename(layer.root);
  if (!existsSync(join(layer.root, "resourceDatabase.rdb"))) return `${name}: no resourceDatabase.rdb; {${guid}}${p} answered from its .meta file`;
  if (rdbOf(layer.root).get(norm(p))?.guid === guid) return undefined;
  return `${name}: resourceDatabase.rdb does not list {${guid}}${p} yet; answered from its .meta file (the database is stale until Workbench rebuilds it)`;
}

const walks = new WeakMap<Layer, ReturnType<typeof looseFiles>>();

export function pathOfGuid(layers: Layer[], guid: string, prefer = ""): { path: string; note?: string; all?: string[] } | undefined {
  let unshipped: { path: string } | undefined;
  for (const l of [...layers].reverse()) {
    const asked = prefer && l.guidOf(prefer) === guid && l.spelling(prefer);
    if (asked) return { path: asked, note: staleNote(l, asked) };
    const found: string[] = [];
    for (const e of rdbOf(l.root).values()) {
      if (e.guid !== guid) continue;
      if (l.kind === "loose" && !l.exists(e.path)) continue;
      if (l.kind !== "loose" && !l.spelling(e.path)) {
        unshipped ??= { path: e.path };
        continue;
      }
      const meta = l.kind === "loose" ? metaGuid(l.root, e.path) : undefined;
      if (!meta || meta === guid) found.push(e.path);
    }
    if (found.length) return { path: found[0], ...(found.length > 1 && { all: found }) };
    if (l.kind !== "loose") continue;
    let w = walks.get(l);
    if (!w) walks.set(l, (w = looseFiles(l.root)));
    const path = w.files.find((f) => w.metaGuids.get(f.toLowerCase()) === guid);
    if (path) return { path, note: staleNote(l, path) };
  }
  return unshipped;
}

export function onePathOfGuid(layers: Layer[], guid: string, prefer?: string): { path: string; note?: string } | undefined {
  const hit = pathOfGuid(layers, guid, prefer);
  if (hit?.all) throw new Error(`GUID {${guid}} is the GUID of ${hit.all.join(" and ")}; pass one of those paths`);
  return hit;
}

export function makeLayer(a: Pick<AddonInfo, "id" | "guid" | "title" | "source" | "dir">, index: number): Layer {
  const base = { index, id: a.id, guid: a.guid, title: a.title, kind: a.source, root: a.dir };
  if (a.source !== "loose") {
    return {
      ...base,
      exists: (p) => vfsOf(a.dir)?.exists(stripGuid(p)) ?? false,
      read: (p) => { const v = vfsOf(a.dir); return v && v.fileSize(stripGuid(p)) >= 0 ? v.readFile(stripGuid(p)) : null; },
      size: (p) => { const n = vfsOf(a.dir)?.fileSize(stripGuid(p)) ?? -1; return n >= 0 ? n : null; },
      guidOf: (p) => rdbOf(a.dir).get(norm(p))?.guid,
      spelling: (p) => vfsOf(a.dir)?.originalPath(stripGuid(p)),
      list: (dir) => {
        const pre = dir ? `${norm(dir).replace(/\/+$/, "")}/` : "";
        return vfsOf(a.dir)?.allFilePaths().filter((f) => f.toLowerCase().startsWith(pre)) ?? [];
      },
    };
  }
  const file = (p: string) => {
    try {
      return validateProjectPath(a.dir, stripGuid(p));
    } catch {
      return null;
    }
  };
  return {
    ...base,
    exists: (p) => { const f = file(p); return !!f && existsSync(f); },
    read: (p) => { const f = file(p); return f && existsSync(f) && statSync(f).isFile() ? readFileSync(f) : null; },
    size: (p) => { const f = file(p), s = f ? statSync(f, { throwIfNoEntry: false }) : undefined; return s?.isFile() ? s.size : null; },
    guidOf: (p) => metaGuid(a.dir, p) ?? rdbOf(a.dir).get(norm(p))?.guid,
    spelling: (p) => {
      const f = file(p);
      if (!f || !existsSync(f) || !statSync(f).isFile()) return undefined;
      try {
        return relative(realSpellingOf(a.dir), realSpellingOf(f)).replace(/\\/g, "/");
      } catch {
        return undefined;
      }
    },
    list: (dir) => {
      const d = file(dir);
      if (!d || !existsSync(d)) return [];
      return readdirSync(d, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => relative(a.dir, join(e.parentPath, e.name)).replace(/\\/g, "/"));
    },
  };
}

export function closure(config: Config, target: string): Closure {
  const cat = catalog(config);
  const order: AddonInfo[] = [], missing: string[] = [], cycles: string[][] = [], warnings: string[] = [];
  const seen = new Set<string>(), path: string[] = [];
  const visit = (a: Addon) => {
    const info = describe(a, cat);
    const key = info.guid || a.root;
    if (seen.has(key)) return;
    seen.add(key);
    path.push(key);
    if (info.warning) warnings.push(info.warning);
    for (const d of info.deps) {
      const at = path.indexOf(d);
      if (at >= 0) cycles.push([...path.slice(at), d]);
      else if (seen.has(d)) continue;
      else {
        const dep = byGuid(cat, d);
        if (dep) visit(dep);
        else if (!missing.includes(d)) missing.push(d);
      }
    }
    path.pop();
    order.push(info);
  };
  visit(findAddon(config, cat, target));
  return { order, missing, cycles, warnings };
}

export function buildStack(config: Config, target: string): Stack {
  const { order, missing, warnings } = closure(config, target);
  return { layers: order.map(makeLayer), missing, warnings };
}

export function duplicateAddonError(
  gprojs: string[],
  dirs: string[],
  opts: { ids?: string[]; via?: "ENFUSION_ADDONS_DIR" | "addonsDirs" } = {}
): string | null {
  const real = (p: string) => {
    try {
      return realPathOf(p);
    } catch {
      return resolve(p).toLowerCase();
    }
  };
  const folders: { root: string; info: Info }[] = [];
  const openedKeys = new Set<string>();
  for (const g of gprojs) {
    const key = real(dirname(g));
    if (!openedKeys.has(key)) { openedKeys.add(key); folders.push({ root: dirname(g), info: readInfo(g) }); }
  }
  const targets = folders.map((f) => f.info.guid);
  const listedDirs = new Set<string>();
  for (const d of dirs.map((x) => x.trim()).filter(Boolean)) {
    if (listedDirs.has(real(d))) continue;
    listedDirs.add(real(d));
    for (const root of subdirs(d)) {
      const gproj = findGproj(root);
      if (!gproj || existsSync(join(root, "ServerData.json")) || openedKeys.has(real(root))) continue;
      let info: Info;
      try {
        info = readInfo(gproj);
      } catch {
        continue;
      }
      folders.push({ root, info });
      if (opts.ids?.some((id) => [info.id, info.guid].some((k) => k.toLowerCase() === id.toLowerCase()))) targets.push(info.guid);
    }
  }
  const seen = new Set<string>();
  const visit = (guid: string): string | null => {
    if (!guid || seen.has(guid)) return null;
    seen.add(guid);
    const hits = folders.filter((f) => f.info.guid === guid);
    if (hits.length > 1) {
      const fix = opts.via === "addonsDirs" ? "pass addonsDirs with" : "set ENFUSION_ADDONS_DIR to";
      const sole = hits.find((h) => hits.filter((o) => real(dirname(o.root)) === real(dirname(h.root))).length === 1);
      return (
        `Refused: addon GUID ${guid} (${hits[0].info.id}) is in ${hits.length} folders, so Workbench or the server would load more than one copy: ` +
        `${hits.map((h) => h.root).join(", ")}. Nothing was started. To launch, ${fix} the folder that holds only the copy you want` +
        `${sole ? ` (for example ${dirname(sole.root)})` : ""}.`
      );
    }
    for (const d of hits[0]?.info.deps ?? []) {
      const e = visit(d);
      if (e) return e;
    }
    return null;
  };
  for (const t of targets) {
    const e = visit(t);
    if (e) return e;
  }
  return null;
}
