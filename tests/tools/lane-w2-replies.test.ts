import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const made = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-w2-"));
  const before = { ...process.env };
  for (const name of Object.keys(process.env)) if (name.startsWith("ENFUSION_")) delete process.env[name];
  process.env.USERPROFILE = process.env.HOME = root;
  return { root, before };
});
vi.mock("node:child_process", async (orig) => {
  const fail = () => {
    throw new Error("no process may be started");
  };
  const callback = (...args: unknown[]) => (args.at(-1) as (e: Error | null, out: string) => void)(null, "");
  return { ...(await orig<typeof import("node:child_process")>()), spawn: vi.fn(fail), spawnSync: vi.fn(fail), exec: vi.fn(callback), execSync: vi.fn(() => ""), execFile: vi.fn(callback), execFileSync: vi.fn(() => "") };
});

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { loadConfig } = await import("../../src/config.js");
const { registerTools } = await import("../../src/server.js");

const root = made.root;
let port = 0;
let client: InstanceType<typeof Client>;

beforeAll(async () => {
  const holder = createServer();
  port = await new Promise<number>((done) => holder.listen(0, "127.0.0.1", () => done((holder.address() as AddressInfo).port)));
  await new Promise((done) => holder.close(done));
  for (const dir of ["projects", "game", "tools"]) mkdirSync(join(root, dir));
  Object.assign(process.env, {
    ENFUSION_WORKBENCH_LANE: "W2", ENFUSION_WORKBENCH_PORT: String(port), ENFUSION_WB_AUTOWATCH: "off",
    ENFUSION_PROJECT_PATH: join(root, "projects"), ENFUSION_GAME_PATH: join(root, "game"), ENFUSION_WORKBENCH_PATH: join(root, "tools"),
    ENFUSION_SERVER_PATH: join(root, "server"), ENFUSION_STEAMCMD_PATH: join(root, "steamcmd"), ENFUSION_WORKBENCH_PROFILE: join(root, "profile"), ENFUSION_CRASH_LOGS_DIR: join(root, "crashes"),
  });
  const server = new McpServer({ name: "enfusion-mcp", version: "0" });
  registerTools(server, loadConfig());
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  client = new Client({ name: "test", version: "0" });
  await client.connect(a);
});
afterAll(async () => {
  await client?.close();
  process.env = made.before;
  rmSync(root, { recursive: true, force: true });
});

const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as { version: string };
const repo = fileURLToPath(new URL("../..", import.meta.url)).replace(/[\\/]$/, "");
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  const text = r.content.map((c) => c.text).join("\n");
  return { text: text.replaceAll(root, "<home>").replaceAll(repo, "<repo>").replaceAll(String(port), "<port>"), isError: r.isError === true };
};

const LIMIT = "A lane copy needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds. For one Workbench, remove ENFUSION_WORKBENCH_LANE and ENFUSION_WORKBENCH_PORT from this server's settings.";
const refusal = (name: string) => `Refused on lane W2: ${name} is not available on lane copies in this version. Nothing was sent to Workbench. Nothing was written. ${LIMIT}`;
const NO_EXE = "Lane W2 has no exe named: add a W2 entry with exe (the full path of its Workbench exe) and netApiPort to the lanes file (ENFUSION_LANES_FILE). A lane needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds.";
const ID = /\b[A-Z]{1,5}-\d{2,}\b|#\d+/;

