import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { parseAll, type EnfusionNode } from "../formats/enfusion-text.js";
import { guideProjectsDir } from "../utils/coalition-paths.js";
import { isContained, realPathOf, validateProjectPath } from "../utils/safe-path.js";
import { addFile, compareWorlds, cutText, emptyWorld, literal, renderReport, summarizeWorld, type FileStatus, type ReportMeta } from "../world/diff.js";

const maxFile = 64 * 1024 * 1024;
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const firstLine = (s: string) => s.split(/\r?\n/, 1)[0];
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";
const decode = (data: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(data);
const slash = (p: string) => p.replace(/\\/g, "/");
const folder = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));
const below = (p: string, dir: string) => p === dir || p.startsWith(dir + "/");
const kind = (p: string) => /\.layer$/i.test(p) ? "layer" : /\.conf$/i.test(p) ? "conf" : /(?:\.ent|_Layers)$/i.test(p) ? "world" : undefined;
const isLayers = (p: string) => /_Layers$/i.test(p);
const worldPath = (p: string) => p.replace(/_Layers$/i, ".ent");

const schema = {
  action: z.enum(["diff", "summary", "refs"]).optional(),
  a: z.string().min(1).optional(), b: z.string().min(1).optional(),
  repo: z.string().min(1).optional(), path: z.string().min(1).optional(),
  from: z.string().min(1).optional(), to: z.string().min(1).optional(),
  mergeBase: z.boolean().optional(),
  moveThreshold: z.number().min(0).max(1000).optional(),
  matchRadius: z.number().min(0).max(100).optional(),
  limit: z.number().int().min(1).max(2000).optional(),
  format: z.enum(["markdown", "json"]).optional(),
};
const input = z.object(schema);
type Args = z.infer<typeof input>;

function lexical(roots: string[], path: string) {
  if (/[\0-\x1f\x7f]/.test(path) || /:/.test(path.replace(/^[A-Za-z]:[\\/]/, ""))) throw new Error(`Invalid path: ${path}`);
  for (const root of roots) {
    try { return validateProjectPath(root, path); } catch {}
  }
  throw new Error(`Path outside the allowed folders or invalid: ${path}`);
}

function readScope(lexicalRoots: string[]) {
  const roots = lexicalRoots.map(realPathOf);
  const check = (path: string) => {
    const real = realPathOf(path);
    if (!roots.some(r => isContained(r, real))) throw new Error(`link outside the allowed folders: ${path}`);
    return path;
  };
  return { roots, check };
}

