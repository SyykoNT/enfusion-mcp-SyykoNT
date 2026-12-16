import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { myGamesDir } from "../../src/utils/game-paths.js";
import { registerWbResources } from "../../src/tools/wb-resources.js";

const failOn = vi.hoisted(() => ({ suffix: "", writable: "" }));
vi.mock("../../src/utils/safe-path.js", async (orig) => {
  const sp = await orig<typeof import("../../src/utils/safe-path.js")>();
  return {
    ...sp,
    assertWritable: ((...a: Parameters<typeof sp.assertWritable>) => {
      if (failOn.writable) throw new Error(failOn.writable);
      return sp.assertWritable(...a);
    }) as typeof sp.assertWritable,
  };
});
vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: ((p: string, ...rest: unknown[]) => {
      if (failOn.suffix && String(p).endsWith(failOn.suffix)) throw new Error("disk full");
      return (fs.writeFileSync as (...a: unknown[]) => void)(p, ...rest);
    }) as typeof fs.writeFileSync,
  };
});

const root = mkdtempSync(join(tmpdir(), "emcp-cw-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
process.env.USERPROFILE = process.env.HOME = join(root, "home");

const addon = (dir: string, guid: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n GUID "${guid}"\n}\n`);
  return dir;
};
const projects = join(root, "projects");
const mine = addon(join(projects, "MyAddon"), "1111222233334444");
const guarded = addon(join(projects, "Guarded"), "7C7C7C7C7C7C7C7C");
const workshop = addon(join(myGamesDir(), "ArmaReforgerWorkbench", "addons", "SomeMod"), "9999AAAABBBBCCCC");
const installed = addon(join(root, "game", "addons", "Base"), "AAAABBBBCCCCDDDD");
const tools = addon(join(root, "tools", "addons", "Tool"), "BBBBCCCCDDDDEEEE");

const config = {
  projectPath: projects,
  gamePath: join(root, "game"),
  workbenchPath: join(root, "tools"),
  protectedAddons: ["7C7C7C7C7C7C7C7C"],
} as Config;

type Reply = { content: { text: string }[]; isError?: boolean };
const GUID = "{0123456789ABCDEF}";
const PARENT = "{AAAAAAAAAAAAAAAA}worlds/Parent/Parent.ent";
const SHAPE = `SubScene {\n Parent "${PARENT}"\n}\nLayer default {\n Index 0\n}`;

interface Opts {
  mode?: string;
  answer?: () => Record<string, unknown>;
  meta?: boolean;
}

function setup(o: Opts = {}) {
  const call = vi.fn(async (_api: string, p: Record<string, unknown>) => {
    const answer = o.answer ? o.answer() : { status: "ok", message: "Resource registered" };
    if (p.action === "register" && o.meta !== false && !o.answer) writeFileSync(`${String(p.path)}.meta`, `MetaFileClass {\r\n Name "${GUID}Worlds/W.ent"\r\n}\r\n`);
    return answer;
  });
  const mode = o.mode ?? "no_world";
  const client = { state: { connected: true, mode }, probeMode: vi.fn(async () => mode), watchNote: vi.fn(async () => ""), call };
  let h!: (a: Record<string, unknown>) => Promise<Reply>;
  let description = "";
  registerWbResources({ registerTool: (_n: string, d: { description: string }, f: typeof h) => { h = f; description = d.description; } } as unknown as McpServer, client as never, config);
  const run = (args: Record<string, unknown>) => h({ action: "createWorld", path: "Worlds/W.ent", parent: PARENT, projectPath: mine, ...args });
  return { run, call, description, client };
}

const listing = () => readdirSync(root, { recursive: true }).map(String).sort();
const files = (dir: string) => readdirSync(dir, { recursive: true }).map((f) => String(f).split("\\").join("/")).filter((f) => f !== "addon.gproj").sort();
const clean = () => rmSync(join(mine, "Worlds"), { recursive: true, force: true });
beforeEach(() => {
  clean();
  failOn.suffix = "";
  failOn.writable = "";
});

describe("wb_resources createWorld writes the world", () => {
  it("writes exactly the .ent and an empty default.layer, then the .meta Workbench writes", async () => {
    const t = setup();
    const r = await t.run({});
    expect(r.isError).toBeUndefined();
    expect(files(mine)).toEqual(["Worlds", "Worlds/W.ent", "Worlds/W.ent.meta", "Worlds/W_Layers", "Worlds/W_Layers/default.layer"]);
    const ent = readFileSync(join(mine, "Worlds", "W.ent"));
    expect(ent.toString("utf-8")).toBe(SHAPE);
    expect(ent[0]).not.toBe(0xef);
    expect(readFileSync(join(mine, "Worlds", "W_Layers", "default.layer"), "utf-8")).toBe("");
    expect(existsSync(join(mine, "Worlds", "W_default.layer"))).toBe(false);
  });

  it("modName resolves the addon under the projects folder", async () => {
    const t = setup();
    const r = await t.run({ projectPath: undefined, modName: "MyAddon" });
    expect(r.isError).toBeUndefined();
    expect(existsSync(join(mine, "Worlds", "W.ent"))).toBe(true);
  });

  it("a path in a new subfolder creates the folders", async () => {
    const t = setup();
    const r = await t.run({ path: "Worlds/Sub/Deep/W.ent" });
    expect(r.isError).toBeUndefined();
    expect(files(mine)).toContain("Worlds/Sub/Deep/W_Layers/default.layer");
  });
});

describe("wb_resources createWorld registers it", () => {
  it("sends register once with the absolute .ent path and lists the files, the .meta and the GUID", async () => {
    const t = setup();
    const r = await t.run({});
    const ent = join(mine, "Worlds", "W.ent");
    expect(t.call.mock.calls.filter(([api]) => api === "EMCP_WB_Resources")).toHaveLength(1);
    expect(t.call).toHaveBeenCalledWith("EMCP_WB_Resources", { action: "register", path: ent });
    const text = r.content[0].text;
    expect(text).toContain("**World created and registered: Worlds/W.ent**");
    expect(text).toContain(`- ${ent}\n`);
    expect(text).toContain(`- ${join(mine, "Worlds", "W_Layers", "default.layer")}\n`);
    expect(text).toContain(`- ${ent}.meta (written by Workbench)`);
    expect(text).toContain(`GUID: ${GUID}`);
    expect(text).toContain(`Parent: ${PARENT}`);
    expect(text).toContain("wb_open_resource");
  });
});

describe("wb_resources createWorld when Workbench cannot register", () => {
  const ent = () => join(mine, "Worlds", "W.ent");
  const kept = (r: Reply) => {
    expect(r.isError).toBe(true);
    const text = r.content[0].text;
    expect(text).toContain("**World files written, not registered: Worlds/W.ent**");
    expect(text).toContain(`- ${ent()}\n`);
    expect(text).toContain(`- ${join(mine, "Worlds", "W_Layers", "default.layer")}\n`);
    expect(text).toContain("The world is not registered yet");
    expect(text).toContain(`wb_resources register with path ${ent()}`);
    expect(text).not.toMatch(/World created/);
    expect(text.match(/Workbench:/g)).toHaveLength(1);
    expect(text).not.toContain("**Not registered");
    expect(existsSync(ent())).toBe(true);
    expect(existsSync(`${ent()}.meta`)).toBe(false);
  };

  it("Workbench not running: files kept, an error that says not registered and how to register", async () => {
    const t = setup({ mode: "not_running" });
    kept(await t.run({}));
    expect(t.call).not.toHaveBeenCalled();
  });

  it("a NET API failure: files kept", async () => {
    kept(await setup({ answer: () => { throw new Error("connect ECONNREFUSED"); } }).run({}));
  });

  it("register returns false: files kept", async () => {
    kept(await setup({ answer: () => ({ status: "ok", message: "RegisterResourceFile returned false for: x" }) }).run({}));
  });

  it("ok but no .meta on disk: files kept", async () => {
    kept(await setup({ meta: false }).run({}));
  });
});

describe("wb_resources createWorld refusals write nothing", () => {
  const refused = async (args: Record<string, unknown>, why: RegExp, mode?: string) => {
    const t = setup({ mode });
    const before = listing();
    const r = await t.run(args);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^\*\*World not created\*\*\n\nRefused before anything was written: /);
    expect(r.content[0].text).toMatch(why);
    expect(listing()).toEqual(before);
    expect(t.call).not.toHaveBeenCalled();
  };

  it("no target addon", () => refused({ projectPath: undefined, modName: undefined }, /No target addon/));
  it("an unknown modName", () => refused({ projectPath: undefined, modName: "Nope" }, /No addon "Nope"/));
  it("a folder that is not an addon", () => refused({ projectPath: join(root, "projects") }, /projects folder|no \.gproj/));
  it("a protected addon", () => refused({ projectPath: guarded }, /is protected/));
  it("a Workshop cache addon", () => refused({ projectPath: workshop }, /Refused: .* is inside/));
  it("a game install addon", () => refused({ projectPath: installed }, /Refused: .* is inside/));
  it("a Tools install addon", () => refused({ projectPath: tools }, /Refused: .* is inside/));
  it("a path with ..", () => refused({ path: "../Evil.ent" }, /Path traversal/));
  it("an absolute path", () => refused({ path: join(mine, "Worlds", "W.ent") }, /addon-relative/));
  it("an absolute path outside the addon", () => refused({ path: join(root, "Outside.ent") }, /addon-relative/));
  it("a leading slash", () => refused({ path: "/Worlds/W.ent" }, /addon-relative/));
  it("a path that is not .ent", () => refused({ path: "Worlds/W.et" }, /must end in \.ent/));
  it("a path with no world name", () => refused({ path: "Worlds/.ent" }, /world name|must not end with a dot/));
  it("a reserved device name", () => refused({ path: "Worlds/NUL.ent" }, /reserved device name/));

  it("an assertWritable refusal is reported as refused before writing, not as a failed write", async () => {
    failOn.writable = "Refused: target leads outside the addon. Nothing was written.";
    await refused({}, /Refused: target leads outside the addon/);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["no GUID", "worlds/Parent/Parent.ent"],
    ["short GUID", "{AAAA}worlds/Parent/Parent.ent"],
    ["a prefab", "{AAAAAAAAAAAAAAAA}Prefabs/X.et"],
    ["a quote in the path", "{AAAAAAAAAAAAAAAA}worlds/P\"\n}\nEvil {\n.ent"],
    ["no path after the GUID", "{AAAAAAAAAAAAAAAA}.ent"],
  ])("a bad parent: %s", (_n, parent) => refused({ parent }, /parent must be/));

  it.each([
    ["the .ent", "Worlds/W.ent", "ent"],
    ["the default.layer", "Worlds/W_Layers/default.layer", "layer"],
    ["the .meta", "Worlds/W.ent.meta", "meta"],
    ["a layer beside the .ent", "Worlds/W_default.layer", "beside"],
  ])("an existing target: %s", async (_n, rel, _k) => {
    const file = join(mine, rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "keep");
    const t = setup();
    const before = listing();
    const r = await t.run({});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("already exists");
    expect(r.content[0].text).toContain(file);
    expect(listing()).toEqual(before);
    expect(readFileSync(file, "utf-8")).toBe("keep");
    expect(t.call).not.toHaveBeenCalled();
  });
});

describe("wb_resources createWorld rolls back a partial write", () => {
  it("removes the files and the folders this call made", async () => {
    failOn.suffix = "default.layer";
    const before = listing();
    const t = setup();
    const r = await t.run({});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("disk full");
    expect(listing()).toEqual(before);
    expect(t.call).not.toHaveBeenCalled();
  });

  it("keeps a folder and files that were there before", async () => {
    mkdirSync(join(mine, "Worlds", "W_Layers"), { recursive: true });
    writeFileSync(join(mine, "Worlds", "Other.ent"), "other");
    writeFileSync(join(mine, "Worlds", "W_Layers", "Locked.layer"), "locked");
    failOn.suffix = "default.layer";
    const before = listing();
    const r = await setup().run({});
    expect(r.isError).toBe(true);
    expect(listing()).toEqual(before);
    expect(readFileSync(join(mine, "Worlds", "Other.ent"), "utf-8")).toBe("other");
  });

  it("an empty pre-existing Layers folder stays after the rollback", async () => {
    mkdirSync(join(mine, "Worlds", "W_Layers"), { recursive: true });
    failOn.suffix = "default.layer";
    const before = listing();
    await setup().run({});
    expect(listing()).toEqual(before);
  });

  it("an existing empty Worlds folder stays after the rollback, the new Layers folder and files are gone", async () => {
    mkdirSync(join(mine, "Worlds"), { recursive: true });
    failOn.suffix = "default.layer";
    const before = listing();
    const r = await setup().run({});
    expect(r.isError).toBe(true);
    expect(existsSync(join(mine, "Worlds"))).toBe(true);
    expect(existsSync(join(mine, "Worlds", "W_Layers"))).toBe(false);
    expect(listing()).toEqual(before);
  });

  it("an existing empty nested folder stays after the rollback of Worlds/Sub/X.ent", async () => {
    mkdirSync(join(mine, "Worlds", "Sub"), { recursive: true });
    failOn.suffix = "default.layer";
    const before = listing();
    const r = await setup().run({ path: "Worlds/Sub/X.ent" });
    expect(r.isError).toBe(true);
    expect(existsSync(join(mine, "Worlds", "Sub"))).toBe(true);
    expect(existsSync(join(mine, "Worlds", "Sub", "X_Layers"))).toBe(false);
    expect(listing()).toEqual(before);
  });

  it("new Worlds and Layers folders are both removed, the addon folder and its other files stay", async () => {
    writeFileSync(join(mine, "Keep.txt"), "keep");
    failOn.suffix = "default.layer";
    const before = listing();
    const r = await setup().run({});
    expect(r.isError).toBe(true);
    expect(existsSync(join(mine, "Worlds"))).toBe(false);
    expect(existsSync(mine)).toBe(true);
    expect(readFileSync(join(mine, "Keep.txt"), "utf-8")).toBe("keep");
    expect(listing()).toEqual(before);
    rmSync(join(mine, "Keep.txt"));
  });
});

describe("wb_resources createWorld description", () => {
  it("names the arguments, the layout, the refusals and the parent source", () => {
    const d = setup().description;
    expect(d).toContain("createWorld");
    expect(d).toContain("asset_search or game_read");
    expect(d).toContain("<Name>_Layers/default.layer");
    expect(d).toContain("overwriting nothing");
    expect(d).toContain("not registered yet");
    expect(d).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`));
  });
});
