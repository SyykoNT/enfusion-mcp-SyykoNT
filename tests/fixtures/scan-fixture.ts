import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import type { Config } from "../../src/config.js";
import { buildTestPak } from "../pak/test-pak.js";

const vanilla = "58D0FB3206B6F859", packed = "ABCDEF0123456789", loose = "FEDCBA9876543210";
const gproj = (id: string, guid: string, deps: string[]) =>
  `GameProject {\n ID "${id}"\n GUID "${guid}"\n TITLE "${id}"\n Dependencies {\n  ${deps.map((d) => `"${d}"`).join("\n  ")}\n }\n}\n`;

export function buildScanFixture() {
  const root = mkdtempSync(join(tmpdir(), "emcp-scan-text-"));
  try {
    const gamePath = join(root, "game with caf\u00e9") + sep, workshopPath = join(root, "workshop"), projectPath = join(root, "projects");
    const profile = join(root, "profile");
    const put = (file: string, value: string | Buffer) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, value);
    };
    const base = join(gamePath, "addons", "data"), addon = join(workshopPath, `Packed_${packed}`), project = join(projectPath, "Loose");
    put(join(base, "ArmaReforger.gproj"), gproj("ArmaReforger", vanilla, []));
    put(join(base, "data.pak"), buildTestPak([
      { path: "Scripts/Game/Base.c", content: "FindMe in the game\n", compress: true },
      ...Array.from({ length: 3000 }, (_, i) => ({ path: `Scripts/Game/Fill${i}.c`, content: "// content\n", compress: true })),
    ]));
    put(join(addon, "dev.gproj"), gproj("Packed", packed, [vanilla]));
    put(join(addon, "ServerData.json"), JSON.stringify({ id: packed, name: "Packed", revision: { version: "1.0.0" } }));
    put(join(addon, "data.pak"), buildTestPak([
      { path: "Scripts/Game/Packed.c", content: "FindMe packed\n", compress: true },
      { path: "Strings/Packed.st", content: "FindMe in a string table\n", compress: false },
    ]));
    put(join(project, "addon.gproj"), gproj("Loose", loose, [vanilla, packed]));
    put(join(project, "Scripts/Game/Loose.c"), "FindMe loose\n");
    put(join(project, "Strings/Loose.st"), "FindMe in a loose string table\n");
    mkdirSync(profile);
    return { root, base, addon, project, profile, config: { gamePath, workshopPath, projectPath, addonsDir: projectPath } as Config & { workshopPath: string } };
  } catch (e) {
    rmSync(root, { recursive: true, force: true });
    throw e;
  }
}
