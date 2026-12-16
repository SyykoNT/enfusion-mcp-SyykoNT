import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readFileSync, existsSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, relative } from "node:path";
import { addonForm, addonOfFile } from "../utils/path-forms.js";
import type { Config } from "../config.js";
import { TARGET_KEYS, copiesNote } from "../utils/addon-target.js";
import { realSpellingOf, validateProjectPath } from "../utils/safe-path.js";
import { PakVirtualFS } from "../pak/vfs.js";
import { resourceName } from "../pak/rdb.js";
import { buildStack, installedAddons, makeLayer, onePathOfGuid, pathOfGuid, resolveAddonTarget, staleNote, vfsOf, type Layer } from "../pak/stack.js";
import { sharedSearchEngine } from "../index/shared.js";
import { stripGuid } from "../formats/config-override.js";
import { resolveGameDataPath } from "../utils/game-paths.js";
import { pageLines } from "../utils/paging.js";
import { nearestInGame, nearestInLayers, recoverInGame, recoverInLayers, recoveredLine, type Recovered } from "./asset-search.js";

const BINARY_EXTENSIONS = new Set([".xob", ".edds", ".dds", ".png", ".wav", ".anm", ".pak", ".nmn", ".txo"]);
const MAX_BYTES = 20 * 1024 * 1024;

export function isProbablyText(buf: Buffer): boolean {
  if (buf.subarray(0, 4).toString("latin1") === "EBIN") return false;
  const head = buf.subarray(0, 4096);
  let ctrl = 0;
  for (const b of head) {
    if (b === 0) return false;
    if (b < 32 && b !== 9 && b !== 10 && b !== 13) ctrl++;
  }
  return ctrl === 0 || ctrl * 100 < head.length;
}

export type Source = { size: number; read: () => Buffer; from: string; path: string } | { dir: true } | null;

type Reply = { content: { type: "text"; text: string }[]; isError?: true };
const say = (text: string): Reply => ({ content: [{ type: "text", text }] });
const fail = (text: string): Reply => ({ ...say(text), isError: true });

interface ReadArgs { path: string; offset?: number; limit?: number; addon?: string }

const withoutComments = (script: string) => script.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"/g, " ");

export function scriptOfClass(config: Config, name: string, label: string, named: (name: string) => Recovered | null, text: (path: string) => { path: string; text: string } | null): Recovered | null {
  const holds = (p: string, declaration: RegExp) => {
    const t = text(p);
    return t && declaration.test(withoutComments(t.text)) ? t.path : undefined;
  };
  const r = named(name);
  if (r && (!/\.c$/i.test(r.path) || holds(r.path, new RegExp(`\\b(?:class|enum)\\s+${name}\\b`, "i")))) return r;
  let files: (string | undefined)[] = [];
  try {
    const api = config.dataDir ? sharedSearchEngine(config.dataDir) : undefined;
    files = (["arma", "enfusion"] as const).map((source) => api?.getClass(name, source)?.sourceFile);
  } catch {
  }
  const stem = /.class$/i.test(name) ? named(name.slice(0, -5))?.path : undefined;
  const declared = new RegExp(`(?<!\\bmodded\\s+)\\bclass\\s+${name}\\b`, "i");
  const found = new Set(files.map((f) => f && holds(`scripts/${f}`, declared)).filter(Boolean));
  if (found.size > 1) return null;
  const path = [...found][0] || (stem && holds(stem, declared));
  return path ? { path, label, shadowed: [], why: "the script that declares that class" } : null;
}

function baseLayers(config: Config): { vanilla: Layer[]; dlc: Layer[] } {
  const game = { ...config, projectPath: "", workshopPath: "", addonsDir: "", launchedGproj: undefined, launchedAddonsDirs: undefined } as Config;
  try {
    const vanilla = buildStack(game, "vanilla").layers;
    const dlc = [...installedAddons(game).values()].filter((a) => a.source === "vanilla" && !vanilla.some((l) => l.guid === a.guid)).map(makeLayer);
    return { vanilla, dlc };
  } catch {
    return { vanilla: [], dlc: [] };
  }
}

