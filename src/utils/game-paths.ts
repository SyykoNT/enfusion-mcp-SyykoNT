import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { resolve, join, sep, basename, dirname, isAbsolute, relative, posix, win32, type PlatformPath } from "node:path";
import type { Config } from "../config.js";
import { readGproj } from "../workbench/cli.js";
import { resolveAddonTarget } from "../pak/stack.js";
import { getProperty, parse } from "../formats/enfusion-text.js";
import { FORBIDDEN_HINT, forbiddenReason, forbiddenRoot, realPathOf, realSpellingOf } from "./safe-path.js";
import { STOCK_WORKBENCH_EXE } from "./workbench-image.js";

let shellDocs: string | null | undefined;
function shellDocuments(): string | null {
  if (shellDocs !== undefined) return shellDocs;
  shellDocs = null;
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders", "/v", "Personal"], {
      encoding: "utf-8", windowsHide: true, timeout: 5_000, stdio: ["ignore", "pipe", "ignore"],
    });
    const raw = /Personal\s+REG_(?:EXPAND_)?SZ\s+(.+)/.exec(out)?.[1]?.trim();
    if (raw) shellDocs = raw.replace(/%([^%]+)%/g, (m, v: string) => process.env[v] ?? m);
  } catch {
  }
  return shellDocs;
}

export function myGamesDir(documents: string | null = shellDocuments()): string {
  const home = homedir();
  let profile = "";
  try {
    profile = userInfo().homedir;
  } catch {
  }
  const rel = documents && profile ? relative(profile, documents) : "";
  const docs = documents && rel && !rel.startsWith("..") && !isAbsolute(rel) ? join(home, rel) : documents;
  const dirs = [...(docs ? [join(docs, "My Games")] : []), join(home, "Documents", "My Games"), join(home, "OneDrive", "Documents", "My Games")];
  return dirs.find((d) => existsSync(join(d, "ArmaReforgerWorkbench")) || existsSync(join(d, "ArmaReforger"))) ?? join(home, "Documents", "My Games");
}

export function resolveGameDataPath(gamePath: string): string | null {
  const dataPath = join(gamePath, "addons", "data");
  if (existsSync(dataPath)) return dataPath;
  const addonsPath = join(gamePath, "addons");
  if (existsSync(addonsPath)) return addonsPath;
  return null;
}

export function findLooseFile(gameDataPath: string, relativePath: string): string | null {
  const direct = join(gameDataPath, relativePath);
  if (existsSync(direct)) return direct;

  if (!/^data\d*[\\/]/i.test(relativePath)) {
    try {
      const entries = readdirSync(gameDataPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^data/i.test(entry.name)) continue;
        const candidate = join(gameDataPath, entry.name, relativePath);
        if (existsSync(candidate)) return candidate;
      }
    } catch {
    }
  }

  return null;
}

export function resolveAddonDir(projectPath: string, modName?: string): string | null {
  if (modName) {
    const base = resolve(projectPath);
    const dir = resolve(base, modName);
    if (dir !== base && !dir.startsWith(base + sep)) return null;
    return existsSync(dir) ? dir : null;
  }
  try {
    const entries = readdirSync(projectPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = join(projectPath, entry.name);
      if (findGproj(dir)) return dir;
    }
  } catch {
  }
  return null;
}

export function isProtectedAddon(config: Config, gproj: string): boolean {
  return ownProtected(config, gproj) || protectedAddonOf(config, gproj) !== null;
}

function ownProtected(config: Config, gproj: string): boolean {
  const dir = dirname(gproj);
  let all = [gproj];
  try {
    all = [gproj, ...readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isDirectory() && /\.gproj$/i.test(e.name)).map((e) => join(dir, e.name))];
  } catch {
  }
  const values = [...all.flatMap(gprojIds), basename(dir), basename(realFolder(dir) ?? "")];
  return (config.protectedAddons ?? []).some((p) => values.some((v) => v && v.toLowerCase() === p.toLowerCase()));
}

