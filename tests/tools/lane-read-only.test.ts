import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-ro-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
const spawned = vi.hoisted(() => [] as string[][]);
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  spawnDetached: (_exe: string, args: string[]) => (spawned.push(args), 4321),
}));

const { registerWbWatch } = await import("../../src/tools/wb-watch-tool.js");
const { runWatcher, startWatcher, watcherBase } = await import("../../src/watchdog/wb-watch.js");

afterAll(() => rmSync(home, { recursive: true, force: true }));
beforeEach(() => void (spawned.length = 0));

type Reply = { content: { text: string }[]; isError?: boolean };
function tool(register: (s: McpServer) => void, name: string) {
  const tools: Record<string, (a: Record<string, unknown>) => Promise<Reply>> = {};
  register({ registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<Reply>) => (tools[n] = h) } as unknown as McpServer);
  return (a: Record<string, unknown> = {}) => tools[name](a);
}

const configOf = (laneName: string | undefined, port: number) =>
  ({
    lane: laneName, workbenchHost: "127.0.0.1", workbenchPort: port, autoWatch: true, gamePath: join(home, "game"), workbenchPath: join(home, "tools"),
    serverPath: join(home, "server"), steamcmdPath: join(home, "sc"), projectPath: join(home, "projects"), packedPath: join(home, "packed"), serverProfilePath: join(home, "sp"),
  }) as Config;

describe("the watcher worker on a lane that may not act", () => {
  it.each(["A", "B_proj", "B_dep", "D"])("refuses for %s before any probe, press, recovery or write", async (target) => {
    const stateDir = join(home, target, "watch");
    const did: string[] = [];
    const act = (what: string) => vi.fn(async () => (did.push(what), "x"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const code = await runWatcher(
      { pid: 4242, owned: true, stateDir, dismiss: "watched", autoRecover: true, recoverAfterMin: 0, host: "127.0.0.1", port: 5777, lane: "W2", scriptAuth: "all" },
      {
        probe: (() => (did.push("probe"), { stop: () => {} })) as never,
        sample: () => (did.push("sample"), undefined),
        dismiss: act("ignore"),
        identity: async () => (did.push("identity"), { state: "unknown" }),
        answer: act("answer"),
        sweep: () => (did.push("sweep"), undefined),
      }
    );
    expect(code).toBe(1);
    expect(err.mock.calls.join("")).toContain("Refused on lane W2: starting the watcher is not available on lane copies in this version. Nothing was sent to Workbench. Nothing was written. A lane copy needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds. For one Workbench, remove ENFUSION_WORKBENCH_LANE and ENFUSION_WORKBENCH_PORT from this server's settings.");
    expect(did).toEqual([]);
    expect(existsSync(stateDir)).toBe(false);
    err.mockRestore();
  });

  it("takes its lane from its command line", () => {
    const stateDir = join(home, "cli-watch");
    const script = fileURLToPath(new URL("../../src/watchdog/wb-watch.ts", import.meta.url));
    const r = spawnSync(process.execPath, ["--import", "tsx", script, "--pid", "999999999", "--lane", "W3", "--state-dir", stateDir], { encoding: "utf-8", cwd: fileURLToPath(new URL("../..", import.meta.url)) });
    expect(r.stderr).toContain("Refused on lane W3: starting the watcher is not available on lane copies in this version. Nothing was sent to Workbench. Nothing was written. A lane copy needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds. For one Workbench, remove ENFUSION_WORKBENCH_LANE and ENFUSION_WORKBENCH_PORT from this server's settings.");
    expect(r.status).toBe(1);
    expect(existsSync(stateDir)).toBe(false);
  }, 60_000);

  it.each<[string | undefined, string[]]>([["W3", ["--lane", "W3"]], ["W1", []], [undefined, []]])("is started with lane %j as %j", (laneName, flags) => {
    startWatcher({ ...watcherBase(configOf(laneName, 5777)), pid: 1, owned: false, host: "127.0.0.1", port: 5777, stateDir: join(home, "args") });
    const at = spawned[0].indexOf("--lane");
    expect(at < 0 ? [] : spawned[0].slice(at, at + 2)).toEqual(flags);
  });
});

describe("wb_watch status with nothing watched", () => {
  const status = async (laneName: string | undefined) => (await tool((s) => registerWbWatch(s, configOf(laneName, 5777)), "wb_watch")({ action: "status" })).content[0].text;

  it.each([undefined, "W1", "W3"])("is not refused and says the same as before on lane %j", async (laneName) => {
    rmSync(join(home, ".enfusion-mcp"), { recursive: true, force: true });
    expect(await status(laneName)).toBe(
      "No Workbench is watched. wb_launch watches what it starts, and the next live call attaches a watcher to the Workbench on the NET API port " +
        "(unless ENFUSION_WB_AUTOWATCH is off); wb_watch start pid=<n> attaches one now."
    );
  });
});
