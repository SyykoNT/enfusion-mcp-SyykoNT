import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Config } from "../config.js";
import { parse } from "../formats/enfusion-text.js";
import { makeLayer, type Layer } from "../pak/stack.js";
import { myGamesDir } from "./game-paths.js";
import { stripGuid } from "./prefab-ancestry.js";
import { forbiddenRoot, isContained, realPathOf, realSpellingOf, sameRealPath, validateProjectPath } from "./safe-path.js";

export const CRF_MARKER = join("Tools", "Validation", "validate_mission.py");
export const LOBBY_PREFAB = "Prefabs/!Systems/!Lobby/COA_Lobby.et";
export const CRF_GUID = "5EB3564A02CE294F";
export const LOBBY_GUID = "69EA43E490A50DBE";

export interface CoalitionCopy extends Layer {
  tier?: "trusted" | "data-only";
  missingMarker?: boolean;
  label: string;
}

export interface CoalitionRoots {
  crf: CoalitionCopy;
  lobby: CoalitionCopy;
  rejectedLobby?: string;
}

export const CRF_PATH_HELP =
  "CRF clone. Default: a clone in the project path (ENFUSION_DEFAULT_MOD first), then Documents\\My Games\\ArmaReforgerWorkbench\\Projects\\Coalition-Reforger-Framework (the Coalition Mission Making Guide's folder), else the Workshop copy. Must be inside the project path or that Projects folder, or be a git worktree of a CRF clone inside them.";
export const LOBBY_PATH_HELP = "COALITION-Lobby clone. Default: a clone next to CRF, else the Workshop copy. Must be inside the project path or the guide's Projects folder, or be the COALITION-Lobby folder next to a git worktree CRF (a junction works).";
export const CRF_READ_PATH_HELP = "CRF checkout. Default: the project path (ENFUSION_DEFAULT_MOD first), then the Coalition Mission Making Guide's Projects folder, else Workshop. Checkouts there and registered git worktrees of those clones are trusted if they have the validator marker. Other local copies with the CRF GUID can be inspected as data only.";
export const LOBBY_READ_PATH_HELP = "COALITION-Lobby checkout. Default: COALITION-Lobby beside CRF if its GUID matches, or a unique GUID sibling if the named folder is absent, else Workshop. Copies in the project path or guide's Projects folder and the named sibling of a trusted CRF git worktree are trusted. Other local copies with the Lobby GUID are data only.";
export const SOURCE_HELP = "Force where CRF and Lobby are read from: 'clone' (clones only) or 'workshop' (the Workshop downloads, what servers run; not with crfPath or lobbyPath). Default: a clone wins, the Workshop copy fills in.";

export const guideProjectsDir = () => join(myGamesDir(), "ArmaReforgerWorkbench", "Projects");

export function pathInside(bases: string[], p: string): string | undefined {
  for (const base of bases) {
    try {
      return validateProjectPath(base, p);
    } catch {
    }
  }
  return undefined;
}

export function worktreeMainClone(dir: string): string | undefined {
  const dirs = worktreeGitDirs(dir);
  return dirs && basename(dirs.common) === ".git" ? dirname(dirs.common) : undefined;
}

function worktreeGitDirs(dir: string): { gitdir: string; common: string } | undefined {
  try {
    const gitFile = join(dir, ".git");
    const m = /^gitdir:\s*(.+?)\s*$/.exec(readLocalFile(gitFile)?.split(/\r?\n/)[0] ?? "");
    if (!m) return undefined;
    const gitdir = resolve(dir, m[1]);
    const commonPath = readLocalFile(join(gitdir, "commondir"))?.trim();
    return commonPath ? { gitdir, common: resolve(gitdir, commonPath) } : undefined;
  } catch {
    return undefined;
  }
}