export function gameSource(config: Config, addon?: string, own?: Layer) {
  const basePath = resolveGameDataPath(config.gamePath);
  if (!basePath && !addon) return null;
  const stack = addon ? buildStack(config, addon).layers : [];
  const layer = own ?? stack.at(-1) ?? null;
  const twins = (vfs: PakVirtualFS | null | undefined, p: string) => {
    const t = vfs?.caseTwins(p);
    if (t) throw new Error(`${p} is two files whose paths differ only in case (${t.join(", ")}); neither is served`);
  };
  const guidOf = (p: string) => {
    const from = layer ?? baseLayers(config).vanilla.reverse().find((l) => l.exists(p));
    return from ? from.guidOf(p) : resourceName(config.gamePath, p)?.slice(1, 17);
  };
  const readSource = (p: string): Source => {
    if (layer) {
      if (!layer.exists(p)) return null;
      if (layer.kind !== "loose") twins(vfsOf(layer.root), p);
      const from = `${layer.id}, ${layer.kind}`, size = layer.size?.(p);
      if (typeof size === "number") return { size, read: () => { const b = layer.read(p); if (!b) throw new Error(`${p} was removed while it was read`); return b; }, from, path: layer.spelling(p) ?? p };
      const buf = layer.read(p);
      return buf ? { size: buf.length, read: () => buf, from, path: layer.spelling(p) ?? p } : { dir: true };
    }
    const filePath = validateProjectPath(basePath!, p);
    if (existsSync(filePath)) {
      const stats = statSync(filePath);
      if (stats.isDirectory()) return { dir: true };
      return { size: stats.size, read: () => readFileSync(filePath), from: "loose", path: relative(realSpellingOf(basePath!), realSpellingOf(filePath)).replace(/\\/g, "/") };
    }
    const pakVfs = PakVirtualFS.get(config.gamePath);
    if (!pakVfs?.exists(p)) return null;
    twins(pakVfs, p);
    const size = pakVfs.fileSize(p);
    return size < 0 ? { dir: true } : { size, read: () => pakVfs.readFile(p), from: ".pak", path: pakVfs.originalPath(p) ?? p };
  };
  const label = layer?.id ?? "vanilla";
  const recover = (raw: string, prefer = stripGuid(raw)): Recovered | null => {
    const guid = /^\{([0-9A-Fa-f]{16})\}/.exec(raw)?.[1].toUpperCase();
    if (guid) {
      const { vanilla, dlc } = layer ? { vanilla: [layer], dlc: [] } : baseLayers(config);
      for (const l of [...vanilla.reverse(), ...dlc]) {
        const path = onePathOfGuid([l], guid, prefer)?.path;
        if (!path || !l.spelling(path)) continue;
        const served = vanilla.find((v) => v.exists(path)) === l;
        return { path: l.spelling(path) ?? path, label: l.id, layer: layer || served ? undefined : l, shadowed: [], why: "the file of that GUID" };
      }
    }
    const named = (name: string) => (layer ? recoverInLayers(name, [layer]) : recoverInGame(name, basePath!, config.gamePath));
    const bare = stripGuid(raw);
    if (!/^\w+$/.test(bare)) return named(raw);
    return (guid ? named(`{${guid}}`) : null) ?? scriptOfClass(config, bare, label, named, (p) => {
      const src = readSource(p);
      return src && "path" in src && src.size <= MAX_BYTES ? { path: src.path, text: src.read().toString("utf-8") } : null;
    });
  };
  const noFile = (guid: string) => {
    const { vanilla, dlc } = layer ? { vanilla: [layer], dlc: [] } : baseLayers(config);
    const path = [...vanilla.reverse(), ...dlc].map((l) => pathOfGuid([l], guid)?.path).find(Boolean);
    return path ? `GUID {${guid}} names ${path} in resourceDatabase.rdb, but that file is not shipped` : `GUID {${guid}} is in no resourceDatabase.rdb of ${layer?.id ?? "the base game"}`;
  };
  const misnamed = (raw: string, p: string): Recovered | string | null => {
    const asked = /^\{([0-9A-Fa-f]{16})\}/.exec(raw)?.[1].toUpperCase();
    if (!asked) return null;
    const r = recover(`{${asked}}`, p), has = guidOf(p);
    if (r) return r.path.toLowerCase() === p.toLowerCase() && (!r.layer || r.layer === layer) ? null : r;
    if (has?.toUpperCase() === asked) return null;
    return `${noFile(asked)}; the file at this path has ${has ? `{${has}}` : "none"}`;
  };
  const near = (p: string) => (layer ? nearestInLayers(p, [layer]) : nearestInGame(p, basePath!, config.gamePath));
  const others = (p: string): string[] => {
    const { vanilla, dlc } = addon ? { vanilla: stack, dlc: [] } : baseLayers(config);
    const ids = (ls: Layer[]) => ls.filter((l) => l.exists(p)).map((l) => l.id || basename(l.root));
    const having = ids(vanilla), also = having.slice(0, -1), winner = having.at(-1);
    if (own) return winner ? [vanilla.some((l) => l.id === own.id) ? `${winner} loads later and ships another resource at this path` : `Also in ${having.join(", ")}`] : [];
    return [
      ...(also.length ? [`Also in ${also.join(", ")}: ${winner} loads after them, so this copy wins and theirs are shadowed`] : []),
      ...ids(dlc).map((id) => `${id}, loaded only for addons that depend on it, also ships this path: read it with addon "${id}"`),
    ];
  };
  return { guidOf, readSource, recover, noFile, misnamed, near, others, id: layer?.id, layer, basePath };
}

