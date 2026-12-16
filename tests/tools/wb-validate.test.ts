import { describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WorkbenchClient } from "../../src/workbench/client.js";
import { registerWbValidate } from "../../src/tools/wb-validate.js";

type Reply = { isError?: boolean; content: { text: string }[] };

function setup(meta: boolean) {
  const root = mkdtempSync(join(tmpdir(), "emcp-wbv-"));
  const own = join(root, "Mine");
  const dep = join(root, "deps", "Dep");
  mkdirSync(join(own, "Textures"), { recursive: true });
  mkdirSync(join(dep, "Textures"), { recursive: true });
  writeFileSync(join(own, "addon.gproj"), 'GameProject {\n GUID "1111111111111111"\n Dependencies {\n  "58D0FB3206B6F859" "2222222222222222"\n  // "3333333333333333"\n }\n}\n');
  writeFileSync(join(dep, "addon.gproj"), 'GameProject {\n GUID "2222222222222222"\n}\n');
  writeFileSync(join(dep, "Textures", "T.edds"), "x");
  if (meta) writeFileSync(join(dep, "Textures", "T.edds.meta"), 'MetaFileClass {\n Name "{0123456789ABCDEF}Textures/T.edds"\n Configurations {\n  PNGResourceClass PC {\n  }\n }\n}\n');
  const client = new WorkbenchClient("127.0.0.1", 5775);
  client.defaultAddonsDir = () => join(root, "default");
  client.portOwnerInfo = async () => ({ pid: 1, created: 1, gproj: join(own, "addon.gproj"), addonsDir: join(root, "deps"), owned: true });
  const call = vi.spyOn(client, "call").mockResolvedValue({ reports: [], severity: [] });
  let tool!: (a: Record<string, unknown>) => Promise<Reply>;
  registerWbValidate({ registerTool: (_n: string, _d: unknown, h: typeof tool) => { tool = h; } } as unknown as McpServer, client);
  return { root, client, call, run: (path: string) => tool({ action: "texture", path }) };
}

