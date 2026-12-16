import { describe, it, expect, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTools } from "../../src/server.js";
import { loadConfig } from "../../src/config.js";
import { TOOL_TABLE } from "../../src/http/allowlist.js";
import { annotateTools } from "../../src/utils/tool-annotations.js";

const safety = JSON.parse(readFileSync(new URL("../../data/tool-safety.json", import.meta.url), "utf-8")) as {
  classes: Record<string, Record<string, boolean>>;
  tools: Record<string, string>;
};
const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];

describe("tool annotations from data/tool-safety.json", () => {
  it("classes exactly the tools of the tool table, each with a known class of four hints", () => {
    expect(Object.keys(safety.tools).sort()).toEqual(TOOL_TABLE.map((t) => t.name).sort());
    for (const [name, cls] of Object.entries(safety.tools)) expect(Object.keys(safety.classes), name).toContain(cls);
    for (const hints of Object.values(safety.classes)) expect(Object.keys(hints).sort()).toEqual([...HINTS].sort());
  });

  it("marks no tool read-only that the lane table says can act or write files, nor a tool that saves captures, fetches or serves", () => {
    const readOnly = (name: string) => safety.classes[safety.tools[name]].readOnlyHint;
    for (const t of TOOL_TABLE) if (t.lane === "acting" || t.writes === "writes files") expect(readOnly(t.name), t.name).toBe(false);
    for (const name of ["capture_screenshot", "capture_sequence", "mission_border", "mission_git", "wb_launch", "wb_save", "mod", "project"]) expect(readOnly(name), name).toBe(false);
    for (const name of ["wb_entity_delete", "wb_close", "project", "prefab", "config_override"]) expect(safety.classes[safety.tools[name]].destructiveHint, name).toBe(true);
  });

  const clients: Client[] = [];
  afterAll(() => Promise.all(clients.map((c) => c.close())));

  it("annotates every registered tool in tools/list", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, { ...loadConfig(), coalitionTools: true });
    const client = new Client({ name: "test", version: "0" });
    clients.push(client);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(90);
    for (const t of tools) {
      expect(Object.hasOwn(safety.tools, t.name), t.name).toBe(true);
      expect(t.annotations, t.name).toEqual(safety.classes[safety.tools[t.name]]);
      expect(Object.keys(t.inputSchema.properties ?? {}), t.name).toEqual(expect.arrayContaining(["cursor", "full"]));
    }
    expect(tools.find((t) => t.name === "wb_state")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "wb_entity_delete")?.annotations?.destructiveHint).toBe(true);
  });

  it("lists a tool with no class without annotations, which the listing check above refuses", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    annotateTools(server);
    server.registerTool("brand_new_tool", { description: "x" }, async () => ({ content: [] }));
    server.registerTool("wb_state", { description: "x" }, async () => ({ content: [] }));
    const client = new Client({ name: "test", version: "0" });
    clients.push(client);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("brand_new_tool");
    expect(tools.find((t) => t.name === "brand_new_tool")?.annotations).toBeUndefined();
    expect(tools.find((t) => t.name === "wb_state")?.annotations).toEqual(safety.classes.observe);
  });
});