function acceptedWorktree(p: string, allowed: string[], config?: Config): string | undefined {
  if (!isAbsolute(p)) return undefined;
  let dir: string;
  try {
    dir = validateProjectPath(p, p);
  } catch {
    return undefined;
  }
  try {
    const dirs = config ? linkedGitDirs(config, realSpellingOf(dir)) : worktreeGitDirs(dir);
    if (!dirs || basename(dirs.common) !== ".git") return undefined;
    const main = dirname(dirs.common);
    const realMain = realPathOf(main);
    if (!allowed.some((base) => isContained(realPathOf(base), realMain))) return undefined;
    if (config) checkedLocalPath(config, main);
    if (!isFile(join(main, CRF_MARKER), config) || !isFile(join(dir, CRF_MARKER), config)) return undefined;
    const listed = execFileSync("git", [...(config ? ["--no-optional-locks"] : []), "-C", main, "worktree", "list", "--porcelain"], {
      encoding: "utf-8",
      windowsHide: true,
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter((l) => l.startsWith("worktree "))
      .map((l) => l.slice("worktree ".length));
    return listed.some((w) => sameRealPath(w, dir)) ? dir : undefined;
  } catch {
    return undefined;
  }
}

export function cloneCopy(dir: string): CoalitionCopy {
  return layerCopy(dir);
}

function layerCopy(dir: string, tier?: CoalitionCopy["tier"], config?: Config): CoalitionCopy {
  const name = basename(dir);
  let label: string | undefined;
  const layer = makeLayer({ id: name, guid: "", title: name, source: "loose", dir }, 0);
  if (tier === "data-only" && config) {
    const safe = (p: string) => {
      try {
        const dest = checkedLocalPath(config, validateProjectPath(dir, stripGuid(p)));
        return isContained(realPathOf(dir), realPathOf(dest));
      } catch {
        return false;
      }
    };
    const { exists, read, guidOf, list } = layer;
    layer.exists = (p) => safe(p) && exists(p);
    layer.read = (p) => safe(p) ? read(p) : null;
    layer.guidOf = (p) => safe(p + ".meta") && safe("resourceDatabase.rdb") ? guidOf(p) : undefined;
    layer.list = (p) => safe(p) ? list(p).filter(safe) : [];
  }
  return Object.defineProperty({ ...layer, tier }, "label", {
    get: () => {
      if (label) return label;
      const revision = tier === "data-only" && config ? fileRevision(config, dir) : gitRevision(dir);
      return label = tier === "data-only" ? `data-only${/^(?:not a git checkout|revision unavailable)$/.test(revision) ? ", " : " "}${revision} (${dir})`
        : `${tier ? "trusted " : ""}clone ${!tier && revision === "not a git checkout" ? "unknown" : revision} (${dir})`;
    },
    enumerable: true,
  }) as CoalitionCopy;
}

function checkedLocalPath(config: Config, path: string): string {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(path))) {
    throw new Error(`${path} must be an absolute local path, not a network share or device path.`);
  }
  if (/[:<>|?*"\x00-\x1f]/.test(process.platform === "win32" ? path.slice(2) : path)) {
    throw new Error(`${path} contains an invalid path segment.`);
  }
  const dir = validateProjectPath(path, path);
  const fold = (p: string) => process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);
  const inside = (base: string, child: string) => base.endsWith(sep) ? child.startsWith(base) : isContained(base, child);
  const profiles = [join(myGamesDir(), "ArmaReforgerWorkbench"), process.env.ENFUSION_WORKBENCH_PROFILE];
  for (const profile of profiles) {
    if (!profile) continue;
    const addons = join(profile, "addons");
    if (lstatSync(addons, { throwIfNoEntry: false })?.isSymbolicLink() &&
      (isContained(fold(addons), fold(dir)) || isContained(realPathOf(addons), realPathOf(dir)))) {
      throw new Error(`Refused ${dir}: Workbench addons link (${addons}). For a Workshop copy, use source: "workshop".`);
    }
  }
  const lexical = [config.gamePath, config.workbenchPath, config.workshopPath, join(myGamesDir(), "ArmaReforger", "addons"),
    ...(process.env.ENFUSION_FORBIDDEN_DIRS ?? "").split(",")].find((p) => p?.trim() && inside(fold(p.trim()), fold(dir)));
  const root = lexical ?? forbiddenRoot(config, dir);
  if (root || lexical) throw new Error(`Refused ${dir}: forbidden or unreadable path (${root ?? lexical}). For a Workshop copy, use source: "workshop".`);
  return dir;
}

function isFile(path: string, config?: Config): boolean {
  try {
    if (config) checkedLocalPath(config, path);
    return (config ? lstatSync(path) : statSync(path)).isFile();
  } catch {
    return false;
  }
}

function readLocalFile(path: string, config?: Config): string | undefined {
  return isFile(path, config) ? readFileSync(path, "utf8") : undefined;
}

