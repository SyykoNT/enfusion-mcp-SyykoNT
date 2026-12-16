import { readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readInfo, subdirs, VANILLA_GUID } from "../pak/stack.js";
import { myGamesDir } from "./game-paths.js";

const names = new Map([
  [VANILLA_GUID, "ArmaReforger (base game data)"],
  ["5614BBCCBB55ED1C", "core"],
  ["6566A2D70498DA6B", "RallyDLC"],
]);
const guidFormat = /^[a-f0-9]{16}$/i;
const unquote = (s: string) => s.trim().replace(/^"|"$/g, "").trim();
const list = (s: string) => s.split(",").map(unquote).filter(Boolean);

export function launchAddonRefusal(cwd: string, args: readonly string[]): string | undefined {
  const argv = args.map((arg) => arg.toLowerCase());
  const values = (flag: string) => args.flatMap((_, i) => argv[i] === flag && args[i + 1] !== undefined ? [args[i + 1]] : []);
  const profile = values("-profile")[0];
  const dirs = [
    ...values("-addonsdir").flatMap(list).map((d) => resolve(cwd, d)),
    resolve(cwd, "addons"),
    profile ? resolve(cwd, unquote(profile), "addons") : join(myGamesDir(), "ArmaReforger", "addons"),
  ];
  const available = new Map<string, ReturnType<typeof readInfo>>();
  const unreadable = new Set<string>();
  const add = (file: string) => {
    try {
      const info = readInfo(file);
      if (!info.warning && guidFormat.test(info.guid)) {
        if (!available.has(info.guid)) available.set(info.guid, info);
        return;
      }
    } catch {
    }
    unreadable.add(dirname(file));
  };
  const searched = dirs.map((dir) => {
    let found = false;
    try {
      found = statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
    } catch {
    }
    if (found) {
      for (const folder of subdirs(dir)) {
        try {
          for (const entry of readdirSync(folder, { withFileTypes: true })) {
            if (!entry.isDirectory() && entry.name.toLowerCase().endsWith(".gproj")) add(join(folder, entry.name));
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOTDIR") unreadable.add(folder);
        }
      }
    }
    return `- ${dir}: ${found ? "found" : "not found"}`;
  });
  for (const project of values("-gproj")) if (project) add(resolve(cwd, unquote(project)));

  const configMode = argv.includes("-config");
  const seen = new Set<string>();
  const missing = new Map<string, { label: string; reasons: Set<string> }>();
  const record = (key: string, label: string, reason: string) => {
    if (!missing.has(key)) missing.set(key, { label, reasons: new Set() });
    missing.get(key)!.reasons.add(reason);
  };
  const need = (guid: string, reason: string) => {
    const info = available.get(guid);
    if (!info) {
      record(guid, `${guid} (${names.get(guid) ?? "name unknown"})`, reason);
    } else if (!configMode && !seen.has(guid)) {
      seen.add(guid);
      for (const dep of info.deps) need(dep, `${info.id || guid} (${guid})`);
    }
  };
  need(VANILLA_GUID, "the game");
  if (!configMode) {
    for (const entry of values("-addons").flatMap(list)) {
      const key = entry.toLowerCase();
      const guid = guidFormat.test(entry) ? entry.toUpperCase() :
        [...available.values()].find((info) => info.id.toLowerCase() === key)?.guid;
      const reason = `the launch (-addons ${entry})`;
      if (guid) need(guid, reason);
      else record(key, `"${entry}" (GUID unknown)`, reason);
    }
  }
  if (!missing.size) return;
  return [
    "Launch addon preflight refused:",
    ...[...missing.values()].map(({ label, reasons }) => `- Missing ${label}, needed by ${[...reasons].join(", ")}`),
    "Searched addon directories:",
    ...searched,
    ...[...unreadable].map((folder) => `- Unreadable addon folder (could not read or parse gproj): ${folder}`),
  ].join("\n");
}
