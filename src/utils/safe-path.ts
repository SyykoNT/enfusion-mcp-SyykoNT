import { existsSync, lstatSync, readdirSync, realpathSync, type Dirent } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Config } from "../config.js";
import { findGproj, myGamesDir, protectedAddonOf } from "./game-paths.js";
import { liveWriteRefusal } from "./lane-acting.js";

export function validateFilename(name: string): void {
  if (!name || name.trim().length === 0) {
    throw new Error("Filename must not be empty");
  }

  if (name.includes("..")) {
    throw new Error("Filename must not contain '..'");
  }

  if (/[/\\]/.test(name)) {
    throw new Error("Filename must not contain path separators (/ or \\)");
  }

  if (/[<>:"|?*]/.test(name)) {
    throw new Error("Filename contains invalid characters");
  }

  if (RESERVED_DEVICE_NAME.test(name)) {
    throw new Error(`Filename uses reserved name: ${name}`);
  }

  if (/[. ]$/.test(name)) {
    throw new Error(
      `Filename must not end with a dot or space: "${name}". Windows silently strips these, which would overwrite a different file than the one named`
    );
  }
}

const RESERVED_DEVICE_NAME = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9]|LPT[0-9])(\.|$)/i;

export function validateEnforceIdentifier(name: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(
      "Must be a valid Enforce identifier (letters, digits, underscores only, must start with a letter or underscore)"
    );
  }
}

export function ancestorGproj(parent: string, strict = false): string | null {
  for (let dir = resolve(parent); ; dir = dirname(dir)) {
    const project = strict
      ? readdirSync(dir, { withFileTypes: true })
        .find(e => !e.isDirectory() && /\.gproj$/i.test(e.name))?.name
      : findGproj(dir);
    if (project) return strict ? join(dir, project) : project;
    if (dirname(dir) === dir) return null;
  }
}

export function isContained(normalizedBase: string, resolved: string): boolean {
  return resolved === normalizedBase || resolved.startsWith(normalizedBase.endsWith(sep) ? normalizedBase : normalizedBase + sep);
}

export function realPathOf(p: string): string {
  const real = realSpellingOf(p);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

export function realSpellingOf(p: string): string {
  const rest: string[] = [];
  let cur = resolve(p);
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...rest);
    } catch (e) {
      const parent = dirname(cur);
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || parent === cur) throw e;
      rest.unshift(basename(cur));
      cur = parent;
    }
  }
}

export function sameRealPath(a: string, b: string, whenUnreadable = false): boolean {
  try {
    return realPathOf(a) === realPathOf(b);
  } catch {
    return whenUnreadable;
  }
}

function isDrivePath(real: string): boolean {
  return process.platform !== "win32" || /^[a-z]:[\\/]/.test(real);
}

export function danglingLink(p: string): boolean {
  for (let c = resolve(p); ; c = dirname(c)) {
    try {
      realpathSync.native(c);
      return false;
    } catch {
    }
    try {
      lstatSync(c);
      return true;
    } catch {
    }
    if (dirname(c) === c) return false;
  }
}

export const FORBIDDEN_HINT = " (game or Tools install, Workshop cache, or ENFUSION_FORBIDDEN_DIRS)";

export function forbiddenReason(path: string, root: string, hint = ""): string {
  if (root === path) {
    try {
      if (isDrivePath(realPathOf(path))) return `is inside ${root}${hint}`;
    } catch {
    }
    return "is a network share or device path, or cannot be read";
  }
  return `is inside ${root}${hint}`;
}

export function inHandlerFolder(p: string): boolean {
  const folded = p.split(/[\\/]+/).map((s) => s.split(":")[0].replace(/[. ]+$/, "")).join("/");
  return /\/scripts\/workbenchgame\/enfusionmcp(\/|$)/i.test(folded);
}

export function assertWritable(config: Config, addonDir: string, ...dests: string[]): void {
  for (const dest of dests) {
    let real: string;
    let base: string;
    try {
      real = realPathOf(dest);
      base = realPathOf(addonDir);
    } catch {
      throw new Error(`Refused: ${dest} cannot be read, so where a write would land is unknown. Nothing was written.`);
    }
    if (danglingLink(dest)) throw new Error(`Refused: ${dest} goes through a link that leads nowhere, so where a write would land is unknown. Nothing was written.`);
    const at = `Refused: ${dest} leads to ${real}`;
    if (!isDrivePath(real)) throw new Error(`${at}, a network share or device path. Nothing was written.`);
    const root = forbiddenRoot(config, dest);
    if (root) throw new Error(`${at}, which ${forbiddenReason(dest, root, FORBIDDEN_HINT)}. Nothing was written.`);
    if (!isContained(base, real)) throw new Error(`${at}, outside the addon ${addonDir}. Nothing was written.`);
    const prot = protectedAddonOf(config, dest);
    if (prot) throw new Error(`${at}, inside the protected addon ${prot} (ENFUSION_PROTECTED_ADDONS). Nothing was written.`);
    if (config.profile !== undefined && (inHandlerFolder(resolve(dest)) || inHandlerFolder(real))) {
      throw new Error(`Refused: ${dest} is in the MCP handler folder, which a profile session never writes. Nothing was written.`);
    }
  }
  const live = liveWriteRefusal(config, addonDir, ...dests);
  if (live) throw new Error(`${live} Nothing was written.`);
}

