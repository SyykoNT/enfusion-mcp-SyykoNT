import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { registerWbEntityTools } from "../../src/tools/wb-entities.js";

type Result = { content: { text: string }[]; isError?: boolean };

function create(answer: Record<string, unknown> | Error) {
  const call = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const client = { state: { connected: true, mode: "edit" }, probeMode: vi.fn(async () => "edit"), call };
  const tools: Record<string, (a: Record<string, unknown>) => Promise<Result>> = {};
  registerWbEntityTools({ registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<Result>) => (tools[n] = h) } as unknown as McpServer, client as unknown as WorkbenchClient);
  return { call, run: (a: Record<string, unknown>) => tools.wb_entity_create(a) };
}

describe("wb_entity_create layer", () => {
  it("sends layerPath and prints the layer the handler read back", async () => {
    const t = create({ status: "ok", entityName: "X", layerPath: "MISSION/OBJECTIVES" });
    const r = await t.run({ prefab: "{0123456789ABCDEF}Prefabs/X.et", layerPath: "MISSION/OBJECTIVES" });
    expect(t.call).toHaveBeenCalledWith("EMCP_WB_CreateEntity", expect.objectContaining({ layerPath: "MISSION/OBJECTIVES" }));
    expect(r.content[0].text).toContain("- **Layer:** MISSION/OBJECTIVES\n");
  });

  it("an old handler that reports no layer is not presented as having used the requested one", async () => {
    const r = await create({ status: "ok", entityName: "X" }).run({ prefab: "{0123456789ABCDEF}Prefabs/X.et", layerPath: "MISSION" });
    expect(r.content[0].text).toContain("- **Layer:** MISSION requested, not confirmed");
  });

  it("an unknown layer from the handler is an error result", async () => {
    const r = await create(new Error("Layer not found: NoSuchLayer. Layers: default, PROPS")).run({ prefab: "{0123456789ABCDEF}Prefabs/X.et", layerPath: "NoSuchLayer" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Layer not found: NoSuchLayer");
  });
});

describe("wb_entity_create GUID and ancestor", () => {
  const prefab = "{0123456789ABCDEF}Prefabs/Props/Example_01.et";

  it("a GUID and path that name different resources come back as an error naming both resolutions", async () => {
    const msg = "The prefab GUID and path name different resources. GUID {0123456789ABCDEF} resolves to '{FEDCBA9876543210}Prefabs/Props/Other_01.et'; path 'Prefabs/Props/Example_01.et' resolves to '{1111111111111111}Prefabs/Props/Example_01.et'. Nothing was created.";
    const r = await create(new Error(msg)).run({ prefab });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(msg);
  });

  it("a part that resolves to nothing is reported as an error that says so", async () => {
    const msg = "The prefab GUID and path name different resources. GUID {0123456789ABCDEF} resolves to nothing; path 'Prefabs/Props/Missing_01.et' resolves to nothing. Nothing was created.";
    const r = await create(new Error(msg)).run({ prefab: "{0123456789ABCDEF}Prefabs/Props/Missing_01.et" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("resolves to nothing; path 'Prefabs/Props/Missing_01.et' resolves to nothing");
  });

  it("the reply names the ancestor the handler reports", async () => {
    const t = create({ status: "ok", entityName: "X", ancestor: prefab });
    const r = await t.run({ prefab });
    expect(t.call).toHaveBeenCalledWith("EMCP_WB_CreateEntity", expect.objectContaining({ prefab }));
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain(`- **Ancestor used:** ${prefab}\n`);
  });

  it("an old handler that reports no ancestor gets no ancestor line", async () => {
    const r = await create({ status: "ok", entityName: "X" }).run({ prefab });
    expect(r.content[0].text).not.toContain("Ancestor");
  });

  it("an ancestor with another GUID is an error and the reply is not a success", async () => {
    const msg = "The new entity's ancestor is '{FEDCBA9876543210}Prefabs/Props/Example_01.et', which carries a different GUID than the requested {0123456789ABCDEF}. The entity was removed.";
    const r = await create(new Error(msg)).run({ prefab });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(msg);
    expect(r.content[0].text).not.toContain("Entity Created");
  });
});

function tool(name: string, answer: Record<string, unknown> | Error) {
  const call = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const client = { state: { connected: true, mode: "edit" }, probeMode: vi.fn(async () => "edit"), call };
  const tools: Record<string, (a: Record<string, unknown>) => Promise<Result>> = {};
  registerWbEntityTools({ registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<Result>) => (tools[n] = h) } as unknown as McpServer, client as unknown as WorkbenchClient);
  return { call, run: (a: Record<string, unknown>) => tools[name](a) };
}

describe("wb_entity_modify enum and listProperties", () => {
  it("an unknown enum name comes back as an error with the valid list", async () => {
    const msg = "'ZzzBogus' is not a value of enum property 'ResponseIndex'. Valid: Debris, Character. Nothing was changed.";
    const r = await tool("wb_entity_modify", new Error(msg)).run({ name: "E", action: "setProperty", propertyPath: "RigidBody", propertyKey: "ResponseIndex", value: "ZzzBogus" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(msg);
  });

  it("a text property with a value list: a value outside it comes back as an error with the list", async () => {
    const msg = "'ZzzBogus' is not a value of text property 'Mode'. Valid: Alpha, Beta. Nothing was changed.";
    const r = await tool("wb_entity_modify", new Error(msg)).run({ name: "E", action: "setProperty", propertyPath: "Comp", propertyKey: "Mode", value: "ZzzBogus" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(msg);
  });

  it("a text property with no value list: the reply carries the handler's not-list-checked note", async () => {
    const note = "Stored as text without a list check: the engine gave no value list for 'Label'.";
    const t = tool("wb_entity_modify", { status: "ok", message: `Property 'Label' set to 'Any'. ${note}` });
    const r = await t.run({ name: "E", action: "setProperty", propertyPath: "Comp", propertyKey: "Label", value: "Any" });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain(`- **Note:** Property 'Label' set to 'Any'. ${note}`);
  });

  it("an integer enum set keeps the plain handler note with no list-check text", async () => {
    const r = await tool("wb_entity_modify", { status: "ok", message: "Property 'ResponseIndex' set to 'Debris'" }).run({ name: "E", action: "setProperty", propertyPath: "RigidBody", propertyKey: "ResponseIndex", value: "Debris" });
    expect(r.content[0].text).toContain("- **Note:** Property 'ResponseIndex' set to 'Debris'");
    expect(r.content[0].text).not.toContain("list check");
  });

  it("listProperties prints each property once, without the empty rows 1.9 packs, with the value the handler read", async () => {
    const t = tool("wb_entity_modify", { status: "ok", properties: [{}, { name: "Mass", value: "77" }, {}, { name: "LODFactors", value: "(not read: SCALAR_ARRAY)" }] });
    const text = (await t.run({ name: "E", action: "listProperties", propertyPath: "RigidBody" })).content[0].text;
    expect(text).toContain("**Properties of RigidBody** (2)");
    expect(text).toContain(["| Mass | 77 |", "| LODFactors | (not read: SCALAR_ARRAY) |"].join("\n"));
    expect(text).not.toContain("(unnamed)");
  });
});

describe("wb_entity_inspect components and list rows", () => {
  it("1.9 payload (empty object before each row) and 1.8 payload give the same component count", async () => {
    const rows = [{ className: "RigidBody", index: 0 }, { className: "Hierarchy", index: 1 }];
    const v19 = (await tool("wb_entity_inspect", { status: "ok", name: "E", components: rows.flatMap((r) => [{}, r]) }).run({ name: "E" })).content[0].text;
    const v18 = (await tool("wb_entity_inspect", { status: "ok", name: "E", components: rows }).run({ name: "E" })).content[0].text;
    expect(v19).toContain("### Components (2)\n0. RigidBody\n1. Hierarchy");
    expect(v19).not.toContain("Unknown");
    expect(v18).toContain("### Components (2)\n0. RigidBody\n1. Hierarchy");
  });

  it("wb_entity_list drops the empty rows, counts and numbers the real ones, and keeps an unnamed entity that has a class", async () => {
    const ents = [{ name: "A", className: "GenericEntity", position: "1 2 3", index: 0 }, { name: "", className: "Tree", position: "4 5 6", index: 1 }];
    const v19 = (await tool("wb_entity_list", { status: "ok", totalCount: 2, offset: 0, entities: ents.flatMap((e) => [{}, e]) }).run({ offset: 0, limit: 50 })).content[0].text;
    const v18 = (await tool("wb_entity_list", { status: "ok", totalCount: 2, offset: 0, entities: ents }).run({ offset: 0, limit: 50 })).content[0].text;
    expect(v19).toContain("(showing 2 of 2, offset 0)");
    expect(v19).toContain("- index 0: **A** at 1 2 3\n- index 1: **(unnamed)** at 4 5 6");
    expect(v19).not.toContain("index 2");
    expect(v18).toBe(v19);
  });

  it("wb_entity_list prints the editor index the handler reports, which wb_entity_inspect takes, also on a filtered later page", async () => {
    const ents = [{ name: "Bravo", className: "GenericEntity", position: "1 2 3", index: 4 }, { name: "Delta", className: "GenericEntity", position: "4 5 6", index: 9 }];
    const text = (await tool("wb_entity_list", { status: "ok", totalCount: 5, offset: 2, entities: ents }).run({ offset: 2, limit: 2, nameFilter: "a" })).content[0].text;
    expect(text).toContain("- index 4: **Bravo** at 1 2 3\n- index 9: **Delta** at 4 5 6");
  });

  it("the list handler reports the editor index of each row", () => {
    const source = readFileSync(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_ListEntities.c", import.meta.url), "utf8");
    expect(source).toContain('StoreInteger("index", m_aIndices[i]);');
    expect(source).toContain("resp.m_aIndices.Insert(i);");
  });

  it("wb_entity_list shows the handler's totalCount and the pagination line when the list was capped", async () => {
    const ents = [{ name: "A", className: "GenericEntity", position: "1 2 3" }, { name: "B", className: "GenericEntity", position: "4 5 6" }];
    const text = (await tool("wb_entity_list", { status: "ok", totalCount: 10, offset: 0, entities: ents }).run({ offset: 0, limit: 2 })).content[0].text;
    expect(text).toContain("(showing 2 of 10, offset 0)");
    expect(text).toContain("*8 more entities not shown. Use offset/limit to paginate.*");
  });
});

describe("wb_entity_select getSelected", () => {
  const rows = [{ name: "Tree_01", className: "GenericEntity" }, { name: "", className: "Tree" }];

  it("lists the entities the handler returns, with and without the stray row 1.9 packs before each (an empty string live, 2026-11-08 WB19-LIVE row 2; an empty object also filtered)", async () => {
    const v18 = (await tool("wb_entity_select", { status: "ok", action: "getSelected", selectedCount: 2, selectedEntities: rows }).run({ action: "getSelected" })).content[0].text;
    for (const stray of ["", {}]) {
      const v19 = (await tool("wb_entity_select", { status: "ok", action: "getSelected", selectedCount: 2, selectedEntities: rows.flatMap((r) => [stray, r]) }).run({ action: "getSelected" })).content[0].text;
      expect(v19).toBe(v18);
    }
    expect(v18).toContain("**Selected Entities**\n\n- Tree_01\n- (unnamed)");
    expect(v18).not.toContain("No entities selected");
  });

  it("still says none are selected when the handler sends no list, or an empty one", async () => {
    for (const reply of [{ status: "ok", action: "getSelected", selectedCount: 0 }, { status: "ok", action: "getSelected", selectedCount: 0, selectedEntities: [] }]) {
      const r = await tool("wb_entity_select", reply).run({ action: "getSelected" });
      expect(r.content[0].text).toContain("**No entities selected.**");
    }
  });
});

describe("wb_entity_inspect values", () => {
  it("lists rows with a value first and folds the empty-value rows into one line", async () => {
    const names = ["EOnTouch", "_WB_CanDelete", "OnA", "OnB", "OnC", "OnD"];
    const props = [...names.map((name) => ({ name, value: "" })), { name: "Mass", value: "77" }, { name: "Off", value: "0" }];
    const text = (await tool("wb_entity_inspect", { status: "ok", name: "E", varCount: 8, properties: props.flatMap((p) => [{}, p]) }).run({ name: "E" })).content[0].text;
    expect(text).toContain("### Properties (8)\n| Property | Value |\n|---|---|\n| Mass | 77 |\n| Off | 0 |\n\n*6 more with no value: EOnTouch, _WB_CanDelete, OnA, OnB, OnC, ...*");
    expect(text).not.toContain("| EOnTouch |");
  });

  it("prints no table header when every property row is empty", async () => {
    const props = [{ name: "OnA", value: "" }, { name: "OnB", value: "" }];
    const text = (await tool("wb_entity_inspect", { status: "ok", name: "E", varCount: 2, properties: props }).run({ name: "E" })).content[0].text;
    expect(text).toContain("### Properties (2)\n*2 with no value: OnA, OnB*");
    expect(text).not.toContain("| Property |");
  });

  it("prints the properties the handler read, marks the capped count, and drops the empty rows", async () => {
    const t = tool("wb_entity_inspect", { status: "ok", name: "E", varCount: 60, properties: [{}, { name: "ShapeType", value: "Box" }, {}, { name: "m_Arr", value: "(not read: ARRAY)" }] });
    const text = (await t.run({ name: "E" })).content[0].text;
    expect(text).toContain(["### Properties (2 of 60)", "| Property | Value |", "|---|---|", "| ShapeType | Box |", "| m_Arr | (not read: ARRAY) |"].join("\n"));
    expect(text).toContain("*No origin sent: the Workbench handler predates it; reinstall the handlers with wb_handlers.*");
    expect(text).not.toContain("Origin names the level");
  });
});

describe("wb_entity_inspect value origin", () => {
  const child = "{0123456789ABCDEF}Prefabs/Test/Child.et";
  const base = "{FEDCBA9876543210}Prefabs/Test/Base.et";
  const template = "{00112233445566FF}Prefabs/Test/Destruction_Base.ct";
  const note = "*Origin names the nearest level, going up from the placed entity (then each prefab, then a component's .ct template), whose value differs from the level above it; when two files set an equal value, the upper file is named.*";
  const props = [
    { name: "coords", value: "1 2 3", origin: "instance", byFlag: 0 },
    { name: "EOnTouch", value: "", origin: "default", byFlag: 0 },
    { name: "RigidBody.Mass", value: "77", origin: "instance", byFlag: 0 },
    { name: "RigidBody.SimState", value: "Collision (1)", origin: `prefab ${child}`, byFlag: 0 },
    { name: "RigidBody.ResponseIndex", value: "Debris (3)", origin: `prefab ${base}`, byFlag: 0 },
    { name: "RigidBody.LinearDamping", value: "0", origin: "default", byFlag: 0 },
    { name: "Destruction.m_fForceScale", value: "350", origin: `prefab ${template}`, byFlag: 0 },
    { name: "MeshObject.Materials", value: "(not read: OBJECT_ARRAY)", origin: "instance", byFlag: 1 },
  ];

  it.each([1, 0, "0"])("uses byFlag %j for both the origin marker and its key", async (byFlag) => {
    const properties = [{ name: "P", value: "7", origin: "instance", byFlag }];
    const text = (await tool("wb_entity_inspect", { status: "ok", name: "E", properties }).run({ name: "E" })).content[0].text;
    expect(text).toContain(byFlag === 1 ? "| P | 7 | instance (flag) |" : "| P | 7 | instance |");
    expect(text.includes("*(flag):")).toBe(byFlag === 1);
  });

  it("adds an Origin column for root and component rows (a .ct template too), notes the last-change rule, marks the flag rows once, and keeps the no-value line", async () => {
    const text = (await tool("wb_entity_inspect", { status: "ok", name: "E", varCount: 8, properties: props.flatMap((p) => [{}, p]) }).run({ name: "E" })).content[0].text;
    expect(text).toContain([
      "### Properties (8)",
      "| Property | Value | Origin |",
      "|---|---|---|",
      "| coords | 1 2 3 | instance |",
      "| RigidBody.Mass | 77 | instance |",
      `| RigidBody.SimState | Collision (1) | prefab ${child} |`,
      `| RigidBody.ResponseIndex | Debris (3) | prefab ${base} |`,
      "| RigidBody.LinearDamping | 0 | default |",
      `| Destruction.m_fForceScale | 350 | prefab ${template} |`,
      "| MeshObject.Materials | (not read: OBJECT_ARRAY) | instance (flag) |",
      "",
      "*1 more with no value: EOnTouch*",
      "",
      note,
      "",
      "*(flag): no typed read for this value, so its origin is the engine's set-directly flag; on a component a level does not override, that flag can name a level below the one that sets it.*",
    ].join("\n"));
    expect(text.match(/\(flag\)/g)).toHaveLength(2);
    expect(text).not.toContain("No origin sent");
  });

  it("prints the last-change note once and no flag note when no shown row was decided by the flag", async () => {
    const text = (await tool("wb_entity_inspect", { status: "ok", name: "E", varCount: 2, properties: props.slice(0, 3) }).run({ name: "E" })).content[0].text;
    expect(text).toContain("| RigidBody.Mass | 77 | instance |");
    expect(text).not.toContain("(flag)");
    expect(text).toContain(`\n\n${note}`);
    expect(text.split(note)).toHaveLength(2);
  });

  it("stays bounded by the handler's cap: prints the rows sent and the full count, adds none", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ name: `P${i}`, value: `${i}`, origin: "default", byFlag: 0 }));
    const text = (await tool("wb_entity_inspect", { status: "ok", name: "E", varCount: 900, properties: rows.flatMap((r) => [{}, r]) }).run({ name: "E" })).content[0].text;
    expect(text).toContain("### Properties (200 of 900)");
    expect(text.split("\n").filter((l) => /^\| P\d+ \|/.test(l))).toHaveLength(200);
    expect(text).toContain("| P199 | 199 | default |");
  });
});

describe("Entity selection and property values", () => {
  it("select says the entity was found and is not selected, with no Selected: header", async () => {
    const msg = "Entity found: Barrel_1. It is not selected: this action only locates it and clears the current selection. Select it in the World Editor hierarchy.";
    const text = (await tool("wb_entity_select", { status: "ok", action: "select", selectedCount: 0, message: msg }).run({ action: "select", name: "Barrel_1" })).content[0].text;
    expect(text).toContain("**Found: Barrel_1 (not selected)**");
    expect(text).toContain(msg);
    expect(text).not.toContain("Selected:");
  });

  it("listProperties on an entity root leaves out empty script slots and says how many", async () => {
    const props = [{ name: "coords", value: "1 2 3" }, { name: "EOnTouch", value: "" }, { name: "_WB_CanDelete", value: "" }, { name: "m_sNote", value: "" }, { name: "EOnInit", value: "Print(1);" }];
    const text = (await tool("wb_entity_modify", { status: "ok", properties: props.flatMap((p) => [{}, p]) }).run({ name: "E", action: "listProperties" })).content[0].text;
    expect(text).toContain("**Properties** (3)");
    expect(text).toContain(["| coords | 1 2 3 |", "| m_sNote |  |", "| EOnInit | Print(1); |"].join("\n"));
    expect(text).toContain("*2 empty script slots (EOn*, _WB_*) not shown*");
    expect(text).not.toContain("| EOnTouch |");
  });

  it("getProperty prints the value the handler resolved, an enum as its name with the number", async () => {
    const t = tool("wb_entity_modify", { status: "ok", message: "Collision (1)" });
    const text = (await t.run({ name: "E", action: "getProperty", propertyPath: "RigidBody", propertyKey: "SimState" })).content[0].text;
    expect(t.call).toHaveBeenCalledWith("EMCP_WB_ModifyEntity", { name: "E", action: "getProperty", propertyPath: "RigidBody", propertyKey: "SimState" });
    expect(text).toContain("- **Note:** Collision (1)");
  });

  it("getWorldTransform prints the angles vector the handler read as the rotation", async () => {
    const reply = { status: "ok", properties: [{}, { name: "position", type: "vector", value: "10 0 20" }, {}, { name: "rotation", type: "vector", value: "0 90 0" }] };
    const text = (await tool("wb_entity_modify", reply).run({ name: "E", action: "getWorldTransform" })).content[0].text;
    expect(text).toContain("- **Position:** 10 0 20\n- **Rotation:** 0 90 0");
  });

  it("a rotate the handler could not write is an error result", async () => {
    const r = await tool("wb_entity_modify", new Error("SetVariableValue returned false for angles: 0 90 0")).run({ name: "E", action: "rotate", value: "0 90 0" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("SetVariableValue returned false for angles");
  });
});
