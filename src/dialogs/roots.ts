import { lstatSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import type { Config } from "../config.js";
import { findGproj, resolveWriteAddon } from "../utils/game-paths.js";
import { assertWritable, validateProjectPath } from "../utils/safe-path.js";
import type { RootCheck } from "./policy.js";

const DRIVE = /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/g;
const FILE_END = /\.[A-Za-z0-9]{1,6}(?![A-Za-z0-9_\\/])/g;
const SLASH = /[\\/]/;
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[<>"|?*\u0000-\u001f]/;
const ADDON_FORM = /\$[A-Za-z0-9_.-]+:/;

const MAX_READ = 20_000;

export function namedFile(text: string): { path: string } | { problem: string } {
  const no = (problem: string) => ({ problem });
  if (text.length > MAX_READ) return no("the dialog text is over 20,000 characters, too long to be read for a path");
  if (ADDON_FORM.test(text)) return no("the dialog text has a $name: addon path, which is never checked or touched");
  if (text.includes("\\\\")) return no("the dialog text has two backslashes in a row (a share, device or doubled separator), which is never read as a path");
  const drives = [...text.matchAll(DRIVE)];
  const ends = [...text.matchAll(FILE_END)];
  if (drives.length !== 1) return no(drives.length ? "the dialog text has more than one drive path start, so it does not name one file" : "the dialog text names no absolute file path, so no write root can be checked");
  if (ends.length !== 1) return no(ends.length ? "the dialog text has more than one file name ending (a dot and an extension), so it does not name one file" : "the dialog text has no file name ending (a dot and an extension), so no file can be checked");
  const start = drives[0].index;
  const end = ends[0].index + ends[0][0].length;
  if (ends[0].index < start) return no("the file name ending comes before the drive path start, so no file can be checked");
  const after = text.slice(end);
  if (SLASH.test(text.slice(0, start)) || SLASH.test(after)) return no("the dialog text has a slash or backslash outside the one drive path, so a second or rooted path cannot be ruled out");
  if (after.includes(":")) return no("the dialog text has a colon after the file name, which could name an alternate data stream");
  const path = text.slice(start, end);
  if (FORBIDDEN.test(path) || path.indexOf(":", 2) >= 0) return no("the path has a character Windows forbids in a name");
  return { path };
}

function addonOf(file: string): string | undefined {
  for (let d = dirname(resolve(file)); ; d = dirname(d)) {
    if (findGproj(d)) return d;
    if (dirname(d) === d) return undefined;
  }
}

export function writeRootCheck(config: Config): RootCheck {
  return (text) => {
    const named = namedFile(text);
    if ("problem" in named) return { ok: false, why: named.problem };
    const file = named.path;
    try {
      if (!lstatSync(file).isFile()) return { ok: false, why: `${file} is not a regular file, so it is not a file this dialog can register` };
    } catch (e) {
      return { ok: false, why: `${file} does not exist or cannot be checked (${e instanceof Error ? e.message : String(e)}), so it is not a file this dialog can register` };
    }
    try {
      const dir = addonOf(file);
      if (!dir) throw new Error(`${file} is not inside an addon (no .gproj above it)`);
      const addon = resolveWriteAddon(config, { projectPath: dir });
      if ("error" in addon) throw new Error(addon.error);
      validateProjectPath(addon.dir, relative(addon.dir, file));
      assertWritable(config, addon.dir, file);
    } catch (e) {
      return { ok: false, why: `${e instanceof Error ? e.message : String(e)}` };
    }
    return { ok: true };
  };
}
