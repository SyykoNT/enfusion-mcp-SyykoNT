import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { SearchEngine } from "../../src/index/search-engine.js";
import type { PatternLibrary } from "../../src/patterns/loader.js";
import { buildTestPak } from "../pak/test-pak.js";

vi.mock("../../src/workbench/cli.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/workbench/cli.js")>()),
  compileAddon: vi.fn(),
  packAddon: vi.fn(),
}));
vi.mock("../../src/utils/process.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/utils/process.js")>()),
  findPids: vi.fn(() => []),
  workbenchCommandLines: vi.fn(() => [{ pid: 123, gproj: "C:\\Other\\addon.gproj" }]),
}));
const cli = await import("../../src/workbench/cli.js");
const proc = await import("../../src/utils/process.js");
const { registerMod } = await import("../../src/tools/mod.js");

type Result = { content: { text: string }[]; isError?: boolean };
const root = mkdtempSync(join(tmpdir(), "emcp-mp-"));
const projects = join(root, "projects");
const gproj = `GameProject {\n ID "MyAddon"\n GUID "1111111111111111"\n}\n`;
const addon = (name: string) => {
  mkdirSync(join(projects, name), { recursive: true });
  writeFileSync(join(projects, name, "addon.gproj"), gproj);
  return join(projects, name);
};
const clean = addon("Clean");
const withHandlers = addon("WithHandlers");
mkdirSync(join(withHandlers, "Scripts", "WorkbenchGame", "EnfusionMCP"), { recursive: true });
writeFileSync(join(withHandlers, "Scripts", "WorkbenchGame", "EnfusionMCP", "EMCP_WB_Ping.c"), "");
const config = { projectPath: projects, defaultMod: "Clean", packedPath: join(root, "packed"), gamePath: join(root, "game"), workbenchPath: join(root, "tools") } as Config;

let mod!: (args: Record<string, unknown>) => Promise<Result>;
registerMod({ registerTool: (_n: string, _d: unknown, h: typeof mod) => { mod = h; } } as unknown as McpServer, config, {} as SearchEngine, {} as PatternLibrary);

beforeEach(() => {
  vi.mocked(cli.packAddon).mockReset();
});

