import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as cp from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { rmSync } from "../helpers/rm-tree.js";

const own = vi.hoisted(() => ({ readdir: [] as boolean[], realpath: [] as boolean[], tool: () => !/safe-path/.test(new Error().stack ?? "") }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, existsSync: vi.fn(fs.existsSync), lstatSync: vi.fn(fs.lstatSync),
    readdirSync: vi.fn(((...a: Parameters<typeof fs.readdirSync>) => (own.readdir.push(own.tool()), fs.readdirSync(...a))) as typeof fs.readdirSync),
    readFileSync: vi.fn(fs.readFileSync), statSync: vi.fn(fs.statSync), mkdirSync: vi.fn(fs.mkdirSync),
    writeFileSync: vi.fn(fs.writeFileSync), unlinkSync: vi.fn(fs.unlinkSync) };
});
vi.mock("node:child_process", async (original) => {
  const cp = await original<typeof import("node:child_process")>();
  const reject = () => { throw new Error("Unexpected subprocess"); };
  return { ...cp, execFileSync: vi.fn(reject), execFile: vi.fn(reject), spawn: vi.fn(reject), spawnSync: vi.fn(reject) };
});

const root = fs.mkdtempSync(join(tmpdir(), "emcp-workshop-preview-"));
process.env.USERPROFILE = process.env.HOME = join(root, "home");
for (const key of Object.keys(process.env)) if (key.startsWith("ENFUSION_")) delete process.env[key];
process.env.ENFUSION_WB_AUTOWATCH = "off";

const { loadConfig } = await import("../../src/config.js");
const { registerTools } = await import("../../src/server.js");
const { LANE_GUIDANCE } = await import("../../src/utils/lane-acting.js");
const { addonsDirsError } = await import("../../src/workbench/cli.js");
const windows = process.platform === "win32";
const native = fs.realpathSync.native;
const text = (guid: string) => `GameProject {\n ID "Alpha"\n GUID "${guid}"\n TITLE "not part of the reply"\n}\n`;
const guid = "ABCD000000000001";
const folder = (...parts: string[]) => {
  const path = join(root, ...parts);
  fs.mkdirSync(path, { recursive: true });
  return path;
};
const addon = (...parts: string[]) => {
  const dir = folder(...parts);
  fs.writeFileSync(join(dir, "addon.gproj"), text(guid.toLowerCase()));
  return dir;
};
const link = (target: string, ...parts: string[]) => {
  const path = join(root, ...parts);
  fs.symlinkSync(target, path, windows ? "junction" : "dir");
  return path;
};
const projects = folder("projects");
const alpha = addon("projects", "Alpha with space");
const alphaAlias = link(alpha, "project alias");
const gproj = native(join(alpha, "addon.gproj"));
const other = addon("Other");
const outside = link(other, "projects", "outside");
const child = addon("container", "child");
const protectedRoot = folder("protected");
const protectedAddon = addon("protected", "addon");
const protectedAlias = link(protectedAddon, "protected alias");
const search = folder("Search Folders");
const searchAlias = link(search, "search alias");
const commaTarget = folder("search,local");
const commaAlias = link(commaTarget, "comma alias");
const shots = folder("Screenshots");
const output = folder("Output");
const outputAlias = link(output, "output alias");
const image = join(root, "Preview Image.png");
fs.writeFileSync(image, "");
const missing = join(root, "missing");
const config: Config = { ...loadConfig(), projectPath: projects, defaultMod: "Alpha with space",
  gamePath: protectedRoot, workshopPath: join(root, "Workshop"), workbenchPath: join(root, "Tools"),
  addonsDir: undefined, lane: undefined, autoWatch: false };

const name = "workshop_publish";
const refusal = (lane: string) => `Refused on lane ${lane}: ${name} is not available on lane copies in this version. Nothing was sent to Workbench. Nothing was written. ${LANE_GUIDANCE}`;
const switchName = "ENFUSION_WORKSHOP_PUBLISH";
const clients: Client[] = [];
const fetchSpy = vi.fn(() => { throw new Error("Unexpected network request"); });
const effects = [cp.execFileSync, cp.execFile, cp.spawn, cp.spawnSync, fetchSpy, fs.writeFileSync, fs.mkdirSync, fs.unlinkSync];
const probes = [fs.existsSync, fs.lstatSync, fs.readFileSync, fs.readdirSync, fs.statSync];
const vector = (...args: string[]) => ["-gproj", gproj, "-publishAddon", "-noThrow", ...args];
const clearCalls = () => {
  [...effects, ...probes, fs.realpathSync.native].forEach((spy) => vi.mocked(spy).mockClear());
  own.readdir.length = own.realpath.length = 0;
};
const toolReads = () => vi.mocked(fs.readdirSync).mock.calls.filter((_, i) => own.readdir[i]);
const toolResolves = (p: string) => vi.mocked(fs.realpathSync.native).mock.calls.filter(([q], i) => own.realpath[i] && q === p);

