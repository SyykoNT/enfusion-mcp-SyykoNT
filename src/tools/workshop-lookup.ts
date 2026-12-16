import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { constants, type BigIntStats, type Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse as pathParts, resolve } from "node:path";
import { z } from "zod";
import type { Config } from "../config.js";
import { getProperty, parse } from "../formats/enfusion-text.js";

const guidSchema = z.string().length(16).regex(/^[0-9a-f]+$/i).transform((guid) => guid.toUpperCase());
const depSchema = z.object({ assetId: guidSchema, assetName: z.string().optional(), version: z.string().min(1).optional() });
const depsSchema = z.array(depSchema);
const serverSchema = z.object({
  id: guidSchema, name: z.string().min(1).optional(),
  revision: z.object({ version: z.string().min(1), dependencies: depsSchema.optional() }),
});
const stamp = z.union([z.string().min(1), z.number().int().nonnegative().safe()]).optional();
const metaSchema = z.object({
  updatedAt: stamp,
  meta: z.object({
    updatedAt: stamp,
    versions: z.array(z.object({ version: z.string().min(1), dependencies: depsSchema.optional() })).optional(),
  }),
});
const manifestSchema = z.object({ size: z.number().int().nonnegative().safe() });
const MiB = 1024 * 1024;
const quote = JSON.stringify;
const windows = process.platform === "win32";
const isLink = (entry: Pick<Dirent, "isSymbolicLink">) => entry.isSymbolicLink();
const windowsAlias = (part: string) => windows && /[:]|[. ]$/.test(part);
const sameFile = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const note = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

type Dep = z.infer<typeof depSchema>;
type ServerData = z.infer<typeof serverSchema>;
interface Copy {
  path: string;
  kind: string;
  name: string;
  server?: ServerData;
  serverDataPresent: boolean;
  details?: {
    size?: number;
    cachedAt?: string | number;
    deps: Dep[];
    dependencySource: string;
    hasMeta: boolean;
  };
}

function readJson<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, text: string): T {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("malformed JSON"); }
  const result = schema.safeParse(value);
  if (!result.success) throw new Error("invalid metadata fields or unsafe numbers");
  return result.data;
}

function project(text: string) {
  if (text.startsWith("\uFEFF")) throw new Error("more than one UTF-8 BOM");
  let node;
  try { node = parse(text); } catch { throw new Error("malformed .gproj"); }
  const guid = guidSchema.safeParse(getProperty(node, "GUID"));
  const depBlocks = node.children.filter((c) => c.type === "Dependencies");
  if (!guid.success || node.type !== "GameProject" || node.properties.filter((p) => p.key === "GUID").length !== 1 ||
      node.children.some((c) => c.type === "GUID") || depBlocks.length > 1 || depBlocks.some((d) => d.children.length || d.properties.length)) {
    throw new Error("invalid .gproj identity or dependencies");
  }
  const title = getProperty(node, "TITLE");
  const deps = z.array(guidSchema).safeParse((depBlocks[0]?.values ?? []).filter(Boolean));
  if (!deps.success || (title !== undefined && typeof title !== "string")) throw new Error("invalid .gproj title or dependencies");
  return {
    guid: guid.data, title, deps: deps.data.map((assetId) => ({ assetId })),
  };
}

async function readText(path: string, entry: Dirent, limit: number): Promise<string> {
  if (isLink(entry)) throw new Error("link or reparse point, not read");
  const before = await lstat(path, { bigint: true });
  if (isLink(before) || before.nlink > 1n) throw new Error("link, not read");
  if (!before.isFile()) throw new Error("not a regular file");
  if (before.size > BigInt(limit)) throw new Error(`exceeds ${limit} byte limit`);
  const changed = (e: unknown): never => {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(note(e))) throw new Error("changed while read");
    throw e;
  };
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(changed);
  try {
    const checked = await file.stat({ bigint: true });
    const leaf = await lstat(path, { bigint: true }).catch(changed);
    if (!checked.isFile() || checked.nlink !== 1n || !leaf.isFile() || !sameFile(before, checked) || !sameFile(checked, leaf)) {
      throw new Error("changed while read");
    }
    const data = Buffer.alloc(Number(checked.size));
    let used = 0;
    while (used < data.length) {
      const { bytesRead } = await file.read(data, used, data.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (BigInt(used) !== checked.size || !sameFile(checked, await file.stat({ bigint: true }))) {
      throw new Error("changed while read");
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, used));
  } finally {
    await file.close();
  }
}

async function directory(path: string, entry?: Dirent) {
  if (entry && isLink(entry)) throw new Error("link or reparse point, not read");
  const st = await lstat(path);
  if (isLink(st)) throw new Error("link or reparse point, not read");
  if (!st.isDirectory()) throw new Error("not a directory");
  return readdir(path, { withFileTypes: true });
}

function configPath(input: string) {
  if (!isAbsolute(input) || (windows && !/^[a-z]:[\\/]/i.test(input)) ||
      input.slice(pathParts(input).root.length).split(windows ? /[\\/]/ : "/")
        .some((part) => part === ".." || (part !== "." && windowsAlias(part)))) {
    throw new Error("expected a local absolute path without parent traversal or aliases");
  }
  return resolve(input);
}

