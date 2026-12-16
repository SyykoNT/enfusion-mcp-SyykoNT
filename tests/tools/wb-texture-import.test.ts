import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { laneTools, profileTools } from "../../src/http/allowlist.js";
import { laneFileRefusal } from "../../src/utils/lane-acting.js";
import { metaPathFor } from "../../src/tools/wb-resources.js";
import { registerWbTextureImport } from "../../src/tools/wb-texture-import.js";
import { buildRdb } from "../pak/test-pak.js";

const fs = vi.hoisted(() => ({
  entries: new Map<string, { text?: string; link?: boolean; directory?: boolean; mtime?: number; nlink?: number }>(),
  list: [] as string[],
  writeError: "",
  fakeFolder: "",
  realRoot: "",
  projects: new Map<string, string | NodeJS.ErrnoException>(),
  unreadableProject: "",
}));
const resolveAddon = vi.hoisted(() => vi.fn<() => { dir: string; gproj: string } | { error: string }>());
vi.mock("../../src/utils/game-paths.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/game-paths.js")>()),
  resolveWriteAddon: resolveAddon,
}));
vi.mock("../../src/utils/safe-path.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/safe-path.js")>()),
  assertWritable: () => { if (fs.writeError) throw Error(fs.writeError); },
}));
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  const fakePath = (p: string) => fs.fakeFolder !== "" && p.startsWith(fs.fakeFolder + sep);
  return {
    ...actual,
    existsSync: (p: string) => fs.entries.has(p) || (fs.realRoot !== "" && p.startsWith(fs.realRoot + sep) && actual.existsSync(p)),
    lstatSync: (p: string, options?: { throwIfNoEntry: false }) => {
      const e = fs.entries.get(p);
      if (e) return { isSymbolicLink: () => !!e.link, isFile: () => !e.link && !e.directory, nlink: e.nlink ?? 1, mtimeMs: e.mtime ?? 0 };
      return fakePath(p) ? undefined : actual.lstatSync(p, options);
    },
    realpathSync: Object.assign((p: string) => actual.realpathSync(p), {
      native: (p: string) => {
        const project = fs.projects.get(p);
        if (project instanceof Error) throw project;
        return project ?? actual.realpathSync.native(p);
      },
    }),
    openSync: (p: string, flags: string | number, mode?: number) => {
      if (p === fs.unreadableProject) throw Object.assign(new Error("Access denied"), { code: "EACCES" });
      return actual.openSync(p, flags, mode);
    },
    readdirSync: (p: string, options?: { withFileTypes: true }) =>
      p === fs.fakeFolder ? fs.list : options ? actual.readdirSync(p, options) : actual.readdirSync(p),
    readFileSync: (p: string | URL, encoding?: "utf-8") =>
      typeof p === "string" && fakePath(p) ? fs.entries.get(p)?.text : actual.readFileSync(p, encoding),
  };
});
const root = process.platform === "win32" ? "C:\\" : "/";
const addon = join(root, "Projects", "Test");
const project = join(addon, "addon.gproj");
const projectAlias = join(root, "Alias", "addon.gproj");
const otherProject = join(root, "Projects", "Other", "addon.gproj");
const path = join(addon, "Textures", "X.png");
const meta = metaPathFor(path);
const edds = join(dirname(path), "X.edds");
const oldMeta = 'MetaFileClass {\n Name "{0123456789ABCDEF}Textures/X.edds"\n}';
const id = "{0123456789ABCDEF}Textures/X.edds";
let temp: string;
let realProject: string;
let realOtherProject: string;
let cfg: Config;
const platforms = ["PC", "XBOX_ONE", "XBOX_SERIES", "PS4", "PS5", "HEADLESS"];
const files = {
  ui: "TextureUI", color: "TextureColorMap", normal: "TextureNType", normalmap: "TextureNormalMap",
  mask: "TextureMask", mask2: "TextureMask2", unspecified: "TextureUnspecified",
};
const systemPath = (platform: string, file: string) => `Configs/System/ResourceTypes/${platform}/${file}.conf`;
const ps5UI = systemPath("PS5", "TextureUI");
const entries = Object.fromEntries(Object.values(files).flatMap((file) =>
  platforms.map((platform) => systemPath(platform, file))).map((p, i) =>
  [p, p === ps5UI ? "1AD9A05046DEA4ED" : (i + 1).toString(16).toUpperCase().padStart(16, "0")]));
