import { describe, it, expect } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WorkbenchError, type WorkbenchClient } from "../../src/workbench/client.js";
import { registerScenarioTools } from "../../src/tools/wb-scenario.js";

type Result = { content: { text: string }[]; isError?: boolean };
let create!: (args: Record<string, unknown>) => Promise<Result>;
const client = {
  state: { connected: true, mode: "edit" },
  port: 5775,
  endpoint: "127.0.0.1:5775",
  probeMode: async () => "edit",
  call: async () => ({ status: "ok" }),
} as unknown as WorkbenchClient;
registerScenarioTools({ registerTool: (_n: string, _d: unknown, h: typeof create) => { create = h; } } as unknown as McpServer, client);

const base = (baseType: string) =>
  create({ type: "base", baseName: "Alpha", baseFaction: "US", baseType, position: "1 0 1", patrolCount: 0 });

describe("scenario_create (type base) next steps", () => {
  it("step 3 names the flags an entry needs, because an entry clears the base's own", async () => {
    const mob = (await base("MOB")).content[0].text;
    expect(mob).toContain("3. Add Alpha_Base to the mission header m_aCampaignCustomBaseList with m_bCanBeHQ 1 and m_bIsControlPoint 1: an entry replaces the base's own flags");
    const plain = (await base("base")).content[0].text;
    expect(plain).toContain("3. Add Alpha_Base to the mission header m_aCampaignCustomBaseList with m_bIsControlPoint 1 if it is a major base");
    expect(plain).not.toContain("m_bCanBeHQ 1 and");
  });

  it("step 5 asks for at least 2 MOBs, not one per faction", async () => {
    for (const type of ["MOB", "base"]) {
      const text = (await base(type)).content[0].text;
      expect(text).toContain("5. A Conflict mission needs at least 2 MOBs");
      expect(text).not.toContain("one MOB per faction");
    }
  });
});

it("stops cleaning up once Workbench stops answering, and names what is still placed", async () => {
  const sent: string[] = [];
  const normal = client.call;
  client.call = (async (f: string, p: { name?: string }) => {
    sent.push(f);
    if (sent.length > 2) throw new WorkbenchError('a dialog blocks Workbench: "Reload world"', "TIMEOUT");
    return { status: "ok", name: p.name };
  }) as never;
  const r = await create({ type: "base", baseName: "Alpha", baseFaction: "US", baseType: "MOB", position: "1 0 1", patrolCount: 3 });
  client.call = normal;
  expect(r.isError).toBe(true);
  expect(sent).not.toContain("EMCP_WB_DeleteEntity");
  expect(r.content[0].text).toContain("Placed and not confirmed deleted: ");
  expect(r.content[0].text).toContain('"Reload world"');
  expect(r.content[0].text).not.toContain("No entities needed cleanup.");
});

it("names an entity whose creation got no answer, and a dialog first met during cleanup", async () => {
  const normal = client.call;
  const dialog = () => new WorkbenchError('a dialog blocks Workbench: "Reload world"', "TIMEOUT");
  const make = () => create({ type: "base", baseName: "Alpha", baseFaction: "US", baseType: "MOB", position: "1 0 1", patrolCount: 0 });
  client.call = (async () => { throw dialog(); }) as never;
  expect((await make()).content[0].text).toContain('"Alpha_Base" may still be created');
  let creates = 0;
  client.call = (async (f: string) => {
    if (f === "EMCP_WB_DeleteEntity") throw dialog();
    if (f === "EMCP_WB_CreateEntity" && ++creates === 2) throw new WorkbenchError("no such prefab", "API_ERROR");
    return { status: "ok" };
  }) as never;
  const text = (await make()).content[0].text;
  client.call = normal;
  expect(text).toContain("no such prefab");
  expect(text).toContain('"Reload world"');
  expect(text).toContain("Alpha_Base");
});

it("names what is left when the handlers are gone before cleanup", async () => {
  const normal = client.call;
  client.call = (async (f: string) => {
    if (f === "EMCP_WB_CreateEntity") return { status: "ok" };
    throw new WorkbenchError("the MCP handlers are not loaded", "HANDLERS_ABSENT");
  }) as never;
  const r = await create({ type: "base", baseName: "Alpha", baseFaction: "US", baseType: "MOB", position: "1 0 1", patrolCount: 0 });
  client.call = normal;
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("Placed and not confirmed deleted: Alpha_Base");
  expect(r.content[0].text).not.toContain("No entities needed cleanup.");
});
