import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { loadConfig, readLaneEntry, repeatedKey, type AuthMode, type Config } from "../config.js";

export interface Profile {
  name: string;
  settings: Partial<Config>;
}

export type Profiles = ReadonlyMap<string, Profile>;

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const text = (v: unknown): v is string => typeof v === "string" && v !== "";
export const fullyQualified = (v: string, platform: NodeJS.Platform = process.platform) =>
  platform === "win32" ? /^[A-Za-z]:[\\/]/.test(v) : posix.isAbsolute(v);
const folder = (v: unknown) => text(v) && fullyQualified(v);
const list = (v: unknown, item: (x: unknown) => boolean) => Array.isArray(v) && v.every(item);

const KEYS: Record<string, [(v: unknown) => boolean, string]> = {
  lane: [(v) => typeof v === "string" && /^W[1-9]$/.test(v), "W1 to W9"],
  projectPath: [folder, "a non-empty absolute path (on Windows with a drive letter)"],
  defaultMod: [text, "a non-empty string"],
  protectedAddons: [(v) => list(v, text), "an array of non-empty strings"],
  writeRoots: [(v) => list(v, folder), "an array of absolute folders (on Windows with a drive letter)"],
  scriptAuth: [(v) => v === "rules" || v === "all" || v === "off", "rules, all or off"],
  coalitionTools: [(v) => typeof v === "boolean", "true or false"],
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function repeatedInProfile(json: string): string | undefined {
  let depth = 0;
  let start = 0;
  for (const m of json.matchAll(/"(?:[^"\\]+|\\.)*"|[{}[\]]/g)) {
    if (m[0] === "{" || m[0] === "[") {
      if (++depth === 2) start = m.index;
    } else if ((m[0] === "}" || m[0] === "]") && --depth === 1) {
      const repeated = repeatedKey(json.slice(start, m.index + 1));
      if (repeated !== undefined) return repeated;
    }
  }
  return undefined;
}

function laneSettings(lane: string, overrides: Partial<Config>, bad: (why: string) => Error): Partial<Config> {
  const file = process.env.ENFUSION_LANES_FILE;
  let lanes;
  try {
    lanes = file ? readLaneEntry(file, lane, () => ({ ...loadConfig(), ...overrides })) : undefined;
  } catch (e) {
    throw bad(`lane ${lane}: ${(e as Error).message}`);
  }
  const entry = lanes?.entry;
  if (!entry && lane !== "W1") throw bad(`lane ${lane} has no port: add ${lane} to the ENFUSION_LANES_FILE`);
  return {
    lane,
    workbenchPort: entry?.netApiPort ?? 5775,
    workbenchPortSource: entry ? "lane" : "lane-default",
    workbenchLaneExe: entry?.exe,
    workbenchLaneExes: lanes?.exes,
    laneIdentity: entry?.identity,
    laneLogs: entry?.logs,
    wbPortFile: undefined,
  };
}

export function loadProfiles(file = process.env.ENFUSION_PROFILES_FILE): Profiles | undefined {
  if (!file) return undefined;
  const bad = (why: string) => new Error(`ENFUSION_PROFILES_FILE "${file}": ${why}`.replace(/\s*[\r\n]+\s*/g, " "));
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (e) {
    throw bad(`cannot be read: ${(e as Error).message}`);
  }
  let json: string;
  try {
    json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw bad("not valid UTF-8");
  }
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch (e) {
    throw bad(`invalid JSON: ${(e as Error).message}`);
  }
  if (!isObject(data)) throw bad("is not a JSON object keyed by profile name");
  const repeated = repeatedKey(json) ?? repeatedInProfile(json);
  if (repeated !== undefined) throw bad(`key ${JSON.stringify(repeated)} appears more than once`);
  const profiles = new Map<string, Profile>();
  for (const [name, value] of Object.entries(data)) {
    if (!NAME.test(name)) throw bad(`profile name ${JSON.stringify(name)} must be 1 to 32 of a-z, 0-9, _ and -, starting with a letter or digit`);
    if (!isObject(value)) throw bad(`profile "${name}" is not an object`);
    for (const [key, setting] of Object.entries(value)) {
      if (!Object.hasOwn(KEYS, key)) throw bad(`profile "${name}" has the unknown key ${JSON.stringify(key)}`);
      const [ok, shape] = KEYS[key];
      if (!ok(setting)) throw bad(`profile "${name}" "${key}" must be ${shape}`);
    }
    if (!Object.hasOwn(value, "lane")) throw bad(`profile "${name}" has no "lane"`);
    const { lane, ...rest } = value as { lane: string; scriptAuth?: AuthMode };
    profiles.set(name, { name, settings: { ...rest, ...laneSettings(lane, rest, (why) => bad(`profile "${name}": ${why}`)) } });
  }
  if (!profiles.size) throw bad("has no profiles");
  return profiles;
}

export function applyProfile(config: Config, profile: Profile): Config {
  return { ...config, ...structuredClone(profile.settings), profile: profile.name };
}
