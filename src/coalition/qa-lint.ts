import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Config } from "../config.js";
import { parseAll, type EnfusionNode } from "../formats/enfusion-text.js";
import { sharedSearchEngine } from "../index/shared.js";
import type { ClassInfo } from "../index/types.js";
import { gameGuidMap } from "../pak/rdb.js";
import { installedAddons, looseFiles, rdbOf, VANILLA_GUID, type Layer } from "../pak/stack.js";
import { PakVirtualFS } from "../pak/vfs.js";
import { classifyRefs, REF_EXT, scanRefs, type Ref } from "../release/refs.js";
import { declaredClasses, strip } from "../release/script-use.js";
import { lobbyNodes } from "../tools/mission-inspect.js";
import { LOBBY_GUID, resolveCoalitionReadRoots, type CoalitionRoots } from "../utils/coalition-paths.js";
import { stripGuid } from "../utils/prefab-ancestry.js";
import { attributeDefaults, settings } from "./mission-checks.js";
import { chainOf, components, loadMission, member, prop, SIDES, type MissionReader } from "./mission-model.js";
import { classifyPath } from "./mission-prefabs.js";
import { QA_GET_GAME_BODY, QA_PURE_CALLS, QA_RULES, type PureCall, type Rule } from "./qa-rules.js";

export interface QaArgs {
  head?: string;
  base?: string;
  world?: string;
  crfPath?: string;
  lobbyPath?: string;
  source?: "clone" | "workshop";
  prText?: string;
}

const ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REV = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/@^~-]+$/;
const RELEASE = ["refs/heads/release", "refs/remotes/*/release"];
const GIT_NULL = "/dev/null";
const GIT_READ_COMMANDS = new Set(["rev-parse", "merge-base", "rev-list", "log", "ls-tree", "cat-file", "diff-tree", "diff", "for-each-ref"]);
const text = (b: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(b);
type Runner = (file: string, argv: string[], options: Parameters<typeof execFileSync>[2]) => Buffer;

export interface QaReaders {
  roots?(config: Config, args: QaArgs): CoalitionRoots;
  hasGit(root: string): boolean;
  git: Runner;
  game(config: Config): {
    paths: string[];
    text(path: string): string | Buffer | undefined;
    prefetch?(paths: string[]): void;
    resources?(): ReadonlyMap<string, readonly string[]>;
    completeResourceIndex?: boolean;
  } | undefined;
  apiClass(config: Config, owner: string): ApiClass | undefined;
  dependencies(config: Config, ids: ReadonlySet<string>, excludedRoots: readonly string[],
    walk?: DependencyWalk): ReadonlyMap<string, readonly string[]>;
}

type DependencyMember = { id: string; parent: string; status: "searched" | "missing" | "descriptor unreadable" | "index unreadable"; skipped?: string[] };
type DependencyWalk = {
  parents: ReadonlyMap<string, string>; excludedIds: ReadonlySet<string>;
  members: DependencyMember[]; owners: Map<string, { id: string; path: string }[]>;
  packedOnly?: boolean;
};
export type QaDependencyAudit = { members: DependencyMember[]; ms?: number };

type ApiClass = Pick<ClassInfo, "name" | "parents"> & {
  [K in "methods" | "protectedMethods" | "staticMethods"]?: readonly (Pick<ClassInfo[K][number], "name" | "returnType">
    & Partial<Pick<ClassInfo[K][number], "signature" | "description">>
    & { params?: readonly { type: string }[] })[];
};

const apiMethods = (cls: ApiClass | undefined, name: string) =>
  [...(cls?.methods ?? []), ...(cls?.protectedMethods ?? []), ...(cls?.staticMethods ?? [])].filter((m) => m.name === name);
const outPositions = (entry: ReturnType<typeof apiMethods>[number]) =>
  (entry.params ?? []).flatMap((p, i) => /\b(?:out|inout)\b/.test(p.type) ? [i] : []);
export function pureCallMatches(row: PureCall, cls: ApiClass | undefined) {
  const entries = apiMethods(cls, row.name);
  const citedText = row.evidence.split(".html: ")[1];
  return cls?.name === row.owner && entries.length > 0 && entries.length === row.signatures.length
    && new Set(entries.map((m) => m.signature)).size === row.signatures.length
    && entries.every((m) => m.signature && row.signatures.includes(m.signature)
      && m.params && String(outPositions(m)) === String(row.writes.filter((p) => typeof p === "number"))
      && (!/\bvoid$/.test(m.returnType) || row.writes.length > 0)
      && (!citedText || m.description?.replace(/^Returnstrue\b/, "Returns true").includes(citedText))
      && (!row.writes.includes("receiver") || /\b(?:Inserts?|Sets?)\b/i.test(m.description ?? "")
        || (row.owner === "array" && row.name === "RemoveOrdered" && /\bRemoves\b/i.test(m.description ?? ""))));
}

export const readQaDependencies: QaReaders["dependencies"] = (config, ids, excludedRoots, walk) => {
  const paths = new Map<string, string[]>();
  const add = (id: string, guid: string, path: string) => {
    const names = paths.get(guid) ?? [];
    names.push(path);
    paths.set(guid, names);
    if (walk) {
      const owners = walk.owners.get(guid) ?? [];
      owners.push({ id, path });
      walk.owners.set(guid, owners);
    }
  };
  const parents = new Map(walk?.parents);
  let pending = new Set(ids);
  const seen = new Set([...ids, ...(walk?.excludedIds ?? [])]);
  while (pending.size) {
    const found = new Set<string>();
    const selected = installedAddons(config, { ids: pending, excludedRoots, found, packedOnly: walk?.packedOnly });
    const next = new Set<string>();
    for (const id of pending) {
      const addon = selected.get(id);
      const member: DependencyMember = { id, parent: parents.get(id) ?? "", status: "missing" };
      walk?.members.push(member);
      if (!addon || addon.warning) {
        if (addon || found.has(id)) member.status = "descriptor unreadable";
        continue;
      }
      if (walk && !walk.packedOnly) for (const dep of addon.deps) {
        if (!seen.has(dep)) {
          seen.add(dep);
          next.add(dep);
          parents.set(dep, id);
        }
      }
      member.status = "index unreadable";
      try {
        if (addon.source === "loose") {
          const skipped: string[] = [];
          const { files, metaGuids } = looseFiles(addon.dir, skipped);
          if (skipped.length) { member.skipped = skipped; continue; }
          for (const path of files) {
            const guid = metaGuids.get(key(path));
            if (guid) add(id, guid, path);
          }
        } else {
          const rdb = rdbOf(addon.dir);
          if (!rdb.size) continue;
          for (const { guid, path } of rdb.values()) add(id, guid, path);
        }
        member.status = "searched";
      } catch {}
    }
    pending = next;
  }
  return paths;
};

const GAME_TEXT_BYTES = 128 * 1024 * 1024;
const production: QaReaders = {
  roots: (cfg, a) => {
    if (a.crfPath && isAbsolute(a.crfPath) && !/^[\\/]{2}/.test(a.crfPath)
      && lstatSync(join(a.crfPath, ".git"), { throwIfNoEntry: false })?.isFile()) {
      throw new Error("Mission QA does not read linked CRF worktrees. Use the main CRF clone and pass head as the branch or SHA.");
    }
    return resolveCoalitionReadRoots(cfg, a.crfPath, a.lobbyPath, a.source);
  },
  hasGit: (root) => lstatSync(join(root, ".git"), { throwIfNoEntry: false })?.isDirectory() === true,
  git: (file, argv, options) => execFileSync(file, argv, options) as Buffer,
  game: (config) => {
    const vfs = PakVirtualFS.get(config.gamePath);
    if (!vfs) return undefined;
    const paths = vfs.allFilePaths();
    const cache = { bytes: 0, files: new Map<string, Buffer>() };
    let resources: Map<string, string[]> | undefined;
    return { paths, text: (p) => {
      const name = key(p);
      if (!vfs.exists(p)) return undefined;
      const kept = cache.files.get(name);
      if (kept) return kept;
      const blob = vfs.readFile(p);
      if (cache.bytes + blob.length <= GAME_TEXT_BYTES) {
        cache.files.set(name, blob);
        cache.bytes += blob.length;
      }
      return blob;
    }, prefetch: (wanted) => vfs.withOpenPaks((readOpen) => {
      for (const p of wanted) {
        const name = key(p);
        if (cache.files.has(name) || !vfs.exists(p)) continue;
        const blob = readOpen(p);
        if (cache.bytes + blob.length > GAME_TEXT_BYTES) return;
        cache.files.set(name, blob);
        cache.bytes += blob.length;
      }
    }), resources: () => {
      if (resources) return resources;
      const pakPaths = new Set(paths.map(key));
      resources = new Map();
      for (const entry of gameGuidMap(config.gamePath).values()) if (pakPaths.has(key(entry.path))) {
        const matches = resources.get(entry.guid) ?? [];
        matches.push(entry.path);
        resources.set(entry.guid, matches);
      }
      return resources;
    } };
  },
  apiClass: (config, owner) => config.dataDir ? sharedSearchEngine(config.dataDir).getClass(owner) : undefined,
  dependencies: readQaDependencies,
};

function gitReader(run: Runner) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: GIT_NULL, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1",
  });
  const invoke = (argv: string[], input?: string, root?: string) => {
    if (root ? !GIT_READ_COMMANDS.has(argv[0]) : argv.length !== 1 || argv[0] !== "--version") {
      throw new Error("Git command is not allowed for offline object reads.");
    }
    return run("git", [
      "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${GIT_NULL}`, "-c", "protocol.allow=never",
      ...(root ? ["-C", root] : []), ...argv,
    ], { env: root ? { ...env, GIT_CEILING_DIRECTORIES: dirname(root) } : env, input, timeout: 45_000, maxBuffer: 128 * 1024 * 1024,
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  };
  const open = (root: string) => (argv: string[], input?: string) => invoke(argv, input, root);
  return { open, checkVersion: () => {
    const version = /^git version (\d+)\.(\d+)/.exec(text(invoke(["--version"])));
    if (!version || +version[1] < 2 || (+version[1] === 2 && +version[2] < 44)) throw new Error("Git 2.44 or later is required for offline object reads.");
  } };
}

type Git = ReturnType<ReturnType<typeof gitReader>["open"]>;
function gitText(git: Git, ...argv: string[]) {
  return text(git(argv)).trim();
}

function oid(value: string) {
  if (!ID.test(value)) throw new Error("Git returned an invalid object ID.");
  return value;
}

function commit(git: Git, rev: string) {
  try { return oid(gitText(git, "rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`)); }
  catch { throw new Error(`Cannot resolve commit ${rev}.`); }
}

const fork = (git: Git, a: string, b: string) => oid(gitText(git, "merge-base", a, b));
const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-renames"];

function bases(git: Git, head: string, assertion?: string) {
  const refs = gitText(git, "for-each-ref", "--format=%(refname) %(objectname)", ...RELEASE)
    .split("\n").filter(Boolean).map((line) => {
      const [name, sha] = line.trim().split(" ");
      return { name, sha: oid(sha), point: "" };
    });
  const priority = (p: string) => p === "refs/remotes/origin/release" ? 0 : p === "refs/heads/release" ? 1 : 2;
  refs.sort((a, b) => priority(a.name) - priority(b.name) || a.name.localeCompare(b.name));
  const release = refs[0];
  if (!release) {
    if (!assertion) throw new Error("No local release ref: base is required.");
    return { base: fork(git, commit(git, assertion), head), refs, freshness: "base freshness unverified" };
  }
  for (const r of refs) r.point = fork(git, r.sha, head);
  for (const r of refs.slice(1)) {
    let older = r.point === release.point;
    if (!older) {
      try { older = fork(git, r.point, release.point) === r.point; } catch {}
    }
    if (!older) throw new Error(`Release refs disagree: ${release.name} forks at ${release.point}; ${r.name} forks at ${r.point}.`);
  }
  let base = release.point;
  if (base === head) {
    if (!gitText(git, "rev-list", "--first-parent", release.sha).split(/\r?\n/).includes(head)) {
      throw new Error(`Head is reachable from ${release.name} only through a merged side branch.`);
    }
    try { base = commit(git, `${head}^1`); }
    catch { throw new Error(`Cannot read the first parent of release commit ${head}.`); }
  }
  if (assertion && commit(git, assertion) !== base) throw new Error(`Expected base ${base} from ${release.name}; ${assertion} does not match.`);
  return { base, refs: refs.map((r) => ({ ...r, stale: r !== release })), freshness: "relative to local release refs" };
}

interface Snapshot extends Layer {
  pool: Map<string, Buffer>;
  paths: string[];
  skippedScripts: string[];
  hasBlob(path: string): boolean;
  prefetch(paths: string[]): void;
  text(path: string): string;
}

function snapshot(git: Git, sha: string, root: string, pool = new Map<string, Buffer>()): Snapshot {
  let rows: string[];
  try { rows = text(git(["ls-tree", "-r", "-l", "-z", "--full-tree", sha])).split("\0").filter(Boolean); }
  catch { throw new Error(`Cannot list commit tree ${sha}.`); }
  const entries = new Map<string, string>();
  const sizes = new Map<string, number>();
  const skippedScripts: string[] = [];
  for (const row of rows) {
    const m = /^(100[0-7]+) blob ([0-9a-f]+) +(\S+)\t([\s\S]+)$/.exec(row);
    if (m) {
      entries.set(m[4], oid(m[2]));
      if (/^\d+$/.test(m[3])) sizes.set(oid(m[2]), +m[3]);
    }
    else if (scripts(row.slice(row.indexOf("\t") + 1))) skippedScripts.push(row.slice(row.indexOf("\t") + 1));
  }
  const paths = [...entries.keys()];
  const folded = new Map(paths.map((p) => [p.toLowerCase(), p]));
  const blobs = new Map<string, Buffer | null>();
  const idOf = (p: string) => entries.get(folded.get(stripGuid(p).toLowerCase()) ?? "");
  function prefetch(files: string[]) {
    const ids = [...new Set(files.map(idOf).filter((id): id is string => !!id && !blobs.has(id)))].filter((id) => {
      const pooled = pool.get(id);
      if (pooled) blobs.set(id, pooled);
      return !pooled;
    });
    let batch: string[] = [], bytes = 0;
    const batches = [batch];
    for (const id of ids) {
      const size = sizes.get(id) ?? 0;
      if (batch.length && (batch.length >= 512 || bytes + size > 32 * 1024 * 1024)) {
        batches.push(batch = []);
        bytes = 0;
      }
      batch.push(id);
      bytes += size;
    }
    for (const batch of batches.filter((b) => b.length)) {
      const data = git(["cat-file", "--batch"], batch.join("\n") + "\n");
      let at = 0;
      for (const id of batch) {
        const end = data.indexOf(10, at);
        if (end < 0) throw new Error("Git returned a truncated blob header.");
        const header = data.toString("ascii", at, end).split(" ");
        at = end + 1;
        if (header[0] === id && header[1] === "missing") { blobs.set(id, null); continue; }
        const length = Number(header[2]);
        if (header[0] !== id || header[1] !== "blob" || !Number.isSafeInteger(length) || length < 0 || data[at + length] !== 10) {
          throw new Error("Git returned an invalid blob batch.");
        }
        blobs.set(id, data.subarray(at, at + length));
        pool.set(id, blobs.get(id)!);
        at += length + 1;
      }
    }
  }
  const list = (dir: string) => {
    const prefix = dir ? dir.toLowerCase().replace(/\/+$/, "") + "/" : "";
    return paths.filter((p) => p.toLowerCase().startsWith(prefix));
  };
  const textual = (p: string) => /\.(conf|layer|et|ent|meta|c|layout|gproj)$/i.test(p);
  let textsRead = false;
  const read = (path: string) => {
    const id = idOf(path);
    if (!id) return null;
    if (!blobs.has(id)) {
      const real = folded.get(stripGuid(path).toLowerCase())!;
      if (textual(real) && !textsRead) {
        textsRead = true;
        const texts = paths.filter(textual);
        if (texts.reduce((n, p) => n + (sizes.get(idOf(p)!) ?? Infinity), 0) <= 64 * 1024 * 1024) prefetch(texts);
      }
      prefetch([real]);
    }
    return blobs.get(id) ?? null;
  };
  const readText = (p: string) => {
    const blob = read(p);
    if (!blob) throw new Error(`Unreadable blob ${p}.`);
    try { return text(blob); } catch { throw new Error(`Invalid UTF-8 in ${p}.`); }
  };
  return {
    pool, root, kind: "loose", index: 0, id: sha, guid: "", title: basename(root), paths, skippedScripts, list, read, prefetch, text: readText,
    hasBlob: (p) => !!idOf(p),
    spelling: (p) => idOf(p) ? folded.get(stripGuid(p).toLowerCase()) : undefined,
    exists: (p) => !!idOf(p) || list(p).length > 0,
    guidOf: (p) => /Name\s+"\{([0-9a-f]{16})\}/i.exec(read(p + ".meta")?.toString() ?? "")?.[1]?.toUpperCase(),
  };
}

function changes(git: Git, base: string, head: string) {
  const parts = text(git(["diff-tree", "-r", "-z", ...diffFlags, "--name-status", base, head])).split("\0");
  const files = new Map<string, string>();
  for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) files.set(parts[i + 1], parts[i]);
  return files;
}

function changedLines(git: Git, base: string, head: string, file: string) {
  const add = new Set<number>(), del = new Set<number>();
  const patch = gitText(git, "diff", ...diffFlags, "--no-color", "--no-indent-heuristic", "--text", "-U0", base, head, "--", file);
  for (const m of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    for (let i = 0; i < +(m[2] ?? 1); i++) del.add(+m[1] + i);
    for (let i = 0; i < +(m[4] ?? 1); i++) add.add(+m[3] + i);
  }
  return { add, del };
}

interface Header {
  clone: string; head: string; base: string; headDate: string; baseDate: string; world?: string;
  refs: ReturnType<typeof bases>["refs"]; freshness: string; lobby: string;
}
type Site = { file: string; line: number; rev: "head" | "base" };
type Finding = { rule: Rule; level: "FAIL" | "WARN" | "INFO"; file: string; count: number; text: string;
  line?: number; rev: Site["rev"]; path?: Site[]; context?: Site[]; summary?: true; comparison?: string };
type Coverage = { state: "checked" | "not applicable" | "not run (optional input absent)" | "incomplete"; reasons: string[] };
const lineOf = (s: string, at: number) => 1 + (s.slice(0, at).match(/\n/g)?.length ?? 0);
const scripts = (p: string) => /\.c$/i.test(p);
const key = (s: string) => s.replace(/\\/g, "/").toLowerCase();

interface Method { name: string; owner: string; file: string; line: number; bodyStart: number; body: string; params: string; returns?: string; static: boolean }
interface CallTarget { method?: Method; returns?: string; apiOwner?: string; scriptOwner?: string; globalBody?: string; vanillaGlobal?: boolean; static?: boolean }
const typeToken = String.raw`\w+(?:[ \t]*<(?:[\w \t,]|<[\w \t,]+>)+>)?`;
const typeExpr = (type: string | undefined) => type?.trim().match(new RegExp(`${typeToken}$`))?.[0]?.trim();
const typeName = (type: string | undefined) => {
  const name = typeExpr(type)?.split("<")[0].trim();
  return name === "typename" ? "TypeName" : name;
};
interface Class { name: string; parent?: string; file: string; line: number; modded: boolean; methods: Method[]; fields: string }

function endBrace(source: string, start: number) {
  let depth = 1, end = start + 1;
  while (depth && end < source.length) {
    if (source[end] === "{") depth++;
    if (source[end] === "}") depth--;
    end++;
  }
  return end - 1;
}

function classes(file: string, source: string): Class[] {
  return [...source.matchAll(/\b(?:(modded)\s+)?class\s+(\w+)(?:\s*:\s*(\w+))?\s*\{/g)].map((m) => {
    const start = m.index + m[0].length - 1;
    const body = source.slice(start + 1, endBrace(source, start));
    const methods: Method[] = [];
    let methodEnd = -1;
    const fields: string[] = [];
    const declarations = new RegExp(String.raw`(?:^|(?<=[;}\n]))\s*((?:${typeToken}[ \t]+)*)(\w+)\s*\(([^;{}]*)\)\s*\{`, "g");
    for (const hit of body.matchAll(declarations)) {
      const at = hit.index + hit[0].lastIndexOf("{");
      if (hit.index <= methodEnd) continue;
      const close = endBrace(body, at);
      fields.push(body.slice(methodEnd + 1, hit.index));
      methods.push({ name: hit[2], owner: m[2], file, line: lineOf(source, start + 1 + at), bodyStart: start + at + 2,
        body: body.slice(at + 1, close), params: hit[3], returns: typeExpr(hit[1]), static: /\bstatic\b/.test(hit[1]) });
      methodEnd = close;
    }
    fields.push(body.slice(methodEnd + 1));
    return { name: m[2], parent: m[3], modded: !!m[1], file, line: lineOf(source, m.index), methods, fields: fields.join("\n") };
  });
}

type Parsed = { source: string; classes: Class[]; globals: Globals; aliases: Aliases; names: Set<string> };
const PARSE_CACHE_CHARS = 96_000_000;
const parseCache = new Map<string, Parsed>();
let parsedChars = 0;
export function parseScript(path: string, src: string): Parsed {
  const file = Buffer.from(path, "utf8").toString("utf8");
  const key = `${file}\0${createHash("sha1").update(src).digest("hex")}`;
  const hit = parseCache.get(key);
  if (hit) {
    parseCache.delete(key);
    parseCache.set(key, hit);
    return hit;
  }
  const source = strip(src);
  const globals: Globals = new Map(), aliases: Aliases = new Map();
  globalDeclarations(source, globals, file);
  typedefs(source, aliases);
  const parsed = { source, classes: classes(file, source), globals, aliases, names: declaredClasses(src) };
  if (source.length > PARSE_CACHE_CHARS) return parsed;
  parseCache.set(key, parsed);
  parsedChars += source.length + 1024;
  for (const [k, v] of parseCache) {
    if (parsedChars <= PARSE_CACHE_CHARS) break;
    parseCache.delete(k);
    parsedChars -= v.source.length + 1024;
  }
  return parsed;
}
function mergeGlobals(from: Globals, out: Globals, withFile: boolean) {
  for (const [name, list] of from) out.set(name, [...out.get(name) ?? [], ...list.map((g) => withFile ? g : { ...g, file: undefined })]);
}

interface LintInput {
  config: Config; header: Header; files: Map<string, string>; before: Snapshot; after: Snapshot; lobby?: Snapshot;
  lobbyRoot: string; args: QaArgs; git: Git; readers: QaReaders;
  inventory?: QaInventory;
  dependencyAudit?: QaDependencyAudit;
}

export type QaInventory = {
  timer: Site;
  target: string;
  calls: {
    where: Site; from: string; call: string; owner?: string; unresolved?: boolean; globalBody?: string; source?: "API" | "script" | "log";
    overloads?: { signature?: string; description?: string; explicitOut: number[] }[];
    evidence?: string;
  }[];
  dispatchGaps?: string[];
  ms?: number;
  verdict?: { state: "WARN" | "not reported" | "incomplete"; reasons: string[]; basis?: "effect" | "no logging" | "not a queue timer" };
}[];

type Globals = Map<string, { returns?: string; body?: string; file?: string }[]>;
function globalDeclarations(source: string, out: Globals, file?: string) {
  let depth = 0;
  const tokens = new RegExp(String.raw`[{}]|(?:^|(?<=[;}\n]))[ \t]*((?:${typeToken}[ \t]+)+)(\w+)[ \t]*\([^;{}]*\)[ \t\r\n]*(?=[{;])`, "gm");
  for (const m of source.matchAll(tokens)) {
    if (m[0] === "{") depth++;
    else if (m[0] === "}") depth--;
    else if (depth === 0 && !/^(?:return|new|delete|thread)\b/.test(m[1].trimStart())) {
      const start = m.index + m[0].length;
      const list = out.get(m[2]) ?? [];
      list.push({ file, returns: typeExpr(m[1]), body: source[start] === "{" ? source.slice(start + 1, endBrace(source, start)) : undefined });
      out.set(m[2], list);
    }
  }
}

type Aliases = Map<string, Set<string>>;
function typedefs(source: string, aliases: Aliases) {
  for (const m of source.matchAll(/^\s*typedef\s+([^;{}\r\n]+)\s+(\w+)\s*;/gm)) {
    const type = typeExpr(m[1]);
    if (!type) continue;
    const targets = aliases.get(m[2]) ?? new Set();
    targets.add(type.replace(/\s+/g, ""));
    aliases.set(m[2], targets);
  }
}

function splitArgs(source: string, generics = false) {
  const parts: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if ("([{".includes(char) || (generics && char === "<")) depth++;
    else if (")]}".includes(char) || (generics && char === ">")) {
      if (!depth) return [...parts, source.slice(start, i).trim()];
      depth--;
    } else if (!depth && char === ",") {
      parts.push(source.slice(start, i).trim());
      start = i + 1;
    }
  }
  return [...parts, source.slice(start).trim()];
}

function lintRules({ config, header, files, before, after, lobby, lobbyRoot, args, git, readers, inventory, dependencyAudit }: LintInput) {
  const coverage: Record<string, Coverage> = Object.fromEntries(Object.keys(QA_RULES).map((r) => [r, { state: "not applicable", reasons: [] }]));
  coverage["Q5 briefing"] = { state: "not applicable", reasons: [] };
  coverage["Q5 PR"] = { state: args.prText === undefined ? "not run (optional input absent)" : "not applicable", reasons: [] };
  coverage.base = header.freshness === "base freshness unverified"
    ? { state: "incomplete", reasons: [header.freshness] }
    : { state: "checked", reasons: [header.freshness] };
  const findings: Finding[] = [];
  const checked = (...rules: string[]) => {
    for (const rule of rules) if (coverage[rule].state === "not applicable") coverage[rule].state = "checked";
  };
  const incomplete = (rules: readonly string[], reason: string) => {
    for (const rule of rules) {
      const c = coverage[rule];
      c.state = "incomplete";
      if (!c.reasons.includes(reason)) c.reasons.push(reason);
    }
  };
  const site = (file: string, line: number, rev: Site["rev"] = "head"): Site => ({ file, line, rev });
  const emit = (rule: Rule, where: Site, detail: string, extra: Partial<Finding> = {}) =>
    findings.push({ rule, level: QA_RULES[rule].level, ...where, count: 1, text: detail, ...extra });
  const summary = (rule: Rule, file: string, count: number, detail: string, extra: Partial<Finding> = {}) =>
    findings.push({ rule, level: "INFO", file, rev: "head", count, text: detail, summary: true, ...extra });
  const safeText = (tree: Snapshot, path: string, rules: readonly string[]) => {
    try { return tree.text(path); }
    catch (e) { incomplete(rules, (e as Error).message); return undefined; }
  };
  const patches = new Map<string, ReturnType<typeof changedLines>>();
  const patch = (file: string) => {
    if (!patches.has(file)) patches.set(file, changedLines(git, header.base, header.head, file));
    return patches.get(file)!;
  };
  const changed = ({ file, line }: Site) => files.get(file) === "A" || (files.has(file) && files.get(file) !== "D" && patch(file).add.has(line));
  const report = (rule: Rule, where: Site, detail: string, extra?: Partial<Finding>) => {
    if (changed(where)) emit(rule, where, detail, extra);
  };
  const scriptRules = ["Q1", "Q2a", "Q2b", "Q2c", "Q3a", "Q3b", "Q3c", "Q4", "Q7"];
  const missionScripts = [...files].filter(([p, status]) => status !== "D" && scripts(p)).map(([p]) => p);
  let game: ReturnType<QaReaders["game"]>;
  let gameOpened = false;
  const getGame = () => {
    if (!gameOpened) {
      gameOpened = true;
      try { game = readers.game(config); } catch {}
    }
    return game;
  };
  if (!lobby) incomplete(["Q4", "Q6", "Q9"], "Lobby is not a trusted clone.");
  const changedLayers = [...files].filter(([p, status]) => status !== "D" && /\.layer$/i.test(p)).map(([p]) => p);
  let isDeleter = (name: string) => /Deleter/i.test(name);
  const loadClasses = new Set<string>();
  for (const p of changedLayers) {
    const contents = safeText(after, p, ["Q7"]);
    for (const m of contents?.matchAll(/^\s*(?:\$grp\s+)?(\w+)\s*(?:\w+\s*)?(?::\s*"[^"]+"\s*)?\{/gm) ?? []) loadClasses.add(m[1]);
  }
  if (missionScripts.length || loadClasses.size) {
    if (missionScripts.length) checked(...scriptRules);
    after.prefetch(missionScripts);
    const originals = new Map<string, string>();
    const rawClasses: Class[] = [];
    const stripped = new Map<string, string>();
    for (const file of missionScripts) {
      const src = safeText(after, file, scriptRules);
      if (src === undefined) continue;
      originals.set(file, src);
      const s = strip(src);
      stripped.set(file, s);
      rawClasses.push(...classes(file, s));
    }
    if (loadClasses.size) {
      const known = after.paths.filter((p) => scripts(p) && !files.has(p) && loadClasses.has(basename(p, ".c")));
      after.prefetch(known);
      for (const file of known) {
        const s = safeText(after, file, ["Q7"]);
        if (s !== undefined) rawClasses.push(...classes(file, strip(s)));
      }
    }
    const subclass = new Map<string, Set<string>>();
    const pinnedMods = new Map<string, Class[]>();
    const dispatchUnreadable = new Set<string>();
    const recordClass = (c: Class, pinned: boolean) => {
      if (c.parent && c.parent !== c.name) {
        const children = subclass.get(c.parent) ?? new Set<string>();
        children.add(c.name);
        subclass.set(c.parent, children);
      }
      if (pinned && c.modded) {
        const mods = pinnedMods.get(c.name) ?? [];
        mods.push(c);
        pinnedMods.set(c.name, mods);
      }
    };
    const indexClasses = (tree: Snapshot | undefined, label: string) => {
      const out = new Map<string, Class>();
      const globals: Globals = new Map();
      const unreadable: string[] = [];
      const paths = tree?.paths.filter(scripts) ?? [];
      if (tree !== before && !paths.length) dispatchUnreadable.add(`${label} scripts unavailable`);
      for (const file of tree?.skippedScripts ?? []) dispatchUnreadable.add(`${label}: ${file}`);
      tree?.prefetch(paths);
      for (const file of paths) {
        const blob = tree!.read(file);
        if (!blob) { unreadable.push(file); continue; }
        try { text(blob); } catch { dispatchUnreadable.add(`${label}: ${file}`); }
        const parsed = parseScript(file, blob.toString("utf8"));
        if (tree !== before || !files.has(file)) mergeGlobals(parsed.globals, globals, false);
        for (const c of parsed.classes) {
          recordClass(c, true);
          if (!c.modded && !out.has(c.name)) out.set(c.name, c);
        }
      }
      return { out, globals, unreadable };
    };
    let framework: ReturnType<typeof indexClasses> | undefined;
    let lobbyClasses: ReturnType<typeof indexClasses> | undefined;
    const crfIndex = () => framework ??= indexClasses(before, "pinned CRF");
    const lobbyIndex = () => lobbyClasses ??= indexClasses(lobby, "pinned Lobby");
    const vanilla = new Map<string, Class>();
    const vanillaGlobals: Globals = new Map();
    const vanillaAliases: Aliases = new Map();
    const unreadableVanilla: string[] = [];
    let vanillaNames: Set<string> | undefined;
    const vanillaClasses = () => {
      if (vanillaNames) return vanillaNames;
      const first = getGame();
      if (!first) return undefined;
      vanillaNames = new Set<string>();
      const paths = first.paths.filter(scripts);
      if (!paths.length) dispatchUnreadable.add("vanilla scripts unavailable");
      try { first.prefetch?.(paths); } catch {}
      for (const file of paths) {
        try {
          const s = first.text(file);
          if (s === undefined) throw new Error("script is missing");
          const src = typeof s === "string" ? s : s.toString("utf8");
          const { source, names, globals, aliases, classes: found } = parseScript(file, src);
          if (source.includes("\ufffd")) dispatchUnreadable.add(`vanilla: ${file}`);
          mergeGlobals(globals, vanillaGlobals, true);
          for (const [name, targets] of aliases) vanillaAliases.set(name, new Set([...vanillaAliases.get(name) ?? [], ...targets]));
          for (const name of names) vanillaNames.add(name);
          for (const c of found) {
            recordClass(c, true);
            if (names.size && !c.modded && !vanilla.has(c.name)) vanilla.set(c.name, c);
          }
        } catch { unreadableVanilla.push(file); }
      }
      return vanillaNames;
    };
    const memberClass = (name: string) => {
      const mission = rawClasses.find((c) => !c.modded && c.name === name);
      if (mission) return mission;
      const crf = crfIndex().out.get(name);
      if (crf && !files.has(crf.file)) return crf;
      return lobbyIndex().out.get(name) ?? (vanillaClasses(), vanilla.get(name));
    };
    const classGaps = () => [...crfIndex().unreadable, ...lobbyIndex().unreadable, ...unreadableVanilla];
    let dispatchGaps: string[] | undefined;
    const dispatchSources = () => {
      if (dispatchGaps) return dispatchGaps;
      if (!vanillaClasses()) dispatchUnreadable.add("vanilla game reader unavailable");
      for (const file of missionScripts) if (!stripped.has(file)) dispatchUnreadable.add(`head: ${file}`);
      for (const file of after.skippedScripts) dispatchUnreadable.add(`head: ${file}`);
      for (const c of rawClasses) recordClass(c, false);
      return dispatchGaps = [...classGaps(), ...dispatchUnreadable];
    };
    const parentOf = (c: Class) => c.parent ?? (c.modded ? c.name : undefined);
    const isVanillaDeleter = (name: string, c = rawClasses.find((entry) => entry.name === name)) => {
      const seen = new Set<Class>();
      while (name !== "SCR_PrefabDeleterEntity" && c && !seen.has(c)) {
        seen.add(c);
        name = parentOf(c) ?? "";
        c = name && name !== "SCR_PrefabDeleterEntity" ? memberClass(name) : undefined;
      }
      return name === "SCR_PrefabDeleterEntity";
    };
    isDeleter = (name) => /Deleter/i.test(name) || isVanillaDeleter(name);
    const methodList = rawClasses.flatMap((c) => c.methods);
    const missionMethods = new Set(methodList);
    const ownerOf = (file: string, line: number) => rawClasses.filter((c) => c.file === file && c.line <= line).at(-1);
    function logCall(name: string, owner: Class | undefined, where: Site, rule: "Q1" | "Q2c" | "Q3c" | "Q7" | null = "Q1"): boolean | undefined {
      const visited = new Set<Class>();
      for (let cur = owner; cur && !visited.has(cur);) {
        visited.add(cur);
        if (cur.methods.some((m) => m.name === name)) return false;
        const parent = parentOf(cur);
        cur = parent ? memberClass(parent) : undefined;
        if (parent && !cur) {
          if (rule) {
            const gaps = classGaps();
            incomplete([rule], `${where.file}:${where.line}: cannot resolve parent class ${parent}${gaps.length ? `; unreadable scripts: ${gaps.join(", ")}` : ""}.`);
          }
          return undefined;
        }
      }
      return true;
    }
    const timers: { where: Site; target: string; qualifier?: string; offset: number }[] = [];
    const q1 = new Map<string, number>();
    const constants = new Map<string, Set<number>>();
    for (const s of stripped.values()) for (const m of s.matchAll(/\bconst\s+\w+\s+(\w+)\s*=\s*(\d+)\s*;/g)) {
      if (!constants.has(m[1])) constants.set(m[1], new Set());
      constants.get(m[1])!.add(+m[2]);
    }
    for (const [file, s] of stripped) {
      for (const m of s.matchAll(/(?<![\w.])(?:Print|PrintFormat)\s*\(/g)) {
        const at = site(file, lineOf(s, m.index));
        const name = m[0].trim().split(/\s|\(/)[0];
        if (!changed(at) || /(?:\.|::)\s*$/.test(s.slice(0, m.index)) || /^\w+\s*\([^;{}]*\)\s*\{/.test(s.slice(m.index))) continue;
        if (logCall(name, ownerOf(file, at.line), at)) {
          emit("Q1", at, `${name} call.`);
          q1.set(file, (q1.get(file) ?? 0) + 1);
        }
      }
      for (const m of s.matchAll(/\boverride(?:[ \t]+\w+)+[ \t]+(EOn\w+)\s*\(|\bSetEventMask\s*\(([^;]*)/g)) {
        const kind = m[1] ?? [...m[2].matchAll(/\bEntityEvent\.(\w+)/g)].map((hit) => hit[1]).find((name) => QA_RULES.Q2a.masks.some((n) => n === name));
        if (kind && (m[2] || QA_RULES.Q2a.names.some((n) => n === kind))) report("Q2a", site(file, lineOf(s, m.index)), `Per-frame ${kind}.`);
      }
      for (const m of s.matchAll(/\bCallLater\s*\(\s*([\w.]+)\s*,\s*([^,\r\n]+?)\s*,\s*true\b/g)) {
        const where = site(file, lineOf(s, m.index));
        const expr = m[2];
        const values = constants.get(expr.split(".").at(-1) ?? "");
        const delay = /^\d+$/.test(expr) ? +expr : values?.size === 1 ? [...values][0] : undefined;
        const [target, qualifier] = m[1].split(".").reverse();
        timers.push({ where, target, qualifier, offset: m.index });
        if (!changed(where)) continue;
        if (delay === undefined) incomplete(["Q2b"], `${file}:${where.line}: unresolved delay ${expr}.`);
        else if (delay < QA_RULES.Q2b.threshold) emit("Q2b", where, `${target} repeats every ${delay} ms (${expr}).`);
        else summary("Q2b", file, 1, `${target} repeats every ${delay} ms (${expr}), line ${where.line}.`);
      }
      for (const m of s.matchAll(/\bSystem\.(IsCLIParam|GetCLIParam)\s*\(|\b(\w*(?:SelfCheck|Probe)\w*(?:(?:\.|::)\w+)?)\s*\(|\bclass\s+(\w*(?:SelfCheck|Probe)\w*)/g)) {
        report(m[1] ? "Q3a" : "Q3b", site(file, lineOf(s, m.index)), `${m[1] ?? m[2] ?? m[3]}.`);
      }
    }
    for (const [file, count] of q1) summary("Q1", file, count, `${count} global log calls in this file.`);
    if (q1.size) summary("Q1", "", [...q1.values()].reduce((n, count) => n + count, 0), `Global log calls across ${q1.size} files.`);
    for (const c of rawClasses.filter((c) => c.modded)) {
      const where = site(c.file, c.line);
      const original = originals.get(c.file);
      if (original === undefined) continue;
      const reason = QA_RULES.Q4.reason.exec(original.split(/\r?\n/)[c.line - 2] ?? "")?.[1];
      let removed: Site | undefined;
      if (!reason && files.get(c.file) === "M" && before.exists(c.file)) {
        const previous = safeText(before, c.file, ["Q4"]);
        if (previous) {
          const old = classes(c.file, strip(previous)).find((x) => x.modded && x.name === c.name);
          if (old && patch(c.file).del.has(old.line - 1) && QA_RULES.Q4.reason.test(previous.split(/\r?\n/)[old.line - 2] ?? "")) removed = site(c.file, old.line - 1, "base");
        }
      }
      if (!removed && !changed(where)) continue;
      const owner = crfIndex().out.has(c.name) ? "CRF"
        : lobbyIndex().out.has(c.name) ? "Lobby"
        : rawClasses.some((x) => !x.modded && x.name === c.name) ? "mission"
        : vanillaClasses()?.has(c.name) ? "base game" : undefined;
      if (owner === "mission") continue;
      if ((!owner && (!lobby || !vanillaNames || classGaps().length))
        || (owner === "base game" && (!lobby || crfIndex().unreadable.length || lobbyIndex().unreadable.length))) {
        const gaps = classGaps();
        incomplete(["Q4"], `${c.file}:${c.line}: cannot verify owner of ${c.name}${gaps.length ? `; unreadable scripts: ${gaps.join(", ")}` : ""}.`);
      } else if (!owner) emit("Q4", where, `${c.name}: owner unknown.`, { level: QA_RULES.Q4.unknown });
      else emit("Q4", where, `${c.name} (${owner}): ${reason ?? "missing Why modded reason"}.`,
        { level: reason ? QA_RULES.Q4.explained : QA_RULES.Q4.level, context: removed ? [removed] : undefined });
    }

    const segment = String.raw`\w+(?:\s*\[[^\[\]\r\n]+\])*`;
    const callPattern = new RegExp(String.raw`(?:(\bnew)\s+|(\b${segment}(?:\s*\.\s*${segment})*)\s*(?:\.|::)\s*|([.:])\s*)?\b(\w+)\s*\(`, "g");
    const calls = (fn: Method) => [...fn.body.matchAll(callPattern)]
      .flatMap((m) => /^(if|else|while|for|foreach|switch|return|sizeof|not)$/.test(m[4]) ? [] : [{
        index: m.index, end: m.index + m[0].length, nameAt: m.index + m[0].lastIndexOf(m[4]),
        receiver: m[2]?.replace(/\s+/g, "") ?? m[3], name: m[4], construct: !!m[1],
      }]);
    type Call = ReturnType<typeof calls>[number];
    const callName = (m: Call, name = m.name) => m.receiver && m.receiver !== "." ? `${m.receiver}.${name}` : name;
    const unresolvedCall = (fn: Method, m: ReturnType<typeof calls>[number], name = m.name) =>
      `unresolved call ${callName(m, name)} in ${fn.name}`;
    const apiClass = (owner: string) => {
      const cls = readers.apiClass(config, owner);
      return cls?.name === owner ? cls : undefined;
    };
    const asTarget = (m: Method): CallTarget => ({
      returns: m.returns, method: missionMethods.has(m) ? m : undefined, scriptOwner: m.owner, static: m.static || m.name === m.owner,
    });
    const overrides = new Map<string, Class[]>();
    for (const c of rawClasses.filter((c) => c.modded)) overrides.set(c.name, [...(overrides.get(c.name) ?? []), c]);
    const declaredTypes = (source: string, name: string) => {
      const decl = new RegExp(String.raw`\b(${typeToken})[ \t]+${name}\s*(?=[=;,)]|:(?!:)|$)`, "g");
      return [...source.matchAll(decl)].map((m) => typeExpr(m[1]))
        .filter((type): type is string => !!type && !/^(return|new|delete|case|else|throw)$/.test(type));
    };
    const fieldType = (name: string, owner: string, current?: Class): string | null | undefined => {
      const seen = new Set<string>();
      while (owner && !seen.has(owner)) {
        seen.add(owner);
        const script = memberClass(owner);
        const field = new Set([current, ...(overrides.get(owner) ?? []), script]
          .flatMap((c) => c ? declaredTypes(c.fields, name) : []));
        if (field.size) return field.size === 1 ? [...field][0] : null;
        const api = apiClass(owner);
        owner = current?.parent ?? script?.parent ?? (api?.parents.length === 1 ? api.parents[0] : "");
        current = undefined;
      }
      return undefined;
    };
    const scopeAmbiguous = (fn: Method, qualifier?: string) => {
      const root = qualifier?.match(/^\w+/)?.[0];
      if (!root || root === "super" || root === "this") return false;
      const count = declaredTypes(fn.body, root).length + declaredTypes(fn.params, root).length;
      return count > 1 || (count === 1 && fieldType(root, fn.owner, ownerOf(fn.file, fn.line)) !== undefined)
        || new RegExp(String.raw`\bforeach\s*\([^)]*\b${root}\s*(?=[,:])`).test(fn.body);
    };
    let aliases: Aliases | undefined;
    let headGlobals: Globals | undefined;
    const headDeclarations = () => {
      if (aliases && headGlobals) return { aliases, headGlobals };
      aliases = new Map();
      headGlobals = new Map();
      for (const tree of [after, lobby]) {
        if (!tree) continue;
        const paths = tree.paths.filter(scripts);
        tree.prefetch(paths);
        for (const path of paths) {
          const blob = tree.read(path);
          if (!blob) continue;
          const source = tree === after ? stripped.get(path) ?? strip(blob.toString("utf8")) : strip(blob.toString("utf8"));
          typedefs(source, aliases);
          if (tree === after) globalDeclarations(source, headGlobals);
        }
      }
      vanillaClasses();
      for (const [name, targets] of vanillaAliases) aliases.set(name, new Set([...(aliases.get(name) ?? []), ...targets]));
      return { aliases, headGlobals };
    };
    const expand = (type: string, seen = new Set<string>()): string | undefined => {
      const name = typeName(type);
      if (!name) return undefined;
      const candidates = headDeclarations().aliases.get(name);
      if (!candidates || memberClass(name) || apiClass(name)) return type;
      if (seen.has(name) || candidates.size !== 1) return undefined;
      seen.add(name);
      return expand([...candidates][0], seen);
    };
    const peel = (type: string, count: number) => {
      let element = expand(type);
      for (let i = 0; element && i < count; i++) {
        const m = /^(array|map)\s*<(.+)>$/.exec(element);
        if (!m) return undefined;
        const args = splitArgs(m[2], true);
        const next = typeExpr(args[m[1] === "array" ? 0 : 1]);
        if (!next) return undefined;
        element = expand(next);
      }
      return element;
    };
    const resolve = (fn: Method, name: string, qualifier?: string, index = fn.body.length, typed?: string, useHeadGlobals = true): CallTarget | undefined => {
      if ((qualifier === "." || qualifier === ":") && !typed) return undefined;
      let cls = ownerOf(fn.file, fn.line);
      let owner = fn.owner;
      const skipOverride = qualifier === "super" && cls?.modded ? owner : undefined;
      if (qualifier === "super") {
        owner = cls && parentOf(cls) || "";
        cls = undefined;
      }
      else if (typed || (qualifier && qualifier !== "this")) {
        if (typed) owner = typeName(expand(typed)) ?? "";
        else {
          const [first, ...fields] = qualifier!.match(new RegExp(segment, "g")) ?? [];
          if (!first) return undefined;
          const root = first.split("[")[0];
          const indexCount = (segment: string) => segment.match(/\[/g)?.length ?? 0;
          if (root !== "this") {
            const local = new Set([...declaredTypes(fn.params, root), ...declaredTypes(fn.body.slice(0, index), root)]);
            if (local.size > 1) return undefined;
            const fromField = local.size ? undefined : fieldType(root, owner, cls);
            if (fromField === null) return undefined;
            const type = [...local][0] ?? fromField ?? (indexCount(first) ? "" : root);
            owner = typeName(peel(type, indexCount(first))) ?? "";
          }
          for (const field of fields) {
            const type = fieldType(field.split("[")[0], owner);
            if (!type) return undefined;
            owner = typeName(peel(type, indexCount(field))) ?? "";
          }
        }
        cls = undefined;
      }
      const seen = new Set<string>();
      let knownClass = false;
      const uniqueReturn = (types: Set<string | undefined>) => types.size === 1 ? [...types][0] : undefined;
      const search = (type: string, current?: Class): CallTarget | null | undefined => {
        if (!type || seen.has(type)) return undefined;
        seen.add(type);
        const script = current && !current.modded ? current : memberClass(type);
        const api = apiClass(type);
        const modded = skipOverride === type ? [] : overrides.get(type) ?? [];
        knownClass ||= !!(script || api || modded.length);
        const modMethods = modded.flatMap((c) => c.methods.filter((m) => m.name === name));
        const methods = modMethods.length ? modMethods : script?.methods.filter((m) => m.name === name) ?? [];
        if (methods.length) {
          if (methods.length === 1) return asTarget(methods[0]);
          return methods.some((m) => missionMethods.has(m)) ? null
            : { scriptOwner: type, static: methods.every((m) => m.static), returns: uniqueReturn(new Set(methods.map((m) => m.returns))) };
        }
        const entries = apiMethods(api, name);
        if (entries.length) return { apiOwner: type, static: entries.every((entry) => api?.staticMethods?.includes(entry)),
          returns: type === "Class" && name === "Cast" ? owner : uniqueReturn(new Set(entries.map((m) => typeExpr(m.returnType)))) };
        for (const p of new Set([script?.parent ?? "", current?.parent ?? "", ...(api?.parents ?? [])])) {
          const target = search(p);
          if (target !== undefined) return target;
        }
        return undefined;
      };
      const result = search(owner, cls);
      if (result !== undefined) return result ?? undefined;
      if (knownClass && !seen.has("Class")) {
        const target = search("Class");
        if (target !== undefined) return target ?? undefined;
      }
      if (!qualifier) {
        if (!useHeadGlobals) {
          const global = crfIndex().globals.get(name) ?? lobbyIndex().globals.get(name) ?? (vanillaClasses(), vanillaGlobals.get(name));
          if (global) return { returns: uniqueReturn(new Set(global.map((entry) => typeName(entry.returns)))) };
          return undefined;
        }
        const custom = headDeclarations().headGlobals.get(name) ?? lobbyIndex().globals.get(name);
        const global = custom ?? vanillaGlobals.get(name);
        if (global) return { scriptOwner: "global", returns: uniqueReturn(new Set(global.map((entry) => entry.returns))),
          globalBody: global.length === 1 ? global[0].body : undefined, vanillaGlobal: !custom && global.length === 1
            && key(global[0].file ?? "") === "scripts/game/game.c" && global[0].returns === "ArmaReforgerScripted" };
      }
      return undefined;
    };
    const targets = new Map<Method, Map<number, CallTarget | undefined>>();
    const baseGlobalTargets = new Map<Method, Map<number, CallTarget | undefined>>();
    const resolveCall = (fn: Method, call: Call, useHeadGlobals = true) => {
      const cache = useHeadGlobals ? targets : baseGlobalTargets;
      if (!cache.has(fn)) {
        const resolved = new Map<number, CallTarget | undefined>();
        const open = new Map(calls(fn).map((m) => [m.end - 1, m]));
        const parentheses: number[] = [];
        const closed = new Map<number, CallTarget>();
        for (const token of fn.body.matchAll(/[()]/g)) {
          if (token[0] === "(") {
            parentheses.push(token.index);
            const m = open.get(token.index);
            if (!m) continue;
            const prefix = fn.body.slice(0, m.index).trimEnd();
            let target: CallTarget | undefined;
            if (m.construct) {
              const cls = memberClass(m.name);
              const constructors = cls?.methods.filter((x) => x.name === m.name) ?? [];
              if (constructors.length === 1) target = { ...asTarget(constructors[0]), returns: m.name };
              else if (!constructors.length && (cls || apiClass(m.name))) target = { returns: m.name };
            } else if (m.receiver === ".") {
              const type = closed.get(prefix.length - 1)?.returns;
              if (type) target = resolve(fn, m.name, ".", m.index, type, useHeadGlobals);
            } else if (!/[\].:]$/.test(prefix)) {
              target = resolve(fn, m.name, m.receiver, m.index, undefined, useHeadGlobals);
            }
            resolved.set(m.index, target);
          } else {
            const start = parentheses.pop();
            const m = start === undefined ? undefined : open.get(start);
            const target = m && resolved.get(m.index);
            if (target) closed.set(token.index, target);
          }
        }
        cache.set(fn, resolved);
      }
      return cache.get(fn)!.get(call.index);
    };
    const dispatch = (target: CallTarget | undefined, name: string, qualifier?: string) => {
      const owner = target?.apiOwner ?? target?.scriptOwner;
      if (!target || !owner || owner === "global") return undefined;
      const gaps = dispatchSources();
      const mods = pinnedMods.get(owner)?.filter((c) => c.methods.some((m) => m.name === name)
        || new RegExp(String.raw`\b${name}\s*\(`).test(c.fields));
      const children = subclass.get(owner);
      const causes = [
        ...(mods?.map((c) => `unresolved pinned modded declaration at ${c.file}:${c.line}`) ?? []),
        ...(target.static || qualifier === "super" ? [] : [
          ...(children?.size ? [`subclasses: ${[...children].join(", ")}`] : []),
          ...(gaps.length ? [`unreadable sources: ${gaps.join(", ")}`] : []),
        ]),
      ];
      return causes.length ? `dispatch not settled: ${owner}.${name} (${causes.join("; ")})` : undefined;
    };
    const reportDispatch = (rule: "Q2c" | "Q7", where: Site, target: CallTarget | undefined, name: string, qualifier?: string) => {
      const reason = dispatch(target, name, qualifier);
      if (reason) incomplete([rule], `${where.file}:${where.line}: ${reason}.`);
    };
    const isLogName = (m: Call) => !m.receiver && QA_RULES.Q1.names.some((name) => name === m.name);
    const inventoryCalls = (fn: Method, row: QaInventory[number], seen: Set<Method>) => {
      if (seen.has(fn)) return;
      seen.add(fn);
      for (const m of calls(fn)) {
        const where = site(fn.file, fn.line + lineOf(fn.body, m.index) - 1);
        const callee = resolveCall(fn, m);
        const from = `${fn.owner}.${fn.name}`;
        const call = callName(m);
        if (isLogName(m) && logCall(m.name, ownerOf(fn.file, fn.line), where, null)) {
          row.calls.push({ where, from, call, owner: "global", source: "log", evidence: "global log API" });
          continue;
        }
        const evidence = dispatch(callee, m.name, m.receiver)
          ?? (scopeAmbiguous(fn, m.receiver) && (pureRow(m, callee) || /^(CallLater|Remove)$/.test(m.name))
            ? `ambiguous receiver scope: ${call}` : undefined);
        if (callee?.method && !evidence && !parameters(callee.method).some((p) => p.out)) inventoryCalls(callee.method, row, seen);
        else if (callee?.method) {
          row.calls.push({ where, from, call, owner: callee.scriptOwner, source: "script",
            evidence: evidence ?? "out/inout mission argument" });
          if (!evidence) inventoryCalls(callee.method, row, seen);
        }
        else if (callee?.apiOwner) row.calls.push({ where, from, call, owner: callee.apiOwner, source: "API",
          evidence,
          overloads: apiMethods(apiClass(callee.apiOwner), m.name).map((entry) => ({
            signature: entry.signature, description: entry.description,
            explicitOut: outPositions(entry),
          })) });
        else if (callee) {
          row.calls.push({ where, from, call, owner: callee.scriptOwner, source: "script", evidence,
            globalBody: m.name === "GetGame" && callee?.vanillaGlobal ? callee.globalBody?.trim() : undefined });
        } else row.calls.push({ where, from, call, unresolved: true });
        const scheduled = /^(CallLater|Remove)$/.test(m.name) && (callee?.apiOwner === "ScriptCallQueue" || (!m.receiver && !callee));
        if (!scheduled || evidence) continue;
        const callback = /^\s*(?:(\w+)\.)?(\w+)\s*(?:[,)]|$)/.exec(fn.body.slice(m.end));
        const target = callback && resolve(fn, callback[2], callback[1], m.index);
        const callbackDispatch = callback && target ? dispatch(target, callback[2], callback[1]) : undefined;
        if (target && target.method && !callbackDispatch) inventoryCalls(target.method, row, seen);
        else row.calls.push({ where, from, call: callback ? [callback[1], callback[2]].filter(Boolean).join(".") : `${call} callback`,
          owner: target ? target.apiOwner ?? target.scriptOwner : undefined, unresolved: !target, evidence: callbackDispatch });
      }
    };
    const logOnly = (fn: Method, seen: Set<Method>, unresolved: (reason: string) => void): boolean | undefined => {
      if (seen.has(fn)) return true;
      const next = new Set([...seen, fn]);
      const code = fn.body;
      let gameplay = /\bnew\b|\bdelete\b|\breturn[ \t]+(?!;)\S|\+\+|--|\b\w+(?:\.\w+)*\s*[+\-*/]=/.test(code);
      for (const m of code.matchAll(/\b(\w+)\s*=(?!=)/g)) {
        if (/(?:^|[;{}\n])\s*(?:ref\s+)?\w+\s+$/.test(code.slice(0, m.index))) continue;
        if (!/^m_/.test(m[1]) || methodList.some((other) => other !== fn && new RegExp(`\\b${m[1]}\\b`).test(other.body))) gameplay = true;
      }
      let hasLog = false;
      for (const m of calls(fn)) {
        const where = site(fn.file, fn.line + lineOf(fn.body, m.index) - 1);
        if (!m.receiver && QA_RULES.Q1.names.some((name) => name === m.name)
          && logCall(m.name, ownerOf(fn.file, fn.line), where, "Q7")) { hasLog = true; continue; }
        const callee = resolveCall(fn, m, false);
        reportDispatch("Q7", where, callee, m.name, m.receiver);
        if (m.name === "GetCallqueue" && callee && !callee.method) continue;
        const scheduled = /^(CallLater|Remove)$/.test(m.name)
          && (callee?.apiOwner === "ScriptCallQueue" || (!m.receiver && !callee?.method));
        const callback = scheduled && /^\s*(?:(\w+)\.)?(\w+)\s*(?:[,)]|$)/.exec(code.slice(m.end));
        const target = callback ? resolve(fn, callback[2], callback[1], m.index, undefined, false) : scheduled ? undefined : callee;
        if (callback) reportDispatch("Q7", where, target, callback[2], callback[1]);
        if (!target) {
          unresolved(`${where.file}:${where.line}: ${unresolvedCall(fn, m, callback ? callback[2] : m.name)}`);
          return undefined;
        }
        const verdict = target.method ? logOnly(target.method, next, unresolved) : false;
        if (verdict === undefined) return undefined;
        if (verdict) hasLog = true;
        else gameplay = true;
      }
      return hasLog && !gameplay;
    };
    const pureRow = (m: Call, callee: CallTarget | undefined) =>
      QA_PURE_CALLS.find((candidate) => candidate.owner === callee?.apiOwner && candidate.name === m.name);
    const pureWrites = (fn: Method, m: Call, callee: CallTarget | undefined) => {
      if (!m.receiver && m.name === "GetGame" && callee?.vanillaGlobal
        && callee.globalBody?.replace(/\s+/g, "") === QA_GET_GAME_BODY.replace(/\s+/g, "")) return [];
      const row = pureRow(m, callee);
      return row && !scopeAmbiguous(fn, m.receiver) && !dispatch(callee, m.name, m.receiver)
        && pureCallMatches(row, apiClass(row.owner)) ? row.writes : undefined;
    };
    const isQueue = (m: Call, target: CallTarget | undefined) =>
      target?.apiOwner === "ScriptCallQueue" && /^(?:CallLater|Remove)$/.test(m.name);
    const callArgs = (fn: Method, m: Call) => splitArgs(fn.body.slice(m.end));
    const parameters = (fn: Method) => splitArgs(fn.params, true).map((p) => ({
      name: /\b(\w+)\s*(?:=.*)?$/.exec(p)?.[1] ?? "",
      out: /\b(?:out|inout)\b/.test(p),
    }));
    const locality = (fn: Method, name: string) => {
      const decl = new RegExp(String.raw`(?:^|(?<=[;{}\n(]))\s*(?:(?:ref|autoptr|notnull|const)\s+)*(${typeToken})[ \t]+${name}\s*(?:=\s*([^;]*)|(?=;));`);
      const match = decl.exec(fn.body);
      return match && match[1] !== "return" ? { match, type: match[1], init: match[2]?.trim() } : undefined;
    };
    const assignment = /\b((?:this\s*\.\s*)?\w+(?:\s*(?:\.\s*\w+|\[[^\[\]\r\n]+\]))*)\s*(\+\+|--|[+\-*/%&|^]?=(?!=))|(\+\+|--)\s*((?:this\s*\.\s*)?\w+)/g;
    const fieldRef = (expr: string) => /^(?:this\.)?[a-zA-Z_]\w*/.exec(expr)?.[0].replace(/^this\./, "");
    const escapes = (fn: Method, name: string, seen = new Set<Method>()): boolean => {
      if (seen.has(fn)) return true;
      const next = new Set([...seen, fn]);
      if (new RegExp(String.raw`(?:\breturn\s+|(?<![=!<>])=(?!=)\s*|=\s*\{[^;{}]*)${name}\s*(?=[;},])`).test(fn.body)) return true;
      for (const m of calls(fn)) {
        const callee = resolveCall(fn, m);
        const args = callArgs(fn, m);
        for (const [i, arg] of args.entries()) {
          if (arg !== name) continue;
          if (callee?.method) {
            const p = parameters(callee.method)[i];
            if (!p?.name || p.out || dispatch(callee, m.name, m.receiver) || escapes(callee.method, p.name, next)) return true;
          } else if (!pureWrites(fn, m, callee) && !isLogName(m)) return true;
          if (pureWrites(fn, m, callee)?.includes("receiver") && /^(?:Insert|Set)$/.test(m.name)) return true;
        }
      }
      return false;
    };
    type Origin = { kind: "local" | "field" | "unknown"; name: string; fn: Method };
    const fieldDeclaration = (fn: Method, name: string) => {
      const seen = new Set<string>();
      let current = ownerOf(fn.file, fn.line);
      for (let owner: string | undefined = fn.owner; owner && !seen.has(owner);) {
        seen.add(owner);
        const base = memberClass(owner);
        const declarations = new Set([current, ...(overrides.get(owner) ?? []), ...(pinnedMods.get(owner) ?? []), base]
          .filter((c): c is Class => !!c && c.name === owner && declaredTypes(c.fields, name).length > 0));
        if (declarations.size) return declarations.size === 1 ? [...declarations][0] : undefined;
        owner = current?.parent ?? base?.parent;
        current = undefined;
      }
      return undefined;
    };
    const readerSyntax = new Map<Method, {
      invocations: (Call & { close: number })[]; conditions: { open: number; close: number }[];
    }>();
    const guardHasEffect = (reader: Method, guard: { open: number; close: number }, invocations: (Call & { close: number })[]) => {
      const code = reader.body;
      const tested = new Set(code.slice(guard.open + 1, guard.close).match(/\w+/g));
      let gameplay = false;
      let cursor = guard.close + 1;
      const branch = () => {
        cursor += /^\s*/.exec(code.slice(cursor))![0].length;
        const block = code[cursor] === "{";
        const end = block ? endBrace(code, cursor) : code.indexOf(";", cursor);
        if (end < 0 || (block && code[end] !== "}")) return false;
        let start = cursor + Number(block);
        cursor = end + 1;
        const body = code.slice(start, end + Number(!block));
        if (/[{}]|\b(?:if|else|for|while|switch|foreach|do|break|continue)\b/.test(body)
          || (block && !/^(?:[\s\S]*;)?\s*$/.test(body))) return false;
        for (const text of body.split(";").slice(0, -1)) {
          const at = start;
          start += text.length + 1;
          if (!text.trim()) continue;
          const edges = invocations.filter((m) => at <= m.index && m.index < at + text.length);
          const set = /^\s*((?:this\s*\.\s*)?)(\w+)\s*(?:\+\+|--|[+\-*/%&|^]?=(?!=))/.exec(text);
          const returns = /^\s*return\b/.test(text);
          const callsOnly = edges.length && !code.slice(at, edges[0].index).trim()
            && !code.slice(edges.at(-1)!.close + 1, at + text.length).trim();
          if (set) {
            if ((!set[1] && (declaredTypes(reader.body, set[2]).length || declaredTypes(reader.params, set[2]).length))
              || !fieldDeclaration(reader, set[2])) return false;
            if (!tested.has(set[2])) gameplay = true;
          } else if (returns) gameplay ||= text.trim() !== "return";
          else if (!callsOnly) return false;
          for (const m of edges) {
            if (m.close >= at + text.length) return false;
            const where = site(reader.file, reader.line + lineOf(code, m.index) - 1);
            if (isLogName(m) && logCall(m.name, ownerOf(reader.file, reader.line), where, null)) continue;
            const callee = resolveCall(reader, m);
            if (isQueue(m, callee) && !scopeAmbiguous(reader, m.receiver) && !dispatch(callee, m.name, m.receiver)) {
              const callback = /^(?:(\w+)\.)?(\w+)$/.exec(callArgs(reader, m)[0]);
              const target = callback && resolve(reader, callback[2], callback[1], m.index);
              if (!target?.method || !callback || dispatch(target, callback[2], callback[1])) return false;
              if (m.name === "Remove") gameplay = true;
              continue;
            }
            const writes = pureWrites(reader, m, callee);
            if (writes?.length === 0) continue;
            const receiver = /^(?:this\.)?(\w+)$/.exec(m.receiver ?? "");
            if (writes?.length !== 1 || writes[0] !== "receiver" || !receiver
              || !fieldDeclaration(reader, receiver[1]) || declaredTypes(reader.body, receiver[1]).length
              || declaredTypes(reader.params, receiver[1]).length) return false;
            if (!tested.has(receiver[1])) gameplay = true;
          }
        }
        return true;
      };
      if (!branch()) return false;
      const alternate = /^\s*else\b/.exec(code.slice(cursor));
      if (alternate) {
        cursor += alternate[0].length;
        if (!branch()) return false;
      }
      return gameplay;
    };
    const positiveRead = (reader: Method, name: string, index: number) => {
      const code = reader.body;
      const prefix = code.slice(0, index);
      const tail = code.slice(index + name.length);
      const explicit = /\bthis\s*\.\s*$/.exec(prefix);
      if (/\.\s*$/.test(prefix) && (!explicit || /[.:]\s*$/.test(prefix.slice(0, explicit.index)))) return false;
      if (/(?:\+\+|--)\s*(?:this\s*\.\s*)?$/.test(prefix)
        || /^(?:\s*(?:\[[^\[\]]+\]|\.\s*\w+))*\s*(?:\+\+|--|(?:<<|>>>?|[+\-*/%&|^])?=(?!=))/.test(tail)) return false;
      if (!readerSyntax.has(reader)) {
        const closing = new Map<number, number>(), open: number[] = [];
        for (const hit of code.matchAll(/[()]/g)) {
          if (hit[0] === "(") open.push(hit.index);
          else if (open.length) closing.set(open.pop()!, hit.index);
        }
        readerSyntax.set(reader, {
          invocations: calls(reader).map((m) => ({ ...m, close: closing.get(m.end - 1) ?? code.length })),
          conditions: [...code.matchAll(/\b(?:if|while|switch|for)\s*\(/g)].map((m) => {
            const start = m.index + m[0].length - 1;
            return { open: start, close: closing.get(start) ?? start };
          }),
        });
      }
      const { invocations, conditions } = readerSyntax.get(reader)!;
      if (invocations.some((m) => m.end <= index && index < m.close)) return false;
      const member = invocations.find((m) => m.index <= index && index < m.nameAt
        && (m.receiver === name || m.receiver === `this.${name}`));
      const start = explicit?.index ?? index;
      const previousCondition = conditions.filter((c) => c.close < start).at(-1);
      const beforeValue = code.slice(previousCondition ? previousCondition.close + 1 : 0, start).split(/[;{}]/).at(-1)!;
      const afterValue = code.slice(member ? member.close + 1 : index + name.length);
      const guards = conditions.filter((c) => c.open < start && (member?.close ?? index) < c.close);
      if (guards.some((guard) => !guardHasEffect(reader, guard, invocations))) return false;
      const used = guards.length > 0
        || /\breturn\b|(?<![=!<>])=(?!=)/.test(beforeValue);
      if (member) {
        const row = pureWrites(reader, member, resolveCall(reader, member));
        return used && row !== undefined && row.length === 0;
      }
      if (invocations.some((m) => m.index <= index && index < m.nameAt && m.receiver)) return false;
      return used || /(?:\[[^\]]*|[=+<>?:\-*/%!~&|^])\s*$/.test(beforeValue)
        || /^\s*(?:[+\-*/%<>&|^?:]|[!=]=)/.test(afterValue);
    };
    const effects = (root: Method, where: Site): NonNullable<QaInventory[number]["verdict"]> => {
      const unknown = new Set(parameters(root).filter((p) => p.out)
        .map((p) => `${where.file}:${where.line}: out/inout argument ${p.name} to ${root.name}`));
      const proven = new Set<string>();
      const visited = new Map<Method, Set<string>>();
      let logs = false;
      const walkEffects = (fn: Method, bindings: ReadonlyMap<string, Origin>, seen: Set<Method>) => {
        if (seen.has(fn)) { unknown.add(`${fn.file}:${fn.line}: recursive call to ${fn.name}`); return; }
        const signature = JSON.stringify([...bindings].map(([param, value]) => [param, value.kind, value.name, value.fn.file, value.fn.line]));
        const contexts = visited.get(fn) ?? new Set<string>();
        if (contexts.has(signature)) return;
        contexts.add(signature);
        visited.set(fn, contexts);
        const next = new Set([...seen, fn]);
        const origin = (value: string, index: number): Origin => {
          const expr = value.replace(/\s+/g, "");
          const name = fieldRef(expr);
          const missing: Origin = { kind: "unknown", name: value || "(missing argument)", fn };
          if (!name || !/^(?:this\.)?\w+(?:\.\w+|\[[^\[\]]+\])*$/.test(expr)) return missing;
          if (expr.startsWith("this.")) return { kind: "field", name, fn };
          if (scopeAmbiguous(fn, name)) return missing;
          const local = locality(fn, name);
          const rebound = [...fn.body.slice(0, index).matchAll(assignment)].some((m) =>
            m[1]?.trim() === name && (!local || m.index >= local.match.index + local.match[0].length));
          if (rebound) return missing;
          if (bindings.has(name)) return bindings.get(name)!;
          if (!local) return /^m_/.test(name) ? { kind: "field", name, fn } : missing;
          const alias = /^(this\.)?(m_\w+)$/.exec(local.init ?? "");
          if (alias && (alias[1] || (!declaredTypes(fn.body, alias[2]).length && !declaredTypes(fn.params, alias[2]).length))) {
            return { kind: "field", name: alias[2], fn };
          }
          if (/^(?:new\b|\{\s*\})/.test(local.init ?? "") && !escapes(fn, name)) return { kind: "local", name, fn };
          return missing;
        };
        const at = (index: number) => `${fn.file}:${fn.line + lineOf(fn.body, index) - 1}`;
        const write = (target: Origin, index: number) => {
          if (target.kind === "local") return;
          if (target.kind === "unknown") { unknown.add(`${at(index)}: unknown provenance of ${target.name} in ${fn.name}`); return; }
          const declaration = fieldDeclaration(target.fn, target.name);
          if (!declaration) { unknown.add(`${at(index)}: unknown declaring field ${target.name} in ${fn.name}`); return; }
          const field = new RegExp(String.raw`\b${target.name}\b`, "g");
          for (const reader of methodList) {
            if (reader === target.fn || !reader.body.includes(target.name)
              || declaredTypes(reader.params, target.name).length || declaredTypes(reader.body, target.name).length
              || scopeAmbiguous(reader, target.name) || fieldDeclaration(reader, target.name) !== declaration) continue;
            const read = [...reader.body.matchAll(field)].find((hit) => positiveRead(reader, target.name, hit.index));
            if (read) {
              proven.add(`${at(index)}: writes ${target.name}, read by ${reader.owner}.${reader.name} at ${reader.file}:${reader.line + lineOf(reader.body, read.index) - 1}`);
              break;
            }
          }
        };
        for (const m of fn.body.matchAll(assignment)) {
          const lhs = (m[1] ?? m[4]).trim();
          const name = fieldRef(lhs);
          if (!name) continue;
          const local = locality(fn, name);
          const param = parameters(fn).find((p) => p.name === name);
          if (param?.out && !lhs.startsWith("this.")) {
            unknown.add(`${at(m.index)}: out/inout assignment to ${name} in ${fn.name}`);
            continue;
          }
          if (lhs === name && local && m.index < local.match.index + local.match[0].length) continue;
          if (lhs === name && param && !param.out) continue;
          if (lhs === name && local && /^(?:int|float|bool|string|vector)$/.test(local.type)) continue;
          if (lhs === name && local) continue;
          write(origin(lhs, m.index), m.index);
        }
        for (const m of fn.body.matchAll(/\bdelete\b/g)) proven.add(`${at(m.index)}: delete in ${fn.name}`);
        for (const m of calls(fn)) {
          const callee = resolveCall(fn, m);
          if (isLogName(m) && logCall(m.name, ownerOf(fn.file, fn.line), site(fn.file, fn.line + lineOf(fn.body, m.index) - 1), "Q3c")) {
            logs = true;
            continue;
          }
          const args = callArgs(fn, m);
          const reason = dispatch(callee, m.name, m.receiver);
          if (reason) { unknown.add(`${at(m.index)}: ${reason}`); continue; }
          if ((/^(CallLater|Remove)$/.test(m.name) || pureRow(m, callee)) && scopeAmbiguous(fn, m.receiver)) {
            unknown.add(`${at(m.index)}: ambiguous receiver scope for ${callName(m)} in ${fn.name}`);
            continue;
          }
          const enter = (method: Method, offset: number) => {
            const params = parameters(method);
            for (const p of params) if (p.out) unknown.add(`${at(m.index)}: out/inout argument ${p.name} to ${method.name} in ${fn.name}`);
            walkEffects(method, new Map(params.map((p, i) => [p.name,
              p.out ? { kind: "unknown", name: p.name, fn } : origin(args[i + offset] ?? "", m.index)])), next);
          };
          if (isQueue(m, callee)) {
            const callback = /^(?:(\w+)\.)?(\w+)$/.exec(args[0]);
            const target = callback && resolve(fn, callback[2], callback[1], m.index);
            const why = callback && target ? dispatch(target, callback[2], callback[1]) : undefined;
            if (why) unknown.add(`${at(m.index)}: ${why}`);
            else if (target && target.method) {
              if (m.name === "CallLater") enter(target.method, 3);
            } else unknown.add(`${at(m.index)}: unresolved scheduling target ${args[0]} in ${fn.name}`);
            continue;
          }
          if (callee?.method) {
            enter(callee.method, 0);
            continue;
          }
          const writes = pureWrites(fn, m, callee);
          if (writes) {
            for (const pos of writes) write(origin((pos === "receiver" ? m.receiver : args[pos]) ?? "", m.index), m.index);
            continue;
          }
          unknown.add(`${at(m.index)}: ${callee ? "unknown effect of external call" : "unresolved call"} ${callName(m)} in ${fn.name}`);
        }
      };
      walkEffects(root, new Map(), new Set());
      if (proven.size) return { state: "not reported", basis: "effect", reasons: [...proven, ...unknown] };
      if (unknown.size) return { state: "incomplete", reasons: [...unknown] };
      return logs ? { state: "WARN", reasons: [] } : { state: "not reported", basis: "no logging", reasons: [] };
    };
    for (const timer of timers.filter((t) => changed(t.where))) {
      const start = inventory ? performance.now() : 0;
      const caller = ownerOf(timer.where.file, timer.where.line)?.methods.filter((m) => m.line <= timer.where.line).at(-1);
      const call = caller && calls(caller).find((m) => m.name === "CallLater" && caller.bodyStart + m.nameAt === timer.offset);
      const queue = caller && call && resolveCall(caller, call);
      const target = caller && resolve(caller, timer.target, timer.qualifier, call?.index);
      const queueGap = caller && call && scopeAmbiguous(caller, call.receiver)
        ? `ambiguous receiver scope for ${callName(call)}` : dispatch(queue, "CallLater", call?.receiver);
      const targetGap = dispatch(target, timer.target, timer.qualifier);
      const row: QaInventory[number] = { timer: timer.where, target: timer.target, calls: [] };
      let inventoryMs = 0;
      if (inventory) {
        const scanStart = performance.now();
        row.dispatchGaps = dispatchSources();
        if (queueGap) row.calls.push({ where: timer.where, from: caller?.name ?? "", call: call ? callName(call) : "CallLater",
          evidence: queueGap });
        if (target?.method && !targetGap && !queueGap) inventoryCalls(target.method, row, new Set());
        else row.calls.push({ where: timer.where, from: caller?.name ?? "", call: timer.target,
          owner: target?.apiOwner ?? target?.scriptOwner, unresolved: !target, evidence: targetGap });
        inventory.push(row);
        inventoryMs = performance.now() - scanStart;
      }
      if (queue && !queueGap && queue.apiOwner !== "ScriptCallQueue") {
        row.verdict = { state: "not reported", basis: "not a queue timer", reasons: ["CallLater does not resolve on ScriptCallQueue."] };
        if (inventory) row.ms = performance.now() - start - inventoryMs;
        continue;
      }
      const setupGaps = [queueGap ?? (!queue ? `unresolved call ${call ? callName(call) : "CallLater"}` : undefined),
        targetGap ?? (!target?.method ? (target ? "unknown effect of external timer target" : "unresolved timer target") : undefined)]
        .filter((gap): gap is string => !!gap);
      const verdict = !setupGaps.length && target?.method ? effects(target.method, timer.where) : {
        state: "incomplete" as const, reasons: setupGaps,
      };
      row.verdict = verdict;
      if (inventory) row.ms = performance.now() - start - inventoryMs;
      if (verdict.state === "WARN" && target?.method) emit("Q3c", timer.where, `${timer.target} only logs or schedules logging.`, { context: [site(target.method.file, target.method.line)] });
      if (verdict.state === "incomplete") incomplete(["Q3c"], `${timer.where.file}:${timer.where.line}: ${timer.target}: ${verdict.reasons.join("; ")}.`);
    }
    const walk = (rule: "Q2c" | "Q7", fn: Method, at: Site[], seen: Set<Method>) => {
      if (seen.has(fn)) return;
      const visited = new Set([...seen, fn]);
      const effect = rule === "Q7" ? /\b(?:QueryEntitiesBy\w*|FindEntity\w*)\s*\(/g
        : /\b(?:string\.Format\s*\(|new\s+\w+|(?:QueryEntitiesBy\w*|FindEntity\w*)\s*\()|=\s*\{\s*\}|""\s*\+|\+\s*""/g;
      for (const m of fn.body.matchAll(effect)) {
        const where = site(fn.file, fn.line + lineOf(fn.body, m.index) - 1);
        const path = [...at, where];
        const edge = path.find(changed);
        if (edge) emit(rule, edge, `${fn.owner}.${fn.name}: ${m[0].trim()}`, {
          level: rule === "Q7" ? QA_RULES.Q7.load : QA_RULES.Q2c.level, path, context: [where],
        });
      }
      for (const m of calls(fn)) {
        const where = site(fn.file, fn.line + lineOf(fn.body, m.index) - 1);
        if ((!m.receiver && QA_RULES.Q7.query.test(m.name)) || (m.receiver === "string" && m.name === "Format")) {
          if (changed(where) || at.some(changed)) reportDispatch(rule, where, resolveCall(fn, m, false), m.name, m.receiver);
          continue;
        }
        if (!m.receiver && QA_RULES.Q1.names.some((name) => name === m.name)
          && logCall(m.name, ownerOf(fn.file, fn.line), where, rule)) continue;
        const target = resolveCall(fn, m, false);
        if (changed(where) || at.some(changed)) {
          reportDispatch(rule, where, target, m.name, m.receiver);
          if (isQueue(m, target)) {
            const callback = /^(?:(\w+)\.)?(\w+)$/.exec(callArgs(fn, m)[0]);
            if (callback) reportDispatch(rule, where, resolve(fn, callback[2], callback[1], m.index, undefined, false), callback[2], callback[1]);
          }
        }
        if (target?.method) walk(rule, target.method, [...at, where], visited);
        else if (!target && (changed(where) || at.some(changed))) incomplete([rule], `${where.file}:${where.line}: ${unresolvedCall(fn, m)}.`);
      }
    };
    for (const fn of methodList) if (QA_RULES.Q2c.names.some((n) => n === fn.name)) walk("Q2c", fn, [], new Set());
    for (const c of rawClasses.filter((c) => isDeleter(c.name))) {
      for (const fn of c.methods) {
        for (const m of calls(fn)) {
          const where = site(fn.file, fn.line + lineOf(fn.body, m.index) - 1);
          if (!changed(where)) continue;
          const log = !m.receiver && QA_RULES.Q1.names.some((name) => name === m.name) && logCall(m.name, c, where, "Q7");
          if (log) { emit("Q7", where, `Per-deleter logging via ${m.name}.`); continue; }
          const target = resolveCall(fn, m, false);
          reportDispatch("Q7", where, target, m.name, m.receiver);
          let edge: string | undefined;
          const verdict = target?.method ? logOnly(target.method, new Set(), (reason) => { edge = reason; }) : target && false;
          if (verdict) emit("Q7", where, `Per-deleter logging via ${m.name}.`);
          else if (verdict === undefined) incomplete(["Q7"], `${where.file}:${where.line}: ${edge ?? unresolvedCall(fn, m)}.`);
        }
      }
    }
    if (header.world) {
      const dir = header.world.replace(/\.ent$/i, "") + "_Layers";
      for (const file of after.list(dir).filter((p) => /\.layer$/i.test(p))) {
        const layer = safeText(after, file, ["Q7"]);
        if (!layer) continue;
        for (const fn of methodList.filter((m) => m.owner === m.name || QA_RULES.Q7.entries.some((n) => n === m.name)
          || (m.name === QA_RULES.Q7.vanilla.entry && isVanillaDeleter(m.owner)))) {
          const matches = [...layer.matchAll(new RegExp(`^[ \\t]*(?:\\$grp\\s+)?${fn.owner}\\b`, "gm"))];
          const placements = matches.map((m) => site(file, lineOf(layer, m.index)));
          const first = placements.find(changed) ?? placements[0];
          if (first) walk("Q7", fn, [first], new Set());
        }
      }
    }
  }
  const corpus = resources();
  const clean = files.size > 0
    && !findings.some((f) => !/^Q[89]$/.test(f.rule) && f.level !== "INFO")
    && !Object.entries(coverage).some(([r, c]) => !/^Q[89]$/.test(r) && c.state === "incomplete");
  return { isError: false as const, header, corpus, coverage, findings, clean };

  function resources() {
    const metaName = (s: string) => /\bName\s+"\{([0-9a-f]{16})\}([^"]+)"/i.exec(s);
    const own = new Map<string, string[]>();
    const owners = new Map<string, string>();
    const gaps = new Map<string, Set<string>>();
    const resolveOnly = new Map<string, Set<string>>();
    const readIdentities = (tree: Snapshot) => {
      const metas = tree.paths.filter((p) => /\.meta$/i.test(p));
      tree.prefetch(metas);
      return metas.map((path) => {
        const blob = tree.read(path);
        let src: string | undefined;
        try { if (blob) src = text(blob); } catch {}
        return { path, src, name: metaName(src ?? blob?.toString("utf8") ?? "") };
      });
    };
    let brokenIdentity: string | undefined;
    const declarations = new Map<string, { tree: Snapshot; path: string; name: string }[]>();
    const index = (tree: Snapshot, identities: ReturnType<typeof readIdentities>) => {
      const local = tree === after;
      const staleLocations = identities.flatMap(({ path, src, name }) => {
        const location = path.slice(0, -5);
        return src !== undefined && name && key(name[2]) !== key(location) && !tree.exists(name[2]) && tree.exists(location)
          ? [location] : [];
      });
      tree.prefetch(staleLocations);
      let packed: ReadonlyMap<string, readonly string[]> | undefined;
      const packedIndex = () => {
        if (packed) return packed;
        packed = new Map();
        try {
          const guid = prop(parseAll(tree.text("addon.gproj"))[0], "GUID")?.toUpperCase();
          if (guid) packed = readers.dependencies(config, new Set([guid]), [after.root, lobbyRoot],
            { parents: new Map(), excludedIds: new Set(), owners: new Map(), members: [], packedOnly: true });
        } catch {}
        return packed;
      };
      for (const { path, src, name: m } of identities) {
        const target = path.slice(0, -5);
        if (src === undefined || !m || key(m[2]) !== key(target) || !tree.hasBlob(target)) {
          let detail = "no readable, matching resource and Name in the pinned tree";
          let candidate = false;
          if (src !== undefined && m && key(m[2]) !== key(target)) {
            const guid = m[1].toUpperCase();
            const competing = declarations.get(guid)?.filter((d) =>
              d.tree === tree ? d.path !== path : key(d.path) !== key(path));
            if (!tree.exists(target) || !tree.read(target)) detail = `location blob ${target} is missing or unreadable`;
            else if (tree.exists(m[2])) detail = `Name path ${m[2]} is listed in the pinned tree`;
            else if (competing?.length) {
              detail = `GUID ${guid} is not unique: ${tree.title}/${path} (Name ${m[2]}) and ${competing.map((d) =>
                `${d.tree.title}/${d.path} (Name ${d.name})`).join(", ")}`;
              if (brokenIdentity) detail += `; ${brokenIdentity}`;
            } else if (brokenIdentity) detail = brokenIdentity;
            else {
              const paths = packedIndex().get(guid);
              if (!paths?.length || paths.some((p) => key(p) !== key(target))) detail = `no installed packed index evidence for ${guid} at ${target}`;
              else {
                const names = resolveOnly.get(guid) ?? new Set();
                names.add(key(target));
                resolveOnly.set(guid, names);
                detail = `only the pinned location ${target} is corroborated by the installed packed index`;
                candidate = true;
              }
            }
          }
          const reason = `${path}: ${detail}.`;
          for (const name of [target, ...(m ? [m[1], m[2]] : [])]) {
            const k = key(name);
            if (!gaps.has(k)) gaps.set(k, new Set());
            gaps.get(k)!.add(reason);
          }
          if (local && files.has(path) && !candidate) incomplete(["Q6"], reason);
          continue;
        }
        const guid = m[1].toUpperCase();
        if (local) {
          const list = own.get(guid) ?? [];
          const other = list.find((p) => key(p) !== key(target));
          if (other && (files.has(path) || files.has(other + ".meta"))) {
            const file = files.has(path) ? path : other + ".meta";
            const name = tree.text(file);
            emit("Q6", site(file, lineOf(name, metaName(name)?.index ?? 0)), `Duplicate GUID ${guid} at ${other} and ${target}.`);
          }
          own.set(guid, [...list, target]);
        } else if (!owners.has(guid)) owners.set(guid, target);
      }
    };
    const refsFiles = [...files].filter(([p, s]) => s !== "D" && REF_EXT.test(p)).map(([p]) => p);
    if (refsFiles.length || [...files.keys()].some((p) => /\.(meta|xob)$/i.test(p))) {
      checked("Q6");
      const pinned = (lobby ? [after, lobby] : [after]).map((tree) => ({ tree, identities: readIdentities(tree) }));
      for (const { tree, identities } of pinned) for (const { path, src, name } of identities) {
        if (src === undefined || !name) brokenIdentity ??= `identity of ${path} is unreadable or malformed in ${tree.title}`;
        else {
          const guid = name[1].toUpperCase();
          const sites = declarations.get(guid) ?? [];
          sites.push({ tree, path, name: name[2] });
          declarations.set(guid, sites);
        }
      }
      for (const { tree, identities } of pinned) index(tree, identities);
      const roots = new Set([VANILLA_GUID, LOBBY_GUID]);
      const parents = new Map<string, string>();
      for (const tree of [after, lobby].filter((t): t is Snapshot => !!t)) {
        const path = "addon.gproj";
        try {
          const node = parseAll(tree.text(path))[0];
          if (node?.type !== "GameProject") throw new Error("not a GameProject");
          const guid = prop(node, "GUID");
          if (!guid) throw new Error("missing addon GUID");
          roots.add(guid.toUpperCase());
          for (const dep of node.children.find((c) => c.type === "Dependencies")?.values ?? []) {
            if (dep && !parents.has(dep.toUpperCase())) parents.set(dep.toUpperCase(), guid.toUpperCase());
          }
        } catch (e) { incomplete(["Q6"], `${tree.title}/${path}: ${(e as Error).message}`); }
      }
      for (const root of roots) parents.delete(root);
      const walk: DependencyWalk = { parents, excludedIds: roots, members: dependencyAudit?.members ?? [], owners: new Map() };
      let installed: ReturnType<QaReaders["dependencies"]> | undefined;
      const ownGuids = new Set(own.keys());
      const rekeyed = new Map<string, { path: string; where: Site }>();
      for (const [file, status] of files) {
        if (status !== "M" || !/\.meta$/i.test(file)) continue;
        const old = metaName(safeText(before, file, ["Q6"]) ?? "");
        const current = safeText(after, file, ["Q6"]);
        const updated = current && metaName(current);
        const path = file.slice(0, -5);
        if (old && updated && key(updated[2]) === key(path) && key(old[2]) === key(path) && key(old[1]) !== key(updated[1])) {
          rekeyed.set(old[1].toUpperCase(), { path, where: site(file, lineOf(current, updated.index)) });
        }
      }
      const scan = rekeyed.size ? after.paths.filter((p) => REF_EXT.test(p)) : refsFiles;
      const dangling: { ref: Ref; at: Site; where: Site }[] = [];
      after.prefetch(scan);
      for (const file of scan) {
        const src = safeText(after, file, ["Q6"]);
        if (src === undefined) continue;
        for (const ref of scanRefs(src, file)) {
          const where = site(file, lineOf(src, ref.offset));
          const rekey = rekeyed.get(ref.guid);
          const at = files.has(file) && changed(where) ? where : rekey && key(ref.path) === key(rekey.path) ? rekey.where : undefined;
          if (!at) continue;
          const extra = at === where ? {} : { context: [where] };
          const refGaps = [...new Set([...(gaps.get(key(ref.guid)) ?? []), ...(gaps.get(key(ref.path)) ?? [])])];
          const { kind } = classifyRefs([ref], ownGuids, owners, new Map())[0];
          const locations = [...(own.get(ref.guid) ?? []), ...(owners.has(ref.guid) ? [owners.get(ref.guid)!] : [])];
          if (refGaps.length) {
            if (resolveOnly.get(ref.guid)?.has(key(ref.path)) && locations.every((p) => key(p) === key(ref.path))) continue;
            incomplete(["Q6"], `${file}:${where.line}: cannot verify ${ref.guid}: ${refGaps.join(" ")}`);
          } else if (locations.length && !locations.some((p) => key(p) === key(ref.path))) {
            emit("Q6", at, `${ref.guid} names ${locations.join(", ")}, not ${ref.path}.`, extra);
          } else if (kind === "dangling") {
            const vanilla = getGame();
            let resources: ReadonlyMap<string, readonly string[]> | undefined;
            try { resources = vanilla?.resources?.(); } catch {}
            const names = resources?.get(ref.guid);
            if (names?.some((p) => key(p) === key(ref.path))) continue;
            if (parents.size) {
              if (!installed) {
                const start = performance.now();
                try { installed = readers.dependencies(config, new Set(parents.keys()), [after.root, lobbyRoot], walk); }
                catch {
                  installed = new Map();
                  walk.owners.clear();
                  walk.members.length = 0;
                  for (const [id, parent] of parents) walk.members.push({ id, parent, status: "descriptor unreadable" });
                }
                if (dependencyAudit) dependencyAudit.ms = Math.round(performance.now() - start);
              }
              const matches = installed.get(ref.guid) ?? [];
              const same = matches.some((p) => key(p) === key(ref.path));
              const other = matches.some((p) => key(p) !== key(ref.path));
              if (same && !other) continue;
              const partial = walk.members.filter((m) => m.status !== "searched");
              const cause = same ? `conflicting paths (${walk.owners.get(ref.guid)?.map(({ id, path }) => `${id}: ${path}`).join(", ") ?? matches.join(", ")})`
                : other ? `installed generation differs (declares ${matches.join(", ")})`
                : partial.length ? `closure incomplete (${partial.map(({ id, parent, status }) => `${parent} -> ${id}: ${status}`).join(", ")})`
                : walk.members.length ? `absent from installed dependency closure (${walk.members.length} members)` : "dependency index not certified";
              incomplete(["Q6"], `${file}:${where.line}: ${cause} for ${ref.guid} (${ref.path}).`);
            }
            else if (resources && !names && vanilla?.completeResourceIndex && lobby) {
              dangling.push({ ref, at, where });
            } else incomplete(["Q6"], `${file}:${where.line}: game pak resource index cannot verify ${ref.guid} for ${ref.path}.`);
          }
        }
      }
      for (const [file, status] of files) {
        if (status === "D" && /\.meta$/i.test(file) && after.exists(file.slice(0, -5))) {
          const s = safeText(before, file, ["Q6"]);
          if (s === undefined) continue;
          const m = metaName(s);
          if (m) emit("Q6", site(file, lineOf(s, m.index), "base"), `Metadata removed for ${file.slice(0, -5)}.`, {
            context: [site(file.slice(0, -5), 1)],
          });
          else incomplete(["Q6"], `${file}: deleted metadata has no Name.`);
        } else if (status !== "D" && /\.(et|ent|conf|ct|emat|layout|xob)$/i.test(file) && !after.exists(file + ".meta")) {
          if (after.read(file)) emit("Q6", site(file, 1), "Resource has no metadata.");
          else incomplete(["Q6"], `Unreadable blob ${file}.`);
        }
      }
      const blocker = brokenIdentity ?? coverage.Q6.reasons[0];
      for (const { ref, at, where } of dangling) {
        const extra = at === where ? {} : { context: [where] };
        if (blocker) {
          const context = at === where ? "" : ` (referenced at ${where.file}:${where.line})`;
          incomplete(["Q6"], `${at.file}:${at.line}${context}: cannot verify ${ref.guid} for ${ref.path}: ${blocker}`);
        } else emit("Q6", at, `Dangling GUID ${ref.guid} for ${ref.path}.`, extra);
      }
    }
    const copies = lobby ? [after, lobby] : [after];
    const reader = (rules: string[]): MissionReader => ({
      text: (copy, path) => (copy as Snapshot).text(path),
      game: (path) => {
        const src = getGame()?.text(path);
        return typeof src === "string" || src === undefined ? src : text(src);
      },
      failure: (path, reason) => incomplete(rules, `${path}: ${reason}`),
    });
    const prefabRules = reader(["Q8"]);
    const modelOwners = (p: string) => files.has(p) && files.get(p) !== "D" ? "mission" : after.exists(p) ? "CRF"
      : lobby?.exists(p) ? "Lobby" : getGame()?.paths.some((f) => key(f) === key(p)) ? "base game" : "unknown";
    for (const [file, status] of files) {
      if (status === "D" || !/\.(xob|et)$/i.test(file)) continue;
      checked("Q8");
      if (/\.xob$/i.test(file)) summary("Q8", file, 1, `${file}: owner mission; model LOD count and collider presence unknown; prefab overrides unknown.`);
      else {
        const chain = chainOf(file, copies, config, prefabRules);
        const models = new Set<string>();
        const fields: string[] = [];
        const collect = (nodes: EnfusionNode[], level: string) => {
          for (const n of nodes) {
            for (const p of n.properties) if (typeof p.value === "string") {
              if (/\.xob$/i.test(p.value)) models.add(stripGuid(p.value));
              if (/LODFactors|collid|collision/i.test(p.key)) fields.push(`${level}: ${n.type}.${p.key} ${p.value}`);
            }
            if (/LODFactors|collid|collision/i.test(n.type) && n.values.length) fields.push(`${level}: ${n.type} ${n.values.join(" ")}`);
            collect(n.children, level);
          }
        };
        for (const entry of chain) collect(parseAll(entry.text), entry.path);
        for (const model of models) summary("Q8", file, 1, `${model}: owner ${modelOwners(model)}; model LOD count and collider presence unknown; prefab overrides: ${fields.join("; ") || "unknown"}.`);
      }
    }
    if (args.prText !== undefined && !header.world) incomplete(["Q5", "Q5 PR"], "PR assets supplied without a mission world.");
    const corpus: { sha: string; world: string; values?: Record<string, string> }[] = [];
    if (!header.world) return corpus;
    const dir = header.world.replace(/\.ent$/i, "") + "_Layers";
    checked("Q5", "Q5 briefing", "Q7", "Q9");
    for (const [file, status] of files) if (status === "D" && file.startsWith(dir + "/") && /\.layer$/i.test(file)) {
      summary("Q7", file, 1, "layer removed", { rev: "base" });
    }
    const mission = loadMission(config, after, header.world, copies, reader(["Q5", "Q7", "Q9"]));
    const deleters = mission.entities.filter((e) => isDeleter(e.className) || /Deleter/i.test(`${e.name ?? ""} ${e.prefab ?? ""}`)).length;
    if (deleters) summary("Q7", header.world, deleters, `${deleters} deleters placed.`);
    const vehicles = mission.entities.flatMap((e) => {
      const family = e.prefab && classifyPath(stripGuid(e.prefab));
      const vehicle = prop(e.node, "m_rVehicle") ?? components(e).map((c) => prop(c, "m_rVehicle")).find(Boolean)
        ?? (e.prefab && /^Prefabs\/Vehicles\//i.test(stripGuid(e.prefab)) ? e.prefab : undefined);
      if (!vehicle) return [];
      const side = family && family.side && family.side !== "GLOBAL" ? family.side
        : SIDES.find((s) => new RegExp(`\\b${s}\\b`, "i").test(prop(e.node, "m_sFactionKey") ?? ""));
      const file = `${dir}/${e.layer}.layer`;
      const s = safeText(after, file, ["Q5"]) ?? "";
      const head = e.node.raw?.head;
      const offset = head ? s.indexOf(head) : -1;
      const located = offset >= 0 && s.indexOf(head!, offset + 1) < 0;
      const vehicleOffset = offset < 0 ? -1 : s.indexOf(vehicle, offset);
      return [{ name: stripGuid(vehicle).split("/").at(-1)!.replace(/\.et$/i, ""), side, located, where: site(file, lineOf(s, Math.max(0, vehicleOffset < 0 ? offset : vehicleOffset))) }];
    });
    const briefPath = `${dir}/${mission.lobby?.layer ?? "_INIT"}.layer`;
    const assetLines = (s: string) => [...s.matchAll(/\b(BLUFOR|OPFOR|INDFOR|CIV) Assets:[ \t]*([^"\r\n]*)/gi)];
    const terms = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/-/g, "").split(/[^a-z0-9]+/).filter(Boolean);
    const vehicleTokens = new Set(vehicles.flatMap((v) => terms(v.name)));
    const sameAsset = (t: string, k: string) => t === k || t === `${k}s`;
    const blocked = coverage.Q5.state === "incomplete";
    const touched = (v: typeof vehicles[number]) => v.located ? changed(v.where) : files.has(v.where.file) && files.get(v.where.file) !== "D";
    const compare = (source: string, file: string, comparison: "briefing" | "PR") => {
      const rules = ["Q5", `Q5 ${comparison}`];
      checked(...rules);
      const allowed = new Set((member(mission.lobby?.node, "m_aMissionDescriptors")?.children ?? [])
        .flatMap((n) => assetLines(prop(n, "m_sTextData") ?? "").map((m) => m[0].trim())));
      const lines = assetLines(source).filter((m) => comparison === "PR" || allowed.has(m[0].trim()));
      const nested = lines.filter((m) => /\([^()]*\(/.test(m[2]));
      for (const m of nested) incomplete(rules, `${file}:${lineOf(source, m.index)}: briefing note not checked: ${m[2].trim()}.`);
      if (nested.length) return;
      const items = lines.flatMap((m) => m[2].split(/,(?![^()]*\))/).flatMap((part) => {
        const count = /^\s*(\d+)\s*x\s*(\S.*?)\s*$/i.exec(part) ?? /^\s*(\S.*?)\s*x\s*(\d+)\s*$/i.exec(part);
        if (!count) return [];
        const first = /^\d+$/.test(count[1]);
        const name = first ? count[2] : count[1];
        const names = (note: string) => terms(note).some((t) => [...vehicleTokens].some((k) => sameAsset(t, k)));
        const outside = terms(name.replace(/\([^()]*\)/g, " "));
        const kept = name.replace(/\(([^()]*)\)/g, (all, note: string) => names(note) ? ` ${note} ` : " ");
        return [{ side: m[1].toUpperCase(), n: +(first ? count[1] : count[2]), name, terms: outside.length ? terms(kept) : [],
          unchecked: [...name.matchAll(/\(([^()]*)\)/g)].some((n) => !names(n[1])), where: site(file, lineOf(source, m.index)), placed: 0, ambiguous: false, evidence: [] as typeof vehicles }];
      }));
      if (comparison === "PR" && !items.length) {
        incomplete(rules, "Supplied PR text has no usable asset lines.");
        return;
      }
      for (const m of lines) if (!items.some((i) => i.where.line === lineOf(source, m.index))) {
        emit("Q5", site(file, lineOf(source, m.index)), `${m[1]} asset line has no explicit counts.`, { level: QA_RULES.Q5.mismatch, comparison });
      }
      const assetText = (t: string) => assetLines(t).map((m) => m[0].trim()).sort().join("\n");
      const reworded = comparison === "PR" || lines.some((m) => changed(site(file, lineOf(source, m.index))))
        || (files.get(file) === "M" && assetText(safeText(before, file, rules) ?? "") !== assetText(source));
      const unmatched = new Map<string, typeof vehicles>();
      for (const v of vehicles) {
        const tokens = terms(v.name);
        if (tokens.includes("sampan") && tokens.includes("mg")) tokens.push("gunboat");
        const matches = items.filter((i) => i.side === v.side && i.terms.length && i.terms.every((t) => tokens.some((k) => sameAsset(t, k))));
        if (matches.length === 1) {
          matches[0].placed++;
          matches[0].evidence.push(v);
        } else {
          for (const i of matches) i.ambiguous = true;
          const reason = `${v.side ?? "Unknown side"} ${v.name}: ${matches.length ? "ambiguous asset name" : "no matching asset count"}`;
          unmatched.set(reason, [...(unmatched.get(reason) ?? []), v]);
        }
      }
      for (const [reason, group] of unmatched) {
        const at = group.find(touched)?.where
          ?? (reworded ? items.find((i) => i.side === group[0].side)?.where ?? items[0]?.where ?? group[0].where : undefined);
        if (at) emit("Q5", at, reason, { count: group.length, level: QA_RULES.Q5.mismatch, comparison });
      }
      for (const item of items) {
        if (item.placed === item.n) continue;
        if (item.ambiguous && item.placed < item.n) {
          incomplete(rules, `${file}:${item.where.line}: ambiguous placements may fill ${item.side} ${item.name}.`);
          continue;
        }
        const where = item.evidence.find(touched)?.where ?? (reworded ? item.where : undefined);
        if (where && !blocked) emit("Q5", where, `${item.side} ${item.name}: ${item.placed} placed, ${item.n} declared.`, {
          count: Math.abs(item.placed - item.n), level: item.placed > item.n ? QA_RULES.Q5.level : QA_RULES.Q5.mismatch,
          comparison, context: comparison === "briefing" ? [item.where] : undefined,
        });
      }
      for (const item of items) if (item.unchecked) incomplete(rules, `${file}:${item.where.line}: briefing note not checked: ${item.name}.`);
      const boat = /\b(pbr|sampan|boat|gunboat)s?\b/i;
      const boats = vehicles.filter((v) => boat.test(terms(v.name).join(" "))).length;
      const briefed = items.filter((i) => boat.test(i.terms.join(" "))).reduce((n, i) => n + i.n, 0);
      summary("Q5", file, vehicles.length, `${vehicles.length} vehicles placed against ${items.reduce((n, i) => n + i.n, 0)} explicitly counted; ${boats} boats placed against ${briefed} explicitly counted.`, { comparison });
    };
    if (mission.lobby) {
      const brief = safeText(after, briefPath, ["Q5", "Q5 briefing"]);
      if (brief !== undefined) compare(brief, briefPath, "briefing");
    } else incomplete(["Q5", "Q5 briefing", "Q9"], "No Lobby entity in the pinned mission layers.");
    if (args.prText !== undefined) compare(args.prText.replace(/\*/g, ""), "PR text", "PR");

    const history = gitText(git, "rev-list", "--first-parent", header.base).split(/\r?\n/).map(oid);
    const valuesOf = (tree: Snapshot, rel: string) => {
      const layers = lobby ? [tree, lobby] : [tree];
      const q9 = reader(["Q9"]);
      const m = tree === after ? mission : loadMission(config, tree, rel, layers, q9);
      if (!m.lobby) {
        incomplete(["Q9"], `${rel}: no readable Lobby entity.`);
        return undefined;
      }
      const nodes = lobby ? lobbyNodes(config, { crf: tree, lobby }, { ...m, lobby: m.lobby }, q9) : [m.lobby.node];
      const file = lobby?.paths.find((p) => /\/COA_Gamemode\.c$/i.test(p));
      const source = file ? safeText(lobby!, file, ["Q9"]) : undefined;
      const rows = settings({ ...m, lobby: m.lobby }, nodes, new Map(), source ? attributeDefaults(source) : new Map());
      const out: Record<string, string> = {};
      for (const field of QA_RULES.Q9.fields) {
        const value = rows.find((r) => r.name === field)?.value;
        if (value === undefined || value === "") incomplete(["Q9"], `${rel}: no saved or default value for ${field}.`);
        else out[field] = value === "yes" ? "1" : value === "no" ? "0" : value;
      }
      return out;
    };
    for (let i = 0; i + 1 < history.length && corpus.length < QA_RULES.Q9.corpusSize; i++) {
      const diff = changes(git, history[i + 1], history[i]);
      const added = [...diff].filter(([, status]) => status === "A").map(([p]) => p);
      const confs = added.filter((p) => /^Missions\/.*\.conf$/i.test(p));
      const worlds = added.filter((p) => /^Worlds\/.*\.ent$/i.test(p));
      if (!confs.length || !worlds.length) continue;
      const tree = history[i] === header.base ? before : snapshot(git, history[i], before.root, before.pool);
      let world = worlds[0];
      if (worlds.length > 1) {
        for (const file of confs) {
          try {
            const header = parseAll(tree.text(file)).find((n) => n.type === "SCR_MissionHeader");
            const match = worlds.find((p) => key(p) === key(stripGuid(prop(header, "World") ?? "")));
            if (match) { world = match; break; }
          } catch (e) { incomplete(["Q9"], `Cannot use corpus mission header ${file}: ${(e as Error).message}`); }
        }
      }
      corpus.push({ sha: history[i], world, values: valuesOf(tree, world) });
    }
    if (corpus.length !== QA_RULES.Q9.corpusSize) incomplete(["Q9"], `Expected ten recent release missions, found ${corpus.length}.`);
    const headValues = valuesOf(after, header.world);
    for (const [field, value] of Object.entries(headValues ?? {})) {
      const values = corpus.flatMap((row) => row.values?.[field] ?? []);
      const outlier = values.length === QA_RULES.Q9.corpusSize && !values.includes(value);
      summary("Q9", briefPath, 1, `${field}: ${value}; release values: ${[...new Set(values)].join(", ") || "unknown"}.`,
        { level: outlier ? QA_RULES.Q9.outlier : QA_RULES.Q9.level });
    }
    return corpus;
  }
}

export async function qaLint(config: Config, args: QaArgs, readers: QaReaders = production, inventory?: QaInventory, dependencyAudit?: QaDependencyAudit) {
  try {
    for (const rev of [args.head, args.base]) if (rev !== undefined && !REV.test(rev)) throw new Error("Invalid head or base revision syntax.");
    if (args.source === "workshop") throw new Error("Mission QA needs a trusted git clone of CRF.");
    const roots = (readers.roots ?? production.roots!)(config, args);
    if (roots.crf.tier !== "trusted" || !readers.hasGit(roots.crf.root)) throw new Error("Mission QA needs a trusted git clone of CRF.");
    const { open, checkVersion } = gitReader(readers.git);
    checkVersion();
    const git = open(roots.crf.root);
    const head = commit(git, args.head ?? "HEAD");
    const { base, refs, freshness } = bases(git, head, args.base);
    const before = snapshot(git, base, roots.crf.root);
    const after = snapshot(git, head, roots.crf.root, before.pool);
    let lobby: Snapshot | undefined, lobbySha: string | undefined;
    if (roots.lobby.tier === "trusted" && readers.hasGit(roots.lobby.root)) {
      const lg = open(roots.lobby.root);
      lobbySha = commit(lg, "HEAD");
      lobby = snapshot(lg, lobbySha, roots.lobby.root);
    }
    const files = changes(git, base, head);
    const worlds = [...new Set([...files.keys()].flatMap((p) => {
      const world = /^(.*?)_Layers\/.+\.layer$/i.exec(p)?.[1];
      return world ? [world + ".ent"] : /\.ent$/i.test(p) ? [p] : [];
    }))].filter((p) => after.exists(p));
    const world = args.world?.replace(/\\/g, "/") ?? worlds[0];
    if (!args.world && worlds.length > 1) throw new Error(`Select a world: ${worlds.join(", ")}.`);
    if (args.world && !worlds.includes(world!)) throw new Error(`World is not changed by this comparison: ${world}.`);
    const date = (sha: string) => gitText(git, "log", "-1", "--format=%cI", sha);
    const header = { clone: basename(roots.crf.root), head, base, headDate: date(head), baseDate: date(base), world, refs, freshness, lobby: lobbySha ?? "Lobby is not a trusted clone" };
    return lintRules({ config, header, files, before, after, lobby, lobbyRoot: roots.lobby.root, args, git, readers, inventory, dependencyAudit });
  } catch (e) {
    return { isError: true as const, error: (e as Error).message };
  }
}