async function rootEntries(root: string, ancestors: Map<string, Dirent[]>) {
  const chain = [root];
  while (dirname(chain[0]) !== chain[0]) chain.unshift(dirname(chain[0]));
  let entries: Dirent[] | undefined;
  let actual = chain[0];
  for (const path of chain) {
    try {
      const name = basename(path);
      let entry = entries?.find((e) => e.name === name);
      if (!entry && entries && windows) {
        const folded = entries.filter((e) => e.name.toLowerCase() === name.toLowerCase());
        if (folded.length === 1) entry = folded[0];
      }
      if (entries && !entry) throw new Error("missing or ambiguous directory entry");
      if (entry && isLink(entry)) throw new Error("link or reparse point, not read");
      if (entry) {
        if (windowsAlias(entry.name)) throw new Error("unsafe directory name");
        if (entry.name !== name) {
          const requested = await lstat(join(actual, name), { bigint: true });
          const listed = await lstat(join(actual, entry.name), { bigint: true });
          if (!requested.isDirectory() || isLink(requested) || requested.ino !== listed.ino || requested.dev !== listed.dev) {
            throw new Error("directory spelling does not match listed entry");
          }
        }
        actual = join(actual, entry.name);
      }
      entries = ancestors.get(actual) ?? await directory(actual, entry);
      ancestors.set(actual, entries);
    } catch (e) {
      throw new Error(`${quote(path)}: ${note(e)}`);
    }
  }
  return { root: actual, entries: entries! };
}

function versionOrder(installed?: string, required?: string) {
  const dotted = /^[0-9]+(?:\.[0-9]+)*$/;
  if (!installed || !required || !dotted.test(installed) || !dotted.test(required)) return "unknown order";
  const a = installed.split("."), b = required.split(".");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = (a[i] ?? "0").replace(/^0+(?=\d)/, ""), y = (b[i] ?? "0").replace(/^0+(?=\d)/, "");
    if (x !== y) return (x.length === y.length ? x < y : x.length < y.length) ? "older" : "newer";
  }
  return "equal";
}

