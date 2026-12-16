import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workbenchErrors } from "../../src/tools/mission-pr-draft.js";
import { parseScriptErrors } from "../../src/workbench/script-errors.js";
import { rmSync } from "../helpers/rm-tree.js";

const faction = (id: string) => `10:00:02.000 SCRIPT    (E): 'SCR_Faction' is trying to set friendly factions on init but '${id}' is not a valid SCR_Faction!`;
const vme = (fn: string, file = "Scripts/Game/scr_playeridentityutils.c") => [
  "10:00:03.000 SCRIPT    (E): Virtual Machine Exception",
  "Reason: Dedicated server is not correctly configured to connect to the BI backend",
  "Class: 'SameClass'",
  "Function: 'SameBlock'",
  "Stack trace:",
  `${file}:40 Function ${fn}`,
  "",
].join("\n");

describe("known noise in named Workbench logs", () => {
  let folder: string;
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "known-noise-")); });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));
  const read = (text: string, bestEffort?: true) => {
    writeFileSync(join(folder, "error.log"), text);
    return workbenchErrors(async () => [{ folder, pid: 1, created: 2, valid: () => true, why: "launch record", bestEffort }], { run: "wb-1-2", port: 5775 });
  };
  it("suppresses only the two exact faction messages and shows their counts", async () => {
    const lines = [faction("11"), faction("12"), faction("11")].join("\n");
    expect(await read(lines)).toMatchObject({ status: "pass", text: expect.stringMatching(/0 script errors.*KN-1 x2.*KN-2 x1/) });
    expect(await read(lines, true)).toMatchObject({ status: "not run", text: expect.stringMatching(/clean log is not proof.*KN-1 x2.*KN-2 x1/) });
  });
  it.each([faction("13"), faction("UK"), faction("11") + " extra", faction("11") + " "])("fails on near-miss %s while still counting KN-1", async line => {
    expect(await read([faction("11"), line].join("\n"))).toMatchObject({ status: "fail", text: expect.stringMatching(/1 script error.*KN-1 x1/) });
  });
  it("counts the BI backend exception only at its documented top frame", async () => {
    expect(await read(vme("GetPlayerIdentityId"))).toMatchObject({ status: "pass", text: expect.stringMatching(/0 VM exceptions.*KN-3 x1/) });
    expect(await read(vme("GetPlayerIdentityId", "Other.c"))).toMatchObject({ status: "fail", text: expect.stringContaining("1 VM exception") });
  });
  it("separates functions on the same top frame file and line before matching KN-3", async () => {
    const mixed = [vme("GetPlayerIdentityId"), vme("OtherFunction")].join("\n");
    const parsed = await parseScriptErrors(mixed.split("\n"));
    expect(parsed.groups.map(g => [g.frames[0].func, g.count])).toEqual([["GetPlayerIdentityId", 1], ["OtherFunction", 1]]);
    expect(await read(mixed)).toMatchObject({ status: "fail", text: expect.stringMatching(/1 VM exception.*KN-3 x1/) });
  });
});
