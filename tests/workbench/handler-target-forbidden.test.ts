import { describe, it, expect, afterAll, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";
import { WorkbenchClient } from "../../src/workbench/client.js";

const root = mkdtempSync(join(tmpdir(), "emcp-htf-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const projects = join(root, "projects");
let n = 0;
const makeAddon = () => {
  const addon = join(projects, `Demo${++n}`);
  mkdirSync(join(addon, "Scripts", "WorkbenchGame"), { recursive: true });
  writeFileSync(join(addon, `Demo${n}.gproj`), `GameProject {\n ID "Demo${n}"\n}\n`);
  return addon;
};
const client = new WorkbenchClient("127.0.0.1", 1, { projectPath: projects } as Config);

describe("handler install checks the handler folder before it exists", () => {
  for (const sub of [["Scripts"], ["Scripts", "WorkbenchGame"]]) {
    it(`refuses when ${sub.join("/")} is forbidden and creates nothing`, async () => {
      const addon = makeAddon();
      const handlerDir = join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP");
      vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", join(addon, ...sub));
      try {
        await expect(client.writeHandlers(addon)).rejects.toThrow(/Refused: .*EnfusionMCP is inside/);
        expect(existsSync(handlerDir)).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  }

  it("named cleanup of an addon without handlers still finds nothing and does not refuse", async () => {
    const addon = makeAddon();
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", join(addon, "Scripts"));
    try {
      const out = await client.cleanupHandlers([addon], { named: true });
      expect(out.deleted).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("handler install checks the git exclude file against forbidden dirs", () => {
  it("refuses when .git is forbidden and leaves the exclude file and handlers untouched", async () => {
    const addon = makeAddon();
    execFileSync("git", ["init", "-q", addon]);
    const exclude = join(addon, ".git", "info", "exclude");
    const before = existsSync(exclude) ? readFileSync(exclude, "utf8") : null;
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", join(addon, ".git"));
    try {
      await expect(client.writeHandlers(addon)).rejects.toThrow(/Refused: .*exclude/);
      expect(existsSync(exclude) ? readFileSync(exclude, "utf8") : null).toBe(before);
      expect(existsSync(join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
