import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { beforeAll, describe, it, expect, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { GUIDE_LAYERS } from "../../src/coalition/mission-checks.js";
import { SLOTS_FIELD } from "../../src/coalition/mission-model.js";
import { CLASS_FALLBACK, RULES } from "../../src/coalition/mission-prefabs.js";
import { NAME_FIELD, NAME_LIST, NOT_NAMES, nameDefaults } from "../../src/coalition/name-refs.js";
import { CI_SYNOPSIS_ARGS } from "../../src/coalition/pr-synopsis.js";
import { makeLayer, pakSig } from "../../src/pak/stack.js";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { CVON_ROLES_CONFIG, LEADER_SLOTS, LOBBY_PREFAB, MANAGER, POOLS, ROLES_CONFIG, SETTINGS_FIELD, SINGLES } from "../../src/tools/gearscript-inspect.js";
import { CHECKS_END, CHECKS_START, SCRIPTS, SYNOPSIS_END, SYNOPSIS_START } from "../../src/tools/mission-validate.js";
import { resolveCoalitionRoots, type CoalitionCopy, type CoalitionRoots } from "../../src/utils/coalition-paths.js";
import { loadLobbyEnums } from "../../src/utils/lobby-enums.js";
import { crfGuideDrift, driftLines, gameRegistration, gameVerdict, matcherDrift, pinDrift, readGameFacts, safeFile, withPakWarningGuard, type DriftInput } from "./guide-drift.js";
import { BARRACKS, FIXTURE_PIN, writeBadPak, writeGoodPak } from "./guide-drift-fixtures.js";
import { GUIDE_PIN } from "./guide-pin.js";

const projectPath = process.env.ENFUSION_PROJECT_PATH;
const config = { ...loadConfig(), projectPath: projectPath! };
let workshop: CoalitionRoots | undefined;
let workshopWhy = "";
const registration = projectPath ? gameRegistration(config.gamePath) : { skip: "ENFUSION_PROJECT_PATH is not set" };
if (projectPath) {
  try {
    workshop = resolveCoalitionRoots(config, undefined, undefined, "workshop");
  } catch (e) {
    workshopWhy = (e as Error).message;
  }
}

const GS = "gearscript-inspect.ts";
const FIELDS: [cls: string, fields: string[], source: string][] = [
  ["COA_GearScriptConfig", [...Object.values(POOLS), ...Object.values(SINGLES)], `${GS} POOLS, SINGLES`],
  ["COA_GearScriptConfig", ["m_DefaultClothing", "m_RolesToSetCustomSettings", "m_sLeadershipBinocularsPrefab", "m_sAssistantBinocularsPrefab", "m_MedicMedicalItems", "m_InfantryMedicalItems", "m_DefaultInventoryItems", "m_FactionName"], `${GS} resolveLoadout`],
  ["COA_Weapon_Class", ["m_Weapon", "m_MagazineArray"], `${GS} option`],
  ["COA_Spec_Weapon_Class", ["m_Weapon", "m_MagazineArray"], `${GS} option`],
  ["COA_Spec_Magazine_Class", ["m_Magazine", "m_MagazineCount", "m_AssistantMagazineCount"], `${GS} option`],
  ["COA_Clothing", ["m_ClothingPrefabs", "m_iClothingType"], `${GS} resolveLoadout`],
  ["COA_Role_Custom_Gear", ["m_Role", "m_Clothing", "m_PrimaryWeapon", "m_SecondaryWeapon", "m_Pistols", "m_AdditionalInventoryItems"], `${GS} resolveLoadout`],
  ["COA_Inventory_Item", ["m_sItemPrefab", "m_iItemCount"], `${GS} resolveLoadout`],
  ["COA_RolesConfig", ["m_RoleConfigs"], `${GS} gearscriptInspect`],
  ["COA_RoleConfig", ["m_Role", "m_SlottingType", "m_sRoleName", "m_aWeapons", "m_aMagazines", "m_aItems"], `${GS} resolveLoadout`],
  ["COA_GearScriptContainer", ["m_rGearScript", "m_bEnableLeadershipRadios", "m_bEnableGIRadios", "m_bEnableRTORadios"], `${GS} missionSide`],
  ["COA_Gamemode", [...Object.values(SETTINGS_FIELD), "m_bUseCVON"], `${GS} SETTINGS_FIELD, missionSide`],
  ["COA_Gamemode", Object.values(SLOTS_FIELD), "mission-model.ts SLOTS_FIELD"],
  ["COA_SlottingGroup", ["m_aSlots"], "mission-model.ts slotRoles"],
  ["CVON_VONGameModeComponent", [], `${GS} missionSide`],
  ["CRF_TaskCreatorComponent", ["m_aTaskEntries"], "name-refs.ts taskEntries"],
  ["CRF_TaskCreatorEntry", ["m_sTaskLabel", "m_eTaskType", "m_eAssignedSide", "m_sSpawnEntityName"], "name-refs.ts taskEntries"],
  ["CRF_SearchAndDestroyGamemodeManager", [], "name-refs.ts gamemodeNames"],
  ["CRF_RushGamemodeManager", ["m_iNumberOfZones", "m_iMCOMsPerZone"], "name-refs.ts gamemodeNames"],
  ["CRF_RallyGamemodeComponent", [], "name-refs.ts gamemodeNames"],
  ["CRF_GunGame", [], "name-refs.ts gamemodeNames"],
  ...Object.keys(CLASS_FALLBACK).map((c): [string, string[], string] => [c, [], "mission-prefabs.ts CLASS_FALLBACK"]),
];
const ENUMS: [enumName: string, members: string[], source: string][] = [
  ["COA_EGearRole", [], `${GS} roleOf`],
  ["COA_ESlotType", [...LEADER_SLOTS, "ASSISTANT"], `${GS} LEADER_SLOTS, resolveLoadout`],
  ["COA_EGearscriptClothing", [], `${GS} resolveLoadout`],
  ["COA_EGearscriptWeapons", [...Object.keys(POOLS), ...Object.keys(SINGLES)], `${GS} POOLS, SINGLES`],
  ["COA_EGearscriptMagazines", [...Object.keys(POOLS), ...Object.keys(SINGLES)].map((c) => `${c}_MAG`), `${GS} resolveLoadout`],
  ["COA_EGearscriptItems", ["SHORTRANGE_RADIO", "LONGRANGE_RADIO", "RTO_RADIO", "LEADERSHIP_BINO", "ASSISTANT_BINO", "MEDIC_ITEMS"], `${GS} resolveLoadout`],
  ["CRF_EObjectiveTaskType", [], "mission-inspect.ts tasks"],
  ["CRF_EObjectiveNotifySide", [], "mission-inspect.ts tasks"],
  ["COA_EGamemode", ["TVT", "COOP", "COTVT"], "mission-names.ts mode"],
];
const GAMEMODE_NAMES = [
  "aSiteTrigger", "bSiteTrigger",
  "mcom_a_trigger", "mcom_b_trigger", "mcom_c_trigger", "mcom_d_trigger", "mcom_e_trigger", "mcom_f_trigger", "mcom_%1_trigger",
  "z1_alpha_trigger", "z1_beta_trigger", "z2_alpha_trigger", "z2_beta_trigger", "z3_alpha_trigger", "z3_beta_trigger",
  "rally_start", "rally_end", "rally_cp%1", "spawnpoint",
];
const PLUGIN6: [text: string, source: string][] = [
  ['string.Format("COA %1%2 %3"', "mission-names.ts buildNames (in-game name)"],
  ['"%1_%2%3_%4%5_%6"', "mission-names.ts buildNames (.conf name)"],
  ["SCR_StringHelper.ALPHANUMERICAL", "mission-names.ts alnum"],
  ["Workbench.GetPackedUtcTime()", "mission-names.ts utcMmdd"],
];
const FLAGS: [script: string, flags: string[]][] = [
  [SCRIPTS.qa, ["--project", "--world", "--base-ref"]],
  [SCRIPTS.synopsis, ["--project", "--world", "--base-ref"]],
  [SCRIPTS.resources, ["--project"]],
];

const CLASS_HEAD = /^\s*(?:modded\s+)?class\s+(\w+)\s*(?::\s*(\w+))?/gm;
const FIELD = /\b(m_\w+)\s*(?:;|=(?!=))/g;

type Script = { copy: CoalitionCopy; path: string; text: string };

function readScripts(copies: CoalitionCopy[], dir: string): Script[] {
  return copies.flatMap((copy) =>
    copy.list(dir).filter((p) => p.endsWith(".c")).map((path) => ({ copy, path, text: (copy.read(path)?.toString("utf-8") ?? "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "") }))
  );
}

function readClasses(scripts: Script[]) {
  const classes = new Map<string, { parents: Set<string>; fields: Set<string> }>();
  for (const { text } of scripts) {
    const heads = [...text.matchAll(CLASS_HEAD)];
    heads.forEach((h, i) => {
      const c = classes.get(h[1]) ?? { parents: new Set<string>(), fields: new Set<string>() };
      if (h[2]) c.parents.add(h[2]);
      for (const f of text.slice(h.index!, heads[i + 1]?.index ?? text.length).matchAll(FIELD)) c.fields.add(f[1]);
      classes.set(h[1], c);
    });
  }
  return classes;
}

function checkResource(res: string, copies: CoalitionCopy[]): string | undefined {
  const guid = /^\{([0-9A-Fa-f]{16})\}/.exec(res)?.[1];
  const rel = res.replace(/^\{[0-9A-Fa-f]{16}\}/, "");
  const copy = copies.find((c) => c.exists(rel));
  if (!copy) return "file not found";
  if (!guid) return undefined;
  const actual = copy.guidOf(rel);
  return actual?.toUpperCase() === guid.toUpperCase() ? undefined : `GUID is ${actual ?? "unknown"}, not ${guid}`;
}

function collect(roots: CoalitionRoots, kind: "clone" | "workshop", pin = GUIDE_PIN): DriftInput {
  const { crf, lobby } = roots;
  const both = [lobby, crf];
  const missing: string[] = [];
  const miss = (area: string, name: string, source: string, detail = "") => missing.push(`${area}: ${name}${detail ? ` (${detail})` : ""} [${source}]`);

  const scripts = readScripts(both, "Scripts");
  const classes = readClasses(scripts);
  const has = (cls: string, field: string, seen = new Set<string>()): boolean => {
    const c = classes.get(cls);
    if (!c || seen.has(cls)) return false;
    seen.add(cls);
    return c.fields.has(field) || [...c.parents].some((p) => has(p, field, seen));
  };
  for (const [cls, fields, source] of FIELDS) {
    if (!classes.has(cls)) miss("class", cls, source);
    else for (const f of fields) if (!has(cls, f)) miss("field", `${cls}.${f}`, source);
  }
  const allFields = [...classes.values()].flatMap((c) => [...c.fields]);
  if (!allFields.some((f) => NAME_FIELD.test(f) && !NOT_NAMES.has(f))) miss("field pattern", String(NAME_FIELD), "name-refs.ts NAME_FIELD");
  if (!allFields.some((f) => NAME_LIST.test(f))) miss("field pattern", String(NAME_LIST), "name-refs.ts NAME_LIST");
  for (const f of NOT_NAMES) if (!allFields.includes(f)) miss("field", f, "name-refs.ts NOT_NAMES");
  if (!NAME_FIELD.test("m_sSpawnEntityName")) miss("field pattern", "m_sSpawnEntityName no longer matches NAME_FIELD", "name-refs.ts NAME_FIELD");
  if (!nameDefaults(both).size) miss("declaration pattern", "name-refs.ts ATTR matches no [Attribute] string field", "name-refs.ts nameDefaults");

  const enums = loadLobbyEnums([lobby, crf]);
  for (const [name, members, source] of ENUMS) {
    const e = enums.get(name);
    if (!e) miss("enum", name, source);
    else {
      if (![...e.values()].includes(0)) miss("enum", `${name} has no member with value 0`, source);
      for (const m of members) if (!e.has(m)) miss("enum member", `${name}.${m}`, source);
    }
  }

  const crfText = scripts.filter((s) => s.copy === crf).map((s) => s.text).join("\n");
  for (const n of GAMEMODE_NAMES) if (!crfText.includes(`"${n}"`)) miss("gamemode name", `"${n}"`, "name-refs.ts gamemodeNames");

  const prefabs = both.flatMap((c) => c.list("PrefabsMissionMaking").filter((f) => f.endsWith(".et")).map((f) => `/${f}`));
  for (const [k, re] of RULES) if (!prefabs.some((p) => re.test(p))) miss("prefab pattern", `${k} ${re}`, "mission-prefabs.ts RULES");

  const fixed: [res: string, copies: CoalitionCopy[], source: string][] = [
    [ROLES_CONFIG, both, `${GS} ROLES_CONFIG`],
    [CVON_ROLES_CONFIG, both, `${GS} CVON_ROLES_CONFIG`],
    [MANAGER, [lobby], `${GS} MANAGER`],
    [`{6A996BBFCEB37E78}${LOBBY_PREFAB}`, [lobby], `${GS} LOBBY_PREFAB`],
    ["{6A996BBFCEB37E78}Prefabs/Modded Overrides/Coalition Lobby/COA_Lobby.et", [crf], `${GS} missionSide`],
    ["Prefabs/Structures/Rush/CRF_Rush_MCOM_NoNet.et", [crf], "enfusion-text.corpus.test.ts MAY_THROW"],
  ];
  if (kind === "clone") for (const s of Object.values(SCRIPTS)) fixed.push([`Tools/Validation/${s}`, [crf], "mission-validate.ts SCRIPTS"]);
  for (const [res, copies, source] of fixed) {
    const problem = checkResource(res, copies);
    if (problem) miss("fixed path", res, source, problem);
  }
  const manager = lobby.read(MANAGER)?.toString("utf-8") ?? "";
  for (const c of ["C_RolesConfigResource", "C_CVONRolesConfigResource"]) if (!manager.includes(c)) miss("constant", `${c} in ${MANAGER}`, `${GS} rolesConfigResource`);

  const plugins = scripts.filter((s) => s.copy === lobby && s.path.startsWith("Scripts/WorkbenchGame/"));
  const pluginText = (file: string) => plugins.find((s) => s.path.endsWith(`/${file}`))?.text;
  if (!plugins.some((s) => s.text.includes('FindEntityByName("COA_Lobby")'))) miss("lobby entity name", 'FindEntityByName("COA_Lobby")', "mission-inspect.ts COA_Lobby");
  const creation = pluginText("COA_MissionCreationPlugin.c");
  if (creation === undefined) miss("plugin", "COA_MissionCreationPlugin.c", "mission-checks.ts GUIDE_LAYERS");
  else {
    const created = new Set([...creation.matchAll(/CreateSubsceneLayer\(\s*\d+\s*,\s*"([^"]+)"/g)].map((m) => m[1]));
    for (const l of GUIDE_LAYERS) if (!created.has(l)) miss("layer", l, "mission-checks.ts GUIDE_LAYERS", "plugin 1 does not create it");
    for (const l of created) if (!GUIDE_LAYERS.includes(l)) miss("layer", l, "mission-checks.ts GUIDE_LAYERS", "plugin 1 creates it, GUIDE_LAYERS lacks it");
  }
  const configuration = pluginText("COA_MissionConfigurationPlugin.c");
  if (configuration === undefined) miss("plugin", "COA_MissionConfigurationPlugin.c", "mission-names.ts");
  else for (const [text, source] of PLUGIN6) if (!configuration.includes(text)) miss("plugin 6 format", text, source);

  if (kind === "clone") {
    const read = (path: string) => crf.read(path)?.toString("utf-8");
    const synopsis = read(`Tools/Validation/${SCRIPTS.synopsis}`) ?? "";
    for (const [m, n] of [[CHECKS_START, "CHECKS_START"], [CHECKS_END, "CHECKS_END"], [SYNOPSIS_START, "SYNOPSIS_START"], [SYNOPSIS_END, "SYNOPSIS_END"]]) {
      if (!synopsis.includes(m)) miss("marker", m, `mission-validate.ts ${n}`, `not in ${SCRIPTS.synopsis}`);
    }
    for (const [script, flags] of FLAGS) {
      const text = read(`Tools/Validation/${script}`) ?? "";
      for (const f of flags) if (!text.includes(`add_argument("${f}"`)) miss("script flag", `add_argument("${f}"`, "mission-validate.ts", script);
    }
    for (const f of ["--root", "--pr-json", "--out-dir"]) {
      if (!synopsis.includes(`add_argument("${f}"`)) miss("script flag", `add_argument("${f}"`, "pr-synopsis.ts", SCRIPTS.synopsis);
    }
    const ci: [file: string, wants: string[], source: string][] = [
      ["validate.yml", ["validate_mission.py --project ../COALITION-Lobby --base-ref origin/release", "validate_resources.py --project ../COALITION-Lobby", "startsWith(github.head_ref || github.ref_name, 'mission/')"], "mission-validate.ts projectArgs"],
      ["mission-pr.yml", [`mission_synopsis.py ${CI_SYNOPSIS_ARGS.join(" ")}`], "pr-synopsis.ts CI_SYNOPSIS_ARGS"],
    ];
    for (const [file, wants, source] of ci) {
      const text = read(`.github/workflows/${file}`)?.replace(/\s*\\\r?\n\s*/g, " ");
      if (text === undefined) miss("fixed path", `.github/workflows/${file}`, source, "file not found");
      else for (const w of wants) {
        const matches = file === "mission-pr.yml"
          ? text.split(w).slice(1).some((after) => /^(\s|$)/.test(after))
          : text.includes(w);
        if (!matches) miss("CI argument", w, source, file);
      }
    }
  }

  return {
    existing: missing,
    code: [...pinDrift(pin), ...matcherDrift()],
    guide: crfGuideDrift(crf.list("Prefabs/Compositions"), pin),
    warnings: [],
  };
}

function assertDrift(input: DriftInput, kind: "clone" | "workshop") {
  const lines = driftLines(input, kind);
  expect(lines, `${lines.length} drift finding(s) in CRF or the Lobby (${kind}):\n${lines.join("\n")}`).toEqual([]);
}

function workshopRun(roots: CoalitionRoots, pin = GUIDE_PIN): DriftInput {
  const { result, warnings } = withPakWarningGuard(vi.spyOn, () => {
    const index = PakVirtualFS.forPaks(pakSig(roots.crf.root).files);
    PakVirtualFS.forPaks(pakSig(roots.lobby.root).files);
    const input = collect(roots, "workshop", pin);
    const files = index.allFilePaths().filter((p) => p.toLowerCase().startsWith("prefabs/compositions/"));
    return { ...input, guide: crfGuideDrift(files, pin) };
  });
  return { ...result, warnings: [...new Set(warnings)] };
}

function receivedDrift(input: DriftInput, kind: "clone" | "workshop"): string[] {
  try {
    assertDrift(input, kind);
  } catch (error) {
    if (error instanceof Error && "actual" in error && Array.isArray(error.actual)) return error.actual;
    throw error;
  }
  throw new Error(`Expected the ${kind} drift assertion to fail`);
}

describe.skipIf(!projectPath)(`CRF and Lobby drift${projectPath ? "" : " (skipped: ENFUSION_PROJECT_PATH is not set)"}`, () => {
  it("clone: every class, field, enum, prefab family, entity name and fixed path the MCP names still exists", () => {
    assertDrift(collect(resolveCoalitionRoots(config, undefined, undefined, "clone"), "clone"), "clone");
  });
  it.skipIf(!workshop)(`Workshop: the same checks on the Workshop copies${workshop ? ` (CRF ${workshop.crf.label}; Lobby ${workshop.lobby.label})` : ` (skipped: ${workshopWhy})`}`, () => {
    const input = workshopRun(workshop!);
    for (const warning of input.warnings) console.log(warning);
    assertDrift(input, "workshop");
  });
  it("a guide finding reaches the drift assertion", () => {
    const roots = resolveCoalitionRoots(config, undefined, undefined, "clone");
    const present = GUIDE_PIN.safe.find(([name]) => name === "COAL_Barracks_L")![1];
    const wrapped = {
      ...roots,
      crf: {
        ...roots.crf,
        list(dir: string) {
          const files = roots.crf.list(dir);
          if (dir !== "Prefabs/Compositions") return files;
          return present ? files.filter((p) => !safeFile(p, "COAL_Barracks_L")) : [...files, BARRACKS];
        },
      },
    };
    const finding = `G2: COAL_Barracks_L ${present ? "gone from CRF" : `now present in CRF (${BARRACKS})`}: review SAFE and the pin [mission-checks.ts SAFE]`;
    expect(collect(roots, "clone").guide).toEqual([]);
    const input = collect(wrapped, "clone");
    expect(input.guide).toEqual([finding]);
    expect(receivedDrift(input, "clone")).toContain(finding);
  });
  const reason = "skip" in registration ? ` (${registration.skip})` : "";
  it.skipIf("skip" in registration)(`guide safe and avoid facts in the game data${reason}`, () => {
    if (!("run" in registration)) throw new Error("No registration result for a running game drift check");
    const start = performance.now();
    const facts = readGameFacts(config.gamePath, vi.spyOn);
    const lines = gameVerdict(registration.run, facts, GUIDE_PIN);
    const elapsed = Math.round(performance.now() - start);
    if ("warnings" in facts) for (const warning of facts.warnings) console.log(warning);
    console.log(`Guide game index and verdict: ${elapsed} ms`);
    expect(lines, lines.join("\n")).toEqual([]);
  }, 120_000);
});

describe("synthetic Workshop drift", () => {
  let root: string;
  beforeAll(() => {
    root = fs.mkdtempSync(join(os.tmpdir(), "guide-drift-"));
    console.log(`Workshop fixtures: ${root}`);
  });

  function layer(id: string, dir: string) {
    return { ...makeLayer({ id, guid: "", title: id, source: "workshop", dir }, 0), label: id };
  }

  it("mixed Workshop paks give an incomplete verdict", () => {
    const crf = join(root, "wb", "crf");
    const lobby = join(root, "wb", "lobby");
    writeGoodPak(join(crf, "a.pak"), [BARRACKS]);
    const bad = writeBadPak(join(crf, "b.pak"));
    writeGoodPak(join(lobby, "a.pak"), ["Prefabs/Unrelated.et"]);
    const roots = { crf: layer("CRF", crf), lobby: layer("Lobby", lobby) };
    const pin = { ...FIXTURE_PIN, safe: [...FIXTURE_PIN.safe, FIXTURE_PIN.safe.find(([name]) => name === "COAL_Helipad_L")!] };
    const incomplete = `Workshop index incomplete (pak ${bad}: parse failed)`;
    for (let run = 0; run < 2; run++) {
      const lines = receivedDrift(workshopRun(roots, pin), "workshop");
      expect(lines.filter((l) => l.startsWith("Workshop index incomplete"))).toEqual([incomplete]);
      expect(lines).toContain("G1: COAL_Helipad_L duplicated in safe pin [mission-checks.ts SAFE]");
      expect(lines.filter((l) => l.startsWith("G2:"))).toEqual([]);
    }
  });

  it("Workshop guide facts follow the current files", () => {
    const crf = join(root, "wc", "crf");
    const lobby = join(root, "wc", "lobby");
    const path = "prefabs/compositions/Slotted/SlotFlatLarge/COAL_Barracks_L_US_01.et";
    const pak = writeGoodPak(join(crf, "a.pak"), [path.replace("COAL_", "XXXX_")]);
    fs.utimesSync(pak, 1700000000, 1700000000);
    writeGoodPak(join(lobby, "a.pak"), ["Prefabs/Unrelated.et"]);
    const roots = { crf: layer("CRF", crf), lobby: layer("Lobby", lobby) };
    const size = fs.statSync(pak).size;
    const { sig } = pakSig(crf);
    expect(workshopRun(roots, FIXTURE_PIN).guide).toEqual([]);
    writeGoodPak(pak, [path]);
    fs.utimesSync(pak, 1700000000, 1700000000);
    expect(fs.statSync(pak).size).toBe(size);
    expect(pakSig(crf).sig).toBe(sig);
    const lines = receivedDrift(workshopRun(roots, FIXTURE_PIN), "workshop");
    expect(lines).toContain(`G2: COAL_Barracks_L now present in CRF (${path}): review SAFE and the pin [mission-checks.ts SAFE]`);
    expect(lines.filter((l) => l.startsWith("Workshop index incomplete"))).toEqual([]);
  });
});
