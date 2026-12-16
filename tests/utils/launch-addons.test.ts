import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rmSync } from "../helpers/rm-tree.js";
import { launchAddonRefusal } from "../../src/utils/launch-addons.js";

const BASE = "58D0FB3206B6F859";
const CORE = "5614BBCCBB55ED1C";
const RALLY = "6566A2D70498DA6B";
const A = "AAAAAAAAAAAAAAAA", B = "BBBBBBBBBBBBBBBB", C = "CCCCCCCCCCCCCCCC";
let root: string;
vi.mock("../../src/utils/game-paths.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/game-paths.js")>()),
  myGamesDir: () => join(root, "My Games"),
}));
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "launch-addons-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function project(path: string, id: string, guid: string, deps: string[] = []) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `GameProject {\n ID "${id}"\n GUID "${guid}"\n Dependencies {\n${deps.map((d) => `  "${d}"`).join("\n")}\n }\n}\n`);
}
function base(dir = join(root, "addons"), deps: string[] = []) {
  project(join(dir, "data", "ArmaReforger.gproj"), "ArmaReforger", BASE, deps);
}
type CapturedCase = {
  expected: "pass" | "refuse";
  cwd: string;
  params: { addonsDir: string; addons: string; profile?: string };
  scan: { path: string; exists: boolean; folders: { name: string; gproj: { file: string; id: string; guid: string; deps: string[] }[] }[] }[];
};
const { cases } = JSON.parse(readFileSync(new URL("../fixtures/556-launch-inputs-fixture.json", import.meta.url), "utf8")) as { cases: Record<string, CapturedCase> };
it.each(Object.entries(cases))("I1 to I3: %s", (_name, c) => {
  const path = (s: string) => s.replace(/[\\]/g, sep).replace(/<([A-Z]+)>/g, (_, token) => join(root, token));
  const cwd = path(c.cwd);
  mkdirSync(cwd, { recursive: true });
  for (const dir of c.scan) {
    if (!dir.exists) continue;
    mkdirSync(path(dir.path), { recursive: true });
    for (const folder of dir.folders) {
      for (const p of folder.gproj) project(join(path(dir.path), folder.name, p.file), p.id, p.guid, p.deps);
    }
  }
  const { addonsDir, addons, profile } = c.params;
  const result = launchAddonRefusal(cwd, ["-addonsDir", path(addonsDir), "-addons", addons, ...(profile ? ["-profile", path(profile)] : [])]);
  if (c.expected === "pass") {
    expect(result).toBeUndefined();
  } else {
    expect(result).toMatch(new RegExp(`Missing ${BASE} \\(ArmaReforger \\(base game data\\)\\), needed by the game, COALITIONFramework`));
    expect(result).toContain(`Missing ${RALLY} (RallyDLC), needed by BritishForces (5AE50EC5B8D6F4AE)`);
    expect(result?.split("\n").slice(1).filter((line) => line.startsWith("- Missing "))).toHaveLength(2);
    expect(result?.split("Searched addon directories:\n")[1]).toBe(
      c.scan.map((dir) => `- ${path(dir.path)}: ${dir.exists ? "found" : "not found"}`).join("\n"),
    );
  }
});

it("I4: refuses an unavailable ID as given", () => {
  base();
  expect(launchAddonRefusal(root, ["-addons", "NotInstalled"])).toContain('Missing "NotInstalled" (GUID unknown), needed by the launch');
});

it("I5: matches GUIDs ignoring case and names an absent GUID", () => {
  base();
  project(join(root, "addons", "a", "one.gproj"), "A", A);
  expect(launchAddonRefusal(root, ["-addons", A.toLowerCase()])).toBeUndefined();
  expect(launchAddonRefusal(root, ["-addons", `${A},${B}`])).toContain(`Missing ${B} (name unknown), needed by the launch`);
});