describe.runIf(process.platform === "win32")("lane W2 with a port and no lanes file", () => {
  it("quotes what Known issues quotes", () => {
    const known = readFileSync(new URL("../../docs/KNOWN-ISSUES.md", import.meta.url), "utf-8");
    expect(known).toContain(`\`${LIMIT}\``);
    expect(known).toContain(`\`${NO_EXE}\``);
    expect(known).toContain("`the lanes file has no exe for lane W2`");
    expect(known).toContain("For any other reply that names this MCP's lane or says `this lane`");
  });

  it("mod answers the lane limit", async () => {
    const r = await call("mod", { action: "validate" });
    expect(r).toEqual({ text: refusal("mod"), isError: true });
    expect(r.text).not.toMatch(ID);
  });

  it("a no-argument call and a cursor call answer the lane limit first", async () => {
    expect(await call("mod", {})).toEqual({ text: refusal("mod"), isError: true });
    expect(await call("wb_watch", { cursor: "0.2" })).toEqual({ text: refusal("wb_watch"), isError: true });
  });

  it("wb_watch start answers the lane limit", async () => {
    const r = await call("wb_watch", { action: "start", pid: 777 });
    expect(r).toEqual({ text: refusal("wb_watch"), isError: true });
    expect(r.text).not.toMatch(ID);
  });

  it("wb_launch", async () => {
    const r = await call("wb_launch");
    expect(r).toMatchInlineSnapshot(`
      {
        "isError": true,
        "text": "**Launch Failed**

      Cause: refused before start. Next step: Nothing was started. Do what the refusal says, then call wb_launch again.

      Not starting Workbench: this lane's Workbench exe cannot be told: the lanes file has no exe for lane W2. Nothing was written or started.

      ---
      \`Workbench: disconnected\`",
      }
    `);
    expect(r.text).not.toMatch(ID);
  });

  it("wb_controls", async () => {
    const r = await call("wb_controls");
    expect(r).toMatchInlineSnapshot(`
      {
        "isError": false,
        "text": "wb_controls: unavailable: the process on port <port> is not verified as this lane's Workbench",
      }
    `);
    expect(r.text).not.toMatch(ID);
  });

  it("wb_diagnose", async () => {
    const r = await call("wb_diagnose");
    expect(r).toMatchInlineSnapshot(`
      {
        "isError": false,
        "text": "## EnfusionMCP Diagnostic Report

      ### Configuration
      - **NET API:** 127.0.0.1:<port>
      - **Lane:** W2 (port <port> from ENFUSION_WORKBENCH_PORT; no lane exe configured). Lane W2 has no exe named: add a W2 entry with exe (the full path of its Workbench exe) and netApiPort to the lanes file (ENFUSION_LANES_FILE). A lane needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds.
      - **Profile:** none
      - **Toolset:** all, 91 tools
      - **Workbench Exe:** NOT FOUND, \`<home>\\tools\\Workbench\\ArmaReforgerWorkbenchSteamDiag.exe\`
      - **Project Path:** EXISTS, \`<home>\\projects\`
      - **Default Mod:** (not set)

      ### Handler Scripts
      - **Bundled source:** FOUND, \`<repo>\\mod\\Scripts\\WorkbenchGame\\EnfusionMCP\`
      - **Standalone addon:** not present (correct), \`<home>\\projects\\EnfusionMCP\`
      - **Loaded addon:** no Workbench was identified on this NET API port, so no -gproj is read. Lane W2 has no exe named: add a W2 entry with exe (the full path of its Workbench exe) and netApiPort to the lanes file (ENFUSION_LANES_FILE). A lane needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds.
      - **Installed in mods:** not checked: no process may be started
      - Handler copies in other addons: not checked (the Workbench did not answer).

      ### NET API Connection
      - **Status:** CONNECTION REFUSED. Workbench is not running or NET API is disabled.
        - Start Workbench and enable NET API: File > Options > General > Net API
        - Raw error: \`Cannot connect to Workbench at 127.0.0.1:<port>.\`

      ### Watchdog
      - No watch state for this session's Workbench. The next live call attaches a watcher to the Workbench on the NET API port unless ENFUSION_WB_AUTOWATCH is off; wb_watch start pid=<n> attaches one now.",
      }
    `);
    expect(r.text).not.toMatch(ID);
  });

  it("env_check", async () => {
    const r = await call("env_check");
    const [beforeBuilds, builds] = r.text.split("\n\n## Builds\n");
    expect(builds).toBe("- Build report not configured");
    expect({ ...r, text: beforeBuilds.replace(`MCP build: ${version} (`, "MCP build: <package version> (") }).toMatchInlineSnapshot(`
      {
        "isError": false,
        "text": "## Environment

      - MCP build: <package version> (no build-info.json: built without scripts/build-info.mjs)
      ❌ Game: <home>\\game
      ❌ Game Diag exe (needed for game launch connect/world)
      ❌ Workbench: <home>\\tools: install "Arma Reforger Tools" from Steam
      ❌ Dedicated server: not installed: \`server install\`
      ❌ SteamCMD: not downloaded (server install does it)
      ✅ Crash logs folder: <home>\\crashes
      ❌ Base-game resource database: 0 resources with GUIDs

      ✅ Addons (projectPath): <home>\\projects: 0 addon(s)
      - Packed builds: <home>\\Documents\\My Games\\ArmaReforgerWorkbench\\packed (created on first build)
      - Server profile: <home>\\.enfusion-mcp\\server-profile

      ## Running
      - Workbench: no · NET API: not reachable (127.0.0.1:<port>). Lane W2 has no exe named: add a W2 entry with exe (the full path of its Workbench exe) and netApiPort to the lanes file (ENFUSION_LANES_FILE). A lane needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds.
      - Game: no
      - Dedicated server: no

      ## Data and Tools build
      - API index: built from game build 1.9.0.37 (installed Tools build unknown)
      - Wiki snapshot: built from game build 1.8 (installed Tools build unknown)
      - Native profile: 1.9.0.42

      ## Workbench NET API (read-only)
      - NET API registry: HKCU\\Software\\Bohemia Interactive\\Arma Reforger Workbench\\Workbench could not be read (reg query returned no key)
      ⚠ The NET API listener has no authentication and may listen on every interface: anyone who reaches its port can drive Workbench. Keep the port closed to other machines.",
      }
    `);
    expect(r.text).not.toMatch(ID);
  });
});
