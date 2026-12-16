import { describe, it, expect, vi, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { makePe } from "../utils/make-pe.js";

const stamp = vi.hoisted(() => ({ text: "" }));
vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((p: string, ...rest: unknown[]) =>
      /src[\\/]build-info\.json$/.test(String(p)) ? stamp.text : (actual.readFileSync as (...a: unknown[]) => unknown)(p, ...rest)) as typeof actual.readFileSync,
  };
});
stamp.text = JSON.stringify({ version: "9.9.9", commit: "load111", builtAt: "2026-11-02T10:00:00.000Z" });

vi.mock("../../src/utils/process.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/utils/process.js")>()),
  findPids: vi.fn(() => []),
  clientProcesses: vi.fn(() => []),
  serverProcesses: vi.fn(() => [{ pid: 7, ppid: 1, cmd: "ArmaReforgerServerDiag.exe -server x", created: 0 }]),
}));
vi.mock("../../src/utils/workbench-build-notice.js", () => ({ workbenchBuildNotice: vi.fn() }));
const { workbenchBuildNotice } = await import("../../src/utils/workbench-build-notice.js");
const { findPids } = await import("../../src/utils/process.js");
const { registerEnvCheck, serverVersion, readBuildInfo, buildInfo } = await import("../../src/tools/env-check.js");
const { envFactsProbe } = await import("../../src/utils/env-facts.js");
envFactsProbe.netApi = async () => ({ enabled: 1 });
envFactsProbe.firewall = async () => [];
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;

type Def = { description: string; inputSchema: Record<string, unknown> };
type Handler = () => Promise<{ content: { text: string }[] }>;
function register(config: Config, listeners?: string) {
  let def!: Def;
  let h!: Handler;
  const client = { ping: async () => false, ...(listeners && { preflightProbe: { listeners: async () => listeners } }) } as unknown as WorkbenchClient;
  registerEnvCheck({ registerTool: (_n: string, d: Def, f: Handler) => { def = d; h = f; } } as unknown as McpServer, config, client);
  return { def, h };
}

afterEach(() => {
  delete process.env.ENFUSION_WORKBENCH_PROFILE;
  vi.unstubAllEnvs();
  Object.defineProperty(process, "platform", platformDescriptor);
  vi.mocked(workbenchBuildNotice).mockReset();
  vi.mocked(findPids).mockImplementation(() => []);
});

const HINT = '. Lane W2 has no exe named: add a W2 entry with exe (the full path of its Workbench exe) and netApiPort to the lanes file (ENFUSION_LANES_FILE). A lane needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds.';

