import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { extname, basename } from "node:path";
import type { Config } from "../config.js";
import { logger } from "../utils/logger.js";
import { PakVirtualFS } from "../pak/vfs.js";
import { gameGuidMap, invalidateGameGuidMap } from "../pak/rdb.js";
import { buildStack, looseFiles, metaCache, rdbOf, staleNote, vfsOf, VANILLA_GUID, type Layer } from "../pak/stack.js";
import { resolveGameDataPath } from "../utils/game-paths.js";
import { levenshtein } from "../utils/fuzzy.js";

interface AssetEntry {
  path: string;
  res: string;
  lower: string;
  ext: string;
  guid?: string;
}

interface LayerIndex {
  entries: AssetEntry[];
  byPath: Map<string, AssetEntry>;
  byGuid: Map<string, AssetEntry>;
  assetCount: number;
  guidError?: string;
}

interface Searched {
  label: string;
  index: LayerIndex;
  layer?: Layer;
}

const ASSET_EXTENSIONS = new Set(["et", "xob", "edds", "c", "conf", "emat", "layout", "sounds"]);

const TYPE_FILTER: Record<string, string[]> = {
  prefab: ["et"],
  model: ["xob"],
  texture: ["edds"],
  script: ["c"],
  config: ["conf"],
  material: ["emat"],
  layout: ["layout"],
};

const MAX_LIST = 16;
const GUID_QUERY = /^\{?([0-9A-Fa-f]{16})\}?$/;

function finish(entries: AssetEntry[], gameData: boolean): LayerIndex {
  const byPath = new Map<string, AssetEntry>();
  const byGuid = new Map<string, AssetEntry>();
  let assetCount = 0;
  for (const e of entries) {
    const key = gameData ? e.res.toLowerCase() : e.lower;
    if (!byPath.has(key)) byPath.set(key, e);
    if (e.guid && !byGuid.has(e.guid)) byGuid.set(e.guid, e);
    if (ASSET_EXTENSIONS.has(e.ext)) assetCount++;
  }
  return { entries, byPath, byGuid, assetCount };
}