beforeEach(() => {
  vi.stubEnv(switchName, "1");
  vi.stubGlobal("fetch", fetchSpy);
  own.readdir.length = own.realpath.length = 0;
  vi.spyOn(fs.realpathSync, "native").mockImplementation(((p: fs.PathLike, o?: unknown) => (own.realpath.push(own.tool()), native(p, o as never))) as typeof native);
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function session(overrides: Partial<Config> = {}) {
  const server = new McpServer({ name: "test", version: "0" });
  registerTools(server, { ...config, ...overrides });
  const client = new Client({ name: "test", version: "0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);
  await client.connect(near);
  clients.push(client);
  clearCalls();
  return async (args: Record<string, unknown> = {}) => {
    clearCalls();
    try {
      const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
      return { isError: result.isError, text: result.content[0].text };
    } finally {
      for (const spy of effects) expect(spy).not.toHaveBeenCalled();
    }
  };
}

type Result = Awaited<ReturnType<Awaited<ReturnType<typeof session>>>>;
function preview(result: Result, args = vector()) {
  expect(result.isError).toBeUndefined();
  expect(result.text).toContain("Nothing was uploaded. Workbench was not run.");
  expect(result.text).toContain("Unverified CLI argument vector (JSON):");
  expect(JSON.parse(result.text.split("\n")[4])).toEqual(args);
  expect(result.text).toContain(`Workshop page (from GUID, existence not checked): https://reforger.armaplatform.com/workshop/${guid}`);
  expect(result.text).not.toContain("not part of the reply");
}
function refused(result: Result, reason: string) {
  expect(result.isError).toBe(true);
  expect(result.text).toContain(reason);
  expect(result.text).not.toContain("https://");
}
function noProbes() {
  for (const spy of [...probes, fs.realpathSync.native]) expect(spy).not.toHaveBeenCalled();
}
function noDiscovery() {
  expect(toolReads()).toEqual([]);
  expect(fs.readFileSync).not.toHaveBeenCalled();
}

describe("workshop_publish: production dispatch", () => {
  it.each([undefined, "W1"])("previews by default and with either flag alone on lane %j", async (lane) => {
    const call = await session({ lane });
    for (const flags of [{}, { dryRun: false }, { confirm: true }, { dryRun: true, confirm: true }, { dryRun: true, confirm: false }]) {
      preview(await call(flags));
    }
  });

  it.each(["W2", "W9", "unknown"])("rejects a valid request on lane %s before probing", async (lane) => {
    const call = await session({ lane });
    refused(await call(), refusal(lane));
    noProbes();
  });

  it("handles identical malformed arguments in profile, lane, then SDK order", async () => {
    const args = { dryRun: "false", timeoutSec: 0 };
    const profile = await session({ lane: "W2", profile: "restricted" });
    await expect(profile(args)).rejects.toThrow(`Tool ${name} is not available in profile sessions`);
    noProbes();
    const w2 = await session({ lane: "W2" });
    refused(await w2(args), refusal("W2"));
    noProbes();
    const w1 = await session({ lane: "W1" });
    refused(await w1(args), "Input validation error");
    noProbes();
  });

  it.each([undefined, "", "0", "true", " 1", "1 "])("requires the exact switch, refusing %j without probing", async (value) => {
    const call = await session();
    vi.stubEnv(switchName, value);
    for (const args of [{}, { dryRun: false, confirm: true }]) {
      refused(await call(args), `${switchName}=1`);
      noProbes();
    }
  });

  it("refuses a confirmed update without probing", async () => {
    const call = await session({ lane: "W1" });
    refused(await call({ dryRun: false, confirm: true }), "Workshop updates are unavailable");
    noProbes();
  });
});

describe("workshop_publish: selection and canonical paths", () => {
  it("uses canonical spelling for folder discovery, project reading and the complete explicit vector", async () => {
    const call = await session({ projectPath: missing, addonsDir: ` ${missing}` });
    const input = { projectPath: windows ? alphaAlias.replace(/\\/g, "/") : alphaAlias, modName: "../ignored",
      version: "1.2.32000", changeNote: "Fix spawn points", previewImage: image, screenshotsDir: shots,
      publishDir: outputAlias, addonsDirs: [searchAlias, projects], timeoutSec: 30 };
    preview(await call(input), vector("-publishAddonVersion", input.version, "-publishAddonChangeNote", input.changeNote,
      "-publishAddonPreviewImage", native(image), "-publishAddonScreenshots", native(shots),
      "-publishAddonDir", native(output), "-addonsDir", `${native(search)},${native(projects)}`));
    expect(toolReads()).toEqual([[native(alpha), { withFileTypes: true }]]);
    expect(fs.readFileSync).toHaveBeenCalledExactlyOnceWith(gproj, "utf-8");
    expect(toolResolves(searchAlias)).toHaveLength(1);
  });

  it("opens the canonical regular .gproj rather than its discovered alias", async () => {
    const dir = addon("project file alias");
    const alias = native(join(dir, "addon.gproj"));
    const target = join(folder("project file alias", "hidden"), "actual.gproj");
    fs.writeFileSync(target, text(guid));
    vi.mocked(fs.realpathSync.native).mockImplementation((path, options) =>
      native(path === alias ? target : path, options as never));
    const call = await session();
    preview(await call({ projectPath: dir }), ["-gproj", native(target), "-publishAddon", "-noThrow"]);
    expect(fs.readFileSync).toHaveBeenCalledExactlyOnceWith(native(target), "utf-8");
  });

  it.each([protectedRoot, protectedAddon, protectedAlias])("refuses protected selection %s before listing", async (path) => {
    const call = await session({ projectPath: path });
    refused(await call({ modName: "addon" }), "protected");
    noDiscovery();
    refused(await call({ projectPath: path }), "protected");
    noDiscovery();
  });

  it("does not read a discovered .gproj alias that resolves into a protected folder", async () => {
    vi.mocked(fs.realpathSync.native).mockImplementation((path, options) =>
      native(path === gproj ? join(protectedAddon, "addon.gproj") : path, options as never));
    const call = await session();
    refused(await call(), ".gproj is in a protected");
    expect(fs.readFileSync).not.toHaveBeenCalled();
  });

  it.each([undefined, "", ".", "..", "../Alpha", "nested/Alpha", "nested\\Alpha", alpha])("does not enumerate with a missing or invalid selector %j", async (modName) => {
    const call = await session({ defaultMod: undefined });
    refused(await call({ modName }), "modName");
    noDiscovery();
  });

  it("refuses a named junction outside the project root before listing either folder", async () => {
    const call = await session();
    expect(native(outside)).toBe(native(other));
    refused(await call({ modName: "outside" }), "outside the configured project folder");
    noDiscovery();
  });

  it("does not search children of an explicit folder", async () => {
    const call = await session();
    const container = native(join(child, ".."));
    refused(await call({ projectPath: container }), "No .gproj");
    expect(toolReads()).toEqual([[container, { withFileTypes: true }]]);
    expect(fs.readFileSync).not.toHaveBeenCalled();
  });

  it("does not fall back to a valid project in fixture cwd after failed lookup", async () => {
    const cwd = process.cwd();
    const call = await session();
    process.chdir(other);
    try {
      expect(fs.existsSync("addon.gproj")).toBe(true);
      refused(await call({ modName: "does not exist" }), "selected addon does not exist");
      noDiscovery();
    } finally {
      process.chdir(cwd);
    }
  });

  it("distinguishes an absent or empty config root and an explicit empty path", async () => {
    for (const projectPath of [undefined, ""]) {
      const call = await session({ projectPath });
      refused(await call(), "configured project path");
      noDiscovery();
    }
    const call = await session();
    refused(await call({ projectPath: "" }), "projectPath");
    noProbes();
  });

  it.skipIf(!windows).each([
    "\\", "/", "\\\\", "///", alpha.slice(2), alpha.slice(0, 2), `${alpha.slice(0, 2)}relative`, "\\\\server\\share",
    `\\\\?\\${alpha}`, `\\\\.\\${alpha}`, `${alpha}:stream`, `${alpha}.`, `${alpha} `,
  ])("refuses ambiguous Windows project and output paths %j", async (path) => {
    const call = await session();
    refused(await call({ projectPath: path }), "projectPath");
    noProbes();
    refused(await call({ publishDir: path }), "publishDir");
    expect(fs.readFileSync).not.toHaveBeenCalled();
  });

  it.each([
    ["projectPath", "relative"], ["projectPath", image], ["projectPath", missing],
    ["previewImage", missing], ["previewImage", shots], ["previewImage", `${image}"`], ["previewImage", `${image}\n`],
    ["screenshotsDir", missing], ["screenshotsDir", image], ["publishDir", missing], ["publishDir", image],
    ["publishDir", protectedRoot], ["publishDir", protectedAlias], ["previewImage", join(protectedAddon, "addon.gproj")],
  ])("refuses %s=%j, never reads a project or creates the missing output", async (key, path) => {
    const call = await session();
    refused(await call({ [key]: path }), key);
    expect(fs.readFileSync).not.toHaveBeenCalled();
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("refuses an unreadable .gproj without echoing read error details", async () => {
    const call = await session();
    vi.mocked(fs.readFileSync).mockImplementationOnce(() => { throw new Error("sensitive diagnostic"); });
    const result = await call();
    refused(result, "cannot be read");
    expect(result.text).not.toContain("sensitive diagnostic");
  });
});

describe("workshop_publish: search folders", () => {
  it.each([[undefined], [[]]])("uses canonical configured entries without dropping any with list %j", async (addonsDirs) => {
    const call = await session({ addonsDir: `${searchAlias},${protectedRoot}` });
    preview(await call({ addonsDirs }), vector("-addonsDir", `${native(search)},${native(protectedRoot)}`));
    expect(toolResolves(searchAlias)).toHaveLength(1);
  });

  it.each([undefined, ""])("omits -addonsDir with no list and config %j", async (addonsDir) => {
    preview(await (await session({ addonsDir }))());
  });

  it.each([" ", ` ${searchAlias}`, `${searchAlias} `, `,${searchAlias}`, `${searchAlias},`, `${searchAlias},,${projects}`])(
    "rejects configured whitespace and empty tokens in %j", async (addonsDir) => {
      const call = await session({ addonsDir });
      refused(await call(), "addonsDirs");
    },
  );

  it.each(["", " ", ` ${searchAlias}`, `${searchAlias} `, "relative", missing, image, commaTarget, `${searchAlias}"`])(
    "rejects a bad raw entry %j", async (entry) => {
      const call = await session();
      refused(await call({ addonsDirs: [searchAlias, entry] }), "addonsDirs");
    },
  );

  it("refuses a comma in an alias target for either route, without changing alias handling", async () => {
    expect(addonsDirsError([commaAlias])).toBeNull();
    const call = await session({ addonsDir: commaAlias });
    for (const args of [{ addonsDirs: [commaAlias] }, {}]) {
      refused(await call(args), "canonical addonsDirs entry cannot be represented");
      expect(toolResolves(commaAlias)).toHaveLength(1);
    }
  });
});

describe("workshop_publish: option and .gproj validity", () => {
  it.each([
    ["version", "1.2"], ["version", "1.2.32001"], ["version", "1.2.3\n"], ["version", "1.2.3; x"],
    ["changeNote", ""], ["changeNote", "  -option"], ["changeNote", "line\nline"], ["changeNote", 'say "hi"'],
    ["changeNote", "x".repeat(30001)], ["timeoutSec", 29], ["timeoutSec", 3601], ["timeoutSec", 30.5],
  ])("refuses invalid %s input %# before probing", async (key, value) => {
    const call = await session();
    refused(await call({ [key]: value }), key);
    noProbes();
  });

  it("accepts the version, note and timeout boundaries", async () => {
    const note = `Fix\t${"x".repeat(29996)}`;
    const call = await session();
    preview(await call({ version: "0.32000.0", changeNote: note, timeoutSec: 3600, full: true }),
      vector("-publishAddonVersion", "0.32000.0", "-publishAddonChangeNote", note));
  });

  it.each(["", "not a .gproj", `OtherType {\n GUID "${guid}"\n}`, "GameProject {\n ID \"Alpha\"\n}", text("not hex")])(
    "refuses invalid project data %# without a link", async (content) => {
      const dir = folder("invalid project");
      fs.writeFileSync(join(dir, "addon.gproj"), content);
      const call = await session();
      refused(await call({ projectPath: dir }), ".gproj");
    },
  );
});