describe("env_check and lane Workbench exes", () => {
  const WB2 = "D:\\WB2\\MyWorkbench.exe";
  async function report(over: Partial<Config>, twoCandidates = false, listeners?: string) {
    const root = mkdtempSync(join(tmpdir(), "emcp-env-lane-"));
    mkdirSync(join(root, "tools", "Workbench"), { recursive: true });
    const stock = join(root, "tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe");
    writeFileSync(stock, "");
    if (twoCandidates) writeFileSync(join(root, "tools", "ArmaReforgerWorkbenchSteamDiag.exe"), "");
    process.env.ENFUSION_WORKBENCH_PROFILE = join(root, "Workbench");
    const { h } = register({ gamePath: join(root, "game"), workbenchPath: join(root, "tools"), serverPath: join(root, "server"), steamcmdPath: join(root, "sc"), projectPath: join(root, "projects"), packedPath: join(root, "packed"), serverProfilePath: join(root, "sp"), workbenchHost: "127.0.0.1", workbenchPort: 5775, ...over } as Config, listeners);
    return { root, stock, lines: (await h()).content[0].text.split("\n") };
  }
  const NOT_RUNNING = "- Workbench: no · NET API: not reachable (127.0.0.1:5775)";

  it("with no lane keeps the installation and Running lines as they were", async () => {
    const { stock, lines } = await report({});
    expect(lines).toContain(`✅ Workbench: ${stock}`);
    expect(lines).toContain(NOT_RUNNING);
    expect(lines.join("\n")).not.toContain("has no exe named");
  });

  it.skipIf(process.platform !== "win32")("I15 env_check keeps reading after a record is opened with no sharing", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "emcp-env-record-"));
    const locked = join(fixture, "locked.json"), good = join(fixture, "good.json");
    const record = { pc: "pc-a", host: "site-a", lanes: ["W1"], writtenAt: "", mcpJs: "", build: null };
    writeFileSync(locked, JSON.stringify({ ...record, host: "site-locked" }));
    writeFileSync(good, JSON.stringify(record));
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:EMCP_TEST_FILE,'Open','Read','None'); try { [Console]::WriteLine('held'); $null=[Console]::In.ReadLine() } finally { $f.Dispose() }"],
    { env: { ...process.env, EMCP_TEST_FILE: locked }, windowsHide: true });
    const closed = once(child, "close");
    try {
      const ready = await Promise.race([once(child.stdout, "data").then(([data]) => String(data).trim()), closed.then(() => "closed")]);
      expect(ready).toBe("held");
      const { lines } = await report({ buildRecords: [locked, good] });
      expect(lines.some(line => line.endsWith("NOT RECORDED: unreadable"))).toBe(true);
      expect(lines.some(line => line.startsWith("- pc-a (site-a) | W1 | no build stamp"))).toBe(true);
      expect(lines.join("\n")).not.toMatch(/Build report unavailable|site-locked/);
    } finally {
      child.stdin.end();
      await closed;
    }
  });

  it("on a port-only lane with none found adds how to name the exe", async () => {
    const { stock, lines } = await report({ lane: "W2" });
    expect(lines).toContain(`✅ Workbench: ${stock}`);
    expect(lines).toContain(NOT_RUNNING + HINT);
  });

  it.each([
    ["win32", undefined, undefined, undefined, false],
    ["win32", "off", undefined, undefined, false],
    ["win32", "1", "read-only", undefined, false],
    ["win32", "1", undefined, "8080", false],
    ["linux", "1", undefined, undefined, false],
    ["win32", "1", undefined, undefined, true],
  ] as const)("looks up stock only for opted-in Windows stdio (%s, %s, %s, %s)", async (platform, optIn, profile, http, enabled) => {
    Object.defineProperty(process, "platform", { value: platform });
    vi.stubEnv("ENFUSION_UPDATE_CHECK", optIn);
    vi.stubEnv("ENFUSION_HTTP_PORT", http);
    vi.mocked(workbenchBuildNotice).mockResolvedValue("Exact build fixture.");
    const { stock, lines } = await report({ profile, workbenchLaneExe: WB2 });
    expect(workbenchBuildNotice).toHaveBeenCalledTimes(enabled ? 1 : 0);
    if (enabled) expect(workbenchBuildNotice).toHaveBeenCalledWith(stock, "9.9.9");
    expect(lines.includes("- Workbench build notice: Exact build fixture.")).toBe(enabled);
  });

  it("does not look up an unconfigured stock image even with opt-in", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.stubEnv("ENFUSION_UPDATE_CHECK", "1");
    vi.stubEnv("ENFUSION_HTTP_PORT", undefined);
    await report({ workbenchPath: "" });
    expect(workbenchBuildNotice).not.toHaveBeenCalled();
  });

  it("does not choose between two stock candidates for the notice", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.stubEnv("ENFUSION_UPDATE_CHECK", "1");
    vi.stubEnv("ENFUSION_HTTP_PORT", undefined);
    await report({}, true);
    expect(workbenchBuildNotice).not.toHaveBeenCalled();
  });

  it("on W1 with no exe named adds no hint", async () => {
    const { stock, lines } = await report({ lane: "W1" });
    expect(lines).toContain(`✅ Workbench: ${stock}`);
    expect(lines).toContain(NOT_RUNNING);
  });

  it.each([[true, "✅", "FOUND"], [false, "❌", "NOT FOUND"]])("shows the named lane exe (exists: %s) with its own mark %s", async (exists, ok, mark) => {
    const exe = join(mkdtempSync(join(tmpdir(), "emcp-env-exe-")), "MyWorkbench.exe");
    if (exists) writeFileSync(exe, "");
    const { stock, lines } = await report({ lane: "W2", workbenchLaneExe: exe, workbenchLaneExes: [exe] });
    expect(lines).toContain(`✅ Workbench: ${stock}; ${ok} lane W2 exe: ${mark}, ${exe}`);
    expect(lines).toContain(NOT_RUNNING);
  });

  it("finds a Workbench by the port it holds, whatever its image name", async () => {
    const rows = JSON.stringify([{ LocalAddress: "0.0.0.0", LocalPort: 5775, OwningProcess: 99 }, { LocalAddress: "0.0.0.0", LocalPort: 80, OwningProcess: 4 }]);
    const { lines } = await report({}, false, rows);
    expect(lines).toContain("- Workbench: yes (PID 99 on port 5775) · NET API: not reachable (127.0.0.1:5775)");
  });

  it("says Running yes for a running renamed Workbench named in the lanes file, with no hint", async () => {
    vi.mocked(findPids).mockImplementation((image) => (image === "MyWorkbench.exe" ? [42] : []));
    const { lines } = await report({ lane: "W2", workbenchLaneExe: WB2, workbenchLaneExes: [WB2] });
    expect(lines).toContain("- Workbench: yes · NET API: not reachable (127.0.0.1:5775)");
  });
});

