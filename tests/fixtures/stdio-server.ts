import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { buildScanFixture } from "./scan-fixture.js";

type Fixture = ReturnType<typeof buildScanFixture>;
type Call = (tool: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;

export function serverEnv(fx: Fixture, home: string): Record<string, string> {
  return {
    ...getDefaultEnvironment(),
    ...(process.env.MCP_TEST_STORE_AUDIT ? {
      MCP_TEST_STORE_AUDIT: process.env.MCP_TEST_STORE_AUDIT,
      NODE_OPTIONS: process.env.NODE_OPTIONS ?? "",
    } : {}),
    USERPROFILE: home,
    HOME: home,
    ENFUSION_GAME_PATH: fx.config.gamePath,
    ENFUSION_WORKSHOP_PATH: fx.config.workshopPath,
    ENFUSION_PROJECT_PATH: fx.config.projectPath,
    ENFUSION_ADDONS_DIR: fx.config.projectPath,
    ENFUSION_WORKBENCH_PROFILE: fx.profile,
    ENFUSION_WB_AUTOWATCH: "off",
  };
}

export function storeFolder(tree: string, env: Record<string, string>, home: string): string {
  const config = pathToFileURL(resolve(tree, "src", "config.ts")).href;
  const code = `import(${JSON.stringify(config)}).then((m) => import("node:path").then((p) => console.log(p.join(m.MCP_HOME, "pak-text"))))`;
  const store = execFileSync(process.execPath, ["--import", "tsx", "-e", code], { cwd: resolve(tree), env, encoding: "utf-8" }).trim().split("\n").at(-1)!;
  if (!resolve(store).startsWith(resolve(home) + sep)) throw new Error(`the store folder ${store} is outside the temp home ${home}`);
  return store;
}

export const tempHome = () => mkdtempSync(join(tmpdir(), "emcp-stdio-home-"));

export async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = tempHome();
  try {
    return await fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export const withStdioServer = <T>(tree: string, fx: Fixture, fn: (call: Call, store: string) => Promise<T>, onHome?: (home: string) => void): Promise<T> =>
  withHome(async (h) => {
    onHome?.(h);
    const env = serverEnv(fx, h);
    const store = storeFolder(tree, env, h);
    const client = new Client({ name: "replies", version: "0" });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", join(resolve(tree), "src", "index.ts")], cwd: resolve(tree), env, stderr: "ignore" }));
      return await fn(async (tool, args) => {
        const r = (await client.callTool({ name: tool, arguments: args })) as { content: { text: string }[]; isError?: boolean };
        return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
      }, store);
    } finally {
      await client.close();
    }
  });
