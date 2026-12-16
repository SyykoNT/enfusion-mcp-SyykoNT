import { describe, it, expect, vi, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";
import { saveRefusal } from "../../src/tools/wb-editor.js";

const root = mkdtempSync(join(tmpdir(), "save-layers-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const worlds = join(root, "M", "Worlds");
mkdirSync(join(worlds, "W_Layers", "Sub"), { recursive: true });
writeFileSync(join(root, "M", "M.gproj"), 'GameProject {\n ID "M"\n}\n');
writeFileSync(join(worlds, "W.ent"), "");
const info = { worldPath: "Worlds/W.ent", absPath: join(worlds, "W.ent") };
const refusal = (forbidden: string, protectedAddons?: string[]) => {
  vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", forbidden);
  try {
    return saveRefusal(info, { projectPath: root, protectedAddons } as Config);
  } finally {
    vi.unstubAllEnvs();
  }
};

describe("wb_save checks the world's layer folder", () => {
  it("refuses when the layer folder is forbidden", () => {
    expect(refusal(join(worlds, "W_Layers"))?.text).toContain("W_Layers");
  });

  it("refuses when a forbidden dir lies inside the layer folder", () => {
    expect(refusal(join(worlds, "W_Layers", "Sub"))?.text).toContain("Sub");
  });

  it("refuses when a junction inside the layer folder leads into a forbidden dir", () => {
    const outside = join(root, "Game", "Town");
    mkdirSync(outside, { recursive: true });
    const link = join(worlds, "W_Layers", "Town");
    symlinkSync(outside, link, "junction");
    try {
      expect(refusal(join(root, "Game"))?.text).toContain("Game");
    } finally {
      rmSync(link, { recursive: false, force: true });
    }
  });

  it("refuses when a junction inside the layer folder leads into a protected addon", () => {
    const lib = join(root, "Library");
    mkdirSync(join(lib, "Layers"), { recursive: true });
    writeFileSync(join(lib, "Library.gproj"), 'GameProject {\n ID "Library"\n}\n');
    const link = join(worlds, "W_Layers", "Lib");
    symlinkSync(join(lib, "Layers"), link, "junction");
    try {
      expect(refusal(join(root, "elsewhere"), ["Library"])?.text).toMatch(/library, a protected addon/i);
    } finally {
      rmSync(link, { recursive: false, force: true });
    }
  });

  it("refuses when a junction inside the layer folder is a protected addon's own root", () => {
    const lib = join(root, "Library2");
    mkdirSync(lib, { recursive: true });
    writeFileSync(join(lib, "Library2.gproj"), 'GameProject {\n ID "Library2"\n}\n');
    const link = join(worlds, "W_Layers", "Lib2");
    symlinkSync(lib, link, "junction");
    try {
      expect(refusal(join(root, "elsewhere"), ["Library2"])?.text).toMatch(/library2, a protected addon/i);
    } finally {
      rmSync(link, { recursive: false, force: true });
    }
  });

  it("refuses when the _Layers folder itself is a junction to a protected addon's root", () => {
    const lib = join(root, "Library3");
    mkdirSync(lib, { recursive: true });
    writeFileSync(join(lib, "Library3.gproj"), 'GameProject {\n ID "Library3"\n}\n');
    const w2 = join(worlds, "V.ent");
    writeFileSync(w2, "");
    symlinkSync(lib, join(worlds, "V_Layers"), "junction");
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", "");
    try {
      expect(saveRefusal({ worldPath: "Worlds/V.ent", absPath: w2 }, { projectPath: root, protectedAddons: ["Library3"] } as Config)?.text).toMatch(/library3, a protected addon/i);
    } finally {
      vi.unstubAllEnvs();
      rmSync(join(worlds, "V_Layers"), { recursive: false, force: true });
    }
  });

  it("allows a save when neither the world nor its layers are forbidden", () => {
    expect(refusal(join(root, "elsewhere"))).toBeNull();
    expect(refusal(join(worlds, "Other_Layers"))).toBeNull();
  });
});
