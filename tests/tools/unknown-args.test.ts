import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ZodTypeAny } from "zod";
import { registerTools } from "../../src/server.js";
import { loadConfig } from "../../src/config.js";

vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  return { ...actual, homedir: () => `${actual.tmpdir()}/emcp-unknown-args-home-${process.pid}` };
});

let server: McpServer;
let client: Client;
const saved = process.env.ENFUSION_COALITION_TOOLS;

beforeAll(async () => {
  process.env.ENFUSION_COALITION_TOOLS = "on";
  server = new McpServer({ name: "t", version: "0" });
  registerTools(server, loadConfig());
  client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
});

afterAll(async () => {
  await client.close();
  if (saved === undefined) delete process.env.ENFUSION_COALITION_TOOLS;
  else process.env.ENFUSION_COALITION_TOOLS = saved;
});

const registered = () => (server as unknown as { _registeredTools: Record<string, { inputSchema?: ZodTypeAny }> })._registeredTools;
const text = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as { type: string; text: string }[]).map((c) => c.text).join("\n");

describe("unknown arguments", () => {
  it("every registered tool refuses a key its schema does not have", async () => {
    const accepting: string[] = [];
    for (const [name, tool] of Object.entries(registered())) {
      if (!tool.inputSchema) continue;
      const parsed = await tool.inputSchema.safeParseAsync({ zzSmokeUnknownKey: 1 });
      const flagged = !parsed.success && parsed.error.issues.some((i) => i.code === "unrecognized_keys");
      if (!flagged) accepting.push(name);
    }
    expect(accepting).toEqual([]);
  });

  it("the refusal names the key, the nearest valid key and a valid call", async () => {
    const r = await client.callTool({ name: "resource_resolve", arguments: { resource: "{1C5FE7B7FF49BB8D}Prefabs/X.et" } });
    expect(r.isError).toBe(true);
    const t = text(r);
    expect(t).toMatch(/unknown argument "resource"/);
    expect(t).toMatch(/did you mean "path"/);
    expect(t).toMatch(/resource_resolve \{.*"path"/);
  });

  it("the calls from the battery fail loudly instead of falling back to the default addon", async () => {
    for (const [name, args, said] of [
      ["release_audit", { projectPath: "C:/x/No-Such-Addon-Here" }, "projectPath (alias of gprojPath)"],
      ["addon_deps", { projectPath: "C:/x/No-Such-Addon-Here" }, "projectPath (alias of gprojPath)"],
      ["workshop_info", { query: "A8D897F83B1FC209" }, 'unknown argument "query"'],
      ["log_watch", { action: "scan", target: "workbench" }, 'unknown argument "target"'],
      ["mission_preflight", { forPR: true, run: "wb-1-1" }, 'unknown argument "forPR"'],
    ] as const) {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toContain(said);
    }
  });
});
