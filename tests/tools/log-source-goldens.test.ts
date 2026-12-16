import { expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerLogRead } from "../../src/tools/log-read.js";
import { registerLogWatch } from "../../src/tools/log-watch.js";
import { registerScriptErrors } from "../../src/tools/script-errors.js";

const home = vi.hoisted(() => ({ root: "" }));
vi.mock("../../src/utils/game-paths.js", async original => ({
  ...await original<typeof import("../../src/utils/game-paths.js")>(), myGamesDir: () => home.root
}));

it("keeps the complete other-source replies without consulting ownership", async () => {
  const root = home.root = mkdtempSync(join(tmpdir(), "log-golden-"));
  vi.stubEnv("ENFUSION_WORKBENCH_PROFILE", join(root, "wb"));
  vi.spyOn(Date, "now").mockReturnValue(1796122800000);
  try {
    const portablePath = (path: string, base: string, separator: string) =>
      path.startsWith(base + separator) ? "<root>" + path.slice(base.length).replaceAll(separator, "/") : path;
    const jsonPath = (path: string) => JSON.stringify(path).slice(1, -1);
    const config = { serverProfilePath: join(root, "server"), clientProfilesRoot: join(root, "clients"), projectPath: join(root, "projects"), logRoots: [join(root, "custom")] } as Config;
    const sess = "logs_2026-12-01_10-00-00";
    for (const base of ["ArmaReforger", "server", "dst", "peer1", "wb", "custom"]) {
      const f = join(root, base, "logs", sess); mkdirSync(f, { recursive: true });
      writeFileSync(join(f, "console.log"), `10:00:00.000 SCRIPT    (E): ${base} sentinel\n`);
    }
    mkdirSync(join(root, "wb", "profile"));
    writeFileSync(join(root,"wb/profile/wbSettingsDump.ini"), String.raw`ScriptTools\SCR_DedicatedServerPlugin="m_sProfile \"dst\"","PeerConfig {","Profile \"peer\"","}"`);
    type Handler = (args: Record<string, unknown>) => Promise<{content: { text: string }[]}>;
    const h: Record<string, Handler> = {};
    const server = { registerTool: (n: string, _: unknown, handler: Handler) => { h[n] = handler; } } as unknown as McpServer;
    const resolver = vi.fn(async () => { throw new Error("unexpected ownership check"); });
    for (const reg of [registerLogRead, registerLogWatch, registerScriptErrors]) reg(server, config, resolver);
    const custom = config.logRoots![0], file = join(custom, "logs", sess, "console.log");
    for (const [tool, sources] of [
      ["log_read", ["server", "game", custom, "path"]],
      ["log_watch", ["server", "client", "dstServer", "dstPeers", "path"]],
      ["script_errors", ["server", "game", "dstServer", "dstPeers", "logPath"]]
    ] as const) for (const source of sources) {
      const args = { file: "console", sessions: 1, limit: 20, frames: 5, from: "start", action: "scan", instance: "default", timeoutSec: 1,
        ...(source === "logPath" ? { logPath: file, source: "server" } : { source, ...(source === "path" && { path: file }) }) };
      const r = await h[tool](args);
      const text = r.content[0].text
        .replace(/^(## Script runtime errors: )?([^\n]+?\.log)(?=\n|, )/, (_, prefix = "", path: string) =>
          prefix + portablePath(path, root, sep))
        .replace(/^(  "file": ")([^\n]+)(?=",$)/m, (_, prefix: string, path: string) =>
          prefix + portablePath(path, jsonPath(root), jsonPath(sep)));
      expect(text, `${tool} ${source}`).toContain(tool === "log_watch" ? "scan: 1 lines" : "sentinel");
      expect(text).toMatchSnapshot(`${tool} ${source === custom ? "root" : source}`);
    }
    expect(resolver).not.toHaveBeenCalled();
  } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
});
