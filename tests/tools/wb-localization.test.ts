import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { registerWbLocalization } from "../../src/tools/wb-localization.js";
import { exampleCall } from "../../src/utils/action-arg.js";

type Result = { content: { text: string }[]; isError?: boolean };

function create(answer: Record<string, unknown> = { status: "ok" }) {
  const call = vi.fn(async () => answer);
  const client = { state: { connected: true, mode: "edit" }, probeMode: vi.fn(async () => "edit"), call };
  let shape: Record<string, z.ZodTypeAny> = {};
  let handler!: (a: Record<string, unknown>) => Promise<Result>;
  registerWbLocalization({ registerTool: (_n: string, d: { inputSchema: Record<string, z.ZodTypeAny> }, h: typeof handler) => { shape = d.inputSchema; handler = h; } } as unknown as McpServer, client as unknown as WorkbenchClient);
  return { call, shape, run: (a: Record<string, unknown>) => handler(a) };
}

describe("wb_localization modify value", () => {
  it("refuses modify without value and sends nothing", async () => {
    const t = create();
    const r = await t.run({ action: "modify", itemId: "TAG_Greeting", property: "en_us" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("value");
    expect(t.call).not.toHaveBeenCalledWith("EMCP_WB_Localization", expect.anything());
  });

  it("an explicit empty value still clears", async () => {
    const t = create();
    await t.run({ action: "modify", itemId: "TAG_Greeting", property: "en_us", value: "" });
    expect(t.call).toHaveBeenCalledWith("EMCP_WB_Localization", expect.objectContaining({ value: "" }));
  });

  it("the suggested valid call for modify includes value", () => {
    const t = create();
    const example = exampleCall("wb_localization", t.shape, [], undefined, { action: "modify", itemId: "TAG_Greeting", property: "en_us", text: "Hello" });
    expect(JSON.parse(example.slice("wb_localization ".length))).toHaveProperty("value");
  });
});

describe("wb_localization insert value", () => {
  it("refuses a value on insert, names modify, and inserts nothing", async () => {
    const t = create();
    const r = await t.run({ action: "insert", itemId: "TAG_Greeting", value: "Hello" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("modify");
    expect(t.call).not.toHaveBeenCalledWith("EMCP_WB_Localization", expect.anything());
  });

  it("the value description no longer promises a value for insert", () => {
    expect(create().shape.value.description).toContain("Not taken by insert");
  });
});

describe("wb_localization getTable over 500 entries", () => {
  it("reports the real total and that the list is cut at 500", async () => {
    const entries = Array.from({ length: 500 }, (_, i) => ({ id: `K${i}`, en_us: "x", target: "" }));
    const r = await create({ status: "ok", tableItemCount: 600, entries, message: "String table has 600 items (capped at 500)" }).run({ action: "getTable" });
    expect(r.content[0].text).toContain("600");
    expect(r.content[0].text).toContain("first 500");
  });

  it("keeps an entry whose id could not be read", async () => {
    const text = (await create({ status: "ok", tableItemCount: 1, entries: [{}, { id: "", en_us: "Retained text", target: "t" }] }).run({ action: "getTable" })).content[0].text;
    expect(text).toContain("Retained text");
  });

  it("drops the empty rows Workbench 1.9 packs before each entry", async () => {
    const entries = Array.from({ length: 500 }, (_, i) => [{}, { id: `K${i}`, en_us: "x", target: "" }]).flat();
    const text = (await create({ status: "ok", tableItemCount: 600, entries }).run({ action: "getTable" })).content[0].text;
    expect(text).toContain("600 entries; only the first 500");
    expect(text).not.toContain("| ? |");
  });
});
