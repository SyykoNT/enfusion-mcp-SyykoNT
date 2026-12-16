import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const textureOwner = (pid: number, created: number) => async () => {
  const root = mkdtempSync(join(tmpdir(), "emcp-texture-"));
  mkdirSync(join(root, "Textures"));
  writeFileSync(join(root, "addon.gproj"), 'GameProject {\n GUID "1111111111111111"\n}\n');
  writeFileSync(join(root, "Textures", "T.edds.meta"), 'MetaFileClass {\n Name "{0123456789ABCDEF}Textures/T.edds"\n Configurations {\n  PNGResourceClass PC {\n  }\n }\n}\n');
  return { pid, created, gproj: join(root, "addon.gproj"), addonsDir: root, owned: true };
};
