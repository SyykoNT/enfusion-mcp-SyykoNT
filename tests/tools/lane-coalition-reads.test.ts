import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Config } from "../../src/config.js";
import { laneTools } from "../../src/http/allowlist.js";
import { laneActingRefusal, laneFileRefusal } from "../../src/utils/lane-acting.js";

describe.each(["W2", "W3", "W10", "X"])("Coalition lane %s", (lane) => {
  it.each([
    "mission_preflight", "mission_validate", "release_audit", "mission_inspect",
    "gearscript_inspect", "addon_deps", "server_params", "mission_git",
    "mission_pr_draft", "wb_save", "wb_handlers", "pak_extract",
  ])("routes %s to the handler or existing refusal", async (name) => {
    const config = { lane } as Config;
    const server = new McpServer({ name: "test", version: "1" });
    const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "handler" }] }));
    laneTools(server, config).registerTool(name, { inputSchema: { action: z.string().optional() } }, handler);
    const client = new Client({ name: "test", version: "1" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    try {
      const valid = lane === "W2" || lane === "W3";
      const refusal = name === "wb_save" && valid ? laneFileRefusal(config, name)
        : ["mission_git", "mission_pr_draft", "wb_save", "wb_handlers"].includes(name) || (["pak_extract", "mission_preflight"].includes(name) && !valid)
          ? laneActingRefusal(config, name) : undefined;
      const result = await client.callTool({ name, arguments: name === "wb_handlers" ? { action: "install" } : {} });
      expect(result).toMatchObject({ content: [{ text: refusal ?? "handler" }], ...(refusal ? { isError: true } : {}) });
      expect(handler).toHaveBeenCalledTimes(refusal ? 0 : 1);
    } finally {
      await server.close();
    }
  });
});
