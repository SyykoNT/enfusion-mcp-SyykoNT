import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { SearchEngine } from "../../src/index/search-engine.js";
import type { PatternLibrary } from "../../src/patterns/loader.js";
import { registerMod } from "../../src/tools/mod.js";
import { resolveGuardRepo } from "../../src/tools/addon-git-guard.js";
import { releaseAudit } from "../../src/tools/release-audit.js";
import { resolveWriteAddon } from "../../src/utils/game-paths.js";
import { FORBIDDEN_HINT, forbiddenReason, forbiddenRoot } from "../../src/utils/safe-path.js";

const root = mkdtempSync(join(tmpdir(), "emcp-fr-"));
const game = join(root, "game");
const projects = join(root, "projects");
mkdirSync(game);
mkdirSync(projects);
const config = { projectPath: projects, gamePath: game, workbenchPath: join(root, "tools") } as Config;
const SHARE = "is a network share or device path, or cannot be read";
const nul = join(root, "bad\0folder");
const adminShare = `\\\\localhost\\${root[0]}$\\`;
const shareReachable = process.platform === "win32" && existsSync(adminShare);
const viaShare = (p: string) => adminShare + p.slice(3);

describe("forbiddenReason", () => {
  it("names the root for a path inside it, with the hint when given", () => {
    expect(forbiddenReason(join(game, "x"), game)).toBe(`is inside ${game}`);
    expect(forbiddenReason(join(game, "x"), game, FORBIDDEN_HINT)).toBe(`is inside ${game}${FORBIDDEN_HINT}`);
  });

  it("names the root for a path that is the root itself", () => {
    expect(forbiddenRoot(config, game)).toBe(game);
    expect(forbiddenReason(game, game)).toBe(`is inside ${game}`);
  });

  it("calls a path that cannot be read a network share or device path, or unreadable", () => {
    expect(forbiddenRoot(config, nul)).toBe(nul);
    expect(forbiddenReason(nul, nul, FORBIDDEN_HINT)).toBe(SHARE);
  });

  it.skipIf(!shareReachable)("calls a UNC path a network share or device path", () => {
    expect(forbiddenReason(viaShare(projects), forbiddenRoot(config, viaShare(projects))!, FORBIDDEN_HINT)).toBe(SHARE);
  });
});

describe("callers no longer print X is inside X", () => {
  it("resolveWriteAddon", () => {
    const r = resolveWriteAddon(config, { projectPath: nul });
    expect("error" in r && r.error).toBe(`Refused: ${nul} ${SHARE}. Copy what you need into your own addon.`);
  });

  it("mod create", async () => {
    let mod!: (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
    registerMod({ registerTool: (_n: string, _d: unknown, h: typeof mod) => { mod = h; } } as unknown as McpServer, config, {} as SearchEngine, { get: () => undefined, list: () => [] } as unknown as PatternLibrary);
    const r = await mod({ action: "create", name: "Nope", projectPath: nul });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe(`Refused: ${join(nul, "Nope")} ${SHARE}. Create the addon in your own projects folder.`);
  });

  it.skipIf(!shareReachable)("release_audit, with the addon given as a share", () => {
    const addon = join(projects, "Audited");
    mkdirSync(addon);
    writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n ID "Audited"\n}\n');
    const r = releaseAudit(config, { gprojPath: join(viaShare(addon), "addon.gproj") });
    const message = "json" in r ? r.json.findings.map((f) => f.message).join() : r.error;
    expect(message).toBe(`${viaShare(addon)} ${SHARE}; not audited`);
  });

  it.skipIf(!shareReachable)("addon_git_guard, with the projects folder given as a share", () => {
    const addon = join(projects, "Shared");
    mkdirSync(addon);
    writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n ID "Shared"\n}\n');
    const r = resolveGuardRepo({ ...config, projectPath: viaShare(projects) }, "Shared");
    expect("error" in r && r.error).toBe(`Refused: ${join(viaShare(projects), "Shared")} ${SHARE}.`);
  });
});