function gitEntry(config: Config, path: string) {
  checkedLocalPath(config, path);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink() || realPathOf(path) !== gitPathKey(path)) throw new Error("Git metadata uses a link");
  return entry;
}

const gitPathKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;

function readGitFile(config: Config, path: string): string | undefined {
  const entry = gitEntry(config, path);
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error("Git metadata is not a file");
  return readFileSync(path, "utf8").trim();
}

function linkedGitDirs(config: Config, dir: string) {
  const dot = join(dir, ".git");
  if (!gitEntry(config, dot)?.isFile()) return undefined;
  const pointer = /^gitdir: ([^\r\n]+)$/.exec(readGitFile(config, dot) ?? "")?.[1];
  if (!pointer) throw new Error("Invalid gitdir");
  const gitdir = resolve(dir, pointer), parent = dirname(gitdir), common = dirname(parent);
  if (basename(parent) !== "worktrees" || basename(common) !== ".git" || !gitEntry(config, gitdir)?.isDirectory()) {
    throw new Error("Invalid worktree gitdir");
  }
  const back = readGitFile(config, join(gitdir, "gitdir"));
  const shared = readGitFile(config, join(gitdir, "commondir"));
  if (!back || !shared || gitPathKey(resolve(gitdir, back)) !== gitPathKey(dot) || gitPathKey(resolve(gitdir, shared)) !== gitPathKey(common)) {
    throw new Error("Invalid worktree metadata");
  }
  return { gitdir, common };
}

