import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";
import { forbiddenRoot } from "../../src/utils/safe-path.js";

const root = mkdtempSync(join(tmpdir(), "ws-download-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dep = join(root, "Server", "addons", "Dep");
const mine = join(root, "Mods", "Mine");
mkdirSync(join(dep, "Prefabs"), { recursive: true });
mkdirSync(join(mine, "Prefabs"), { recursive: true });
writeFileSync(join(dep, "addon.gproj"), "");
writeFileSync(join(dep, "ServerData.json"), "{}");
writeFileSync(join(mine, "Mine.gproj"), "");
const config = { projectPath: join(root, "Mods") } as Config;

describe("forbiddenRoot refuses a Workshop download outside the known caches", () => {
  it("refuses the download and files below it", () => {
    expect(forbiddenRoot(config, dep)).not.toBeNull();
    expect(forbiddenRoot(config, join(dep, "Prefabs", "New.et"))).not.toBeNull();
  });

  it("refuses a packed download that has data.pak but no .gproj, also below a folder not made yet", () => {
    const packed = join(root, "Server", "addons", "Packed");
    mkdirSync(packed, { recursive: true });
    writeFileSync(join(packed, "data.pak"), "");
    writeFileSync(join(packed, "ServerData.json"), "{}");
    expect(forbiddenRoot(config, join(packed, "Build", "out.pak"))).not.toBeNull();
  });

  it("keeps looking past a build folder with its own data.pak inside a download", () => {
    mkdirSync(join(dep, "Build"), { recursive: true });
    writeFileSync(join(dep, "Build", "data.pak"), "");
    expect(forbiddenRoot(config, join(dep, "Build", "New", "data.pak"))).not.toBeNull();
  });

  it("does not take a folder named like a .gproj for a project", () => {
    mkdirSync(join(dep, "Old", "backup.gproj"), { recursive: true });
    expect(forbiddenRoot(config, join(dep, "Old", "New", "x.et"))).not.toBeNull();
  });

  it("allows an ordinary addon, and stops looking at its .gproj", () => {
    expect(forbiddenRoot(config, join(mine, "Prefabs", "New.et"))).toBeNull();
    writeFileSync(join(root, "Mods", "ServerData.json"), "{}");
    expect(forbiddenRoot(config, join(mine, "Prefabs", "New.et"))).toBeNull();
  });
});
