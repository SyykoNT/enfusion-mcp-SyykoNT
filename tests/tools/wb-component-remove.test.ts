import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { enforceFunctions, enforceTypes } from "../enforce.js";

enforceTypes();
const source = readFileSync(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Components.c", import.meta.url), "utf8");
const { RemoveRefusal } = enforceFunctions(source, ["RemoveRefusal"], {});
const entity = (classes: string[]) => ({
  GetComponentCount: () => classes.length,
  GetComponent: (i: number) => ({ GetClassName: () => classes[i] }),
});

describe("wb_component remove target check", () => {
  const crate = entity(["TAG_TimerComponent", "TAG_AudioComponent"]);

  it("refuses a stale index whose component has another class and names it", () => {
    const r = RemoveRefusal(crate, "TAG_TimerComponent", 1);
    expect(r).toContain("TAG_AudioComponent");
    expect(r).toContain("Nothing was removed");
  });

  it("refuses an index out of range instead of falling back to the class", () => {
    expect(RemoveRefusal(crate, "TAG_TimerComponent", 5)).toContain("out of range");
    expect(RemoveRefusal(crate, "TAG_TimerComponent", -2)).toContain("out of range");
  });

  it("accepts a matching index or no index", () => {
    expect(RemoveRefusal(crate, "TAG_AudioComponent", 1)).toBe("");
    expect(RemoveRefusal(crate, "TAG_TimerComponent", -1)).toBe("");
  });

  it("the remove branch uses the check before deleting", () => {
    const remove = source.slice(source.indexOf('req.action == "remove"'), source.indexOf("DeleteComponent("));
    expect(remove).toContain("RemoveRefusal(entSrc, req.componentClass, req.componentIndex)");
  });
});

describe("wb_component list indexes", () => {
  it("drops the empty rows Workbench 1.9 packs and prints the handler's own index, the one remove takes", async () => {
    const { registerWbComponent } = await import("../../src/tools/wb-components.js");
    const rows = [{ className: "EventHandlerManagerComponent", index: 0 }, { className: "RigidBody", index: 1 }];
    let run: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }> = async () => ({ content: [] });
    const client = { call: async () => ({ status: "ok", components: rows.flatMap((r) => [{}, r]) }), state: { connected: true } };
    registerWbComponent({ registerTool: (_n: string, _d: unknown, h: typeof run) => (run = h) } as never, client as never);
    const text = (await run({ entityName: "E", action: "list" })).content[0].text;
    expect(text).toContain("(2)");
    expect(text).toContain("0. **EventHandlerManagerComponent**\n1. **RigidBody**");
    expect(text).not.toContain("Unknown");
  });
});

describe("wb_component remove against handlers without the class check", () => {
  it("reads the list first and sends no remove when the class at that index differs", async () => {
    const { registerWbComponent } = await import("../../src/tools/wb-components.js");
    const sent: Record<string, unknown>[] = [];
    const client = {
      state: { connected: true, mode: "edit" }, probeMode: async () => "edit",
      call: async (_api: string, p: Record<string, unknown>) => (sent.push(p), p.action === "list" ? { status: "ok", components: [{}, { className: "TAG_AudioComponent", index: 3 }] } : { status: "ok" }),
    };
    let run: (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }> = async () => ({ content: [] });
    registerWbComponent({ registerTool: (_n: string, _d: unknown, h: typeof run) => (run = h) } as never, client as never);
    const r = await run({ entityName: "E", action: "remove", componentClass: "RigidBody", componentIndex: 3 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("TAG_AudioComponent");
    expect(sent.filter((p) => p.action === "remove")).toEqual([]);
    const gone = await run({ entityName: "E", action: "remove", componentClass: "RigidBody", componentIndex: 9 });
    expect(gone.isError).toBe(true);
    expect(sent.filter((p) => p.action === "remove")).toEqual([]);
  });
});
