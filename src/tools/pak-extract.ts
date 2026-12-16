import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import { closeSync, ftruncateSync, lstatSync, mkdirSync, openSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { MCP_HOME, type Config } from "../config.js";
import { stripGuid } from "../formats/config-override.js";
import { HeldError, hold, holdBelow } from "../utils/held-files.js";
import { findGproj, protectedAddonOf, resolveWriteAddon } from "../utils/game-paths.js";
import { liveWriteRefusal } from "../utils/lane-acting.js";
import { forbiddenRoot, isContained, realSpellingOf, validateProjectPath } from "../utils/safe-path.js";
import { gameSource, pathAndAddon } from "./game-read.js";
import { MAX_PAK_ENTRY_BYTES } from "../pak/vfs.js";
import { recoveredLine } from "./asset-search.js";

export const EXTRACT_ROOT = join(MCP_HOME, "scratch", "extract");

const BAD_CHARS = /[<>:"|?*]/;

const IS_WINDOWS = process.platform === "win32";

function driveLetterPath(p: string): string {
  if (!IS_WINDOWS) return p;
  const body = /^\\\\[?.]\\[A-Za-z]:\\/.test(p) ? p.slice(4) : p;
  if (!/^[A-Za-z]:[\\/]/.test(body)) throw new Error(`Refused: "${p}" is not a drive letter path (UNC paths and other device paths are not accepted).`);
  return body;
}

function destinationFor(config: Config, scratch: string, home: string, outPath: string | undefined, defaultRel: string): { dest: string; scratch: boolean } {
  const abs = !!outPath && isAbsolute(outPath);
  const rel = abs ? driveLetterPath(outPath) : outPath || defaultRel;
  if (BAD_CHARS.test(abs ? rel.slice(parse(rel).root.length) : rel)) throw new Error(`"${rel}" has characters a file name cannot hold (< > : " | ? *).`);
  if (abs) for (const segment of rel.slice(parse(rel).root.length).split(/[/\\]+/)) validateProjectPath(scratch, segment);
  const dest = abs ? resolve(rel) : validateProjectPath(scratch, rel);

  const prot = protectedAddonOf(config, dest);
  if (prot) throw new Error(`Refused: ${dest} is inside the protected addon ${prot} (ENFUSION_PROTECTED_ADDONS).`);
  if (within(scratch, dest) && sameSpelling(scratch, dest)) return { dest, scratch: true };
  const real = join(realSpellingOf(dirname(dest)), basename(dest));
  if (IS_WINDOWS && !/^[a-z]:[\\/]/i.test(real)) throw new Error(`Refused: ${dest} resolves to ${real}, which is not a drive letter path (a network share or device).`);
  if (!linked(home, scratch) && isContained(realSpellingOf(scratch), real)) return { dest: join(scratch, relative(realSpellingOf(scratch), real)), scratch: true };
  const forbidden = forbiddenRoot(config, dest);
  if (forbidden) throw new Error(`Refused: ${dest} is inside ${forbidden} (game or Tools install, Workshop cache, or ENFUSION_FORBIDDEN_DIRS).`);

  let addonRoot = dirname(real);
  while (!findGproj(addonRoot)) {
    const up = dirname(addonRoot);
    if (up === addonRoot) throw new Error(`Refused: ${dest} resolves to ${real}, outside the scratch folder and inside no addon (no .gproj above it).`);
    addonRoot = up;
  }
  const target = resolveWriteAddon(config, { projectPath: addonRoot });
  if ("error" in target) throw new Error(target.error);
  return { dest: real, scratch: false };
}

const within = (dir: string, p: string) => {
  const rel = relative(dir, p);
  return !!rel && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
};

const sameSpelling = (dir: string, p: string) => {
  const a = resolve(dir);
  const b = resolve(p).slice(0, a.length);
  if (a === b) return true;
  const id = (path: string) => {
    const st = statSync(path, { bigint: true, throwIfNoEntry: false });
    return st && `${st.dev}:${st.ino}`;
  };
  const one = id(a);
  return one !== undefined && one === id(b);
};

const linked = (home: string, dir: string) => {
  for (let d = resolve(dir); within(home, d); d = dirname(d)) {
    if (lstatSync(d, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
  }
  return false;
};

async function createHeld(dest: string, home: string | undefined, bytes: Buffer): Promise<void> {
  const { dir, held } = home ? await holdBelow(home, relative(home, dirname(dest)).split(sep)) : { dir: dirname(dest), held: (await hold(dirname(dest), { create: true, pin: true }))! };
  try {
    if (process.platform !== "win32") createExclusive(join(dir, basename(dest)), bytes);
    else if (!(await held.create(basename(dest), bytes))) throw new Error(`Refused: ${dest} already exists; pak_extract never overwrites.`);
  } catch (e) {
    if (e instanceof HeldError && e.unsure) throw new Error(`Whether ${dest} was written is not known: ${e.message}. Look there before trying again.`);
    throw e;
  } finally {
    await held.release();
  }
}

export function createExclusive(dest: string, bytes: Buffer): void {
  mkdirSync(dirname(dest), { recursive: true });
  let fd: number;
  try {
    fd = openSync(dest, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Refused: ${dest} already exists; pak_extract never overwrites.`);
    throw e;
  }
  try {
    writeFileSync(fd, bytes);
  } catch (e) {
    try {
      ftruncateSync(fd, 0);
    } catch {
    }
    throw new Error(`Writing ${dest} failed (${e instanceof Error ? e.message : String(e)}); an incomplete file may be left there.`);
  } finally {
    closeSync(fd);
  }
}

const exists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

export function registerPakExtract(server: McpServer, config: Config, scratch = EXTRACT_ROOT, home = scratch === EXTRACT_ROOT ? MCP_HOME : dirname(scratch)): void {
  server.registerTool(
    "pak_extract",
    {
      description:
        "Save one file from the base game data (loose files and .pak archives), or with addon from one addon's own files, to disk with its bytes unchanged " +
        "(any type: text, .xob, .edds ...). Replies with the saved path, size, SHA-256 and the resource GUID when known. " +
        "Default destination: the MCP scratch folder (scratch/extract/<addon ID or game>/<path> under the MCP data folder). " +
        "outPath names the file to write: relative to that scratch folder, or absolute inside it or inside one of your own loose addons. " +
        "Never overwrites: an existing file, the game, Tools, Workshop caches, protected addons and any path leading out through a junction are refused.",
      inputSchema: {
        path: z.string().describe("Path within the game data: relative, {GUID}path, $Addon:path (sets addon) or an absolute path inside an addon folder (e.g. 'Configs/Example.conf')"),
        addon: z.string().optional().describe("Take the file from this addon's own layer instead of the base game: Workshop folder name, project folder, ID, GUID or 'vanilla'"),
        outPath: z.string().optional().describe("File to create: relative to the scratch extract folder, or absolute inside the scratch folder or one of your own addons"),
      },
    },
    async (args) => {
      const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true as const });
      const form = pathAndAddon(args.path, args.addon, config.gamePath);
      if (typeof form === "string") return refuse(form);
      const { path: rawPath, addon } = form, { outPath } = args;
      try {
        let subPath = stripGuid(rawPath).replace(/\\/g, "/");
        if (subPath.split("/").includes("..") || isAbsolute(subPath) || BAD_CHARS.test(subPath)) {
          return refuse(`Refused: "${rawPath}" is not a path inside the game data (no '..', absolute paths or : < > " | ? *).`);
        }
        let game = gameSource(config, addon);
        if (!game) return refuse(`Base game not found at ${config.gamePath}. Set ENFUSION_GAME_PATH or ensure Arma Reforger is installed.`);
        let src = subPath ? game.readSource(subPath) : null;
        const meta = subPath.toLowerCase().endsWith(".meta");
        let r = src && !("dir" in src && /^\w+$/.test(subPath)) ? null : game.recover(meta ? rawPath.slice(0, -5) : rawPath);
        const wrong = src || r ? game.misnamed(rawPath, r?.path ?? (meta ? subPath.slice(0, -5) : subPath)) : null;
        if (wrong && typeof wrong !== "string") r = wrong;
        if (r) {
          subPath = meta ? `${r.path}.meta` : r.path;
          r = { ...r, path: subPath };
          if (!addon && r.layer) game = gameSource(config, undefined, r.layer)!;
          src = game.readSource(subPath);
        }
        if (!src && !subPath) return refuse(game.noFile(rawPath.slice(1, 17).toUpperCase()));
        if (!src) return refuse(`File not found: ${subPath}${game.near(meta ? subPath.slice(0, -5) : subPath)}`);
        if ("path" in src && src.path !== subPath) {
          r ??= { path: src.path, label: "", shadowed: [], why: "the same path in another case" };
          subPath = src.path;
        }
        if ("dir" in src) return refuse(`"${subPath}" is a directory; pak_extract saves one file. Use game_browse to list its contents.`);
        if (src.size > MAX_PAK_ENTRY_BYTES) return refuse(`Refused: ${subPath} is ${src.size} bytes, over the ${MAX_PAK_ENTRY_BYTES} byte limit of one extract. Nothing was read or written.`);

        const { dest, scratch: inScratch } = destinationFor(config, scratch, home, outPath, `${(game.id ?? "game").replace(/[^\w-]/g, "_") || "addon"}/${subPath}`);
        if (exists(dest)) return refuse(`Refused: ${dest} already exists; pak_extract never overwrites.`);
        const live = liveWriteRefusal(config, dirname(dest), dest);
        if (live) return refuse(`${live} Nothing was written.`);
        const bytes = src.read();
        const others = [...(typeof wrong === "string" ? [wrong] : []), ...game.others(subPath)];
        await createHeld(dest, inScratch ? home : undefined, bytes);

        const guid = game.guidOf(subPath);
        return {
          content: [{
            type: "text" as const,
            text:
              (r ? `${recoveredLine(rawPath, r)}\n` : "") +
              others.map((line) => `${line}\n`).join("") +
              `Saved: ${realpathSync.native(dest)}\n` +
              `Size: ${bytes.length} bytes\n` +
              `SHA-256: ${createHash("sha256").update(bytes).digest("hex")}\n` +
              `Source: ${game.id ? src.from : "base game"}` +
              (guid ? `\nGUID: {${guid}}${subPath}` : ""),
          }],
        };
      } catch (e) {
        return refuse(e instanceof Error ? e.message : String(e));
      }
    }
  );
}
