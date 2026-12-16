import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";
import { WorkbenchClient } from "../../src/workbench/client.js";

const root = mkdtempSync(join(tmpdir(), "emcp-call-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const projects = join(root, "projects");
const handler = (dir: string) => {
  const h = join(dir, "Scripts", "WorkbenchGame", "EnfusionMCP");
  mkdirSync(h, { recursive: true });
  writeFileSync(join(h, "EMCP_WB_Ping.c"), "x");
  return join(h, "EMCP_WB_Ping.c");
};

describe("wb_cleanup all=true deletes only from addons", () => {
  it.skipIf(process.platform !== "win32")("keeps handler files in a folder without a .gproj and still cleans an addon", async () => {
    const backup = handler(join(projects, "Backup"));
    mkdirSync(join(projects, "Backup", "archive.gproj"));
    const addon = join(projects, "Demo");
    const inAddon = handler(addon);
    writeFileSync(join(addon, "Demo.gproj"), 'GameProject {\n ID "Demo"\n}\n');
    const client = new WorkbenchClient("127.0.0.1", 1, { projectPath: projects } as Config);
    const out = await client.cleanupHandlers(await client.projectAddons(true), { named: false });
    expect(existsSync(backup)).toBe(true);
    expect(existsSync(inAddon)).toBe(false);
    expect(out.deleted.map((d) => d.modDir)).toEqual([addon]);
  });
});
