import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerWbEntityTools } from "../../src/tools/wb-entities.js";
import { registerWbPrefabs } from "../../src/tools/wb-prefabs.js";
import { registerWbReadProps } from "../../src/tools/wb-read-props.js";
import { ARRAY_ACTIONS, propertyPathError } from "../../src/tools/wb-arrays.js";

type Reply = { content: { text: string }[]; isError?: boolean };
type Handler = (a: Record<string, unknown>) => Promise<Reply>;

const root = mkdtempSync(join(tmpdir(), "emcp-paths-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const addon = join(root, "projects", "TestAddon");
mkdirSync(join(addon, "Prefabs"), { recursive: true });
writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n ID "TestAddon"\n GUID "1111222233334444"\n}\n');
writeFileSync(join(addon, "Prefabs", "A.et"), 'GenericEntity {\n components {\n  Comp "{1111222233334444}" {\n  }\n }\n}');
writeFileSync(join(addon, "Prefabs", "A.et.meta"), 'MetaFileClass {\n Name "{0A1B2C3D4E5F6071}Prefabs/A.et"\n}\n');
const config = { projectPath: join(root, "projects"), gamePath: join(root, "game"), workbenchPath: join(root, "tools"), workshopPath: join(root, "workshop"), protectedAddons: [] as string[] } as Config;

function tools() {
  const call = vi.fn(async (_f: string, _p: Record<string, unknown>) => ({ status: "ok", message: "", varCount: 0, items: [] }));
  const probeMode = vi.fn(async () => "edit");
  const client = { state: { connected: true, mode: "edit" }, endpoint: "127.0.0.1:1", probeMode, watchNote: async () => "", call };
  const registered: Record<string, Handler> = {};
  const server = { registerTool: (n: string, _d: unknown, h: Handler) => (registered[n] = h) } as unknown as McpServer;
  registerWbEntityTools(server, client as never);
  registerWbPrefabs(server, client as never, config);
  registerWbReadProps(server, client as never);
  return { call, probeMode, run: (tool: string, a: Record<string, unknown>) => registered[tool](a) };
}

const BAD: [string, string][] = [
  ["a[]", "a[]"], ["a[x]", "a[x]"], ["a[-1]", "a[-1]"], ["a[01]", "a[01]"], ["a[99999999999]", "a[99999999999]"], ["a[1000001]", "a[1000001]"],
  ["a[1]x", "a[1]x"], ["a[", "a["], ["[1]", "[1]"], ["a..b", ""], ["a[0].b[]", "b[]"],
];
const GOOD = ["a[0]", "a[12].b", "Comp.m_aO[1].m_aNames", "a[1000000]"];

const ENTITY = ["setProperty", "clearProperty", "setObjectClass", "getProperty", "listProperties", ...ARRAY_ACTIONS];
const entityArgs = (action: string, propertyPath: string) => ({
  name: "E", action, propertyPath, propertyKey: "m_a", memberIndex: -1,
  value: action === "setArray" ? "[]" : "v",
});
const prefabArgs = (action: string, propertyPath: string) => ({
  action, propertyPath, modName: "TestAddon", prefabPath: "Prefabs/A.et", componentClass: "Comp", propertyKey: "m_a", memberIndex: -1,
  value: action === "setArray" ? "[]" : "v",
});

async function refused(tool: string, args: Record<string, unknown>, segment: string) {
  const t = tools();
  const r = await t.run(tool, args);
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain(`Bad segment "${segment}"`);
  expect(t.call).not.toHaveBeenCalled();
  expect(t.probeMode).not.toHaveBeenCalled();
}

describe("propertyPathError", () => {
  it("accepts the root, names and indexes up to the cap", () => {
    for (const path of ["", ...GOOD]) expect(propertyPathError(path)).toBeUndefined();
    expect(propertyPathError("@Comp/m_aO[1]/m_aNames", "path", "/")).toBeUndefined();
  });

  it.each(BAD)("names the bad segment of %s", (path, segment) => {
    expect(propertyPathError(path)).toContain(`Bad segment "${segment}"`);
  });

  it.each(["@/a", "@Comp[0]", "a/@"])("refuses the read path %s", (path) => {
    expect(propertyPathError(path, "path", "/")).toContain("Bad segment");
  });
});

describe("wb_entity_modify property paths", () => {
  describe.each(ENTITY)("%s", (action) => {
    it.each(BAD)("refuses %s and sends nothing", async (path, segment) => {
      await refused("wb_entity_modify", entityArgs(action, path), segment);
    });

    it.each(GOOD)("sends %s unchanged", async (path) => {
      const t = tools();
      await t.run("wb_entity_modify", entityArgs(action, path));
      expect(t.call.mock.calls[0]?.[1]).toMatchObject({ action, propertyPath: path });
    });
  });

  it.each(["a[]", "a[x]", "[1]"])("setObjectClass refuses the propertyKey %s, which the handler parses too", async (key) => {
    await refused("wb_entity_modify", { ...entityArgs("setObjectClass", "Comp"), propertyKey: key }, key);
    await refused("wb_entity_modify", { ...entityArgs("setObjectClass", ""), propertyKey: key }, key);
  });
});

describe("wb_prefabs array property paths", () => {
  describe.each(ARRAY_ACTIONS)("%s", (action) => {
    it.each(BAD)("refuses %s and sends nothing", async (path, segment) => {
      await refused("wb_prefabs", prefabArgs(action, path), segment);
    });
  });

  it.each(GOOD)("listArrayItems sends %s unchanged", async (path) => {
    const t = tools();
    await t.run("wb_prefabs", prefabArgs("listArrayItems", path));
    expect(t.call.mock.calls[0]?.[1]).toMatchObject({ action: "listArrayItems", propertyPath: path });
  });
});

describe("wb_read_props paths", () => {
  it.each([...BAD.map(([p]) => [p, p]), ["a[0]/b[]", "b[]"], ["@Comp/a[]", "a[]"]])("refuses %s and sends nothing", async (path, segment) => {
    await refused("wb_read_props", { resource: "P.et", path }, segment);
  });

  it.each(["a[0]", "a[12]/b", "Comp/m_aO[1]/m_aNames", "/a", "a/", "a//b", "@Comp/m_aO[1]/m_aNames", "a[1000000]"])("sends %s unchanged", async (path) => {
    const t = tools();
    await t.run("wb_read_props", { resource: "P.et", path });
    expect(t.call).toHaveBeenCalledWith("EMCP_WB_ReadProps", { resource: "P.et", path });
  });
});

describe("handler guards", () => {
  const read = (name: string) => readFileSync(new URL(`../../mod/Scripts/WorkbenchGame/EnfusionMCP/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const body = (text: string, signature: string) => {
    const from = text.indexOf(signature);
    expect(from).toBeGreaterThan(-1);
    return text.slice(from, text.indexOf("\n\t}\n", from));
  };

  it("BuildPathEntries and ParseSegment convert no text themselves and go through ParsePath", () => {
    for (const fn of [body(read("EMCP_WB_ModifyEntity.c"), "BuildPathEntries(string propertyPath, out string err)"), body(read("EMCP_WB_ReadProps.c"), "static bool ParseSegment(")]) {
      expect(fn).toContain("if (!EMCP_WB_ArrayEdit.ParsePath(");
      expect(fn).not.toMatch(/To(Int|Float)\(\)/);
    }
  });

  it("ParsePath converts an index only after proving it is digits", () => {
    const fn = body(read("EMCP_WB_ArrayEdit.c"), "static bool ParsePath(");
    expect(fn).toContain("if (open > 0 && IsDigits(digits, 0))");
    expect(body(read("EMCP_WB_ArrayEdit.c"), "static bool IsDigits(")).toContain("if (from >= s.Length())\n\t\t\treturn false;");
  });

  it("every caller stops on a bad path before the edit", () => {
    const modify = read("EMCP_WB_ModifyEntity.c");
    expect(modify.match(/BuildPathEntries\([\w.]+, pathErr\);\n\t+if \(pathErr != ""\)\n\t+\{\n\t+resp\.status = "error";\n\t+resp\.message = pathErr;\n\t+return resp;/g)).toHaveLength(3);
    expect(read("EMCP_WB_ReadProps.c")).toContain("if (!ParseSegment(segment, name, index))");
  });
});
