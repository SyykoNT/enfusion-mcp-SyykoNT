import { describe, it, expect, vi, afterEach } from "vitest";
import { stubLaunch } from "../helpers/launch.js";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldWhereItCan(orig));

vi.mock("../../src/utils/process.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/utils/process.js")>()),
  findPids: vi.fn(() => []),
}));
vi.mock("../../src/workbench/launch-preflight.js", async (orig) => {
  const m = await orig<typeof import("../../src/workbench/launch-preflight.js")>();
  m.probe.platform = "linux";
  return m;
});
const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { heldSeam } = await import("../../src/utils/held-files.js");

const H = join("Scripts", "WorkbenchGame", "EnfusionMCP");
const bundled = fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url));
type Result = { content: { text: string }[]; isError?: boolean };

const made: string[] = [];
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); made.push(d); return d; };
afterEach(() => {
  heldSeam.before = undefined;
  delete process.env.ENFUSION_FORBIDDEN_DIRS;
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(projects = join(tmp("emcp-hf-"), "projects")) {
  const addon = join(projects, "MyAddon");
  mkdirSync(addon, { recursive: true });
  writeFileSync(join(addon, "addon.gproj"), `GameProject {\n ID "MyAddon"\n GUID "3333333333333333"\n}\n`);
  const config = { projectPath: projects, workbenchPath: join(projects, "..", "tools"), protectedAddons: [] as string[] } as Config;
  const client = stubLaunch(new WorkbenchClient("127.0.0.1", 1, config));
  const tools: Record<string, (a: Record<string, unknown>) => Promise<Result>> = {};
  registerWbLaunch({ registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<Result>) => { tools[n] = h; } } as unknown as McpServer, config, client);
  return { addon, client, tools };
}
function junctionIntoForbidden(addon: string, withHandlers: boolean) {
  const denied = tmp("emcp-hf-denied-");
  const target = join(denied, "handlers");
  mkdirSync(target);
  if (withHandlers) cpSync(bundled, target, { recursive: true });
  mkdirSync(join(addon, "Scripts", "WorkbenchGame"), { recursive: true });
  symlinkSync(target, join(addon, H), "junction");
  process.env.ENFUSION_FORBIDDEN_DIRS = denied;
  return target;
}

describe("a junction at the handler folder into a forbidden root", () => {
  it("wb_launch's installer refuses and writes nothing there", async () => {
    const { addon, client } = setup();
    const target = junctionIntoForbidden(addon, false);
    await expect(client.ensureRunning(join(addon, "addon.gproj"))).rejects.toThrow(/is inside .*wb_launch would copy handler scripts/);
    expect(readdirSync(target)).toEqual([]);
  });

  it("wb_cleanup modDir and all=true refuse and delete nothing there", async () => {
    const { addon, tools } = setup();
    const target = junctionIntoForbidden(addon, true);
    const one = await tools.wb_cleanup({ modDir: addon });
    expect(one.isError).toBe(true);
    expect(one.content[0].text).toMatch(/is inside/);
    const all = await tools.wb_cleanup({ all: true });
    expect(all.isError).toBe(true);
    expect(all.content[0].text).toMatch(/^\*\*Cleanup refused\*\*[\s\S]*is inside[\s\S]*Nothing was deleted\./);
    expect(readdirSync(target)).toHaveLength(31);
  });
});

describe("wb_cleanup on an unprotected addon inside a forbidden root", () => {
  it("refuses and keeps the handler files", async () => {
    const denied = tmp("emcp-hf-denied-");
    const { addon, tools } = setup(join(denied, "projects"));
    cpSync(bundled, join(addon, H), { recursive: true });
    process.env.ENFUSION_FORBIDDEN_DIRS = denied;
    const r = await tools.wb_cleanup({ modDir: addon });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/is inside/);
    expect(readdirSync(join(addon, H))).toHaveLength(31);
  });
});

describe("normal paths are unchanged", () => {
  it("wb_launch installs into an ordinary addon, and wb_cleanup removes them again", async () => {
    const { addon, client, tools } = setup();
    await expect(client.ensureRunning(join(addon, "addon.gproj"))).rejects.toThrow(/Workbench did not start/);
    expect(readdirSync(join(addon, H)).filter((f) => f.startsWith("EMCP_"))).toHaveLength(31);
    const r = await tools.wb_cleanup({ modDir: addon });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/Cleanup Complete/);
    expect(readdirSync(join(addon, H))).toEqual([]);
  });

  it("wb_cleanup on an addon without handlers still says nothing to do", async () => {
    const { addon, tools } = setup();
    rmSync(join(addon, "Scripts"), { recursive: true, force: true });
    const r = await tools.wb_cleanup({ modDir: addon });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/No Cleanup Needed/);
  });
});

describe("wb_launch refreshes handlers in an unprotected addon", () => {
  const bundledFile = (f: string) => readFileSync(join(bundled, f));
  const install = (client: InstanceType<typeof WorkbenchClient>, addon: string) =>
    (client as unknown as { installHandlerScripts(d: string): Promise<string | undefined> }).installHandlerScripts(addon);
  function staged() {
    const s = setup();
    const dir = join(s.addon, H);
    cpSync(bundled, dir, { recursive: true });
    writeFileSync(join(dir, "EMCP_WB_Clipboard.c"), "// old\n");
    rmSync(join(dir, "EMCP_WB_Components.c"));
    writeFileSync(join(dir, "EMCP_Extra.c"), "// extra\n");
    writeFileSync(join(dir, "SYK_Own.c"), "// own\n");
    return { ...s, dir };
  }

  it("copies the stale and the missing one, leaves other files alone, and names them", async () => {
    const { addon, client, dir } = staged();
    await expect(client.ensureRunning(join(addon, "addon.gproj"))).rejects.toThrow(/Workbench did not start/);
    for (const f of ["EMCP_WB_Clipboard.c", "EMCP_WB_Components.c"]) expect(readFileSync(join(dir, f)).equals(bundledFile(f))).toBe(true);
    expect(readdirSync(dir).filter((f) => f.startsWith("EMCP_"))).toHaveLength(32);
    expect(readFileSync(join(dir, "EMCP_Extra.c"), "utf-8")).toBe("// extra\n");
    expect(readFileSync(join(dir, "SYK_Own.c"), "utf-8")).toBe("// own\n");
    writeFileSync(join(dir, "EMCP_WB_Clipboard.c"), "// old\n");
    rmSync(join(dir, "EMCP_WB_Components.c"));
    const note = await install(client, addon);
    expect(note).toMatch(/refreshed[\s\S]*replaced EMCP_WB_Clipboard\.c; added EMCP_WB_Components\.c/);
    expect(await install(client, addon)).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("a copy that fails halfway removes only its own new files and puts replaced ones back", async () => {
    const { addon, client, dir } = staged();
    const before = Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), "utf-8")]));
    let fd: number | undefined;
    heldSeam.before = (c) => {
      if (c.op === "put" && c.name === "EMCP_WB_Clipboard.c") fd = openSync(join(dir, "EMCP_WB_Clipboard.c"), "r");
    };
    await expect(install(client, addon)).rejects.toThrow(/stopped after 1 file\(s\)/);
    closeSync(fd!);
    expect(Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), "utf-8")]))).toEqual(before);
  });
});