const reference = (p: string) => `{${entries[p]}}${p}`;
const tool = "wb_texture_import";
const texture = "EMCP_WB_TextureImport";
const resources = "EMCP_WB_Resources";
type Reply = { content: { text: string }[]; isError?: boolean };

function setup(config = cfg) {
  const steps: string[] = [];
  const owner = vi.fn<() => Promise<{ owned?: boolean; gproj?: string; why?: string; unknown?: string; none?: true }>>(async () => {
    steps.push("owner");
    return { owned: true, gproj: project };
  });
  const mode = vi.fn(async () => { steps.push("mode"); return "no_world"; });
  const rawCall = vi.fn();
  const s = {
    output: true, outputLinks: 1, registerMeta: true, registerMessage: "", resourceId: id,
    prior: "TextureMCRMap", setError: "", rebuildError: "",
    setRefused: "", adjust: (_rows: ReturnType<typeof rows>, _step: string) => {},
    onRegister: () => {},
  };
  function rows(ancestors: unknown[], mips: unknown, colorSpace: unknown) {
    return platforms.map((name, i) => ({ name, className: "PNGResourceClass", ancestor: ancestors[i], generateMips: mips, colorSpace }));
  }
  let current: ReturnType<typeof rows>;
  let readCount = 0;
  const call = vi.fn(async (_api: string, p: Record<string, unknown>) => {
    const action = String(p.action);
    steps.push(action);
    if (action === "register") {
      if (s.registerMeta) fs.entries.set(metaPathFor(String(p.path)), { text: oldMeta });
      s.onRegister();
      return { status: "ok", message: s.registerMessage };
    }
    if (action === "rebuild") {
      if (s.rebuildError) throw new Error(s.rebuildError);
      if (s.output) fs.entries.set(edds, { mtime: Date.now() + 1, nlink: s.outputLinks });
      return { status: "ok" };
    }
    if (action === "set") {
      if (s.setError) throw new Error(s.setError);
      if (s.setRefused) return { status: "refused", message: s.setRefused };
      current = rows(p.ancestors as string[], p.mips, p.colorSpace);
      const data = current.map((r) => ({ ...r }));
      s.adjust(data, "set");
      return { status: "ok", resourceId: id, configurations: data };
    }
    const data = (++readCount === 1 ? rows(platforms.map((p) => `{2222222222222222}${systemPath(p, s.prior)}`), -1, -1) : current).map((r) => ({ ...r }));
    s.adjust(data, readCount === 1 ? "before" : "after");
    return { status: "ok", resourceId: readCount === 1 ? id : s.resourceId, configurations: data };
  });
  const client = { call, rawCall, portOwnerInfo: owner, probeMode: mode, blockingDialog: async () => undefined, state: {} };
  let h!: (args: Record<string, unknown>) => Promise<Reply>;
  registerWbTextureImport({ registerTool: (_name: string, _def: unknown, f: typeof h) => { h = f; } } as unknown as McpServer, client as never, config);
  const run = (args: Record<string, unknown> = {}) => h({ path, projectPath: addon, preset: "ui", reimport: false, ...args });
  return { s, run, steps, mode, owner, call, rawCall, client };
}

beforeAll(() => {
  temp = mkdtempSync(join(tmpdir(), "emcp-texture-"));
  fs.realRoot = temp;
  fs.fakeFolder = dirname(path);
  realProject = join(temp, "addon.gproj");
  mkdirSync(join(temp, "other"));
  realOtherProject = join(temp, "other", "addon.gproj");
  writeFileSync(realProject, "");
  writeFileSync(realOtherProject, "");
  expect(new Set(Object.values(entries)).size).toBe(42);
  for (const game of ["game", "missing"]) {
    const addons = join(temp, game, "addons");
    const core = join(addons, "core");
    const reforger = join(addons, "reforger");
    mkdirSync(core, { recursive: true });
    mkdirSync(reforger, { recursive: true });
    writeFileSync(join(core, "resourceDatabase.rdb"), buildRdb({ "configs/ResourceTypes/PS5/TextureUI.conf": "8BEB72EF65A8FB2E" }));
    writeFileSync(join(reforger, "resourceDatabase.rdb"), buildRdb(game === "missing" ?
      Object.fromEntries(Object.entries(entries).filter(([p]) => p !== ps5UI)) : entries));
  }
  cfg = { gamePath: join(temp, "game") } as Config;
});
afterAll(() => rmSync(temp, { recursive: true, force: true }));