export function forbiddenRoots(config: Config): string[] {
  const roots = [
    config.gamePath,
    config.workbenchPath,
    join(myGamesDir(), "ArmaReforger", "addons"),
    join(myGamesDir(), "ArmaReforgerWorkbench", "addons"),
    config.workshopPath,
    ...(process.env.ENFUSION_WORKBENCH_PROFILE ? [join(process.env.ENFUSION_WORKBENCH_PROFILE, "addons")] : []),
    ...(process.env.ENFUSION_FORBIDDEN_DIRS ?? "").split(","),
  ];
  return roots.map((r) => r?.trim()).filter((r): r is string => !!r);
}

export function forbiddenRoot(config: Config, path: string): string | null {
  let target: string;
  try {
    target = realPathOf(path);
  } catch {
    return path;
  }
  if (!isDrivePath(target)) return path;
  const profile = process.env.ENFUSION_WORKBENCH_PROFILE;
  const wbAddons = [join(myGamesDir(), "ArmaReforgerWorkbench", "addons"), ...(profile ? [join(profile, "addons").trim()] : [])];
  const denied = (process.env.ENFUSION_FORBIDDEN_DIRS ?? "").split(",").filter((d) => d.trim());
  for (const root of forbiddenRoots(config)) {
    let real: string;
    try {
      real = realPathOf(root);
    } catch {
      continue;
    }
    if (!isContained(real, target)) continue;
    if (wbAddons.includes(root) && isRealPath(config.projectPath, real) && !denied.some((d) => isRealPath(d, real))) {
      const top = join(real, relative(real, target).split(sep)[0]);
      if (top !== real && existsSync(join(top, "ServerData.json"))) return top;
      continue;
    }
    return root;
  }
  return workshopDownload(config, target);
}

function workshopDownload(config: Config, target: string): string | null {
  const tops = [config.projectPath, ...(config.addonsDir ?? "").split(",")].filter((p): p is string => !!p?.trim()).map((p) => {
    try {
      return realPathOf(p.trim());
    } catch {
      return "";
    }
  });
  for (let d = target; ; d = dirname(d)) {
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(d, { withFileTypes: true }).filter((n) => !n.isDirectory());
    } catch {
    }
    const lower = entries.map((n) => n.name.toLowerCase());
    if (lower.includes("serverdata.json") && lower.some((n) => n.endsWith(".gproj") || n === "data.pak")) return d;
    if (entries.some((n) => n.isFile() && n.name.toLowerCase().endsWith(".gproj"))) return null;
    if (dirname(d) === d || tops.includes(d)) return null;
  }
}

function isRealPath(p: string | undefined, real: string): boolean {
  try {
    return !!p && realPathOf(p.trim()) === real;
  } catch {
    return false;
  }
}

export function safePath(basePath: string, ...segments: string[]): string {
  for (const seg of segments) {
    validateFilename(seg);
  }

  const normalizedBase = resolve(basePath);
  const resolved = resolve(normalizedBase, ...segments);

  if (!isContained(normalizedBase, resolved)) {
    throw new Error("Path traversal not allowed: resolved path is outside project");
  }

  return resolved;
}

export function validateProjectPath(basePath: string, subPath: string): string {
  if (subPath.includes("..")) {
    throw new Error("Path traversal not allowed: '..' segments are blocked");
  }

  for (const segment of subPath.split(/[/\\]+/)) {
    if (segment === "" || segment === ".") continue;
    if (RESERVED_DEVICE_NAME.test(segment)) {
      throw new Error(`Path segment uses a reserved device name: "${segment}"`);
    }
    if (/[. ]$/.test(segment)) {
      throw new Error(
        `Path segment must not end with a dot or space: "${segment}". Windows strips these, so the write would land on a different path than requested`
      );
    }
  }

  const normalizedBase = resolve(basePath);
  const resolved = resolve(normalizedBase, subPath);

  if (!isContained(normalizedBase, resolved)) {
    throw new Error("Path traversal not allowed: resolved path is outside project");
  }

  return resolved;
}
