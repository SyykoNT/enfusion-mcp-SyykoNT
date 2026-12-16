import { afterAll, afterEach, describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WorkbenchClient, type DiagnosticReport } from "../../src/workbench/client.js";
import { registerWbDiagnose } from "../../src/tools/wb-diagnose.js";
import type { Config } from "../../src/config.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-diag-home-"));
  const before = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = process.env.HOME = dir;
  return { dir, before };
});
afterAll(() => {
  for (const [name, value] of Object.entries(home.before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home.dir, { recursive: true, force: true });
});
const HINT = '. Lane W2 has no exe named: add a W2 entry with exe (the full path of its Workbench exe) and netApiPort to the lanes file (ENFUSION_LANES_FILE). A lane needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds.';

const report: DiagnosticReport = {
  host: "127.0.0.1", port: 5775, workbenchExe: null, projectPath: null, defaultMod: "DefaultMod",
  bundledScripts: { path: "b", exists: true }, standaloneAddon: { path: "s", exists: false, fileCount: 0 },
  installedMods: [{ modDir: "projects/DefaultMod", handlerDir: "projects/DefaultMod/Scripts/WorkbenchGame/EnfusionMCP", fileCount: 22 }],
  netApi: "up_with_handlers",
};

const made: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const stub = (pid?: number, gproj = "") => {
  const cmd = gproj ? `x.exe -gproj "${gproj}"` : "x.exe";
  return { diagnose: async () => report, worldStaleLine: async () => undefined, globalHandlerLines: async () => [], ownRun: async () => (pid ? { run: { pid, created: 1, cmd } } : {}) } as unknown as WorkbenchClient;
};

async function run(
  own: { pid: number; gproj: string }[],
  watchDir = temp("emcp-diag-watch-"),
  client = stub(own[0]?.pid, own[0]?.gproj),
  config?: Config
) {
  let h!: () => Promise<{ content: { text: string }[] }>;
  const server = { registerTool: (_n: string, _d: unknown, f: typeof h) => { h = f; } } as unknown as McpServer;
  registerWbDiagnose(server, client, { watchDir }, config);
  return (await h()).content[0].text;
}

describe("wb_diagnose", () => {
  it("keeps the stdio report for a fixed process and finished watch", async () => {
    const watch = temp("emcp-diag-watch-");
    const then = new Date(2026, 0, 2, 12).getTime();
    writeFileSync(join(watch, "42.json"), JSON.stringify({ pid: 42, watcherPid: 43, host: "127.0.0.1", port: 5775, started: 1, owned: false, autoRecover: false, state: "exited", since: then, updated: then, actions: [], lastLines: [], dismiss: "watched" }));
    vi.useFakeTimers();
    try {
      vi.setSystemTime(then + 1000);
      expect(await run([{ pid: 42, gproj: "" }], watch, undefined, { workbenchPort: 5775 } as Config)).toMatchSnapshot();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, string, number[], string]>([
    ["exited", "exited", [], "was owned): EXITED since 12:00:00 (1 s)"],
    ["exited, its PID reused", "exited", [42], "was owned): EXITED since 12:00:00 (1 s)"],
    ["crashed", "crashed", [], "was owned): EXITED since 12:00:00 (1 s)"],
    ["with a dead watcher and no process", "ok", [], "owned at last report): WATCHER DEAD (last state OK at 12:00:00)"],
    ["with watcher and Workbench ended and the PID reused by another process", "ok", [42], "owned at last report): WATCHER DEAD (last state OK at 12:00:00)"],
    ["with a dead watcher and the Workbench alive", "ok", [42], "owned at last report): WATCHER DEAD (last state OK at 12:00:00)"],
    ["live", "ok", [42, 43], "owned): OK since 12:00:00 (1 s)"],
  ])("an owned watch record %s", async (_name, state, running, first) => {
    const watch = temp("emcp-diag-watch-");
    const then = new Date(2026, 0, 2, 12).getTime();
    const record = { pid: 42, watcherPid: 43, owned: true, autoRecover: false, state, since: then, updated: then, actions: [], lastLines: [], dismiss: "watched" };
    writeFileSync(join(watch, "42.json"), JSON.stringify({ ...record, host: report.host, port: report.port, started: 1 }));
    writeFileSync(join(watch, "44.json"), JSON.stringify({ ...record, pid: 44 }));
    vi.useFakeTimers();
    try {
      vi.setSystemTime(then + 1000);
      let h!: () => Promise<{ content: { text: string }[] }>;
      const server = { registerTool: (_n: string, _d: unknown, f: typeof h) => { h = f; } } as unknown as McpServer;
      registerWbDiagnose(server, stub(42), { watchDir: watch, alive: (pid) => running.includes(pid) });
      const section = (await h()).content[0].text.split("### Watchdog\n")[1];
      const dead = first.includes("WATCHER DEAD")
        ? `\n  watcher PID 43 is not running; a process with Workbench PID 42 ${running.includes(42) ? "is running" : "is not running"}. The lines below are its last report.`
        : "";
      expect(section).toBe(`\`\`\`\nWorkbench PID 42 (${first}${dead}\n  actions: none (dismissLeakAssert = watched)\n\`\`\``);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["W2", "W9"])("lists only lane tools on %s", async (lane) => {
    const text = await run([], undefined, undefined, { lane } as Config);
    expect(text).toContain("wb_close with save=false and a clean world or no world, runtime inspection and calls, and pinned NET API tools can act only on the run this session started with wb_launch.");
    expect(text).not.toContain("All wb_* tools are available.");
  });

  it("says World Editor tools are refused while a refused open has left the answering Workbench stale", async () => {
    const client = new WorkbenchClient("127.0.0.1", 5775);
    client.worldProbe = { netstat: async () => "  TCP    0.0.0.0:5775    0.0.0.0:0    LISTENING    4242\r\n", titles: async () => ({ wins: [] }) };
    vi.spyOn(client as unknown as { rawCall: () => Promise<unknown> }, "rawCall").mockResolvedValue({ status: "error", message: "Workbench could not open: Prefabs/NoSuch.et" });
    vi.spyOn(client, "diagnose").mockResolvedValue(report);
    client.ownRun = async () => ({});
    client.globalHandlerLines = async () => [];
    expect(await run([], undefined, client)).toContain("All wb_* tools are available.");
    await expect(client.call("EMCP_WB_EditorControl", { action: "openResource", path: "Prefabs/NoSuch.et" })).rejects.toThrow("Workbench could not open");
    const text = await run([], undefined, client);
    expect(text).toContain("CONNECTED. EMCP_WB_Ping responded. Tools that read World Editor state are refused: a refused open left the world unstable.");
    expect(text).not.toContain("All wb_* tools are available.");
  });

  it("a timeout with a dialog is an error that names no firewall", async () => {
    const client = { ...stub(undefined), diagnose: async () => ({ ...report, netApi: "timeout", netApiError: "a dialog blocks Workbench.", dialogs: [{ pid: 1, dialogs: [{}] }] }) } as never;
    let h!: () => Promise<{ isError?: boolean; content: { text: string }[] }>;
    registerWbDiagnose({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = f; } } as unknown as McpServer, client, { watchDir: temp("emcp-diag-watch-") });
    const r = await h();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("a dialog blocks Workbench.");
    expect(r.content[0].text).not.toContain("firewall");
  });

  it.each<[object, string]>([
    [{ profile: "mine" }, "- **Profile:** mine"],
    [{}, "- **Profile:** none"],
  ])("names the session's profile with %j", async (over, line) => {
    const config = { workbenchPort: 5799, workbenchPortSource: "default", ...over } as Config;
    expect((await run([], undefined, undefined, config)).split("\n")).toContain(line);
  });

  it.each<[object, string]>([
    [{ workbenchPortSource: "env" }, "- **Lane:** none (port 5799 from ENFUSION_WORKBENCH_PORT)"],
    [{ workbenchPortSource: "config" }, "- **Lane:** none (port 5799 from config file)"],
    [{ workbenchPortSource: "wb-port", wbPortFile: "p/.wb-port" }, "- **Lane:** none (port 5799 from .wb-port at p/.wb-port)"],
    [{ workbenchPortSource: "default" }, "- **Lane:** none (port 5799 from default)"],
    [{ lane: "W2", workbenchPortSource: "lane", workbenchLaneExe: "lanes/wb.exe", laneIdentity: "LaneId" }, "- **Lane:** W2 (port 5799 from lanes file; exe `lanes/wb.exe`; identity LaneId)"],
    [{ lane: "W1", workbenchPortSource: "lane-default" }, "- **Lane:** W1 (port 5799 from W1 default; stock exe)"],
    [{ lane: "W3", workbenchPortSource: "env" }, "- **Lane:** W3 (port 5799 from ENFUSION_WORKBENCH_PORT; no lane exe configured)" + HINT.replaceAll("W2", "W3")],
  ])("prints the lane line right after the NET API line: %j", async (config, line) => {
    const lines = (await run([], undefined, undefined, { workbenchPort: 5799, ...config } as Config)).split("\n");
    expect(lines[lines.findIndex((l) => l.startsWith("- **NET API:**")) + 1]).toBe(line);
  });

  it("on a port-only lane adds how to name the exe to the Lane line and to the none-found line", async () => {
    const lines = (await run([], undefined, undefined, { lane: "W2", workbenchPort: 5799, workbenchPortSource: "env" } as Config)).split("\n");
    expect(lines).toContain("- **Lane:** W2 (port 5799 from ENFUSION_WORKBENCH_PORT; no lane exe configured)" + HINT);
    expect(lines).toContain("- **Loaded addon:** no Workbench was identified on this NET API port, so no -gproj is read" + HINT);
    expect(lines.some((l) => l.startsWith("- **Lane Workbench Exe:**"))).toBe(false);
  });

  it("on W1 with no exe named adds no hint to the Lane or none-found line", async () => {
    const lines = (await run([], undefined, undefined, { lane: "W1", workbenchPort: 5799, workbenchPortSource: "lane-default" } as Config)).split("\n");
    expect(lines).toContain("- **Lane:** W1 (port 5799 from W1 default; stock exe)");
    expect(lines).toContain("- **Loaded addon:** no Workbench was identified on this NET API port, so no -gproj is read");
  });

  it("with no lane keeps the none-found line as it was and adds no hint or lane exe line", async () => {
    const text = await run([], undefined, undefined, { workbenchPort: 5799, workbenchPortSource: "default" } as Config);
    const lines = text.split("\n");
    expect(lines).toContain("- **Lane:** none (port 5799 from default)");
    expect(lines).toContain("- **Loaded addon:** no Workbench was identified on this NET API port, so no -gproj is read");
    expect(text).not.toContain("has no exe named");
    expect(text).not.toContain("Lane Workbench Exe");
  });

  it.each([[true, "FOUND"], [false, "NOT FOUND"]])("shows the named lane exe (exists: %s) as %s", async (exists, mark) => {
    const exe = join(temp("emcp-diag-exe-"), "MyWorkbench.exe");
    if (exists) writeFileSync(exe, "");
    const text = await run([], undefined, undefined, { lane: "W2", workbenchPort: 5799, workbenchPortSource: "lane", workbenchLaneExe: exe } as Config);
    const lines = text.split("\n");
    expect(lines).toContain(`- **Lane:** W2 (port 5799 from lanes file; exe \`${exe}\`)`);
    expect(lines).toContain(`- **Lane Workbench Exe:** ${mark}, \`${exe}\``);
    expect(text).not.toContain("has no exe named");
  });

  it("names the handler folder of the addon the local Workbench loaded, from its -gproj, not only the default mod's", async () => {
    const addon = temp("emcp-diag-addon-");
    const dir = join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP");
    mkdirSync(dir, { recursive: true });
    for (const f of ["EMCP_WB_Ping.c", "EMCP_WB_GetState.c", "Other.c"]) writeFileSync(join(dir, f), "");
    const text = await run([{ pid: 6216, gproj: join(addon, "addon.gproj") }]);
    expect(text).toContain(`**Loaded addon (local PID 6216, from its -gproj):** 2 .c files → \`${dir}\``);
    expect(text).toContain("projects/DefaultMod/Scripts/WorkbenchGame/EnfusionMCP");
  });

  it("says so when no local Workbench runs, when its command line has no -gproj, or when the loaded addon has no handlers", async () => {
    expect(await run([])).toContain("**Loaded addon:** no Workbench was identified");
    expect(await run([{ pid: 7, gproj: "" }])).toContain("**Loaded addon:** local PID 7 has no -gproj");
    expect(await run([{ pid: 8, gproj: join(tmpdir(), "emcp-diag-missing", "addon.gproj") }])).toContain("no handler files");
  });

  it("prints a short note for a Workbench whose handler folder cannot be read, and the tool still answers", async () => {
    const addon = temp("emcp-diag-addon-");
    mkdirSync(join(addon, "Scripts", "WorkbenchGame"), { recursive: true });
    writeFileSync(join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP"), "a file, not a folder");
    const text = await run([{ pid: 9, gproj: join(addon, "addon.gproj") }]);
    expect(text).toMatch(/\*\*Loaded addon:\*\* cannot read `[^`]*EnfusionMCP` for local PID 9 \(\w+\)/);
    expect(text).toContain("### NET API Connection");
  });

  it("does not guess where a relative -gproj points", async () => {
    const text = await run([{ pid: 11, gproj: join("..", "addon", "addon.gproj") }]);
    expect(text).toContain(`local PID 11 has a relative -gproj (\`${join("..", "addon", "addon.gproj")}\`), unresolved`);
    expect(text).not.toContain("from its -gproj");
  });

  it("shows the state of the one run this endpoint belongs to, not of earlier runs on the port", async () => {
    const watchDir = temp("emcp-diag-watch-");
    const put = (pid: number, started: number) =>
      writeFileSync(join(watchDir, `${pid}.json`), JSON.stringify({ pid, watcherPid: process.pid, host: "127.0.0.1", port: 5775, started, owned: false, state: "exited", since: 0, lastLines: [], actions: [], dismiss: "watched", autoRecover: false, updated: 0 }));
    put(100, 5);
    put(200, 9);
    put(300, 7);
    const text = await run([], watchDir);
    expect(text.match(/Workbench PID \d+ \(/g)).toEqual(["Workbench PID 200 ("]);
  });

  it("W1: omits unwitnessed reporters in a later run of the same PID without probing them", async () => {
    const watchDir = temp("emcp-diag-watch-");
    writeFileSync(join(watchDir, "303.json"), JSON.stringify({
      pid: 303, watcherPid: process.pid, host: "127.0.0.1", port: 5775, started: 2000, owned: true, state: "ok", since: 0, updated: 0, lastLines: [], dismiss: "watched", autoRecover: true,
      portOwner: 404, crashReporters: [{ pid: 4101, ppid: 303 }, { pid: 4040, ppid: 404 }],
      actions: ["autoRecover 06:00:00: NET API exit not sent: port 5775 is foreign (ambiguous: PIDs 303, 404 all listen on port 5775); process 303 killed; CrashReporter 4040 (parent 404) left alone; its CrashReporter 4101 (held port 5775) ended"],
    }));
    const client = stub();
    const owner = vi.spyOn(client, "ownRun");
    const alive = vi.spyOn(process, "kill").mockReturnValue(true);
    const text = await run([], watchDir, client);
    const probes = [...alive.mock.calls];
    alive.mockRestore();
    expect(probes).toEqual([[process.pid, 0]]);
    expect(owner).toHaveBeenCalledTimes(1);
    expect(text).toContain("process 303 killed");
    expect(text).not.toMatch(/4101|404|4040/);
    expect(text).not.toContain("NET API port owner");
  });
});