export async function workshopLookup(config: Pick<Config, "workshopPath" | "addonsDir" | "packedPath">, input: unknown) {
  const guid = guidSchema.safeParse(input);
  if (!guid.success) return { isError: true, content: [{ type: "text" as const, text: "Expected a GUID of 16 hexadecimal ASCII characters." }] };
  const roots: [string, string | undefined][] = [
    ["Workshop", config.workshopPath],
    ...(config.addonsDir ?? "").split(",").map((dir): [string, string] => ["loose addons", dir.trim()]),
    ["packed", config.packedPath],
  ];
  const issues: string[] = [];
  const out = ["Offline: local copies only; Workshop latest not checked.", `GUID: ${guid.data}`,
    `Workshop page: https://reforger.armaplatform.com/workshop/${guid.data}`, "Loaded by a process: not checked.", "This MCP's configured roots:"];
  const copies = new Map<string, Copy[]>();
  const ancestors = new Map<string, Dirent[]>();
  const skipped = (path: string, reason: string) => issues.push(`${quote(path)}: ${reason}`);

  for (const [kind, configured] of roots) {
    if (!configured) continue;
    let root: string, entries: Dirent[];
    try {
      ({ root, entries } = await rootEntries(configPath(configured), ancestors));
    } catch (e) {
      out.push(`- ${kind} ${quote(configured)} (not scanned)`);
      skipped(configured, note(e));
      continue;
    }
    out.push(`- ${kind} ${quote(root)}`);
    for (const entry of entries) {
      const path = join(root, entry.name);
      if (isLink(entry)) {
        skipped(path, "link or reparse point, not read");
        continue;
      }
      if (!entry.isDirectory()) continue;
      if (windowsAlias(entry.name)) {
        skipped(path, "unsafe directory name, not read");
        continue;
      }
      try {
        const files = await directory(path, entry);
        const named = (file: Dirent, name: string) => windows ? file.name.toLowerCase() === name.toLowerCase() : file.name === name;
        const find = (name: string) => {
          const matching = files.filter((f) => named(f, name));
          if (matching.length > 1) {
            skipped(join(path, name), "ambiguous metadata file name, not read");
            return undefined;
          }
          return matching[0];
        };
        const read = async <T>(leaf: Dirent, limit: number, decode: (text: string) => T) => {
          const full = join(path, leaf.name);
          if (windowsAlias(leaf.name)) { skipped(full, "unsafe file name, not read"); return undefined; }
          try { return decode(await readText(full, leaf, limit)); }
          catch (e) { skipped(full, `present, metadata not read: ${note(e)}`); return undefined; }
        };
        const sd = find("ServerData.json");
        const server = sd && await read(sd, MiB, (text) => readJson(serverSchema, text));
        const projects = [];
        for (const file of files.filter((f) => /\.gproj$/i.test(f.name))) {
          const info = await read(file, MiB / 4, project);
          if (info) projects.push(info);
        }
        const id = server?.id ?? projects[0]?.guid;
        if (!id) continue;
        const suffix = /_([0-9a-f]{16})$/i.exec(entry.name)?.[1]?.toUpperCase();
        if ((suffix && suffix !== id) || projects.some((p) => p.guid !== id)) {
          skipped(path, "conflicting metadata: folder suffix or project GUID disagrees with content");
          continue;
        }
        const copy: Copy = {
          path, kind, name: server?.name ?? projects[0]?.title ?? entry.name, server,
          serverDataPresent: files.some((f) => named(f, "ServerData.json")),
        };
        if (id === guid.data) {
          const metaFile = find("meta");
          const meta = metaFile && await read(metaFile, 8 * MiB, (text) => readJson(metaSchema, text));
          const installedMeta = meta?.meta.versions?.find((v) => v.version === server?.revision.version);
          const deps = server?.revision.dependencies;
          const metaDeps = installedMeta?.dependencies;
          const names = new Map(metaDeps?.map((d) => [d.assetId, d.assetName]));
          const details: NonNullable<Copy["details"]> = {
            cachedAt: meta?.updatedAt ?? meta?.meta.updatedAt, hasMeta: !!metaFile,
            deps: deps?.map((d) => ({ ...d, assetName: d.assetName ?? names.get(d.assetId) })) ?? metaDeps ?? projects.flatMap((p) => p.deps),
            dependencySource: deps ? "ServerData.json" : metaDeps ? "installed version in meta" : ".gproj declarations only",
          };
          if (server) {
            const ending = `_${server.revision.version}_manifest.json`;
            const manifests = files.filter((f) => f.name.length > ending.length && f.name.endsWith(ending));
            if (manifests.length > 64) skipped(path, "present, metadata not read: exceeds 64 installed revision manifests");
            else if (manifests.length) {
              let total = 0, valid = true;
              for (const manifest of manifests) {
                const info = await read(manifest, MiB, (text) => readJson(manifestSchema, text));
                if (info) total += info.size;
                else valid = false;
              }
              if (!Number.isSafeInteger(total)) skipped(path, "installed revision manifest total exceeds the safe integer range");
              else if (valid) details.size = total;
            }
          }
          copy.details = details;
        }
        const list = copies.get(id) ?? [];
        list.push(copy);
        copies.set(id, list);
      } catch (e) {
        skipped(path, note(e));
      }
    }
  }

  if (out.length === 5) out.push("- none configured");
  const hits = copies.get(guid.data) ?? [];
  if (!hits.length) out.push(issues.length ? "Not found in the parts read." : "Not installed in the named roots; no local metadata for this GUID.");
  const describe = (copy: Copy) => `${copy.kind} ${quote(copy.path)}, ${quote(copy.name)}, version ${copy.server ? quote(copy.server.revision.version) : "unknown"}`;
  for (const copy of hits) {
    const details = copy.details!;
    out.push(`Present in root: ${describe(copy)}`);
    if (!copy.server) out.push(`  Identity from .gproj only; ServerData.json ${copy.serverDataPresent ? "unread" : "missing"}.`);
    out.push(`  Size (installed revision manifests): ${details.size === undefined ? "unknown" : `${details.size} bytes`}.`);
    out.push(details.cachedAt === undefined
      ? `  Cached info as of: unknown${details.hasMeta ? "" : " (meta absent)"}.`
      : `  Cached info as of: ${quote(details.cachedAt)}.`);
    out.push(`  Dependencies (${details.dependencySource}):`);
    if (!details.deps.length) out.push("  - none listed");
    for (const dep of details.deps) {
      out.push(`  - ${dep.assetId}${dep.assetName ? ` ${quote(dep.assetName)}` : ""}, required version ${dep.version ? quote(dep.version) : "unknown"}`);
      const local = copies.get(dep.assetId);
      if (!local) out.push(issues.length ? "    Not found in the parts read." : "    Missing in the named roots.");
      for (const installed of local ?? []) {
        const order = issues.length ? "unknown order (incomplete scan)" : versionOrder(installed.server?.revision.version, dep.version);
        out.push(`    ${describe(installed)}: ${order}.`);
      }
    }
  }
  if (issues.length) out.push("Skipped or incomplete evidence:", ...issues.map((s) => `- ${s}`));
  out.push(`Search verdict: ${issues.length ? "incomplete" : "complete"}.`);
  return { content: [{ type: "text" as const, text: out.join("\n") }] };
}

export function registerWorkshopLookup(server: McpServer, config: Config) {
  server.registerTool("workshop_lookup", {
    description: "Find local copies of a Workshop GUID in the configured Workshop, loose addons and packed folders. Offline, read-only.",
    inputSchema: { guid: z.string().length(16).regex(/^[0-9a-fA-F]+$/).describe("Workshop GUID, 16 hexadecimal ASCII characters") },
  }, ({ guid }) => workshopLookup(config, guid));
}