function entryOf(path: string, gameData: boolean, guid?: string): AssetEntry {
  const res = gameData ? path.replace(/^data\d*\//i, "") : path;
  return { path, res, lower: path.toLowerCase(), ext: extname(path).slice(1).toLowerCase(), guid };
}

let cachedDefault: { basePath: string; gamePath: string; vfs: PakVirtualFS | null; index: LayerIndex } | null = null;
const packCache = new Map<string, { vfs: unknown; rdb: Map<string, unknown>; index: LayerIndex }>();

function buildDefaultIndex(basePath: string, gamePath: string, vfs: PakVirtualFS | null): LayerIndex {
  const start = Date.now();
  const entries: AssetEntry[] = [];
  const seen = new Set<string>();

  const { files, metaGuids } = looseFiles(basePath);
  for (const f of files) {
    entries.push(entryOf(f, true));
    seen.add(f.toLowerCase());
  }

  let guidMap: Map<string, { guid: string }> | null = null;
  let guidDiag = "";
  try {
    guidMap = gameGuidMap(gamePath);
    guidDiag = `${guidMap.size} GUIDs from resourceDatabase.rdb`;
    logger.info(`GUID index built: ${guidDiag}`);
  } catch (e) {
    guidDiag = `GUID INDEX ERROR: ${e instanceof Error ? e.message : String(e)}`;
    logger.warn(`Failed to build GUID index: ${e}`);
  }

  try {
    if (vfs) {
      for (const filePath of vfs.allFilePaths()) {
        if (filePath.toLowerCase().endsWith(".meta") || seen.has(filePath.toLowerCase())) continue;
        entries.push(entryOf(filePath, true));
      }
    }
  } catch (e) {
    logger.warn(`Failed to index pak files: ${e}`);
  }

  for (const entry of entries) {
    const stripped = entry.lower.replace(/^data\d*\//, "");
    entry.guid = guidMap?.get(entry.lower)?.guid ?? guidMap?.get(stripped)?.guid ?? metaGuids.get(entry.lower);
  }

  const index = finish(entries, true);
  index.guidError = guidDiag.startsWith("GUID INDEX ERROR") ? guidDiag : undefined;
  logger.info(`Asset index built: ${entries.length} files, ${index.byGuid.size} GUIDs, in ${Date.now() - start}ms`);
  logger.debug(`asset_search GUIDs:${guidDiag || "0(empty)"}|basePath:${basePath}|gamePath:${gamePath}|indexSize:${index.assetCount}`);
  return index;
}

function defaultIndex(basePath: string, gamePath: string): LayerIndex {
  const vfs = PakVirtualFS.get(gamePath);
  const c = cachedDefault;
  if (c && c.basePath === basePath && c.gamePath === gamePath && c.vfs === vfs) return c.index;
  const index = buildDefaultIndex(basePath, gamePath, vfs);
  cachedDefault = { basePath, gamePath, vfs, index };
  return index;
}

function layerIndex(layer: Layer): LayerIndex {
  const rdb = rdbOf(layer.root);
  if (layer.kind === "loose") {
    const { files, metaGuids } = looseFiles(layer.root);
    const unpacked = !!layer.unpacked;
    return finish(files.map((f) => entryOf(f, unpacked, metaGuids.get(f.toLowerCase()) ?? rdb.get(f.toLowerCase())?.guid)), unpacked);
  }
  const vfs = vfsOf(layer.root);
  const c = packCache.get(layer.root);
  if (c && c.vfs === vfs && (c.rdb === rdb || (!c.rdb.size && !rdb.size))) return c.index;
  const files = (vfs?.allFilePaths() ?? []).filter((f) => !f.toLowerCase().endsWith(".meta"));
  const index = finish(files.map((f) => entryOf(f, false, rdb.get(f.toLowerCase())?.guid)), false);
  packCache.set(layer.root, { vfs, rdb, index });
  return index;
}

export function invalidateAssetCache(): void {
  cachedDefault = null;
  packCache.clear();
  metaCache.clear();
}

const labelOf = (l: Layer) => l.id || basename(l.root);

function nearest(path: string, searched: { label: string; index: LayerIndex }[]): string[] {
  const want = path.replace(/\\/g, "/").replace(/^\/+/, "");
  const lower = want.toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  const typed = extname(name).slice(1);
  const stem = typed ? name.slice(0, -typed.length - 1) : name;
  const ext = typed || (lower.includes("/") ? "" : "c");
  const max = Math.min(2, Math.floor(stem.length / 3));
  const collect = (near: boolean, anyExt = false) => {
    const hits = new Map<string, { line: string; nameDist: number; key: string }>();
    for (const { label, index } of [...searched].reverse()) {
      for (const e of index.entries) {
        if (e.res === want) continue;
        const n = e.lower.slice(e.lower.lastIndexOf("/") + 1);
        const s = e.ext ? n.slice(0, -e.ext.length - 1) : n;
        const nameDist = s === stem ? (e.ext === ext ? 0 : 1)
          : anyExt ? levenshtein(s, stem) + 1
          : e.ext !== ext ? Infinity
          : near ? (Math.abs(s.length - stem.length) <= max ? levenshtein(s, stem) : Infinity) : levenshtein(s, stem);
        if (near && nameDist > max && s !== stem) continue;
        if (nameDist === Infinity) continue;
        const key = e.res.toLowerCase();
        if (!hits.has(key)) hits.set(key, { line: `${label} ${e.guid ? `{${e.guid}}` : ""}${e.res}`, nameDist, key });
      }
    }
    const byName = [...hits.values()].sort((a, b) => a.nameDist - b.nameDist);
    const cut = near || byName.length <= 50 ? Infinity : byName[49].nameDist;
    return byName.filter((h) => h.nameDist <= cut)
      .map((h) => ({ ...h, pathDist: levenshtein(h.key, lower) }))
      .sort((a, b) => a.nameDist - b.nameDist || a.pathDist - b.pathDist || a.line.localeCompare(b.line))
      .slice(0, 5)
      .map((h) => h.line);
  };
  for (const [near, anyExt] of [[true, false], [false, false], [false, true]]) {
    const lines = collect(near, anyExt);
    if (lines.length) return lines;
  }
  return [];
}

export interface Recovered { path: string; label: string; layer?: Layer; shadowed: string[]; why: string }

interface Searched { label: string; index: LayerIndex; layer?: Layer }

function recover(raw: string, searched: Searched[]): Recovered | null {
  const guid = /^\{([0-9A-Fa-f]{16})\}/.exec(raw)?.[1].toUpperCase();
  const lower = raw.replace(/^\{[0-9A-Fa-f]{16}\}/, "").replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  const script = !lower.includes("/") && !extname(name) && name ? `${name}.c` : null;
  const named = (e: AssetEntry, n: string) => e.lower.endsWith(`/${n}`) || e.lower === n;
  const tiers: [string, (e: AssetEntry) => boolean][] = [
    ["the file of that GUID", (e) => !!guid && e.guid === guid],
    ["the same path in another case", (e) => !!lower && e.res.toLowerCase() === lower],
    ["the only file of that name", (e) => !!name && named(e, name)],
    ["the script of that class", (e) => !!script && named(e, script)],
  ];
  const top = [...searched].reverse();
  for (const [why, fits] of tiers) {
    type Hit = { path: string; layer?: Layer; labels: string[]; spellings: Map<string, Set<string>> };
    const hits = new Map<string, Hit>();
    const guidTier = why === "the file of that GUID";
    for (const { label, index, layer } of top) {
      for (const e of index.entries) {
        if (!fits(e)) continue;
        const key = e.res.toLowerCase();
        if (guidTier && hits.size && !hits.has(key) && ![...hits.values()].some((h) => h.labels.includes(label))) continue;
        const path = layer?.unpacked ? e.res : e.path;
        const hit: Hit = hits.get(key) ?? { path, layer, labels: [], spellings: new Map() };
        if (!hit.labels.includes(label)) hit.labels.push(label);
        hit.spellings.set(label, (hit.spellings.get(label) ?? new Set()).add(path));
        hits.set(key, hit);
      }
    }
    if (hits.size > 1) return null;
    const [only] = hits.values();
    if (!only) continue;
    if ([...only.spellings.values()].some((set) => set.size > 1)) return null;
    return { path: only.path, label: only.labels[0], layer: only.layer, shadowed: only.labels.slice(1), why };
  }
  return null;
}

export const recoveredLine = (asked: string, r: Recovered) =>
  `"${asked}"${asked.endsWith(`}${r.path}`) ? "" : " not found"}; serving ${r.path} (${r.why})` +
  (r.shadowed.length ? `; ${r.label} loads last and wins, shadowing the copy in ${r.shadowed.join(", ")}` : "");

function safeRecover(raw: string, searched: () => Searched[]): Recovered | null {
  try {
    return recover(raw, searched());
  } catch (e) {
    logger.warn(`path recovery for ${raw}: ${e}`);
    return null;
  }
}

const gameAndLayers = (basePath: string, gamePath: string, layers: Layer[] = []) => (): Searched[] => [
  { label: "vanilla", index: defaultIndex(basePath, gamePath) },
  ...layers.map((l) => ({ label: labelOf(l), index: layerIndex(l), layer: l })),
];

export const recoverInGame = (raw: string, basePath: string, gamePath: string, layers?: Layer[]) =>
  safeRecover(raw, gameAndLayers(basePath, gamePath, layers));

export const recoverInLayers = (raw: string, layers: Layer[]) =>
  safeRecover(raw, () => layers.map((l) => ({ label: labelOf(l), index: layerIndex(l), layer: l })));

function nearestText(path: string, searched: () => { label: string; index: LayerIndex }[]): string {
  try {
    const lines = nearest(path, searched());
    return lines.length ? `\nNearest:\n${lines.map((l) => `  ${l}`).join("\n")}` : "";
  } catch (e) {
    logger.warn(`nearest paths for ${path}: ${e}`);
    return "";
  }
}

export const nearestInGame = (path: string, basePath: string, gamePath: string, layers?: Layer[]) =>
  nearestText(path, gameAndLayers(basePath, gamePath, layers));

export const nearestInLayers = (path: string, layers: Layer[]) =>
  nearestText(path, () => layers.map((l) => ({ label: labelOf(l), index: layerIndex(l) })));

function parseList(name: string, value: string | string[] | undefined): string[] | null {
  if (value === undefined) return null;
  const list = (Array.isArray(value) ? value : [value]).map((v) => v.trim());
  if (!list.length) throw new Error(`${name} is empty`);
  if (list.length > MAX_LIST) throw new Error(`${name} takes at most ${MAX_LIST} entries (got ${list.length})`);
  return list;
}

function parseExt(value: string | string[] | undefined): Set<string> | null {
  const list = parseList("ext", value);
  if (!list) return null;
  return new Set(list.map((x) => {
    const e = x.replace(/^\./, "").toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(e)) throw new Error(`ext "${x}" is not an extension; use e.g. "anm", ".anm" or ["agr","asi"]`);
    return e;
  }));
}