beforeEach(() => {
  fs.entries.clear();
  fs.entries.set(path, {});
  fs.list = ["X.png"];
  fs.writeError = "";
  fs.projects.clear();
  fs.projects.set(project, realProject);
  fs.projects.set(projectAlias, realProject);
  fs.projects.set(otherProject, realOtherProject);
  fs.unreadableProject = "";
  resolveAddon.mockReset().mockReturnValue({ dir: addon, gproj: project });
});
afterEach(() => vi.useRealTimers());

function existingImport(mtime = 1) {
  fs.entries.set(meta, { text: oldMeta });
  fs.entries.set(edds, { mtime });
  fs.list.push("X.edds", "X.edds.meta");
}

async function refused(h: ReturnType<typeof setup>, why: string, args: Record<string, unknown> = {}, ownerCalls = 0) {
  const r = await h.run(args);
  expect(r).toEqual({ isError: true, content: [{ type: "text", text: `**Not imported: ${args.path ?? path}**\n\n${why} Nothing was sent to Workbench.` }] });
  expect(h.call).not.toHaveBeenCalled();
  expect(h.rawCall).not.toHaveBeenCalled();
  expect(h.owner).toHaveBeenCalledTimes(ownerCalls);
  expect(h.mode).not.toHaveBeenCalled();
}