describe("env_check", () => {
  it("has no action that rewrites the configured paths", () => {
    const { def } = register({} as Config);
    expect(Object.keys(def.inputSchema)).toEqual([]);
    expect(def.description).not.toMatch(/'configure'/);
  });

  it("reports version+commit from build-info.json, and the plain package version when it is missing or broken", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf-8")).version;
    const dir = mkdtempSync(join(tmpdir(), "emcp-bi-"));
    const file = join(dir, "build-info.json");
    writeFileSync(file, JSON.stringify({ version: "0.14.0", commit: "abc1234", builtAt: "2026-11-02T10:00:00.000Z" }));
    expect(serverVersion(readBuildInfo(file))).toBe("0.14.0+abc1234");
    expect(serverVersion(readBuildInfo(join(dir, "missing.json")))).toBe(pkg);
    writeFileSync(file, "{ not json");
    expect(serverVersion(readBuildInfo(file))).toBe(pkg);
  });

  it("keeps the stamp read at load when build-info.json changes afterwards", async () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-env-"));
    process.env.ENFUSION_WORKBENCH_PROFILE = join(root, "Workbench");
    const { h } = register({ gamePath: join(root, "game"), workbenchPath: join(root, "tools"), serverPath: join(root, "server"), steamcmdPath: join(root, "sc"), projectPath: join(root, "projects"), packedPath: join(root, "packed"), serverProfilePath: join(root, "sp"), workbenchHost: "127.0.0.1", workbenchPort: 5775 } as Config);
    stamp.text = JSON.stringify({ version: "9.9.9", commit: "later22", builtAt: "2099-01-01T00:00:00.000Z" });
    const text = (await h()).content[0].text;
    expect(serverVersion(buildInfo)).toBe("9.9.9+load111");
    expect(text).toContain("- MCP build: 9.9.9+load111, built 2026-11-02T10:00:00.000Z");
    expect(text).not.toContain("later22");
  });

  it("reports the game and dedicated server versions from the exes, not from the Workbench console.log", async () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-env-"));
    const log = join(root, "Workbench", "logs", "logs_2026-10-31_12-05-39");
    mkdirSync(log, { recursive: true });
    writeFileSync(join(log, "console.log"), "12:06:16.372   INIT         : Creating game instance(ArmaReforgerScripted), version 1.8.0.13 built 2026-08-21 14:30:18 UTC.\n");
    mkdirSync(join(root, "game"));
    mkdirSync(join(root, "server"));
    writeFileSync(join(root, "game", "ArmaReforgerSteam.exe"), makePe({ fixed: [1, 9, 0, 0], fileVersion: "1.9.0.37" }));
    writeFileSync(join(root, "server", process.platform === "win32" ? "ArmaReforgerServer.exe" : "ArmaReforgerServer"), makePe({ fixed: [1, 9, 0, 0], fileVersion: "1.9.0.41" }));
    process.env.ENFUSION_WORKBENCH_PROFILE = join(root, "Workbench");
    const p = join(root, "projects");
    const { h } = register({ gamePath: join(root, "game"), workbenchPath: join(root, "tools"), serverPath: join(root, "server"), steamcmdPath: join(root, "sc"), projectPath: p, packedPath: join(root, "packed"), serverProfilePath: join(root, "sp"), workbenchHost: "127.0.0.1", workbenchPort: 5775 } as Config);
    const text = (await h()).content[0].text;
    expect(text).toContain("Game: " + join(root, "game") + " (v1.9.0.37)");
    expect(text).toContain("Dedicated server: " + join(root, "server") + " (v1.9.0.41)");
    expect(text).not.toContain("1.8.0.13");
    expect(text).toContain("- Dedicated server: yes");
  });

  it("warns when a data stamp is older than the installed Tools build, and shows the NET API facts on Windows", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    const root = mkdtempSync(join(tmpdir(), "emcp-env-"));
    mkdirSync(join(root, "tools", "Workbench"), { recursive: true });
    writeFileSync(join(root, "tools", "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe"), makePe({ fixed: [1, 9, 0, 42], fileVersion: "1.9.0.42" }));
    mkdirSync(join(root, "data"));
    writeFileSync(join(root, "data", "stamps.json"), JSON.stringify({ api: "1.8.0.13", wiki: "1.9" }));
    process.env.ENFUSION_WORKBENCH_PROFILE = join(root, "Workbench");
    const { h } = register({ dataDir: join(root, "data"), gamePath: join(root, "game"), workbenchPath: join(root, "tools"), serverPath: join(root, "server"), steamcmdPath: join(root, "sc"), projectPath: join(root, "projects"), packedPath: join(root, "packed"), serverProfilePath: join(root, "sp"), workbenchHost: "127.0.0.1", workbenchPort: 5775 } as Config);
    const text = (await h()).content[0].text;
    expect(text).toContain("⚠ API index: built from game build 1.8.0.13, which differs from the installed Tools build 1.9.0.42");
    expect(text).toContain("✅ Wiki snapshot: built from game build 1.9");
    expect(text).toContain("HKCU\\Software\\Bohemia Interactive\\Arma Reforger Workbench\\Workbench\\NetAPI_Enabled = 1");
    expect(text).toMatch(/no authentication/);
    expect(text).toMatch(/Firewall: .*no enabled inbound rule/);
  });

  it("prints no version for an exe it cannot read", async () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-env-"));
    mkdirSync(join(root, "game"));
    writeFileSync(join(root, "game", "ArmaReforgerSteam.exe"), "not an exe");
    process.env.ENFUSION_WORKBENCH_PROFILE = join(root, "Workbench");
    const { h } = register({ gamePath: join(root, "game"), workbenchPath: join(root, "tools"), serverPath: join(root, "server"), steamcmdPath: join(root, "sc"), projectPath: join(root, "projects"), packedPath: join(root, "packed"), serverProfilePath: join(root, "sp"), workbenchHost: "127.0.0.1", workbenchPort: 5775 } as Config);
    expect((await h()).content[0].text).toContain("✅ Game: " + join(root, "game") + "\n");
  });

  it("shows the crash logs folder in use, and a failed line naming the setting and the forbidden root when the setting was refused", async () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-env-"));
    mkdirSync(join(root, "game"));
    mkdirSync(join(root, "Workbench", "logs"), { recursive: true });
    process.env.ENFUSION_WORKBENCH_PROFILE = join(root, "Workbench");
    const base = { gamePath: join(root, "game"), workbenchPath: join(root, "tools"), serverPath: join(root, "server"), steamcmdPath: join(root, "sc"), projectPath: join(root, "projects"), packedPath: join(root, "packed"), serverProfilePath: join(root, "sp"), workbenchHost: "127.0.0.1", workbenchPort: 5775 };
    const fallback = join(root, "Workbench Crash Logs");
    expect((await register({ ...base, crashLogsDir: join(root, "mine") } as Config).h()).content[0].text).toContain("✅ Crash logs folder: " + join(root, "mine"));
    expect((await register(base as Config).h()).content[0].text).toContain("✅ Crash logs folder: " + fallback);
    const bad = join(root, "game", "crash");
    const refused = (await register({ ...base, crashLogsDir: bad } as Config).h()).content[0].text;
    expect(refused).toContain(`❌ Crash logs folder: ENFUSION_CRASH_LOGS_DIR (crashLogsDir) "${bad}" is refused, it is inside ${join(root, "game")}; using ${fallback}`);
  });

  it("says a crash logs setting equal to the game folder is inside the game folder, not that it cannot be read", async () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-env-"));
    mkdirSync(join(root, "game"));
    mkdirSync(join(root, "Workbench", "logs"), { recursive: true });
    process.env.ENFUSION_WORKBENCH_PROFILE = join(root, "Workbench");
    const game = join(root, "game");
    const text = (await register({ gamePath: game, workbenchPath: join(root, "tools"), serverPath: join(root, "server"), steamcmdPath: join(root, "sc"), projectPath: join(root, "projects"), packedPath: join(root, "packed"), serverProfilePath: join(root, "sp"), workbenchHost: "127.0.0.1", workbenchPort: 5775, crashLogsDir: game } as Config).h()).content[0].text;
    expect(text).toContain(`❌ Crash logs folder: ENFUSION_CRASH_LOGS_DIR (crashLogsDir) "${game}" is refused, it is inside ${game}; using ${join(root, "Workbench Crash Logs")}`);
    expect(text).not.toContain("cannot be read");
  });

  it.skipIf(process.platform !== "win32" || !existsSync(`\\\\localhost\\${tmpdir()[0]}$\\`))("says a crash logs setting given as a share is a network share or device path, not inside itself", async () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-env-"));
    mkdirSync(join(root, "game"));
    mkdirSync(join(root, "Workbench", "logs"), { recursive: true });
    process.env.ENFUSION_WORKBENCH_PROFILE = join(root, "Workbench");
    const share = `\\\\localhost\\${root[0]}$\\` + join(root, "logs").slice(3);
    const text = (await register({ gamePath: join(root, "game"), workbenchPath: join(root, "tools"), serverPath: join(root, "server"), steamcmdPath: join(root, "sc"), projectPath: join(root, "projects"), packedPath: join(root, "packed"), serverProfilePath: join(root, "sp"), workbenchHost: "127.0.0.1", workbenchPort: 5775, crashLogsDir: share } as Config).h()).content[0].text;
    expect(text).toContain(`"${share}" is refused, it is a network share or device path, or cannot be read; using ${join(root, "Workbench Crash Logs")}`);
    expect(text).not.toContain("is inside");
  });

  it("says a refused crash logs setting cannot be read, not that it is inside itself, and that the default is used", async () => {
    const root = mkdtempSync(join(tmpdir(), "emcp-env-"));
    mkdirSync(join(root, "game"));
    mkdirSync(join(root, "Workbench", "logs"), { recursive: true });
    process.env.ENFUSION_WORKBENCH_PROFILE = join(root, "Workbench");
    const bad = join(root, "bad\0folder");
    const text = (await register({ gamePath: join(root, "game"), workbenchPath: join(root, "tools"), serverPath: join(root, "server"), steamcmdPath: join(root, "sc"), projectPath: join(root, "projects"), packedPath: join(root, "packed"), serverProfilePath: join(root, "sp"), workbenchHost: "127.0.0.1", workbenchPort: 5775, crashLogsDir: bad } as Config).h()).content[0].text;
    expect(text).toContain(`❌ Crash logs folder: ENFUSION_CRASH_LOGS_DIR (crashLogsDir) "${bad}" is refused, it cannot be read (missing drive or no access); using the default ${join(root, "Workbench Crash Logs")}`);
    expect(text).not.toContain("is inside");
  });
});
