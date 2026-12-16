import { expect, it } from "vitest";
import { replacements, SAFE_NAMES } from "../../src/coalition/mission-checks.js";
import { AVOID } from "../../src/tools/mission-inspect.js";
import { CRF_EMPTY, crfGuideDrift, driftLines, gameGuideDrift, matcherDrift, pinDrift, sourceOf, type Pin } from "./guide-drift.js";
import { BARRACKS, CRF_FILES, FIXTURE_PIN, GAME_FILES } from "./guide-drift-fixtures.js";
import { GUIDE_PIN } from "./guide-pin.js";

const comp = "Prefabs/Compositions/Slotted";
const editable = "PrefabsEditable/Auto/Compositions/Slotted";
const safeRef = "[mission-checks.ts SAFE]";
const avoidRef = "[mission-inspect.ts AVOID]";
const replacementRef = "[mission-checks.ts replacements]";
const crfPresent = (name: string, path: string) => `G2: ${name} now present in CRF (${path}): review SAFE and the pin ${safeRef}`;
const mediumGone = `G2: CheckpointUnderConstruction_M_US gone from game: review SAFE and the pin ${safeRef}`;
const missingHelipad = `G1: COAL_Helipad_L missing from safe pin ${safeRef}`;
const duplicateHelipad = `G1: COAL_Helipad_L duplicated in safe pin ${safeRef}`;
const missingFiringRange = `G0: FiringRange M Prefabs missing from avoid pin ${avoidRef}`;
const helipad = FIXTURE_PIN.safe.find(([name]) => name === "COAL_Helipad_L")!;
const firingRange = FIXTURE_PIN.avoid.find(([c, s, f]) => c === "FiringRange" && s === "M" && f === "Prefabs")!;
const withoutHelipad = { ...FIXTURE_PIN, safe: FIXTURE_PIN.safe.filter((row) => row !== helipad) };
const twiceHelipad = { ...FIXTURE_PIN, safe: [...FIXTURE_PIN.safe, helipad] };
const withoutFiringRange = { ...FIXTURE_PIN, avoid: FIXTURE_PIN.avoid.filter((row) => row !== firingRange) };

it("the fixture matches every pure check and the production pin covers the code", () => {
  expect(crfGuideDrift(CRF_FILES, FIXTURE_PIN)).toEqual([]);
  expect(gameGuideDrift(GAME_FILES, FIXTURE_PIN)).toEqual([]);
  expect(matcherDrift()).toEqual([]);
  expect(pinDrift(FIXTURE_PIN)).toEqual([]);
  expect(driftLines({ existing: [], code: [], guide: [], warnings: [] }, "clone")).toEqual([]);
  expect(GUIDE_PIN.avoid).toHaveLength(48);
  expect(GUIDE_PIN.safe.map(([name]) => name).sort()).toEqual([...SAFE_NAMES].sort());
  expect(pinDrift(GUIDE_PIN)).toEqual([]);
});

it("(a, u) reports each COAL_ name only from CRF", () => {
  expect(crfGuideDrift([...CRF_FILES, BARRACKS], FIXTURE_PIN)).toEqual([crfPresent("COAL_Barracks_L", BARRACKS)]);
  const names = FIXTURE_PIN.safe.filter(([name]) => sourceOf(name) === "crf");
  expect(names).toHaveLength(6);
  for (const [name] of names) {
    const path = `${comp}/SlotFlatLarge/${name}_US_01.et`;
    expect(crfGuideDrift([...CRF_FILES, path], FIXTURE_PIN)).toEqual([crfPresent(name, path)]);
    expect(gameGuideDrift([...GAME_FILES, path], FIXTURE_PIN)).toEqual([]);
  }
});

it("(b, q) reports a missing vanilla safe name even if its .et.meta files remain", () => {
  const isMediumSafe = (p: string) => p.includes("CheckpointUnderConstruction_M_US_0");
  expect(gameGuideDrift(GAME_FILES.filter((p) => !isMediumSafe(p)), FIXTURE_PIN)).toEqual([mediumGone]);
  expect(gameGuideDrift(GAME_FILES.map((p) => isMediumSafe(p) ? `${p}.meta` : p), FIXTURE_PIN)).toEqual([mediumGone]);
});

it("(c, d) reports added presence and loss in only one family", () => {
  const path = `${comp}/SlotFlatMedium/FiringRange_M_US_01.et`;
  expect(gameGuideDrift([...GAME_FILES, path], FIXTURE_PIN)).toEqual([`G3: FiringRange M Prefabs now present ${avoidRef}`]);
  const files = GAME_FILES.filter((p) => !(p.startsWith("Prefabs/") && p.includes("/LivingArea_L_")));
  expect(gameGuideDrift(files, FIXTURE_PIN)).toEqual([`G3: LivingArea L Prefabs gone ${avoidRef}`]);
});

it("(e) reports an avoided path with no replacement", () => {
  const path = `${comp}/SlotRoadLarge/Barricade_XL_US_01.et`;
  expect(gameGuideDrift([...GAME_FILES, path], FIXTURE_PIN)).toEqual([`G4: ${path} has no guide replacements ${replacementRef}`]);
});