function gprojIds(gproj: string): string[] {
  const { id, guid } = readGproj(gproj);
  try {
    const node = parse(readFileSync(gproj, "utf-8"));
    return [id, guid, ...["ID", "GUID"].map((k) => getProperty(node, k)).filter((v): v is string => typeof v === "string")];
  } catch {
    return [id, guid];
  }
}

export const UNLISTED = " <cannot be listed>";

export function protectedAddonOf(config: Config, path: string): string | null {
  if (!config.protectedAddons?.length) return null;
  let real = path;
  try {
    real = realSpellingOf(path);
  } catch {
  }
  return nearestProtected(config, path) ?? nearestProtected(config, real);
}

function nearestProtected(config: Config, path: string): string | null {
  for (let d = dirname(resolve(path)); ; d = dirname(d)) {
    let g: string | undefined;
    try {
      g = readdirSync(d, { withFileTypes: true }).find((e) => !e.isDirectory() && /\.gproj$/i.test(e.name))?.name;
    } catch (e) {
      if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return `${d}${UNLISTED}`;
    }
    if (g && ownProtected(config, join(d, g))) return d;
    if (dirname(d) === d) return null;
  }
}

export function containsReal(root: string, dir: string, path: Pick<PlatformPath, "relative" | "join" | "sep">): boolean {
  const r = path.relative(root, dir);
  return r !== ".." && !r.startsWith(".." + path.sep) && path.join(root, r) === dir;
}

export function realFolder(p: string): string | undefined {
  try {
    return statSync(p).isDirectory() ? realpathSync.native(p) : undefined;
  } catch {
    return undefined;
  }
}

export function holds(root: string, dir: string): boolean {
  const [r, d] = [realFolder(root), realFolder(dir)];
  return r !== undefined && d !== undefined && containsReal(r, d, process.platform === "win32" ? win32 : posix);
}

export function resolveWriteAddon(
  config: Config,
  { projectPath, modName }: { projectPath?: string; modName?: string }
): { dir: string; gproj: string } | { error: string } {
  let dir: string;
  if (projectPath) {
    dir = resolve(projectPath);
  } else if (modName) {
    try {
      dir = resolveAddonTarget(config, modName).root;
    } catch (e) {
      return { error: `modName ${(e as Error).message}. For an addon elsewhere (for example a test addon folder) pass projectPath.` };
    }
  } else {
    return {
      error: `No target addon. Pass modName (a folder under ${config.projectPath}) or projectPath (an addon root). Writes never default to ENFUSION_DEFAULT_MOD.`,
    };
  }

  const root = forbiddenRoot(config, dir);
  if (root) {
    return { error: `Refused: ${dir} ${forbiddenReason(dir, root, FORBIDDEN_HINT)}. Copy what you need into your own addon.` };
  }
  if (realPathOf(dir) === realPathOf(config.projectPath)) {
    return { error: `Refused: ${dir} is the projects folder, not an addon. Pass modName or projectPath of one addon.` };
  }
  const gproj = findGproj(dir);
  if (!gproj) return { error: `Not an addon: ${dir} has no .gproj.` };

  if (isProtectedAddon(config, gproj)) {
    return { error: `Refused: ${basename(dir)} (GUID ${readGproj(gproj).guid || "unknown"}) is protected (ENFUSION_PROTECTED_ADDONS). Use a test addon.` };
  }
  if (config.writeRoots?.length && !config.writeRoots.some((root) => holds(root, dir))) {
    return { error: `Refused: ${dir} is outside every folder in writeRoots of profile "${config.profile}" (ENFUSION_PROFILES_FILE).` };
  }
  return { dir, gproj };
}

const WORKBENCH_SUBDIR = "Workbench";

export function findWorkbenchExe(workbenchPath: string): string | null {
  const subPath = join(workbenchPath, WORKBENCH_SUBDIR, STOCK_WORKBENCH_EXE);
  if (existsSync(subPath)) return subPath;

  const rootPath = join(workbenchPath, STOCK_WORKBENCH_EXE);
  if (existsSync(rootPath)) return rootPath;

  return null;
}

export function findGproj(dir: string): string | null {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory() && /\.gproj$/i.test(e.name)) {
        return join(dir, e.name);
      }
    }
  } catch {
  }
  return null;
}
