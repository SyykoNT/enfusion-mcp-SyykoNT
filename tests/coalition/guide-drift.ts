import fs from "node:fs";
import { basename, extname, join } from "node:path";
import type { vi } from "vitest";
import { replacements, SAFE_NAMES } from "../../src/coalition/mission-checks.js";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { AVOID } from "../../src/tools/mission-inspect.js";
import { logger } from "../../src/utils/logger.js";

export const CATEGORIES = ["Barricade", "Checkpoint", "LivingArea", "Helipad", "FieldHospital", "VehicleMaintenance", "FiringRange", "AmmoStorage"] as const;
export const SIZES = ["L", "M", "S"] as const;
export const FAMILIES = ["Prefabs", "PrefabsEditable"] as const;
export type Pin = {
  safe: readonly (readonly [name: string, present: boolean])[];
  avoid: readonly (readonly [category: typeof CATEGORIES[number], size: typeof SIZES[number], family: typeof FAMILIES[number], present: boolean])[];
};
type Options = { avoid?: RegExp; replacements?: typeof replacements; safeNames?: readonly string[] };
export type DriftInput = { existing: string[]; code: string[]; guide: string[]; warnings: string[] };
export const CRF_EMPTY = "CRF composition index empty (no .et under Prefabs/Compositions)";
const SLOTTED = "/Compositions/Slotted/";
const SAFE_REF = "[mission-checks.ts SAFE]";
const AVOID_REF = "[mission-inspect.ts AVOID]";
const REPLACEMENTS_REF = "[mission-checks.ts replacements]";
const avoidKey = (category: string, size: string, family: string) => `${category} ${size} ${family}`;
const avoidKeys = new Set(CATEGORIES.flatMap((c) => SIZES.flatMap((s) => FAMILIES.map((f) => avoidKey(c, s, f)))));
export const sourceOf = (name: string) => name.startsWith("COAL_") ? "crf" : "game";
export const safeFile = (path: string, name: string) =>
  path.endsWith(".et") && (basename(path).startsWith(`${name}_`) || basename(path) === `${name}.et`);
export const crfUsable = (files: readonly string[]) => files.some((p) => p.endsWith(".et"));
export const gameIndexProblem = (files: readonly string[]) =>
  files.some((p) => p.includes(SLOTTED)) ? undefined : files.length ? "no /Compositions/Slotted/ paths" : "no indexed files";

export function pinDrift(pin: Pin, { safeNames = SAFE_NAMES }: Options = {}): string[] {
  const lines: string[] = [];
  const avoid = pin.avoid.map(([c, s, f]) => avoidKey(c, s, f));
  for (const key of avoidKeys) if (!avoid.includes(key)) lines.push(`G0: ${key} missing from avoid pin ${AVOID_REF}`);
  for (const key of new Set(avoid)) {
    if (!avoidKeys.has(key)) lines.push(`G0: ${key} outside the avoid pin combinations ${AVOID_REF}`);
    if (avoid.indexOf(key) !== avoid.lastIndexOf(key)) lines.push(`G0: ${key} duplicated in avoid pin ${AVOID_REF}`);
  }
  const safe = pin.safe.map(([name]) => name);
  for (const name of new Set(safeNames)) if (!safe.includes(name)) lines.push(`G1: ${name} missing from safe pin ${SAFE_REF}`);
  for (const name of new Set(safe)) {
    if (!safeNames.includes(name)) lines.push(`G1: ${name} not in SAFE_NAMES ${SAFE_REF}`);
    if (safe.indexOf(name) !== safe.lastIndexOf(name)) lines.push(`G1: ${name} duplicated in safe pin ${SAFE_REF}`);
  }
  return lines;
}

function safeDrift(files: readonly string[], pin: Pin, source: "crf" | "game"): string[] {
  const label = source === "crf" ? "CRF" : "game";
  return pin.safe.flatMap(([name, present]) => {
    if (sourceOf(name) !== source) return [];
    const path = files.find((file) => safeFile(file, name));
    if (Boolean(path) === present) return [];
    return [`G2: ${name} ${path ? `now present in ${label} (${path})` : `gone from ${label}`}: review SAFE and the pin ${SAFE_REF}`];
  });
}

export function crfGuideDrift(crfFiles: readonly string[], pin: Pin, _opts?: Options): string[] {
  return crfUsable(crfFiles) ? safeDrift(crfFiles, pin, "crf") : [CRF_EMPTY];
}

