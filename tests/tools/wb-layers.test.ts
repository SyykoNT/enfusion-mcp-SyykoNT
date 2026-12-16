import { afterAll, describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import type { Config } from "../../src/config.js";
import { registerWbLayers } from "../../src/tools/wb-layers.js";

type Result = { content: { text: string }[]; isError?: boolean };

const dir = mkdtempSync(join(tmpdir(), "emcp-layers-"));
const WORLD = join(dir, "W.ent");
writeFileSync(WORLD, "x");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function layers(answer: Record<string, unknown> | Error, world: Record<string, unknown> | Error = { worldPath: "Worlds/W.ent", absPath: WORLD }) {
  const call = vi.fn(async (_f: string, p: Record<string, unknown>) => {
    if (p.action === "worldInfo") {
      if (world instanceof Error) throw world;
      return { status: "ok", ...world };
    }
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const mark = vi.fn(async () => {});
  const client = { state: { connected: true, mode: "edit" }, probeMode: vi.fn(async () => "edit"), call, markLayerCreated: mark };
  let tool!: (a: Record<string, unknown>) => Promise<Result>;
  registerWbLayers({ registerTool: (_n: string, _d: unknown, h: typeof tool) => (tool = h) } as unknown as McpServer, client as unknown as WorkbenchClient, {} as Config);
  return { call, mark, run: async (a: Record<string, unknown>) => (await tool(a)) };
}

describe("wb_layers", () => {
  it.each([
    [{ worldPath: "" }, "No world file: the open world is unnamed"],
    [{ worldPath: "Worlds/W.ent", absPath: "" }, "has no file on disk that Workbench could resolve (packed addon?). Save a copy in your own addon by hand (File > Save World As)"],
    [{ worldPath: "Worlds/W.ent", absPath: WORLD, prefabEditMode: 1 }, "Prefab edit mode: wb_save saves worlds. Use wb_prefabs save"],
    [{ worldPath: "Worlds/W.ent", absPath: WORLD, gameMode: 1 }, "Play mode: stop it with wb_stop before saving."],
  ])("create refuses %j like wb_save does: nothing is created and nothing is marked", async (world, text) => {
    const t = layers({ status: "ok", layerPath: "L1" }, world);
    const r = await t.run({ action: "create", name: "L1" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(text);
    expect(r.content[0].text).toContain("A layer created here could not be saved, so none was created. Nothing was changed.");
    expect(t.call.mock.calls.map((c) => c[1].action)).toEqual(["worldInfo"]);
    expect(t.mark).not.toHaveBeenCalled();
  });

  it("create refuses a world inside a forbidden root", async () => {
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", dir);
    try {
      const t = layers({ status: "ok", layerPath: "L1" });
      const r = await t.run({ action: "create", name: "L1" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(`is inside ${dir}`);
      expect(t.call.mock.calls.map((c) => c[1].action)).toEqual(["worldInfo"]);
      expect(t.mark).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("create refuses when the world cannot be read (old handler), and creates nothing", async () => {
    const t = layers({ status: "ok", layerPath: "L1" }, new Error("Unknown action: worldInfo"));
    const r = await t.run({ action: "create", name: "L1" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("EMCP_WB_EditorControl is out of date");
    expect(r.content[0].text).toContain("Nothing was changed.");
    expect(t.call.mock.calls.map((c) => c[1].action)).toEqual(["worldInfo"]);
  });

  it("the other actions read no world", async () => {
    const t = layers({ status: "ok", layers: [], currentSubScene: 0 });
    await t.run({ action: "list" });
    await t.run({ action: "setActive", layerPath: "X" });
    expect(t.call.mock.calls.map((c) => c[1].action)).toEqual(["list", "setActive"]);
  });

  it("create refuses a nested request instead of making a top-level layer, without calling Workbench", async () => {
    const t = layers({ status: "ok", layerPath: "OBJECTIVES" });
    const r = await t.run({ action: "create", name: "OBJECTIVES", parentPath: "MISSION" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Nested layers are not offered");
    expect(t.call).not.toHaveBeenCalled();
  });

  it("create refuses a name that is not letters, digits or '_' (it becomes a file name), without calling Workbench", async () => {
    for (const name of ["..\\x", "a/b", "A B", "", "x".repeat(65)]) {
      const t = layers({ status: "ok", layerPath: name });
      const r = await t.run({ action: "create", name });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("Layer name must be 1 to 64 letters, digits or '_'");
      expect(t.call).not.toHaveBeenCalled();
    }
  });

  it("create sends the name, no sub-scene unless given, and prints the path the handler made", async () => {
    const t = layers({ status: "ok", layerPath: "_INIT", activeLayer: "default", currentSubScene: 2 });
    const r = await t.run({ action: "create", name: "_INIT" });
    expect(t.call).toHaveBeenCalledWith("EMCP_WB_Layers", { action: "create", name: "_INIT" });
    expect(r.content[0].text).toContain("- **Layer:** _INIT\n");
    expect(r.content[0].text).toContain("Written to disk on the next wb_save.");
  });

  it("a layer create marks the world unsaved; a failed create, setActive and list do not", async () => {
    const ok = layers({ status: "ok", layerPath: "_INIT", activeLayer: "default", layers: [] });
    await ok.run({ action: "create", name: "_INIT" });
    expect(ok.mark).toHaveBeenCalledTimes(1);
    await ok.run({ action: "setActive", layerPath: "_INIT" });
    await ok.run({ action: "list" });
    expect(ok.mark).toHaveBeenCalledTimes(1);
    const failed = layers(new Error("no sub-scene"));
    await failed.run({ action: "create", name: "_INIT" });
    expect(failed.mark).not.toHaveBeenCalled();
  });

  it("setActive prints the layer the handler read back", async () => {
    const t = layers({ status: "ok", activeLayer: "MISSION", layerPath: "MISSION", currentSubScene: 2 });
    const r = await t.run({ action: "setActive", layerPath: "MISSION", subScene: 2 });
    expect(t.call).toHaveBeenCalledWith("EMCP_WB_Layers", { action: "setActive", layerPath: "MISSION", subScene: 2 });
    expect(r.content[0].text).toContain("- **Active layer:** MISSION\n");
  });

  it("a setActive that did not take is an error with the handler's read-back", async () => {
    const r = await layers(new Error("Active layer did not change to X: it is default")).run({ action: "setActive", layerPath: "X" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Active layer did not change to X: it is default");
  });

  it("getActive prints the sub-scene and its active layer, and says when an old handler reports no layer", async () => {
    expect((await layers({ status: "ok", currentSubScene: 2, activeLayer: "MISSION" }).run({ action: "getActive" })).content[0].text)
      .toContain("- **Sub-scene:** 2\n- **Active layer:** MISSION");
    expect((await layers({ status: "ok", currentSubScene: 2 }).run({ action: "getActive" })).content[0].text)
      .toContain("(not reported: handler out of date)");
  });

  it("an old handler's Unknown action for create or setActive says to refresh the handlers", async () => {
    const r = await layers(new Error("Unknown action: create. Valid: list, getActive, getEntityLayer, isVisible, getInfo, toggleLock")).run({ action: "create", name: "A" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("EMCP_WB_Layers is out of date (it has no create); refresh the handlers");
  });

  it("list prints each layer's name, empty layers, the active flag and what the counts cover, and drops the empty rows 1.9 packs", async () => {
    const message = "Found 2 layers in sub-scene 2. Entity counts cover the 5 entities of that sub-scene only (the editor holds 99 across all sub-scenes)";
    const t = layers({
      status: "ok", currentSubScene: 2, activeLayer: "default", message,
      layers: [{}, { layerID: 0, path: "default", entityCount: 5 }, {}, { layerID: 1, path: "OPS_A", entityCount: 0 }, {}, { layerID: 7, path: "", entityCount: 3 }],
    });
    const text = (await t.run({ action: "list" })).content[0].text;
    expect(text).toContain("- default (ID 0) [ACTIVE] (5 entities)\n- OPS_A (ID 1) (0 entities)\n- (layer id 7) (3 entities)");
    expect(text).not.toContain("(unnamed)");
    expect(text).toContain(message);
  });

  it("list keeps a real layer whose entityCount is missing or not a number and shows no count for it", async () => {
    const t = layers({ status: "ok", layers: [{}, { layerID: 0, path: "default", entityCount: "5" }, {}, { layerID: 1, path: "OPS_A" }] });
    const text = (await t.run({ action: "list" })).content[0].text;
    expect(text).toContain("- default (ID 0)\n- OPS_A (ID 1)");
    expect(text).not.toContain("entities)");
  });

  it("list reads numeric layer flags and leaves unread states unmarked", async () => {
    const t = layers({ status: "ok", layers: [
      { path: "Hidden", locked: 1, visible: 0 },
      { path: "Visible", locked: 0, visible: 1 },
      { path: "Unread", locked: "0", visible: "0" },
    ] });
    const text = (await t.run({ action: "list" })).content[0].text;
    expect(text.split("\n").filter((line) => line.startsWith("- "))).toEqual(["- Hidden [LOCKED, HIDDEN]", "- Visible", "- Unread"]);
  });

  it("list shows each layer's ID, LOCKED and HIDDEN from the handler's rows", async () => {
    const t = layers({
      status: "ok", currentSubScene: 2, activeLayer: "default",
      layers: [{}, { layerID: 0, path: "default", entityCount: 1, locked: false, visible: true }, {}, { layerID: 1, path: "Locked", entityCount: 1, locked: true, visible: true }, {}, { layerID: 2, path: "Hidden", entityCount: 0, locked: true, visible: false }],
    });
    const text = (await t.run({ action: "list" })).content[0].text;
    expect(text).toContain("- default (ID 0) [ACTIVE] (1 entities)\n- Locked (ID 1) [LOCKED] (1 entities)\n- Hidden (ID 2) [LOCKED, HIDDEN] (0 entities)");
  });

  it.each(["isVisible", "getInfo", "toggleLock"])("%s sends a layer name or an ID unchanged, with the sub-scene when given", async (action) => {
    const t = layers({ status: "ok", layerID: 1, layerPath: "Locked", layerVisible: 1, layerLocked: 1, message: "Layer Locked locked" });
    await t.run({ action, layerPath: "Locked", subScene: 2 });
    await t.run({ action, layerPath: "1" });
    expect(t.call.mock.calls.map((c) => c[1])).toEqual([
      { action, layerPath: "Locked", subScene: 2 },
      { action, layerPath: "1" },
    ]);
  });

  it("getInfo prints the path, visible, locked, active, the count in its own sub-scene and the ID", async () => {
    const t = layers({ status: "ok", layerID: 1, layerPath: "Locked", layerVisible: 1, layerLocked: 1, layerActive: 0, layerEntityCount: 1 });
    const text = (await t.run({ action: "getInfo", layerPath: "1" })).content[0].text;
    expect(text).toContain("**Layer Locked**");
    expect(text).toContain("- **Visible:** 1\n- **Locked:** 1\n- **Active:** 0\n- **Entities:** 1 (in this sub-scene)\n- **Layer ID:** 1");
  });

  it("isVisible prints the lock state the handler read", async () => {
    const t = layers({ status: "ok", layerID: 1, layerPath: "Locked", layerVisible: 0, layerLocked: 1 });
    const text = (await t.run({ action: "isVisible", layerPath: "Locked" })).content[0].text;
    expect(text).toContain("- **Visible:** 0\n- **Locked:** 1");
  });

  it.each([
    ["isVisible", "Layer not found: Nope in sub-scene 2. Layers: default (ID 0), Locked (ID 1). Nothing was changed."],
    ["getInfo", "Layer ID 9 is not a layer of sub-scene 2. Layers: default (ID 0), Locked (ID 1). Nothing was changed."],
    ["toggleLock", "Layer ID 9 is not a layer of sub-scene 2. Layers: default (ID 0), Locked (ID 1). Nothing was changed."],
  ])("%s on a layer that does not exist is an error that names the layers there", async (action, message) => {
    const t = layers(new Error(message));
    const r = await t.run({ action, layerPath: action === "isVisible" ? "Nope" : "9" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`Error managing layers (${action}): ${message}`);
    expect(r.content[0].text).not.toContain("now locked");
  });

  it("toggleLock prints the layer path and the new state, and says when a layer above it keeps the lock", async () => {
    const lock = await layers({ status: "ok", layerPath: "Locked", layerLocked: 1, message: "Layer Locked locked" }).run({ action: "toggleLock", layerPath: "1" });
    expect(lock.content[0].text).toContain('Layer "Locked" is now locked');
    const unlock = await layers({ status: "ok", layerPath: "Locked", layerLocked: 0, message: "Layer Locked unlocked" }).run({ action: "toggleLock", layerPath: "Locked" });
    expect(unlock.content[0].text).toContain('Layer "Locked" is now unlocked');
    expect(unlock.content[0].text).not.toContain("still locked");
    const above = await layers({ status: "ok", layerPath: "A/B", layerLocked: 1, message: "Layer A/B unlocked, but a layer above it is still locked" }).run({ action: "toggleLock", layerPath: "A/B" });
    expect(above.content[0].text).toContain('Layer "A/B" is now unlocked. A layer above it is still locked, so writes stay refused');
  });

  it.each([
    ["unlocked_props", "locked", "locked"],
    ["unlocked_props", "unlocked", "unlocked"],
    ["Locked", "locked", "locked"],
    ["Locked", "unlocked", "unlocked"],
    ["A unlocked B", "locked", "locked"],
  ])("toggleLock of layer %s answering '%s' reads %s", async (path, word, state) => {
    const r = await layers({ status: "ok", layerPath: path, layerLocked: word === "locked" ? 1 : 0, message: `Layer ${path} ${word}` }).run({ action: "toggleLock", layerPath: path });
    expect(r.content[0].text).toContain(`Layer "${path}" is now ${state}`);
    expect(r.content[0].text).not.toContain("still locked");
  });

  it("toggleLock of a layer named unlocked_props still adds the still-locked sentence", async () => {
    const r = await layers({ status: "ok", layerPath: "unlocked_props", layerLocked: 0, message: "Layer unlocked_props unlocked, but a layer above it is still locked" }).run({ action: "toggleLock", layerPath: "unlocked_props" });
    expect(r.content[0].text).toContain('Layer "unlocked_props" is now unlocked. A layer above it is still locked, so writes stay refused');
  });

  it("toggleLock keeps the old reading when the message does not start with the layer path", async () => {
    const r = await layers({ status: "ok", layerPath: "X", layerLocked: 0, message: "toggled: now unlocked" }).run({ action: "toggleLock", layerPath: "X" });
    expect(r.content[0].text).toContain('Layer "X" is now unlocked');
  });

  it("the tool and layerPath descriptions say a name or an ID is accepted and that writes on a locked layer are refused", () => {
    let def!: { description: string; inputSchema: { layerPath: { description?: string } } };
    registerWbLayers({ registerTool: (_n: string, d: typeof def) => (def = d) } as unknown as McpServer, {} as WorkbenchClient, {} as Config);
    expect(def.description).toContain("take a layer name as list shows it, or its layer ID");
    expect(def.description).toContain("Entity writes on a locked layer are refused with a reply that says the layer is locked");
    expect(def.inputSchema.layerPath.description).toContain("also take its layer ID");
    expect(def.description).not.toMatch(/\b(B-\d+|MCP-\d+|VF-\d+)\b/);
  });
});