describe("preflight", () => {
  it("I2/I19 names an existing shared image meta", async () => {
    fs.entries.set(meta, { text: oldMeta });
    const why = `A meta already exists at ${meta}; another source may own it. Use reimport only for the registered source.`;
    await refused(setup(), why);
    const sibling = join(dirname(path), "X.tga");
    fs.entries.set(sibling, {});
    await refused(setup(), why, { path: sibling });
  });
  it("refuses a legacy source meta", async () => {
    fs.entries.set(`${path}.meta`, {});
    await refused(setup(), `A meta already exists at ${path}.meta; another source may own it. Use reimport only for the registered source.`);
  });
  it("I4 refuses reimport without a meta", async () => {
    await refused(setup(), `No image meta exists at ${meta}.`, { reimport: true });
  });
  it.each(["X.jpg", "X.edds", "X"])("I5 refuses unsupported extension: %s", async (path) => {
    await refused(setup(), "Expected a PNG, TGA, TIF, TIFF or DDS image.", { path });
  });
  it.each(["X.png", "\\X.png", "//host/share/X.png", "\\\\host\\share\\X.png", "\\\\?\\C:\\X.png", "\\\\.\\C:\\X.png"])("I6 refuses path %s", async (path) => {
    await refused(setup(), "Expected an absolute path, not a relative, UNC or device path.", { path });
  });
  it("I7 refuses a path outside the addon", async () => {
    await refused(setup(), `The image is outside the addon ${addon}.`, { path: join(root, "Other", "X.png") });
  });
  it.each(["protected addon", "game", "Tools", "Workshop"])("I7 uses the addon gate's refusal: %s", async (where) => {
    const error = `Refused: ${where}.`;
    resolveAddon.mockReturnValueOnce({ error });
    await refused(setup(), error);
  });
  it("refuses a missing image and an unwritable destination", async () => {
    fs.entries.clear();
    await refused(setup(), "The image does not exist.");
    fs.entries.set(path, {});
    fs.writeError = "Refused: unsafe destination.";
    await refused(setup(), fs.writeError);
  });
  it.each([path, dirname(path), addon, dirname(addon)])("I8 refuses a link at %s", async (link) => {
    fs.entries.set(link, { link: true });
    await refused(setup(), `${link} is a junction or symbolic link.`);
  });
  it("refuses a source that is not a regular file", async () => {
    fs.entries.set(path, { directory: true });
    await refused(setup(), "The image is not a regular file.");
  });
  it.each([meta, edds])("refuses a hard link at %s", async (file) => {
    existingImport();
    fs.entries.get(file)!.nlink = 2;
    await refused(setup(), `${file} is not an unlinked regular file.`, { reimport: true });
  });
  it("I10 names a preset missing from the real index before checking ownership", async () => {
    const h = setup({ ...cfg, gamePath: join(temp, "missing") });
    await refused(h, `Preset files not found in the base game: ${ps5UI}.`);
    expect(h.owner).not.toHaveBeenCalled();
  });
  it.each([
    [{ owned: false, why: "foreign process" }, "is not owned: foreign process"],
    [{ owned: false }, "is not owned (started outside this MCP)"],
    [{ unknown: "several" }, "ownership is unknown (several)"],
    [{ none: true } as const, "has no listener (none)"],
    [{}, "ownership cannot be checked here (non-local host or not Windows)"],
  ] as const)("I17 refuses ownership reply %j without a NET API call", async (owner, why) => {
    const h = setup();
    h.owner.mockResolvedValue(owner);
    await refused(h, `Workbench ${why}.`, {}, 1);
  });
  it("names the dialog that keeps Workbench from listening", async () => {
    const h = setup();
    h.owner.mockResolvedValue({ none: true });
    h.client.blockingDialog = async () => ({ text: "Could not initialize Steam platform.", dialogs: [] }) as never;
    await refused(h, "Workbench does not listen yet: Could not initialize Steam platform.", {}, 1);
  });
  describe.each([false, true])("D1 owned project check (reimport=%s)", (reimport) => {
    beforeEach(() => { if (reimport) existingImport(); });

    async function projectRefusal(gproj: string | undefined, why: string) {
      const h = setup();
      h.owner.mockResolvedValue({ owned: true, gproj });
      const files = structuredClone([...fs.entries]);
      await refused(h, why, { reimport }, 1);
      expect([...fs.entries]).toEqual(files);
    }

    it("refuses a different project with the same basename", async () => {
      await projectRefusal(otherProject, `Owned Workbench's project is ${otherProject}, not the target project ${project}.`);
    });
    it.each([undefined, "addon.gproj"])("refuses a missing or relative project: %s", async (gproj) => {
      await projectRefusal(gproj, "Owned Workbench did not report an absolute .gproj path.");
    });
    const unverified = "Could not verify the owned Workbench's project as a readable .gproj file.";
    it("refuses a missing leaf even when both project strings match", async () => {
      fs.projects.set(project, Object.assign(new Error("Missing .gproj"), { code: "ENOENT" }));
      await projectRefusal(project, unverified);
    });
    it("refuses when a previously resolved project is gone at stat", async () => {
      fs.projects.set(projectAlias, join(temp, "missing.gproj"));
      await projectRefusal(projectAlias, unverified);
    });
    it("refuses an existing project whose contents cannot be opened", async () => {
      fs.unreadableProject = realProject;
      await projectRefusal(projectAlias, unverified);
    });
    it("accepts a different spelling that resolves to the exact target file", async () => {
      const h = setup();
      h.owner.mockImplementation(async () => { h.steps.push("owner"); return { owned: true, gproj: projectAlias }; });
      const r = await h.run({ reimport });
      expect(r.isError, r.content[0].text).toBeUndefined();
      expect(h.steps).toEqual(["owner", "mode", ...(reimport ? [] : ["register"]), "read", "set", "rebuild", "read"]);
    });
  });
  it("I25 refuses reimport if another source shares its stem", async () => {
    existingImport();
    fs.list.push("X.TGA");
    await refused(setup(), `${path} and ${join(dirname(path), "X.TGA")} share ${meta}; cannot tell which source owns it.`, { reimport: true });
  });
  it("I27 refuses an existing .edds on new import", async () => {
    fs.entries.set(edds, {});
    fs.list.push("X.edds", "X.edds.meta");
    await refused(setup(), `${edds} already exists.`);
  });
  it("D3a passes real-folder reimport preflight until a sibling source appears", async () => {
    const dir = join(temp, "addon");
    mkdirSync(dir);
    const image = join(dir, "X.png");
    const sibling = join(dir, "X.TGA");
    const imageMeta = metaPathFor(image);
    writeFileSync(image, "");
    writeFileSync(join(dir, "X.edds"), "");
    writeFileSync(imageMeta, oldMeta);
    const gproj = join(dir, "addon.gproj");
    writeFileSync(gproj, "");
    resolveAddon.mockReturnValue({ dir, gproj });
    const h = setup();
    h.owner.mockImplementation(async () => { h.steps.push("owner"); return { owned: true, gproj }; });
    h.mode.mockImplementation(async () => { h.steps.push("mode"); return "play"; });
    const args = { path: image, projectPath: dir, reimport: true };
    const r = await h.run(args);
    expect(r.content[0].text).toContain("Workbench is in play mode");
    expect(h.steps).toEqual(["owner", "mode"]);
    expect(h.call).not.toHaveBeenCalled();
    expect(h.rawCall).not.toHaveBeenCalled();
    writeFileSync(sibling, "");
    await refused(setup(), `${image} and ${sibling} share ${imageMeta}; cannot tell which source owns it.`, args);
  });
});