export function avoidPresence(path: string, avoid: RegExp): string | undefined {
  if (!path.includes(SLOTTED)) return undefined;
  const match = path.match(avoid);
  if (!match || !CATEGORIES.some((category) => category === match[1])) return undefined;
  const family = FAMILIES.find((f) => path.startsWith(`${f}/`));
  const size = new RegExp(`^(?:E_)?${match[1]}_([LMS])_`).exec(basename(path))?.[1];
  if (family && size) return avoidKey(match[1], size, family);
}

export function gameGuideDrift(gameFiles: readonly string[], pin: Pin, { avoid = AVOID, replacements: replace = replacements }: Options = {}): string[] {
  const comps = gameFiles.filter((p) => p.startsWith("Prefabs/Compositions/"));
  const lines = safeDrift(comps, pin, "game");
  const seen = new Set(gameFiles.map((p) => avoidPresence(p, avoid)));
  for (const [category, size, family, present] of pin.avoid) {
    const key = avoidKey(category, size, family);
    if (seen.has(key) !== present) lines.push(`G3: ${key} ${present ? "gone" : "now present"} ${AVOID_REF}`);
  }
  for (const path of gameFiles) {
    if (avoid.test(path) && !replace(path).length) lines.push(`G4: ${path} has no guide replacements ${REPLACEMENTS_REF}`);
  }
  for (const path of comps) {
    if (pin.safe.some(([name]) => sourceOf(name) === "game" && safeFile(path, name)) && avoid.test(path)) {
      lines.push(`G5: ${path} is safe but on the avoid list ${AVOID_REF}`);
    }
  }
  return lines;
}

const plain = "Prefabs/Compositions/Slotted/SlotFlat";
const editable = "PrefabsEditable/Auto/Compositions/Slotted/SlotFlat";
const smallCheckpoint = "Prefabs/Compositions/Slotted/SlotRoadSmall/CheckpointUnderConstruction_S_US_01.et";
const rows = [
  ["Barricade_L", `${plain}Large/Barricade_L_US_01.et`, ["COAL_Barricade_L", "COAL_Checkpoint_L_USSR", "CheckpointUnderConstruction_L_US"]],
  ["Checkpoint_L", `${plain}Large/Checkpoint_L_US_01.et`, ["COAL_Checkpoint_L_USSR", "CheckpointUnderConstruction_L_US"]],
  ["LivingArea_L", `${plain}Large/LivingArea_L_US_01.et`, ["COAL_Barracks_L"]],
  ["Helipad_L", `${plain}Large/Helipad_L_US_01.et`, ["COAL_Helipad_L"]],
  ["road_M", `${plain}Medium/Checkpoint_M_US_01.et`, ["CheckpointUnderConstruction_M_US"]],
  ["road_S", `${plain}Small/Barricade_S_US_01.et`, ["CheckpointUnderConstruction_S_US"]],
  ["flat_L", `${plain}Large/FiringRange_L_US_01.et`, ["COAL_Barracks_L", "COAL_Helipad_L"]],
  ["flat_M", `${plain}Medium/FieldHospital_M_US_01.et`, ["COAL_FieldHospital_M"]],
  ["flat_S", `${plain}Small/AmmoStorage_S_US_01.et`, ["COAL_SandbagPos_S"]],
] as const;

export function matcherDrift({ avoid = AVOID, replacements: replace = replacements, safeNames = SAFE_NAMES }: Options = {}): string[] {
  const lines: string[] = [];
  for (const name of safeNames) {
    for (const path of [`${plain}Large/${name}_01.et`, `${editable}Large/E_${name}_01.et`]) {
      if (avoid.test(path)) lines.push(`G5u: ${path} is safe but on the avoid list ${AVOID_REF}`);
    }
  }
  for (const category of CATEGORIES) {
    for (const path of [`${plain}Small/${category}_S_US_01.et`, `${editable}Small/E_${category}_S_US_01.et`]) {
      if (!avoid.test(path)) lines.push(`G6: ${path} not on the avoid list ${AVOID_REF}`);
    }
    for (const [size, folder] of [["L", "Large"], ["M", "Medium"], ["S", "Small"]] as const) {
      const path = `${plain}${folder}/${category}_${size}_US_01.et`;
      if (!replace(path).length) lines.push(`G6: ${path} has no guide replacements ${REPLACEMENTS_REF}`);
    }
  }
  const antenna = `${plain}Small/Antenna_S_US_01.et`;
  for (const path of [antenna, smallCheckpoint]) {
    if (avoid.test(path)) lines.push(`G6: ${path} unexpectedly on the avoid list ${AVOID_REF}`);
  }
  if (replace(antenna).length) lines.push(`G6: ${antenna} unexpectedly has guide replacements ${REPLACEMENTS_REF}`);
  for (const [key, path, want] of rows) {
    const got = replace(path);
    if (got.length !== want.length || want.some((name, i) => name !== got[i])) {
      lines.push(`G7: ${key} unreachable (${path}) ${SAFE_REF}`);
    }
  }
  return lines;
}