function repoPath(raw: string): string {
  const path = slash(raw);
  if (/[:*?[\x00-\x1f\x7f]/.test(path) || path.split("/").some(s => !s || s === "." || s === ".." || s.startsWith("-")))
    throw new Error(`Invalid repo-relative path: ${raw}`);
  lexical([resolve(".")], path);
  return path;
}

const keys = /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|autocrlf)|(?:remote\..+\.(?:url|fetch)|branch\..+\.(?:remote|merge))|lfs\.repositoryformatversion|submodule\.active|user\.(?:name|email))$/;
function validateGitConfig(path: string) {
  let section = "", subsection = false;
  for (const line of decode(readFileSync(path)).split(/\r?\n/)) {
    const s = line.trim();
    if (!s || /^[#;]/.test(s)) continue;
    if (s.endsWith("\\") || /\0/.test(s)) throw new Error("Unsupported Git config continuation or NUL");
    const h = /^\[([a-z0-9-]+)(?:(\.[a-z0-9.-]+)|[ \t]+"(?:[^"\\]|\\["\\])*")?\][ \t]*(?:[#;].*)?$/i.exec(s);
    if (h) {
      section = h[1].toLowerCase();
      subsection = /^\[[a-z0-9-]+[.\s]/i.test(s);
      continue;
    }
    const m = /^([a-z][a-z0-9-]*)(?:[ \t]*=[ \t]*(.*)|[ \t]*(?:[#;].*)?)$/i.exec(s);
    if (!m || !section) throw new Error("Unparsable Git config");
    const field = `${section}.${subsection ? "*." : ""}${m[1].toLowerCase()}`;
    const raw = m[2] ?? "";
    if (!/^(?:[^"\\#;]|\\[ntb"\\]|"(?:[^"\\]|\\[ntb"\\])*")*(?:[#;].*)?$/.test(raw)) throw new Error("Unparsable Git config value");
    const value = raw.replace(/[ \t]*[#;].*$/, "").trim();
    if (!keys.test(field) || (field === "core.repositoryformatversion" && !/^(?:[01]|"[01]")$/.test(value))
        || (field === "core.bare" && !/^(?:false|"false")$/i.test(value))) throw new Error(`Unsupported Git config key: ${field}`);
  }
}

function checkedGitDir(repo: string, scope: ReturnType<typeof readScope>) {
  const noLink = (path: string, label: string, linked?: boolean) => {
    const flagged = linked ?? readdirSync(dirname(path), { withFileTypes: true })
      .find(d => process.platform === "win32" ? d.name.toLowerCase() === basename(path).toLowerCase() : d.name === basename(path))?.isSymbolicLink();
    if (flagged) throw new Error(`Git metadata link: ${label}`);
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) throw new Error(`Git metadata link: ${label}`);
    return entry;
  };
  const target = (base: string, pointer: string) => {
    if (!pointer || /[\0-\x1f\x7f]/.test(pointer) || pointer.trim() !== pointer) throw new Error("Invalid Git metadata path");
    const raw = process.platform === "win32" ? pointer.replace(/\//g, "\\") : pointer;
    const absolute = isAbsolute(raw);
    const path = resolve(base, raw);
    const fold = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
    const root = scope.roots.find(r => isContained(r, fold(path)) && isContained(r, fold(absolute ? raw : base)));
    if (!root) throw new Error(`Git metadata path outside the allowed folders: ${path}`);
    let cur = absolute ? root : base;
    for (const piece of (absolute ? raw.slice(root.length) : raw).split(sep).filter(Boolean)) {
      if (piece === ".") continue;
      if (piece === "..") {
        if (fold(cur) === root) throw new Error(`Git metadata path outside the allowed folders: ${path}`);
        cur = dirname(cur);
        continue;
      }
      lexical([cur], piece);
      cur = join(cur, piece);
      if (!noLink(cur, piece).isDirectory()) throw new Error(`Git metadata path is not a folder: ${path}`);
    }
    return scope.check(path);
  };
  const dot = join(repo, ".git");
  let entry;
  try { entry = noLink(dot, ".git"); } catch (e) {
    if (missing(e)) throw new Error("No .git in repo");
    throw e;
  }
  scope.check(dot);
  let gitDir: string;
  if (entry.isDirectory()) gitDir = dot;
  else if (entry.isFile()) {
    const line = firstLine(decode(readFileSync(dot)));
    if (!line.startsWith("gitdir: ")) throw new Error("Unrecognized .git file");
    gitDir = target(repo, line.slice(8));
  } else throw new Error("Unrecognized .git entry");

  let common = gitDir;
  const pointer = join(gitDir, "commondir");
  let commonEntry;
  try { commonEntry = noLink(pointer, "commondir"); } catch (e) { if (!missing(e)) throw e; }
  if (commonEntry) {
    if (!commonEntry.isFile()) throw new Error("commondir is not a file");
    common = target(gitDir, decode(readFileSync(pointer)).replace(/\r?\n$/, ""));
  }
  const visited = new Set<string>();
  const walk = (root: string, dir: string) => {
    const real = scope.check(dir);
    if (visited.has(real)) return;
    visited.add(real);
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const name = d.name;
      const child = join(dir, name), label = slash(relative(root, child));
      const ent = noLink(child, label, d.isSymbolicLink());
      if (ent.isDirectory()) walk(root, child);
      else if (!ent.isFile()) throw new Error(`Unsupported Git metadata entry: ${label}`);
    }
  };
  for (const dir of new Set([gitDir, common])) {
    walk(dir, dir);
    try {
      lstatSync(join(dir, "objects", "info", "alternates"));
      throw new Error("Repo uses object alternates");
    } catch (e) { if (!missing(e)) throw e; }
    for (const name of ["config", "config.worktree"]) {
      const file = join(dir, name);
      let config;
      try { config = noLink(file, name); } catch (e) { if (!missing(e)) throw e; }
      if (!config) continue;
      if (!config.isFile()) throw new Error(`${name} is not a file`);
      validateGitConfig(file);
    }
  }
  return gitDir;
}

let gitExecutable: string | undefined;
export function resolveWorldDiffGit(allowed: string[], repo: string): string {
  const roots = [...allowed, realPathOf(repo)];
  const outside = (path: string) => !roots.some(root => isContained(root, realPathOf(path)));
  const valid = (path: string) => outside(path) && statSync(path).isFile();
  try {
    if (gitExecutable && realpathSync.native(gitExecutable) === gitExecutable && valid(gitExecutable)) return gitExecutable;
  } catch {}
  for (const raw of (process.env.PATH ?? "").split(delimiter)) {
    const dir = raw.replace(/^"(.*)"$/, "$1");
    if (!isAbsolute(dir)) continue;
    try {
      if (!outside(dir)) continue;
      const p = realpathSync.native(join(dir, process.platform === "win32" ? "git.exe" : "git"));
      if (valid(p)) return gitExecutable = p;
    } catch {}
  }
  throw new Error("git not found on PATH");
}

function gitRunner(exe: string, dir: string) {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
  return (args: string[], ref?: string): Buffer => {
    try {
      return execFileSync(exe, [`--git-dir=${dir}`, "--no-optional-locks", "--no-lazy-fetch", "--literal-pathspecs", "--no-replace-objects", ...args], {
        cwd: dirname(exe), env, encoding: "buffer", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000, maxBuffer: args[0] === "cat-file" ? maxFile + 1 : 16 * 1024 * 1024,
      });
    } catch (e) {
      const failure = e as { status?: number; stdout?: Buffer; stderr?: Buffer };
      if (ref !== undefined && failure.status === 1 && !failure.stdout?.length) {
        const detail = failure.stderr?.length ? ` (${firstLine(failure.stderr.toString())})` : "";
        throw new Error(`Not a commit: ${ref}${detail}`);
      }
      throw new Error(firstLine(failure.stderr?.toString() || message(e)));
    }
  };
}

function readSha(bytes: Buffer): string {
  const sha = bytes.toString("ascii").trim();
  if (!shaPattern.test(sha)) throw new Error("Git did not return a commit ID");
  return sha;
}

interface Item {
  type: "folder" | "file" | "link" | "unsupported";
  id?: string;
  mode?: string;
  size?: number;
}
interface Source {
  side: string;
  one: (path: string) => Item | undefined;
  list: (path: string, recursive: boolean) => Map<string, Item>;
  read: (path: string, item: Item) => Buffer;
}
function diskSource(root: string, check: (p: string) => string, side: string): Source {
  const entryPath = (p: string) => p ? lexical([root], p) : root;
  const locate = (p: string) => check(entryPath(p));
  const instance = (p: string, linked: boolean): Item => {
    const d = lstatSync(entryPath(p));
    return { type: linked || d.isSymbolicLink() ? "link" : d.isDirectory() ? "folder" : d.isFile() ? "file" : "unsupported" };
  };
  const list = (p: string, recursive: boolean) => {
    const result = new Map<string, Item>();
    const scan = (dir: string) => {
      for (const d of readdirSync(locate(dir), { withFileTypes: true })) {
        const name = d.name;
        const child = dir ? `${dir}/${name}` : name;
        if (name.includes("\\")) throw new Error(`Unsupported directory entry: ${child}`);
        const item = instance(child, d.isSymbolicLink());
        result.set(child, item);
        if (recursive && item.type === "folder") scan(child);
      }
    };
    scan(p);
    return result;
  };
  return {
    side, list,
    one: p => {
      const parent = locate(folder(p));
      const name = basename(p);
      const names = readdirSync(parent, { withFileTypes: true });
      const hit = names.find(d => d.name === name) ?? (process.platform === "win32" ? names.find(d => d.name.toLowerCase() === name.toLowerCase()) : undefined);
      return hit === undefined ? undefined : instance(folder(p) ? `${folder(p)}/${hit.name}` : hit.name, hit.isSymbolicLink());
    },
    read: (p, item) => {
      const target = locate(p);
      if (item.type !== "file" && item.type !== "link") throw new Error(item.type === "folder" ? "is a folder" : "not a regular file");
      const stat = statSync(target);
      if (!stat.isFile()) throw new Error("not a regular file");
      if (stat.size > maxFile) throw new Error("file exceeds 64 MiB");
      const data = readFileSync(target);
      if (data.length > maxFile) throw new Error("file exceeds 64 MiB");
      return data;
    },
  };
}

function gitSource(run: ReturnType<typeof gitRunner>, sha: string, side: string): Source {
  const entries = (paths: string[], recursive: boolean) => {
    const entries = new Map<string, Item>();
    const text = decode(run(["ls-tree", ...(recursive ? ["-r", "-t"] : []), "-l", "-z", sha, "--", ...paths]));
    if (text && !text.endsWith("\0")) throw new Error("Invalid Git tree listing");
    for (const line of text.split("\0").slice(0, -1)) {
      const m = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]+) +(-|BAD|\d+)\t([\s\S]+)$/.exec(line);
      if (!m || !shaPattern.test(m[3]) || m[5].split("/").some(s => !s || s === "." || s === "..") || m[5].includes("\\")) throw new Error("Invalid Git tree entry");
      const [, mode, type, id, size, path] = m;
      const category = type === "tree" && mode === "040000" ? "folder" : type === "blob" && (mode === "100644" || mode === "100755") ? "file" : mode === "120000" ? "link" : "unsupported";
      entries.set(path, { type: category, id, mode, size: /^\d+$/.test(size) ? Number(size) : undefined });
    }
    return entries;
  };
  return {
    side,
    one: p => entries([p], false).get(p),
    list: (p, rec) => {
      const listed = entries(p ? [p] : ["Worlds", "Missions"], true);
      return rec ? listed : new Map([...listed].filter(([name]) => folder(name) === p));
    },
    read: (_p, item) => {
      if (item.type !== "file") throw new Error(item.type === "folder" ? "is a folder" : `not a regular blob (mode ${item.mode})`);
      if (item.size === undefined) throw new Error("could not read blob size");
      if (item.size > maxFile) throw new Error("blob exceeds 64 MiB");
      return run(["cat-file", "blob", item.id!]);
    },
  };
}

interface Side {
  source: Source;
  entries: Map<string, Item | undefined>;
  blocked: Set<string>;
  files: Map<string, { nodes: EnfusionNode[]; layer?: string }>;
  read: (p: string, entry: Item) => EnfusionNode[] | undefined;
  failure: (path: string, reason: unknown) => void;
}
function side(source: Source, meta: ReportMeta): Side {
  const blocked = new Set<string>();
  const cache = new Map<string, EnfusionNode[]>();
  const readRows = new Map<string, FileStatus>();
  const failure = (path: string, reason: unknown) => {
    if (blocked.has(path)) return;
    blocked.add(path);
    const row = readRows.get(path);
    if (row) Object.assign(row, { status: "unreadable", reason: message(reason) });
    else meta.files.push({ path, side: source.side, status: "unreadable", reason: message(reason) });
  };
  return {
    source, blocked, entries: new Map(), files: new Map(),
    failure,
    read: (p, item) => {
      if (blocked.has(p)) return;
      const old = cache.get(p);
      if (old) return old;
      try {
        const nodes = parseBytes(source.read(p, item));
        cache.set(p, nodes);
        const row: FileStatus = { path: p, side: source.side, status: "read" };
        readRows.set(p, row);
        meta.files.push(row);
        return nodes;
      } catch (e) {
        failure(p, e);
        return undefined;
      }
    },
  };
}

function find(s: Side, path: string) {
  const segments = path.split("/");
  let p = "";
  for (const [i, piece] of segments.entries()) {
    p = p ? `${p}/${piece}` : piece;
    try {
      if (!s.entries.has(p)) s.entries.set(p, s.source.one(p));
      const item = s.entries.get(p);
      if (s.blocked.has(p) || !item) return;
      if (i === segments.length - 1) return item;
      if (item.type !== "folder") throw new Error(`is not a folder at ${s.source.side}`);
    } catch (e) {
      s.failure(p, e);
      return;
    }
  }
}

function listing(s: Side, root: string, recursive: boolean, item = find(s, root)) {
  if (!item) return new Map<string, Item>();
  try {
    if (item.type !== "folder") throw new Error(`is not a folder at ${s.source.side}`);
    const entries = s.source.list(root, recursive);
    for (const [p, e] of entries) s.entries.set(p, e);
    return entries;
  } catch (e) {
    s.failure(root, e);
    return new Map<string, Item>();
  }
}

function parseBytes(bytes: Buffer): EnfusionNode[] {
  if (bytes.subarray(0, 4).toString("ascii") === "EBIN" || bytes.subarray(0, 4096).includes(0)) throw new Error("binary file");
  let text: string;
  try { text = decode(bytes); } catch { throw new Error("invalid UTF-8"); }
  return parseAll(text);
}

function missionWorld(s: Side, p: string, nodes: EnfusionNode[]) {
  const h = nodes.find(n => n.type === "SCR_MissionHeader");
  const field = h?.properties.find(p => p.key === "World")?.value;
  const path = typeof field === "string" ? slash(field.replace(/^\{[0-9a-f]+\}/i, "")).trim() : "";
  if (!path || !/\.ent$/i.test(path)) {
    s.failure(p, "missing SCR_MissionHeader or usable World");
    return;
  }
  return path.toLowerCase();
}

function ingest(s: Side, p: string, item: Item, layer?: string) {
  const nodes = s.read(p, item);
  if (nodes) s.files.set(p, { nodes, layer });
}

function load(s: Side, p: string, meta: ReportMeta, relativeWorld = p) {
  const item = find(s, p);
  if (kind(p) !== "world") {
    if (item) ingest(s, p, item, kind(p) === "layer" ? basename(p).slice(0, -6) : undefined);
    return !!item;
  }
  if (item) ingest(s, p, item, "(world file)");
  const layerDir = p.slice(0, -4) + "_Layers";
  const layers = find(s, layerDir);
  for (const [file, ent] of listing(s, layerDir, true, layers)) {
    if (kind(file) === "layer") ingest(s, file, ent, file.slice(layerDir.length + 1, -6));
    else if (ent.type === "link") {
      s.failure(file, "link outside the allowed folders or not a real directory");
    }
  }
  if (item && !layers && ![...s.blocked].some(prefix => below(layerDir, prefix))) meta.warnings.push(`${p} has no _Layers folder (${s.source.side})`);
  if (item || layers) {
    const terrain = folder(relativeWorld).split("/").at(-1);
    if (terrain) {
      const missions = `Missions/${terrain}`;
      for (const [file, ent] of listing(s, missions, false)) {
        if (kind(file) !== "conf" || folder(file) !== missions) continue;
        const nodes = s.read(file, ent);
        if (nodes && missionWorld(s, file, nodes) === relativeWorld.toLowerCase()) s.files.set(file, { nodes });
      }
    }
  }
  return !!(item || layers);
}

function changedWorld(a: Side, b: Side, meta: ReportMeta) {
  const listingFor = (s: Side) => {
    try {
      const entries = s.source.list("", true);
      for (const root of ["Worlds", "Missions"]) if (entries.has(root) && entries.get(root)?.type !== "folder") s.failure(root, "is not a folder");
      return entries;
    } catch (e) {
      s.failure("Worlds and Missions", e);
      return new Map<string, Item>();
    }
  };
  const left = listingFor(a), right = listingFor(b);
  if (a.blocked.size || b.blocked.size) return;
  const worlds = new Set<string>();
  const worldNames = (entries: Map<string, Item>) =>
    new Map([...entries.keys()].filter(p => /^Worlds\/.+\.ent$/i.test(p)).map(p => [p.toLowerCase(), p]));
  const oldNames = worldNames(left), newNames = worldNames(right);
  for (const p of new Set([...left.keys(), ...right.keys()])) {
    const x = left.get(p), y = right.get(p);
    if (x?.id === y?.id && x?.mode === y?.mode) continue;
    if (/^Worlds\/.+\.ent$/i.test(p)) worlds.add(p);
    const layer = /^(Worlds\/.+)_Layers\/.+\.layer$/i.exec(p);
    if (layer) worlds.add(layer[1] + ".ent");
    if (/^Missions\/[^/]+\/[^/]+\.conf$/i.test(p)) {
      for (const [s, ent, names] of [[a, x, oldNames], [b, y, newNames]] as const) {
        if (!ent) continue;
        const nodes = s.read(p, ent);
        if (!nodes) continue;
        const world = missionWorld(s, p, nodes);
        if (!world) continue;
        const selected = names.get(world);
        if (selected) worlds.add(selected);
        else meta.warnings.push(`${p} names a world not in this repo (${s.source.side}): ${world}`);
      }
    }
  }
  if (a.blocked.size || b.blocked.size) return;
  if (worlds.size !== 1) throw new Error(worlds.size ? `Several changed worlds: ${[...worlds].sort().join(", ")}` : "No changed world found");
  return [...worlds][0];
}

function worldsFor(a: Side, b: Side | undefined, sourcePaths: [string, string?], meta: ReportMeta, fileMode: boolean) {
  const [first, second = first] = sourcePaths;
  const hasA = load(a, first, meta, first);
  const hasB = b && load(b, second, meta, second);
  const world = kind(first) === "world";
  const masked = (s: Side | undefined, p: string) => s && [...s.blocked].some(k => below(p, k));
  const blockedRoot = (s: Side | undefined, p: string) => masked(s, p) || (world && masked(s, p.slice(0, -4) + "_Layers"));
  if (!hasA && !hasB && !meta.files.some(f => f.status === "unreadable")) throw new Error(`Path absent: ${first}`);
  if (!b && !hasA && !meta.files.length) throw new Error(`Path absent: ${first}`);
  if (b && world && !blockedRoot(a, first) && !blockedRoot(b, second) && hasA !== hasB) {
    meta.files.push({ path: hasA ? first : second, side: hasA ? a.source.side : b.source.side, status: hasA ? "world deleted" : "world added" });
  }
  if (world && b && (blockedRoot(a, first) || blockedRoot(b, second))) {
    if (!hasA) b.files.clear();
    if (!hasB) a.files.clear();
  }
  const left = emptyWorld(), right = emptyWorld();
  const key = (file: string, p: string) => fileMode
    ? file === p ? "(input file)" : file.startsWith(p.slice(0, -4) + "_Layers/") ? file.slice(p.length + 4) : file
    : file;
  const index = (s: Side, p: string) => new Map([...s.files.keys()].map(file => [key(file, p), file]));
  const ia = index(a, first), ib = b ? index(b, second) : new Map<string, string>();
  const corresponding = (k: string, p: string) => !fileMode ? k : k === "(input file)" ? p : kind(k) === "layer" ? `${p.slice(0, -4)}_Layers/${k}` : k;
  function process(s: Side, other: Side | undefined, own: typeof left, p: string, peer: string, ix: Map<string, string>, ox: Map<string, string>, status: "file added" | "file deleted") {
    for (const [k, file] of ix) {
      const peerFile = ox.get(k) ?? corresponding(k, peer);
      if (other && !ox.has(k)) {
        for (let dir = folder(peerFile); dir; dir = folder(dir)) {
          const entry = other.entries.get(dir);
          if (entry && entry.type !== "folder") other.failure(dir, `is not a folder at ${other.source.side}`);
        }
      }
      if (masked(other, peerFile) || masked(s, file)) continue;
      if (other && !ox.has(k)) meta.files.push({ path: file, side: s.source.side, status });
      const { nodes, layer } = s.files.get(file)!;
      addFile(own, k === "(input file)" ? first : k, nodes, !world && fileMode && kind(p) === "layer" ? basename(first).slice(0, -6) : layer);
    }
  }
  process(a, b, left, first, second, ia, ib, "file deleted");
  if (b) process(b, a, right, second, first, ib, ia, "file added");
  return [left, right] as const;
}

function diskInput(path: string, roots: string[]) {
  const abs = slash(path);
  const root = roots.find(root => isContained(resolve(root), path))!;
  if (kind(abs) !== "world") return { root: resolve(root), p: slash(relative(root, path)) };
  const world = /^(.*)\/(Worlds\/.+)$/i.exec(abs);
  if (world && isContained(resolve(root), resolve(world[1] + "/"))) return { root: resolve(world[1] + "/"), p: worldPath(world[2]) };
  return { root, p: worldPath(slash(relative(root, path))) };
}

const refsRefusal = "refs needs the reference index tool, which this build does not have yet. Until then, check single references with resource_resolve.";
export function worldDiff(config: Config, args: Args): { text: string; isError: boolean } {
  if (args.action === "refs") return { text: refsRefusal, isError: true };
  const summary = args.action === "summary";
  const format = args.format ?? "markdown";
  const meta: ReportMeta = { mode: summary ? "summary" : "diff", files: [], warnings: [] };
  const fail = (e: unknown) => {
    const reason = message(e);
    return { text: format === "json" ? JSON.stringify({ complete: false, changed: false, reason: cutText(reason), warnings: meta.warnings.slice(0, 50).map(cutText) })
      : `Refused: ${literal(reason)}${meta.warnings.slice(0, 50).map(w => `\nWarning: ${literal(w)}`).join("")}`, isError: true };
  };
  try {
    const parsed = input.safeParse(args);
    if (!parsed.success) throw new Error("Invalid world_diff options");
    const roots = [config.projectPath, guideProjectsDir()];
    const disk = args.a !== undefined || args.b !== undefined;
    const git = [args.repo, args.path, args.from, args.to, args.mergeBase].some(x => x !== undefined);
    let a: Side, b: Side | undefined, p: string | undefined, q: string | undefined;
    if (disk) {
      if (git || !args.a || (summary ? args.b !== undefined : !args.b)) throw new Error("Use disk a and b (summary: a only) or Git repo/path/from/to, without mixing modes");
      const paths = [args.a, ...(args.b ? [args.b] : [])].map(path => lexical(roots, path));
      const scope = readScope(roots);
      const diskSides = paths.map(path => diskInput(scope.check(path), roots));
      const first = diskSides[0], other = diskSides[1];
      p = first.p;
      q = other?.p;
      if (!kind(p) || (q && kind(p) !== kind(q))) throw new Error("Disk inputs must be the same kind: .layer, .conf or world (.ent or _Layers)");
      a = side(diskSource(first.root, scope.check, "a"), meta);
      if (other) b = side(diskSource(other.root, scope.check, "b"), meta);
    } else {
      if (!args.repo || (summary ? !args.path || args.to !== undefined || args.mergeBase !== undefined
        : !args.from || (!args.path && !args.mergeBase) || (args.mergeBase && !args.to))) throw new Error("Git mode needs repo, path and from (summary may omit from; omit path only for mergeBase with from and to)");
      const repo = lexical(roots, args.repo);
      p = args.path === undefined ? undefined : worldPath(repoPath(args.path));
      if (p && !kind(p)) throw new Error("Git path must be .layer, .conf, .ent or _Layers");
      for (const ref of [args.from, args.to]) if (ref !== undefined && (/^-|[\x00-\x1f\x7f-\x9f]/.test(ref) || !ref.trim())) throw new Error(`Invalid Git revision: ${ref}`);
      const scope = readScope(roots);
      scope.check(repo);
      const dir = checkedGitDir(realpathSync.native(repo), scope);
      meta.repo = repo;
      const diskRepo = () => diskSource(repo, scope.check, "disk");
      if (!args.from) a = side(diskRepo(), meta);
      else {
        const run = gitRunner(resolveWorldDiffGit(scope.roots, repo), dir);
        meta.from = readSha(run(["rev-parse", "--verify", "-q", "--end-of-options", `${args.from}^{commit}`], args.from));
        if (args.to) meta.to = readSha(run(["rev-parse", "--verify", "-q", "--end-of-options", `${args.to}^{commit}`], args.to));
        if (args.mergeBase) meta.base = readSha(run(["merge-base", meta.from, meta.to!]));
        if ([args.from, args.to].some(r => r?.startsWith("origin/"))) meta.warnings.push("origin/ revisions are as of the last fetch");
        a = side(gitSource(run, meta.base ?? meta.from, "from"), meta);
        if (!summary) b = side(meta.to ? gitSource(run, meta.to, "to") : diskRepo(), meta);
        if (!p) p = changedWorld(a, b!, meta);
      }
    }
    const [left, right] = p ? worldsFor(a, b, [p, q], meta, disk) : [emptyWorld(), emptyWorld()];
    const report = summary ? summarizeWorld(left, meta) : compareWorlds(left, right, meta, args.matchRadius ?? 1, args.moveThreshold ?? 0.01);
    return { text: renderReport(report, format, args.limit ?? 200), isError: !report.complete };
  } catch (e) {
    return fail(e);
  }
}

export function registerWorldDiff(server: McpServer, config: Config): void {
  server.registerTool("world_diff", {
    description: "Compare saved world entities, layers and mission headers without changing files or Git state. Use mergeBase with repo/from/to for an entity-level follow-up to mission_git, or summary for one saved side. refs requires a reference index and is unavailable.",
    inputSchema: schema,
  }, async args => {
    const result = worldDiff(config, args);
    return { content: [{ type: "text" as const, text: result.text }], ...(result.isError ? { isError: true } : {}) };
  });
}