function scopeOf(config: Config, stack: string | undefined, addons: string[] | null) {
  if (stack === undefined && !addons) return { layers: null, missing: [] as string[], title: "" };
  if (stack !== undefined) {
    const built = buildStack(config, stack);
    let layers = built.layers;
    if (addons) {
      const key = (l: Layer, a: string) => [l.id, l.guid, basename(l.root)].some((v) => v.toLowerCase() === (a.toLowerCase() === "vanilla" ? VANILLA_GUID : a).toLowerCase());
      for (const a of addons) {
        if (!layers.some((l) => key(l, a))) throw new Error(`addons: "${a}" is not in the stack of ${labelOf(built.layers.at(-1)!)}`);
      }
      layers = layers.filter((l) => addons.some((a) => key(l, a)));
    }
    return { layers, missing: built.missing, title: ` in stack ${labelOf(built.layers.at(-1)!)} (${layers.length} layers)` };
  }
  const own = new Map<string, Layer>();
  for (const a of addons!) {
    const l = buildStack(config, a).layers.at(-1)!;
    own.set(l.root, l);
  }
  const layers = [...own.values()];
  return { layers, missing: [] as string[], title: ` in addons ${layers.map(labelOf).join(", ")} (${layers.length} layers)` };
}

const role = (i: number, guid: string | undefined, below: string | undefined) =>
  i === 0 ? "defines" : guid && below && guid !== below ? "shadows (another GUID)" : "overrides";

