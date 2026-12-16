import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { homeReplace } from "../utils/held-files.js";
import { rewriteFile } from "../utils/rewrite-file.js";
import type { Config } from "../config.js";
import { myGamesDir } from "../utils/game-paths.js";
import { workbenchProfileDir } from "../workbench/cli.js";

export type SettingsSnapshot = Record<string, string[]>;

export const profileRoots = (config: Config): string[] => [
  config.workshopPath ? dirname(config.workshopPath) : join(myGamesDir(), "ArmaReforger"),
  workbenchProfileDir(config),
];

const readNames = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

export function settingsFiles(roots: string[]): string[] {
  const files = new Set<string>();
  for (const root of roots) {
    const save = join(root, "profile", ".save");
    for (const name of readNames(save)) {
      const dir = name.toLowerCase() === "settings" ? join(save, name) : join(save, name, "settings");
      for (const f of readNames(dir).filter((n) => /\.conf$/i.test(n))) {
        try {
          files.add(realpathSync.native(join(dir, f)));
        } catch {
        }
      }
    }
  }
  return [...files];
}

export function depth1Names(text: string): string[] {
  const names: string[] = [];
  let depth = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "}") depth--;
    else if (line.endsWith("{")) {
      if (depth === 1) names.push(line.split(/\s+/)[0]);
      depth++;
    }
  }
  return names.sort();
}

export function takeSnapshot(roots: string[]): SettingsSnapshot {
  const snap: SettingsSnapshot = {};
  for (const f of settingsFiles(roots)) {
    try {
      snap[f] = depth1Names(readFileSync(f, "utf-8"));
    } catch {
    }
  }
  return snap;
}

export function lostBlocks(before: SettingsSnapshot, after: SettingsSnapshot): { file: string; names: string[] }[] {
  const out: { file: string; names: string[] }[] = [];
  for (const [file, was] of Object.entries(before)) {
    const now = after[file];
    if (!Array.isArray(was) || !now) continue;
    const left = [...now];
    const names = was.filter((n) => {
      const i = left.indexOf(n);
      if (i >= 0) left.splice(i, 1);
      return i < 0;
    });
    if (names.length) out.push({ file, names });
  }
  return out;
}

export const driftLine = (time: string, file: string, names: string[]) =>
  `SETTINGS ${time} ${file}: blocks gone: ${names.join(", ")} (a run without those mods drops their settings; restore from your own backup)`;

const snapshotFile = (dir: string) => join(dir, "settings.json");

export function loadSnapshot(dir: string): SettingsSnapshot | undefined {
  try {
    const j = JSON.parse(readFileSync(snapshotFile(dir), "utf-8"));
    return j && typeof j === "object" && !Array.isArray(j) ? (j as SettingsSnapshot) : undefined;
  } catch {
    return undefined;
  }
}

export function saveSnapshot(dir: string, snap: SettingsSnapshot): void | Promise<void> {
  const file = snapshotFile(dir);
  const text = JSON.stringify({ ...loadSnapshot(dir), ...snap });
  return homeReplace(file, text, { outside: () => void rewriteFile(file, text) });
}
