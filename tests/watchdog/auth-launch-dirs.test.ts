import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "../helpers/rm-tree.js";
import type { Config } from "../../src/config.js";
import { loadSetOf } from "../../src/watchdog/auth.js";

const root = mkdtempSync(join(tmpdir(), "emcp-auth-dirs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const addon = (dir: string, name: string, guid: string, deps: string[], files: Record<string, string> = {}) => {
  const d = join(root, dir, name);
  mkdirSync(join(d, "Scripts", "Game"), { recursive: true });
  writeFileSync(join(d, "addon.gproj"), `GameProject {\n ID "${name}"\n GUID "${guid}"\n Dependencies {\n  ${deps.map((x) => `"${x}"`).join(" ")}\n }\n}\n`);
  for (const [p, t] of Object.entries(files)) writeFileSync(join(d, p), t);
  return d;
};

describe("script authorization looks up the launch's own addons dirs", () => {
  it("finds a script only the replacement copy of a dependency has", () => {
    addon("Old", "Dep", "1111111111111111", [], { "Scripts/Game/Old.c": "// old\n" });
    addon("Current", "Dep", "1111111111111111", [], { "Scripts/Game/New.c": "// new\n" });
    const mission = addon("projects", "Mission", "2222222222222222", ["1111111111111111"]);
    const config = { projectPath: join(root, "projects"), addonsDir: join(root, "Old"), workshopPath: join(root, "ws"), gamePath: join(root, "game") } as Config;
    const set = loadSetOf(config, `"C:\\Tools\\Workbench.exe" -gproj "${join(mission, "addon.gproj")}" -addonsDir "${join(root, "Current")}"`);
    expect(set?.find("Scripts/Game/New.c")?.source()).toBe("// new\n");
    expect(set?.find("Scripts/Game/Old.c")).toBeUndefined();
  });
});