describe("mod pack refusals", () => {
  it("build and pack need a named addon, even with a default mod set", async () => {
    for (const action of ["build", "pack"]) {
      const r = await mod({ action });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/^Addon not found/);
    }
    expect(cli.compileAddon).not.toHaveBeenCalled();
    expect(cli.packAddon).not.toHaveBeenCalled();
  });

  it("refuses handler files before any Workbench run", async () => {
    const r = await mod({ action: "build", addonName: "WithHandlers" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/1 MCP handler file\(s\).*EMCP_WB_Ping\.c.*allowHandlers=true/);
    expect(cli.compileAddon).not.toHaveBeenCalled();
  });

  it("refuses an output folder inside the addon or the projects folder and creates nothing", async () => {
    for (const outputPath of [join(clean, "out"), join(projects, "Clean_packed")]) {
      const r = await mod({ action: "pack", addonName: "Clean", outputPath });
      expect(r.isError).toBe(true);
      expect(existsSync(outputPath)).toBe(false);
    }
    expect(cli.packAddon).not.toHaveBeenCalled();
  });

  it.each([false, true])("refuses compile with a lock configured: %s", async (configured) => {
    const lock = join(root, "WORKBENCH_LOCK.txt");
    writeFileSync(lock, "\uFEFFowner: Session A (test)\npid: 123\n");
    vi.mocked(proc.findPids).mockReturnValueOnce([123]);
    vi.stubEnv("ENFUSION_WORKBENCH_LOCK", configured ? lock : undefined);
    try {
      const r = await mod({ action: "compile", addonName: "Clean" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe(`Workbench is open: PID 123 (C:\\Other\\addon.gproj).${configured ? " Lock owner: Session A (test)." : ""} A second headless Workbench on the same addon can crash the open one. If its wb_launch ownership record matches, close it with wb_close; otherwise ask the user${configured ? " or the lock owner" : ""}. force=true runs anyway.`);
      expect(cli.compileAddon).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("mod pack result", () => {
  it("adds a JSON block with files and the pak listing", async () => {
    vi.mocked(cli.packAddon).mockImplementation(async (_c, _g, outDir) => {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "data.pak"), buildTestPak([{ path: "Configs/X.conf", content: "abc", compress: false }]));
      writeFileSync(join(outDir, "addon.gproj"), gproj);
      return { ok: true, outDir, files: ["data.pak", "addon.gproj"], errors: [], run: { exitCode: 0, timedOut: false, seconds: 1, logDir: null, console: "", args: [], newLogs: [] } };
    });
    const r = await mod({ action: "pack", addonName: "Clean" });
    expect(r.isError).toBeUndefined();
    const json = JSON.parse(/```json\n(.+)\n```/.exec(r.content[0].text)![1]);
    expect(json).toMatchObject({
      action: "pack",
      ok: true,
      addon: { id: "MyAddon", guid: "1111111111111111" },
      outDir: join(root, "packed", "MyAddon"),
      pak: { entries: 1, bytes: 3, byTopFolder: { Configs: 1 }, handlerEntries: 0 },
    });
    expect(json.files.map((f: { name: string }) => f.name)).toEqual(["data.pak", "addon.gproj"]);
  });
});

describe("mod pack with a relative outputPath", () => {
  it("hands Workbench the absolute folder that was checked", async () => {
    const rel = join("emcp-rel-out", "Test");
    vi.mocked(cli.packAddon).mockImplementation(async (_c, _g, outDir) => ({ ok: false, outDir, files: [], errors: [], run: { exitCode: 1, timedOut: false, seconds: 1, logDir: null, console: "", args: [], newLogs: [] } }));
    await mod({ action: "pack", addonName: "Clean", outputPath: rel });
    const outDir = vi.mocked(cli.packAddon).mock.calls[0][2];
    expect(isAbsolute(outDir)).toBe(true);
    expect(outDir).toBe(resolve(rel));
  });
});

describe("crash folders saved before a headless run", () => {
  const run = (savedCrashes?: string) => ({ exitCode: 0, timedOut: false, seconds: 1, logDir: null, console: "", args: [], newLogs: [], ...(savedCrashes ? { savedCrashes } : {}) });
  const line = "Saved 2 crash folder(s) to C:\\Crash Logs";

  it("compile and pack results carry the line once when something was saved, and nothing otherwise", async () => {
    vi.mocked(cli.compileAddon).mockResolvedValue({ ok: true, run: run(line), errors: [], warnings: [] });
    const compiled = (await mod({ action: "compile", addonName: "Clean" })).content[0].text;
    expect(compiled.split(line).length - 1).toBe(1);
    vi.mocked(cli.compileAddon).mockResolvedValue({ ok: true, run: run(), errors: [], warnings: [] });
    expect((await mod({ action: "compile", addonName: "Clean" })).content[0].text).not.toContain("crash folder");

    vi.mocked(cli.packAddon).mockImplementation(async (_c, _g, outDir) => ({ ok: true, outDir, files: [], errors: [], run: run(line) }));
    const packed = (await mod({ action: "pack", addonName: "Clean" })).content[0].text;
    expect(packed.split(line).length - 1).toBe(1);
    vi.mocked(cli.packAddon).mockImplementation(async (_c, _g, outDir) => ({ ok: true, outDir, files: [], errors: [], run: run() }));
    expect((await mod({ action: "pack", addonName: "Clean" })).content[0].text).not.toContain("crash folder");
  });
});

describe("a headless run that stayed on a dialog", () => {
  const run = { exitCode: 0, timedOut: false, seconds: 45, logDir: null, console: "", args: [], newLogs: [], dialog: '"World data problem" (The data is broken)' };
  const line = 'Workbench showed a dialog that nothing answered: "World data problem" (The data is broken).';

  it("compile and pack results print the dialog line with its title", async () => {
    vi.mocked(cli.compileAddon).mockResolvedValue({ ok: false, run, errors: [], warnings: [] });
    const compiled = await mod({ action: "compile", addonName: "Clean" });
    expect(compiled.isError).toBe(true);
    expect(compiled.content[0].text).toContain(line);

    vi.mocked(cli.packAddon).mockImplementation(async (_c, _g, outDir) => ({ ok: false, outDir, files: [], errors: [], run }));
    const packed = await mod({ action: "pack", addonName: "Clean" });
    expect(packed.isError).toBe(true);
    expect(packed.content[0].text).toContain(line);
  });
});
