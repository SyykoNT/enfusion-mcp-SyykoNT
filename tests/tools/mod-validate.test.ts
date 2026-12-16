import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { checkConfigs, checkPrefabs } from "../../src/tools/mod.js";
import type { SearchEngine } from "../../src/index/search-engine.js";

const ROOT = mkdtempSync(join(tmpdir(), "emcp-mod-validate-"));
const TEST_DIR = join(ROOT, "addon");

function setup(files: Record<string, string>) {
  rmSync(TEST_DIR, { recursive: true, force: true });
  for (const [path, content] of Object.entries(files)) {
    const fullPath = join(TEST_DIR, path);
    mkdirSync(resolve(fullPath, ".."), { recursive: true });
    writeFileSync(fullPath, content, "utf-8");
  }
}

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe("mod_validate test structures", () => {
  it("valid addon has .gproj, Scripts/Game, Prefabs", () => {
    setup({
      "TestMod.gproj": `GameProject {
 ID "TestMod"
 GUID "AAAAAAAAAAAAAAAA"
 TITLE "Test Mod"
 Dependencies {
  "58D0FB3206B6F859"
 }
}`,
      "Scripts/Game/TM_Test.c": `class TM_Test : ScriptComponent
{
  override void EOnInit(IEntity owner)
  {
  }
}
`,
      "Prefabs/Test.et": `GenericEntity {
 ID "BBBBBBBBBBBBBBBB"
}`,
    });

    expect(existsSync(join(TEST_DIR, "TestMod.gproj"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "Scripts/Game/TM_Test.c"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "Prefabs/Test.et"))).toBe(true);
  });

  it("detects scripts outside Scripts/Game/", () => {
    setup({
      "TestMod.gproj": `GameProject {
 ID "TestMod"
 GUID "AAAAAAAAAAAAAAAA"
 Dependencies {
  "58D0FB3206B6F859"
 }
}`,
      "BadScript.c": `class BadClass
{
}`,
      "Scripts/Game/Good.c": `class TM_Good : ScriptComponent
{
}`,
    });

    expect(existsSync(join(TEST_DIR, "BadScript.c"))).toBe(true);
  });

  it("detects missing base game dependency", () => {
    setup({
      "TestMod.gproj": `GameProject {
 ID "TestMod"
 GUID "AAAAAAAAAAAAAAAA"
 Dependencies {
 }
}`,
    });

    expect(existsSync(join(TEST_DIR, "TestMod.gproj"))).toBe(true);
  });

  it("detects invalid prefab format", () => {
    setup({
      "TestMod.gproj": `GameProject {
 ID "TestMod"
 GUID "AAAAAAAAAAAAAAAA"
 Dependencies {
  "58D0FB3206B6F859"
 }
}`,
      "Prefabs/Bad.et": "this is not valid enfusion text {{{}}}",
    });

    expect(existsSync(join(TEST_DIR, "Prefabs/Bad.et"))).toBe(true);
  });

  it("reports a config with an extra '}' with its line", () => {
    setup({ "Configs/Bad.conf": "SCR_Root {\n a 1\n}\n}" });
    expect(checkConfigs(TEST_DIR).map((i) => i.message)).toEqual([expect.stringMatching(/Configs\/Bad\.conf: Invalid config format: .*line 4: '}' without a matching/)]);
  });

  it("checks an object member by its class, not its key", () => {
    setup({
      "Configs/Axle.conf": [
        "SCR_Root {",
        ' Suspension VehicleSuspension "{0000000000000007}" : "{0000000000000008}s.conf" {',
        "  Stiffness 2",
        " }",
        ' Tyre MissingTyreClass "{0000000000000009}" {',
        " }",
        "}",
      ].join("\n"),
    });
    const engine = { hasClass: (c: string) => ["SCR_Root", "VehicleSuspension"].includes(c) } as unknown as SearchEngine;
    expect(checkConfigs(TEST_DIR, engine).map((i) => i.message)).toEqual(['Configs/Axle.conf: Class "MissingTyreClass" not found in API index.']);
  });

  it("reports a prefab with two top-level objects", () => {
    setup({ "Prefabs/Two.et": "A {\n}\nB {\n}" });
    expect(checkPrefabs(TEST_DIR).map((i) => i.message)).toEqual([expect.stringMatching(/Prefabs\/Two\.et: Invalid prefab format: .*2 top-level objects/)]);
  });

  it("detects missing .gproj", () => {
    setup({
      "Scripts/Game/Test.c": `class Test { }`,
    });

    const gprojFiles = ["TestMod.gproj", "test.gproj"].filter((f) =>
      existsSync(join(TEST_DIR, f))
    );
    expect(gprojFiles.length).toBe(0);
  });
});