describe("wb_validate and the meta file", () => {
  it("refuses a resource with no .meta file in the loaded addons, and sends nothing", async () => {
    const t = setup(false);
    const r = await t.run("UI/Imagesets/Editor/editor_icons_map.edds");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^Refused: no \.meta file/);
    expect((await t.run("Textures/T.edds")).isError).toBe(true);
    expect(t.call).not.toHaveBeenCalled();
  });

  it("refuses when the meta file found is another resource's (a different GUID) or a folder", async () => {
    const t = setup(true);
    expect((await t.run("{FEDCBA9876543210}Textures/T.edds")).isError).toBe(true);
    mkdirSync(join(t.root, "Mine", "Textures", "D.edds.meta"));
    expect((await t.run("Textures/D.edds")).isError).toBe(true);
    expect(t.call).not.toHaveBeenCalled();
  });

  it("validates a resource whose .meta file is in a loaded addon", async () => {
    const t = setup(true);
    const r = await t.run("{0123456789ABCDEF}Textures/T.edds");
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("passed, no reports");
    expect(t.call).toHaveBeenCalledWith("TextureValidator", { texture_path: join(t.root, "deps", "Dep", "Textures", "T.edds").replace(/\\/g, "/") }, { timeout: 30_000, to: expect.objectContaining({ pid: 1, created: 1 }) });
  });

  it("shows each report with its severity, equal ones once with their count", async () => {
    const t = setup(true);
    t.call.mockResolvedValue({ reports: ["Has some changes in default import config!", "Has some changes in default import config!", "Has invalid suffix!"], severity: [1, 1, 3] });
    const text = (await t.run("{0123456789ABCDEF}Textures/T.edds")).content[0].text;
    expect(text).toContain("3 reports");
    expect(text).toContain("- Has some changes in default import config! (severity 1), 2 times\n- Has invalid suffix! (severity 3)");
    expect(text).not.toContain("passed");
  });

  it("takes the source image of a texture, and refuses another kind of resource", async () => {
    const t = setup(true);
    expect((await t.run("{0123456789ABCDEF}Textures/T.png")).content[0].text).toContain("passed, no reports");
    expect(t.call.mock.calls[0][1]).toEqual({ texture_path: expect.stringMatching(/Textures\/T\.edds$/) });
    expect((await t.run("Prefabs/Car.et")).content[0].text).toContain("is no texture");
    expect(t.call).toHaveBeenCalledTimes(1);
  });

  it("takes an empty reply as passed and an unknown one as an error", async () => {
    const t = setup(true);
    t.call.mockResolvedValue({});
    expect((await t.run("{0123456789ABCDEF}Textures/T.edds")).content[0].text).toContain("passed, no reports");
    for (const reply of [{ reports: "Has invalid suffix!", severity: [3] }, { severity: [3] }, { valid: false }, null]) {
      t.call.mockResolvedValue(reply);
      const r = await t.run("{0123456789ABCDEF}Textures/T.edds");
      expect(r.isError).toBe(true);
      expect(r.content[0].text).not.toContain("passed");
    }
  });

  it("refuses a meta file without an import configuration", async () => {
    const t = setup(true);
    const meta = join(t.root, "deps", "Dep", "Textures", "T.edds.meta");
    for (const body of ["", " Configurations {\n }\n", "/*\n Configurations {\n  PNGResourceClass PC {\n  }\n }\n*/\n"]) {
      writeFileSync(meta, `MetaFileClass {\n Name "{0123456789ABCDEF}Textures/T.edds"\n${body}}\n`);
      expect((await t.run("{0123456789ABCDEF}Textures/T.edds")).content[0].text).toContain("no import configuration");
    }
    expect(t.call).not.toHaveBeenCalled();
  });

  it("refuses when no addon folder of the Workbench can be read, since the file is not known", async () => {
    const t = setup(false);
    t.client.portOwnerInfo = async () => ({ pid: 1, created: 1, owned: true });
    expect((await t.run("Textures/T.edds")).content[0].text).toContain("could not be read");
    expect(t.call).not.toHaveBeenCalled();
  });

  it("does not count an addon that lies in the addons folder but is not a dependency", async () => {
    const t = setup(true);
    writeFileSync(join(t.root, "deps", "Dep", "addon.gproj"), 'GameProject {\n GUID "3333333333333333"\n}\n');
    expect((await t.run("{0123456789ABCDEF}Textures/T.edds")).isError).toBe(true);
    expect(t.call).not.toHaveBeenCalled();
  });

  it.each(["deps", "default"])("does not count a dependency that lies in two folders, the second under %s", async (folder) => {
    const t = setup(true);
    mkdirSync(join(t.root, folder, "Dep2"), { recursive: true });
    writeFileSync(join(t.root, folder, "Dep2", "addon.gproj"), 'GameProject {\n GUID "2222222222222222"\n}\n');
    expect((await t.run("{0123456789ABCDEF}Textures/T.edds")).isError).toBe(true);
    expect(t.call).not.toHaveBeenCalled();
  });

  it("finds a second copy whose project file is not named addon.gproj", async () => {
    const t = setup(true);
    mkdirSync(join(t.root, "default", "Dep2"), { recursive: true });
    writeFileSync(join(t.root, "default", "Dep2", "Dep.gproj"), 'GameProject {\n GUID "2222222222222222"\n}\n');
    expect((await t.run("{0123456789ABCDEF}Textures/T.edds")).isError).toBe(true);
    expect(t.call).not.toHaveBeenCalled();
  });

  it("counts a folder reached twice, by a repeated root or a junction, once", async () => {
    const t = setup(true);
    symlinkSync(join(t.root, "deps"), join(t.root, "default"), "junction");
    const info = await t.client.portOwnerInfo();
    t.client.portOwnerInfo = async () => ({ ...info, addonsDir: `${info.addonsDir},${info.addonsDir}` });
    expect((await t.run("{0123456789ABCDEF}Textures/T.edds")).isError).toBeUndefined();
  });

  it("without a GUID counts only the open project's meta file, and refuses a Workbench whose start time is unread", async () => {
    const t = setup(true);
    const r = await t.run("Textures/T.edds");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("give {GUID}path");
    const owner = await t.client.portOwnerInfo();
    t.client.portOwnerInfo = async () => ({ ...owner, created: undefined });
    expect((await t.run("{0123456789ABCDEF}Textures/T.edds")).content[0].text).toContain("start time");
    expect(t.call).not.toHaveBeenCalled();
  });

  it("refuses a path that leaves the addon folder, and a GUID the meta file only mentions", async () => {
    const t = setup(true);
    writeFileSync(join(t.root, "Out.edds.meta"), "x");
    expect((await t.run("../Out.edds")).isError).toBe(true);
    writeFileSync(join(t.root, "Mine", "Textures", "M.edds.meta"), 'MetaFileClass {\n // {0123456789ABCDEF}\n Name "{FFFFFFFFFFFFFFFF}Textures/M.edds"\n}\n');
    expect((await t.run("{0123456789ABCDEF}Textures/M.edds")).isError).toBe(true);
    expect(t.call).not.toHaveBeenCalled();
  });
});
