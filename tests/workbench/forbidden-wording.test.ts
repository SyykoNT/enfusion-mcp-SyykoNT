import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";
import { checkPackOutput } from "../../src/workbench/cli.js";
import { WorkbenchClient, WorkbenchError } from "../../src/workbench/client.js";

const root = mkdtempSync(join(tmpdir(), "emcp-fw-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const game = join(root, "game");
const projects = join(root, "projects");
const addon = join(projects, "MyAddon");
const inGame = join(game, "Addon");
for (const d of [addon, inGame]) mkdirSync(d, { recursive: true });
const config = { projectPath: projects, addonsDir: join(root, "extra"), gamePath: game, workbenchPath: join(root, "tools") } as Config;
const SHARE = "is a network share or device path, or cannot be read";
const adminShare = `\\\\localhost\\${root[0]}$\\`;
const shareReachable = process.platform === "win32" && existsSync(adminShare);
const viaShare = (p: string) => adminShare + p.slice(3);
const check = (out: string) => checkPackOutput(config, addon, "1111111111111111", out);

describe("checkPackOutput refusal text", () => {
  it("I1: names the root for a path inside the game install", () => {
    expect(check(join(game, "x"))).toBe(`outputPath is inside ${game} (Workshop cache / install). Choose a folder outside it.`);
  });

  it.skipIf(!shareReachable)("I2: calls a UNC path a network share", () => {
    expect(check(viaShare(join(root, "packed")))).toBe(`outputPath ${SHARE}. Choose a folder outside it.`);
  });

  it("I3: calls an unreadable path unreadable", () => {
    expect(check(join(root, "bad\0folder"))).toBe(`outputPath ${SHARE}. Choose a folder outside it.`);
  });

  it("I4: allows a free folder and still refuses the addon and the addons dirs", () => {
    expect(check(join(root, "packed", "MyAddon"))).toBeNull();
    expect(check(addon)).toMatch(/inside the addon itself/);
    expect(check(join(projects, "x"))).toMatch(/inside an addons dir/);
  });
});

describe("handler cleanup refusal text (no Workbench connection)", () => {
  const client = new WorkbenchClient("127.0.0.1", 1, config);
  const refusal = async (modDir: string) => {
    try {
      await client.cleanupHandlers([modDir], { named: true });
    } catch (e) {
      expect(e).toBeInstanceOf(WorkbenchError);
      return { code: (e as WorkbenchError).code, message: (e as WorkbenchError).message };
    }
    throw new Error("not refused");
  };
  const handler = (modDir: string) => {
    const dir = join(modDir, "Scripts", "WorkbenchGame", "EnfusionMCP");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "EMCP_X.c"), "x");
    return join(dir, "EMCP_X.c");
  };

  it("I5: names the root for an addon inside a forbidden root", async () => {
    const file = handler(inGame);
    expect(await refusal(inGame)).toEqual({
      code: "LAUNCH_FAILED",
      message: `Refused: ${inGame} is inside ${game} (game or Tools install, Workshop cache, or ENFUSION_FORBIDDEN_DIRS).`,
    });
    expect(existsSync(file)).toBe(true);
  });

  it.skipIf(!shareReachable)("I6: calls a UNC addon a network share and deletes nothing", async () => {
    const file = handler(addon);
    expect(await refusal(viaShare(addon))).toEqual({ code: "LAUNCH_FAILED", message: `Refused: ${viaShare(addon)} ${SHARE}.` });
    expect(existsSync(file)).toBe(true);
  });
});