function holderLine(h: Searched, e: AssetEntry, i: number, below: string | undefined): string {
  return `  ${e.guid ? `{${e.guid}}` : ""}${e.res}  [${h.label}]  ${role(i, e.guid, below)}`;
}

const staleNotes = (hits: { h: Searched; e: AssetEntry }[]) =>
  hits.flatMap(({ h, e }) => { const n = h.layer && staleNote(h.layer, e.path); return n ? [n] : []; });

function lookup(query: string, searched: Searched[], inVanilla: boolean): string | null {
  const q = query.trim();
  const none = (what: string, tail = "") =>
    `${what} ${inVanilla ? "not in vanilla" : `not found in ${searched.length} layers`}${tail}`;
  const guidOnly = GUID_QUERY.exec(q)?.[1]?.toUpperCase();
  if (guidOnly) {
    const lines = searched.flatMap((h) => { const e = h.index.byGuid.get(guidOnly); return e ? [{ h, e }] : []; });
    if (!lines.length) return none(`GUID {${guidOnly}}`);
    return [...lines.map(({ h, e }, i) => holderLine(h, e, i, guidOnly)), ...staleNotes(lines)].join("\n");
  }
  const m = /^(?:\{([0-9A-Fa-f]{16})\})?(.+)$/.exec(q);
  const path = m?.[2].replace(/\\/g, "/").replace(/^\/+/, "") ?? "";
  if (!m || !path.includes("/") || !/\.\w+$/.test(path)) return null;
  const want = m[1]?.toUpperCase();
  const holders = searched.flatMap((h) => { const e = h.index.byPath.get(path.toLowerCase()); return e ? [{ h, e }] : []; });
  const top = [...holders].reverse().find((x) => x.e.guid);
  const other = want ? [...searched].reverse().map((h) => ({ h, e: h.index.byGuid.get(want) })).find((x) => x.e) : undefined;
  const otherText = other ? `${other.e!.res} (in ${other.h.label})` : "not found";
  if (!holders.length) return want ? none(path, `; {${want}} is ${otherText}`) : null;
  const lines = [...holders.map(({ h, e }, i) => holderLine(h, e, i, holders.slice(0, i).reverse().find((x) => x.e.guid)?.e.guid)), ...staleNotes(holders)];
  if (want && top && top.e.guid !== want) lines.push(`${path} is {${top.e.guid}} in ${top.h.label}; {${want}} is ${otherText}`);
  return lines.join("\n");
}