it("(f, f2, l, m) reports missing and duplicate safe and avoid rows without a data change", () => {
  expect(pinDrift(withoutHelipad)).toEqual([missingHelipad]);
  expect(pinDrift(twiceHelipad)).toEqual([duplicateHelipad]);
  expect(pinDrift(withoutFiringRange)).toEqual([missingFiringRange]);
  expect(pinDrift({ ...FIXTURE_PIN, avoid: [...FIXTURE_PIN.avoid, firingRange] })).toEqual([`G0: FiringRange M Prefabs duplicated in avoid pin ${avoidRef}`]);
  const unexpected = ["Other", "M", "Prefabs", false] as unknown as Pin["avoid"][number];
  expect(pinDrift({ ...FIXTURE_PIN, avoid: [...FIXTURE_PIN.avoid, unexpected] })).toEqual([`G0: Other M Prefabs outside the avoid pin combinations ${avoidRef}`]);
});

it("(g) reports every safe variant and both findings when a safe path is avoided", () => {
  const avoid = new RegExp(AVOID.source.replace("|Checkpoint|", "|CheckpointUnderConstruction|Checkpoint|"));
  const paths = GAME_FILES.filter((p) => p.includes("/CheckpointUnderConstruction_"));
  expect(paths).toHaveLength(6);
  expect(gameGuideDrift(GAME_FILES, FIXTURE_PIN, { avoid })).toEqual([
    ...paths.map((p) => `G4: ${p} has no guide replacements ${replacementRef}`),
    ...paths.map((p) => `G5: ${p} is safe but on the avoid list ${avoidRef}`),
  ]);
  expect(matcherDrift({ avoid })).toEqual([
    ...["L", "M", "S"].flatMap((size) => [
      `G5u: ${comp}/SlotFlatLarge/CheckpointUnderConstruction_${size}_US_01.et is safe but on the avoid list ${avoidRef}`,
      `G5u: ${editable}/SlotFlatLarge/E_CheckpointUnderConstruction_${size}_US_01.et is safe but on the avoid list ${avoidRef}`,
    ]),
    `G6: ${comp}/SlotRoadSmall/CheckpointUnderConstruction_S_US_01.et unexpectedly on the avoid list ${avoidRef}`,
  ]);
});

it("(h) requires both forms of FiringRange even if the game has none", () => {
  const avoid = new RegExp(AVOID.source.replace("|FiringRange", ""));
  expect(matcherDrift({ avoid })).toEqual([
    `G6: ${comp}/SlotFlatSmall/FiringRange_S_US_01.et not on the avoid list ${avoidRef}`,
    `G6: ${editable}/SlotFlatSmall/E_FiringRange_S_US_01.et not on the avoid list ${avoidRef}`,
  ]);
});

it("(i) reports both a missing Helipad_L replacement and its unreachable safe row", () => {
  const path = `${comp}/SlotFlatLarge/Helipad_L_US_01.et`;
  expect(matcherDrift({ replacements: (p) => p === path ? [] : replacements(p) })).toEqual([
    `G6: ${path} has no guide replacements ${replacementRef}`,
    `G7: Helipad_L unreachable (${path}) ${safeRef}`,
  ]);
});

it("(j, j2, j3) reports an unusable CRF list while keeping independent code findings", () => {
  const lines = (files: string[], pin: Pin) => driftLines({
    existing: [], code: pinDrift(pin), guide: crfGuideDrift(files, pin), warnings: [],
  }, "clone");
  expect(lines([], FIXTURE_PIN)).toEqual([CRF_EMPTY]);
  expect(lines([], withoutHelipad)).toEqual([missingHelipad, CRF_EMPTY]);
  expect(lines([`${BARRACKS}.meta`], { ...twiceHelipad, avoid: withoutFiringRange.avoid })).toEqual([
    missingFiringRange, duplicateHelipad, CRF_EMPTY,
  ]);
});

it("(n) checks both synthetic forms of even an absent COAL_ name", () => {
  const avoid = new RegExp(`${AVOID.source}|COAL_Helipad_L_01\\.et$`);
  expect(matcherDrift({ avoid })).toEqual([
    `G5u: ${comp}/SlotFlatLarge/COAL_Helipad_L_01.et is safe but on the avoid list ${avoidRef}`,
    `G5u: ${editable}/SlotFlatLarge/E_COAL_Helipad_L_01.et is safe but on the avoid list ${avoidRef}`,
  ]);
});

it("(p) counts a CRF .et but not its .et.meta", () => {
  const files = [...CRF_FILES];
  expect(crfGuideDrift(files, FIXTURE_PIN)).toEqual([]);
  files.push(`${BARRACKS}.meta`);
  expect(crfGuideDrift(files, FIXTURE_PIN)).toEqual([]);
  files.push(BARRACKS);
  expect(crfGuideDrift(files, FIXTURE_PIN)).toEqual([crfPresent("COAL_Barracks_L", BARRACKS)]);
});
