import { expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { registerWbClipboard } from "../../src/tools/wb-clipboard.js";

it("reports an error when Workbench copied nothing", async () => {
  let result = false;
  let clipboard!: (a: { action: string }) => Promise<{ content: { text: string }[]; isError?: boolean }>;
  const client = { call: async () => ({ result, message: "CopySelectedEntities returned false (nothing selected?)" }), state: { connected: true, mode: "edit" } } as unknown as WorkbenchClient;
  registerWbClipboard({ registerTool: (_n: string, _d: unknown, h: typeof clipboard) => { clipboard = h; } } as unknown as McpServer, client);
  const failed = await clipboard({ action: "copy" });
  expect(failed.isError).toBe(true);
  expect(failed.content[0].text).toMatch(/^\*\*Nothing done \(copy\)\*\*/);
  result = true;
  expect((await clipboard({ action: "copy" })).content[0].text).toMatch(/^\*\*Copied to clipboard\*\*/);
});