export function registerAssetSearch(server: McpServer, config: Config): void {
  server.registerTool(
    "asset_search",
    {
      description:
        "Search game assets by name: the base game, or with stack or addons the files of addons (Workshop mods, projects). " +
        "Searches unpacked files and .pak archives transparently and returns {GUID}path results for prefab references. " +
        "Every file is indexed. With no ext and type 'any' only prefabs, models, textures, scripts, configs, materials, layouts and sounds are listed; " +
        "ext reaches any file type (e.g. 'anm' or ['agr','asi'], up to 16). ext and type combine: a file must match both. " +
        "stack searches the whole dependency stack of an addon (project folder, Workshop folder, GUID, ID, .gproj path or 'vanilla'); " +
        "each result is tagged [layer], a path held by several layers is listed once under the topmost one. " +
        "addons (up to 16 folder names, GUIDs or IDs) keeps only those layers of the stack, or without stack searches each addon's own layer, later names on top. " +
        "A 16-hex GUID as the query lists every searched layer that holds it (defines, then overrides). " +
        "A resource path with an extension, with or without a {GUID} prefix, lists the layers that hold it with their GUID, and says so when the given GUID differs from the stack's. " +
        "The first search may take a few seconds to build the file index.",
      inputSchema: {
        query: z
          .string()
          .max(512)
          .describe("Search term to match against file names (e.g., 'AK47', 'Barrel', 'soldier'), a GUID, or a resource path"),
        type: z
          .enum(["prefab", "model", "texture", "script", "config", "material", "layout", "any"])
          .default("any")
          .describe("Filter by asset type"),
        limit: z
          .number()
          .min(1)
          .max(100)
          .default(20)
          .describe("Maximum results to return"),
        refresh: z
          .boolean()
          .default(false)
          .describe("Force rebuild of the file index (clears cache). Use if results seem stale."),
        ext: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("File extension or list of up to 16 (e.g. 'anm', '.anm', ['agr','asi']); any file type. With type, a file must match both"),
        stack: z
          .string()
          .optional()
          .describe("Addon whose dependency stack is searched: project folder, Workshop folder, GUID, ID, .gproj path or 'vanilla'"),
        addons: z
          .array(z.string())
          .optional()
          .describe("Up to 16 addons by folder name, GUID or ID. With stack: only those layers of it. Without: each addon's own layer"),
      },
    },
    async ({ query, type, limit, refresh, ext, stack, addons }) => {
      if (config.profile !== undefined) return {
        content: [{ type: "text", text: "asset_search not available in HTTP profile sessions yet: these reads are not confined to the profile's roots; use a stdio session" }],
        isError: true,
      };
      if (refresh) {
        invalidateAssetCache();
        PakVirtualFS.invalidate();
        invalidateGameGuidMap();
      }
      const basePath = resolveGameDataPath(config.gamePath);
      if (!basePath && stack === undefined && !addons) {
        return {
          content: [
            {
              type: "text",
              text: `Base game not found at ${config.gamePath}. Set ENFUSION_GAME_PATH or ensure Arma Reforger is installed.`,
            },
          ],
          isError: true,
        };
      }

      try {
        const exts = parseExt(ext);
        const scope = scopeOf(config, stack, parseList("addons", addons));
        const searched: Searched[] = scope.layers
          ? scope.layers.map((l) => ({ label: labelOf(l), index: layerIndex(l), layer: l }))
          : [{ label: "vanilla", index: defaultIndex(basePath!, config.gamePath) }];

        const found = lookup(query, searched, !scope.layers);
        if (found) return { content: [{ type: "text", text: found }] };

        const typeExts = type !== "any" ? new Set(TYPE_FILTER[type]) : null;
        const q = query.toLowerCase();
        const results: Array<{ entry: AssetEntry; label: string; guid?: string; score: number }> = [];
        const byPath = new Map<string, (typeof results)[number]>();

        const hidden = new Map<string, Set<string>>();
        for (const { label, index } of [...searched].reverse()) {
          for (const entry of index.entries) {
            if (!exts && !typeExts && entry.ext && !ASSET_EXTENSIONS.has(entry.ext) && entry.lower.includes(q)) hidden.set(entry.ext, (hidden.get(entry.ext) ?? new Set()).add(entry.lower));
            if (exts ? !exts.has(entry.ext) : !typeExts && !ASSET_EXTENSIONS.has(entry.ext)) continue;
            if (typeExts && !typeExts.has(entry.ext)) continue;
            if (!entry.lower.includes(q)) continue;

            const filename = entry.lower.slice(entry.lower.lastIndexOf("/") + 1);
            let score: number;
            if (filename === q || filename === `${q}.${entry.ext}`) {
              score = 100;
            } else if (filename.startsWith(q)) {
              score = 80;
            } else if (filename.includes(q)) {
              score = 60;
            } else {
              score = 30;
            }

            const prev = searched.length > 1 ? byPath.get(entry.lower) : undefined;
            if (prev) {
              prev.guid ??= entry.guid;
              continue;
            }
            const hit = { entry, label, guid: entry.guid, score };
            results.push(hit);
            byPath.set(entry.lower, hit);
          }
        }

        const hint = hidden.has("ent") || (hidden.size && !results.length)
          ? `\nAlso matching in file types not searched by default: ${[...hidden].sort((a, b) => b[1].size - a[1].size).slice(0, 8).map(([e, n]) => `${n.size} .${e}`).join(", ")}. Pass ext (for example ext: "${hidden.has("ent") ? "ent" : [...hidden.keys()][0]}") to list them.`
          : "";
        results.sort((a, b) => b.score - a.score);
        const shown = results.slice(0, limit);

        if (shown.length === 0) {
          const files = searched.reduce((n, s) => n + (exts ? s.index.entries.length : s.index.assetCount), 0);
          return {
            content: [
              {
                type: "text",
                text: `No ${type !== "any" ? type + " " : ""}assets found matching "${query}"${scope.title}. Index contains ${files} files.${hint}`,
              },
            ],
          };
        }

        const lines: string[] = [];
        lines.push(`Found ${results.length} match${results.length !== 1 ? "es" : ""} (showing ${shown.length})${scope.title}:`);
        if (scope.missing.length) lines.push(`Missing dependencies (not installed): ${scope.missing.join(", ")}`);
        lines.push("");

        for (const { entry, label, guid } of shown) {
          lines.push(`  ${guid ? `{${guid}}` : ""}${entry.res}${scope.layers ? `  [${label}]` : ""}`);
        }

        if (results.length > limit) {
          lines.push(`\n  ... and ${results.length - limit} more results`);
        }
        if (hint) lines.push(hint);

        const guidError = searched[0].index.guidError;
        if (guidError) {
          lines.push("");
          lines.push(`**Warning:** ${guidError}`);
          lines.push("Some results may be missing GUID prefixes. Check file permissions or game installation.");
        }

        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Error searching assets: ${msg}` }],
          isError: true,
        };
      }
    }
  );
}