export function pathAndAddon(rawPath: string, addon: string | undefined, gamePath: string): { path: string; addon?: string } | string {
  const named = addonForm(rawPath);
  if (!named.addon && isAbsolute(named.path)) {
    const base = resolveGameDataPath(gamePath);
    const rel = base ? relative(base, named.path) : "";
    if (base && rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      if (addon !== undefined && !["armareforger", "vanilla", "58d0fb3206b6f859"].includes(addon.toLowerCase())) return `The path is in the base game data, but addon is ${addon}: pass one of them.`;
      return { path: rel.replace(/\\/g, "/") };
    }
  }
  const file = !named.addon && isAbsolute(named.path) ? addonOfFile(named.path) : undefined;
  const from = named.addon ?? file?.dir;
  if (!from) return { path: rawPath, addon };
  const same = (a: string) => [from, basename(from)].some((f) => f.toLowerCase() === a.toLowerCase());
  if (addon !== undefined && !same(addon)) return `The path names addon ${from}, but addon is ${addon}: pass one of them.`;
  return { path: file ? file.path : named.path, addon: from };
}

function readOne(config: Config, args: ReadArgs): Reply {
  if (config.profile !== undefined) return fail("game_read not available in HTTP profile sessions yet: these reads are not confined to the profile's roots; use a stdio session");
  const form = pathAndAddon(args.path, args.addon, config.gamePath);
  if (typeof form === "string") return fail(form);
  const { offset, limit } = args, { path: rawPath, addon } = form;
  let subPath = stripGuid(rawPath).replace(/\\/g, "/");
  try {
    let game = gameSource(config, addon);
    if (!game) return fail(`Base game not found at ${config.gamePath}. Set ENFUSION_GAME_PATH or ensure Arma Reforger is installed.`);

    let src = subPath ? game.readSource(subPath) : null;
    let recovered = "";
    const meta = subPath.toLowerCase().endsWith(".meta");
    let r: Recovered | null = null;
    if ((!src || ("dir" in src && /^\w+$/.test(subPath))) && (!meta || !game.readSource(subPath.slice(0, -5)))) {
      r = game.recover(meta ? rawPath.slice(0, -5) : rawPath);
    }
    const wrong = src || r || meta ? game.misnamed(rawPath, r?.path ?? (meta ? subPath.slice(0, -5) : subPath)) : null;
    if (wrong && typeof wrong !== "string") r = wrong;
    if (r) {
      subPath = meta ? `${r.path}.meta` : r.path;
      recovered = `// ${recoveredLine(rawPath, { ...r, path: subPath })}\n`;
      if (!addon && r.layer) game = gameSource(config, undefined, r.layer)!;
      src = game.readSource(subPath);
    }
    const warning = typeof wrong === "string" ? `// ${wrong}\n` : "";
    const { guidOf, readSource, layer } = game;
    if (src && "path" in src && src.path !== subPath) {
      recovered ||= `// ${recoveredLine(rawPath, { path: src.path, label: "", shadowed: [], why: "the same path in another case" })}\n`;
      subPath = src.path;
    }
    if (!src) {
      if (subPath.toLowerCase().endsWith(".meta")) {
        let target = subPath.slice(0, -5);
        const of = readSource(target);
        if (of && "path" in of && `${of.path}.meta` !== subPath) {
          recovered ||= `// ${recoveredLine(rawPath, { path: `${of.path}.meta`, label: "", shadowed: [], why: "the same path in another case" })}\n`;
          target = of.path;
          subPath = `${target}.meta`;
        }
        const guid = guidOf(target);
        if (!guid) {
          return fail(readSource(target) ? `No GUID for ${target} in resourceDatabase.rdb (scripts and .layer files have none).` : `File not found: ${target}${game.near(target)}`);
        }
        return say(
          `${recovered}${warning}${game.others(target).map((l) => `// ${l}\n`).join("")}// ${subPath} is not shipped: packed addons contain no .meta files (0 in the vanilla paks).\n` +
            `// Synthesized from resourceDatabase.rdb. Import settings (Configurations) are not recoverable.\n` +
            `// For an override in your addon, use this Name with the same path (see config_override).\n` +
            `MetaFileClass {\n Name "{${guid}}${target}"\n}\n`
        );
      }
      if (!subPath) return fail(game.noFile(rawPath.slice(1, 17).toUpperCase()));
      return fail(`File not found: ${subPath}${game.near(subPath)}`);
    }
    if ("dir" in src) return say(`"${subPath}" is a directory. Use game_browse to list its contents.`);
    recovered += warning;
    for (const line of game.others(subPath)) recovered += `// ${line}\n`;

    const ext = extname(subPath).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) return say(`${recovered}Binary file: ${subPath} (${ext}, ${src.size} bytes)`);
    if (src.size > MAX_BYTES) return fail(`${recovered}File too large to page: ${subPath} (${(src.size / 1048576).toFixed(1)} MB, limit 20 MB)`);
    const buf = src.read();
    if (!isProbablyText(buf)) return say(`${recovered}Binary file: ${subPath} (${ext || "no extension"}, ${buf.length} bytes)`);

    const page = pageLines(buf.toString("utf-8"), offset ?? 0, limit ?? 400);
    const guid = guidOf(subPath);
    const name = guid ? ` {${guid}}${subPath}` : "";
    const note = layer && staleNote(layer, subPath.replace(/\.meta$/i, ""));
    return say(
      `${recovered}// ${subPath} (from ${src.from})${name} | ${buf.length} bytes | ${page.footer}\n${note ? `// ${note}\n` : ""}\n${page.body}` +
        (page.footer.endsWith("(end)") ? "" : `// ${page.footer}`)
    );
  } catch (e) {
    return fail(`Error reading game file: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const MAX_READS = 8;

function addonAlias(item: unknown): unknown {
  if (!item || typeof item !== "object" || "addon" in item) return item;
  const given = TARGET_KEYS.filter((k) => k in item);
  if (given.length !== 1) return item;
  const { [given[0]]: addon, ...rest } = item as Record<string, unknown>;
  return { ...rest, addon };
}

export function registerGameRead(server: McpServer, config: Config): void {
  server.registerTool(
    "game_read",
    {
      description:
        "Read a text file from the base game data (loose files and .pak archives), or with addon from one addon's own files " +
        "(a Workshop folder, a project, an ID or a GUID). Any Enfusion text format reads (.c, .et, .conf, .ct, .acp, .agr, .gamemat ...); " +
        "binary files are reported (pak_extract saves any file's bytes unchanged). Pages by lines: offset and limit (default 400); follow 'continue with offset=N'. " +
        "The header shows the resource GUID from a project's .meta file, else from the resourceDatabase.rdb, and says when that rdb does not list it yet. Packed addons ship no .meta files: " +
        "asking for X.meta returns a Name line synthesized from the rdb, the GUID an override of X needs. " +
        "A missing path is served when exactly one file fits it (a bare {GUID}, the file name in another folder, a bare class name's script); the first line names the path used. Otherwise up to five nearest paths are listed. " +
        `reads (1 to ${MAX_READS} items of path, offset, limit, addon) replaces path: each item is answered as a single read would be, ` +
        "one content block per item in order, and one item's error does not fail the others (the reply is an error only when every item failed).",
      inputSchema: {
        path: z.string().optional().describe("Path within the game data: relative, {GUID}path, $Addon:path (sets addon) or an absolute path inside an addon folder (e.g. 'Scripts/Game/Character/SCR_CharacterControllerComponent.c')"),
        offset: z.number().int().min(0).optional().describe("First line to return (0-based, default 0)"),
        limit: z.number().int().min(1).max(2000).optional().describe("Lines per page (default 400)"),
        addon: z.string().optional().describe("Read from this addon's own layer instead of the base game: Workshop folder name, project folder, ID or GUID"),
        reads: z.array(z.preprocess(addonAlias, z.object({
          path: z.string(),
          offset: z.number().int().min(0).optional(),
          limit: z.number().int().min(1).max(2000).optional(),
          addon: z.string().min(1).optional(),
          ...Object.fromEntries(TARGET_KEYS.filter((k) => k !== "addon").map((k) => [k, z.string().min(1).optional().describe("Same as addon")])),
        }).strict().refine((r) => TARGET_KEYS.every((k) => k === "addon" || !(k in r)), "Give one addon target per item: addon or one of its aliases."))).optional().describe(`Several files in one call (1 to ${MAX_READS}), instead of path`),
      },
    },
    async ({ reads, ...single }) => {
      if (!reads) return single.path === undefined ? fail("Pass path, or reads for several files.") : readOne(config, single as ReadArgs);
      if (Object.values(single).some((v) => v !== undefined)) return fail("Pass path (with offset, limit, addon) or reads, not both; each reads item carries its own offset, limit and addon.");
      if (reads.length < 1 || reads.length > MAX_READS) return fail(`reads takes 1 to ${MAX_READS} items, got ${reads.length}.`);
      const replies = reads.map((r) => {
        const reply = readOne(config, r);
        let note: string | undefined;
        try {
          note = r.addon && !reply.isError ? copiesNote("addon", r.addon, resolveAddonTarget(config, r.addon)) : undefined;
        } catch {
          note = undefined;
        }
        return note ? { ...reply, content: reply.content.map((c) => ({ ...c, text: `${c.text}\n${note}` })) } : reply;
      });
      return { content: replies.flatMap((r) => r.content), ...(replies.every((r) => r.isError) && { isError: true as const }) };
    }
  );
}
