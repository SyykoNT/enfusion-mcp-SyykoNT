import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { registerGameDuplicate } from "../../src/tools/game-duplicate.js";
import { buildTestPak } from "../pak/test-pak.js";

vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  findPids: (image: string) => (image === "MyWorkbench.exe" ? [42] : []),
}));

function record(path: string, guidHex: string): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(path.length + 1);
  return Buffer.concat([len, Buffer.from(path + "\0", "latin1"), Buffer.from([6, 0, 0, 0, 0, 0]), Buffer.from(guidHex, "hex").reverse(), Buffer.alloc(8)]);
}

const root = mkdtempSync(join(tmpdir(), "emcp-gd-"));
const data = join(root, "game", "addons", "data");
mkdirSync(join(data, "Configs"), { recursive: true });
writeFileSync(join(data, "Configs", "Base.conf"), "SCR_Foo {\n}\n");
writeFileSync(join(data, "resourceDatabase.rdb"), Buffer.concat([Buffer.from("FORM\0\0\0\0RDBC"), record("Configs/Base.conf", "E6FC4537B53EA00B")]));
mkdirSync(join(data, "Prefabs"), { recursive: true });
writeFileSync(join(data, "Prefabs", "Base.et"), 'GenericEntity {\n ID "1111111111111111"\n components {\n  RigidBody "{AAAAAAAAAAAAAAAA}" {\n   Mass 10\n   LinearDamping 0.4\n  }\n }\n}\n');
writeFileSync(join(data, "Prefabs", "Child.et"), 'GenericEntity : "{BBBBBBBBBBBBBBBB}Prefabs/Base.et" {\n ID "2222222222222222"\n components {\n  RigidBody "{AAAAAAAAAAAAAAAA}" {\n   Mass 20\n  }\n }\n}\n');
writeFileSync(join(data, "Prefabs", "Kid.et"), 'GenericEntity : "{BBBBBBBBBBBBBBBB}Prefabs/Base.et" {\n ID "3333333333333333"\n}\n');
mkdirSync(join(root, "projects", "Balance", "Prefabs"), { recursive: true });
writeFileSync(join(root, "projects", "Balance", "Prefabs", "Kid.et"), 'GenericEntity {\n ID "4444444444444444"\n}\n');
const et = (name: string, text: string) => writeFileSync(join(data, "Prefabs", name), text);
et("Mid.et", '  GenericEntity : "{BBBBBBBBBBBBBBBB}Prefabs/Missing.et" {\n ID "7777777777777777"\n}\n');
et("OnMid.et", 'GenericEntity : "{CCCCCCCCCCCCCCCC}Prefabs/Mid.et" {\n ID "8888888888888888"\n}\n');
et("Squad.et", 'GenericEntity {\n ID "9999999999999999"\n {\n  GenericEntity {\n   ID "A1A1A1A1A1A1A1A1"\n  }\n }\n}\n');
et("BigSquad.et", 'GenericEntity : "{CCCCCCCCCCCCCCCC}Prefabs/Squad.et" {\n ID "A2A2A2A2A2A2A2A2"\n {\n  GenericEntity {\n   ID "A3A3A3A3A3A3A3A3"\n  }\n  GenericEntity {\n   ID "A4A4A4A4A4A4A4A4"\n  }\n }\n}\n');
et("Holder.et", 'GenericEntity {\n m_A 1\n {\n  GenericEntity {\n   ID "5A5A5A5A5A5A5A5A"\n  }\n }\n}\n');
et("OnHolder.et", 'GenericEntity : "{CCCCCCCCCCCCCCCC}Prefabs/Holder.et" {\n m_B 1\n m_C 1\n ID "6B6B6B6B6B6B6B6B"\n}\n');
et("Snd.et", 'GenericEntity {\n components {\n  SoundComponent "{DDDDDDDDDDDDDDDD}" {\n   Filenames {\n    "a.acp"\n   }\n  }\n }\n}\n');
et("SndMid.et", 'GenericEntity : "{CCCCCCCCCCCCCCCC}Prefabs/Snd.et" {\n components {\n  SoundComponent "{DDDDDDDDDDDDDDDD}" {\n   Filenames + {\n    "b.acp"\n   }\n  }\n }\n}\n');
et("SndKid.et", 'GenericEntity : "{CCCCCCCCCCCCCCCC}Prefabs/SndMid.et" {\n components {\n }\n}\n');
et("Commented.et", 'GenericEntity {\n /* } } */\n m_Filter Prefabs/*.et\n m_Text "a\\\\"b"\n "ID" "6E6E6E6E6E6E6E6E"\n {\n  /* child */\n  GenericEntity {\n   ID "5E5E5E5E5E5E5E5E"\n  }\n }\n}\n');
et("Lone.et", 'GenericEntity {\n m_A 1\n {\n  GenericEntity {\n   ID "5C5C5C5C5C5C5C5C"\n  }\n }\n ID "6D6D6D6D6D6D6D6D"\n}\n');
writeFileSync(join(data, "data.pak"), buildTestPak([
  { path: "Prefabs/Twin.et", content: "GenericEntity {\n}\n", compress: false },
  { path: "Prefabs/twin.et", content: "GenericEntity {\n m_A 1\n}\n", compress: false },
  { path: "Prefabs/PakKid.et", content: 'GenericEntity : "{BBBBBBBBBBBBBBBB}Prefabs/Missing.et" {\n ID "7878787878787878"\n}\n', compress: false },
]));
const addon = join(root, "MyAddon");
mkdirSync(addon);
writeFileSync(join(addon, "addon.gproj"), "GameProject {\n ID \"MyAddon\"\n}\n");
const config = { projectPath: join(root, "projects"), gamePath: join(root, "game"), workbenchPath: join(root, "tools") } as Config;

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
let dup!: Handler;
registerGameDuplicate({ registerTool: (_n: string, _d: unknown, h: Handler) => { dup = h; } } as unknown as McpServer, config, {} as WorkbenchClient);