it("I6: reports the immediate depender of a missing transitive GUID", () => {
  base();
  project(join(root, "addons", "a", "one.gproj"), "AddonA", A, [B]);
  project(join(root, "addons", "b", "one.gproj"), "AddonB", B, [A, C]);
  expect(launchAddonRefusal(root, ["-addons", "addona"])).toContain(`Missing ${C} (name unknown), needed by AddonB (${B})`);
});

it("I7: loads the base game from -addonsDir without a cwd addons folder", () => {
  base(join(root, "extra"));
  expect(launchAddonRefusal(root, ["-addonsDir", join(root, "extra")])).toBeUndefined();
});

it("I8: resolves and trims quoted relative entries with spaces against cwd", () => {
  base(join(root, "extra one"));
  project(join(root, "extra two", "a", "one.gproj"), "A", A);
  expect(launchAddonRefusal(root, ["-addonsDir", ' "extra one" , "extra two" ', "-addons", A])).toBeUndefined();
});

it("I9: the first copy supplies the ID and dependencies", () => {
  base(join(root, "first"));
  project(join(root, "first", "a", "one.gproj"), "FirstA", A);
  project(join(root, "addons", "a", "one.gproj"), "SecondA", A, [B]);
  expect(launchAddonRefusal(root, ["-addonsDir", "first", "-addons", "FirstA"])).toBeUndefined();
});

it("I10: a missing search directory adds nothing and is labeled not found", () => {
  expect(launchAddonRefusal(root, ["-addonsDir", "absent"])).toContain(`- ${join(root, "absent")}: not found`);
});

it("I11: follows an immediate junction and reads every gproj in the target folder", () => {
  base();
  project(join(root, "target", "dev.gproj"), "A", A, [B]);
  project(join(root, "target", "addon.gproj"), "B", B);
  symlinkSync(join(root, "target"), join(root, "addons", "linked"), "junction");
  expect(launchAddonRefusal(root, ["-addons", "A"])).toBeUndefined();
});

it("I12: a gproj without a GUID offers no addon and its folder is named", () => {
  base();
  const folder = join(root, "addons", "broken");
  project(join(folder, "addon.gproj"), "Broken", "");
  const error = launchAddonRefusal(root, ["-addons", "Broken"]);
  expect(error).toContain('Missing "Broken"');
  expect(error).toContain(`Unreadable addon folder (could not read or parse gproj): ${folder}`);
});

it("I13: config mode checks the base game itself, not other addons or the config file", () => {
  const args = ["-config", "not-read.json"];
  expect(launchAddonRefusal(root, args)).toContain(`Missing ${BASE}`);
  base(undefined, [CORE]);
  expect(launchAddonRefusal(root, args)).toBeUndefined();
  expect(launchAddonRefusal(root, [])).toContain(`Missing ${CORE} (core), needed by ArmaReforger (${BASE})`);
});

it("counts an explicit -gproj outside the search dirs and searches profile/addons", () => {
  base();
  project(join(root, "one.gproj"), "A", A, [B]);
  project(join(root, "profile", "addons", "b", "one.gproj"), "B", B);
  expect(launchAddonRefusal(root, ["-gproj", "one.gproj", "-profile", "profile", "-addons", A])).toBeUndefined();
});

it("I16: finds a required addon in the default profile only when -profile is omitted", () => {
  base();
  project(join(root, "My Games", "ArmaReforger", "addons", "a", "one.gproj"), "A", A);
  expect(launchAddonRefusal(root, ["-addons", A])).toBeUndefined();
  expect(launchAddonRefusal(root, ["-addons", A, "-profile", "other"])).toContain(`Missing ${A}`);
});

it("I17: a refusal without -profile lists the default profile addons directory last", () => {
  base();
  const refusal = launchAddonRefusal(root, ["-addonsDir", "extra", "-addons", A]);
  expect(refusal).toContain(`Missing ${A}`);
  expect(refusal?.split("Searched addon directories:\n")[1]).toBe([
    `- ${join(root, "extra")}: not found`,
    `- ${join(root, "addons")}: found`,
    `- ${join(root, "My Games", "ArmaReforger", "addons")}: not found`,
  ].join("\n"));
});
