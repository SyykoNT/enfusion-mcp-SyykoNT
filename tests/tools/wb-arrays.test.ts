import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

const leading = vi.hoisted(() => ({ meta: "" }));
vi.mock("../../src/utils/safe-path.js", async (orig) => {
  const actual = await orig<typeof import("../../src/utils/safe-path.js")>();
  return { ...actual, realPathOf: (p: string) => (leading.meta && p.endsWith(".meta") ? leading.meta : actual.realPathOf(p)) };
});

const { WorkbenchError } = await import("../../src/workbench/client.js");
const { registerWbEntityTools } = await import("../../src/tools/wb-entities.js");
const { registerWbPrefabs } = await import("../../src/tools/wb-prefabs.js");
const { TOOL_TABLE, toolLaneRefusal } = await import("../../src/http/allowlist.js");

type Reply = { content: { text: string }[]; isError?: boolean };
type Answer = Record<string, unknown> | Error;

const root = mkdtempSync(join(tmpdir(), "emcp-arrays-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const projects = join(root, "projects");
function addon(name: string, guid: string, id: string | undefined = name) {
  const dir = join(projects, name);
  mkdirSync(join(dir, "Prefabs"), { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n${id ? ` ID "${id}"\n` : ""} GUID "${guid}"\n}\n`);
  return dir;
}
const test1 = addon("TestAddon", "1111222233334444");
addon("LockedAddon", "5555666677778888");
const noId = addon("NoIdAddon", "2222333344445555", "");
const outside = join(root, "outside");
mkdirSync(outside);
symlinkSync(outside, join(test1, "Linked"), "junction");
const config = { projectPath: projects, gamePath: join(root, "game"), workbenchPath: join(root, "tools"), workshopPath: join(root, "workshop"), protectedAddons: ["5555666677778888"] } as Config;

const GUID = "0A1B2C3D4E5F6071";
const OVERRIDDEN = `GenericEntity {\n components {\n  Comp "{1111222233334444}" {\n   m_aS {\n    "a"\n   }\n  }\n }\n}`;

function prefab(dir: string, name: string, text = OVERRIDDEN, meta = true) {
  const file = join(dir, "Prefabs", name);
  writeFileSync(file, text);
  if (meta) writeFileSync(`${file}.meta`, `MetaFileClass {\n Name "{${GUID}}Prefabs/${name}"\n}\n`);
  return file;
}

function tools(answer: Answer | (() => Answer) = {}, mode = "edit", resolved?: Answer) {
  const call = vi.fn(async (_f: string, p: Record<string, unknown>) => {
    const named = () => ({ status: "ok", file: join(projects, String(p.addonId), String(p.resource).replace(/^\{\w+\}/, "")) });
    const a = p.action === "resolvePrefabFile" ? (resolved ?? named()) : typeof answer === "function" ? answer() : answer;
    if (a instanceof Error) throw a;
    return a;
  });
  const client = { state: { connected: true, mode }, endpoint: "127.0.0.1:1", probeMode: vi.fn(async () => mode), watchNote: async () => "", call };
  const registered: Record<string, (a: Record<string, unknown>) => Promise<Reply>> = {};
  const server = { registerTool: (n: string, _d: unknown, h: (a: Record<string, unknown>) => Promise<Reply>) => (registered[n] = h) } as unknown as McpServer;
  registerWbEntityTools(server, client as never);
  registerWbPrefabs(server, client as never, config);
  return {
    call,
    entity: (a: Record<string, unknown>) => registered.wb_entity_modify({ name: "E", propertyPath: "Comp", propertyKey: "m_aS", memberIndex: -1, ...a }),
    prefabs: (a: Record<string, unknown>) => registered.wb_prefabs({ modName: "TestAddon", prefabPath: "Prefabs/A.et", componentClass: "Comp", propertyKey: "m_aS", memberIndex: -1, ...a }),
  };
}

const ok = (over: Record<string, unknown> = {}) => ({ status: "ok", arrayType: "string array", index: 1, countBefore: 1, countAfter: 2, item: "b", items: ["a", "b"], ...over });
const WRITES = [
  ["addArrayItem", '"b"'],
  ["removeArrayItem", undefined],
  ["setArray", '["a","b"]'],
] as const;

describe.each(["entity", "prefabs"] as const)("%s wire inputs", tool => {
  it.each(["string array", "object array"])("confirms removal of the last item and lists the empty %s", async arrayType => {
    for (const items of [{}, { items: [] }]) {
      const file = prefab(test1, "A.et");
      const reply = { status: "ok", message: "Listed 0 items", arrayType, index: 0, item: "a", countBefore: 1, countAfter: 0, ...items };
      const removed = await tools(() => {
        if (tool === "prefabs") writeFileSync(file, OVERRIDDEN.replace('"a"', ""));
        return reply;
      })[tool]({ action: "removeArrayItem", memberIndex: 0 });
      expect(removed.isError).toBeUndefined();
      expect(removed.content[0].text).toContain("**Count:** 1 -> 0");
      expect(removed.content[0].text).toContain("**Array as read back** (0):\n  - (empty)");
      const listed = await tools({ ...reply, countBefore: 0 })[tool]({ action: "listArrayItems" });
      expect(listed.content[0].text).toContain("**Array Items**");
      expect(listed.content[0].text).toContain(`**Type:** ${arrayType}`);
      expect(listed.content[0].text).toContain("**Items** (0):\n  - (empty)");
    }
  });
  it.each(["addArrayItem", "setArray"])("decodes JSON escapes for %s before checking string items", async action => {
    prefab(test1, "A.et");
    const value = (token: string) => action === "setArray" ? `[${token}]` : token;
    const t = tools(ok());
    for (const bad of [String.raw`"\u002c"`, '""']) {
      expect((await t[tool]({ action, value: value(bad) })).isError).toBe(true);
      expect(t.call).not.toHaveBeenCalled();
    }
    await t[tool]({ action, value: value(String.raw`"\u0061"`) });
    expect(t.call.mock.calls.at(-1)?.[1]).toMatchObject({ action, value: value('"a"') });
  });
  it.each([-2, 1000001, 4294967297])("refuses member index %i without dispatch", async memberIndex => {
    prefab(test1, "A.et");
    const t = tools(ok());
    expect((await t[tool]({ action: "removeArrayItem", memberIndex })).isError).toBe(true);
    expect(t.call).not.toHaveBeenCalled();
  });
});

describe("wb_entity_modify array actions", () => {
  it("reads the packed remove-last response", async () => {
    const wire = process.env.AR1_PACKED_REPLY0 ?? '{"status":"ok","message":"","action":"removeArrayItem","entityName":"","arrayType":"string array","index":0,"item":"a","file":"","countBefore":1,"countAfter":0,"items":[]}';
    const reply = JSON.parse(wire);
    expect(reply).toMatchObject({ countAfter: 0, countBefore: 1 });
    const removed = await tools(reply).entity({ action: reply.action, memberIndex: 0 });
    expect(removed.isError).toBeUndefined();
    expect(removed.content[0].text).toContain("**Array as read back** (0):\n  - (empty)");
  });
  it("reads the packed two-item response", async () => {
    const wire = process.env.AR1_PACKED_REPLY2 ?? '{"status":"ok","action":"listArrayItems","arrayType":"string array","countBefore":2,"countAfter":2,"items":["a","b"]}';
    const reply = JSON.parse(wire);
    expect(reply.items).toEqual(["a", "b"]);
    const listed = await tools(reply).entity({ action: reply.action });
    expect(listed.content[0].text).toContain("**Items** (2):\n  - 0: a\n  - 1: b");
  });
  it.each(WRITES)("%s sends the value unchanged and the index only where it applies (I1 to I3)", async (action, value) => {
    const t = tools(ok());
    const r = await t.entity({ action, value, propertyPath: "Comp.m_aObjs[2]", memberIndex: 0 });
    expect(r.isError).toBeUndefined();
    expect(t.call.mock.calls).toEqual([["EMCP_WB_ModifyEntity", { name: "E", action, value: value ?? "", propertyPath: "Comp.m_aObjs[2]", propertyKey: "m_aS", ...(action === "setArray" ? {} : { memberIndex: 0 }) }]]);
  });

  it("prints the type, index, stored item, counts and the array read back (F6)", async () => {
    const text = (await tools(ok()).entity({ action: "addArrayItem", value: '"b"' })).content[0].text;
    expect(text).toContain(["**Array Item Added**", "", "- **Target:** E / Comp", "- **Key:** m_aS", "- **Type:** string array", "- **Index:** 1", "- **Item (as stored):** b", "- **Count:** 1 -> 2", "- **Array as read back** (2):", "  - 0: a", "  - 1: b"].join("\n"));
    expect(text).not.toContain("Floats are shown");
  });

  it("names floats as stored, not as asked (I25)", async () => {
    const text = (await tools(ok({ arrayType: "float array", index: -1, item: "", items: ["3.142"] })).entity({ action: "setArray", value: "[3.14159265]" })).content[0].text;
    expect(text).toContain("  - 0: 3.142");
    expect(text).not.toContain("3.14159265");
    expect(text).toContain("precision the engine stores");
  });

  it("shows the first 50 items of a longer array with the total (I22)", async () => {
    const items = Array.from({ length: 60 }, (_, i) => `v${i}`);
    const text = (await tools(ok({ countBefore: 60, countAfter: 60, items })).entity({ action: "listArrayItems" })).content[0].text;
    expect(text).toContain("- **Items** (60, first 50 shown):");
    expect(text).toContain("  - 49: v49");
    expect(text).not.toContain("v50");
  });

  it("an empty array lists as empty (I7)", async () => {
    const text = (await tools(ok({ countBefore: 0, countAfter: 0, index: -1, item: "", items: [] })).entity({ action: "listArrayItems" })).content[0].text;
    expect(text).toContain("- **Items** (0):\n  - (empty)");
  });

  it.each([
    [{ action: "setArray", value: "[1," }, "not valid JSON"],
    [{ action: "setArray", value: '{"a":1}' }, "must be a JSON array"],
    [{ action: "setArray" }, "must be a JSON array"],
    [{ action: "addArrayItem", value: " " }, "`value` is required for addArrayItem"],
    [{ action: "listArrayItems", propertyPath: "Comp.m_aO[x]" }, 'Bad segment "m_aO[x]"'],
    [{ action: "removeArrayItem", propertyPath: "Comp.m_aO[1]x" }, 'Bad segment "m_aO[1]x"'],
    [{ action: "addArrayItem", value: '"b"', propertyPath: "Comp..m_aO" }, 'Bad segment ""'],
    [{ action: "removeArrayItem", memberIndex: 1.5 }, "`memberIndex` must be a whole number"],
    [{ action: "listArrayItems", propertyKey: "a.b" }, "`propertyKey` must be one array property name"],
    [{ action: "listArrayItems", propertyKey: undefined }, "`propertyKey` must be one array property name"],
  ])("refuses %j before any Workbench call (I6, I8)", async (args, reason) => {
    const t = tools(ok());
    const r = await t.entity(args);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(reason);
    expect(t.call).not.toHaveBeenCalled();
  });

  it.each([
    "index 3 is outside m_aS (count 2); nothing was changed",
    "Item 'a,b' is not accepted: the engine text form cannot carry a comma. Nothing was changed.",
    "Cannot remove item 0 (Item) of array 'm_aS': it comes from an ancestor prefab {0123456789ABCDEF}Prefabs/B.et, so the removal would not persist; edit that prefab. Nothing was changed.",
    "The write of 'm_aS' did not read back as asked (SetVariableValue returned 1). Read: ['a'] (1 items). Check it, and undo in Workbench if it changed.",
  ])("a handler refusal or read-back mismatch is an error with its text, never written (I4, I5, I8, I13, I21): %s", async (message) => {
    const r = await tools(new WorkbenchError(message, "API_ERROR")).entity({ action: "removeArrayItem", memberIndex: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(message);
    expect(r.content[0].text).not.toContain("Array Item");
    expect(r.content[0].text).not.toContain("may still run");
  });

  it.each(WRITES)("%s: a reply with no read-back (an older handler) is never reported as done (I21)", async (action, value) => {
    const r = await tools({ status: "ok", message: "Added" }).entity({ action, value, memberIndex: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("nothing can be confirmed");
  });

  it.each(WRITES)("%s: a preflight timeout sends nothing and says so (I19)", async (action, value) => {
    const t = tools(ok(), "timeout");
    const r = await t.entity({ action, value, memberIndex: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("No mutation was sent.");
    expect(t.call).not.toHaveBeenCalled();
  });

  it.each(["LAUNCH_FAILED", "PROTOCOL_ERROR"] as const)("%s names a possible late write only for a protocol failure", async code => {
    const r = await tools(new WorkbenchError("failed", code)).entity({ action: "removeArrayItem", memberIndex: 0 });
    expect(r.content[0].text.includes("may still run")).toBe(code === "PROTOCOL_ERROR");
  });

  it.each(WRITES)("%s: a timeout after dispatch says the write may still run (I19)", async (action, value) => {
    const r = await tools(new WorkbenchError("timed out", "TIMEOUT")).entity({ action, value, memberIndex: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("The write may still run; list the array before retrying.");
    expect(r.content[0].text).not.toContain("Array");
  });

  it.each(WRITES)("%s is refused in play mode with nothing sent (I18)", async (action, value) => {
    const t = tools(ok(), "play");
    const r = await t.entity({ action, value, memberIndex: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("play mode");
    expect(t.call).not.toHaveBeenCalled();
  });
});

describe("array edits on a prefab instance (stub level; the rule itself is checked live)", () => {
  const objects = (over: Record<string, unknown>) => ok({ arrayType: "object array", ...over });

  it("an add on an instance goes through, and removing that added item goes through", async () => {
    const add = await tools(objects({ index: 2, countBefore: 2, countAfter: 3, item: "Item", items: ["Item", "Item", "Item"] })).entity({ action: "addArrayItem", value: "Item" });
    expect(add.content[0].text).toContain("- **Count:** 2 -> 3");
    const remove = await tools(objects({ index: 2, countBefore: 3, countAfter: 2, item: "Item", items: ["Item", "Item"] })).entity({ action: "removeArrayItem", memberIndex: 2 });
    expect(remove.isError).toBeUndefined();
    expect(remove.content[0].text).toContain("**Array Item Removed**");
    expect(remove.content[0].text).toContain("- **Count:** 3 -> 2");
  });

  it.each([
    ["an inherited sibling", 0],
    ["a member the prefab added, before the instance has its own override", 1],
  ])("removing %s is refused with the handler's reason", async (_n, memberIndex) => {
    const message = `Cannot remove item ${memberIndex} (Item) of array 'm_aS': it comes from an ancestor prefab {0123456789ABCDEF}Prefabs/Child.et, so the removal would not persist; edit that prefab. Nothing was changed.`;
    const t = tools(new WorkbenchError(message, "API_ERROR"));
    const r = await t.entity({ action: "removeArrayItem", memberIndex });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(message);
    expect(t.call).toHaveBeenCalledOnce();
  });

  it("the blanket instance refusal is gone", () => {
    for (const name of ["EMCP_WB_ModifyEntity.c", "EMCP_WB_ArrayEdit.c"]) {
      const src = readFileSync(new URL(`../../mod/Scripts/WorkbenchGame/EnfusionMCP/${name}`, import.meta.url), "utf8");
      expect(src).not.toContain("InstanceArrayRefusal");
      expect(src).not.toContain("it is an instance of a prefab");
    }
  });
});

describe("wb_prefabs array actions", () => {
  const resource = `{${GUID}}Prefabs/A.et`;
  const AFTER = OVERRIDDEN.replace('    "a"', '    "a"\n    "b"');

  it.each(WRITES)("%s sends the resource, addon ID and nested path and shows the changed lines (I14, I28)", async (action, value) => {
    const file = prefab(test1, "A.et");
    const t = tools(() => {
      writeFileSync(file, AFTER);
      return ok();
    });
    const r = await t.prefabs({ action, value, propertyPath: "m_aObjs[2]", memberIndex: 0 });
    expect(r.isError).toBeUndefined();
    expect(t.call.mock.calls).toEqual([
      ["EMCP_WB_Prefabs", { action: "resolvePrefabFile", resource, addonId: "TestAddon" }],
      ["EMCP_WB_Prefabs", { action, resource, addonId: "TestAddon", componentClass: "Comp", propertyPath: "m_aObjs[2]", propertyKey: "m_aS", value: value ?? "", memberIndex: 0, expectedFile: file }],
    ]);
    expect(r.content[0].text).toContain(`- **Path:** ${file}\n- **Changed lines on disk:**\n\`\`\`\n+     "b"\n\`\`\``);
    expect(r.content[0].text).toContain("- **Array as read back** (2):");
  });

  it.each(WRITES)("%s with no world open is refused with the requirement and changes nothing (I27)", async (action, value) => {
    const file = prefab(test1, "A.et");
    const t = tools(ok(), "no_world");
    const r = await t.prefabs({ action, value, memberIndex: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Prefab array edits need a world open in World Editor (any world) so each edit is an undo step; open one and retry. Nothing was changed.");
    expect(t.call).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(OVERRIDDEN);
  });

  it("lists with no world open and writes nothing", async () => {
    const file = prefab(test1, "A.et");
    const r = await tools(ok(), "no_world").prefabs({ action: "listArrayItems" });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Array Items**");
    expect(readFileSync(file, "utf8")).toBe(OVERRIDDEN);
  });

  it("an ok save that leaves the file unchanged is an error (I24)", async () => {
    prefab(test1, "A.et");
    const r = await tools(ok()).prefabs({ action: "setArray", value: '["a","b"]' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("did not change on disk");
    expect(r.content[0].text).not.toContain("Changed lines on disk");
  });

  it("a failed read-back or save says what the file holds now (AR-P6)", async () => {
    const file = prefab(test1, "A.et");
    const unchanged = await tools(new WorkbenchError("SaveEntityTemplate returned false", "API_ERROR")).prefabs({ action: "setArray", value: "[]" });
    expect(unchanged.content[0].text).toContain(`${file} is unchanged.`);
    const t = tools(() => {
      writeFileSync(file, AFTER);
      return new WorkbenchError("did not read as written", "API_ERROR");
    });
    const changed = await t.prefabs({ action: "setArray", value: "[]" });
    expect(changed.isError).toBe(true);
    expect(changed.content[0].text).toContain(`${file} changed on disk:\n+     "b"`);
    expect(t.call).toHaveBeenCalledTimes(2);
  });

  const copy = join(root, "copy", "TestAddon", "Prefabs", "A.et");
  it.each(WRITES)("%s is refused when Workbench reads another copy of the addon, with no write sent (I23)", async (action, value) => {
    const file = prefab(test1, "A.et");
    prefab(addon(join("..", "copy", "TestAddon"), "1111222233334444", "TestAddon"), "A.et");
    const t = tools(ok(), "edit", { status: "ok", file: copy });
    const r = await t.prefabs({ action, value, memberIndex: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`from ${copy}, not from ${file}`);
    expect(r.content[0].text).toContain("Nothing was changed.");
    expect(t.call.mock.calls.map((c) => c[1].action)).toEqual(["resolvePrefabFile"]);
    expect(readFileSync(copy, "utf8")).toBe(OVERRIDDEN);
  });

  it.each([
    ["names no file", { status: "ok" }, "a file it did not name"],
    ["cannot resolve it", new WorkbenchError("Workbench cannot name the file it reads", "API_ERROR"), "No mutation was sent."],
    ["times out", new WorkbenchError("timed out", "TIMEOUT"), "No mutation was sent."],
  ])("sends no write when Workbench %s (I23, I19)", async (_n, resolved, text) => {
    prefab(test1, "A.et");
    const t = tools(ok(), "edit", resolved);
    const r = await t.prefabs({ action: "setArray", value: "[]" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(text);
    expect(r.content[0].text).not.toContain("may still run");
    expect(t.call).toHaveBeenCalledOnce();
  });

  it("accepts the same file reached through a junction, and asks the handler to hold it to that path", async () => {
    const file = prefab(test1, "A.et");
    const alias = join(root, "alias");
    symlinkSync(test1, alias, "junction");
    const mounted = join(alias, "Prefabs", "A.et");
    const t = tools(() => {
      writeFileSync(file, AFTER);
      return ok();
    }, "edit", { status: "ok", file: mounted });
    expect((await t.prefabs({ action: "setArray", value: "[]" })).isError).toBeUndefined();
    expect(t.call.mock.calls[1][1].expectedFile).toBe(mounted);
  });

  it.each(WRITES)("%s while a prefab is open in Prefab Edit is an error with the handler's reason, file unchanged (I23)", async (action, value) => {
    const file = prefab(test1, "A.et");
    const message = "a prefab is open in Prefab Edit; save or close it first. Nothing was changed.";
    const r = await tools(new WorkbenchError(message, "API_ERROR")).prefabs({ action, value, memberIndex: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(message);
    expect(r.content[0].text).toContain(`${file} is unchanged.`);
    expect(readFileSync(file, "utf8")).toBe(OVERRIDDEN);
  });

  it("an older handler's ok without a read-back is an error (I21)", async () => {
    prefab(test1, "A.et");
    const r = await tools({ status: "ok", message: "Saved" }).prefabs({ action: "setArray", value: "[]" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("nothing can be confirmed");
  });

  it.each([
    ["preflight", "timeout", ok(), "No mutation was sent."],
    ["dispatch", "edit", new WorkbenchError("timed out", "TIMEOUT"), "The write may still run; list the array before retrying."],
  ])("a %s timeout is worded as such (I19)", async (_n, mode, answer, text) => {
    prefab(test1, "A.et");
    const r = await tools(answer, mode).prefabs({ action: "removeArrayItem", memberIndex: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(text);
  });

  it.each([
    [{ modName: "LockedAddon" }, "is protected (ENFUSION_PROTECTED_ADDONS)"],
    [{ prefabPath: "../Escape.et" }, "Path traversal not allowed"],
    [{ prefabPath: "$TestAddon:Prefabs/A.et" }, "must be relative to the addon root"],
    [{ prefabPath: join(test1, "Prefabs", "A.et") }, "must be relative to the addon root"],
    [{ prefabPath: "Linked/X.et" }, "resolves outside the addon"],
    [{ prefabPath: "Prefabs/Missing.et" }, "Missing.et does not exist"],
    [{ prefabPath: "Prefabs/NoMeta.et" }, "NoMeta.et.meta does not exist"],
    [{ prefabPath: "Prefabs/Inherited.et" }, "does not override the Comp component"],
    [{ componentClass: undefined }, "`componentClass` must be one component class name"],
    [{ componentClass: "A B" }, "`componentClass` must be one component class name"],
    [{ modName: "NoIdAddon" }, ".gproj has no ID"],
    [{ value: "[" }, "not valid JSON"],
  ])("refuses %j before any Workbench call (I15 to I17, I23)", async (over, reason) => {
    prefab(test1, "A.et");
    prefab(test1, "NoMeta.et", OVERRIDDEN, false);
    prefab(test1, "Inherited.et", "GenericEntity {\n}\n");
    prefab(noId, "A.et");
    const t = tools(ok());
    const r = await t.prefabs({ action: "setArray", value: "[]", ...over });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(reason);
    expect(t.call).not.toHaveBeenCalled();
  });

  it("refuses a .meta whose real path leaves the addon (I23)", async () => {
    prefab(test1, "A.et");
    const t = tools(ok());
    leading.meta = join(outside, "A.et.meta");
    try {
      const r = await t.prefabs({ action: "setArray", value: "[]" });
      expect(r.content[0].text).toContain("A.et.meta resolves outside the addon");
      expect(t.call).not.toHaveBeenCalled();
    } finally {
      leading.meta = "";
    }
  });

  it.each(WRITES)("%s is refused in play mode with nothing sent (I18)", async (action, value) => {
    prefab(test1, "A.et");
    const t = tools(ok(), "play");
    const r = await t.prefabs({ action, value, memberIndex: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("play mode");
    expect(t.call).not.toHaveBeenCalled();
  });
});

describe("array writers stay acting and out of profiles (I20)", () => {
  it.each(["wb_entity_modify", "wb_prefabs"])("%s", (name) => {
    expect(TOOL_TABLE.find((t) => t.name === name)?.profile).toBeUndefined();
    for (const action of ["addArrayItem", "removeArrayItem", "setArray"])
      expect(toolLaneRefusal({ lane: "W2" }, name, action)).toBeDefined();
  });
});

describe("handler rules (source)", () => {
  const read = (name: string) => readFileSync(new URL(`../../mod/Scripts/WorkbenchGame/EnfusionMCP/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const src = read("EMCP_WB_ArrayEdit.c");
  const body = (name: string) => {
    const from = src.search(new RegExp(`\\tstatic [^\\n(]*\\b${name}\\(`));
    expect(from).toBeGreaterThanOrEqual(0);
    const end = src.indexOf("\n\t}\n", from);
    return src.slice(from, end);
  };
  const all = (text: string, find: RegExp) => [...text.matchAll(find)].map((m) => m[0]);

  it("dispatches the four actions into the shared helper and keeps no other array write", () => {
    const modify = read("EMCP_WB_ModifyEntity.c");
    expect(modify).toContain('else if (req.action == "listArrayItems" || req.action == "addArrayItem" || req.action == "removeArrayItem" || req.action == "setArray")');
    expect(modify).toContain("return EMCP_WB_ArrayEdit.Run(api, entSrc, req.action, req.propertyPath, req.propertyKey, req.value, req.memberIndex);");
    expect(modify).not.toContain("ObjectArrayVariableMember");
    expect(modify.indexOf("EMCP_WB_Layers.IsEntityWriteAction(req.action)")).toBeLessThan(modify.indexOf("EMCP_WB_ArrayEdit.Run("));
    expect(read("EMCP_WB_Prefabs.c")).toContain("return EMCP_WB_ArrayEdit.RunPrefab(req.action, req.resource, req.addonId, req.componentClass, req.propertyPath, req.propertyKey, req.value, req.memberIndex, req.expectedFile);");
  });

  it("a locked layer refuses setArray like the other writes (I12)", () => {
    const layers = read("EMCP_WB_Layers.c");
    const rule = layers.slice(layers.indexOf("static bool IsEntityWriteAction"), layers.indexOf("override JsonApiStruct GetResponse"));
    for (const action of ["addArrayItem", "removeArrayItem", "setArray"]) expect(rule).toContain(`action == "${action}"`);
  });

  it("every write has the entity source as top level with a components[i] path, never a component", () => {
    const writes = all(src, /api\.(SetVariableValue|CreateObjectArrayVariableMember|RemoveObjectArrayVariableMember)\([^,]+, [^,]+,/g);
    expect(writes).toEqual([
      "api.SetVariableValue(entSrc, t.m_aPath,",
      "api.CreateObjectArrayVariableMember(entSrc, t.m_aPath,",
      "api.RemoveObjectArrayVariableMember(entSrc, t.m_aPath,",
    ]);
    expect(body("Resolve")).toContain('full.Insert(new ContainerIdPathEntry("components", t.m_iComponent));');
    expect(src).not.toContain("SaveContainer");
  });

  it("each write sits inside one entity action", () => {
    for (const [fn, calls] of [["RunValues", 1], ["RunObjects", 1]] as const) {
      const text = body(fn);
      expect(all(text, /api\.BeginEntityAction\(/g)).toHaveLength(calls);
      expect(all(text, /api\.EndEntityAction\(\)/g)).toHaveLength(calls);
      const begin = text.indexOf("api.BeginEntityAction(");
      const end = text.indexOf("api.EndEntityAction()");
      for (const m of text.matchAll(/api\.(SetVariableValue|CreateObjectArrayVariableMember|RemoveObjectArrayVariableMember)\(/g)) {
        expect(m.index).toBeGreaterThan(begin);
        expect(m.index).toBeLessThan(end);
      }
    }
  });

  it("checks the index before any write, for add and remove on value and object arrays (I8)", () => {
    for (const fn of ["RunValues", "RunObjects"]) {
      const text = body(fn);
      const checks = all(text, /if \(at < -1 \|\| at > count\)\s+return Fail\(resp, IndexRefusal\(at, t\.m_sKey, count\)\);|if \(at < 0 \|\| at >= count\)\s+return Fail\(resp, IndexRefusal\(at, t\.m_sKey, count\)\);/g);
      expect(checks).toHaveLength(2);
      for (const c of checks) expect(text.indexOf(c)).toBeLessThan(text.indexOf("api.BeginEntityAction("));
    }
    expect(body("IndexRefusal")).toContain('"index " + index.ToString() + " is outside " + key + " (count " + count.ToString() + "); nothing was changed"');
  });

  it("reports a write only after a full read-back equal to what was asked (I21, I24)", () => {
    for (const [fn, test] of [["RunValues", "if (!written || !SameItems(t.m_eType, wanted, got))"], ["RunObjects", 'if (!written || problem != "")']]) {
      const text = body(fn);
      const compare = text.indexOf(test);
      expect(compare).toBeGreaterThan(text.indexOf("api.EndEntityAction()"));
      expect(text.indexOf('resp.status = "ok";', text.indexOf("api.BeginEntityAction("))).toBeGreaterThan(compare);
      expect(text.indexOf("return Fail(resp", compare)).toBeGreaterThan(compare);
    }
    expect(body("RunObjects")).toContain("else if (got.Count() != count + 1 || gotClasses[at] != value)");
    expect(body("RunObjects")).toContain("problem = VerifyMembers(ownerAfter, t.m_sKey, wanted);");
    const items = body("SameItems");
    expect(items).toContain("if (wanted.Count() != got.Count())");
    expect(items).toMatch(/for \(int i = 0; i < wanted\.Count\(\); i\+\+\)\s+\{\s+if \(!SameItem\(type, wanted\[i\], got\[i\]\)\)\s+return false;/);
  });

  it("compares floats at the engine's precision, not exactly (I25)", () => {
    expect(body("SameItem")).toContain("if (type == DataVarType.SCALAR_ARRAY && ToNumber(wanted, x) && ToNumber(got, y))\n\t\t\treturn SameFloat(x, y);");
    expect(body("SameFloat")).toContain("return diff <= Magnitude(wanted) * 0.000501;");
  });

  it("refuses comma and empty-string items for the whole array before the write (I5)", () => {
    const rule = body("UnwritableItem");
    expect(rule).toContain('if (item == "")');
    expect(rule).toContain('if (item.Contains(","))');
    expect(body("ItemText")).toContain("err = UnwritableItem(text);");
    const values = body("RunValues");
    expect(values).toMatch(/foreach \(int i, string entry : wanted\)\s+\{\s+err = UnwritableItem\(entry\);\s+if \(err != ""\)\s+return Fail\(resp, err\);/);
    expect(values.indexOf("err = UnwritableItem(entry);")).toBeLessThan(values.indexOf("api.BeginEntityAction("));
  });

  it("sends bools as 1 and 0, never as true or false (I26)", () => {
    const text = body("ItemText");
    expect(all(text, /text = "(true|false)";/g)).toEqual([]);
    expect(text).toMatch(/if \(isBool && v\.m_sText == "true"\)\s+text = "1";\s+else if \(isBool\)\s+text = "0";/);
  });

  it("removes only a member proven local, checked on the resolved owner before the write (F0, I13)", () => {
    const objects = body("RunObjects");
    expect(objects).toContain("BaseContainer member = owner.GetObjectArray(t.m_sKey).Get(at);");
    const refusal = objects.search(/err = InheritedRefusal\(entSrc, t, member, at\);\s+if \(err != ""\)\s+return Fail\(resp, err\);/);
    expect(refusal).toBeGreaterThan(0);
    expect(refusal).toBeLessThan(objects.indexOf("api.BeginEntityAction("));
    expect(objects.indexOf("!owner.IsVariableSetDirectly(t.m_sKey) && count == ancestorCount")).toBeLessThan(objects.indexOf("api.BeginEntityAction("));

    const rule = body("InheritedRefusal");
    expect(rule).toContain("bool inherited = member.GetAncestor() != null;");
    expect(rule).toContain("BaseContainer level = entSrc.GetAncestor();");
    expect(rule).toContain("inherited = LevelHolds(level, t, member);");
    expect(rule).toContain("so the removal would not persist; edit that prefab. Nothing was changed.");
    expect(body("LevelHolds")).toContain("HoldsMember(comp, t.m_aSteps, 0, t.m_sKey, member)");
    expect(body("HoldsMember")).toContain("if (members.Get(i) == member)");
    expect(all(src, /InheritedRefusal\(entSrc/g)).toHaveLength(1);
  });

  it("proves the prefab file and refuses without a world, a second component or an inherited component before writing (I15, I23, I27)", () => {
    const prefabRun = body("RunPrefab");
    const order = [
      "return Fail(resp, NO_WORLD);",
      "worldEditor.IsPrefabEditMode()",
      "Resource res = Resource.Load(resource);",
      "string err = IdentityRefusal(entSrc, resource, addonId);",
      "string physical = PhysicalFile(loaded, addonId);",
      "if (physical.Compare(expectedFile, false) != 0)",
      "if (matches != 1)",
      "if (inheritedComponent == component)",
      "resp = Run(api, entSrc, action, path, key, value, memberIndex);",
      "The prefab was not saved; the Workbench memory may have changed. Nothing was retried.",
      "if (!api.SaveEntityTemplate(entSrc))",
      "problem = VerifySaved(savedSrc, path, key, resp);",
    ].map((s) => prefabRun.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const identity = body("IdentityRefusal");
    expect(identity).toContain("string loaded = entSrc.GetResourceName();");
    expect(identity).toContain("if (loaded != wanted)");
    expect(identity).toContain("entSrc.GetSourceAddons(addons);");
    expect(identity).toContain("if (addons.Count() != 1 || addons[0] != addonId)");
    expect(src).toContain('static const string NO_WORLD = "Prefab array edits need a world open in World Editor (any world) so each edit is an undo step; open one and retry. Nothing was changed.";');
  });

  it("refuses prefab writes while a prefab is open in Prefab Edit, before loading it (I23)", () => {
    expect(body("RunPrefab")).toMatch(/if \(write && worldEditor\.IsPrefabEditMode\(\)\)\s+return Fail\(resp, "a prefab is open in Prefab Edit; save or close it first\. Nothing was changed\."\);[\s\S]*Resource\.Load\(resource\)/);
  });

  it("asks the declared element type of the resolved owner before an integer array write", () => {
    const values = body("RunValues");
    const proof = values.search(/if \(t\.m_eType == DataVarType\.INTEGER_ARRAY\)\s+element = DeclaredElement\(owner, t\.m_sKey\);/);
    expect(proof).toBeGreaterThan(0);
    expect(values).toContain("ListText(t.m_eType, value, element, t.m_sKey, wanted, err)");
    expect(values).toContain("ItemText(t.m_eType, parsed, element, t.m_sKey, itemText, err)");
    expect(proof).toBeLessThan(values.indexOf("api.BeginEntityAction("));
    expect(body("ItemText")).toMatch(/err = IntegerItemRefusal\(element, isBool, text, key\);\s+if \(err != ""\)\s+return false;/);
  });

  it("converts no text to a number before it is proven numeric", () => {
    expect(all(src, /\w+(\[\w+\])?\.To(Int|Float|Vector)\(\)/g)).toEqual(["s.ToFloat()", "digits.ToInt()", "s.ToInt()"]);
    const path = body("ParsePath");
    expect(path).toMatch(/if \(part\.EndsWith\("\]"\) && part\.Length\(\) - open > 2\)\s+digits = part\.Substring/);
    expect(path).toMatch(/if \(open > 0 && IsDigits\(digits, 0\)\)\s+\{\s+index = digits\.ToInt\(\);/);
    expect(body("IsDigits")).toMatch(/if \(from >= s\.Length\(\)\)\s+return false;[\s\S]*if \(!s\.IsDigitAt\(i\)\)\s+return false;/);
    expect(body("ToNumber")).toMatch(/if \(!EMCP_WB_ArrayJsonReader\.IsNumber\(s\)\)\s+return false;\s+v = s\.ToFloat\(\);/);
    expect(body("IsInteger")).toMatch(/if \(!IsDigits\(s, from\)\)\s+return false;\s+int number = s\.ToInt\(\);/);
  });

  it("refuses a wrong shape, a missing path segment and a non-array property (I6, I10, I11)", () => {
    expect(body("Owner")).toContain("Path segment '\" + SegmentText(step) + \"' does not exist, is empty or is out of range.");
    expect(body("Resolve")).toContain("is not a supported array (");
    expect(body("Resolve")).toContain("No property '");
    expect(body("ItemText")).toContain("is not accepted for this ");
    expect(body("Resolve")).toContain("so the target is ambiguous");
  });

  it("no .c handler starts with a byte order mark", () => {
    for (const name of ["EMCP_WB_ArrayEdit.c", "EMCP_WB_ModifyEntity.c", "EMCP_WB_Prefabs.c", "EMCP_WB_Layers.c"]) {
      expect(read(name).charCodeAt(0)).not.toBe(0xfeff);
    }
  });
});