describe("gates", () => {
  async function rpc(h: ReturnType<typeof setup>, config: Config, args: Record<string, unknown>) {
    const server = new McpServer({ name: "test", version: "1" });
    const caller = new Client({ name: "test-client", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const tools = laneTools(profileTools(server, config), config);
    tools.registerTool("game_read", {}, async () => ({ content: [] }));
    registerWbTextureImport(tools, h.client as never, config);
    try {
      await server.connect(a);
      await caller.connect(b);
      return await caller.callTool({ name: tool, arguments: args }) as Reply;
    } finally {
      await caller.close();
      await server.close();
    }
  }
  it("I9 rejects through the SDK schema before the callback", async () => {
    const h = setup();
    const r = await rpc(h, cfg, { path, projectPath: addon, preset: "bogus" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Invalid arguments.*wb_texture_import/s);
    expect(r.content[0].text).toContain("bogus");
    expect(resolveAddon).not.toHaveBeenCalled();
    expect(h.owner).not.toHaveBeenCalled();
    expect(h.call).not.toHaveBeenCalled();
    expect(h.rawCall).not.toHaveBeenCalled();
  });
  it("I17 W2 refuses before schema and callback", async () => {
    const h = setup();
    const lane = { ...cfg, lane: "W2" };
    expect(await rpc(h, lane, {})).toEqual({ isError: true, content: [{ type: "text", text: laneFileRefusal(lane, "wb_texture_import") }] });
    expect(resolveAddon).not.toHaveBeenCalled();
    expect(h.owner).not.toHaveBeenCalled();
    expect(h.call).not.toHaveBeenCalled();
    expect(h.rawCall).not.toHaveBeenCalled();
  });
  it("I18 profile refuses the tool", async () => {
    const h = setup();
    await expect(rpc(h, { ...cfg, profile: "test" }, {})).rejects.toThrow(`Tool ${tool} is not available in profile sessions`);
    expect(h.owner).not.toHaveBeenCalled();
  });
  it("I16 Play refuses through ensureMode after ownership", async () => {
    const h = setup();
    h.mode.mockImplementation(async () => { h.steps.push("mode"); return "play"; });
    const r = await h.run();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Workbench is in play mode");
    expect(h.steps).toEqual(["owner", "mode"]);
    expect(h.call).not.toHaveBeenCalled();
  });
});

describe("imports", () => {
  it.each(Object.entries(files))("I1/D5 resolves all six paths and imports preset %s", async (preset, file) => {
    const h = setup();
    const expected = platforms.map((p) => systemPath(p, file));
    const r = await h.run({ preset });
    expect(r.isError).toBeUndefined();
    expect(h.steps).toEqual(["owner", "mode", "register", "read", "set", "rebuild", "read"]);
    expect(h.call.mock.calls).toEqual([
      [resources, { action: "register", path, buildRuntime: false }],
      [texture, { action: "read", path }],
      [texture, { action: "set", path, platforms, ancestors: expected.map(reference), mips: -1, colorSpace: -1 }],
      [resources, { action: "rebuild", path }],
      [texture, { action: "read", path }],
    ]);
    const text = r.content[0].text;
    for (const line of [`**Imported: ${path}**`, `GUID: ${id.slice(0, 18)}`, `Meta: ${meta}`, `EDDS: ${edds}`, `Requested preset: ${preset}`, ...expected.map((p, i) => `${platforms[i]}: ${reference(p)}`)]) expect(text).toContain(line);
    if (preset === "ui") expect(text).toContain("PS5: {1AD9A05046DEA4ED}Configs/System/ResourceTypes/PS5/TextureUI.conf");
  });
  it("I3/I22 names the old preset and text, keeps the GUID and reads back options", async () => {
    existingImport();
    const h = setup();
    const r = await h.run({ preset: "color", reimport: true, mips: false, colorSpace: "toLinear" });
    expect(r.isError).toBeUndefined();
    expect(h.steps).toEqual(["owner", "mode", "read", "set", "rebuild", "read"]);
    expect(h.call.mock.calls[1]).toEqual([texture, { action: "set", path, platforms, ancestors: platforms.map((p) => reference(systemPath(p, "TextureColorMap"))), mips: 0, colorSpace: 2 }]);
    const text = r.content[0].text;
    expect(text).toContain(`**Reimported: ${path}**`);
    expect(text).toContain(`GUID: ${id.slice(0, 18)}`);
    expect(text).toMatch(/Previous preset: .*TextureMCRMap/);
    expect(text).not.toContain("Workbench's own pick");
    expect(text).toContain(`Previous meta:\n\`\`\`\n${oldMeta}\n\`\`\``);
    expect(text.match(/GenerateMips: false; ColorSpace: toLinear/g)).toHaveLength(6);
  });
  it("I3 refuses a changed resource GUID on reimport", async () => {
    existingImport();
    const h = setup();
    h.s.resourceId = "{FFFFFFFFFFFFFFFF}Textures/X.edds";
    const r = await h.run({ reimport: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`Expected resource GUID ${id.slice(0, 18)}; found ${h.s.resourceId}`);
  });
  it.each(["RegisterResourceFile returned false for:", "no meta on disk"])("I11 stops at register: %s", async (failure) => {
    const h = setup();
    h.s.registerMeta = false;
    if (failure.startsWith("Register")) h.s.registerMessage = `${failure} ${path}`;
    const r = await h.run();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(failure.startsWith("Register") ? h.s.registerMessage : `but ${meta} does not exist on disk`);
    expect(h.steps).toEqual(["owner", "mode", "register"]);
  });
  it.each([false, true])("I12 accepts a write during set before explicit rebuild (reimport=%s)", async (reimport) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    if (reimport) existingImport(99_999);
    const h = setup();
    h.s.output = false;
    h.s.adjust = (_, step) => {
      if (step === "set") {
        expect(Date.now()).toBe(100_000);
        expect(fs.entries.get(edds)?.mtime).toBe(reimport ? 99_999 : undefined);
        vi.setSystemTime(100_001);
        fs.entries.set(edds, { mtime: Date.now() });
        vi.setSystemTime(100_002);
      }
      if (step === "after") {
        expect(h.steps.slice(-3)).toEqual(["set", "rebuild", "read"]);
        expect(fs.entries.get(edds)?.mtime).toBe(100_001);
      }
    };
    const pending = h.run({ reimport });
    await vi.runAllTimersAsync();
    const r = await pending;
    expect(r.isError, r.content[0].text).toBeUndefined();
    expect(h.steps).toEqual(["owner", "mode", ...(reimport ? [] : ["register"]), "read", "set", "rebuild", "read"]);
    expect(r.content[0].text).toContain(`**${reimport ? "Reimported" : "Imported"}: ${path}**`);
    expect(r.content[0].text).toContain(`GUID: ${id.slice(0, 18)}`);
  });
  it("I12 rejects output written by registration after import starts but before set", async () => {
    vi.useFakeTimers();
    const started = 100_000;
    vi.setSystemTime(started);
    const h = setup();
    h.s.output = false;
    h.s.onRegister = () => {
      vi.setSystemTime(started + 1);
      fs.entries.set(edds, { mtime: Date.now() });
      vi.setSystemTime(started + 2);
    };
    h.s.adjust = (_, step) => {
      if (step !== "set") return;
      const mtime = fs.entries.get(edds)!.mtime!;
      expect(mtime).toBeGreaterThan(started);
      expect(mtime).toBeLessThan(Date.now());
    };
    const pending = h.run();
    await vi.runAllTimersAsync();
    const r = await pending;
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`No fresh ${edds} within 60 s`);
    expect(h.steps).toEqual(["owner", "mode", "register", "read", "set", "rebuild"]);
    expect(fs.entries.get(edds)?.mtime).toBe(started + 1);
  });
  it.each(["missing", "stale", "hard-linked", "older than set"])("I12 waits 60 seconds without a fresh single-link file: %s", async (state) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const h = setup();
    h.s.output = state === "hard-linked";
    h.s.outputLinks = 2;
    if (state === "stale") existingImport(99_999);
    if (state === "older than set") {
      h.s.adjust = (_, step) => { if (step === "set") fs.entries.set(edds, { mtime: 99_999 }); };
    }
    const pending = h.run({ reimport: state === "stale" });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(h.steps.at(-1)).toBe("rebuild");
    await vi.advanceTimersByTimeAsync(1);
    const r = await pending;
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`No fresh ${edds} within 60 s`);
    expect(h.steps.at(-1)).toBe("rebuild");
  });
  it.each(["set", "after"])("I13 PS5 refuses the core GUID with the same System path: %s", async (phase) => {
    const h = setup();
    const expected = reference(systemPath("PS5", "TextureUI"));
    const found = expected.replace("1AD9A05046DEA4ED", "8BEB72EF65A8FB2E");
    h.s.adjust = (rows, step) => { if (step === phase) rows[4].ancestor = found; };
    const r = await h.run();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`PS5: expected ${expected}; found ${found}.`);
    expect(r.content[0].text).toContain(`Workbench saved ${meta}; nothing was undone.`);
  });
  it.each(["_MCR", "_BCR", "_NMO"])("I14 names Workbench's own pick and the requested one: %s", async (suffix) => {
    const source = join(dirname(path), `X${suffix}.png`);
    fs.entries.set(source, {});
    const h = setup();
    h.s.output = false;
    h.s.prior = { _MCR: "TextureMCRMap", _BCR: "TextureColorMap", _NMO: "TextureNType" }[suffix]!;
    fs.entries.set(edds, { mtime: 0 });
    vi.useFakeTimers();
    const pending = h.run({ path: source });
    await vi.advanceTimersByTimeAsync(250);
    fs.entries.set(join(dirname(path), `X${suffix}.edds`), { mtime: Date.now() });
    await vi.advanceTimersByTimeAsync(250);
    const r = await pending;
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("Requested preset: ui");
    expect(r.content[0].text).toMatch(new RegExp(`Workbench's own pick: .*${h.s.prior}`));
  });
  it.each(["more", "fewer"])("I15 rejects altered configurations after rebuild: %s", async (count) => {
    const h = setup();
    h.s.adjust = (rows, step) => {
      if (step === "after") count === "more" ? rows.push({ ...rows[0], name: "EXTRA" }) : rows.pop();
    };
    const r = await h.run();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`found ${count === "more" ? [...platforms, "EXTRA"].join(", ") : platforms.slice(0, -1).join(", ")}`);
  });
  it.each(["Unsupported configuration OTHER", "Unsupported configuration PC (EDDSResourceClass)"])("I21 stops on handler refusal: %s", async (why) => {
    const h = setup();
    h.s.setRefused = why;
    const r = await h.run();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`set: ${why}`);
    expect(h.steps.at(-1)).toBe("set");
  });
  it.each(["mips", "space"])("I22 rejects a mismatch in %s after rebuild", async (opt) => {
    const h = setup();
    h.s.adjust = (rows, step) => {
      if (step === "after") opt === "mips" ? rows[0].generateMips = 0 : rows[0].colorSpace = 2;
    };
    const r = await h.run({ mips: true, colorSpace: "toSrgb" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(opt === "mips" ? "PC: expected GenerateMips 1; found 0" : "PC: expected ColorSpace 1; found 2");
  });
  it("I24 accepts the same GUID with a different resource path", async () => {
    const h = setup();
    h.s.adjust = (rows, step) => {
      if (step !== "before") rows[0].ancestor = String(rows[0].ancestor).replace("Configs/System", "configs");
    };
    const r = await h.run();
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("PC: {0000000000000001}configs/ResourceTypes/PC/TextureUI.conf");
  });
  it.each(["set", "rebuild"])("I26 reports what was written on %s timeout", async (stage) => {
    const h = setup();
    h.s[stage === "set" ? "setError" : "rebuildError"] = `${stage} timed out`;
    const r = await h.run();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${stage} timed out`);
    expect(r.content[0].text).toContain(`${stage === "set" ? "Workbench registered" : "Workbench saved"} ${meta}; nothing was undone`);
    expect(h.steps.at(-1)).toBe(stage);
  });
  it.each([[1, true], [true, true], [0, false], [false, false], [-1, undefined], ["yes", null], [2, null]])("I20 parses generateMips %j strictly", async (input, mips) => {
    const h = setup();
    h.s.adjust = (rows, step) => { if (step !== "before") for (const row of rows) row.generateMips = input; };
    const r = await h.run({ mips: mips ?? undefined });
    expect(r.isError).toBe(mips === null ? true : undefined);
    if (mips === null) expect(r.content[0].text).toMatch(/malformed handler reply .*generateMips/);
  });
});

const handlerSource = new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_TextureImport.c", import.meta.url);
const withoutStringsOrComments = (source: string) => source.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, "");

function preflightWrites(src: string) {
  const checks = [
    /Expected parallel platforms and ancestors\./,
    /for \(int i = 0; i < configs\.Count\(\); i\+\+\)/,
    /if \(index != -1\)[\s\S]*?Duplicate platform for configuration /,
    /if \(conf\.GetClassName\(\) == "EDDSResourceClass" \|\| index < 0 \|\| seen\.Find\(name\) >= 0\)/,
    /Unsupported or duplicate configuration /,
    /if \(seen\.Find\(req\.platforms\[j\]\) < 0\)[\s\S]*?Missing configuration /,
    /if \(configs\.Count\(\) == 0\)\s*\{\s*resp\.message = "No configurations to set\.";\s*return resp;\s*\}/,
  ];
  const validation = new RegExp(checks.map((check) => check.source).join("[\\s\\S]*?")).exec(src);
  expect(validation, "Complete configuration validation block").not.toBeNull();
  const preflight = withoutStringsOrComments(src.slice(0, validation!.index + validation![0].length));
  return preflight.match(/\b(?:SetAncestor|Set|Save)\s*\(/g) ?? [];
}

const expectNoPreflightWrites = (src: string) => expect(preflightWrites(src)).toEqual([]);

it("D1b rejects Enforce ternaries outside strings and comments", () => {
  const code = withoutStringsOrComments(readFileSync(handlerSource, "utf-8"));
  expect(code).not.toMatch(/\?[\s\S]*?:/);
});

it.each([
  ["conf.SetAncestor(req.ancestors[index]);", "seen.Insert(name);"],
  ['conf.Set("GenerateMips", true);', "seen.Insert(name);"],
  ["meta.Save();", "if (configs.Count() == 0)"],
])(
  "D3 rejects an early mutation before all initial checks: %s", (call, before) => {
    const source = readFileSync(handlerSource, "utf-8");
    expect(source).toContain(before);
    const mutated = source.replace(before, `${call}\n${before}`);
    expect(() => expectNoPreflightWrites(mutated)).toThrow(/\b(?:SetAncestor|Set|Save)\(/);
  },
);

it("D1/D3 pins the handler surface, validation before mutation, and shared extensions", () => {
  const bytes = readFileSync(handlerSource);
  expect(bytes.subarray(0, 3).toString("hex")).not.toBe("efbbbf");
  const src = bytes.toString("utf-8");
  expect(src.match(/req\.action [!=]= "[^"]+"/g)).toEqual(['req.action != "read"', 'req.action != "set"', 'req.action == "set"']);
  expect(src).not.toMatch(/\b(?:FileIO|RegisterResourceFile|RebuildResourceFile)\b/);
  const code = src.replace(/"(?:\\.|[^"\\])*"/g, '""');
  const calls = [...code.matchAll(/\b(?:(\w+)\.)?(\w+)\s*\(/g)].map(([, receiver, call]) => receiver ? `${receiver}.${call}` : call);
  const allowed = [
    "Workbench.GetModule", "manager.GetMetaFile", "meta.GetResourceID", "meta.GetObjectArray", "meta.Save",
    "configs.Count", "configs.Get", "conf.GetName", "conf.GetClassName", "conf.GetAncestor", "conf.Get", "conf.SetAncestor", "conf.Set",
    "ancestor.GetResourceName", "path.Length", "path.ToLower", "path.Substring", "path.EndsWith", "drives.IndexOf",
    "platforms.Count", "ancestors.Count", "seen.Find", "seen.Insert", "indexes.Insert", "configurations.Insert", "RegV", "GetResponse", "GetRequest", "IsImagePath", "if", "for",
    "EMCP_WB_TextureImportRequest", "EMCP_WB_TextureImportRequest.Cast", "EMCP_WB_TextureImportResponse", "EMCP_WB_TextureConfiguration",
  ];
  expect(calls.filter((c) => !allowed.includes(c))).toEqual([]);
  for (const method of ["Get", "Set"]) {
    const literals = [...src.matchAll(new RegExp(`conf\\.${method}\\("([^"]+)"`, "g"))].map((m) => m[1]);
    expect(literals).toEqual(["GenerateMips", "ColorSpace"]);
    expect(calls.filter((call) => call === `conf.${method}`)).toHaveLength(literals.length);
  }
  expect(src.match(/meta\.Save\(\)/g)).toHaveLength(1);
  expectNoPreflightWrites(src);
  expect(src).toMatch(/conf\.SetAncestor[\s\S]*?meta\.Save\(\)/);
  const extensions = [...src.matchAll(/path\.EndsWith\("(\.[a-z]+)"\)/g)].map((m) => m[1]);
  const wrapper = readFileSync(new URL("../../src/tools/wb-resources.ts", import.meta.url), "utf-8");
  const list = /const imageExtensions = (\[[^\r\n]+\]);/.exec(wrapper)?.[1];
  expect(list && JSON.parse(list)).toEqual(extensions);
  expect(extensions).toEqual([".png", ".tga", ".tif", ".tiff", ".dds"]);
  for (const ext of extensions) expect(metaPathFor(`X${ext}`)).toBe("X.edds.meta");
  expect(metaPathFor("X.jpg")).toBe("X.jpg.meta");
});