export function fileRevision(config: Config, dir: string): string {
  const hash = (s?: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(s ?? "") ? s!.slice(0, 7) : undefined;
  try {
    dir = realSpellingOf(checkedLocalPath(config, dir));
    const dot = join(dir, ".git");
    const entry = gitEntry(config, dot);
    if (!entry) return "not a git checkout";
    const linked = linkedGitDirs(config, dir);
    if (!linked && (!entry.isDirectory() || gitEntry(config, join(dot, "commondir")))) return "revision unavailable";
    const { gitdir, common } = linked ?? { gitdir: dot, common: dot };
    const read = (p: string) => readGitFile(config, p);
    const head = read(join(gitdir, "HEAD"));
    const ref = /^ref: (refs\/heads\/[^\\\s~^:?*[\x00-\x1f]+)$/.exec(head ?? "")?.[1];
    if (ref && !ref.includes("..") && !ref.split("/").some((s) => !s || s.startsWith(".") || s.endsWith("."))) {
      const packed = () => read(join(common, "packed-refs"))?.split(/\r?\n/).find((line) => line.split(" ")[1] === ref)?.split(" ")[0];
      const commit = hash(read(join(common, ref)) ?? packed());
      if (commit) return `${ref.slice("refs/heads/".length)} ${commit}`;
    } else {
      const commit = hash(head);
      if (commit) return commit;
    }
  } catch {
  }
  return "revision unavailable";
}

function addonGuid(config: Config, dir: string): string {
  try {
    const text = readLocalFile(join(dir, "addon.gproj"), config);
    if (text === undefined) return "no addon.gproj";
    const project = parse(text);
    const guids = project.type === "GameProject" ? project.properties.filter((p) => p.key === "GUID") : [];
    return guids.length === 1 && typeof guids[0].value === "string" ? guids[0].value.toUpperCase() : "no unique top-level GUID";
  } catch {
    return "unreadable addon.gproj";
  }
}

export const copyLabels = ({ crf, lobby }: CoalitionRoots): string => `CRF: ${crf.label}. Lobby: ${lobby.label}`;

export function dataOnlyReason({ crf, lobby }: CoalitionRoots): string | undefined {
  const folders = [crf, lobby].filter((c) => c.tier === "data-only").map((c) => c.root);
  return folders.length
    ? `validators run only from a trusted CRF checkout with a trusted Lobby: use the project path, the guide's Projects folder, or a registered worktree of a CRF clone there with its Lobby beside it; this folder is data-only: ${folders.join(", ")}${crf.missingMarker ? "; the CRF copy is missing Tools/Validation/validate_mission.py" : ""}`
    : undefined;
}

export function resolveCoalitionReadRoots(config: Config, crfPath?: string, lobbyPath?: string, source?: "clone" | "workshop"): CoalitionRoots {
  return resolveCoalitionRoots(config, crfPath, lobbyPath, source, true);
}

function workshopCopy(config: Config, guid: string, what: string): CoalitionCopy {
  const root = config.workshopPath;
  const name = root && existsSync(root) ? readdirSync(root).find((n) => n.toUpperCase().endsWith(`_${guid}`)) : undefined;
  if (!name) {
    throw new Error(`no ${what} Workshop copy (a folder ending in _${guid}) in ${root ?? "the Workshop folder (set ENFUSION_WORKSHOP_PATH)"}`);
  }
  const dir = join(root!, name);
  let version = "";
  try {
    version = JSON.parse(readFileSync(join(dir, "ServerData.json"), "utf-8").replace(/^﻿/, ""))?.revision?.version ?? "";
  } catch {
  }
  return { ...makeLayer({ id: name, guid, title: what, source: "workshop", dir }, 0), label: `Workshop ${version || "(version unknown)"} (${dir})` };
}

export function resolveCoalitionRoots(config: Config, crfPath?: string, lobbyPath?: string, source?: "clone" | "workshop", allowData = false): CoalitionRoots {
  if (source === "workshop") {
    if (crfPath || lobbyPath) {
      const named = [crfPath && "crfPath", lobbyPath && "lobbyPath"].filter(Boolean);
      throw new Error(`source "workshop" reads the Workshop copies, but ${named.join(" and ")} ${named.length > 1 ? "name clones" : "names a clone"}. Drop ${named.length > 1 ? "them" : "it"} or source.`);
    }
    try {
      return { crf: workshopCopy(config, CRF_GUID, "CRF"), lobby: workshopCopy(config, LOBBY_GUID, "COALITION-Lobby") };
    } catch (e) {
      throw new Error(`source "workshop": ${(e as Error).message}. Subscribe to it in the game, or drop source.`);
    }
  }
  const allowed = [config.projectPath, guideProjectsDir()];
  const clone = (p: string) => layerCopy(p, allowData ? "trusted" : undefined);
  const checked = (p: string) => allowData ? checkedLocalPath(config, p) : p;
  const trusted = (p: string) => pathInside(allowed, p);
  const data = (dir: string, guid: string, what: string) => {
    const found = addonGuid(config, dir);
    if (found !== guid) {
      throw new Error(`${what} at ${dir}: expected GUID ${guid}, found ${found}.`);
    }
    const copy = layerCopy(dir, "data-only", config);
    if (guid === CRF_GUID) copy.missingMarker = !isFile(join(dir, CRF_MARKER), config);
    return copy;
  };
  let viaWorktree = false;
  let crfCopy: CoalitionCopy;

  let crf: string | undefined;
  if (crfPath) {
    const candidate = checked(trusted(crfPath) ?? crfPath);
    crf = trusted(candidate);
    if (!crf) {
      crf = acceptedWorktree(candidate, allowed, allowData ? config : undefined);
      viaWorktree = !!crf;
    }
    if (!crf && !allowData) throw new Error(`crfPath must be inside ${allowed.join(" or ")}. A git worktree of a CRF clone inside them is also accepted.`);
    if (crf && !(allowData ? isFile(join(crf, CRF_MARKER), config) : existsSync(join(crf, CRF_MARKER)))) {
      throw new Error(`No CRF clone with Tools/Validation/validate_mission.py at ${crf}. Pass crfPath.`);
    }
    crfCopy = crf ? clone(crf) : data(candidate, CRF_GUID, "CRF");
    crf ??= candidate;
  } else {
    const children = existsSync(config.projectPath)
      ? readdirSync(config.projectPath, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name).sort()
      : [];
    const order = config.defaultMod && children.includes(config.defaultMod) ? [config.defaultMod, ...children] : children;
    const hasCrf = (dir: string) => {
      try { return allowData ? isFile(join(checked(dir), CRF_MARKER), config) : existsSync(join(dir, CRF_MARKER)); }
      catch { return false; }
    };
    const name = order.find((n) => hasCrf(join(config.projectPath, n)));
    const guide = join(guideProjectsDir(), "Coalition-Reforger-Framework");
    crf = name ? join(config.projectPath, name) : hasCrf(guide) ? guide : undefined;
    const noClone = `No CRF clone with Tools/Validation/validate_mission.py under ${allowed.join(" or ")}`;
    try {
      if (!crf && source === "clone") throw new Error(`${noClone}. Pass crfPath, or clone CRF as the Coalition Mission Making Guide shows.`);
      crfCopy = crf ? clone(crf) : workshopCopy(config, CRF_GUID, "CRF");
    } catch (e) {
      if (source === "clone") throw e;
      throw new Error(`${noClone}, and ${(e as Error).message}. Clone CRF as the Coalition Mission Making Guide shows, or pass crfPath.`);
    }
  }

  let lobby = crf && join(dirname(crf), "COALITION-Lobby");
  let rejectedLobby: string | undefined;
  if (allowData && (lobbyPath || lobby)) {
    const named = lobby;
    lobby = checked(lobbyPath ? trusted(lobbyPath) ?? lobbyPath : lobby!);
    const beside = viaWorktree && !!named && sameRealPath(lobby, named);
    if (existsSync(lobby)) {
      const lobbyTrusted = !!trusted(lobby) || beside;
      const found = !lobbyPath ? addonGuid(config, lobby) : undefined;
      if (lobbyPath || found === LOBBY_GUID) {
        return { crf: crfCopy, lobby: lobbyTrusted ? clone(lobby) : data(lobby, LOBBY_GUID, "COALITION-Lobby") };
      }
      rejectedLobby = `COALITION-Lobby not found next to ${crf}: ${lobby} has ${found} (expected GUID ${LOBBY_GUID})`;
    } else if (!lobbyPath && crf) {
      const parent = checked(dirname(crf));
      const matches = readdirSync(parent, { withFileTypes: true })
        .filter((e) => e.isDirectory() || e.isSymbolicLink())
        .map((e) => join(parent, e.name))
        .filter((p) => {
          try { return checked(p) !== crf && addonGuid(config, p) === LOBBY_GUID; }
          catch { return false; }
        });
      if (matches.length > 1) throw new Error(`Multiple Lobby siblings: ${matches.sort().join(", ")}. Pass lobbyPath.`);
      if (matches[0]) return { crf: crfCopy, lobby: trusted(matches[0]) ? clone(matches[0]) : data(matches[0], LOBBY_GUID, "COALITION-Lobby") };
    }
  }
  if (lobbyPath && !allowData) {
    const beside = viaWorktree && isAbsolute(lobbyPath) && pathInside([lobbyPath], lobbyPath) && sameRealPath(lobbyPath, lobby!);
    const given = pathInside(allowed, lobbyPath) ?? (beside ? resolve(lobbyPath) : undefined);
    if (!given) throw new Error(`lobbyPath must be inside ${allowed.join(" or ")}. The COALITION-Lobby folder next to a git worktree CRF is also accepted.`);
    lobby = given;
  }
  if (!rejectedLobby && lobby && existsSync(lobby)) return { crf: crfCopy, lobby: cloneCopy(lobby) };
  const notFound = rejectedLobby ?? `COALITION-Lobby not found ${lobbyPath ? `at ${lobby}` : crf ? `next to ${crf}` : "as a clone"}`;
  const labelMissing = () => allowData ? ` CRF: ${crfCopy.label}. Lobby: unavailable.` : "";
  if (lobbyPath || source === "clone") {
    throw new Error(`${notFound}. Clone it beside CRF (CI checks out CoalitionArma/COALITION-Lobby@release) or pass lobbyPath.${labelMissing()}`);
  }
  try {
    const copy = workshopCopy(config, LOBBY_GUID, "COALITION-Lobby");
    if (rejectedLobby) copy.label += `. ${rejectedLobby}.`;
    return { crf: crfCopy, lobby: copy, ...(rejectedLobby && { rejectedLobby }) };
  } catch (e) {
    throw new Error(`${notFound}, and ${(e as Error).message}. Clone it beside CRF or subscribe to it in the game.${labelMissing()}`);
  }
}

export function gitRevision(dir: string): string {
  if (!existsSync(join(dir, ".git"))) return "not a git checkout";
  const git = (...args: string[]) =>
    execFileSync("git", ["--no-optional-locks", "-C", dir, ...args], {
      encoding: "utf-8",
      windowsHide: true,
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    return [git("branch", "--show-current"), git("rev-parse", "--short", "HEAD")].filter(Boolean).join(" ");
  } catch {
    return "not a git checkout";
  }
}
