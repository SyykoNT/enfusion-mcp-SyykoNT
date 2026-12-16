import { describe, it, expect } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Config } from "../../src/config.js";
import { registerWorkshopLookup } from "../../src/tools/workshop-lookup.js";
import { registerGameRead } from "../../src/tools/game-read.js";

async function published(register: (s: McpServer) => void) {
  const server = new McpServer({ name: "schemas", version: "0" });
  register(server);
  const client = new Client({ name: "schemas", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const { tools } = await client.listTools();
  await server.close();
  return Object.fromEntries(tools.map((t) => [t.name, t.inputSchema as Record<string, any>]));
}

describe("published input schemas", () => {
  it("workshop_lookup accepts an uppercase GUID", async () => {
    const s = await published((srv) => registerWorkshopLookup(srv, {} as Config));
    const pattern = new RegExp(s.workshop_lookup.properties.guid.pattern);
    expect(pattern.test("58D0FB3206B6F859")).toBe(true);
    expect(pattern.test("58d0fb3206b6f859")).toBe(true);
  });

  it("game_read reads items publish the per-item addon aliases", async () => {
    const s = await published((srv) => registerGameRead(srv, {} as Config));
    const item = s.game_read.properties.reads.items;
    for (const alias of ["addonName", "modName", "projectPath", "gprojPath", "modDir"]) expect(Object.keys(item.properties)).toContain(alias);
  });
});

describe("suggested valid calls", () => {
  it("wb_prefabs getGuid suggests a call with templatePath", async () => {
    const { exampleCall } = await import("../../src/utils/action-arg.js");
    const { registerWbPrefabs } = await import("../../src/tools/wb-prefabs.js");
    let shape: Record<string, import("zod").ZodTypeAny> = {};
    registerWbPrefabs({ registerTool: (_n: string, d: { inputSchema: typeof shape }) => { shape = d.inputSchema; } } as unknown as McpServer, {} as never, {} as Config);
    const example = JSON.parse(exampleCall("wb_prefabs", shape, [], undefined, { action: "getGuid", path: "Prefabs/Test.et" }).slice("wb_prefabs ".length));
    expect(example.action).toBe("getGuid");
    expect(example.templatePath ?? example.searchPath).toBeDefined();
  });
});