type ProbeFS = {
  statSync(path: string): Pick<fs.Stats, "isDirectory">;
  readdirSync(path: string, options: { withFileTypes: true }): Pick<fs.Dirent, "isDirectory" | "isFile" | "name">[];
};
type ProbeResult = { absent: string } | { errors: string[]; paks: string[] };

export function probeGame(gamePath: string, disk: ProbeFS = fs): ProbeResult {
  const addons = join(gamePath, "addons");
  const errors: string[] = [], paks: string[] = [];
  const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
  for (const path of [gamePath, addons]) {
    try {
      if (!disk.statSync(path).isDirectory()) return { errors: [`${path} ENOTDIR`], paks };
    } catch (error) {
      const code = codeOf(error);
      return code === "ENOENT" ? { absent: path } : { errors: [`${path} ${code}`], paks };
    }
  }
  function scan(dir: string, top: boolean) {
    for (const entry of disk.readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isFile() && extname(entry.name).toLowerCase() === ".pak") paks.push(path);
      if (top && entry.isDirectory()) {
        try {
          scan(path, false);
        } catch (error) {
          errors.push(`${path} ${codeOf(error)}`);
        }
      }
    }
  }
  try {
    scan(addons, true);
  } catch (error) {
    const code = codeOf(error);
    return code === "ENOENT" ? { absent: addons } : { errors: [`${addons} ${code}`], paks };
  }
  return { errors, paks: paks.sort() };
}

export function gameRegistration(gamePath: string, disk?: ProbeFS): { skip: string } | { run: ProbeResult } {
  const probe = probeGame(gamePath, disk);
  return "absent" in probe ? { skip: `game data: skipped, ${join(gamePath, "addons")} is missing` } : { run: probe };
}

type SpyOn = typeof vi.spyOn;

export function withPakWarningGuard<T>(spyOn: SpyOn, fn: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = [];
  const warn = spyOn(logger, "warn");
  let debug: { mockRestore(): void } | undefined;
  try {
    const debugSpy = spyOn(logger, "debug");
    debug = debugSpy;
    warn.mockImplementation((message) => {
      const match = /^Failed to parse pak file (.+?): /.exec(message);
      warnings.push(match ? `pak ${match[1]}: parse failed` : "pak index warning (text withheld)");
    });
    debugSpy.mockImplementation(() => {});
    return { result: fn(), warnings };
  } finally {
    debug?.mockRestore();
    warn.mockRestore();
  }
}

type GameFacts = { skip: string } | { files: string[]; errors: string[]; warnings: string[] };
export function readGameFacts(gamePath: string, spyOn: SpyOn, disk?: ProbeFS, indexOf: (paks: string[]) => Pick<PakVirtualFS, "allFilePaths"> = (paks) => PakVirtualFS.forPaks(paks)): GameFacts {
  const probe = probeGame(gamePath, disk);
  if ("absent" in probe) return { skip: probe.absent };
  const errors = probe.errors.length || probe.paks.length ? probe.errors : [`no .pak in VFS scope under ${join(gamePath, "addons")}`];
  if (errors.length) return { files: [], errors, warnings: [] };
  const { result, warnings } = withPakWarningGuard(spyOn, () => indexOf(probe.paks).allFilePaths());
  return { files: result, errors, warnings };
}

export function gameVerdict(registration: ProbeResult, facts: GameFacts, pin: Pin, opts?: Options): string[] {
  const unavailable = (detail: string) => `game index empty or unreadable (${detail})`;
  const lines = "errors" in registration ? registration.errors.map((e) => unavailable(`at registration: ${e}`)) : [];
  if ("skip" in facts) {
    if (!("absent" in registration)) lines.push(unavailable("addons present at registration, absent at run time"));
  } else {
    lines.push(...facts.errors.map(unavailable), ...facts.warnings.map((w) => `game index incomplete (${w})`));
    if (!facts.errors.length && !facts.warnings.length) {
      const problem = gameIndexProblem(facts.files);
      lines.push(...(problem ? [unavailable(problem)] : gameGuideDrift(facts.files, pin, opts)));
    }
  }
  return lines;
}

export function driftLines({ existing, code, guide, warnings }: DriftInput, kind: "clone" | "workshop"): string[] {
  return [...existing, ...code, ...(warnings.length
    ? warnings.map((w) => `${kind === "workshop" ? "Workshop" : "CRF"} index incomplete (${w})`)
    : guide)];
}