describe("game_duplicate", () => {
  it("refuses a destination at a base-game path", async () => {
    const r = await dup({ sourcePath: "Configs/Base.conf", destPath: "configs/base.conf", projectPath: addon, register: false });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/base-game path[\s\S]*config_override/);
    expect(existsSync(join(addon, "configs"))).toBe(false);
  });

  it.each<[string, string[] | undefined, number]>([
    ["named in the lanes file", ["D:\\WB2\\MyWorkbench.exe"], 1],
    ["not named", undefined, 0],
  ])("registers the copy when the running renamed Workbench is %s", async (_name, workbenchLaneExes, calls) => {
    const call = vi.fn(async (_s: string, a: { path: string }) => { writeFileSync(`${a.path}.meta`, "MetaFileClass {\n}\n"); return { status: "ok" }; });
    let h!: Handler;
    registerGameDuplicate({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, { ...config, workbenchLaneExes }, { call } as unknown as WorkbenchClient);
    const r = await h({ sourcePath: "Configs/Base.conf", destPath: `Configs/Reg${calls}.conf`, projectPath: addon, register: true });
    expect(r.isError).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(calls);
    expect(r.content[0].text.includes("Registered with Workbench")).toBe(calls === 1);
  });

  it("reports a registration that left no .meta as failed and keeps the copy", async () => {
    const call = vi.fn(async () => ({ status: "ok", message: "RegisterResourceFile returned false" }));
    let h!: Handler;
    registerGameDuplicate({ registerTool: (_n: string, _d: unknown, f: Handler) => { h = f; } } as unknown as McpServer, { ...config, workbenchLaneExes: ["D:\\WB2\\MyWorkbench.exe"] }, { call } as unknown as WorkbenchClient);
    const r = await h({ sourcePath: "Configs/Base.conf", destPath: "Configs/Unreg.conf", projectPath: addon, register: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).not.toMatch(/Registered with Workbench/);
    expect(r.content[0].text).toMatch(/registration failed[\s\S]*RegisterResourceFile returned false/);
    expect(existsSync(join(addon, "Configs", "Unreg.conf"))).toBe(true);
    expect(existsSync(join(addon, "Configs", "Unreg.conf.meta"))).toBe(false);
  });

  it("keeps inherited properties of a partly overridden component when flattening", async () => {
    const r = await dup({ sourcePath: "Prefabs/Child.et", destPath: "Prefabs/Flat.et", projectPath: addon, flatten: true, register: false });
    expect(r.isError).toBeUndefined();
    const out = readFileSync(join(addon, "Prefabs", "Flat.et"), "utf-8");
    expect(out).toMatch(/Mass 20/);
    expect(out).toMatch(/LinearDamping 0\.4/);
    expect(out).not.toMatch(/Mass 10/);
    expect(out).not.toMatch(/Base\.et/);
  });

  it("flattens the ancestry of the copied base-game file, not of an addon's file at that path", async () => {
    const r = await dup({ sourcePath: "Prefabs/Kid.et", destPath: "Prefabs/FlatKid.et", projectPath: addon, flatten: true, register: false });
    expect(r.isError).toBeUndefined();
    const out = readFileSync(join(addon, "Prefabs", "FlatKid.et"), "utf-8");
    expect(out).toMatch(/LinearDamping 0\.4/);
    expect(out).not.toMatch(/Base\.et/);
  });

  it("refuses a packed source whose path differs from another only in case", async () => {
    const r = await dup({ sourcePath: "Prefabs/Twin.et", destPath: "Prefabs/MyTwin.et", projectPath: addon, register: false });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/differ only in case/);
    expect(existsSync(join(addon, "Prefabs", "MyTwin.et"))).toBe(false);
  });

  it("refuses to flatten when an ancestor's parent cannot be read", async () => {
    for (const sourcePath of ["Prefabs/OnMid.et", "Prefabs/PakKid.ET"]) {
      const r = await dup({ sourcePath, destPath: "Prefabs/FlatMid.et", projectPath: addon, flatten: true, register: false });
      expect(r.isError, sourcePath).toBe(true);
      expect(r.content[0].text, sourcePath).toMatch(/^Refused flatten/);
      expect(existsSync(join(addon, "Prefabs", "FlatMid.et"))).toBe(false);
    }
  });

  it("keeps every child entity when flattening", async () => {
    const r = await dup({ sourcePath: "Prefabs/BigSquad.et", destPath: "Prefabs/FlatSquad.et", projectPath: addon, flatten: true, register: false });
    expect(r.isError).toBeUndefined();
    const out = readFileSync(join(addon, "Prefabs", "FlatSquad.et"), "utf-8");
    for (const id of ["A1A1A1A1A1A1A1A1", "A3A3A3A3A3A3A3A3", "A4A4A4A4A4A4A4A4"]) expect(out).toContain(id);
  });

  it("gives the flattened root a new ID and keeps child entity IDs", async () => {
    const r = await dup({ sourcePath: "Prefabs/OnHolder.et", destPath: "Prefabs/FlatHolder.et", projectPath: addon, flatten: true, register: false });
    expect(r.isError).toBeUndefined();
    const out = readFileSync(join(addon, "Prefabs", "FlatHolder.et"), "utf-8");
    expect(out).toContain("5A5A5A5A5A5A5A5A");
    expect(out).not.toContain("6B6B6B6B6B6B6B6B");
  });

  it.each([false, true])("replaces the root ID, not a child entity's, of a one-level prefab (flatten %s)", async (flatten) => {
    const r = await dup({ sourcePath: "Prefabs/Lone.et", destPath: `Prefabs/Lone${flatten}.et`, projectPath: addon, flatten, register: false });
    expect(r.isError).toBeUndefined();
    const out = readFileSync(join(addon, "Prefabs", `Lone${flatten}.et`), "utf-8");
    expect(out).toContain("5C5C5C5C5C5C5C5C");
    expect(out).not.toContain("6D6D6D6D6D6D6D6D");
  });

  it("replaces the root ID past a comment with braces and in a quoted key", async () => {
    const r = await dup({ sourcePath: "Prefabs/Commented.et", destPath: "Prefabs/MyCommented.et", projectPath: addon, register: false });
    expect(r.isError).toBeUndefined();
    const out = readFileSync(join(addon, "Prefabs", "MyCommented.et"), "utf-8");
    expect(out).toContain("5E5E5E5E5E5E5E5E");
    expect(out).not.toContain("6E6E6E6E6E6E6E6E");
  });

  it("does not copy inherited list entries into a component it adds without flattening", async () => {
    const r = await dup({ sourcePath: "Prefabs/SndKid.et", destPath: "Prefabs/MySnd.et", projectPath: addon, register: false });
    expect(r.isError).toBeUndefined();
    expect(readFileSync(join(addon, "Prefabs", "MySnd.et"), "utf-8")).not.toContain("a.acp");
  });

  it("names the .meta from the resolved path, not the raw destPath", async () => {
    const r = await dup({ sourcePath: "Configs/Base.conf", destPath: "./Configs\\Mine.conf", projectPath: addon, register: false });
    expect(r.isError).toBeUndefined();
    expect(readFileSync(join(addon, "Configs", "Mine.conf.meta"), "utf-8")).toMatch(/Name "\{[0-9A-F]{16}\}Configs\/Mine\.conf"/);
    expect(r.content[0].text).toMatch(/Reference it as: `\{[0-9A-F]{16}\}Configs\/Mine\.conf`/);
  });
});
